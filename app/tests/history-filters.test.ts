import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { isHistoryFilters } from '../src/shared/history-validation.js';

const historyView = readFileSync(new URL('../src/renderer/app/views/HistoryView.svelte', import.meta.url), 'utf8');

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
    expect(historyView).toContain("const SESSION_FILTERS: SessionFilter[] = ['all', 'quick', 'long'];");
    expect(historyView).not.toContain("'edited'");
    expect(historyView).not.toContain('editedOnly');
  });

  test('keeps duration and confidence behind More and counts them while collapsed', () => {
    const panelStart = historyView.indexOf('{#if showFilters}');
    const panelEnd = historyView.indexOf('{/if}', historyView.indexOf('Clear all filters'));
    expect(panelStart).toBeGreaterThan(-1);
    for (const control of ['bind:value={minDuration}', 'bind:value={maxDuration}', 'bind:value={minConfidence}']) {
      const position = historyView.indexOf(control);
      expect(position).toBeGreaterThan(panelStart);
      expect(position).toBeLessThan(panelEnd);
    }
    expect(historyView).toContain('[dateFrom, dateTo, minDuration, maxDuration, minConfidence].filter(Boolean).length');
    expect(historyView).toContain('{#if hiddenFilterCount > 0}&nbsp;· {hiddenFilterCount}{/if}');
    expect(historyView).toContain('`More filters, ${hiddenFilterCount} active`');
  });
});
