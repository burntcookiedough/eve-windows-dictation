import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compile as compileTailwind, optimize } from '@tailwindcss/node';
import { compile as compileSvelte, preprocess } from 'svelte/compiler';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

// Guards for the page-switch jank fixes. The CSS checks run on the CSS the
// build ships: Tailwind compiles app.css, the Svelte compiler emits component
// CSS, and @tailwindcss/node's optimize() (LightningCSS) minifies both, which
// may reorder declarations. Measurements and runtime checks live in
// scripts/perf/ui-switch-trace.mjs (--verify).
const appDir = new URL('../src/renderer/app/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, appDir), 'utf8');

let appCss = '';
let insightsCss = '';

async function buildAppCss(): Promise<string> {
  const compiler = await compileTailwind(read('app.css'), { base: fileURLToPath(appDir), onDependency: () => {} });
  return optimize(compiler.build([]), { minify: true }).code;
}

async function buildComponentCss(path: string): Promise<string> {
  const filename = fileURLToPath(new URL(path, appDir));
  const preprocessed = await preprocess(read(path), vitePreprocess(), { filename });
  const css = compileSvelte(preprocessed.code, { filename, css: 'external', generate: 'client' }).css?.code ?? '';
  return optimize(css, { minify: true }).code;
}

beforeAll(async () => {
  appCss = await buildAppCss();
  insightsCss = await buildComponentCss('views/InsightsView.svelte');
});

function splitTopLevel(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of value) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

// Declarations of the first rule whose selector matches, in shipped order.
function declarations(css: string, selector: RegExp): Array<[string, string]> {
  const rule = new RegExp(`(?:^|[}\\s])(${selector.source})\\{([^}]*)\\}`).exec(css);
  expect(rule, `missing compiled rule ${selector}`).not.toBeNull();
  return splitDeclarations(rule![2]!);
}

function splitDeclarations(block: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let depth = 0;
  let current = '';
  for (const char of `${block};`) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ';' && depth === 0) {
      const index = current.indexOf(':');
      if (index > 0) out.push([current.slice(0, index).trim(), current.slice(index + 1).trim()]);
      current = '';
    } else current += char;
  }
  return out;
}

const TIMING_WORDS = new Set(['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end', 'allow-discrete', 'normal']);

// Applies the cascade inside one rule: the transition shorthand resets every
// longhand, including transition-behavior; later longhands override it.
function effectiveTransition(decls: Array<[string, string]>, property: string): { behavior: string; delayed: boolean } | null {
  let properties: string[] = [];
  let behaviors: string[] = [];
  let delays: string[] = [];
  for (const [name, value] of decls) {
    if (name === 'transition') {
      const items = splitTopLevel(value);
      properties = items.map((item) => item.split(/\s+/).find((token) => /^[a-z-]+$/.test(token) && !TIMING_WORDS.has(token)) ?? 'all');
      behaviors = items.map((item) => (/\ballow-discrete\b/.test(item) ? 'allow-discrete' : 'normal'));
      delays = items.map((item) => (item.match(/-?[\d.]+m?s/g) ?? [])[1] ?? '0s');
    } else if (name === 'transition-property') properties = splitTopLevel(value);
    else if (name === 'transition-behavior') behaviors = splitTopLevel(value);
    else if (name === 'transition-delay') delays = splitTopLevel(value);
  }
  const index = properties.indexOf(property);
  if (index < 0) return null;
  const delay = delays[index % delays.length] ?? '0s';
  return { behavior: behaviors[index % behaviors.length] ?? 'normal', delayed: !/^-?0?\.?0*m?s$/.test(delay) };
}

function effectiveFillMode(decls: Array<[string, string]>): string {
  let fill = 'none';
  for (const [name, value] of decls) {
    if (name === 'animation') fill = value.match(/\b(backwards|forwards|both)\b/)?.[1] ?? 'none';
    if (name === 'animation-fill-mode') fill = value;
  }
  return fill;
}

describe('renderer render-cost guards', () => {
  test('a hidden page fades out first, then skips rendering (shipped CSS)', () => {
    const inactive = declarations(appCss, /\.app-page-layer/);
    const active = declarations(appCss, /\.app-page-layer--active/);
    expect(inactive).toContainEqual(['content-visibility', 'hidden']);
    expect(active).toContainEqual(['content-visibility', 'visible']);
    // Without allow-discrete the discrete property flips at t=0 and the
    // outgoing page vanishes before its opacity fade.
    expect(effectiveTransition(inactive, 'content-visibility')).toEqual({ behavior: 'allow-discrete', delayed: true });
    expect(effectiveTransition(inactive, 'opacity')).not.toBeNull();
  });

  test('finished reveal animations release their compositor layers (shipped CSS)', () => {
    expect(effectiveFillMode(declarations(appCss, /\.app-page-layer--active \[data-r\]/))).toBe('backwards');
    expect(effectiveFillMode(declarations(appCss, /\.app-page-layer--active \.home-activity-cell/))).toBe('backwards');
    expect(effectiveFillMode(declarations(insightsCss, /\.heat-grid\.svelte-[\w-]+ i(?::where\(\.svelte-[\w-]+\)|\.svelte-[\w-]+)/))).toBe('backwards');
  });

  test('per-item render paths use cached locale formatters', () => {
    for (const path of ['views/HomeView.svelte', 'views/InsightsView.svelte', 'views/HistoryView.svelte', 'insights-chart.ts']) {
      expect(read(path), path).not.toMatch(/\.toLocale(Date|Time)?String\(/);
    }
  });

  test('the home activity grid derives from the day, not the per-second clock', () => {
    const homeView = read('views/HomeView.svelte');
    const activity = /let activityDays\s*=\s*\$derived\.by\(([\s\S]*?)\n\s*let /.exec(homeView)?.[1];
    expect(activity).toBeDefined();
    expect(activity).toContain('todayKey');
    expect(activity).not.toMatch(/\bnow\b/);
  });
});
