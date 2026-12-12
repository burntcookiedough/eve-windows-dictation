import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import type { InsightsRange, TranscriptionEntry } from '../src/shared/types.js';
import {
  BunBetterSqliteAdapter,
  HistoryService,
  historySandbox,
  transcription,
  type History,
} from './support/history-service';

// What History does today, pinned so its internals can move between modules (#375).

const sandbox = historySandbox();
const reopened: History[] = [];
afterEach(() => {
  for (const service of reopened.splice(0)) service.close();
  sandbox.dispose();
});

const NOW = Date.UTC(2026, 10, 20, 12);
const LEDGER_TABLES = ['insights_daily_rollups', 'insights_word_counts', 'insights_processed_entries'];

function reopen(dbPath: string): History {
  const service = new HistoryService(dbPath);
  reopened.push(service);
  service.initialize();
  return service;
}

const databaseOf = (service: History) => (service as unknown as { db: BunBetterSqliteAdapter }).db;

function readTables(dbPath: string, tables: string[]): unknown[] {
  const database = new Database(dbPath, { readonly: true });
  try {
    return tables.map((table) => database.query(`SELECT * FROM ${table} ORDER BY 1, 2`).all());
  } finally {
    database.close();
  }
}

test('rejects a second initialization until the current History connection is closed', () => {
  const { service } = sandbox.open();

  expect(() => service.initialize()).toThrow('History is already initialized');
  service.save(transcription('before-reopen', NOW, 'kept after reopening'));
  service.close();

  service.initialize();
  expect(service.getById('before-reopen')?.text).toBe('kept after reopening');
});

describe('History Insights ledger', () => {
  test('matches a full rebuild after saves, bulk delete, and both kinds of prune', () => {
    const originalTimezone = process.env.TZ;
    // Four hundred days in New York cross both daylight-saving changes.
    process.env.TZ = 'America/New_York';
    try {
      const now = new Date(2026, 10, 30, 22).getTime();
      const at = (daysAgo: number, hour: number) => new Date(2026, 10, 30 - daysAgo, hour).getTime();
      const vocabulary = ['alpha', 'bravo', 'charlie', 'delta', 'foxtrot', 'golf', 'hotel'];
      const seeded = Array.from({ length: 400 }, (_, daysAgo) => [9, 13, 18].map((hour, slot) => ({
        daysAgo,
        slot,
        entry: {
          ...transcription(
            `d${daysAgo}-s${slot}`,
            at(daysAgo, hour),
            [vocabulary[daysAgo % 7], vocabulary[(daysAgo + slot) % 5], ...Array(slot).fill('kilo')].join(' '),
            5 + slot * 5,
            500 + (daysAgo % 4) * 250,
          ),
          // Binary fractions, so adding and subtracting them is exact.
          confidence: [0.5, 0.75, 0.875][slot]!,
        },
      }))).flat();

      const { service: seeder, dbPath } = sandbox.open();
      databaseOf(seeder).transaction(() => seeded.forEach(({ entry }) => seeder.save(entry)))();
      seeder.close();
      const service = reopen(dbPath);

      const added = [19, 20, 21].map((hour) => transcription(`new-${hour}`, at(0, hour), 'india juliett'));
      added.forEach((entry) => service.save(entry));

      // More than one SQL batch, and every entry of one day to break the streak.
      const bulk = seeded.filter((row) => (row.daysAgo < 300 && row.slot < 2) || (row.daysAgo === 10 && row.slot === 2));
      expect(service.deleteMany(bulk.map(({ entry }) => entry.id)).deletedCount).toBe(601);
      expect(service.pruneExpiredEntries('90d', now, { cutoffTimestamp: at(380, 23) }).deletedCount).toBe(60);
      expect(service.pruneExpiredEntries('90d', now, { automatic: true }).deletedCount).toBe(6);

      const retained = [
        ...seeded.filter((row) => !bulk.includes(row) && row.daysAgo < 378).map(({ entry }) => entry),
        ...added,
      ];
      const words = new Map<string, number>();
      for (const word of retained.flatMap((entry) => entry.text.split(' '))) {
        words.set(word, (words.get(word) ?? 0) + 1);
      }

      const ranges: InsightsRange[] = ['today', '7d', '30d', '90d', '1y', 'all'];
      const incremental = ranges.map((range) => service.getInsights(range, now));
      const all = incremental.at(-1)!;
      expect(all.indexing.isIndexing).toBe(false);
      expect(all.summary.totalDictations).toBe(retained.length);
      expect(all.summary.totalWords).toBe([...words.values()].reduce((sum, count) => sum + count, 0));
      expect(Object.fromEntries(all.commonWords.map((word) => [word.text, word.count])))
        .toEqual(Object.fromEntries(words));
      // Day 10 is empty: ten days up to today, then 11..377 across the 25-hour day.
      expect(all.currentStreakDays).toBe(10);
      expect(all.summary.longestStreakDays).toBe(367);

      service.rebuildInsights();

      expect(ranges.map((range) => service.getInsights(range, now))).toStrictEqual(incremental);
    } finally {
      // `bun test` runs in UTC without setting TZ; deleting it would leave later files in local time.
      process.env.TZ = originalTimezone ?? 'Etc/UTC';
    }
  });

  test.each(LEDGER_TABLES)('keeps the dictation when %s cannot be written, then catches up', (table) => {
    const { service, dbPath } = sandbox.open([transcription('prior', NOW - 1000, 'prior notes')]);
    const before = readTables(dbPath, LEDGER_TABLES);
    const fault = new Database(dbPath);
    try {
      fault.exec(`CREATE TRIGGER refuse BEFORE INSERT ON ${table}
        BEGIN SELECT RAISE(ABORT, 'synthetic refusal'); END`);

      service.save(transcription('interrupted', NOW, 'interrupted notes'));

      expect(service.getById('interrupted')?.text).toBe('interrupted notes');
      expect(readTables(dbPath, LEDGER_TABLES)).toEqual(before);
      fault.exec('DROP TRIGGER refuse');
    } finally {
      fault.close();
    }
    service.close();

    const insights = reopen(dbPath).getInsights('all', NOW);

    expect(insights.summary).toMatchObject({ totalDictations: 2, totalWords: 4 });
    expect(insights.indexing).toEqual({ isIndexing: false, processedEntries: 2, totalEntries: 2 });
  });
});

describe('History storage', () => {
  test('keeps rows and retention state across a restart, in a shape beta.6 can still write', () => {
    const { service, dbPath } = sandbox.open([
      transcription('old', NOW - 5000, 'older words'),
      transcription('new', NOW, 'newer words'),
    ]);
    service.pruneExpiredEntries('90d', NOW, { cutoffTimestamp: NOW - 10_000 });
    service.close();
    const before = readTables(dbPath, ['transcriptions', 'history_retention_meta']);

    reopen(dbPath).close();

    expect(readTables(dbPath, ['transcriptions', 'history_retention_meta'])).toEqual(before);
    const downgraded = new Database(dbPath);
    try {
      downgraded.exec(`
        CREATE TABLE IF NOT EXISTS insights_daily_rollups (day TEXT PRIMARY KEY, dictations INTEGER NOT NULL,
          words INTEGER NOT NULL, audioSeconds REAL NOT NULL, processingMs INTEGER NOT NULL,
          confidenceSum REAL NOT NULL, confidenceCount INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS insights_word_counts (day TEXT NOT NULL, word TEXT NOT NULL,
          count INTEGER NOT NULL, PRIMARY KEY (day, word));
        CREATE TABLE IF NOT EXISTS insights_processed_entries (id TEXT PRIMARY KEY, processedAt INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_insights_word_counts_word ON insights_word_counts(word);
        INSERT INTO insights_processed_entries (id, processedAt) VALUES ('older-build', 1)
          ON CONFLICT(id) DO UPDATE SET processedAt = excluded.processedAt;
      `);
      expect(downgraded.query(`SELECT t.id FROM transcriptions t
        LEFT JOIN insights_processed_entries p ON p.id = t.id WHERE p.id IS NULL`).all()).toEqual([]);
      for (const table of LEDGER_TABLES) downgraded.exec(`DELETE FROM ${table}`);
    } finally {
      downgraded.close();
    }
  });

  test('saves inside a caller transaction, committing and rolling back with it', () => {
    const { service } = sandbox.open();
    const database = databaseOf(service);

    database.transaction(() => service.save(transcription('committed', NOW, 'kept words')))();
    expect(() => database.transaction(() => {
      service.save(transcription('rolled-back', NOW, 'lost words'));
      throw new Error('synthetic rollback');
    })()).toThrow('synthetic rollback');

    expect(service.getEntryIds()).toEqual(['committed']);
    expect(service.getInsights('all', NOW).summary).toMatchObject({ totalDictations: 1, totalWords: 2 });
  });

  test('returns every stored field, and safe defaults for a row with none, from each read', () => {
    const full: TranscriptionEntry = {
      id: 'full',
      timestamp: NOW,
      text: 'edited words',
      confidence: 0.75,
      audioDuration: 4,
      transcriptionTime: 250,
      wordCount: 2,
      sessionMode: 'long',
      engine: 'synthetic-engine',
      model: 'synthetic-model',
      device: 'cuda',
      computeType: 'float16',
      cudaActive: true,
      editedAt: NOW + 5,
      originalText: 'original words',
    };
    const bare: TranscriptionEntry = {
      id: 'bare',
      timestamp: NOW - 1000,
      text: 'bare words',
      confidence: 0,
      audioDuration: 0,
      transcriptionTime: 0,
      wordCount: undefined,
      sessionMode: undefined,
      engine: undefined,
      model: undefined,
      device: undefined,
      computeType: undefined,
      cudaActive: undefined,
      editedAt: undefined,
      originalText: undefined,
    };
    const { service, dbPath } = sandbox.open([full]);
    const legacy = new Database(dbPath);
    legacy.exec(`INSERT INTO transcriptions (id, timestamp, text) VALUES ('bare', ${bare.timestamp}, 'bare words')`);
    legacy.close();

    expect([service.getById('full'), service.getById('bare')]).toStrictEqual([full, bare]);
    expect(service.getEntries(0, 10).entries.map(({ dateGroup: _group, ...entry }) => entry))
      .toStrictEqual([full, bare]);
    const snapshot = service.createExportSnapshot();
    try {
      expect([...snapshot.iterateExportEntries()]).toStrictEqual([full, bare]);
    } finally {
      snapshot.close();
    }
  });

  test('deletes by ID in batches of at most 500, for both bulk delete and prune', () => {
    const { service } = sandbox.open();
    databaseOf(service).transaction(() => {
      for (let index = 0; index < 1702; index += 1) {
        service.save(transcription(`entry-${index}`, NOW - index, 'synthetic words'));
      }
    })();
    const batches: number[] = [];
    BunBetterSqliteAdapter.onPrepare = (sql) => {
      if (sql.startsWith('DELETE FROM transcriptions WHERE id IN')) batches.push(sql.match(/@id\d+/g)!.length);
    };

    // The 1,201 newest by bulk delete, then the 501 older ones by manual prune.
    const bulk = service.deleteMany(service.getEntryIds().slice(0, 1201));
    const pruned = service.pruneExpiredEntries('7d', NOW, { cutoffTimestamp: NOW });

    expect([bulk.deletedCount, pruned.deletedCount]).toEqual([1201, 501]);
    expect(batches).toEqual([500, 500, 201, 500, 1]);
    expect(service.getEntryIds()).toEqual([]);
  });

  test('exports the entries that existed when the snapshot opened', () => {
    const { service } = sandbox.open([
      transcription('older', NOW - 1000, 'older words'),
      transcription('newer', NOW, 'newer words'),
    ]);
    const snapshot = service.createExportSnapshot();
    const ids = (entries: Iterable<TranscriptionEntry>) => Array.from(entries, (entry) => entry.id);
    try {
      service.delete('newer');
      service.save(transcription('later', NOW + 1000, 'later words'));

      expect(ids(snapshot.iterateExportEntries())).toEqual(['newer', 'older']);
      expect(ids(snapshot.iterateExportEntries(['older', 'later']))).toEqual(['older']);
    } finally {
      snapshot.close();
    }
    snapshot.close();
  });
});

describe('History public surface', () => {
  test('exports only the service, with the same methods', async () => {
    const exported = await import('../src/main/services/history.js');
    expect(Object.keys(exported)).toEqual(['HistoryService']);

    const methods = {
      initialize: 0,
      save: 1,
      getEntries: 3,
      getEntryIds: 1,
      delete: 1,
      deleteMany: 1,
      getById: 1,
      createExportSnapshot: 0,
      getRetentionStatus: 1,
      clearAutoRetentionState: 0,
      previewRetention: 1,
      pruneExpiredEntries: 1,
      startRetentionSchedule: 2,
      getInsights: 1,
      rebuildInsights: 0,
      close: 0,
    } as const;
    for (const [name, parameters] of Object.entries(methods)) {
      const method = HistoryService.prototype[name as keyof typeof methods];
      expect([name, typeof method, method?.length]).toEqual([name, 'function', parameters]);
    }
  });
});
