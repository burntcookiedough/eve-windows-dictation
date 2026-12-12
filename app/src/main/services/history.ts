import Database from 'better-sqlite3';
import { app } from 'electron';
import path from 'path';
import { createLogger } from '../lib/logger.js';
import { isHistoryRetention, MS_PER_DAY } from '../../shared/history-retention.js';
import { countWords } from '../../shared/insights.js';
import type {
  HistoryDeleteResult,
  HistoryFilters,
  HistoryEntryWithGroup,
  HistoryResponse,
  HistoryRetention,
  HistoryRetentionDryRun,
  HistoryRetentionPruneResult,
  HistoryRetentionStatus,
  InsightsRange,
  InsightsResponse,
  TranscriptionEntry,
} from '../../shared/types.js';
import { SqliteHistoryExportSnapshot, type HistoryExportSnapshot } from './history-export-snapshot.js';
import { buildInsights } from './history-insights.js';
import { InsightsLedger } from './history-insights-ledger.js';
import {
  buildHistoryQuery,
  computeDateGroup,
  deleteEntriesByIds,
  mapTranscriptionEntry,
  selectEntriesByIds,
  TRANSCRIPTION_COLUMNS,
} from './history-records.js';
import { HistoryRetentionStore } from './history-retention-store.js';
import { createRetentionMetaTable, ensureHistorySchema } from './history-schema.js';

export type { HistoryExportSnapshot };

const STARTUP_CATCHUP_LIMIT = 250;
const log = createLogger('History');

export class HistoryService {
  private db: Database.Database | null = null;
  private dbPath: string;
  private ledger: InsightsLedger | null = null;
  private retentionStore: HistoryRetentionStore | null = null;
  private retentionStartupTimer: ReturnType<typeof setTimeout> | null = null;
  private retentionTimer: ReturnType<typeof setInterval> | null = null;
  private readonly currentSessionEntryIds = new Set<string>();

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? path.join(app.getPath('userData'), 'history.db');
  }

  initialize(): void {
    if (this.db) throw new Error('History is already initialized');

    const db = new Database(this.dbPath);
    const ledger = new InsightsLedger(db);
    const retentionStore = new HistoryRetentionStore(db, ledger, this.currentSessionEntryIds);

    try {
      ensureHistorySchema(db);
      ledger.ensureTables();
      createRetentionMetaTable(db);
      ledger.prepareMigration();
      if (ledger.processPending(STARTUP_CATCHUP_LIMIT) >= STARTUP_CATCHUP_LIMIT) {
        ledger.scheduleCatchup();
      }
    } catch (error) {
      ledger.dispose();
      db.close();
      throw error;
    }

    this.db = db;
    this.ledger = ledger;
    this.retentionStore = retentionStore;
  }

  save(entry: TranscriptionEntry): void {
    const ledger = this.ledger;
    if (!this.db || !ledger) throw new Error('Database not initialized');
    this.currentSessionEntryIds.add(entry.id);
    const wordCount = entry.wordCount ?? countWords(entry.text);

    const stmt = this.db.prepare(`
      INSERT INTO transcriptions (
        id,
        timestamp,
        text,
        confidence,
        audioDuration,
        transcriptionTime,
        wordCount,
        sessionMode,
        engine,
        model,
        device,
        computeType,
        cudaActive,
        editedAt,
        originalText
      )
      VALUES (
        @id,
        @timestamp,
        @text,
        @confidence,
        @audioDuration,
        @transcriptionTime,
        @wordCount,
        @sessionMode,
        @engine,
        @model,
        @device,
        @computeType,
        @cudaActive,
        @editedAt,
        @originalText
      )
    `);

    stmt.run({
      id: entry.id,
      timestamp: entry.timestamp,
      text: entry.text,
      confidence: entry.confidence,
      audioDuration: entry.audioDuration,
      transcriptionTime: entry.transcriptionTime,
      wordCount,
      sessionMode: entry.sessionMode ?? null,
      engine: entry.engine ?? null,
      model: entry.model ?? null,
      device: entry.device ?? null,
      computeType: entry.computeType ?? null,
      cudaActive: entry.cudaActive === undefined ? null : Number(entry.cudaActive),
      editedAt: entry.editedAt ?? null,
      originalText: entry.originalText ?? null,
    });

    // Keep the dictation durable if derived writes fail; startup catch-up retries
    // rows without a ledger entry. Aggregates and the ledger must commit together.
    try {
      this.db.transaction(() => {
        ledger.add({ ...entry, wordCount });
      })();
    } catch {
      log.error('Could not update Insights after saving History');
      ledger.scheduleCatchup();
    }
  }

  getEntries(offset: number, limit: number, filters?: HistoryFilters): HistoryResponse {
    if (!this.db) throw new Error('Database not initialized');
    const { whereClause, params } = buildHistoryQuery(filters);

    // Fetch one extra to determine if there are more entries
    const query = `
      SELECT ${TRANSCRIPTION_COLUMNS}
      FROM transcriptions
      ${whereClause}
      ORDER BY timestamp DESC, id DESC
      LIMIT @limit OFFSET @offset
    `;

    const stmt = this.db.prepare(query);
    const rows = stmt.all({
      ...params,
      limit: limit + 1,
      offset,
    }).map(mapTranscriptionEntry);

    const hasMore = rows.length > limit;
    const entries = hasMore ? rows.slice(0, limit) : rows;

    // Add date groups to each entry
    const entriesWithGroups: HistoryEntryWithGroup[] = entries.map((entry) => ({
      ...entry,
      dateGroup: computeDateGroup(entry.timestamp),
    }));

    return {
      entries: entriesWithGroups,
      hasMore,
    };
  }

  getEntryIds(filters?: HistoryFilters): string[] {
    if (!this.db) throw new Error('Database not initialized');
    const { whereClause, params } = buildHistoryQuery(filters);
    const rows = this.db.prepare(`
      SELECT id
      FROM transcriptions
      ${whereClause}
      ORDER BY timestamp DESC, id DESC
    `).all(params) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  delete(id: string): void {
    this.deleteMany([id]);
  }

  deleteMany(ids: string[]): HistoryDeleteResult {
    const ledger = this.ledger;
    if (!this.db || !ledger) throw new Error('Database not initialized');

    const requestedIds = [...new Set(ids.filter((id) => id.length > 0))];
    if (requestedIds.length === 0) {
      return {
        requestedCount: 0,
        deletedCount: 0,
        deletedIds: [],
        missingIds: [],
      };
    }

    const remove = this.db.transaction((selectedIds: string[]): HistoryDeleteResult => {
      const existing = selectEntriesByIds(this.db!, selectedIds);
      const existingIds = new Set(existing.map((entry) => entry.id));
      const missingIds = selectedIds.filter((id) => !existingIds.has(id));
      const deletedCount = deleteEntriesByIds(this.db!, selectedIds);

      ledger.removeWithinTransaction(existing);

      const deletedIds = selectedIds.filter((id) => existingIds.has(id));
      return {
        requestedCount: selectedIds.length,
        deletedCount,
        deletedIds,
        missingIds,
      };
    });

    return remove.immediate(requestedIds);
  }

  getById(id: string): TranscriptionEntry | null {
    if (!this.db) throw new Error('Database not initialized');

    const stmt = this.db.prepare(`
      SELECT ${TRANSCRIPTION_COLUMNS}
      FROM transcriptions
      WHERE id = @id
    `);

    const row = stmt.get({ id });
    return row ? mapTranscriptionEntry(row) : null;
  }

  createExportSnapshot(): HistoryExportSnapshot {
    if (!this.db) throw new Error('Database not initialized');
    return new SqliteHistoryExportSnapshot(this.dbPath);
  }

  getRetentionStatus(retention: HistoryRetention, now = Date.now()): HistoryRetentionStatus {
    if (!this.retentionStore) throw new Error('Database not initialized');
    return this.retentionStore.status(retention, now);
  }

  clearAutoRetentionState(): void {
    if (!this.retentionStore) throw new Error('Database not initialized');
    this.retentionStore.clearAutoState();
  }

  previewRetention(retention: HistoryRetention, now = Date.now()): HistoryRetentionDryRun {
    if (!this.retentionStore) throw new Error('Database not initialized');
    return this.retentionStore.preview(retention, now);
  }

  pruneExpiredEntries(
    retention: HistoryRetention,
    now = Date.now(),
    options: { automatic?: boolean; cutoffTimestamp?: number | null } = {},
  ): HistoryRetentionPruneResult {
    if (!this.retentionStore) throw new Error('Database not initialized');
    return this.retentionStore.prune(retention, now, options);
  }

  startRetentionSchedule(
    getRetention: () => HistoryRetention,
    onResult?: (result: HistoryRetentionPruneResult, status: HistoryRetentionStatus | null) => void,
    intervalMs = MS_PER_DAY,
    startupDelayMs = 1000,
  ): void {
    if (this.retentionStartupTimer) {
      clearTimeout(this.retentionStartupTimer);
      this.retentionStartupTimer = null;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }

    const run = (): void => {
      if (!this.db) return;
      try {
        const retention = getRetention();
        if (!isHistoryRetention(retention) || retention === 'forever') return;
        const now = Date.now();
        const result = this.pruneExpiredEntries(retention, now, { automatic: true });
        let status: HistoryRetentionStatus | null = null;
        try {
          status = this.getRetentionStatus(retention, now);
        } catch (statusError) {
          log.error('Failed to read History retention status after cleanup', { error: statusError as Error });
        }
        if (result.paused) {
          log.warn('Automatic History retention cleanup is paused and needs confirmation', {
            retention,
            pauseReason: result.pauseReason,
          });
        } else if (result.catchingUp) {
          log.info('History retention cleanup is catching up gradually', {
            retention,
            deletedCount: result.deletedCount,
          });
        } else if (result.deletedCount > 0) {
          log.info('Pruned expired History entries', {
            retention,
            deletedCount: result.deletedCount,
          });
        }
        onResult?.(result, status);
      } catch (error) {
        log.error('History retention cleanup failed', { error: error as Error });
      }
    };

    this.retentionStartupTimer = setTimeout(() => {
      this.retentionStartupTimer = null;
      run();
    }, startupDelayMs);
    this.retentionStartupTimer.unref?.();

    this.retentionTimer = setInterval(run, intervalMs);
    this.retentionTimer.unref?.();
  }

  getInsights(range: InsightsRange, now = Date.now()): InsightsResponse {
    if (!this.db || !this.ledger) throw new Error('Database not initialized');
    return buildInsights(this.db, this.ledger, range, now);
  }

  rebuildInsights(): void {
    if (!this.ledger) throw new Error('Database not initialized');
    this.ledger.rebuild();
  }

  close(): void {
    this.ledger?.dispose();
    if (this.retentionStartupTimer) {
      clearTimeout(this.retentionStartupTimer);
      this.retentionStartupTimer = null;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
    if (this.db) {
      this.db.close();
      this.db = null;
      this.retentionStore = null;
      this.ledger = null;
    }
  }
}
