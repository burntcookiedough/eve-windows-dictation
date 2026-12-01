import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Guards for the page-switch jank fixes. Measurements and the rerunnable
// headless trace live in scripts/perf/ui-switch-trace.mjs.
const read = (path: string) => readFileSync(new URL(`../src/renderer/app/${path}`, import.meta.url), 'utf8');
const appCss = read('app.css');
const insightsView = read('views/InsightsView.svelte');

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
});
