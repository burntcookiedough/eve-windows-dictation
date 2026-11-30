import { Database as BunDatabase } from 'bun:sqlite';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IPC_CHANNELS } from '../src/shared/constants.js';
import {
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
        clockSkewDetected: false,
        newestTimestamp: now,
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

  test('enforces 90, 30, and 7 day cutoffs at exact millisecond boundaries', () => {
    for (const [retention, days] of [
      ['90d', 90],
      ['30d', 30],
      ['7d', 7],
    ] as const) {
      const dbPath = path.join(createTempDir(), `boundary-${retention}.db`);
      const service = new HistoryService(dbPath);
      service.initialize();
      try {
        const cutoff = now - days * MS_PER_DAY;
        service.save(transcription('expired-1ms', cutoff - 1, 'Expired by one millisecond'));
        service.save(transcription('exact-cutoff', cutoff, 'Exact cutoff boundary'));
        service.save(transcription('fresh-1ms', cutoff + 1, 'Fresh by one millisecond'));
        service.save(transcription('newest', now, 'Newest entry'));

        const preview = service.previewRetention(retention, now);
        expect(preview.clockSkewDetected).toBe(false);
        expect(preview.cutoffTimestamp).toBe(cutoff);
        expect(preview.expiredCount).toBe(1);

        const pruned = service.pruneExpiredEntries(retention, now);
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

  test('protects recent entries against a 1-year forward clock jump by anchoring cutoff to newest entry', () => {
    const dbPath = path.join(createTempDir(), 'forward-clock-jump.db');
    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      const savedNow = now;
      service.save(transcription('very-old', savedNow - 45 * MS_PER_DAY, 'Older than 30d from newest'));
      service.save(transcription('recent-10d', savedNow - 10 * MS_PER_DAY, 'Ten days before newest'));
      service.save(transcription('recent-1m', savedNow - 60_000, 'One minute before newest'));
      service.save(transcription('newest', savedNow, 'Newest entry'));

      // Jump wall clock 1 year ahead (e.g., wrong BIOS/VM clock).
      const oneYearAhead = savedNow + 365 * MS_PER_DAY;
      const preview = service.previewRetention('30d', oneYearAhead);
      expect(preview.clockSkewDetected).toBe(false);
      expect(preview.cutoffTimestamp).toBe(savedNow - 30 * MS_PER_DAY);
      expect(preview.expiredCount).toBe(1);

      const pruned = service.pruneExpiredEntries('30d', oneYearAhead);
      expect(pruned.deletedIds).toEqual(['very-old']);
      expect(service.getById('recent-10d')).not.toBeNull();
      expect(service.getById('recent-1m')).not.toBeNull();
      expect(service.getById('newest')).not.toBeNull();

      // With only recent entries (none older than 30d from newest), 0 entries are deleted.
      const prunedAgain = service.pruneExpiredEntries('7d', oneYearAhead);
      expect(prunedAgain.deletedCount).toBe(1); // recent-10d is >7d before newest
      expect(service.getById('recent-1m')).not.toBeNull();
      expect(service.getById('newest')).not.toBeNull();

      const prunedNone = service.pruneExpiredEntries('30d', oneYearAhead);
      expect(prunedNone.deletedCount).toBe(0);
      expect(service.getById('recent-1m')).not.toBeNull();
      expect(service.getById('newest')).not.toBeNull();
    } finally {
      service.close();
    }
  });

  test('skips deletion and surfaces clock-skew status when clock is earlier than newest entry', () => {
    const dbPath = path.join(createTempDir(), 'backward-clock-skew.db');
    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      const skewedNow = now - 1;
      const olderThanSkewedCutoff = skewedNow - 40 * MS_PER_DAY;

      service.save(transcription('very-old', olderThanSkewedCutoff, 'Very old entry'));
      service.save(transcription('newest-entry', now, 'Newest entry'));

      expect(service.getRetentionStatus('30d', skewedNow)).toEqual({
        retention: '30d',
        clockSkewDetected: true,
        newestTimestamp: now,
      });

      const preview = service.previewRetention('30d', skewedNow);
      expect(preview.clockSkewDetected).toBe(true);
      expect(preview.expiredCount).toBe(0);

      const pruned = service.pruneExpiredEntries('30d', skewedNow);
      expect(pruned.deletedCount).toBe(0);
      expect(pruned.deletedIds).toEqual([]);
      expect(pruned.skippedReason).toBe('clock_skew');
      expect(service.getEntryIds()).toHaveLength(2);

      const invalid = service.pruneExpiredEntries('30d', Number.NaN);
      expect(invalid.deletedCount).toBe(0);
      expect(invalid.skippedReason).toBe('invalid_clock');
      expect(service.getEntryIds()).toHaveLength(2);
    } finally {
      service.close();
    }
  });

  test('keeps Insights rollups, word counts, ledger, search, and secure_delete consistent after pruning', () => {
    const dbPath = path.join(createTempDir(), 'rollup-consistency.db');
    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      const cutoff = now - 30 * MS_PER_DAY;
      service.save(transcription('old-day', cutoff - 5 * MS_PER_DAY, 'ancient gamma words', 15, 1500));
      service.save(transcription('shared-expired', cutoff - 1, 'expired alpha words', 20, 2000));
      service.save(transcription('shared-retained', cutoff, 'retained beta words', 25, 2500));
      service.save(transcription('current-retained', now, 'today delta words', 10, 1000));

      const pruned = service.pruneExpiredEntries('30d', now);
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
    } finally {
      service.close();
    }

    // Verify PRAGMA secure_delete and bounded busy_timeout on a fresh connection check via HistoryService.
    const pragmaPath = path.join(createTempDir(), 'pragmas.db');
    const pragmaService = new HistoryService(pragmaPath);
    pragmaService.initialize();
    const internalDb = (pragmaService as unknown as { db: BunBetterSqliteAdapter }).db;
    expect(internalDb.pragma('secure_delete')).toEqual([{ secure_delete: 1 }]);
    expect(internalDb.pragma('busy_timeout')).toEqual([{ timeout: 2000 }]);
    pragmaService.close();
  });

  test('defers startup cleanup off the synchronous path and handles chunked batches (>500)', async () => {
    const dbPath = path.join(createTempDir(), 'deferred-schedule.db');
    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      const realNow = Date.now();
      for (let i = 0; i < 505; i += 1) {
        service.save(transcription(`exp-${i}`, realNow - 40 * MS_PER_DAY - i * 1000, `expired batch ${i}`));
      }
      service.save(transcription('keep-1', realNow, 'kept entry'));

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
      expect(service.getEntryIds()).toHaveLength(506);

      await new Promise((resolve) => setTimeout(resolve, 45));
      expect(service.getEntryIds()).toEqual(['keep-1']);
      expect(events[0]).toBe(505);

      service.save(transcription('aged-later', realNow - 31 * MS_PER_DAY, 'aged out later'));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(service.getById('aged-later')).toBeNull();
      expect(events.length).toBeGreaterThanOrEqual(2);
    } finally {
      service.close();
    }
  });
});

describe('History retention IPC handlers & confirmation token enforcement', () => {
  test('requires valid main-process confirmation token, rejects UPDATE_SETTING enabling/tightening, and rolls back on prune error', async () => {
    const dbPath = path.join(createTempDir(), 'ipc-retention.db');
    const service = new HistoryService(dbPath);
    service.initialize();
    let storedSettings: Settings = { ...DEFAULT_SETTINGS, historyRetention: 'forever' };
    sentMessages.length = 0;

    try {
      const realNow = Date.now();
      service.save(transcription('ipc-expired', realNow - 40 * MS_PER_DAY, 'old entry'));
      service.save(transcription('ipc-kept', realNow - 2 * MS_PER_DAY, 'recent entry'));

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

      // 2. HISTORY_RETENTION_SET rejects malformed requests, missing/bogus/mismatched/replayed tokens.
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

      // Mismatched retention value for issued token is rejected.
      expect(() =>
        retentionIpc.set({ retention: '30d', confirmationToken: preview90.confirmationToken }),
      ).toThrow('Explicit confirmation with a valid preview token is required');
      expect(storedSettings.historyRetention).toBe('forever');

      // 3. Previewing '30d' issues token and checking status does not invalidate it.
      const preview30 = retentionIpc.preview('30d');
      expect(preview30.expiredCount).toBe(1);
      expect(typeof preview30.confirmationToken).toBe('string');
      expect(retentionIpc.status()).toMatchObject({ retention: 'forever', clockSkewDetected: false });

      // 4. Setting persists only after cleanup succeeds (simulate SQLITE_BUSY / failure).
      const originalPrune = service.pruneExpiredEntries.bind(service);
      let failOnce = true;
      service.pruneExpiredEntries = ((retention: HistoryRetention, at?: number) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return originalPrune(retention, at);
      }) as typeof service.pruneExpiredEntries;

      expect(() =>
        retentionIpc.set({ retention: '30d', confirmationToken: preview30.confirmationToken }),
      ).toThrow('SQLITE_BUSY');
      expect(storedSettings.historyRetention).toBe('forever');
      expect(service.getEntryIds()).toHaveLength(2);
      expect(sentMessages).toEqual([]);

      // Retrying with the still-valid token succeeds, broadcasts updates, and consumes the token.
      const applied = retentionIpc.set({
        retention: '30d',
        confirmationToken: preview30.confirmationToken,
      });
      expect(applied.settings.historyRetention).toBe('30d');
      expect(applied.pruned.deletedCount).toBe(1);
      expect(applied.pruned.deletedIds).toEqual(['ipc-expired']);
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
