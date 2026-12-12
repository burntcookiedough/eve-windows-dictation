import type Database from 'better-sqlite3';
import {
  AUTO_RETENTION_MAX_CONSECUTIVE_CATCHUPS,
  AUTO_RETENTION_MIN_INTERVAL_MS,
  computeBoundedAutoCutoff,
  getRetentionCutoffTimestamp,
} from '../../shared/history-retention.js';
import type {
  HistoryRetention,
  HistoryRetentionDryRun,
  HistoryRetentionPruneResult,
  HistoryRetentionStatus,
} from '../../shared/types.js';
import type { InsightsLedger } from './history-insights-ledger.js';
import { deleteEntriesByIds, mapTranscriptionEntry, TRANSCRIPTION_COLUMNS } from './history-records.js';

export class HistoryRetentionStore {
  constructor(
    private readonly db: Database.Database,
    private readonly ledger: Pick<InsightsLedger, 'removeWithinTransaction'>,
    private readonly currentSessionEntryIds: ReadonlySet<string>,
  ) {}

  status(retention: HistoryRetention, now: number): HistoryRetentionStatus {
    const lastAutoCutoff = this.getRetentionMetaNullablePositiveInt('last_auto_cutoff');
    const lastAutoRunAt = this.getRetentionMetaNullablePositiveInt('last_auto_run_at');
    if (retention === 'forever') {
      return {
        retention,
        lastAutoCutoff: null,
        lastAutoRunAt: null,
        catchingUp: false,
        paused: false,
      };
    }

    if (lastAutoCutoff === null) {
      return {
        retention,
        lastAutoCutoff: null,
        lastAutoRunAt,
        catchingUp: false,
        paused: true,
        pauseReason: 'missing_cutoff',
      };
    }

    if (lastAutoRunAt !== null && lastAutoRunAt > now) {
      return {
        retention,
        lastAutoCutoff,
        lastAutoRunAt,
        catchingUp: false,
        paused: true,
        pauseReason: 'clock_jump',
      };
    }

    const paused = this.isRetentionPaused();
    if (paused) {
      return {
        retention,
        lastAutoCutoff,
        lastAutoRunAt,
        catchingUp: false,
        paused: true,
        pauseReason: 'clock_jump',
      };
    }

    const targetCutoff = getRetentionCutoffTimestamp(retention, now);
    const persistedCatchingUp = this.getRetentionMetaNonNegativeInt('retention_catching_up') === 1;
    const catchingUp =
      persistedCatchingUp &&
      targetCutoff !== null &&
      targetCutoff > lastAutoCutoff &&
      this.hasRemainingExpiredEntries(targetCutoff, true);

    return {
      retention,
      lastAutoCutoff,
      lastAutoRunAt,
      catchingUp,
      paused: false,
    };
  }

  clearAutoState(): void {
    this.setLastAutoCutoff(null);
    this.deleteRetentionMetaKey('last_auto_run_at');
    this.setRetentionMetaInt('consecutive_catchups', 0);
    this.setRetentionMetaInt('retention_paused', 0);
    this.setRetentionMetaInt('retention_catching_up', 0);
  }

  preview(retention: HistoryRetention, now: number): HistoryRetentionDryRun {
    const cutoffTimestamp = getRetentionCutoffTimestamp(retention, now);
    if (cutoffTimestamp === null) {
      return {
        retention,
        cutoffTimestamp: null,
        expiredCount: 0,
      };
    }

    const countRow = this.db.prepare(
      'SELECT COUNT(*) AS count FROM transcriptions WHERE timestamp <= @cutoffTimestamp'
    ).get({ cutoffTimestamp }) as { count: number };

    return {
      retention,
      cutoffTimestamp,
      expiredCount: countRow.count,
    };
  }

  prune(
    retention: HistoryRetention,
    now: number,
    options: { automatic?: boolean; cutoffTimestamp?: number | null },
  ): HistoryRetentionPruneResult {
    if (retention === 'forever') {
      return {
        retention,
        deletedCount: 0,
        deletedIds: [],
        effectiveCutoff: null,
        targetCutoff: null,
        catchingUp: false,
        paused: false,
        skippedReason: 'retention_forever',
      };
    }

    const automatic = options.automatic === true;
    const targetCutoff = getRetentionCutoffTimestamp(retention, now);
    if (automatic && targetCutoff === null) {
      return {
        retention,
        deletedCount: 0,
        deletedIds: [],
        effectiveCutoff: null,
        targetCutoff: null,
        catchingUp: false,
        paused: false,
        skippedReason: 'invalid_clock',
      };
    }

    const prune = this.db.transaction((): HistoryRetentionPruneResult => {
      let effectiveCutoff: number | null;
      let persistedCheckpoint: number | null = null;
      let boundedCatchingUp = false;

      if (automatic) {
        const lastAutoCutoff = this.getRetentionMetaNullablePositiveInt('last_auto_cutoff');
        if (lastAutoCutoff === null) {
          return {
            retention,
            deletedCount: 0,
            deletedIds: [],
            effectiveCutoff: null,
            targetCutoff,
            catchingUp: false,
            paused: true,
            pauseReason: 'missing_cutoff',
            skippedReason: 'missing_last_auto_cutoff',
          };
        }

        if (this.isRetentionPaused()) {
          return {
            retention,
            deletedCount: 0,
            deletedIds: [],
            effectiveCutoff: lastAutoCutoff,
            targetCutoff,
            catchingUp: false,
            paused: true,
            pauseReason: 'clock_jump',
            skippedReason: 'paused_needs_confirmation',
          };
        }

        const lastAutoRunAt = this.getRetentionMetaNullablePositiveInt('last_auto_run_at');
        if (lastAutoRunAt !== null) {
          if (lastAutoRunAt > now) {
            this.setRetentionMetaInt('retention_catching_up', 0);
            return {
              retention,
              deletedCount: 0,
              deletedIds: [],
              effectiveCutoff: lastAutoCutoff,
              targetCutoff,
              catchingUp: false,
              paused: true,
              pauseReason: 'clock_jump',
              skippedReason: 'cooldown_future_clock',
            };
          }
          const persistedCatchingUp =
            this.getRetentionMetaNonNegativeInt('retention_catching_up') === 1 &&
            targetCutoff! > lastAutoCutoff &&
            this.hasRemainingExpiredEntries(targetCutoff!, true);
          if (now - lastAutoRunAt < AUTO_RETENTION_MIN_INTERVAL_MS) {
            return {
              retention,
              deletedCount: 0,
              deletedIds: [],
              effectiveCutoff: lastAutoCutoff,
              targetCutoff,
              catchingUp: persistedCatchingUp,
              paused: false,
              skippedReason: 'cooldown_active',
            };
          }
        }

        if (targetCutoff! <= lastAutoCutoff) {
          // Prune any eligible prior-session rows up through targetCutoff while keeping the higher checkpoint unchanged.
          effectiveCutoff = targetCutoff!;
          persistedCheckpoint = lastAutoCutoff;
          boundedCatchingUp = false;
        } else {
          const bounded = computeBoundedAutoCutoff(targetCutoff!, lastAutoCutoff);
          effectiveCutoff = bounded.effectiveCutoff;
          persistedCheckpoint = effectiveCutoff;
          boundedCatchingUp = bounded.catchingUp;
        }
      } else {
        effectiveCutoff = options.cutoffTimestamp !== undefined ? options.cutoffTimestamp : targetCutoff;
        persistedCheckpoint = effectiveCutoff;
        if (effectiveCutoff === null || !Number.isFinite(effectiveCutoff)) {
          return {
            retention,
            deletedCount: 0,
            deletedIds: [],
            effectiveCutoff: null,
            targetCutoff,
            catchingUp: false,
            paused: false,
            skippedReason: 'invalid_clock',
          };
        }
      }

      const expired = this.db.prepare(`
        SELECT ${TRANSCRIPTION_COLUMNS}
        FROM transcriptions
        WHERE timestamp <= @effectiveCutoff
        ORDER BY timestamp ASC, id ASC
      `).all({ effectiveCutoff }).map(mapTranscriptionEntry);

      // Never auto-delete entries created during the current app session.
      const candidates = automatic
        ? expired.filter((entry) => !this.currentSessionEntryIds.has(entry.id))
        : expired;

      const candidateIds = candidates.map((entry) => entry.id);
      const deletedCount = deleteEntriesByIds(this.db, candidateIds);

      if (candidates.length > 0) {
        // Keep Insights rollups, word counts, and processed-entry ledger consistent
        // with retained transcriptions in the same transaction.
        this.ledger.removeWithinTransaction(candidates);
      }

      const finalCheckpoint = persistedCheckpoint ?? effectiveCutoff;
      this.setLastAutoCutoff(finalCheckpoint);

      if (automatic) {
        this.setRetentionMetaInt('last_auto_run_at', now);
        // Bounds a single sequence of consecutive catch-up passes (> 48h behind) to 3 x 48h (6 days)
        // of oldest retained entries before pausing; smaller per-pass clock drifts (< 48h) reset the streak.
        const nextStreak = boundedCatchingUp
          ? this.getRetentionMetaNonNegativeInt('consecutive_catchups') + 1
          : 0;
        const pausedNow = nextStreak >= AUTO_RETENTION_MAX_CONSECUTIVE_CATCHUPS;
        this.setRetentionMetaInt('consecutive_catchups', nextStreak);
        this.setRetentionMetaInt('retention_paused', pausedNow ? 1 : 0);
        const uiCatchingUp = !pausedNow && boundedCatchingUp && this.hasRemainingExpiredEntries(targetCutoff!, true);
        this.setRetentionMetaInt('retention_catching_up', uiCatchingUp ? 1 : 0);

        return {
          retention,
          deletedCount,
          deletedIds: candidateIds,
          effectiveCutoff: finalCheckpoint,
          targetCutoff,
          catchingUp: uiCatchingUp,
          paused: pausedNow,
          ...(pausedNow ? { pauseReason: 'clock_jump' as const } : {}),
        };
      }

      this.deleteRetentionMetaKey('last_auto_run_at');
      this.setRetentionMetaInt('consecutive_catchups', 0);
      this.setRetentionMetaInt('retention_paused', 0);
      this.setRetentionMetaInt('retention_catching_up', 0);

      return {
        retention,
        deletedCount,
        deletedIds: candidateIds,
        effectiveCutoff: finalCheckpoint,
        targetCutoff,
        catchingUp: false,
        paused: false,
      };
    });

    const outcome = prune.immediate();
    if (outcome.deletedCount > 0) {
      try {
        this.db.pragma('wal_checkpoint(PASSIVE)');
      } catch {
        // Best-effort WAL checkpoint that never blocks active export read snapshots.
      }
    }
    return outcome;
  }

  private hasRemainingExpiredEntries(cutoffTimestamp: number, excludeCurrentSession: boolean): boolean {
    if (!Number.isFinite(cutoffTimestamp)) return false;
    if (!excludeCurrentSession || this.currentSessionEntryIds.size === 0) {
      const row = this.db.prepare(
        'SELECT 1 AS found FROM transcriptions WHERE timestamp <= @cutoffTimestamp LIMIT 1'
      ).get({ cutoffTimestamp }) as { found: number } | undefined;
      return row !== undefined;
    }
    const rows = this.db.prepare(
      'SELECT id FROM transcriptions WHERE timestamp <= @cutoffTimestamp'
    ).all({ cutoffTimestamp }) as Array<{ id: string }>;
    return rows.some((row) => !this.currentSessionEntryIds.has(row.id));
  }

  private getRetentionMetaNullablePositiveInt(key: string): number | null {
    const row = this.db.prepare('SELECT value FROM history_retention_meta WHERE key = @key').get({ key }) as
      | { value: unknown }
      | undefined;
    return row && typeof row.value === 'number' && Number.isSafeInteger(row.value) && row.value > 0
      ? row.value
      : null;
  }

  private getRetentionMetaNonNegativeInt(key: string): number {
    const row = this.db.prepare('SELECT value FROM history_retention_meta WHERE key = @key').get({ key }) as
      | { value: unknown }
      | undefined;
    return row && typeof row.value === 'number' && Number.isSafeInteger(row.value) && row.value >= 0
      ? row.value
      : 0;
  }

  private isRetentionPaused(): boolean {
    const row = this.db.prepare("SELECT value FROM history_retention_meta WHERE key = 'retention_paused'").get() as
      | { value: unknown }
      | undefined;
    if (!row) return false;
    return !(typeof row.value === 'number' && Number.isSafeInteger(row.value) && row.value === 0);
  }

  private setRetentionMetaInt(key: string, value: number): void {
    const normalized = Number.isFinite(value) ? Math.floor(value) : 0;
    this.db.prepare(`
      INSERT INTO history_retention_meta (key, value)
      VALUES (@key, @value)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run({ key, value: normalized });
  }

  private deleteRetentionMetaKey(key: string): void {
    this.db.prepare('DELETE FROM history_retention_meta WHERE key = @key').run({ key });
  }

  private setLastAutoCutoff(cutoff: number | null): void {
    if (cutoff === null || !Number.isFinite(cutoff)) {
      this.deleteRetentionMetaKey('last_auto_cutoff');
      return;
    }
    this.setRetentionMetaInt('last_auto_cutoff', cutoff);
  }
}
