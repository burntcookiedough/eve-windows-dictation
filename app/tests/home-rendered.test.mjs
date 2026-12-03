import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  appRoot,
  isElectronLaunchAllowed,
  runRenderedElectronFixture,
} from './support/launch-electron.mjs';

const screenshotDir = resolve(tmpdir(), 'eve-home-screenshots');
const electronAllowed = isElectronLaunchAllowed();
const result = electronAllowed
  ? await runRenderedElectronFixture({
      fixturePath: '/tests/fixtures/ui/home-fixture.html',
      runnerPath: resolve(appRoot, 'tests/fixtures/home-electron.cjs'),
      env: { EVE_HOME_SCREENSHOT_DIR: screenshotDir },
      userDataPrefix: 'eve-home-',
      label: 'Home fixture',
    })
  : null;

describe.skipIf(!electronAllowed)('rendered Home experience', () => {
  test('refreshes unfinished indexing then stops polling and displays the complete-history streak', () => {
    expect(result.indexingRefresh.initial).toBe('—');
    expect(result.indexingRefresh.completed).toEqual({ words: '123', streak: '400', calls: 2 });
    expect(result.indexingRefresh.settledCalls).toBe(2);
  });
  test('keeps the two-column Home, transcript, and shortcuts visible without page overflow', () => {
    expect(result.measurements).toHaveLength(9);
    for (const measurement of result.measurements) {
      expect(measurement.presence).toBeTrue();
      expect(measurement.cactus).toBeTrue();
      expect(measurement.stats).toBeTrue();
      expect(measurement.transcript).toBeTrue();
      expect(measurement.shortcuts).toBeTrue();
      expect(measurement.owner.overflowY).toBe('hidden');
      expect(measurement.owner.scrollWidth).toBeLessThanOrEqual(measurement.owner.clientWidth);
      expect(measurement.owner.scrollHeight).toBeLessThanOrEqual(measurement.owner.clientHeight);
      expect(measurement.document.scrollWidth).toBeLessThanOrEqual(measurement.document.clientWidth);
    }
  });

  test('shows truthful service phases and keeps retry available for managed errors', () => {
    expect(result.measurements.find((item) => item.phase === 'ready').status).toBe('ready');
    expect(result.measurements.find((item) => item.phase === 'downloading').status).toContain('downloading model (48%)');
    expect(result.measurements.find((item) => item.phase === 'error').status).toContain('speech setup needs attention');
    expect(result.measurements.find((item) => item.phase === 'error').retryButton).toBeTrue();
  });

  test('writes isolated deterministic screenshots', () => {
    expect(result.screenshots).toHaveLength(3);
    for (const screenshot of result.screenshots) expect(existsSync(screenshot)).toBeTrue();
    expect(existsSync(result.userDataPath)).toBeFalse();
  });
});
