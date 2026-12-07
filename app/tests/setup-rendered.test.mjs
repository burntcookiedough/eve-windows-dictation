import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { appRoot, isElectronLaunchAllowed, runRenderedElectronFixture } from './support/launch-electron.mjs';

test.skipIf(!isElectronLaunchAllowed())('first-run setup takes a fresh profile through a practice result and can be replayed', async () => {
  const result = await runRenderedElectronFixture({
    fixturePath: '/tests/fixtures/ui/setup-fixture.html',
    runnerPath: resolve(appRoot, 'tests/fixtures/setup-electron.cjs'),
    userDataPrefix: 'eve-setup-',
  });
  expect(result.progress).toBe(48);
  expect(result.waitsForModel).toBeTrue();
  expect(result.silentHint).toBeTrue();
  expect(result.level).toBeGreaterThan(0);
  expect(result.micReleased).toBeTrue();
  expect(result.hotkey).toBe('Ctrl+Alt+Win');
  expect(result.waitsForResult).toBeTrue();
  expect(result.result).toBe('This is my first dictation.');
  expect(result.dismissed).toBeTrue();
  expect(result.reopened).toBeTrue();
  expect(result.recoveryFocused).toBeTrue();
}, 60_000);
