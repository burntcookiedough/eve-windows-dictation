import { Database as BunDatabase } from 'bun:sqlite';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IPC_CHANNELS } from '../src/shared/constants.js';
import {
  getAutoRetentionThreshold,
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
        skippedReason: 'retention_forever',
      });
      expect(service.getEntryIds()).toHaveLength(3);
    } finally {
      service.close();
    }
  });

  test('enforces 90, 30, and 7 day now-based cutoffs at exact millisecond boundaries', () => {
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
        expect(preview.expiredCount).toBe(1);

        const pruned = service.pruneExpiredEntries(retention, now, { automatic: true });
        expect(pruned.deletedCount).toBe(1);
        expect(pruned.deletedIds).toEqual(['expired-1ms']);
        expect(service.getById('expired-1ms')).toBeNull();
        expect(service.getById('exact-cutoff')).not.toBeNull();
        expect(service.getById('fresh-1ms')).not.toBeNull();
        expect(service.getById('newest')).not.toBeNull();
      } finally {
        service.close();
      }
    }
  });

  test('pauses and deletes nothing on a 1-year forward clock jump', () => {
    const dbPath = path.join(createTempDir(), 'forward-jump-guard.db');
    const priorEntries = Array.from({ length: 25 }, (_, i) =>
      transcription(`recent-${i}`, now - i * 3600_000, `Recent dictation ${i}`),
    );
    seedPriorSession(dbPath, priorEntries);

    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      const oneYearAhead = now + 365 * MS_PER_DAY;
      const result = service.pruneExpiredEntries('30d', oneYearAhead, { automatic: true });

      expect(result).toEqual({
        retention: '30d',
        deletedCount: 0,
        deletedIds: [],
        pausedCount: 25,
        threshold: 20,
        skippedReason: 'mass_deletion_guard',
      });
      expect(service.getEntryIds()).toHaveLength(25);
      expect(service.getRetentionStatus('30d')).toEqual({
        retention: '30d',
        pausedCount: 25,
        maxAutoDeletedCount: 0,
        threshold: 20,
      });
    } finally {
      service.close();
    }
  });

  test('normal daily automatic run deletes about a day of expired entries and persists maxAutoDeletedCount', () => {
    const dbPath = path.join(createTempDir(), 'normal-daily.db');
    const expiredDay = Array.from({ length: 8 }, (_, i) =>
      transcription(`day-old-${i}`, now - 31 * MS_PER_DAY + i * 60_000, `Day old ${i}`),
    );
    const retained = Array.from({ length: 6 }, (_, i) =>
      transcription(`fresh-${i}`, now - i * MS_PER_DAY, `Fresh ${i}`),
    );
    seedPriorSession(dbPath, [...expiredDay, ...retained]);

    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      const result = service.pruneExpiredEntries('30d', now, { automatic: true });
      expect(result.deletedCount).toBe(8);
      expect(result.skippedReason).toBeUndefined();
      expect(service.getEntryIds()).toHaveLength(6);
      expect(service.getRetentionStatus('30d')).toEqual({
        retention: '30d',
        pausedCount: 0,
        maxAutoDeletedCount: 8,
        threshold: 20,
      });
    } finally {
      service.close();
    }

    // Reopen to verify maxAutoDeletedCount persisted.
    const reopened = new HistoryService(dbPath);
    reopened.initialize();
    try {
      expect(reopened.getRetentionStatus('30d').maxAutoDeletedCount).toBe(8);
    } finally {
      reopened.close();
    }
  });

  test('enforces exact mass-deletion threshold boundaries max(20, 2 * maxPreviousAutoDeleted)', () => {
    expect(getAutoRetentionThreshold(0)).toBe(20);
    expect(getAutoRetentionThreshold(10)).toBe(20);
    expect(getAutoRetentionThreshold(11)).toBe(22);

    const dbPath = path.join(createTempDir(), 'threshold-boundaries.db');
    // First batch: 21 expired entries (> initial threshold 20) must pause.
    seedPriorSession(
      dbPath,
      Array.from({ length: 21 }, (_, i) =>
        transcription(`batch1-${i}`, now - 40 * MS_PER_DAY - i * 1000, `Batch1 ${i}`),
      ),
    );

    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      const blocked21 = service.pruneExpiredEntries('30d', now, { automatic: true });
      expect(blocked21.skippedReason).toBe('mass_deletion_guard');
      expect(blocked21.deletedCount).toBe(0);
      expect(blocked21.pausedCount).toBe(21);
      expect(blocked21.threshold).toBe(20);
    } finally {
      service.close();
    }

    // Delete 1 entry manually via a separate DB so exactly 20 remain, which matches threshold 20.
    const db2Path = path.join(createTempDir(), 'threshold-exact-20-40.db');
    seedPriorSession(
      db2Path,
      Array.from({ length: 20 }, (_, i) =>
        transcription(`exact20-${i}`, now - 40 * MS_PER_DAY - i * 1000, `Exact20 ${i}`),
      ),
    );

    const s2 = new HistoryService(db2Path);
    s2.initialize();
    try {
      const allowed20 = s2.pruneExpiredEntries('30d', now, { automatic: true });
      expect(allowed20.deletedCount).toBe(20);
      expect(s2.getRetentionStatus('30d')).toEqual({
        retention: '30d',
        pausedCount: 0,
        maxAutoDeletedCount: 20,
        threshold: 40,
      });
    } finally {
      s2.close();
    }

    // Now threshold is 40: 41 entries must pause, 40 entries must succeed.
    seedPriorSession(
      db2Path,
      Array.from({ length: 41 }, (_, i) =>
        transcription(`batch41-${i}`, now - 40 * MS_PER_DAY - i * 1000, `Batch41 ${i}`),
      ),
    );
    const s3 = new HistoryService(db2Path);
    s3.initialize();
    try {
      const blocked41 = s3.pruneExpiredEntries('30d', now, { automatic: true });
      expect(blocked41.skippedReason).toBe('mass_deletion_guard');
      expect(blocked41.pausedCount).toBe(41);
      expect(blocked41.threshold).toBe(40);
      expect(s3.getEntryIds()).toHaveLength(41);

      // Remove one manually so 40 remain -> allowed at exact boundary 40.
      s3.delete('batch41-40');
      const allowed40 = s3.pruneExpiredEntries('30d', now, { automatic: true });
      expect(allowed40.deletedCount).toBe(40);
      expect(s3.getRetentionStatus('30d')).toEqual({
        retention: '30d',
        pausedCount: 0,
        maxAutoDeletedCount: 40,
        threshold: 80,
      });
    } finally {
      s3.close();
    }
  });

  test('never auto-deletes entries created during the current app session', () => {
    const dbPath = path.join(createTempDir(), 'current-session-guard.db');
    seedPriorSession(dbPath, [
      transcription('prior-expired', now - 40 * MS_PER_DAY, 'Prior session expired'),
      transcription('prior-recent', now - 2 * MS_PER_DAY, 'Prior session recent'),
    ]);

    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      // Simulate an entry saved in the current app session (even with a timestamp older than cutoff if clock jumps).
      service.save(transcription('current-session-old', now - 45 * MS_PER_DAY, 'Current session entry'));

      const autoResult = service.pruneExpiredEntries('30d', now, { automatic: true });
      expect(autoResult.deletedCount).toBe(1);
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
      const nextResult = nextSession.pruneExpiredEntries('30d', now, { automatic: true });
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
      transcription('old-day', cutoff - 5 * MS_PER_DAY, 'ancient gamma words', 15, 1500),
      transcription('shared-expired', cutoff - 1, 'expired alpha words', 20, 2000),
      transcription('shared-retained', cutoff, 'retained beta words', 25, 2500),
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

describe('History retention IPC handlers, confirm-from-banner, and token enforcement', () => {
  test('confirms paused mass-deletion from banner via preview + one-time token without raising auto threshold', () => {
    const dbPath = path.join(createTempDir(), 'confirm-from-banner.db');
    const realNow = Date.now();
    seedPriorSession(
      dbPath,
      [
        ...Array.from({ length: 25 }, (_, i) =>
          transcription(`paused-${i}`, realNow - 40 * MS_PER_DAY - i * 1000, `Paused ${i}`),
        ),
        transcription('kept', realNow - 2 * MS_PER_DAY, 'Recent entry'),
      ],
    );

    const service = new HistoryService(dbPath);
    service.initialize();
    let storedSettings: Settings = { ...DEFAULT_SETTINGS, historyRetention: '30d' };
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

      // Automatic cleanup pauses because 25 > 20.
      const autoPaused = service.pruneExpiredEntries('30d', realNow, { automatic: true });
      expect(autoPaused.skippedReason).toBe('mass_deletion_guard');
      expect(retentionIpc.status()).toEqual({
        retention: '30d',
        pausedCount: 25,
        maxAutoDeletedCount: 0,
        threshold: 20,
      });

      // Confirming without preview token is rejected while paused.
      expect(() => retentionIpc.set({ retention: '30d' })).toThrow(
        'Explicit confirmation with a valid preview token is required',
      );
      expect(service.getEntryIds()).toHaveLength(26);

      // Banner "Review and confirm" previews and confirms with the one-time token.
      const preview = retentionIpc.preview('30d', realNow);
      expect(preview.expiredCount).toBe(25);
      expect(typeof preview.confirmationToken).toBe('string');

      const confirmed = retentionIpc.set(
        { retention: '30d', confirmationToken: preview.confirmationToken },
        realNow,
      );
      expect(confirmed.pruned.deletedCount).toBe(25);
      expect(service.getEntryIds()).toEqual(['kept']);

      // Paused banner clears and maxAutoDeletedCount stays 0 (manual confirmation is exempt).
      expect(retentionIpc.status()).toEqual({
        retention: '30d',
        pausedCount: 0,
        maxAutoDeletedCount: 0,
        threshold: 20,
      });
    } finally {
      service.close();
    }
  });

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

      // 2. HISTORY_RETENTION_SET rejects malformed requests, missing/bogus/mismatched tokens.
      expect(() => retentionIpc.set({ retention: '30d', confirmed: true })).toThrow('Invalid history retention request');
      expect(() => retentionIpc.set({ retention: '30d' })).toThrow(
        'Explicit confirmation with a valid preview token is required',
      );
      expect(() => retentionIpc.set({ retention: '30d', confirmationToken: 'forged-token' })).toThrow(
        'Explicit confirmation with a valid preview token is required',
      );

      const preview90 = retentionIpc.preview('90d');
      expect(typeof preview90.confirmationToken).toBe('string');
      expect(preview90.expiredCount).toBe(0);

      expect(() =>
        retentionIpc.set({ retention: '30d', confirmationToken: preview90.confirmationToken }),
      ).toThrow('Explicit confirmation with a valid preview token is required');
      expect(storedSettings.historyRetention).toBe('forever');

      // 3. Initial enabling preview counts all 505 expired entries (>20 auto threshold, exempt when user-confirmed).
      const preview30 = retentionIpc.preview('30d');
      expect(preview30.expiredCount).toBe(505);
      expect(typeof preview30.confirmationToken).toBe('string');
      expect(retentionIpc.status()).toEqual({
        retention: 'forever',
        pausedCount: 0,
        maxAutoDeletedCount: 0,
        threshold: 20,
      });

      // 4. Setting persists only after cleanup succeeds (simulate SQLITE_BUSY / failure).
      const originalPrune = service.pruneExpiredEntries.bind(service);
      let failOnce = true;
      service.pruneExpiredEntries = ((
        retention: HistoryRetention,
        at?: number,
        opts?: { automatic?: boolean },
      ) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return originalPrune(retention, at, opts);
      }) as typeof service.pruneExpiredEntries;

      expect(() =>
        retentionIpc.set({ retention: '30d', confirmationToken: preview30.confirmationToken }),
      ).toThrow('SQLITE_BUSY');
      expect(storedSettings.historyRetention).toBe('forever');
      expect(service.getEntryIds()).toHaveLength(506);
      expect(sentMessages).toEqual([]);

      // Retrying with the still-valid token succeeds (handles >500 chunked delete), broadcasts updates, and consumes token.
      const applied = retentionIpc.set({
        retention: '30d',
        confirmationToken: preview30.confirmationToken,
      });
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
        retentionIpc.set({ retention: '7d', confirmationToken: preview30.confirmationToken }),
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

  test('validates confirmation token expiry and request payload guards', () => {
    expect(isHistoryRetentionSetRequest({ retention: '30d', confirmationToken: 'abc' })).toBe(true);
    expect(isHistoryRetentionSetRequest({ retention: '30d', confirmed: true })).toBe(false);
    expect(requiresRetentionConfirmation('forever', '90d')).toBe(true);
    expect(requiresRetentionConfirmation('90d', '7d')).toBe(true);
    expect(requiresRetentionConfirmation('7d', '30d')).toBe(false);
    expect(requiresRetentionConfirmation('30d', 'forever')).toBe(false);

    const gate = new HistoryRetentionConfirmationGate();
    const issuedAt = 1_700_000_000_000;
    const token = gate.issue('30d', issuedAt);
    expect(gate.verify(token, '30d', issuedAt + RETENTION_CONFIRMATION_TTL_MS + 1)).toBe(false);
    expect(gate.consume(token, '30d', issuedAt)).toBe(false);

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
