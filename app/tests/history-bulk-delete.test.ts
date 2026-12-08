import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { IPC_CHANNELS } from '../src/shared/constants.js';
import { connectHistory } from './support/history-bridge';
import { BunBetterSqliteAdapter, historySandbox, transcription, type History } from './support/history-service';

const sandbox = historySandbox();
afterEach(() => sandbox.dispose());

const NOW = Date.UTC(2026, 10, 20, 12);

/** `count` entries, newest first when listed: `entry-0000` is the newest. */
const numbered = (count: number) => Array.from(
  { length: count },
  (_, index) => transcription(`entry-${String(index).padStart(4, '0')}`, NOW - index * 1000, 'synthetic words'),
);

/** Seed through one transaction; a thousand separate commits are slow on Windows. */
function openLarge(count: number) {
  const opened = sandbox.open();
  const database = (opened.service as unknown as { db: BunBetterSqliteAdapter }).db;
  database.transaction(() => numbered(count).forEach((item) => opened.service.save(item)))();
  return opened;
}

const wordsOf = (service: History) => Object.fromEntries(
  service.getInsights('all', NOW).commonWords.map((word) => [word.text, word.count]),
);

describe('History bulk deletion service', () => {
  test('lists every ID the current filters match, past the first page, newest first', () => {
    const entries = numbered(40);
    entries[3] = { ...entries[3]!, text: 'unrelated', sessionMode: 'long' };
    const { service } = sandbox.open(entries);

    expect(service.getEntryIds()).toEqual(entries.map((item) => item.id));
    expect(service.getEntryIds({ text: 'synthetic' })).toHaveLength(39);
    expect(service.getEntryIds({ sessionMode: 'long' })).toEqual(['entry-0003']);
    expect(service.getEntryIds({ text: 'synthetic', sessionMode: 'long' })).toEqual([]);
  });

  test('counts each requested ID once and reports the ones already gone', () => {
    const { service } = sandbox.open([
      transcription('first', NOW, 'alpha alpha bravo'),
      transcription('second', NOW - 1000, 'bravo charlie'),
      transcription('kept', NOW - 2000, 'charlie delta'),
    ]);

    expect(service.deleteMany(['second', 'gone', '', 'first', 'second'])).toEqual({
      requestedCount: 3,
      deletedCount: 2,
      deletedIds: ['second', 'first'],
      missingIds: ['gone'],
    });
    expect(service.getEntryIds()).toEqual(['kept']);
    expect(service.deleteMany(['', ''])).toEqual({ requestedCount: 0, deletedCount: 0, deletedIds: [], missingIds: [] });
    expect(service.getEntryIds()).toEqual(['kept']);
  });

  test('takes deleted entries out of Insights and leaves the retained ones', () => {
    const { service, dbPath } = sandbox.open([
      transcription('first', NOW, 'alpha alpha bravo'),
      transcription('kept', NOW - 1000, 'bravo delta'),
    ]);

    service.deleteMany(['first']);

    expect(service.getInsights('all', NOW).summary).toMatchObject({ totalDictations: 1, totalWords: 2 });
    expect(wordsOf(service)).toEqual({ bravo: 1, delta: 1 });
    const database = new Database(dbPath, { readonly: true });
    try {
      // No empty counter rows stay behind to keep a deleted word on disk.
      expect(database.query('SELECT word FROM insights_word_counts ORDER BY word').all()).toEqual([{ word: 'bravo' }, { word: 'delta' }]);
      expect(database.query('SELECT id FROM insights_processed_entries').all()).toEqual([{ id: 'kept' }]);
    } finally {
      database.close();
    }
  });

  test('deletes a selection larger than one SQL batch', () => {
    const { service } = openLarge(1201);
    const ids = service.getEntryIds();

    const result = service.deleteMany(ids.slice(0, 1200));

    expect(result.deletedCount).toBe(1200);
    expect(result.missingIds).toEqual([]);
    expect(service.getEntryIds()).toEqual(['entry-1200']);
  });

  test.each([
    ['a later batch of rows', 'transcriptions'],
    ['the Insights ledger', 'insights_processed_entries'],
  ])('removes nothing when %s cannot be deleted', (_, table) => {
    const { service, dbPath } = openLarge(701);
    const ids = service.getEntryIds();
    const database = new Database(dbPath);
    database.exec(`CREATE TRIGGER refuse BEFORE DELETE ON ${table} WHEN OLD.id = 'entry-0600'
      BEGIN SELECT RAISE(ABORT, 'synthetic refusal'); END`);
    // Read the ledger directly: getInsights re-indexes entries it finds missing.
    const ledger = () => ['insights_processed_entries', 'insights_daily_rollups', 'insights_word_counts']
      .map((name) => database.query(`SELECT * FROM ${name} ORDER BY 1, 2`).all());
    const before = ledger();

    expect(() => service.deleteMany(ids)).toThrow('synthetic refusal');

    expect(ledger()).toEqual(before);
    database.close();
    expect(service.getEntryIds()).toEqual(ids);
    expect(service.getInsights('all', NOW).summary.totalDictations).toBe(701);
  });

  test('holds the write lock from its first read, so no other writer can change the selection', () => {
    const { service, dbPath } = sandbox.open([transcription('first', NOW, 'alpha')]);
    const other = new Database(dbPath);
    const attempts: string[] = [];
    BunBetterSqliteAdapter.onPrepare = (sql) => {
      if (!/^\s*SELECT[\s\S]*FROM transcriptions\s+WHERE id IN/.test(sql)) return;
      try {
        other.exec("UPDATE transcriptions SET text = 'changed underneath'");
        attempts.push('written');
      } catch (error) {
        attempts.push(String(error));
      }
    };
    try {
      expect(service.deleteMany(['first']).deletedCount).toBe(1);
    } finally {
      other.close();
    }
    expect(attempts).toEqual([expect.stringContaining('locked')]);
  });
});

describe('History bulk deletion across IPC', () => {
  const seeded = () => sandbox.open([
    transcription('first', NOW, 'alpha'),
    { ...transcription('second', NOW - 1000, 'bravo'), sessionMode: 'long' as const },
  ]).service;

  test('returns the filtered IDs and deletes a selection in one request', async () => {
    const service = seeded();
    const { api, requests } = connectHistory(service);

    expect(await api.getHistoryEntryIds!()).toEqual(['first', 'second']);
    expect(await api.getHistoryEntryIds!({ sessionMode: 'long' })).toEqual(['second']);
    expect(await api.deleteHistoryEntries!(['first', 'second', 'gone'])).toEqual({
      requestedCount: 3, deletedCount: 2, deletedIds: ['first', 'second'], missingIds: ['gone'],
    });
    expect(requests).toEqual([
      IPC_CHANNELS.HISTORY_GET_ENTRY_IDS, IPC_CHANNELS.HISTORY_GET_ENTRY_IDS, IPC_CHANNELS.HISTORY_DELETE_BULK,
    ]);
    expect(service.getEntryIds()).toEqual([]);
  });

  test.each([
    ['not a list', 'first'],
    ['a non-string ID', ['first', 7]],
    ['an empty ID', ['first', '']],
  ])('refuses a delete request with %s and removes nothing', async (_, ids) => {
    const service = seeded();

    await expect(connectHistory(service).api.deleteHistoryEntries!(ids)).rejects.toThrow('Invalid history entry IDs');

    expect(service.getEntryIds()).toEqual(['first', 'second']);
  });

  test.each([
    ['an unknown key', { sql: '1=1' }],
    ['an unknown session type', { sessionMode: 'edited' }],
    ['a non-finite number', { minDuration: Number.POSITIVE_INFINITY }],
  ])('refuses filters with %s', async (_, filters) => {
    await expect(connectHistory(seeded()).api.getHistoryEntryIds!(filters)).rejects.toThrow('Invalid history filters');
  });

  test('reports an unavailable History instead of a successful delete', async () => {
    await expect(connectHistory(undefined).api.deleteHistoryEntries!(['first'])).rejects.toThrow('History service is unavailable');
  });
});
