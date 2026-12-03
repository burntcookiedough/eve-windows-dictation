import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  appRoot,
  isElectronLaunchAllowed,
  runRenderedElectronFixture,
} from './support/launch-electron.mjs';

const electronAllowed = isElectronLaunchAllowed();
const result = electronAllowed
  ? await runRenderedElectronFixture({
      fixturePath: '/tests/fixtures/ui/insights-chart-fixture.html',
      runnerPath: resolve(appRoot, 'tests/fixtures/insights-chart-electron.cjs'),
      timeoutMs: 45_000,
      userDataPrefix: 'eve-insights-chart-',
      label: 'Insights chart fixture',
    })
  : null;

describe.skipIf(!electronAllowed)('rendered Insights chart sizing', () => {
  test('sizes the chart from its mounted host after async data and follows viewport resize', () => {
    expect(result.at400.viewportWidth).toBe(400);
    expect(result.at400.hostWidth).toBeGreaterThan(0);
    expect(result.at400.viewBoxWidth).toBe(Math.floor(result.at400.hostWidth));
    expect(result.at400.headPaddingTop).toBe('16px');
    expect(result.at400.heroFontSize).toBe('68px');
    expect(result.at400.metricFontSize).toBe('22px');
    expect(result.at400.metricPaddingLeft).toBe('18px');
    expect(result.afterResize.viewportWidth).toBe(560);
    expect(result.afterResize.hostWidth).toBeGreaterThan(result.at400.hostWidth);
    expect(result.afterResize.viewBoxWidth).toBe(Math.floor(result.afterResize.hostWidth));
  });

  test('refreshes during indexing without a history event and stops after completion', () => {
    expect(result.initialIndexing.requestCount).toBe(1);
    expect(result.initialIndexing.indexingMessageVisible).toBeTrue();
    expect(result.afterIndexingComplete.requestCount).toBe(2);
    expect(result.afterIndexingComplete.indexingMessageVisible).toBeFalse();
    expect(result.afterCompleteWait.requestCount).toBe(2);
    expect(result.afterCompleteWait.indexingMessageVisible).toBeFalse();
  });
});
