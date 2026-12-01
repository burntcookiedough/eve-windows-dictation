import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Guards for the page-switch jank fixes. Measurements and the rerunnable
// headless trace live in scripts/perf/ui-switch-trace.mjs.
const read = (path: string) => readFileSync(new URL(`../src/renderer/app/${path}`, import.meta.url), 'utf8');
const appCss = read('app.css');
const homeView = read('views/HomeView.svelte');
const insightsView = read('views/InsightsView.svelte');
const historyView = read('views/HistoryView.svelte');
const insightsChart = read('insights-chart.ts');

function cssRule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  expect(match, `missing CSS rule ${selector}`).not.toBeNull();
  return match![1]!;
}

describe('renderer render-cost guards', () => {
  test('hidden kept-alive pages skip rendering after their fade-out', () => {
    const inactive = cssRule(appCss, '.app-page-layer');
    const active = cssRule(appCss, '.app-page-layer--active');
    expect(inactive).toContain('content-visibility: hidden;');
    expect(inactive).toMatch(/transition:[^;]*content-visibility 0s linear \.16s/);
    expect(inactive).toContain('transition-behavior: allow-discrete;');
    expect(active).toContain('content-visibility: visible;');
  });

  test('finished reveal animations do not keep compositor layers alive', () => {
    expect(appCss).toContain('animation: page-rise .75s var(--ease) backwards;');
    expect(appCss).toContain('animation: home-cell .6s var(--ease) backwards;');
    expect(insightsView).toContain('animation: cell-in .6s var(--ease) backwards;');
    expect(`${appCss}\n${insightsView}`).not.toMatch(/animation:\s*(page-rise|home-cell|cell-in)[^;]*\bboth\b/);
  });

  test('per-item render paths use cached locale formatters', () => {
    for (const [name, source] of Object.entries({ homeView, insightsView, historyView, insightsChart })) {
      expect(source, name).not.toMatch(/\.toLocale(Date|Time)?String\(/);
    }
  });

  test('the home activity grid rebuilds per day, not per clock tick', () => {
    const activity = /let activityDays = \$derived\.by\(([\s\S]*?)\n {2}\}\);/.exec(homeView)?.[1];
    expect(activity).toBeDefined();
    expect(activity).toContain('todayKey');
    expect(activity).not.toMatch(/\bnow\b/);
    expect(homeView).toContain('title={day.title}');
  });
});
