import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile as compileTailwind, optimize } from '@tailwindcss/node';
import { compile as compileSvelte, compileModule, preprocess } from 'svelte/compiler';
import { render as renderSvelteServer } from 'svelte/server';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import type { Component } from 'svelte';
import ts from 'typescript';
import { buildDictationTimeChart, buildWordsAreaChart } from '../src/renderer/app/insights-chart';
import type { HistoryEntryWithGroup, InsightsResponse } from '../src/shared/types';
import { loadSvelte } from './support/load-svelte';

// Guards for the page-switch jank fixes. The CSS checks run on the CSS the
// build ships: Tailwind compiles app.css, the Svelte compiler emits component
// CSS, and @tailwindcss/node's optimize() (LightningCSS) minifies both, which
// may reorder declarations. Measurements and runtime checks live in
// scripts/perf/ui-switch-trace.mjs (--verify).
const appDir = new URL('../src/renderer/app/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, appDir), 'utf8');

let appCss = '';
let insightsCss = '';
let probeDir = '';
const cleanupTasks: Array<() => void> = [];

let homeViewComponent: Component<Record<string, unknown>>;
let insightsViewComponent: Component<Record<string, unknown>>;
let historyViewComponent: Component<Record<string, unknown>>;
let createHomeActivityProbe: () => {
  setInsights: (value: InsightsResponse | null) => void;
  setNow: (value: Date) => void;
  activityDays: () => Array<{ key: string; title: string; words: number; dictations: number; today: boolean }>;
  dispose: () => void;
};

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

function replaceOnce(source: string, search: string, replacement: string): string {
  if (!source.includes(search)) throw new Error(`Render-cost seam not found: ${search}`);
  return source.replace(search, () => replacement);
}

beforeAll(async () => {
  appCss = await buildAppCss();
  insightsCss = await buildComponentCss('views/InsightsView.svelte');

  const transformView = (source: string, file: string) => {
    if (file.endsWith('HomeView.svelte')) {
      return [
        ['let now = $state(new Date());', 'let now = $state(globalThis.__eveRenderCostSeed.now);'],
        ['let insights = $state<InsightsResponse | null>(null);', 'let insights = $state<InsightsResponse | null>(globalThis.__eveRenderCostSeed.insights);'],
        ['let latestEntry = $state<HistoryEntryWithGroup | null>(null);', 'let latestEntry = $state<HistoryEntryWithGroup | null>(globalThis.__eveRenderCostSeed.latestEntry);'],
      ].reduce((result, [search, replacement]) => replaceOnce(result, search!, replacement!), source);
    }
    if (file.endsWith('InsightsView.svelte')) {
      return replaceOnce(source, 'let insights = $state<InsightsResponse | null>(null);', 'let insights = $state<InsightsResponse | null>(globalThis.__eveRenderCostSeed.insights);');
    }
    if (file.endsWith('HistoryView.svelte')) {
      return [
        ['let history: HistoryEntryWithGroup[] = $state([]);', 'let history: HistoryEntryWithGroup[] = $state(globalThis.__eveRenderCostSeed.history);'],
        ['let loading = $state(false);', 'let loading = $state(false);'],
      ].reduce((result, [search, replacement]) => replaceOnce(result, search!, replacement!), source);
    }
    if (file.endsWith('history-delete-queue.svelte.ts')) {
      return replaceOnce(source, './history-delete-policy.js', './history-delete-policy');
    }
    return source;
  };

  const prevWindow = globalThis.window;
  globalThis.window = { addEventListener: () => {} } as unknown as Window & typeof globalThis;
  try {
    const settled = await Promise.allSettled([
      loadSvelte<{ default: Component<Record<string, unknown>> }>(new URL('views/HomeView.svelte', appDir), { generate: 'server', transform: transformView }),
      loadSvelte<{ default: Component<Record<string, unknown>> }>(new URL('views/InsightsView.svelte', appDir), { generate: 'server', transform: transformView }),
      loadSvelte<{ default: Component<Record<string, unknown>> }>(new URL('views/HistoryView.svelte', appDir), { generate: 'server', transform: transformView }),
    ]);
    for (const result of settled) {
      if (result.status === 'fulfilled') cleanupTasks.push(result.value.dispose);
    }
    const failures = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length > 0) throw failures[0]!.reason;
    const [homeMod, insightsMod, historyMod] = settled.map((result) => (result as PromiseFulfilledResult<{ module: { default: Component<Record<string, unknown>> } }>).value);
    homeViewComponent = homeMod!.module.default;
    insightsViewComponent = insightsMod!.module.default;
    historyViewComponent = historyMod!.module.default;
  } finally {
    globalThis.window = prevWindow;
  }

  probeDir = mkdtempSync(join(tmpdir(), 'eve-render-cost-probe-'));
  cleanupTasks.push(() => rmSync(probeDir, { recursive: true, force: true }));

  const homeSvelte = read('views/HomeView.svelte');
  const homeScript = homeSvelte.split('<script lang="ts">')[1]!.split('</script>')[0]!;
  const homeSource = ts.createSourceFile('HomeView.svelte.ts', homeScript, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const wantedVars = new Set(['now', 'insights', 'insightsReady', 'todayKey', 'activityByDate', 'activityDays']);
  const wantedFns = new Set(['localDayKey', 'parseLocalDayKey', 'addLocalDays']);
  const homeDecls = homeSource.statements.filter((stmt) => {
    if (ts.isVariableStatement(stmt)) {
      return stmt.declarationList.declarations.some((decl) => ts.isIdentifier(decl.name) && wantedVars.has(decl.name.text));
    }
    return ts.isFunctionDeclaration(stmt) && wantedFns.has(stmt.name?.text ?? '');
  });

  const localeFormatUrl = new URL('locale-format.ts', appDir).href;
  const probeInput = `
    import { localeDate, localeNumber } from '${localeFormatUrl}';
    export function createHomeActivityProbe() {
      let controls;
      const dispose = $effect.root(() => {
        ${homeDecls.map((stmt) => stmt.getText(homeSource)).join('\n')}
        controls = {
          setInsights: (value) => { insights = value; },
          setNow: (value) => { now = value; },
          activityDays: () => activityDays,
        };
      });
      return { ...controls, dispose };
    }
  `;
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(probeInput);
  const compiled = compileModule(js, { filename: 'home-activity-probe.svelte.js', generate: 'client', dev: false }).js.code
    .replaceAll('svelte/internal/client', import.meta.resolve('svelte/internal/client'));
  const probePath = join(probeDir, 'home-activity-probe.mjs');
  writeFileSync(probePath, compiled);
  ({ createHomeActivityProbe } = await import(pathToFileURL(probePath).href));
});

afterAll(() => {
  for (const cleanup of cleanupTasks) cleanup();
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

function sampleInsights(nowMs: number): InsightsResponse {
  const trends = Array.from({ length: 14 }, (_, index) => {
    const day = new Date(nowMs - (13 - index) * 86_400_000);
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    return { date, words: (index + 1) * 45, dictations: index + 1, audioSeconds: (index + 1) * 20 };
  });
  return {
    range: '30d',
    hasData: true,
    indexing: { isIndexing: false, processedEntries: 10, totalEntries: 10 },
    summary: {
      totalWords: 4725,
      totalDictations: 105,
      totalAudioSeconds: 2100,
      avgWpm: 135,
      avgWordsPerDictation: 45,
      avgConfidence: 0.94,
      avgProcessingRatio: 6.2,
      longestStreakDays: 7,
      busiestDay: { date: trends[13]!.date, label: 'Today', words: 630 },
    },
    previousPeriodWords: 3800,
    currentStreakDays: 5,
    trends,
    yearActivity: trends.map(({ date, words, dictations }) => ({ date, words, dictations })),
    hourlyDictations: Array.from({ length: 24 }, (_, hour) => (hour === 10 ? 12 : 1)),
    commonWords: [{ text: 'dictation', count: 24 }],
    commonPhrases: [{ text: 'good morning', count: 6 }],
    longestEntries: [{ id: 'long-1', text: 'Synthetic longest entry', timestamp: nowMs, wordCount: 120, audioDuration: 52, processingRatio: 6.5 }],
    fastestEntry: { id: 'fast-1', text: 'Synthetic fastest entry', timestamp: nowMs, wordCount: 60, audioDuration: 22, processingRatio: 7.5 },
    slowestEntries: [{ id: 'slow-1', text: 'Synthetic slowest entry', timestamp: nowMs, wordCount: 30, audioDuration: 15, processingRatio: 2.1 }],
  };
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
    const nowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
    const insights = sampleInsights(nowMs);
    const history: HistoryEntryWithGroup[] = Array.from({ length: 12 }, (_, index) => ({
      id: `entry-${index}`,
      text: `Synthetic entry ${index} with multiple words`,
      timestamp: nowMs - index * 86_400_000,
      audioDuration: 12.4,
      transcriptionTime: 180,
      confidence: 0.96,
      wordCount: 7,
      sessionMode: 'quick',
    }));

    const nativeCalls: string[] = [];
    const origDateToLocaleString = Date.prototype.toLocaleString;
    const origDateToLocaleDateString = Date.prototype.toLocaleDateString;
    const origDateToLocaleTimeString = Date.prototype.toLocaleTimeString;
    const origNumberToLocaleString = Number.prototype.toLocaleString;
    const OrigDateTimeFormat = Intl.DateTimeFormat;
    const OrigNumberFormat = Intl.NumberFormat;
    const prevSeed = (globalThis as Record<string, unknown>).__eveRenderCostSeed;
    let dateFormatConstructions = 0;
    let numberFormatConstructions = 0;

    Date.prototype.toLocaleString = function (...args) {
      nativeCalls.push('Date.toLocaleString');
      return origDateToLocaleString.apply(this, args);
    };
    Date.prototype.toLocaleDateString = function (...args) {
      nativeCalls.push('Date.toLocaleDateString');
      return origDateToLocaleDateString.apply(this, args);
    };
    Date.prototype.toLocaleTimeString = function (...args) {
      nativeCalls.push('Date.toLocaleTimeString');
      return origDateToLocaleTimeString.apply(this, args);
    };
    Number.prototype.toLocaleString = function (...args) {
      nativeCalls.push('Number.toLocaleString');
      return origNumberToLocaleString.apply(this, args);
    };
    Intl.DateTimeFormat = new Proxy(OrigDateTimeFormat, {
      construct(target, args, newTarget) {
        dateFormatConstructions += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
    Intl.NumberFormat = new Proxy(OrigNumberFormat, {
      construct(target, args, newTarget) {
        numberFormatConstructions += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });

    try {
      (globalThis as Record<string, unknown>).__eveRenderCostSeed = {
        now: new Date(nowMs),
        insights,
        latestEntry: { ...history[0]!, timestamp: nowMs - 2 * 86_400_000 },
        history,
      };

      const wordsChart = buildWordsAreaChart(insights.trends, 720, 160);
      const dailyChart = buildDictationTimeChart(insights.trends);
      expect(wordsChart.points.length).toBe(14);
      expect(dailyChart.bars.length).toBe(14);

      const homeHtml = renderSvelteServer(homeViewComponent, { props: { onNavigate: () => {} } }).body;
      const insightsHtml = renderSvelteServer(insightsViewComponent).body;
      const historyHtml = renderSvelteServer(historyViewComponent).body;

      expect(homeHtml).toContain('home-activity-cell');
      expect(homeHtml).toContain('5 Dec');
      expect(insightsHtml).toContain('heat-grid');
      expect(historyHtml).toContain('entry-text');

      const constructionsAfterFirstRender = {
        date: dateFormatConstructions,
        number: numberFormatConstructions,
      };
      renderSvelteServer(homeViewComponent, { props: { onNavigate: () => {} } });
      renderSvelteServer(insightsViewComponent);
      renderSvelteServer(historyViewComponent);
      expect(dateFormatConstructions).toBe(constructionsAfterFirstRender.date);
      expect(numberFormatConstructions).toBe(constructionsAfterFirstRender.number);
      expect(nativeCalls).toEqual([]);
    } finally {
      Date.prototype.toLocaleString = origDateToLocaleString;
      Date.prototype.toLocaleDateString = origDateToLocaleDateString;
      Date.prototype.toLocaleTimeString = origDateToLocaleTimeString;
      Number.prototype.toLocaleString = origNumberToLocaleString;
      Intl.DateTimeFormat = OrigDateTimeFormat;
      Intl.NumberFormat = OrigNumberFormat;
      (globalThis as Record<string, unknown>).__eveRenderCostSeed = prevSeed;
    }
  });

  test('the home activity grid derives from the day, not the per-second clock', () => {
    const probe = createHomeActivityProbe();
    try {
      probe.setNow(new Date(2026, 11, 7, 12, 0, 0));
      probe.setInsights(sampleInsights(Date.UTC(2026, 11, 7, 12, 0, 0)));

      const initial = probe.activityDays();
      expect(initial).toHaveLength(35);
      expect(initial.find((day) => day.today)?.key).toBe('2026-12-07');

      probe.setNow(new Date(2026, 11, 7, 12, 0, 1));
      expect(probe.activityDays()).toBe(initial);

      probe.setNow(new Date(2026, 11, 7, 23, 59, 59));
      expect(probe.activityDays()).toBe(initial);

      probe.setNow(new Date(2026, 11, 8, 0, 0, 0));
      const nextDay = probe.activityDays();
      expect(nextDay).not.toBe(initial);
      expect(nextDay.find((day) => day.today)?.key).toBe('2026-12-08');
    } finally {
      probe.dispose();
    }
  });
});
