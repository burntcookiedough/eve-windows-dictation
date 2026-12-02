import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  appRoot,
  isElectronLaunchAllowed,
  runRenderedElectronFixture,
} from './support/launch-electron.mjs';

const screenshotDir = resolve(tmpdir(), 'eve-phase3-settings-server-screenshots');
const electronAllowed = isElectronLaunchAllowed();
const result = electronAllowed
  ? await runRenderedElectronFixture({
      fixturePath: '/tests/fixtures/ui/settings-server-fixture.html',
      runnerPath: resolve(appRoot, 'tests/fixtures/settings-server-electron.cjs'),
      env: { EVE_PHASE3_SCREENSHOT_DIR: screenshotDir },
      userDataPrefix: 'eve-settings-server-',
      label: 'Electron Server fixture',
    })
  : null;
const measurements = result?.measurements;

describe.skipIf(!electronAllowed)('rendered Phase 3 Server and diagnostics fixture', () => {
  test('keeps server labels and runtime values readable on the light surface', () => {
    const luminance = color => color.match(/[\d.]+/g).slice(0, 3).map(Number).map(c => {
      const v = c / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    expect(result.lightMeasurements).toHaveLength(2);
    for (const measurement of result.lightMeasurements) {
      const background = luminance(measurement.background);
      for (const color of [measurement.label, ...measurement.values]) {
        const foreground = luminance(color);
        const contrast = (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
        expect(contrast).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  test('keeps one page scroll owner and no horizontal overflow at narrow/high zoom states', () => {
    expect(measurements.length).toBe(48);
    for (const measurement of measurements) {
      expect(measurement.owner.overflowY).toBe('auto');
      expect(measurement.owner.scrollHeight).toBeGreaterThanOrEqual(measurement.owner.clientHeight);
      expect(measurement.owner.scrollWidth).toBeLessThanOrEqual(measurement.owner.clientWidth);
      expect(measurement.document.scrollWidth).toBeLessThanOrEqual(measurement.document.clientWidth);
      expect(measurement.scrollersOutsideLogs).toBe(1);
      expect(measurement.controlsContained, JSON.stringify({ state: measurement.state, zoom: measurement.zoom, viewport: measurement.viewport, controlBounds: measurement.controlBounds, owner: measurement.owner.rect })).toBeTrue();
    }
  });

  test('renders managed ready and error health states with enabled managed actions', () => {
    const ready = measurements.find((measurement) => measurement.state === 'managed-ready' && measurement.zoom === 1 && measurement.viewport.width === 960);
    const error = measurements.find((measurement) => measurement.state === 'managed-error' && measurement.zoom === 1 && measurement.viewport.width === 960);
    expect(ready.status).toBe('Running');
    expect(ready.healthButtonsDisabled.every((disabled) => disabled === false)).toBeTrue();
    expect(error.status).toBe('Error');
    expect(error.healthButtonsDisabled.every((disabled) => disabled === false)).toBeTrue();
  });

  test('aligns diagnostic copy and lifecycle actions consistently without colored button blocks', () => {
    for (const measurement of measurements.filter(m => ['managed-ready', 'managed-error'].includes(m.state))) {
      expect(Math.abs(measurement.diagnosticsCopyBounds.right - measurement.diagnosticsBounds.right)).toBeLessThan(2);
      const statusCenter = (measurement.healthStatusBounds.top + measurement.healthStatusBounds.bottom) / 2;
      const actionsCenter = (measurement.healthActionsBounds.top + measurement.healthActionsBounds.bottom) / 2;
      expect(Math.abs(statusCenter - actionsCenter)).toBeLessThan(2);
      for (const action of measurement.healthActionStyles) {
        expect(action.width).toBeGreaterThan(0);
        expect(action.background).toBe('rgba(0, 0, 0, 0)');
        expect(action.color).not.toBe('rgba(0, 0, 0, 0)');
      }
    }
  });

  test('keeps collapsed and expanded logs associated, private-data warning visible, and output bounded', () => {
    const collapsed = measurements.find((measurement) => measurement.state === 'managed-ready' && !measurement.logsExpanded && measurement.zoom === 1 && measurement.viewport.width === 960);
    const expanded = measurements.find((measurement) => measurement.state === 'managed-ready' && measurement.logsExpanded && measurement.zoom === 1 && measurement.viewport.width === 960);
    expect(collapsed.logsAssociation).toBeTrue();
    expect(collapsed.logsExpanded).toBeFalse();
    expect(collapsed.privacyWarning).toBeTrue();
    expect(expanded.logsAssociation).toBeTrue();
    expect(expanded.logsExpanded).toBeTrue();
    expect(expanded.logsScroller.overflowY).toBe('auto');
    expect(expanded.logsScroller.overscrollBehaviorY).toBe('contain');
    expect(expanded.logsScroller.scrollHeight).toBeGreaterThan(expanded.logsScroller.clientHeight);
    expect(expanded.logsScroller.tabIndex).toBe(0);
    expect(expanded.logsScroller.role).toBe('log');
    expect(expanded.logsScroller.ariaLabel).toBe('Server log output');
  });

  test('distinguishes loading, empty, unavailable, short, and bounded long log states', () => {
    const short = measurements.find((measurement) => measurement.state === 'managed-short' && measurement.zoom === 1 && measurement.viewport.width === 960);
    const empty = measurements.find((measurement) => measurement.state === 'managed-empty' && measurement.zoom === 1 && measurement.viewport.width === 960);
    const unavailable = measurements.find((measurement) => measurement.state === 'managed-log-error' && measurement.zoom === 1 && measurement.viewport.width === 960);
    const loading = measurements.find((measurement) => measurement.state === 'managed-log-loading' && measurement.zoom === 1 && measurement.viewport.width === 960);
    const long = measurements.find((measurement) => measurement.state === 'managed-long' && measurement.zoom === 1 && measurement.viewport.width === 960);

    expect(short.logState).toBe('ready');
    expect(short.logBodySize).toBe('short');
    expect(short.logsScroller.overflowY).toBe('hidden');
    expect(short.logCopyDisabled).toBeFalse();

    expect(empty.logState).toBe('empty');
    expect(empty.logEmpty).toBeTrue();
    expect(empty.logCopyDisabled).toBeTrue();
    expect(empty.logsScroller).toBeNull();

    expect(unavailable.logState).toBe('error');
    expect(unavailable.logError).toBeTrue();
    expect(unavailable.logStateRole).toBe('alert');
    expect(unavailable.logRetryVisible).toBeTrue();
    expect(unavailable.logCopyDisabled).toBeTrue();
    expect(unavailable.logsScroller).toBeNull();

    expect(loading.logState).toBe('loading');
    expect(loading.logStateRole).toBe('status');
    expect(loading.logStateLive).toBe('polite');
    expect(loading.logCopyDisabled).toBeTrue();
    expect(loading.logsScroller).toBeNull();

    expect(long.logBodySize).toBe('long');
    expect(long.logsScroller.overflowY).toBe('auto');
    expect(long.logsScroller.overscrollBehaviorY).toBe('contain');
  });

  test('keeps heading associations, visible focus, and long strings contained', () => {
    const longStates = measurements.filter((measurement) => measurement.state === 'managed-long');
    for (const measurement of longStates) {
      expect(measurement.headingAssociation).toBeTrue();
      expect(measurement.headingIdsUnique).toBeTrue();
      expect(measurement.headingLevels[0]).toBe(1);
      expect(measurement.headingLevels.slice(1).every((level) => level === 2 || level === 3)).toBeTrue();
      expect(measurement.serverSubsectionCount).toBe(3); // Diagnostics, health, logs.
      expect(measurement.focus.focused).toBeTrue();
      expect(measurement.focus.outlineWidth !== '0px' || measurement.focus.boxShadow !== 'none' || measurement.focus.containerBoxShadow !== 'none').toBeTrue();
    }
  });

  test('cleans the isolated Electron userData directory and writes deterministic screenshots', () => {
    expect(result.screenshots).toHaveLength(4);
    for (const screenshot of result.screenshots) {
      expect(existsSync(screenshot)).toBeTrue();
    }
    expect(result.userDataExists).toBeFalse();
  });
});
