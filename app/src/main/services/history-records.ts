import type Database from 'better-sqlite3';
import type { HistoryFilters, InsightSourceEntry, TranscriptionEntry } from '../../shared/types.js';

export const HISTORY_ID_CHUNK_SIZE = 500;
/** The columns `mapTranscriptionEntry` reads. */
export const TRANSCRIPTION_COLUMNS =
  'id, timestamp, text, confidence, audioDuration, transcriptionTime, wordCount, sessionMode, '
  + 'engine, model, device, computeType, cudaActive, editedAt, originalText';

export function computeDateGroup(timestamp: number): string {
  const now = new Date();
  const date = new Date(timestamp);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86400000);
  const weekAgo = new Date(today.getTime() - 7 * 86400000);

  if (date >= today) return 'Today';
  if (date >= yesterday) return 'Yesterday';
  if (date >= weekAgo) return 'This Week';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

interface HistoryQuery {
  whereClause: string;
  params: Record<string, unknown>;
}

export function buildHistoryQuery(filters?: HistoryFilters): HistoryQuery {
  const conditions: string[] = [];
  const params: Record<string, unknown> = {};

  if (filters?.sessionMode) {
    conditions.push('sessionMode = @sessionMode');
    params.sessionMode = filters.sessionMode;
  }
  if (filters?.text) {
    conditions.push("text LIKE @textSearch ESCAPE '\\'");
    params.textSearch = `%${filters.text.replace(/[\\%_]/g, '\\$&')}%`;
  }
  if (filters?.dateFrom !== undefined) {
    conditions.push('timestamp >= @dateFrom');
    params.dateFrom = filters.dateFrom;
  }
  if (filters?.dateTo !== undefined) {
    conditions.push('timestamp <= @dateTo');
    params.dateTo = filters.dateTo;
  }
  if (filters?.minDuration !== undefined) {
    conditions.push('audioDuration >= @minDuration');
    params.minDuration = filters.minDuration;
  }
  if (filters?.maxDuration !== undefined) {
    conditions.push('audioDuration <= @maxDuration');
    params.maxDuration = filters.maxDuration;
  }
  if (filters?.minConfidence !== undefined) {
    conditions.push('confidence >= @minConfidence');
    params.minConfidence = filters.minConfidence;
  }

  return {
    whereClause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

export function buildIdParams(ids: string[]): Record<string, string> {
  return Object.fromEntries(ids.map((id, index) => [`id${index}`, id]));
}

export function buildIdPlaceholders(ids: string[]): string {
  return ids.map((_id, index) => `@id${index}`).join(', ');
}

export function selectEntriesByIds(db: Database.Database, ids: string[]): TranscriptionEntry[] {
  const entries: TranscriptionEntry[] = [];

  for (let offset = 0; offset < ids.length; offset += HISTORY_ID_CHUNK_SIZE) {
    const chunk = ids.slice(offset, offset + HISTORY_ID_CHUNK_SIZE);
    const rows = db.prepare(`
      SELECT ${TRANSCRIPTION_COLUMNS}
      FROM transcriptions
      WHERE id IN (${buildIdPlaceholders(chunk)})
    `).all(buildIdParams(chunk));
    entries.push(...rows.map(mapTranscriptionEntry));
  }

  return entries;
}

export function deleteEntriesByIds(db: Database.Database, ids: string[]): number {
  let deletedCount = 0;
  for (let offset = 0; offset < ids.length; offset += HISTORY_ID_CHUNK_SIZE) {
    const chunk = ids.slice(offset, offset + HISTORY_ID_CHUNK_SIZE);
    const result = db.prepare(
      `DELETE FROM transcriptions WHERE id IN (${buildIdPlaceholders(chunk)})`
    ).run(buildIdParams(chunk));
    deletedCount += result.changes;
  }
  return deletedCount;
}

export function mapTranscriptionEntry(row: unknown): TranscriptionEntry {
  const item = row as Record<string, unknown>;
  return {
    id: String(item.id),
    timestamp: Number(item.timestamp),
    text: String(item.text ?? ''),
    confidence: Number(item.confidence ?? 0),
    audioDuration: Number(item.audioDuration ?? 0),
    transcriptionTime: Number(item.transcriptionTime ?? 0),
    wordCount: item.wordCount === null || item.wordCount === undefined ? undefined : Number(item.wordCount),
    sessionMode: item.sessionMode === 'quick' || item.sessionMode === 'long' ? item.sessionMode : undefined,
    engine: optionalString(item.engine),
    model: optionalString(item.model),
    device: optionalString(item.device),
    computeType: optionalString(item.computeType),
    cudaActive: item.cudaActive === null || item.cudaActive === undefined ? undefined : Boolean(item.cudaActive),
    editedAt: item.editedAt === null || item.editedAt === undefined ? undefined : Number(item.editedAt),
    originalText: optionalString(item.originalText),
  };
}

export function mapInsightSourceEntry(row: unknown): InsightSourceEntry {
  const item = row as Record<string, unknown>;
  return {
    id: String(item.id),
    timestamp: Number(item.timestamp),
    text: String(item.text ?? ''),
    confidence: Number(item.confidence ?? 0),
    audioDuration: Number(item.audioDuration ?? 0),
    transcriptionTime: Number(item.transcriptionTime ?? 0),
    wordCount: item.wordCount === null || item.wordCount === undefined ? undefined : Number(item.wordCount),
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
