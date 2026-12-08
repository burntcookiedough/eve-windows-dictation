import Database from 'better-sqlite3';
import type { TranscriptionEntry } from '../../shared/types.js';
import { mapTranscriptionEntry } from './history-records.js';

export interface HistoryExportSnapshot {
  iterateExportEntries(ids?: readonly string[]): IterableIterator<TranscriptionEntry>;
  close(): void;
}

export class SqliteHistoryExportSnapshot implements HistoryExportSnapshot {
  private readonly db: Database.Database;
  private closed = false;

  constructor(dbPath: string) {
    this.db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      this.db.exec('BEGIN');
      this.db.prepare('SELECT 1 FROM transcriptions LIMIT 1').get();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  *iterateExportEntries(ids?: readonly string[]): IterableIterator<TranscriptionEntry> {
    const requestedIds = ids === undefined ? undefined : new Set(ids);
    const rows = this.db.prepare(`
      SELECT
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
      FROM transcriptions
      ORDER BY timestamp DESC, id DESC
    `).iterate();

    for (const row of rows) {
      const entry = mapTranscriptionEntry(row);
      if (!requestedIds || requestedIds.has(entry.id)) yield entry;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('ROLLBACK');
    } finally {
      this.db.close();
    }
  }
}
