import { Database } from 'bun:sqlite';
import { afterEach, expect, spyOn, test } from 'bun:test';
import {
  BunBetterSqliteAdapter,
  historySandbox,
  transcription,
  type History,
} from './support/history-service';

const sandbox = historySandbox();
const NOW = Date.UTC(2026, 10, 20, 12);
const OLD = Date.UTC(2026, 0, 1, 12);
const databaseOf = (service: History) => (service as unknown as { db: BunBetterSqliteAdapter }).db;

afterEach(() => sandbox.dispose());

test('initialization creates retention metadata before the Insights migration can fail', () => {
  const prepare = BunBetterSqliteAdapter.prototype.prepare;
  let retentionTable: unknown;
  const failMigration = spyOn(BunBetterSqliteAdapter.prototype, 'prepare').mockImplementation(
    function (this: BunBetterSqliteAdapter, sql: string) {
      if (/SELECT COUNT\(\*\) as count FROM insights_processed_entries/i.test(sql)) {
        retentionTable = prepare.call(this, `
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'history_retention_meta'
        `).get();
        throw new Error('injected Insights migration failure');
      }
      return prepare.call(this, sql);
    },
  );
  try {
    expect(() => sandbox.open()).toThrow('injected Insights migration failure');
    expect(retentionTable).toEqual({ name: 'history_retention_meta' });
  } finally {
    failMigration.mockRestore();
  }
});

test('a failed initialization closes its connection and lets the service retry', () => {
  const { service } = sandbox.open();
  service.close();
  const failSetup = spyOn(BunBetterSqliteAdapter.prototype, 'pragma')
    .mockImplementationOnce(() => { throw new Error('injected schema setup failure'); });
  const closeDatabase = spyOn(BunBetterSqliteAdapter.prototype, 'close');
  try {
    expect(() => service.initialize()).toThrow('injected schema setup failure');
    expect(closeDatabase).toHaveBeenCalledTimes(1);
    service.initialize();
    service.save(transcription('after-retry', NOW, 'alpha'));
    expect(service.getById('after-retry')?.text).toBe('alpha');
  } finally {
    failSetup.mockRestore();
    closeDatabase.mockRestore();
  }
});

test('close cancels pending Insights catch-up before closing SQLite', () => {
  const { service, dbPath } = sandbox.open();
  const db = databaseOf(service);
  db.exec(`
    CREATE TRIGGER fail_insights BEFORE INSERT ON insights_processed_entries
    BEGIN SELECT RAISE(ABORT, 'injected ledger failure'); END;
  `);

  const handle = setTimeout(() => {}, 60_000);
  const events: string[] = [];
  const originalClearTimeout = globalThis.clearTimeout;
  const close = db.close.bind(db);
  const setTimer = spyOn(globalThis, 'setTimeout').mockReturnValue(handle);
  const clearTimer = spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
    if (timer === handle) events.push('cancel catch-up');
    originalClearTimeout(timer);
  });
  const closeDb = spyOn(db, 'close').mockImplementation(() => {
    events.push('close database');
    close();
  });
  try {
    service.save(transcription('pending', NOW, 'alpha'));
    expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 50);
    service.close();
    service.close();
    expect(events).toEqual(['cancel catch-up', 'close database']);
  } finally {
    setTimer.mockRestore();
    clearTimer.mockRestore();
    closeDb.mockRestore();
    originalClearTimeout(handle);
  }

  const writer = new Database(dbPath);
  try {
    writer.exec('DROP TRIGGER fail_insights');
  } finally {
    writer.close();
  }
  service.initialize();
  expect(service.getInsights('all', NOW).summary.totalDictations).toBe(1);
});

test('startup and Insights reads each process only their catch-up batch', () => {
  const { service } = sandbox.open();
  databaseOf(service).exec(`
    WITH RECURSIVE pending(id) AS (
      VALUES (1)
      UNION ALL SELECT id + 1 FROM pending WHERE id < 1251
    )
    INSERT INTO transcriptions (id, timestamp, text)
    SELECT 'pending-' || id, id, 'alpha' FROM pending;
  `);

  service.close();
  service.initialize();
  const indexed = databaseOf(service).prepare('SELECT COUNT(*) AS count FROM insights_processed_entries');
  expect(indexed.get()).toEqual({ count: 250 });
  expect(service.getInsights('all', NOW).indexing).toEqual({
    isIndexing: true,
    processedEntries: 1250,
    totalEntries: 1251,
  });
});

test('retention checkpoints WAL only after a committed nonempty prune', () => {
  const { service, dbPath } = sandbox.open([transcription('expired', OLD, 'alpha')]);
  const db = databaseOf(service);
  const reader = new Database(dbPath, { readonly: true });
  const pragma = db.pragma.bind(db);
  const checkpoints: Array<{ statement: string; visibleRows: number }> = [];
  const spy = spyOn(db, 'pragma').mockImplementation((statement) => {
    const row = reader.query('SELECT COUNT(*) AS count FROM transcriptions').get() as { count: number };
    checkpoints.push({ statement, visibleRows: row.count });
    return pragma(statement);
  });

  try {
    expect(service.pruneExpiredEntries('90d', NOW, { cutoffTimestamp: OLD - 1 }).deletedCount).toBe(0);
    expect(checkpoints).toEqual([]);
    db.exec(`
      CREATE TRIGGER fail_retention BEFORE UPDATE ON history_retention_meta
      BEGIN SELECT RAISE(ABORT, 'injected retention failure'); END;
    `);
    expect(() => service.pruneExpiredEntries('90d', NOW)).toThrow('injected retention failure');
    expect(service.getById('expired')).not.toBeNull();
    expect(checkpoints).toEqual([]);
    db.exec('DROP TRIGGER fail_retention');

    expect(service.pruneExpiredEntries('90d', NOW).deletedCount).toBe(1);
    expect(checkpoints).toEqual([{ statement: 'wal_checkpoint(PASSIVE)', visibleRows: 0 }]);
  } finally {
    spy.mockRestore();
    reader.close();
  }
});
