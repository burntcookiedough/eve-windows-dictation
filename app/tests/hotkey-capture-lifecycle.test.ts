import { expect, test } from 'bun:test';
import { resolve } from 'node:path';

test('hotkey lifecycle runs with isolated Electron and keyboard hook mocks', () => {
  const fixture = resolve(import.meta.dir, 'fixtures/hotkey-capture-lifecycle-fixture.ts');
  const child = Bun.spawnSync([process.execPath, 'test', fixture], { windowsHide: true });
  const stderr = child.stderr.toString();
  expect(child.exitCode, stderr).toBe(0);
  expect(stderr).toMatch(/\b[1-9]\d* pass/);
}, 30_000);
