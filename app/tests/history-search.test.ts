import { Database as BunDatabase } from 'bun:sqlite';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DictationSessionMode, HistoryFilters, TranscriptionEntry } from '../src/shared/types.js';

const temporaryDirectories: string[] = [];

function bindNamedParams(sql: string, params?: Record<string, unknown>): Record<string, unknown> {
  if (!params) return {};
  const bound: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (sql.includes(`@${key}`)) {
      bound[`@${key}`] = value === undefined ? null : value;
    }
  }
  return bound;
}

/**
 * Minimal better-sqlite3-compatible wrapper around bun:sqlite so real
 * HistoryService SQLite queries run in `bun test` without spawning electron.exe.
 */
class BunBetterSqliteAdapter {
  private readonly inner: BunDatabase;
  private txDepth = 0;

  constructor(filename: string, options?: { readonly?: boolean; fileMustExist?: boolean }) {
    this.inner = new BunDatabase(filename, {
      readonly: Boolean(options?.readonly),
      create: !options?.fileMustExist,
    });
  }

  pragma(statement: string): unknown {
    return this.inner.query(`PRAGMA ${statement}`).all();
  }

  exec(sql: string): this {
    this.inner.exec(sql);
    return this;
  }

  prepare(sql: string) {
    const query = this.inner.query(sql);
    return {
      run: (params?: Record<string, unknown>) => {
        const bound = bindNamedParams(sql, params);
        return Object.keys(bound).length > 0 ? query.run(bound as never) : query.run();
      },
      get: (params?: Record<string, unknown>) => {
        const bound = bindNamedParams(sql, params);
        const row = Object.keys(bound).length > 0 ? query.get(bound as never) : query.get();
        return row ?? undefined;
      },
      all: (params?: Record<string, unknown>) => {
        const bound = bindNamedParams(sql, params);
        return Object.keys(bound).length > 0 ? query.all(bound as never) : query.all();
      },
      iterate: (params?: Record<string, unknown>) => {
        const bound = bindNamedParams(sql, params);
        return (Object.keys(bound).length > 0 ? query.iterate(bound as never) : query.iterate()) as IterableIterator<unknown>;
      },
    };
  }

  transaction<T extends (...args: never[]) => unknown>(fn: T): T & { immediate: T } {
    const execTx = (beginSql: string, ...args: Parameters<T>): ReturnType<T> => {
      const depth = this.txDepth;
      const savepoint = `sp_${depth}`;
      this.inner.exec(depth === 0 ? beginSql : `SAVEPOINT ${savepoint}`);
      this.txDepth += 1;
      try {
        const result = fn(...args);
        this.inner.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
        return result as ReturnType<T>;
      } catch (error) {
        try {
          if (depth === 0) {
            this.inner.exec('ROLLBACK');
          } else {
            this.inner.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            this.inner.exec(`RELEASE SAVEPOINT ${savepoint}`);
          }
        } catch {
          // Ignore rollback error after failed transaction.
        }
        throw error;
      } finally {
        this.txDepth -= 1;
      }
    };
    const runTx = ((...args: Parameters<T>) => execTx('BEGIN', ...args)) as T & { immediate: T };
    runTx.immediate = ((...args: Parameters<T>) => execTx('BEGIN IMMEDIATE', ...args)) as T;
    return runTx;
  }

  close(): void {
    this.inner.close();
  }
}

mock.module('better-sqlite3', () => ({
  default: BunBetterSqliteAdapter,
}));

mock.module('electron', () => ({
  app: {
    getPath: () => tmpdir(),
  },
}));

const { HistoryService } = await import('../src/main/services/history.js');

const openServices: Array<InstanceType<typeof HistoryService>> = [];

afterEach(() => {
  for (const service of openServices.splice(0)) {
    service.close();
  }
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHistoryService(entries: Array<{ id: string; text: string; sessionMode?: DictationSessionMode }>): InstanceType<typeof HistoryService> {
  const dir = mkdtempSync(path.join(tmpdir(), 'eve-history-search-'));
  temporaryDirectories.push(dir);
  const service = new HistoryService(path.join(dir, 'history.db'));
  service.initialize();
  openServices.push(service);

  const baseTimestamp = 1_750_000_000_000;
  entries.forEach((item, index) => {
    const entry: TranscriptionEntry = {
      id: item.id,
      timestamp: baseTimestamp + index * 1000,
      text: item.text,
      audioDuration: 5,
      transcriptionTime: 500,
      confidence: 0.95,
      sessionMode: item.sessionMode ?? 'quick',
    };
    service.save(entry);
  });

  return service;
}

function searchBoth(service: InstanceType<typeof HistoryService>, filters: HistoryFilters) {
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
