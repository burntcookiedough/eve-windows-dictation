import type { DictationSessionMode, HistoryFilters, TranscriptionEntry } from '$shared/types';

export type SessionFilter = 'all' | DictationSessionMode;

/** The session types Eve records. Eve never records edits, so there is no Edited filter. */
export const SESSION_FILTERS: readonly SessionFilter[] = ['all', 'quick', 'long'];

type FilterInput = string | number | null | undefined;

/** Raw History filter inputs as the view holds them; number inputs may yield numbers. */
export interface HistoryFilterDraft {
  searchQuery: string;
  sessionFilter: SessionFilter;
  dateFrom: string;
  dateTo: string;
  minDuration: FilterInput;
  maxDuration: FilterInput;
  minConfidence: FilterInput;
}

function isSet(value: FilterInput): boolean {
  return value != null && value !== '' && !(typeof value === 'number' && Number.isNaN(value));
}

/** Filters behind "more filters": counted so a collapsed panel still shows they apply. */
export function hiddenFilterCount(draft: HistoryFilterDraft): number {
  return [draft.dateFrom, draft.dateTo, draft.minDuration, draft.maxDuration, draft.minConfidence].filter(isSet).length;
}

export function buildHistoryFilters(draft: HistoryFilterDraft): HistoryFilters | undefined {
  const filters: HistoryFilters = {};
  const text = draft.searchQuery.trim();
  if (text) filters.text = text;
  if (draft.sessionFilter !== 'all') filters.sessionMode = draft.sessionFilter;
  if (draft.dateFrom) {
    const start = new Date(`${draft.dateFrom}T00:00:00`);
    if (Number.isFinite(start.getTime())) filters.dateFrom = start.getTime();
  }
  if (draft.dateTo) {
    const end = new Date(`${draft.dateTo}T00:00:00`);
    if (Number.isFinite(end.getTime())) {
      end.setHours(23, 59, 59, 999);
      filters.dateTo = end.getTime();
    }
  }
  if (isSet(draft.minDuration)) filters.minDuration = Number(draft.minDuration);
  if (isSet(draft.maxDuration)) filters.maxDuration = Number(draft.maxDuration);
  if (isSet(draft.minConfidence)) filters.minConfidence = Number(draft.minConfidence) / 100;
  return Object.keys(filters).length > 0 ? filters : undefined;
}

type FilterableEntry = Pick<TranscriptionEntry, 'text' | 'sessionMode' | 'timestamp' | 'audioDuration' | 'confidence'>;

/** Whether a newly saved entry belongs in the currently filtered list. */
export function matchesHistoryFilters(entry: FilterableEntry, filters: HistoryFilters | undefined): boolean {
  if (!filters) return true;
  if (filters.text && !entry.text.toLowerCase().includes(filters.text.toLowerCase())) return false;
  if (filters.sessionMode && entry.sessionMode !== filters.sessionMode) return false;
  if (filters.dateFrom !== undefined && entry.timestamp < filters.dateFrom) return false;
  if (filters.dateTo !== undefined && entry.timestamp > filters.dateTo) return false;
  if (filters.minDuration !== undefined && entry.audioDuration < filters.minDuration) return false;
  if (filters.maxDuration !== undefined && entry.audioDuration > filters.maxDuration) return false;
  if (filters.minConfidence !== undefined && entry.confidence < filters.minConfidence) return false;
  return true;
}
