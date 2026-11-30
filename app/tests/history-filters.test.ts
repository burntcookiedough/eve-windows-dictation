import { describe, expect, test } from 'bun:test';
import { isHistoryFilters } from '../src/shared/history-validation.js';
import {
  SESSION_FILTERS,
  buildHistoryFilters,
  hiddenFilterCount,
  matchesHistoryFilters,
  type HistoryFilterDraft,
} from '../src/renderer/app/history-filters';

const empty: HistoryFilterDraft = {
  searchQuery: '', sessionFilter: 'all', dateFrom: '', dateTo: '',
  minDuration: null, maxDuration: null, minConfidence: null,
};
const entry = { text: 'Release notes', sessionMode: 'quick' as const, timestamp: 1_000, audioDuration: 8.5, confidence: 0.96 };

describe('History filter IPC validation', () => {
  test('accepts the optional filter shape and finite numeric values', () => {
    expect(isHistoryFilters(undefined)).toBe(true);
    expect(isHistoryFilters({
      sessionMode: 'long',
      text: 'planning',
      dateFrom: 0,
      dateTo: 1,
      minDuration: 0,
      maxDuration: 60.5,
      minConfidence: 90,
    })).toBe(true);
  });

  test('rejects malformed, non-finite, and unknown filter payloads', () => {
    expect(isHistoryFilters(null)).toBe(false);
    expect(isHistoryFilters([])).toBe(false);
    expect(isHistoryFilters({ text: 42 })).toBe(false);
    expect(isHistoryFilters({ sessionMode: 'short' })).toBe(false);
    // Eve never records edits, so an edited-only filter is no longer accepted.
    expect(isHistoryFilters({ editedOnly: true })).toBe(false);
    expect(isHistoryFilters({ minDuration: Number.NaN })).toBe(false);
    expect(isHistoryFilters({ maxDuration: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isHistoryFilters({ unexpected: true })).toBe(false);
  });
});

describe('History filter controls', () => {
  test('offers only the session types Eve records', () => {
    expect(SESSION_FILTERS).toEqual(['all', 'quick', 'long']);
  });

  test('builds no filter until one is set', () => {
    expect(buildHistoryFilters(empty)).toBeUndefined();
    expect(hiddenFilterCount(empty)).toBe(0);
  });

  test('turns the hidden duration and confidence inputs into working filters', () => {
    const draft = { ...empty, minDuration: 8, maxDuration: '9', minConfidence: 95 };
    const filters = buildHistoryFilters(draft);

    expect(filters).toEqual({ minDuration: 8, maxDuration: 9, minConfidence: 0.95 });
    expect(isHistoryFilters(filters)).toBe(true);
    expect(matchesHistoryFilters(entry, filters)).toBe(true);
    expect(matchesHistoryFilters({ ...entry, audioDuration: 12 }, filters)).toBe(false);
    expect(matchesHistoryFilters({ ...entry, confidence: 0.9 }, filters)).toBe(false);
  });

  test('counts only the filters hidden behind More', () => {
    expect(hiddenFilterCount({ ...empty, searchQuery: 'release', sessionFilter: 'long' })).toBe(0);
    expect(hiddenFilterCount({ ...empty, dateFrom: '2026-09-19', minConfidence: 0, maxDuration: '' })).toBe(2);
  });

  test('matches session type and text the same way the History query does', () => {
    const filters = buildHistoryFilters({ ...empty, searchQuery: ' release ', sessionFilter: 'quick' });

    expect(filters).toEqual({ text: 'release', sessionMode: 'quick' });
    expect(matchesHistoryFilters(entry, filters)).toBe(true);
    expect(matchesHistoryFilters({ ...entry, sessionMode: 'long' }, filters)).toBe(false);
    expect(matchesHistoryFilters({ ...entry, text: 'Meeting' }, filters)).toBe(false);
  });

  test('includes the whole To day', () => {
    const filters = buildHistoryFilters({ ...empty, dateFrom: '2026-09-19', dateTo: '2026-09-19' })!;
    const lateThatDay = new Date('2026-09-19T23:59:00').getTime();

    expect(matchesHistoryFilters({ ...entry, timestamp: lateThatDay }, filters)).toBe(true);
    expect(matchesHistoryFilters({ ...entry, timestamp: filters.dateTo! + 1 }, filters)).toBe(false);
  });
});
