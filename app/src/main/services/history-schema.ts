import type Database from 'better-sqlite3';

export function ensureHistorySchema(db: Database.Database): void {
  // Enable WAL mode, bounded lock wait, and zero-fill of freed pages on delete.
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 2000');
  db.pragma('secure_delete = ON');

  // Create table and index
  db.exec(`
      CREATE TABLE IF NOT EXISTS transcriptions (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        text TEXT NOT NULL,
        confidence REAL,
        audioDuration REAL,
        transcriptionTime INTEGER,
        wordCount INTEGER,
        sessionMode TEXT,
        engine TEXT,
        model TEXT,
        device TEXT,
        computeType TEXT,
        cudaActive INTEGER,
        editedAt INTEGER,
        originalText TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_timestamp ON transcriptions(timestamp DESC);
    `);

  migrateSchema(db);
}

function migrateSchema(db: Database.Database): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(transcriptions)').all() as Array<{ name: string }>)
      .map((column) => column.name)
  );

  const migrations: Array<[string, string]> = [
    ['wordCount', 'ALTER TABLE transcriptions ADD COLUMN wordCount INTEGER'],
    ['sessionMode', 'ALTER TABLE transcriptions ADD COLUMN sessionMode TEXT'],
    ['engine', 'ALTER TABLE transcriptions ADD COLUMN engine TEXT'],
    ['model', 'ALTER TABLE transcriptions ADD COLUMN model TEXT'],
    ['device', 'ALTER TABLE transcriptions ADD COLUMN device TEXT'],
    ['computeType', 'ALTER TABLE transcriptions ADD COLUMN computeType TEXT'],
    ['cudaActive', 'ALTER TABLE transcriptions ADD COLUMN cudaActive INTEGER'],
  ];

  for (const [column, sql] of migrations) {
    if (!columns.has(column)) {
      db.exec(sql);
    }
  }
}

export function createRetentionMetaTable(db: Database.Database): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS history_retention_meta (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
    `);
}
