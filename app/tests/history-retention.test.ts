import { Database as BunDatabase } from 'bun:sqlite';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IPC_CHANNELS } from '../src/shared/constants.js';
import {
  AUTO_RETENTION_MAX_ADVANCE_MS,
  AUTO_RETENTION_MIN_INTERVAL_MS,
  computeBoundedAutoCutoff,
  getRetentionCutoffTimestamp,
  isHistoryRetention,
  isHistoryRetentionSetRequest,
  isRetentionLengthening,
  MS_PER_DAY,
  MS_PER_HOUR,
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

  private txDepth = 0;

  transaction<T extends (...args: never[]) => unknown>(fn: T): T & { immediate: T } {
    const execTx = (beginSql: string, ...args: Parameters<T>): ReturnType<T> => {
      const depth = this.txDepth;
      const savepoint = `sp_${depth}`;
      this.inner.exec(depth === 0 ? beginSql : `SAVEPOINT ${savepoint}`);
      this.txDepth += 1;
      try {
        const result = fn(...args);
        this.inner.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
        return result as ReturnType<T>;
      } catch (error) {
        try {
          if (depth === 0) {
            this.inner.exec('ROLLBACK');
          } else {
            this.inner.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            this.inner.exec(`RELEASE SAVEPOINT ${savepoint}`);
          }
        } catch {
          // Ignore rollback error after failed transaction.
        }
        throw error;
      } finally {
        this.txDepth -= 1;
      }
    };
    const runTx = ((...args: Parameters<T>) => execTx('BEGIN', ...args)) as T & { immediate: T };
    runTx.immediate = ((...args: Parameters<T>) => execTx('BEGIN IMMEDIATE', ...args)) as T;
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
    const internalDb = (seeder as unknown as { db: BunBetterSqliteAdapter }).db;
    internalDb.transaction(() => {
      for (const entry of entries) {
        seeder.save(entry);
      }
    })();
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
        paused: false,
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
        const result = enableRetentionInTest(service, retention, now);
        expect(result.pruned.deletedCount).toBe(2);
        expect(result.pruned.deletedIds).toEqual(['expired-1ms', 'exact-cutoff']);
        expect(service.getById('expired-1ms')).toBeNull();
        expect(service.getById('exact-cutoff')).toBeNull();
        expect(service.getById('fresh-1ms')).not.toBeNull();
        expect(service.getById('newest')).not.toBeNull();
        expect(service.getRetentionStatus(retention, now).lastAutoCutoff).toBe(cutoff);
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

      // Run 7 daily automatic cleanups from day -6 through day 0; each deletes one day's 100 entries and stays unpaused.
      for (let day = -6; day <= 0; day += 1) {
        const runAt = now + day * MS_PER_DAY;
        const result = service.pruneExpiredEntries('30d', runAt, { automatic: true });
        expect(result.catchingUp).toBe(false);
        expect(result.paused).toBe(false);
        expect(result.deletedCount).toBe(100);
        const status = service.getRetentionStatus('30d', runAt);
        expect(status.catchingUp).toBe(false);
        expect(status.paused).toBe(false);
      }

      // All 700 expired entries are gone; all 100 recent entries remain.
      expect(service.getEntryIds()).toHaveLength(100);
    } finally {
      service.close();
    }
  });

  test('lengthening (e.g. 7d to 30d) deletes nothing even with clock a year ahead, keeps lastAutoCutoff, and later passes clean eligible rows behind checkpoint', () => {
    const dbPath = path.join(createTempDir(), 'lengthening.db');
    const entries: TranscriptionEntry[] = [
      transcription('expired-8d', now - 8 * MS_PER_DAY, 'Older than 7d'),
      transcription('kept-5d', now - 5 * MS_PER_DAY, 'Within 7d'),
      transcription('kept-1m', now - 60_000, 'One minute ago'),
    ];
    seedPriorSession(dbPath, entries);

    const service = new HistoryService(dbPath);
    service.initialize();
    let current: HistoryRetention = 'forever';
    try {
      const ipc = createHistoryRetentionIpcHandlers({
        getRetention: () => current,
        setRetention: (next) => {
          current = next;
        },
        getSettings: () => ({ ...DEFAULT_SETTINGS, historyRetention: current }),
        getHistoryService: () => service,
      });

      const preview7d = ipc.preview('7d', now);
      ipc.set({ retention: '7d', confirmationToken: preview7d.confirmationToken }, now);
      service.save(transcription('current-session', now, 'Current session entry'));
      service.save(transcription('current-session-backdated', now - 35 * MS_PER_DAY, 'Protected in session'));
      const savedCutoff = now - 7 * MS_PER_DAY;
      expect(ipc.status(now).lastAutoCutoff).toBe(savedCutoff);

      // Lengthen 7d -> 30d under a +1-year clock: no token needed, deletes nothing, keeps lastAutoCutoff.
      const oneYearAhead = now + 365 * MS_PER_DAY;
      const lengthened = ipc.set({ retention: '30d' }, oneYearAhead);
      expect(lengthened.settings.historyRetention).toBe('30d');
      expect(lengthened.pruned.deletedCount).toBe(0);
      expect(lengthened.pruned.skippedReason).toBe('lengthened');
      expect(service.getEntryIds()).toEqual([
        'current-session',
        'kept-1m',
        'kept-5d',
        'current-session-backdated',
      ]);
      expect(ipc.status(now).lastAutoCutoff).toBe(savedCutoff);

      // Next automatic run on restart (outside current session) prunes eligible row <= targetCutoff even behind checkpoint,
      // while leaving recent entries intact and preserving lastAutoCutoff.
      service.close();
      const nextSession = new HistoryService(dbPath);
      nextSession.initialize();
      try {
        const dayAfter = nextSession.pruneExpiredEntries('30d', now + MS_PER_DAY, { automatic: true });
        expect(dayAfter.deletedIds).toEqual(['current-session-backdated']);
        expect(nextSession.getRetentionStatus('30d', now + MS_PER_DAY).lastAutoCutoff).toBe(savedCutoff);

        const after25d = nextSession.pruneExpiredEntries('30d', now + 25 * MS_PER_DAY, { automatic: true });
        expect(after25d.deletedIds).toEqual(['kept-5d']);
        expect(nextSession.getById('kept-1m')).not.toBeNull();
      } finally {
        nextSession.close();
      }
    } finally {
      try {
        service.close();
      } catch {
        // Already closed above after reopen.
      }
    }
  });

  test('missing, text-corrupt, or fractional lastAutoCutoff does no automatic deletion and requires re-confirmation', () => {
    for (const mode of ['missing', 'corrupt', 'fractional'] as const) {
      const dbPath = path.join(createTempDir(), `meta-${mode}.db`);
      seedPriorSession(
        dbPath,
        Array.from({ length: 20 }, (_, i) => transcription(`recent-${i}`, now - i * 3600_000, `Recent ${i}`)),
      );

      const service = new HistoryService(dbPath);
      service.initialize();
      let current: HistoryRetention = 'forever';
      try {
        const ipc = createHistoryRetentionIpcHandlers({
          getRetention: () => current,
          setRetention: (next) => {
            current = next;
          },
          getSettings: () => ({ ...DEFAULT_SETTINGS, historyRetention: current }),
          getHistoryService: () => service,
        });
        const initialPreview = ipc.preview('30d', now);
        ipc.set({ retention: '30d', confirmationToken: initialPreview.confirmationToken }, now);

        const internalDb = (service as unknown as { db: BunBetterSqliteAdapter }).db;
        if (mode === 'missing') {
          internalDb.prepare("DELETE FROM history_retention_meta WHERE key = 'last_auto_cutoff'").run();
        } else if (mode === 'corrupt') {
          internalDb.prepare("INSERT OR REPLACE INTO history_retention_meta (key, value) VALUES ('last_auto_cutoff', 'garbage')").run();
        } else {
          internalDb.prepare("INSERT OR REPLACE INTO history_retention_meta (key, value) VALUES ('last_auto_cutoff', 0.5)").run();
        }

        const status = ipc.status(now + 365 * MS_PER_DAY);
        expect(status.lastAutoCutoff).toBeNull();
        expect(status.paused).toBe(true);
        expect(status.pauseReason).toBe('missing_cutoff');

        const autoRun = service.pruneExpiredEntries('30d', now + 365 * MS_PER_DAY, { automatic: true });
        expect(autoRun.deletedCount).toBe(0);
        expect(autoRun.paused).toBe(true);
        expect(autoRun.pauseReason).toBe('missing_cutoff');
        expect(autoRun.skippedReason).toBe('missing_last_auto_cutoff');
        expect(service.getEntryIds()).toHaveLength(20);

        // User reviews & confirms on restored clock -> sets lastAutoCutoff and clears pause.
        const reviewPreview = ipc.preview('30d', now + 60_000);
        expect(typeof reviewPreview.confirmationToken).toBe('string');
        ipc.set({ retention: '30d', confirmationToken: reviewPreview.confirmationToken }, now + 60_000);
        const restoredStatus = ipc.status(now + 60_000);
        expect(restoredStatus.paused).toBe(false);
        expect(restoredStatus.lastAutoCutoff).toBe(now + 60_000 - 30 * MS_PER_DAY);
      } finally {
        service.close();
      }
    }
  });

  test('4 quick relaunches advance at most once and future lastAutoRunAt skips', () => {
    const dbPath = path.join(createTempDir(), 'relaunch-cooldown.db');
    seedPriorSession(dbPath, [
      transcription('d6', now - 6 * MS_PER_DAY, 'Day -6'),
      transcription('d4', now - 4 * MS_PER_DAY, 'Day -4'),
      transcription('d2', now - 2 * MS_PER_DAY, 'Day -2'),
      transcription('d0', now, 'Today'),
    ]);

    const initService = new HistoryService(dbPath);
    initService.initialize();
    try {
      enableRetentionInTest(initService, '7d', now);
    } finally {
      initService.close();
    }

    const oneYearAhead = now + 365 * MS_PER_DAY;
    for (let launch = 0; launch < 4; launch += 1) {
      const relaunchService = new HistoryService(dbPath);
      relaunchService.initialize();
      try {
        const res = relaunchService.pruneExpiredEntries('7d', oneYearAhead + launch * 60_000, { automatic: true });
        if (launch === 0) {
          expect(res.effectiveCutoff).toBe(now - 5 * MS_PER_DAY);
          expect(res.deletedIds).toEqual(['d6']);
        } else {
          expect(res.deletedCount).toBe(0);
          expect(res.skippedReason).toBe('cooldown_active');
          expect(res.effectiveCutoff).toBe(now - 5 * MS_PER_DAY);
        }
      } finally {
        relaunchService.close();
      }
    }

    // If the clock is later corrected behind lastAutoRunAt, status and automatic run report paused (clock_jump).
    const backwardService = new HistoryService(dbPath);
    backwardService.initialize();
    try {
      const backwardStatus = backwardService.getRetentionStatus('7d', now + 2 * MS_PER_DAY);
      expect(backwardStatus.paused).toBe(true);
      expect(backwardStatus.pauseReason).toBe('clock_jump');
      expect(backwardStatus.catchingUp).toBe(false);

      const backwardRes = backwardService.pruneExpiredEntries('7d', now + 2 * MS_PER_DAY, { automatic: true });
      expect(backwardRes.deletedCount).toBe(0);
      expect(backwardRes.paused).toBe(true);
      expect(backwardRes.pauseReason).toBe('clock_jump');
      expect(backwardRes.catchingUp).toBe(false);
      expect(backwardRes.skippedReason).toBe('cooldown_future_clock');
    } finally {
      backwardService.close();
    }
  });

  test('one run at +1 year followed by corrected clock shows paused and resumes normal cleanup after confirm', () => {
    const dbPath = path.join(createTempDir(), 'future-last-run-pause.db');
    seedPriorSession(dbPath, [
      transcription('oldest-29d', now - 29 * MS_PER_DAY, 'Oldest -29d'),
      transcription('day-27d', now - 27 * MS_PER_DAY, 'Becomes expired on day 3 real time'),
      transcription('today', now, 'Today entry'),
    ]);

    const service = new HistoryService(dbPath);
    service.initialize();
    let retention: HistoryRetention = 'forever';
    try {
      const ipc = createHistoryRetentionIpcHandlers({
        getRetention: () => retention,
        setRetention: (next) => {
          retention = next;
        },
        getSettings: () => ({ ...DEFAULT_SETTINGS, historyRetention: retention }),
        getHistoryService: () => service,
      });

      const initPreview = ipc.preview('30d', now);
      ipc.set({ retention: '30d', confirmationToken: initPreview.confirmationToken }, now);

      // Single run with clock +1 year ahead deletes oldest 48h and stores future lastAutoRunAt.
      const jumpRun = service.pruneExpiredEntries('30d', now + 365 * MS_PER_DAY, { automatic: true });
      expect(jumpRun.deletedIds).toEqual(['oldest-29d']);
      expect(jumpRun.catchingUp).toBe(true);
      expect(jumpRun.paused).toBe(false);

      // Clock is corrected back to real time (now + 1 day): status & next run must show PAUSED (not catchingUp).
      const correctedAt = now + MS_PER_DAY;
      const correctedStatus = ipc.status(correctedAt);
      expect(correctedStatus.paused).toBe(true);
      expect(correctedStatus.pauseReason).toBe('clock_jump');
      expect(correctedStatus.catchingUp).toBe(false);

      const skippedRun = service.pruneExpiredEntries('30d', correctedAt, { automatic: true });
      expect(skippedRun.deletedCount).toBe(0);
      expect(skippedRun.paused).toBe(true);
      expect(skippedRun.pauseReason).toBe('clock_jump');
      expect(skippedRun.catchingUp).toBe(false);
      expect(skippedRun.skippedReason).toBe('cooldown_future_clock');

      // Reviewing & confirming resets future lastAutoRunAt and resumes normal automatic cleanup.
      const confirmPreview = ipc.preview('30d', correctedAt);
      expect(typeof confirmPreview.confirmationToken).toBe('string');
      const confirmed = ipc.set(
        { retention: '30d', confirmationToken: confirmPreview.confirmationToken },
        correctedAt,
      );
      expect(confirmed.pruned.paused).toBe(false);
      expect(ipc.status(correctedAt).paused).toBe(false);
      expect(ipc.status(correctedAt).catchingUp).toBe(false);

      const day3Run = service.pruneExpiredEntries('30d', now + 3 * MS_PER_DAY, { automatic: true });
      expect(day3Run.paused).toBe(false);
      expect(day3Run.deletedIds).toEqual(['day-27d']);
      expect(service.getEntryIds()).toEqual(['today']);
    } finally {
      service.close();
    }
  });

  test('a persistent 1-year jump pauses after 3 runs, losing at most 3x48h of the oldest entries and none of the recent ones', () => {
    for (const count of [2, 15, 25]) {
      const dbPath = path.join(createTempDir(), `jump-${count}.db`);
      const entries: TranscriptionEntry[] = [
        transcription('oldest-29d', now - 29 * MS_PER_DAY, 'Oldest -29d'),
        transcription('recent-1m', now - 60_000, 'One minute ago'),
      ];
      if (count > 2) {
        entries.push(transcription('oldest-25d', now - 25 * MS_PER_DAY, 'Within 3x48h window'));
      }
      for (let i = 0; i < count - 3; i += 1) {
        entries.push(transcription(`recent-${i}`, now - 10 * MS_PER_DAY + i * 60_000, `Recent ${i}`));
      }
      seedPriorSession(dbPath, entries);

      const expectedRemaining = count === 2 ? 1 : count - 2;

      const service = new HistoryService(dbPath);
      service.initialize();
      try {
        enableRetentionInTest(service, '30d', now);
        const jumpBase = now + 365 * MS_PER_DAY;

        // 3 automatic runs spaced >= 20h apart under persistent +1y clock jump -> pauses on run 3.
        const run1 = service.pruneExpiredEntries('30d', jumpBase, { automatic: true });
        expect(run1.paused).toBe(false);
        expect(run1.catchingUp).toBe(true);
        expect(run1.effectiveCutoff).toBe(now - 28 * MS_PER_DAY);

        const run2 = service.pruneExpiredEntries('30d', jumpBase + MS_PER_DAY, { automatic: true });
        expect(run2.paused).toBe(false);
        expect(run2.catchingUp).toBe(true);
        expect(run2.effectiveCutoff).toBe(now - 26 * MS_PER_DAY);

        const run3 = service.pruneExpiredEntries('30d', jumpBase + 2 * MS_PER_DAY, { automatic: true });
        expect(run3.paused).toBe(true);
        expect(run3.pauseReason).toBe('clock_jump');
        expect(run3.catchingUp).toBe(false);
        expect(run3.effectiveCutoff).toBe(now - 24 * MS_PER_DAY);

        // Run 4 and Run 5 stay paused and advance nothing; all recent entries remain untouched.
        const run4 = service.pruneExpiredEntries('30d', jumpBase + 3 * MS_PER_DAY, { automatic: true });
        expect(run4.deletedCount).toBe(0);
        expect(run4.paused).toBe(true);
        expect(run4.skippedReason).toBe('paused_needs_confirmation');
        expect(run4.effectiveCutoff).toBe(now - 24 * MS_PER_DAY);
        expect(service.getById('recent-1m')).not.toBeNull();
        expect(service.getEntryIds()).toHaveLength(expectedRemaining);
      } finally {
        service.close();
      }
    }
  });

  test('catch-up after offline gaps clears catching-up note when no expired entries remain and completes via confirm after pause', () => {
    // Part A: 10 days offline where oldest entries finish deleting in 2 runs -> note clears immediately when nothing <= target remains.
    const sparseDbPath = path.join(createTempDir(), 'catchup-sparse-10d.db');
    const enableAt = now - 10 * MS_PER_DAY;
    seedPriorSession(sparseDbPath, [
      transcription('old-0', enableAt - 29 * MS_PER_DAY, 'Day 0'),
      transcription('old-1', enableAt - 27 * MS_PER_DAY, 'Day 2'),
      transcription('kept-recent', now - 5 * MS_PER_DAY, 'Kept recent'),
    ]);

    const sparse = new HistoryService(sparseDbPath);
    sparse.initialize();
    try {
      enableRetentionInTest(sparse, '30d', enableAt);
      const r1 = sparse.pruneExpiredEntries('30d', now, { automatic: true });
      expect(r1.deletedIds).toEqual(['old-0']);
      expect(r1.catchingUp).toBe(true);
      expect(sparse.getRetentionStatus('30d', now).catchingUp).toBe(true);

      // Run 2 deletes old-1; now 0 entries remain <= targetCutoff, so catchingUp note hides immediately.
      const r2 = sparse.pruneExpiredEntries('30d', now + MS_PER_DAY, { automatic: true });
      expect(r2.deletedIds).toEqual(['old-1']);
      expect(r2.catchingUp).toBe(false);
      expect(sparse.getRetentionStatus('30d', now + MS_PER_DAY).catchingUp).toBe(false);
      expect(sparse.getEntryIds()).toEqual(['kept-recent']);
    } finally {
      sparse.close();
    }

    // Part B: 4 days offline with daily entries -> completes in 3 runs automatically and note clears.
    const autoCompleteDbPath = path.join(createTempDir(), 'catchup-4d.db');
    const offlineEnableAt = now - 4 * MS_PER_DAY;
    seedPriorSession(autoCompleteDbPath, [
      transcription('off-0', offlineEnableAt - 29 * MS_PER_DAY, 'Off 0'),
      transcription('off-1', offlineEnableAt - 27 * MS_PER_DAY, 'Off 1'),
      transcription('off-2', offlineEnableAt - 25.5 * MS_PER_DAY, 'Off 2'),
      transcription('off-recent', now, 'Fresh'),
    ]);
    const autoSvc = new HistoryService(autoCompleteDbPath);
    autoSvc.initialize();
    try {
      enableRetentionInTest(autoSvc, '30d', offlineEnableAt);
      const step1 = autoSvc.pruneExpiredEntries('30d', now, { automatic: true });
      expect(step1.catchingUp).toBe(true);
      const step2 = autoSvc.pruneExpiredEntries('30d', now + MS_PER_DAY, { automatic: true });
      expect(step2.catchingUp).toBe(true);
      const step3 = autoSvc.pruneExpiredEntries('30d', now + 2 * MS_PER_DAY, { automatic: true });
      expect(step3.catchingUp).toBe(false);
      expect(step3.paused).toBe(false);
      expect(autoSvc.getEntryIds()).toEqual(['off-recent']);
      expect(autoSvc.getRetentionStatus('30d', now + 2 * MS_PER_DAY).catchingUp).toBe(false);
    } finally {
      autoSvc.close();
    }

    // Part C: 10 days offline with entries across all 10 days pauses after 3 catch-up runs; preview + confirm completes cleanup & clears banner.
    const fullDbPath = path.join(createTempDir(), 'catchup-full-10d.db');
    const fullEnableAt = now - 10 * MS_PER_DAY;
    seedPriorSession(
      fullDbPath,
      Array.from({ length: 12 }, (_, d) =>
        transcription(`day-${d}`, fullEnableAt - (29 - d) * MS_PER_DAY, `Day ${d}`),
      ),
    );
    const fullSvc = new HistoryService(fullDbPath);
    fullSvc.initialize();
    let fullRetention: HistoryRetention = 'forever';
    try {
      const ipc = createHistoryRetentionIpcHandlers({
        getRetention: () => fullRetention,
        setRetention: (next) => {
          fullRetention = next;
        },
        getSettings: () => ({ ...DEFAULT_SETTINGS, historyRetention: fullRetention }),
        getHistoryService: () => fullSvc,
      });
      const initPrev = ipc.preview('30d', fullEnableAt);
      ipc.set({ retention: '30d', confirmationToken: initPrev.confirmationToken }, fullEnableAt);

      const p1 = fullSvc.pruneExpiredEntries('30d', now, { automatic: true });
      expect(p1.catchingUp).toBe(true);
      expect(p1.paused).toBe(false);
      const p2 = fullSvc.pruneExpiredEntries('30d', now + MS_PER_DAY, { automatic: true });
      expect(p2.catchingUp).toBe(true);
      expect(p2.paused).toBe(false);
      const p3 = fullSvc.pruneExpiredEntries('30d', now + 2 * MS_PER_DAY, { automatic: true });
      expect(p3.paused).toBe(true);
      expect(p3.pauseReason).toBe('clock_jump');

      const review = ipc.preview('30d', now + 3 * MS_PER_DAY);
      expect(typeof review.confirmationToken).toBe('string');
      const confirmed = ipc.set(
        { retention: '30d', confirmationToken: review.confirmationToken },
        now + 3 * MS_PER_DAY,
      );
      expect(confirmed.pruned.paused).toBe(false);
      expect(confirmed.pruned.catchingUp).toBe(false);
      expect(fullSvc.getEntryIds()).toEqual([]);
      const finalStatus = ipc.status(now + 3 * MS_PER_DAY);
      expect(finalStatus.paused).toBe(false);
      expect(finalStatus.catchingUp).toBe(false);
      expect(finalStatus.lastAutoRunAt).toBeNull();
    } finally {
      fullSvc.close();
    }
  });

  test('HistoryView exposes pause banner, clock hint in confirm dialog, and Delete N & apply wording when shortening', () => {
    const historyView = readFileSync(new URL('../src/renderer/app/views/HistoryView.svelte', import.meta.url), 'utf8');
    expect(historyView).toContain('data-history-retention-paused');
    expect(historyView).toContain('data-history-retention-review');
    expect(historyView).toContain('Review and confirm');
    expect(historyView).toContain('data-history-retention-catching-up');
    expect(historyView).toContain('system clock');
    expect(historyView).toContain('Delete ${count} & apply');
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
      const nextResult = nextSession.pruneExpiredEntries('30d', now + AUTO_RETENTION_MIN_INTERVAL_MS + 1000, {
        automatic: true,
      });
      expect(nextResult.deletedIds).toEqual(['current-session-old']);
      expect(nextSession.getEntryIds()).toEqual(['prior-recent']);
    } finally {
      nextSession.close();
    }
  });

  test('keeps Insights rollups, word counts, avgConfidence float rounding, ledger, search, and secure_delete consistent after pruning', () => {
    const dbPath = path.join(createTempDir(), 'rollup-consistency.db');
    const cutoff = now - 30 * MS_PER_DAY;
    seedPriorSession(dbPath, [
      transcription('old-day', cutoff - MS_PER_DAY, 'ancient gamma words', 15, 1500),
      transcription('shared-expired', cutoff - 1, 'expired alpha words', 20, 2000),
      transcription('shared-retained', cutoff + 1, 'retained beta words', 25, 2500),
      transcription('shared-retained-2', cutoff + 2, 'retained eta words', 15, 1500),
      transcription('current-retained', now, 'today delta words', 10, 1000),
    ]);

    const service = new HistoryService(dbPath);
    service.initialize();
    try {
      enableRetentionInTest(service, '30d', now - 2 * MS_PER_DAY);
      const pruned = service.pruneExpiredEntries('30d', now, { automatic: true });
      expect(pruned.deletedIds).toEqual(['old-day', 'shared-expired']);

      expect(service.getEntryIds({ text: 'gamma' })).toEqual([]);
      expect(service.getEntryIds({ text: 'alpha' })).toEqual([]);
      expect(service.getEntryIds({ text: 'beta' })).toEqual(['shared-retained']);
      expect(service.getEntryIds({ text: 'delta' })).toEqual(['current-retained']);

      const afterPruneInsights = service.getInsights('all', now);
      expect(afterPruneInsights.summary.totalDictations).toBe(3);
      expect(afterPruneInsights.summary.totalWords).toBe(9);
      expect(afterPruneInsights.summary.totalAudioSeconds).toBe(50);
      expect(afterPruneInsights.summary.totalProcessingMs).toBe(5000);
      expect(afterPruneInsights.summary.avgConfidence).toBe(0.9);
      expect(afterPruneInsights.trends[0]?.avgConfidence).toBe(0.9);
      expect(afterPruneInsights.indexing).toEqual({
        isIndexing: false,
        processedEntries: 3,
        totalEntries: 3,
      });

      const inspect = new BunDatabase(dbPath, { readonly: true });
      try {
        const rollups = inspect.query('SELECT * FROM insights_daily_rollups ORDER BY day').all();
        const wordRows = inspect.query('SELECT word, SUM(count) AS count FROM insights_word_counts GROUP BY word ORDER BY word').all();
        const processedRows = inspect.query('SELECT id FROM insights_processed_entries ORDER BY id').all() as Array<{ id: string }>;
        expect(rollups).toHaveLength(2);
        expect(processedRows.map((row) => row.id)).toEqual([
          'current-retained',
          'shared-retained',
          'shared-retained-2',
        ]);
        expect(wordRows).toEqual([
          { word: 'beta', count: 1 },
          { word: 'delta', count: 1 },
          { word: 'eta', count: 1 },
          { word: 'retained', count: 2 },
          { word: 'today', count: 1 },
          { word: 'words', count: 3 },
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
      // Seed valid checkpoint at realNow - 41d (so 48h advance covers all exp-0..11) and leave lastAutoRunAt clear.
      enableRetentionInTest(service, '30d', realNow - 11 * MS_PER_DAY);
      const internalDb = (service as unknown as { db: BunBetterSqliteAdapter }).db;
      internalDb.prepare("DELETE FROM history_retention_meta WHERE key = 'last_auto_run_at'").run();
      internalDb
        .prepare("INSERT OR REPLACE INTO history_retention_meta (key, value) VALUES ('last_auto_cutoff', @cutoff)")
        .run({ cutoff: realNow - 39 * MS_PER_DAY });

      const events: Array<{ deletedCount: number; hasStatus: boolean }> = [];
      service.startRetentionSchedule(
        () => '30d',
        (result, status) => {
          events.push({ deletedCount: result.deletedCount, hasStatus: status !== null });
        },
        5_000,
        15,
      );

      // Must not run synchronously on startup critical path.
      expect(service.getEntryIds()).toHaveLength(13);

      // Wait past startupDelayMs (15ms) while well before intervalMs (5000ms) so interval cannot mask startup.
      await new Promise((resolve) => setTimeout(resolve, 45));
      expect(service.getEntryIds()).toEqual(['keep-1']);
      expect(events).toEqual([{ deletedCount: 12, hasStatus: true }]);

      // Even if status read fails after a subsequent prune commits, onResult still reports the deletions.
      internalDb.prepare("DELETE FROM history_retention_meta WHERE key = 'last_auto_run_at'").run();
      service.save(transcription('exp-late', realNow - 35 * MS_PER_DAY, 'late prior-like'));
      (service as unknown as { currentSessionEntryIds: Set<string> }).currentSessionEntryIds.delete('exp-late');
      const originalStatus = service.getRetentionStatus.bind(service);
      service.getRetentionStatus = (() => {
        throw new Error('simulated status failure');
      }) as typeof service.getRetentionStatus;
      service.startRetentionSchedule(
        () => '30d',
        (result, status) => {
          events.push({ deletedCount: result.deletedCount, hasStatus: status !== null });
        },
        25,
        5_000,
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      service.getRetentionStatus = originalStatus;
      expect(service.getEntryIds()).toEqual(['keep-1']);
      expect(events.slice(0, 2)).toEqual([
        { deletedCount: 12, hasStatus: true },
        { deletedCount: 1, hasStatus: false },
      ]);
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
        lastAutoRunAt: null,
        catchingUp: false,
        paused: false,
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

      // Replaying the consumed 30d token for '30d' after clearing the checkpoint is rejected.
      const internalDb = (service as unknown as { db: BunBetterSqliteAdapter }).db;
      internalDb.prepare("DELETE FROM history_retention_meta WHERE key = 'last_auto_cutoff'").run();
      expect(() =>
        retentionIpc.set({ retention: '30d', confirmationToken: preview30.confirmationToken }, realNow),
      ).toThrow('Explicit confirmation with a valid preview token is required');

      // Re-confirming cleanly, then disabling to 'forever' persists policy before clearing checkpoint,
      // and lengthening/tightening rules hold.
      const rePreview = retentionIpc.preview('30d', realNow);
      retentionIpc.set({ retention: '30d', confirmationToken: rePreview.confirmationToken }, realNow);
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

  test('rejects stale future preview cutoff after clock correction, keeps settings/DB aligned across write failures, and rolls back SQLite inside transaction', () => {
    const dbPath = path.join(createTempDir(), 'consistency-and-rollback.db');
    const baseNow = new Date(2026, 10, 30, 12, 0, 0, 0).getTime();
    seedPriorSession(dbPath, [
      ...Array.from({ length: 505 }, (_, i) =>
        transcription(`tx-expired-${i}`, baseNow - 40 * MS_PER_DAY - i * 1000, `old tx ${i}`),
      ),
      transcription('tx-recent', baseNow - 60_000, 'recent entry'),
    ]);

    const service = new HistoryService(dbPath);
    service.initialize();
    let storedSettings: Settings = { ...DEFAULT_SETTINGS, historyRetention: 'forever' };
    let failSettingsWrite = false;
    try {
      const ipc = createHistoryRetentionIpcHandlers({
        getRetention: () => storedSettings.historyRetention,
        setRetention: (next) => {
          if (failSettingsWrite) throw new Error('EACCES: settings write failed');
          storedSettings = { ...storedSettings, historyRetention: next };
        },
        getSettings: () => ({ ...storedSettings }),
        getHistoryService: () => service,
      });

      // 1. Stale future preview (previewed under +1y clock, confirmed after clock corrected back) is rejected.
      const futurePreview = ipc.preview('30d', baseNow + 365 * MS_PER_DAY);
      expect(() =>
        ipc.set({ retention: '30d', confirmationToken: futurePreview.confirmationToken }, baseNow + 60_000),
      ).toThrow('Confirmation preview is out of date');
      expect(storedSettings.historyRetention).toBe('forever');
      expect(service.getEntryIds()).toHaveLength(506);

      // 2. Settings write failure before prune leaves DB, checkpoint, and policy unchanged.
      const validPreview = ipc.preview('30d', baseNow);
      failSettingsWrite = true;
      expect(() =>
        ipc.set({ retention: '30d', confirmationToken: validPreview.confirmationToken }, baseNow),
      ).toThrow('settings write failed');
      failSettingsWrite = false;
      expect(storedSettings.historyRetention).toBe('forever');
      expect(service.getEntryIds()).toHaveLength(506);
      expect(service.getRetentionStatus('30d', baseNow).lastAutoCutoff).toBeNull();

      // 3. In-transaction failure AFTER the first delete chunk rolls back History, Insights, and checkpoint.
      const internalDb = (service as unknown as { db: BunBetterSqliteAdapter }).db;
      const originalPrepare = internalDb.prepare.bind(internalDb);
      let deleteCalls = 0;
      internalDb.prepare = ((sql: string) => {
        const stmt = originalPrepare(sql);
        if (sql.includes('DELETE FROM transcriptions WHERE id IN')) {
          return {
            ...stmt,
            run: (params?: Record<string, unknown>) => {
              deleteCalls += 1;
              if (deleteCalls === 2) throw new Error('Simulated mid-transaction disk I/O error');
              return stmt.run(params);
            },
          };
        }
        return stmt;
      }) as typeof internalDb.prepare;

      expect(() =>
        ipc.set({ retention: '30d', confirmationToken: validPreview.confirmationToken }, baseNow),
      ).toThrow('mid-transaction disk I/O error');
      internalDb.prepare = originalPrepare;

      expect(storedSettings.historyRetention).toBe('forever');
      expect(service.getEntryIds()).toHaveLength(506);
      expect(service.getInsights('all', baseNow).summary.totalDictations).toBe(506);
      expect(service.getRetentionStatus('30d', baseNow).lastAutoCutoff).toBeNull();

      // Retry with still-valid token commits cleanly.
      const ok = ipc.set({ retention: '30d', confirmationToken: validPreview.confirmationToken }, baseNow);
      expect(ok.pruned.deletedCount).toBe(505);
      expect(storedSettings.historyRetention).toBe('30d');
      expect(service.getEntryIds()).toEqual(['tx-recent']);

      // Disabling when settings write fails preserves existing checkpoint.
      failSettingsWrite = true;
      expect(() => ipc.set({ retention: 'forever' }, baseNow)).toThrow('settings write failed');
      failSettingsWrite = false;
      expect(storedSettings.historyRetention).toBe('30d');
      expect(service.getRetentionStatus('30d', baseNow).lastAutoCutoff).toBe(validPreview.cutoffTimestamp);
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
    expect(isRetentionLengthening('7d', '30d')).toBe(true);
    expect(isRetentionLengthening('30d', '7d')).toBe(false);
    expect(requiresRetentionConfirmation('forever', '90d')).toBe(true);
    expect(requiresRetentionConfirmation('90d', '7d')).toBe(true);
    expect(requiresRetentionConfirmation('7d', '30d')).toBe(false);
    expect(requiresRetentionConfirmation('30d', 'forever')).toBe(false);
    expect(requiresRetentionConfirmation('30d', '30d', false)).toBe(false);
    expect(requiresRetentionConfirmation('30d', '30d', true)).toBe(true);
    expect(MS_PER_HOUR).toBe(3_600_000);
    expect(AUTO_RETENTION_MIN_INTERVAL_MS).toBe(20 * MS_PER_HOUR);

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

  test('treats invalid, fractional, and non-numeric retention_paused metadata as paused (fail closed)', () => {
    const testNow = new Date(2026, 10, 30, 12, 0, 0, 0).getTime();
    for (const invalidValue of [0.5, 1.5, 'garbage', 'paused', -1, 2]) {
      const dbPath = path.join(createTempDir(), `paused-invalid-${String(invalidValue)}.db`);
      seedPriorSession(dbPath, [
        transcription('expired-1', testNow - 31 * MS_PER_DAY, 'Expired prior entry'),
        transcription('recent-1', testNow - MS_PER_DAY, 'Recent entry'),
      ]);

      const service = new HistoryService(dbPath);
      service.initialize();
      let current: HistoryRetention = 'forever';
      try {
        const ipc = createHistoryRetentionIpcHandlers({
          getRetention: () => current,
          setRetention: (next) => {
            current = next;
          },
          getSettings: () => ({ ...DEFAULT_SETTINGS, historyRetention: current }),
          getHistoryService: () => service,
        });

        const enableAt = testNow - 2 * MS_PER_DAY;
        const initialPreview = ipc.preview('30d', enableAt);
        ipc.set({ retention: '30d', confirmationToken: initialPreview.confirmationToken }, enableAt);

        const internalDb = (service as unknown as { db: BunBetterSqliteAdapter }).db;
        internalDb
          .prepare("INSERT OR REPLACE INTO history_retention_meta (key, value) VALUES ('retention_paused', @value)")
          .run({ value: invalidValue });

        const status = ipc.status(testNow);
        expect(status.paused).toBe(true);
        expect(status.pauseReason).toBe('clock_jump');
        expect(status.catchingUp).toBe(false);

        const autoRun = service.pruneExpiredEntries('30d', testNow, { automatic: true });
        expect(autoRun.deletedCount).toBe(0);
        expect(autoRun.paused).toBe(true);
        expect(autoRun.pauseReason).toBe('clock_jump');
        expect(autoRun.skippedReason).toBe('paused_needs_confirmation');
        expect(service.getEntryIds()).toEqual(['recent-1', 'expired-1']);

        // Confirming resets retention_paused to 0 and resumes normal cleanup.
        const reviewPreview = ipc.preview('30d', testNow);
        ipc.set({ retention: '30d', confirmationToken: reviewPreview.confirmationToken }, testNow);
        expect(ipc.status(testNow).paused).toBe(false);
        expect(service.getEntryIds()).toEqual(['recent-1']);
      } finally {
        service.close();
      }
    }
  });
});
