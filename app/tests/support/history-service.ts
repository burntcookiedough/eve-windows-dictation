import { Database as BunDatabase } from 'bun:sqlite';
import { mock } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TranscriptionEntry } from '../../src/shared/types.js';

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
 * HistoryService SQLite logic runs in `bun test` without spawning electron.exe.
 */
export class BunBetterSqliteAdapter {
  /** Called with each statement before it is prepared, to act in the middle of an operation. */
  static onPrepare: ((sql: string) => void) | undefined;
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
    BunBetterSqliteAdapter.onPrepare?.(sql);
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

export const { HistoryService } = await import('../../src/main/services/history.js');
export type History = InstanceType<typeof HistoryService>;

export function transcription(
  id: string,
  timestamp: number,
  text: string,
  audioDuration = 10,
  transcriptionTime = 1000,
): TranscriptionEntry {
  return {
    id,
    timestamp,
    text,
    audioDuration,
    transcriptionTime,
    confidence: 0.9,
    sessionMode: 'quick',
  };
}

/** Throwaway History databases. Call `dispose` after each test. */
export function historySandbox() {
  const directories: string[] = [];
  const services: History[] = [];
  return {
    open(entries: TranscriptionEntry[] = []) {
      // Hosted Windows runners report TEMP as an 8.3 short path.
      const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'eve-history-')));
      directories.push(directory);
      const dbPath = path.join(directory, 'history.db');
      const service = new HistoryService(dbPath);
      service.initialize();
      services.push(service);
      for (const entry of entries) service.save(entry);
      return { service, directory, dbPath };
    },
    dispose(): void {
      BunBetterSqliteAdapter.onPrepare = undefined;
      for (const service of services.splice(0)) service.close();
      for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
    },
  };
}
