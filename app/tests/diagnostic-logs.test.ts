import { expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDiagnosticLogTransport } from '../src/main/services/diagnostic-logs.js';
import { addTransport, createLogger } from '../src/main/lib/logger.js';

const CAP_BYTES = 1024 * 1024;
const stamp = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

function seedFullLogSet(profile: string) {
  const logs = path.join(profile, 'logs');
  const current = path.join(logs, 'eve.log');
  const transport = createDiagnosticLogTransport(profile, () => true);
  const emit = (second: number) => transport({
    context: 'App', message: 'Eve starting', level: 'info', timestamp: stamp(second),
  });

  emit(1);
  fs.truncateSync(current, CAP_BYTES);
  emit(2);
  fs.truncateSync(current, CAP_BYTES);
  emit(3);
  fs.truncateSync(current, CAP_BYTES);

  return { logs, current, emit };
}

test('keeps the three newest log files and rotates before exceeding 1 MiB', () => {
  const profile = fs.mkdtempSync(path.join(tmpdir(), 'eve-diagnostic-rotation-'));
  const logs = path.join(profile, 'logs');
  const current = path.join(logs, 'eve.log');
  const cap = 1024 * 1024;
  const transport = createDiagnosticLogTransport(profile, () => true);
  const stamp = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));
  const emit = (second: number) => transport({
    context: 'App', message: 'Eve starting', level: 'info', timestamp: stamp(second),
  });
  try {
    emit(1);
    const entrySize = fs.statSync(current).size;
    fs.truncateSync(current, cap - entrySize);
    emit(2);
    expect(fs.statSync(current).size).toBe(cap);
    expect(fs.readdirSync(logs)).toEqual(['eve.log']);

    for (const second of [3, 4, 5]) {
      if (second !== 3) fs.truncateSync(current, cap);
      emit(second);
    }

    expect(fs.readdirSync(logs).sort()).toEqual(['eve.1.log', 'eve.2.log', 'eve.log']);
    for (const [name, second] of [['eve.log', 5], ['eve.1.log', 4], ['eve.2.log', 3]] as const) {
      const file = path.join(logs, name);
      expect(fs.statSync(file).size).toBeLessThanOrEqual(cap);
      expect(fs.readFileSync(file, 'utf8')).toContain(stamp(second).toISOString());
    }
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('diagnostic logging leaves redirected folders alone and can write once the folder is safe', () => {
  const sandbox = fs.mkdtempSync(path.join(tmpdir(), 'eve-diagnostic-redirect-'));
  const profile = path.join(sandbox, 'profile');
  const outside = path.join(sandbox, 'outside');
  const logDir = path.join(profile, 'logs');
  let enabled = true;
  try {
    fs.mkdirSync(profile);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, logDir, 'junction');
    addTransport(createDiagnosticLogTransport(profile, () => enabled));
    const logger = createLogger('App');

    logger.info('Eve starting');
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.unlinkSync(logDir);
    logger.info('Eve starting');
    expect(fs.readdirSync(logDir)).toEqual(['eve.log']);
  } finally {
    enabled = false;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('keeps existing archives intact when eve.log is locked during rotation', () => {
  const profile = fs.mkdtempSync(path.join(tmpdir(), 'eve-diagnostic-locked-'));
  const realRenameSync = fs.renameSync;
  let renameSpy: ReturnType<typeof spyOn> | undefined;
  try {
    const { logs, current, emit } = seedFullLogSet(profile);
    renameSpy = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === current) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return realRenameSync(from, to);
    });

    expect(() => emit(4)).toThrow('EBUSY');
    expect(() => emit(5)).toThrow('EBUSY');

    expect(fs.readdirSync(logs).sort()).toEqual(['eve.1.log', 'eve.2.log', 'eve.log']);
    for (const [name, second] of [['eve.log', 3], ['eve.1.log', 2], ['eve.2.log', 1]] as const) {
      const file = path.join(logs, name);
      expect(fs.statSync(file).size).toBe(CAP_BYTES);
      const text = fs.readFileSync(file, 'utf8');
      expect(text).toContain(stamp(second).toISOString());
      expect(text).not.toContain(stamp(4).toISOString());
      expect(text).not.toContain(stamp(5).toISOString());
    }

    renameSpy.mockRestore();
    renameSpy = undefined;
    emit(6);

    expect(fs.readdirSync(logs).sort()).toEqual(['eve.1.log', 'eve.2.log', 'eve.log']);
    for (const [name, second] of [['eve.log', 6], ['eve.1.log', 3], ['eve.2.log', 2]] as const) {
      const file = path.join(logs, name);
      expect(fs.statSync(file).size).toBeLessThanOrEqual(CAP_BYTES);
      expect(fs.readFileSync(file, 'utf8')).toContain(stamp(second).toISOString());
    }
  } finally {
    renameSpy?.mockRestore();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('rolls back staged eve.log when an archive cannot be rotated', () => {
  const profile = fs.mkdtempSync(path.join(tmpdir(), 'eve-diagnostic-archive-lock-'));
  const realRenameSync = fs.renameSync;
  let renameSpy: ReturnType<typeof spyOn> | undefined;
  try {
    const { logs, emit } = seedFullLogSet(profile);
    const archive1 = path.join(logs, 'eve.1.log');
    renameSpy = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === archive1) {
        throw Object.assign(new Error('EBUSY: archive locked'), { code: 'EBUSY' });
      }
      return realRenameSync(from, to);
    });

    expect(() => emit(4)).toThrow('EBUSY');

    expect(fs.readdirSync(logs).sort()).toEqual(['eve.1.log', 'eve.2.log', 'eve.log']);
    for (const [name, second] of [['eve.log', 3], ['eve.1.log', 2], ['eve.2.log', 1]] as const) {
      const file = path.join(logs, name);
      expect(fs.statSync(file).size).toBe(CAP_BYTES);
      expect(fs.readFileSync(file, 'utf8')).toContain(stamp(second).toISOString());
    }
  } finally {
    renameSpy?.mockRestore();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('recovers an interrupted eve.log.rotating before appending new entries', () => {
  const profile = fs.mkdtempSync(path.join(tmpdir(), 'eve-diagnostic-recover-'));
  try {
    const { logs, current, emit } = seedFullLogSet(profile);
    const staging = path.join(logs, 'eve.log.rotating');
    fs.renameSync(current, staging);

    emit(4);

    expect(fs.readdirSync(logs).sort()).toEqual(['eve.1.log', 'eve.2.log', 'eve.log']);
    for (const [name, second] of [['eve.log', 4], ['eve.1.log', 3], ['eve.2.log', 2]] as const) {
      const file = path.join(logs, name);
      expect(fs.statSync(file).size).toBeLessThanOrEqual(CAP_BYTES);
      expect(fs.readFileSync(file, 'utf8')).toContain(stamp(second).toISOString());
    }
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
