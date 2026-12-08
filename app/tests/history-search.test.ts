import { afterEach, describe, expect, test } from 'bun:test';
import type { DictationSessionMode, HistoryFilters } from '../src/shared/types.js';
import { historySandbox, transcription, type History } from './support/history-service';

const sandbox = historySandbox();
afterEach(() => sandbox.dispose());

function createHistoryService(entries: Array<{ id: string; text: string; sessionMode?: DictationSessionMode }>): History {
  return sandbox.open(entries.map((item, index) => ({
    ...transcription(item.id, 1_750_000_000_000 + index * 1000, item.text),
    sessionMode: item.sessionMode ?? 'quick',
  }))).service;
}

function searchBoth(service: History, filters: HistoryFilters) {
  const entryIds = service.getEntries(0, 50, filters).entries.map((entry) => entry.id);
  const ids = service.getEntryIds(filters);
  return { entryIds, ids };
}

describe('History LIKE wildcard escaping', () => {
  test('treats % as a literal character in getEntries and getEntryIds', () => {
    const service = createHistoryService([
      { id: 'percent-match', text: 'Battery is at 100% now' },
      { id: 'digits-only', text: 'Battery is at 1000 now' },
      { id: 'word-only', text: 'Battery is at 100 percent now' },
    ]);

    expect(searchBoth(service, { text: '100%' })).toEqual({
      entryIds: ['percent-match'],
      ids: ['percent-match'],
    });
    expect(searchBoth(service, { text: '%' })).toEqual({
      entryIds: ['percent-match'],
      ids: ['percent-match'],
    });
  });

  test('treats _ as a literal character and does not match arbitrary single characters', () => {
    const service = createHistoryService([
      { id: 'underscore-match', text: 'Use foo_bar identifier' },
      { id: 'single-char', text: 'Use fooXbar identifier' },
      { id: 'no-sep', text: 'Use foobar identifier' },
    ]);

    expect(searchBoth(service, { text: 'foo_bar' })).toEqual({
      entryIds: ['underscore-match'],
      ids: ['underscore-match'],
    });
    expect(searchBoth(service, { text: '_' })).toEqual({
      entryIds: ['underscore-match'],
      ids: ['underscore-match'],
    });
  });

  test('round-trips literal backslashes without breaking wildcard escaping', () => {
    const service = createHistoryService([
      { id: 'windows-path', text: 'Saved to C:\\Users\\eve\\notes.txt' },
      { id: 'forward-slash', text: 'Saved to C:/Users/eve/notes.txt' },
      { id: 'no-slash', text: 'Saved to CUsersevenotes.txt' },
    ]);

    expect(searchBoth(service, { text: '\\' })).toEqual({
      entryIds: ['windows-path'],
      ids: ['windows-path'],
    });
    expect(searchBoth(service, { text: 'C:\\Users\\eve' })).toEqual({
      entryIds: ['windows-path'],
      ids: ['windows-path'],
    });
  });

  test('handles combined %, _, and \\ wildcards literally', () => {
    const service = createHistoryService([
      { id: 'all-three', text: 'Status 50%_\\done' },
      { id: 'missing-percent', text: 'Status 500_\\done' },
      { id: 'missing-underscore', text: 'Status 50%X\\done' },
      { id: 'missing-backslash', text: 'Status 50%_done' },
      { id: 'escaped-underscore', text: 'Pattern foo\\_bar' },
      { id: 'plain-underscore', text: 'Pattern foo_bar' },
      { id: 'escaped-percent', text: 'Pattern 100\\%' },
      { id: 'plain-percent', text: 'Pattern 100%' },
    ]);

    expect(searchBoth(service, { text: '50%_\\' })).toEqual({
      entryIds: ['all-three'],
      ids: ['all-three'],
    });
    expect(searchBoth(service, { text: '\\_' })).toEqual({
      entryIds: ['escaped-underscore'],
      ids: ['escaped-underscore'],
    });
    expect(searchBoth(service, { text: '\\%' })).toEqual({
      entryIds: ['escaped-percent'],
      ids: ['escaped-percent'],
    });
  });

  test('preserves normal case-insensitive substring search and combined filters', () => {
    const service = createHistoryService([
      { id: 'older-match', text: 'Morning Standup notes', sessionMode: 'quick' },
      { id: 'other-text', text: 'Lunch break', sessionMode: 'quick' },
      { id: 'newer-long', text: 'Evening standup recap', sessionMode: 'long' },
    ]);

    expect(searchBoth(service, { text: 'standup' })).toEqual({
      entryIds: ['newer-long', 'older-match'],
      ids: ['newer-long', 'older-match'],
    });
    expect(searchBoth(service, { text: 'standup', sessionMode: 'quick' })).toEqual({
      entryIds: ['older-match'],
      ids: ['older-match'],
    });
  });
});
