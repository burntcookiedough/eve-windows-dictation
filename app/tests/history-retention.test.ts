import { Database as BunDatabase } from 'bun:sqlite';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IPC_CHANNELS } from '../src/shared/constants.js';
import {
  AUTO_RETENTION_MAX_ADVANCE_MS,
  computeBoundedAutoCutoff,
  getRetentionCutoffTimestamp,
  isHistoryRetention,
  isHistoryRetentionSetRequest,
  MS_PER_DAY,
  requiresRetentionConfirmation,
} from '../src/shared/history-retention.js';
import {
  applyHistoryRetentionSetting,
  createHistoryRetentionIpcHandlers,
  HistoryRetentionConfirmationGate,
  RETENTION_CONFIRMATION_TTL_MS,
  validateSettingUpdate,
} from '../src/main/services/history-retention.js';
import {
  DEFAULT_SETTINGS,
  type HistoryRetention,
  type Settings,
  type TranscriptionEntry,
} from '../src/shared/types.js';

const temporaryDirectories: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'eve-history-retention-'));
  temporaryDirectories.push(dir);
  return dir;
}

function bindNamedParams(sql: string, params?: Record<string, unknown>): Record<string, unknown> {
  if (!params) return {};
  const bound: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (sql.includes(`@${key}`)) {
      bound[`@${key}`] = value === undefined ? null : value;
    }
  }
  return bound;
}

/**
 * Minimal better-sqlite3-compatible wrapper around bun:sqlite so real
 * HistoryService SQLite logic runs in `bun test` without spawning electron.exe.
 */
class BunBetterSqliteAdapter {
  private readonly inner: BunDatabase;

  constructor(filename: string, options?: { readonly?: boolean; fileMustExist?: boolean }) {
    this.inner = new BunDatabase(filename, {
      readonly: Boolean(options?.readonly),
      create: !options?.fileMustExist,
    });
  }

  pragma(statement: string): unknown {
    return this.inner.query(`PRAGMA ${statement}`).all();
  }

  exec(sql: string): this {
    this.inner.exec(sql);
    return this;
  }

  prepare(sql: string) {
    const query = this.inner.query(sql);
    return {
      run: (params?: Record<string, unknown>) => {
        const bound = bindNamedParams(sql, params);
        return Object.keys(bound).length > 0 ? query.run(bound as never) : query.run();
      },
      get: (params?: Record<string, unknown>) => {
        const bound = bindNamedParams(sql, params);
        const row = Object.keys(bound).length > 0 ? query.get(bound as never) : query.get();
        return row ?? undefined;
      },
      all: (params?: Record<string, unknown>) => {
        const bound = bindNamedParams(sql, params);
        return Object.keys(bound).length > 0 ? query.all(bound as never) : query.all();
      },
      iterate: (params?: Record<string, unknown>) => {
        const bound = bindNamedParams(sql, params);
        return (Object.keys(bound).length > 0 ? query.iterate(bound as never) : query.iterate()) as IterableIterator<unknown>;
      },
    };
  }

  transaction<T extends (...args: never[]) => unknown>(fn: T): T & { immediate: T } {
    const runTx = ((...args: Parameters<T>) => {
      this.inner.exec('BEGIN');
      try {
        const result = fn(...args);
        this.inner.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.inner.exec('ROLLBACK');
        } catch {
          // Ignore rollback error after failed transaction.
        }
        throw error;
      }
    }) as T & { immediate: T };
    runTx.immediate = ((...args: Parameters<T>) => {
      this.inner.exec('BEGIN IMMEDIATE');
      try {
        const result = fn(...args);
        this.inner.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.inner.exec('ROLLBACK');
        } catch {
          // Ignore rollback error after failed transaction.
        }
        throw error;
      }
    }) as T;
    return runTx;
  }

  close(): void {
    this.inner.close();
  }
}

const sentMessages: Array<{ channel: string; payload: unknown }> = [];

mock.module('better-sqlite3', () => ({
  default: BunBetterSqliteAdapter,
}));

mock.module('electron', () => ({
  app: {
    getPath: () => tmpdir(),
  },
}));

const { HistoryService } = await import('../src/main/services/history.js');

function transcription(
  id: string,
  timestamp: number,
  text: string,
  audioDuration = 10,
  transcriptionTime = 1000,
): TranscriptionEntry {
  return {
    id,
    timestamp,
    text,
    audioDuration,
    transcriptionTime,
    confidence: 0.9,
    sessionMode: 'quick',
  };
}

function seedPriorSession(dbPath: string, entries: TranscriptionEntry[]): void {
  const seeder = new HistoryService(dbPath);
  seeder.initialize();
  try {
    for (const entry of entries) {
      seeder.save(entry);
    }
  } finally {
    seeder.close();
  }
}

function enableRetentionInTest(
  service: InstanceType<typeof HistoryService>,
  retention: Exclude<HistoryRetention, 'forever'>,
  at: number,
) {
  let current: HistoryRetention = 'forever';
  const ipc = createHistoryRetentionIpcHandlers({
    getRetention: () => current,
    setRetention: (next) => {
      current = next;
    },
    getSettings: () => ({ ...DEFAULT_SETTINGS, historyRetention: current }),
    getHistoryService: () => service,
  });
  const preview = ipc.preview(retention, at);
  return ipc.set({ retention, confirmationToken: preview.confirmationToken }, at);
}

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('History retention policy & SQLite behavior', () => {
  const now = new Date(2026, 10, 30, 12, 0, 0, 0).getTime();

  test('defaults to Keep forever and keeps all existing entries', () => {
    expect(DEFAULT_SETTINGS.historyRetention).toBe('forever');
    expect(getRetentionCutoffTimestamp('forever', now)).toBeNull();
    expect(isHistoryRetention('forever')).toBe(true);
    expect(isHistoryRetention('90d')).toBe(true);
    expect(isHistoryRetention('30d')).toBe(true);
    expect(isHistoryRetention('7d')).toBe(true);
    expect(isHistoryRetention('1y')).toBe(false);

    const dbPath = path.join(createTempDir(), 'default-forever.db');
    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      service.save(transcription('old-5y', now - 5 * 365 * MS_PER_DAY, 'Five years ago'));
      service.save(transcription('old-95d', now - 95 * MS_PER_DAY, 'Ninety five days ago'));
      service.save(transcription('today', now, 'Today entry'));

      expect(service.previewRetention('forever', now)).toEqual({
        retention: 'forever',
        cutoffTimestamp: null,
        expiredCount: 0,
      });
      expect(service.pruneExpiredEntries('forever', now)).toEqual({
        retention: 'forever',
        deletedCount: 0,
        deletedIds: [],
        effectiveCutoff: null,
        targetCutoff: null,
        catchingUp: false,
        skippedReason: 'retention_forever',
      });
      expect(service.getEntryIds()).toHaveLength(3);
    } finally {
      service.close();
    }
  });

  test('enforces 90, 30, and 7 day cutoffs at exact millisecond boundaries (timestamp <= cutoff)', () => {
    for (const [retention, days] of [
      ['90d', 90],
      ['30d', 30],
      ['7d', 7],
    ] as const) {
      const dbPath = path.join(createTempDir(), `boundary-${retention}.db`);
      seedPriorSession(dbPath, [
        transcription('expired-1ms', now - days * MS_PER_DAY - 1, 'Expired by one millisecond'),
        transcription('exact-cutoff', now - days * MS_PER_DAY, 'Exact cutoff boundary'),
        transcription('fresh-1ms', now - days * MS_PER_DAY + 1, 'Fresh by one millisecond'),
        transcription('newest', now, 'Newest entry'),
      ]);

      const service = new HistoryService(dbPath);
      service.initialize();
      try {
        const cutoff = now - days * MS_PER_DAY;
        const preview = service.previewRetention(retention, now);
        expect(preview.cutoffTimestamp).toBe(cutoff);
        expect(preview.expiredCount).toBe(2);

        const pruned = service.pruneExpiredEntries(retention, now, { automatic: true });
        expect(pruned.deletedCount).toBe(2);
        expect(pruned.deletedIds).toEqual(['expired-1ms', 'exact-cutoff']);
        expect(service.getById('expired-1ms')).toBeNull();
        expect(service.getById('exact-cutoff')).toBeNull();
        expect(service.getById('fresh-1ms')).not.toBeNull();
        expect(service.getById('newest')).not.toBeNull();
      } finally {
        service.close();
      }
    }
  });

  test('heavy user (100 entries/day for 7 days) never pauses and deletes about a day per run', () => {
    const dbPath = path.join(createTempDir(), 'heavy-user-7days.db');
    const entries: TranscriptionEntry[] = [];
    // Days -37..-31 relative to `now` (700 entries, all strictly before each day's cutoff) + 100 entries today.
    for (let dayOffset = -37; dayOffset <= -31; dayOffset += 1) {
      for (let i = 0; i < 100; i += 1) {
        entries.push(
          transcription(
            `d${dayOffset}-${i}`,
            now + dayOffset * MS_PER_DAY + (i + 1) * 60_000,
            `Heavy entry ${dayOffset}-${i}`,
          ),
        );
      }
    }
    for (let i = 0; i < 100; i += 1) {
      entries.push(transcription(`recent-${i}`, now - i * 60_000, `Recent entry ${i}`));
    }
    seedPriorSession(dbPath, entries);

    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      // Enable retention at day -7 (lastAutoCutoff = now - 37d - 1s, before the 700 entries).
      const enableAt = now - 7 * MS_PER_DAY - 1000;
      const initial = enableRetentionInTest(service, '30d', enableAt);
      expect(initial.pruned.deletedCount).toBe(0);
      expect(initial.pruned.effectiveCutoff).toBe(enableAt - 30 * MS_PER_DAY);

      // Run 7 daily automatic cleanups from day -6 through day 0; each deletes one day's 100 entries.
      for (let day = -6; day <= 0; day += 1) {
        const runAt = now + day * MS_PER_DAY;
        const result = service.pruneExpiredEntries('30d', runAt, { automatic: true });
        expect(result.catchingUp).toBe(false);
        expect(result.deletedCount).toBe(100);
        expect(service.getRetentionStatus('30d', runAt).catchingUp).toBe(false);
      }

      // All 700 expired entries are gone; all 100 recent entries remain.
      expect(service.getEntryIds()).toHaveLength(100);
    } finally {
      service.close();
    }
  });

  test('1-year forward clock jump with 2, 15, and 25 entries deletes at most 48h of the oldest real window per run, and nothing recent', () => {
    for (const count of [2, 15, 25]) {
      const dbPath = path.join(createTempDir(), `jump-${count}.db`);
      // Include entries inside the 30-day window: oldest at now - 29d, others spread across the last 29 days, plus 1-minute-old and now.
      const entries: TranscriptionEntry[] = [
        transcription('oldest-29d', now - 29 * MS_PER_DAY, 'Oldest in 30d window'),
        transcription('recent-1m', now - 60_000, 'One minute ago'),
      ];
      for (let i = 0; i < count - 2; i += 1) {
        // Place remaining entries in the recent half of the 30-day window (now - 10d .. now - 1d).
        const ts = now - 10 * MS_PER_DAY + i * 60_000;
        entries.push(transcription(`recent-${i}`, ts, `Recent ${i}`));
      }
      seedPriorSession(dbPath, entries);

      const service = new HistoryService(dbPath);
      service.initialize();
      try {
        enableRetentionInTest(service, '30d', now);
        expect(service.getEntryIds()).toHaveLength(count);

        const oneYearAhead = now + 365 * MS_PER_DAY;
        const jumpRun = service.pruneExpiredEntries('30d', oneYearAhead, { automatic: true });
        expect(jumpRun.catchingUp).toBe(true);
        // Bounded to lastAutoCutoff (now - 30d) + 48h = now - 28d -> only oldest-29d is <= now - 28d!
        expect(jumpRun.effectiveCutoff).toBe(now - 28 * MS_PER_DAY);
        expect(jumpRun.deletedIds).toEqual(['oldest-29d']);
        expect(service.getById('recent-1m')).not.toBeNull();
        expect(service.getEntryIds()).toHaveLength(count - 1);
        expect(service.getRetentionStatus('30d', oneYearAhead).catchingUp).toBe(true);

        // Correcting the clock back to normal clears catchingUp immediately.
        expect(service.getRetentionStatus('30d', now + 60_000).catchingUp).toBe(false);
      } finally {
        service.close();
      }
    }
  });

  test('catch-up after 10 days offline advances 48h per run and completes in 5 runs', () => {
    const dbPath = path.join(createTempDir(), 'catchup-10d.db');
    const entries: TranscriptionEntry[] = [];
    // Seed one entry per day for days -30..-19 relative to enableAt (= now - 10d).
    const enableAt = now - 10 * MS_PER_DAY;
    for (let d = 0; d < 12; d += 1) {
      entries.push(transcription(`day-${d}`, enableAt - (29 - d) * MS_PER_DAY, `Day ${d}`));
    }
    seedPriorSession(dbPath, entries);

    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      enableRetentionInTest(service, '30d', enableAt);
      expect(service.getEntryIds()).toHaveLength(12);

      // 10 days later (offline gap), targetCutoff = now - 30d = enableAt - 20d (10 days ahead of lastAutoCutoff).
      for (let run = 1; run <= 4; run += 1) {
        const res = service.pruneExpiredEntries('30d', now, { automatic: true });
        expect(res.catchingUp).toBe(true);
        expect(res.effectiveCutoff).toBe(enableAt - 30 * MS_PER_DAY + run * AUTO_RETENTION_MAX_ADVANCE_MS);
        expect(service.getRetentionStatus('30d', now).catchingUp).toBe(true);
      }

      const fifth = service.pruneExpiredEntries('30d', now, { automatic: true });
      expect(fifth.catchingUp).toBe(false);
      expect(fifth.effectiveCutoff).toBe(now - 30 * MS_PER_DAY);
      expect(service.getRetentionStatus('30d', now).catchingUp).toBe(false);
      // Days 0..9 (10 days) were deleted; days 10..11 remain.
      expect(service.getEntryIds()).toEqual(['day-11', 'day-10']);
    } finally {
      service.close();
    }
  });

  test('confirm deletes exactly the previewed set even 4 minutes later and manual deletes stay independent', () => {
    const dbPath = path.join(createTempDir(), 'confirm-exact-preview.db');
    const previewAt = now;
    const previewCutoff = previewAt - 30 * MS_PER_DAY;
    seedPriorSession(dbPath, [
      transcription('old-1', previewCutoff - 10 * 60_000, 'Ten minutes before cutoff'),
      transcription('old-2', previewCutoff, 'Exactly at preview cutoff'),
      transcription('newer-than-preview', previewCutoff + 2 * 60_000, 'Two minutes newer than preview cutoff'),
      transcription('manual-delete-me', previewAt - 5 * MS_PER_DAY, 'Manual delete candidate'),
      transcription('fresh', previewAt, 'Fresh entry'),
    ]);

    const service = new HistoryService(dbPath);
    service.initialize();
    let storedSettings: Settings = { ...DEFAULT_SETTINGS, historyRetention: 'forever' };
    try {
      const ipc = createHistoryRetentionIpcHandlers({
        getRetention: () => storedSettings.historyRetention,
        setRetention: (next) => {
          storedSettings = { ...storedSettings, historyRetention: next };
        },
        getSettings: () => ({ ...storedSettings }),
        getHistoryService: () => service,
      });

      const preview = ipc.preview('30d', previewAt);
      expect(preview.cutoffTimestamp).toBe(previewCutoff);
      expect(preview.expiredCount).toBe(2);

      // User waits 4 minutes before confirming; newer-than-preview is now >30d old relative to previewAt+4m,
      // but confirm MUST delete ONLY the previewed set (<= previewCutoff).
      const confirmAt = previewAt + 4 * 60_000;
      const result = ipc.set({ retention: '30d', confirmationToken: preview.confirmationToken }, confirmAt);
      expect(result.pruned.deletedIds).toEqual(['old-1', 'old-2']);
      expect(result.pruned.effectiveCutoff).toBe(previewCutoff);
      expect(service.getById('newer-than-preview')).not.toBeNull();
      expect(ipc.status(confirmAt).lastAutoCutoff).toBe(previewCutoff);

      // Manual deletes need no special retention handling and leave lastAutoCutoff intact.
      service.delete('manual-delete-me');
      expect(ipc.status(confirmAt).lastAutoCutoff).toBe(previewCutoff);

      // Next automatic run at confirmAt picks up newer-than-preview cleanly.
      const nextAuto = service.pruneExpiredEntries('30d', confirmAt, { automatic: true });
      expect(nextAuto.deletedIds).toEqual(['newer-than-preview']);
      expect(service.getEntryIds()).toEqual(['fresh']);
    } finally {
      service.close();
    }
  });

  test('never auto-deletes entries created during the current app session', () => {
    const dbPath = path.join(createTempDir(), 'current-session-guard.db');
    seedPriorSession(dbPath, [
      transcription('prior-expired', now - 30 * MS_PER_DAY - 3600_000, 'Prior session expired'),
      transcription('prior-recent', now - 2 * MS_PER_DAY, 'Prior session recent'),
    ]);

    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      enableRetentionInTest(service, '30d', now - MS_PER_DAY);
      // Save an entry in the current app session (even backdated before cutoff).
      service.save(transcription('current-session-old', now - 31 * MS_PER_DAY, 'Current session entry'));

      const autoResult = service.pruneExpiredEntries('30d', now, { automatic: true });
      expect(autoResult.deletedIds).toEqual(['prior-expired']);
      expect(service.getById('current-session-old')).not.toBeNull();
      expect(service.getById('prior-recent')).not.toBeNull();
    } finally {
      service.close();
    }

    // In a later session, that entry is no longer current-session and is pruned.
    const nextSession = new HistoryService(dbPath);
    nextSession.initialize();
    try {
      const nextResult = nextSession.pruneExpiredEntries('30d', now + 60_000, { automatic: true });
      expect(nextResult.deletedIds).toEqual(['current-session-old']);
      expect(nextSession.getEntryIds()).toEqual(['prior-recent']);
    } finally {
      nextSession.close();
    }
  });

  test('keeps Insights rollups, word counts, ledger, search, and secure_delete consistent after pruning', () => {
    const dbPath = path.join(createTempDir(), 'rollup-consistency.db');
    const cutoff = now - 30 * MS_PER_DAY;
    seedPriorSession(dbPath, [
      transcription('old-day', cutoff - MS_PER_DAY, 'ancient gamma words', 15, 1500),
      transcription('shared-expired', cutoff - 1, 'expired alpha words', 20, 2000),
      transcription('shared-retained', cutoff + 1, 'retained beta words', 25, 2500),
      transcription('current-retained', now, 'today delta words', 10, 1000),
    ]);

    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      const pruned = service.pruneExpiredEntries('30d', now, { automatic: true });
      expect(pruned.deletedIds).toEqual(['old-day', 'shared-expired']);

      expect(service.getEntryIds({ text: 'gamma' })).toEqual([]);
      expect(service.getEntryIds({ text: 'alpha' })).toEqual([]);
      expect(service.getEntryIds({ text: 'beta' })).toEqual(['shared-retained']);
      expect(service.getEntryIds({ text: 'delta' })).toEqual(['current-retained']);

      const afterPruneInsights = service.getInsights('all', now);
      expect(afterPruneInsights.summary.totalDictations).toBe(2);
      expect(afterPruneInsights.summary.totalWords).toBe(6);
      expect(afterPruneInsights.summary.totalAudioSeconds).toBe(35);
      expect(afterPruneInsights.summary.totalProcessingMs).toBe(3500);
      expect(afterPruneInsights.indexing).toEqual({
        isIndexing: false,
        processedEntries: 2,
        totalEntries: 2,
      });

      const inspect = new BunDatabase(dbPath, { readonly: true });
      try {
        const rollups = inspect.query('SELECT * FROM insights_daily_rollups ORDER BY day').all();
        const wordRows = inspect.query('SELECT word, SUM(count) AS count FROM insights_word_counts GROUP BY word ORDER BY word').all();
        const processedRows = inspect.query('SELECT id FROM insights_processed_entries ORDER BY id').all() as Array<{ id: string }>;
        expect(rollups).toHaveLength(2);
        expect(processedRows.map((row) => row.id)).toEqual(['current-retained', 'shared-retained']);
        expect(wordRows).toEqual([
          { word: 'beta', count: 1 },
          { word: 'delta', count: 1 },
          { word: 'retained', count: 1 },
          { word: 'today', count: 1 },
          { word: 'words', count: 2 },
        ]);
      } finally {
        inspect.close();
      }

      service.rebuildInsights();
      const rebuiltInsights = service.getInsights('all', now);
      expect(afterPruneInsights.summary).toEqual(rebuiltInsights.summary);
      expect(afterPruneInsights.commonWords).toEqual(rebuiltInsights.commonWords);
      expect(afterPruneInsights.trends).toEqual(rebuiltInsights.trends);

      const internalDb = (service as unknown as { db: BunBetterSqliteAdapter }).db;
      expect(internalDb.pragma('secure_delete')).toEqual([{ secure_delete: 1 }]);
      expect(internalDb.pragma('busy_timeout')).toEqual([{ timeout: 2000 }]);
    } finally {
      service.close();
    }
  });

  test('defers startup cleanup off the synchronous path and handles scheduled ticks', async () => {
    const dbPath = path.join(createTempDir(), 'deferred-schedule.db');
    const realNow = Date.now();
    seedPriorSession(dbPath, [
      ...Array.from({ length: 12 }, (_, i) =>
        transcription(`exp-${i}`, realNow - 40 * MS_PER_DAY - i * 1000, `expired batch ${i}`),
      ),
      transcription('keep-1', realNow, 'kept entry'),
    ]);

    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      const events: number[] = [];
      service.startRetentionSchedule(
        () => '30d',
        (result) => {
          events.push(result.deletedCount);
        },
        40,
        15,
      );

      // Must not run synchronously on startup critical path.
      expect(service.getEntryIds()).toHaveLength(13);

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(service.getEntryIds()).toEqual(['keep-1']);
      expect(events[0]).toBe(12);
    } finally {
      service.close();
    }
  });
});

describe('History retention IPC handlers & confirmation token enforcement', () => {
  test('requires valid main-process confirmation token, rejects UPDATE_SETTING enabling/tightening, and rolls back on prune error', () => {
    const dbPath = path.join(createTempDir(), 'ipc-retention.db');
    const realNow = Date.now();
    seedPriorSession(dbPath, [
      ...Array.from({ length: 505 }, (_, i) =>
        transcription(`ipc-expired-${i}`, realNow - 40 * MS_PER_DAY - i * 1000, `old entry ${i}`),
      ),
      transcription('ipc-kept', realNow - 2 * MS_PER_DAY, 'recent entry'),
    ]);

    const service = new HistoryService(dbPath);
    service.initialize();
    let storedSettings: Settings = { ...DEFAULT_SETTINGS, historyRetention: 'forever' };
    sentMessages.length = 0;

    try {
      const retentionIpc = createHistoryRetentionIpcHandlers({
        getRetention: () => storedSettings.historyRetention,
        setRetention: (retention) => {
          storedSettings = { ...storedSettings, historyRetention: retention };
        },
        getSettings: () => ({ ...storedSettings }),
        getHistoryService: () => service,
        onUpdated: (settings, status) => {
          sentMessages.push({ channel: IPC_CHANNELS.SETTINGS_CHANGED, payload: settings });
          sentMessages.push({ channel: IPC_CHANNELS.HISTORY_RETENTION_STATUS, payload: status });
        },
      });

      const updateSetting = (key: keyof Settings, value: Settings[keyof Settings]) => {
        validateSettingUpdate(key, value, () => storedSettings.historyRetention);
        storedSettings = { ...storedSettings, [key]: value };
      };

      // 1. UPDATE_SETTING rejects invalid values and unconfirmed enabling.
      expect(() => updateSetting('historyRetention', '1y' as HistoryRetention)).toThrow('Invalid history retention');
      expect(() => updateSetting('historyRetention', '30d')).toThrow(
        'Explicit confirmation is required to enable History retention',
      );
      expect(storedSettings.historyRetention).toBe('forever');

      // 2. HISTORY_RETENTION_SET rejects malformed requests and missing/bogus/mismatched tokens.
      expect(() => retentionIpc.set({ retention: '30d', confirmed: true })).toThrow('Invalid history retention request');
      expect(() => retentionIpc.set({ retention: '30d' })).toThrow(
        'Explicit confirmation with a valid preview token is required',
      );
      expect(() => retentionIpc.set({ retention: '30d', confirmationToken: 'forged-token' })).toThrow(
        'Explicit confirmation with a valid preview token is required',
      );

      const preview90 = retentionIpc.preview('90d', realNow);
      expect(typeof preview90.confirmationToken).toBe('string');
      expect(preview90.expiredCount).toBe(0);

      expect(() =>
        retentionIpc.set({ retention: '30d', confirmationToken: preview90.confirmationToken }, realNow),
      ).toThrow('Explicit confirmation with a valid preview token is required');
      expect(storedSettings.historyRetention).toBe('forever');

      // 3. Previewing '30d' counts all 505 expired entries.
      const preview30 = retentionIpc.preview('30d', realNow);
      expect(preview30.expiredCount).toBe(505);
      expect(typeof preview30.confirmationToken).toBe('string');
      expect(retentionIpc.status(realNow)).toEqual({
        retention: 'forever',
        lastAutoCutoff: null,
        catchingUp: false,
      });

      // 4. Setting persists only after cleanup succeeds (simulate SQLITE_BUSY / failure).
      const originalPrune = service.pruneExpiredEntries.bind(service);
      let failOnce = true;
      service.pruneExpiredEntries = ((
        retention: HistoryRetention,
        at?: number,
        opts?: { automatic?: boolean; cutoffTimestamp?: number | null },
      ) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return originalPrune(retention, at, opts);
      }) as typeof service.pruneExpiredEntries;

      expect(() =>
        retentionIpc.set({ retention: '30d', confirmationToken: preview30.confirmationToken }, realNow),
      ).toThrow('SQLITE_BUSY');
      expect(storedSettings.historyRetention).toBe('forever');
      expect(service.getEntryIds()).toHaveLength(506);
      expect(sentMessages).toEqual([]);

      // Retrying with the still-valid token succeeds (>500 chunked delete), broadcasts updates, and consumes token.
      const applied = retentionIpc.set(
        { retention: '30d', confirmationToken: preview30.confirmationToken },
        realNow,
      );
      expect(applied.settings.historyRetention).toBe('30d');
      expect(applied.pruned.deletedCount).toBe(505);
      expect(storedSettings.historyRetention).toBe('30d');
      expect(service.getEntryIds()).toEqual(['ipc-kept']);
      expect(sentMessages.map((m) => m.channel)).toEqual([
        IPC_CHANNELS.SETTINGS_CHANGED,
        IPC_CHANNELS.HISTORY_RETENTION_STATUS,
      ]);

      // Replaying the consumed token is rejected.
      expect(() =>
        retentionIpc.set({ retention: '7d', confirmationToken: preview30.confirmationToken }, realNow),
      ).toThrow('Explicit confirmation with a valid preview token is required');

      // Tightening via UPDATE_SETTING is rejected; relaxing and disabling are allowed.
      expect(() => updateSetting('historyRetention', '7d')).toThrow(
        'Explicit confirmation is required to enable History retention',
      );
      updateSetting('historyRetention', '90d');
      expect(storedSettings.historyRetention).toBe('90d');
      updateSetting('historyRetention', 'forever');
      expect(storedSettings.historyRetention).toBe('forever');
    } finally {
      service.close();
    }
  });

  test('validates bounded cutoff math, token expiry, and request payload guards', () => {
    expect(computeBoundedAutoCutoff(1000, null)).toEqual({ effectiveCutoff: 1000, catchingUp: false });
    expect(computeBoundedAutoCutoff(1000 + MS_PER_DAY, 1000)).toEqual({
      effectiveCutoff: 1000 + MS_PER_DAY,
      catchingUp: false,
    });
    expect(computeBoundedAutoCutoff(1000 + 5 * MS_PER_DAY, 1000)).toEqual({
      effectiveCutoff: 1000 + AUTO_RETENTION_MAX_ADVANCE_MS,
      catchingUp: true,
    });

    expect(isHistoryRetentionSetRequest({ retention: '30d', confirmationToken: 'abc' })).toBe(true);
    expect(isHistoryRetentionSetRequest({ retention: '30d', confirmed: true })).toBe(false);
    expect(requiresRetentionConfirmation('forever', '90d')).toBe(true);
    expect(requiresRetentionConfirmation('90d', '7d')).toBe(true);
    expect(requiresRetentionConfirmation('7d', '30d')).toBe(false);
    expect(requiresRetentionConfirmation('30d', 'forever')).toBe(false);

    const gate = new HistoryRetentionConfirmationGate();
    const issuedAt = 1_700_000_000_000;
    const token = gate.issue('30d', issuedAt - 30 * MS_PER_DAY, issuedAt);
    expect(gate.verify(token, '30d', issuedAt + RETENTION_CONFIRMATION_TTL_MS + 1).valid).toBe(false);
    expect(gate.consume(token, '30d', issuedAt).valid).toBe(false);

    let saved: HistoryRetention = 'forever';
    expect(() =>
      applyHistoryRetentionSetting(
        {
          getRetention: () => saved,
          setRetention: (next) => {
            saved = next;
          },
          getSettings: () => ({ ...DEFAULT_SETTINGS, historyRetention: saved }),
        },
        null,
        gate,
        { retention: '30d', confirmationToken: 'any' },
      ),
    ).toThrow('History service is unavailable');
    expect(saved).toBe('forever');
  });
});
