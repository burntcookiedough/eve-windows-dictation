import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRawSnippet, type Component } from 'svelte';
import { compile, parse, parseCss } from 'svelte/compiler';
import { render } from 'svelte/server';
import ts from 'typescript';
import { derivePillView } from '../src/renderer/overlay/pill-view';
import type { HistoryEntryWithGroup, InsightsResponse, ModelDownloadState } from '../src/shared/types';
import { loadSvelte } from './support/load-svelte';
import { styleRules } from './support/settings-ui';

const appDir = new URL('../src/renderer/app/', import.meta.url);
const overlayPillUrl = new URL('../src/renderer/overlay/components/Pill.svelte', import.meta.url);
const mainTsUrl = new URL('../src/renderer/app/main.ts', import.meta.url);

const cleanupTasks: Array<() => void> = [];

let HistoryView: Component<Record<string, unknown>>;
let InsightsView: Component<Record<string, unknown>>;
let Pill: Component<Record<string, unknown>>;
let SettingsSection: Component<Record<string, unknown>>;
let SettingsRow: Component<Record<string, unknown>>;
let ModelProgressCard: Component<Record<string, unknown>>;
let pillCss = '';

function replaceOnce(source: string, search: string, replacement: string): string {
  if (!source.includes(search)) throw new Error(`Visual-guard seam not found: ${search}`);
  return source.replace(search, () => replacement);
}

function captureElementAttrs(source: string, names: string[]): string {
  const found: Array<{ start: number; end: number; tag: string; expression: string }> = [];
  type Node = {
    type?: string;
    attributes?: Array<{
      name?: string;
      start: number;
      end: number;
      value?: { expression?: { start: number; end: number } };
    }>;
  };
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const { type, attributes } = node as Node;
    if (type === 'RegularElement') {
      for (const attr of attributes ?? []) {
        if (!attr.name || !names.includes(attr.name) || !attr.value?.expression) continue;
        found.push({
          start: attr.start,
          end: attr.end,
          tag: `data-bound-${attr.name.slice(2)}`,
          expression: source.slice(attr.value.expression.start, attr.value.expression.end),
        });
      }
    }
    Object.values(node).forEach(visit);
  };
  visit(parse(source, { modern: true }).fragment);
  return found
    .sort((a, b) => b.start - a.start)
    .reduce(
      (result, { start, end, tag, expression }) =>
        `${result.slice(0, start)}${tag}={globalThis.__eveVisualSeed.handlers.push(${expression}) - 1}${result.slice(end)}`,
      source,
    );
}

function formatShortDay(dateKey: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return dateKey;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(
    new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
}

function parseStylesheetRules(css: string) {
  const rules: Array<{ selector: string; media: string; declarations: Record<string, string> }> = [];
  type Node = { type: string; prelude?: unknown; property?: string; value?: string; block?: { children: Node[] } };
  const visit = (nodes: Node[], media: string): void => {
    for (const node of nodes) {
      if (node.type === 'Atrule') visit(node.block?.children ?? [], String(node.prelude));
      if (node.type !== 'Rule') continue;
      const { start, end } = node.prelude as { start: number; end: number };
      const children = node.block!.children;
      visit(children, media);
      const declarations = Object.fromEntries(
        children.filter((child) => child.type === 'Declaration').map((child) => [child.property!, child.value!]),
      );
      if (Object.keys(declarations).length === 0) continue;
      for (const selector of css.slice(start, end).split(',')) {
        const plain = selector.replace(/:where\(\.svelte-[a-z0-9]+\)|\.svelte-[a-z0-9]+/g, '').trim();
        rules.push({ selector: plain, media, declarations });
      }
    }
  };
  visit(parseCss(css).children as unknown as Node[], '');
  return {
    declared(selector: string, media = '') {
      const matched = rules.filter((rule) => rule.selector === selector && rule.media === media);
      expect(matched.length, `Missing CSS rule ${selector} ${media}`).toBeGreaterThan(0);
      return Object.assign({}, ...matched.map((rule) => rule.declarations)) as Record<string, string>;
    },
  };
}

function sampleInsights(nowMs: number): InsightsResponse {
  const trends = Array.from({ length: 14 }, (_, index) => {
    const day = new Date(nowMs - (13 - index) * 86_400_000);
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    return { date, words: (index + 1) * 40, dictations: index + 1, audioSeconds: (index + 1) * 18 };
  });
  return {
    range: '30d',
    hasData: true,
    indexing: { isIndexing: false, processedEntries: 10, totalEntries: 10 },
    summary: {
      totalWords: 4200,
      totalDictations: 105,
      totalAudioSeconds: 1890,
      avgWpm: 133,
      avgWordsPerDictation: 40,
      avgConfidence: 0.95,
      avgProcessingRatio: 6.4,
      longestStreakDays: 6,
      busiestDay: { date: trends[13]!.date, label: 'Today', words: 560 },
    },
    previousPeriodWords: 3200,
    currentStreakDays: 4,
    trends,
    yearActivity: trends.map(({ date, words, dictations }) => ({ date, words, dictations })),
    hourlyDictations: Array.from({ length: 24 }, (_, hour) => (hour === 9 ? 10 : 1)),
    commonWords: [{ text: 'dictation', count: 20 }],
    commonPhrases: [{ text: 'visual hierarchy', count: 5 }],
    longestEntries: [{ id: 'long-1', text: 'Synthetic longest dictation', timestamp: nowMs, wordCount: 95, audioDuration: 42, processingRatio: 6.1 }],
    fastestEntry: { id: 'fast-1', text: 'Synthetic fastest dictation', timestamp: nowMs, wordCount: 55, audioDuration: 20, processingRatio: 7.2 },
    slowestEntries: [{ id: 'slow-1', text: 'Synthetic slowest dictation', timestamp: nowMs, wordCount: 24, audioDuration: 12, processingRatio: 1.9 }],
  };
}

beforeAll(async () => {
  const transform = (source: string, file: string): string => {
    if (file.endsWith('HistoryView.svelte')) {
      return [
        ['let history: HistoryEntryWithGroup[] = $state([]);', 'let history: HistoryEntryWithGroup[] = $state(globalThis.__eveVisualSeed.history);'],
        ['let expandedId: string | null = $state(null);', 'let expandedId: string | null = $state(globalThis.__eveVisualSeed.expandedId);'],
      ].reduce((result, [search, replacement]) => replaceOnce(result, search!, replacement!), source);
    }
    if (file.endsWith('InsightsView.svelte')) {
      const seeded = [
        ['let insights = $state<InsightsResponse | null>(null);', 'let insights = $state<InsightsResponse | null>(globalThis.__eveVisualSeed.insights);'],
        ['let showQuietRanges = $state(false);', 'let showQuietRanges = $state(globalThis.__eveVisualSeed.showQuietRanges);'],
        ['let chartHost: HTMLElement | undefined = $state(undefined);', 'let chartHost: HTMLElement | undefined = $state(globalThis.__eveVisualSeed.chartHost);'],
        ['</script>', 'globalThis.__eveVisualSeed.getHoveredIndex = () => hoveredIndex;\n</script>'],
      ].reduce((result, [search, replacement]) => replaceOnce(result, search!, replacement!), source);
      return captureElementAttrs(seeded, ['onpointermove', 'onkeydown']);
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
      loadSvelte<{ default: Component<Record<string, unknown>> }>(new URL('views/HistoryView.svelte', appDir), { generate: 'server', transform }),
      loadSvelte<{ default: Component<Record<string, unknown>> }>(new URL('views/InsightsView.svelte', appDir), { generate: 'server', transform }),
      loadSvelte<{ default: Component<Record<string, unknown>> }>(overlayPillUrl, { generate: 'server' }),
      loadSvelte<{ default: Component<Record<string, unknown>> }>(new URL('components/SettingsSection.svelte', appDir), { generate: 'server' }),
      loadSvelte<{ default: Component<Record<string, unknown>> }>(new URL('components/SettingsRow.svelte', appDir), { generate: 'server' }),
      loadSvelte<{ default: Component<Record<string, unknown>> }>(new URL('components/ModelProgressCard.svelte', appDir), { generate: 'server' }),
    ]);
    for (const result of settled) {
      if (result.status === 'fulfilled') cleanupTasks.push(result.value.dispose);
    }
    const failures = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length > 0) throw failures[0]!.reason;
    const [historyMod, insightsMod, pillMod, sectionMod, rowMod, progressMod] = settled.map(
      (result) => (result as PromiseFulfilledResult<{ module: { default: Component<Record<string, unknown>> } }>).value,
    );
    HistoryView = historyMod!.module.default;
    InsightsView = insightsMod!.module.default;
    Pill = pillMod!.module.default;
    SettingsSection = sectionMod!.module.default;
    SettingsRow = rowMod!.module.default;
    ModelProgressCard = progressMod!.module.default;
  } finally {
    globalThis.window = prevWindow;
  }

  const pillSource = readFileSync(overlayPillUrl, 'utf8');
  pillCss = compile(pillSource, { filename: fileURLToPath(overlayPillUrl), css: 'external', generate: 'server' }).css?.code ?? '';
});

afterAll(() => {
  for (const cleanup of cleanupTasks) cleanup();
});

async function runRendererMain(options: {
  mountBehavior: 'succeed' | 'throw-sync' | 'emit-error-during-mount';
  afterMount?: 'emit-runtime-error' | 'emit-rejection';
}) {
  const dir = mkdtempSync(join(tmpdir(), 'eve-main-recovery-'));
  try {
    const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
    const errorsLogged: unknown[][] = [];
    let reloadCalls = 0;
    let unmountCalls = 0;

    interface FakeElement {
      tagName: string;
      dataset: Record<string, string>;
      className: string;
      style: { cssText: string };
      innerHTML: string;
      children: FakeElement[];
      append: (child: FakeElement) => void;
      replaceChildren: () => void;
      querySelector: (selector: string) => FakeElement | null;
      addEventListener: (type: string, cb: () => void) => void;
      click: () => void;
    }

    const makeElement = (tagName: string): FakeElement => {
      const clickListeners: Array<() => void> = [];
      const el: FakeElement = {
        tagName,
        dataset: {},
        className: '',
        style: { cssText: '' },
        innerHTML: '',
        children: [],
        append(child) {
          this.children.push(child);
        },
        replaceChildren() {
          this.children = [];
        },
        querySelector(selector) {
          if (selector === '[data-renderer-recovery]') {
            return this.children.find((child) => 'rendererRecovery' in child.dataset) ?? null;
          }
          if (selector === '[data-renderer-reload]') {
            if (/<button\b[^>]*\bdata-renderer-reload\b[^>]*>/.test(this.innerHTML)) {
              return makeElement('button');
            }
            return null;
          }
          return null;
        },
        addEventListener(type, cb) {
          if (type === 'click') clickListeners.push(cb);
        },
        click() {
          for (const cb of clickListeners) cb();
        },
      };
      return el;
    };

    // Preserve click listener wired during querySelector('[data-renderer-reload]')
    let reloadButton: FakeElement | null = null;
    const appRoot = makeElement('div');
    const origReplace = appRoot.replaceChildren.bind(appRoot);
    appRoot.replaceChildren = origReplace;

    const fakeDocument = {
      getElementById: (id: string) => (id === 'app' ? appRoot : null),
      createElement: (tag: string) => {
        const el = makeElement(tag);
        const origQuery = el.querySelector.bind(el);
        el.querySelector = (selector: string) => {
          if (selector === '[data-renderer-reload]') {
            reloadButton ??= origQuery(selector);
            return reloadButton;
          }
          return origQuery(selector);
        };
        return el;
      },
    };

    const fakeWindow: Record<string, unknown> = {
      addEventListener: (type: string, cb: (event: Record<string, unknown>) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      },
    };

    const svelteStubPath = join(dir, 'svelte-stub.mjs');
    writeFileSync(
      svelteStubPath,
      `export function mount() {
        return globalThis.__eveMainHarness.onMount();
      }
      export async function unmount() {
        globalThis.__eveMainHarness.onUnmount();
      }`,
    );
    const appStubPath = join(dir, 'app-stub.mjs');
    writeFileSync(appStubPath, 'export default {};\n');
    const cssStubPath = join(dir, 'css-stub.mjs');
    writeFileSync(cssStubPath, '');

    const rawMain = readFileSync(mainTsUrl, 'utf8');
    const transpiled = ts.transpileModule(rawMain, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
    }).outputText
      .replace("'./app.css'", JSON.stringify(pathToFileURL(cssStubPath).href))
      .replace("'./App.svelte'", JSON.stringify(pathToFileURL(appStubPath).href))
      .replace("'svelte'", JSON.stringify(pathToFileURL(svelteStubPath).href));
    const entryPath = join(dir, 'main.mjs');
    writeFileSync(entryPath, transpiled);

    const saved = {
      window: globalThis.window,
      document: globalThis.document,
      location: globalThis.location,
      consoleError: console.error,
      harness: (globalThis as Record<string, unknown>).__eveMainHarness,
    };

    const emitWindowEvent = (type: string, event: Record<string, unknown>) => {
      for (const cb of listeners.get(type) ?? []) cb(event);
    };

    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;
    globalThis.document = fakeDocument as unknown as Document;
    globalThis.location = { reload: () => { reloadCalls += 1; } } as unknown as Location;
    console.error = (...args: unknown[]) => {
      errorsLogged.push(args);
    };
    (globalThis as Record<string, unknown>).__eveMainHarness = {
      onMount: () => {
        if (options.mountBehavior === 'throw-sync') {
          throw new Error('secret-internal-failure-message');
        }
        if (options.mountBehavior === 'emit-error-during-mount') {
          emitWindowEvent('error', { error: new Error('secret-window-error-message') });
        }
        return { mounted: true };
      },
      onUnmount: () => {
        unmountCalls += 1;
      },
    };

    try {
      await import(`${pathToFileURL(entryPath).href}?case=${Date.now()}-${Math.random()}`);
      await new Promise((resolve) => setTimeout(resolve, 0));

      if (options.afterMount === 'emit-runtime-error') {
        emitWindowEvent('error', { error: new Error('runtime-nonfatal') });
      } else if (options.afterMount === 'emit-rejection') {
        emitWindowEvent('unhandledrejection', { reason: new Error('async-nonfatal') });
      }
      await new Promise((resolve) => setTimeout(resolve, 0));

      const recoveryNode = appRoot.children.find((child) => 'rendererRecovery' in child.dataset) ?? null;
      if (recoveryNode && reloadButton) {
        reloadButton.click();
      }

      return {
        failedFlag: Boolean(fakeWindow.__eveRendererFailed),
        recoveryNode,
        hasReloadButton: reloadButton !== null,
        reloadCalls: reloadCalls,
        unmountCalls,
        errorsLogged,
      };
    } finally {
      globalThis.window = saved.window;
      globalThis.document = saved.document;
      globalThis.location = saved.location;
      console.error = saved.consoleError;
      (globalThis as Record<string, unknown>).__eveMainHarness = saved.harness;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('renderer visual regression guards', () => {
  test('contains long unbroken history text inside the thin day-group row', () => {
    const prevSeed = (globalThis as Record<string, unknown>).__eveVisualSeed;
    const unbroken = 'W'.repeat(240);
    const entry: HistoryEntryWithGroup = {
      id: 'entry-1',
      text: unbroken,
      timestamp: Date.UTC(2026, 11, 7, 10, 30, 0),
      audioDuration: 12.5,
      transcriptionTime: 180,
      confidence: 0.96,
      wordCount: 1,
      sessionMode: 'quick',
    };

    try {
      (globalThis as Record<string, unknown>).__eveVisualSeed = { history: [], expandedId: null };
      const emptyHtml = render(HistoryView).body;
      expect(emptyHtml).toContain('class="cactus empty-cactus');
      expect(emptyHtml).toContain('data-history-export-all');
      expect(emptyHtml).toContain('data-history-selection-toggle');

      (globalThis as Record<string, unknown>).__eveVisualSeed = { history: [entry], expandedId: null };
      const collapsedHtml = render(HistoryView).body;
      const articleMatch = collapsedHtml.match(/<article class="entry\b[^"]*"[^>]*>[\s\S]*?<\/article>/);
      expect(articleMatch).not.toBeNull();
      expect(articleMatch![0]).toMatch(new RegExp(`<span class="entry-text\\b[^"]*"[^>]*>[\\s\\S]*?${unbroken}[\\s\\S]*?</span>`));
      expect(collapsedHtml).toMatch(/<div class="entry-more\b[^"]*"[^>]*aria-hidden="true"[^>]*\binert\b/);

      (globalThis as Record<string, unknown>).__eveVisualSeed = { history: [entry], expandedId: 'entry-1' };
      const expandedHtml = render(HistoryView).body;
      const expandedMore = expandedHtml.match(/<div class="entry-more\b[^"]*\bexpanded\b[^"]*"[^>]*>/)?.[0];
      expect(expandedMore).toBeDefined();
      expect(expandedMore).toContain('aria-hidden="false"');
      expect(expandedMore).not.toMatch(/\binert\b/);
    } finally {
      (globalThis as Record<string, unknown>).__eveVisualSeed = prevSeed;
    }

    const historyStyles = styleRules('views/HistoryView.svelte');
    expect(historyStyles.declared('.entry-text')['overflow-wrap']).toBe('anywhere');
    expect(historyStyles.declared('.empty-cactus').width).toBe('30px');
    expect(historyStyles.rules.find((rule) => rule.selector === '.empty-cactus')?.scoped).toBeFalse();
  });

  test('marks warnings by turning the pill bead red instead of opening a card', () => {
    const normalHtml = render(Pill, {
      props: {
        view: derivePillView({
          state: 'listening',
          hasListened: true,
          isSpeaking: true,
          elapsedMs: 1200,
          isLongSession: false,
          chunk: null,
          wordCount: null,
          alert: '',
        }),
        levels: [0.4, 0.5],
      },
    }).body;
    expect(normalHtml).toContain('data-alert="false"');

    const alertHtml = render(Pill, {
      props: {
        view: derivePillView({
          state: 'error',
          hasListened: true,
          isSpeaking: false,
          elapsedMs: 0,
          isLongSession: false,
          chunk: null,
          wordCount: null,
          alert: 'Microphone blocked',
        }),
        levels: [],
      },
    }).body;
    expect(alertHtml).toContain('data-alert="true"');
    expect(alertHtml).toMatch(/class="lobe lobe-left\b/);
    expect(alertHtml).not.toContain('amber');

    const { declared } = parseStylesheetRules(pillCss);
    expect(declared(".eve-pill[data-alert='true'] .lobe").background).toBe('#f87171');
    expect(pillCss).not.toContain('amber');
  });

  test('keeps the approved Insights visual hierarchy backed by real trend data', () => {
    const prevSeed = (globalThis as Record<string, unknown>).__eveVisualSeed;
    const insights = sampleInsights(Date.UTC(2026, 11, 7, 12, 0, 0));

    try {
      const handlers: Array<(event: unknown) => void> = [];
      const seed = {
        insights,
        showQuietRanges: true,
        handlers,
        chartHost: { getBoundingClientRect: () => ({ left: 0, width: 720 }) },
        getHoveredIndex: null as (() => number | null) | null,
      };
      (globalThis as Record<string, unknown>).__eveVisualSeed = seed;
      const html = render(InsightsView).body;

      for (const label of ['7d', '30d', '90d', '1y', 'Today', 'All time']) {
        expect(html).toContain(`>${label}</button>`);
      }

      expect(html).toContain('data-insights-word-chart');
      const sliderTag = html.match(/<div\b[^>]*\brole="slider"[^>]*>/)?.[0] ?? '';
      const pointerMoveIdx = sliderTag.match(/data-bound-pointermove="(\d+)"/)?.[1];
      const keydownIdx = sliderTag.match(/data-bound-keydown="(\d+)"/)?.[1];
      expect(pointerMoveIdx).toBeDefined();
      expect(keydownIdx).toBeDefined();
      expect(seed.getHoveredIndex?.()).toBeNull();

      let prevented = 0;
      const keyEvent = (key: string) => ({ key, preventDefault: () => { prevented += 1; } });
      handlers[Number(keydownIdx)]!(keyEvent('ArrowRight'));
      expect(prevented).toBe(1);
      expect(seed.getHoveredIndex!()).toBe(1);

      handlers[Number(keydownIdx)]!(keyEvent('End'));
      expect(seed.getHoveredIndex!()).toBe(insights.trends.length - 1);

      handlers[Number(keydownIdx)]!(keyEvent('Home'));
      expect(seed.getHoveredIndex!()).toBe(0);

      handlers[Number(pointerMoveIdx)]!({ clientX: 720 });
      expect(seed.getHoveredIndex!()).toBe(insights.trends.length - 1);

      handlers[Number(pointerMoveIdx)]!({ clientX: 0 });
      expect(seed.getHoveredIndex!()).toBe(0);

      expect(html).toContain('vs previous 30 days');
      expect(html).toContain('saved vs typing');
      expect(html).toContain('Dictations');
      expect(html).toContain('Avg length');
      expect(html).toMatch(/class="heat-grid\b/);
      expect(html).toMatch(/class="hour-bars\b/);
      expect(html).toContain('Fastest');
      expect(html).toContain('More insights');

      const dictationChartHead = html.match(
        /<section data-insights-dictation-time-chart\b[^>]*>[\s\S]*?<div class="section-head\b[^"]*">([\s\S]*?)<\/div>/,
      )?.[1] ?? '';
      expect(dictationChartHead).toMatch(
        /<h2\b[^>]*>Daily dictation time<\/h2>\s*<span\b[^>]*>seconds per local calendar day · 30d<\/span>/,
      );

      const expectedStart = formatShortDay(insights.trends[0]!.date);
      const expectedEnd = formatShortDay(insights.trends.at(-1)!.date);
      const axisBlock = html.match(/<div class="daily-chart-axis\b[^"]*">([\s\S]*?)<\/div>/)?.[1] ?? '';
      expect(axisBlock).toMatch(
        new RegExp(`<span\\b[^>]*>${expectedStart}</span>\\s*<span\\b[^>]*>${expectedEnd}</span>`),
      );

      expect(html).toMatch(/aria-label="[^"]*; zero baseline; maximum scale [^"]*"/);
      expect(html).toContain('Common phrases');
      expect(html).toContain('6.4x');
      expect(html).toContain('Slowest processing');
      expect(html).not.toContain('<select');
      expect(html).not.toContain('gpt-4o-transcribe');

      const revealOrders = [...html.matchAll(/data-r[^>]*style="--r:\s*(\d+);"/g)].map(([, n]) => Number(n));
      expect(revealOrders).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

      (globalThis as Record<string, unknown>).__eveVisualSeed = {
        insights: {
          ...insights,
          hasData: false,
          summary: { ...insights.summary, totalDictations: 0, totalWords: 0, avgProcessingRatio: 0 },
        },
        showQuietRanges: false,
        handlers: [],
        chartHost: undefined,
        getHoveredIndex: null,
      };
      const emptyHtml = render(InsightsView).body;
      expect(emptyHtml).toMatch(/<p class="section-label\b[^"]*">Average ratio<\/p><p class="record-value\b[^"]*">—<\/p>/);
      expect(emptyHtml).not.toContain('typing');
    } finally {
      (globalThis as Record<string, unknown>).__eveVisualSeed = prevSeed;
    }
  });

  test('uses compact contiguous settings rows instead of isolated cards', () => {
    const childSnippet = createRawSnippet(() => ({ render: () => '<p>Row content</p>' }));
    const sectionHtml = render(SettingsSection, {
      props: { title: 'Speech', children: childSnippet },
    }).body;
    const headingId = sectionHtml.match(/aria-labelledby="([^"]+)"/)?.[1];
    expect(headingId).toBeDefined();
    expect(sectionHtml).toContain(`<h2 id="${headingId}"`);
    expect(sectionHtml).not.toContain('overflow-hidden');

    const collapsibleHtml = render(SettingsSection, {
      props: { title: 'Advanced', collapsible: true, children: childSnippet },
    }).body;
    expect(collapsibleHtml).toContain('<details data-settings-group');

    const rowHtml = render(SettingsRow, {
      props: { label: 'Language', children: childSnippet },
    }).body;
    expect(rowHtml).toContain('data-settings-row');

    const sectionStyles = styleRules('components/SettingsSection.svelte');
    expect(sectionStyles.declared('.settings-section')['margin-top']).toBe('26px');
    expect(sectionStyles.declared('.settings-section-heading')['font-size']).toBe('10px');

    const rowStyles = styleRules('components/SettingsRow.svelte');
    expect(rowStyles.declared('.settings-row')['min-height']).toBe('46px');
    expect(rowStyles.declared('.settings-row')['border-top']).toStartWith('1px solid var(--line');

    const groupStyles = styleRules('components/SettingsGroup.svelte');
    expect(groupStyles.declared('.settings-disclosure-content')['grid-template-rows']).toBe('0fr');
    expect(groupStyles.declared('.settings-disclosure[open] .settings-disclosure-content')['grid-template-rows']).toBe('1fr');
  });

  test('provides a renderer recovery surface instead of leaving a blank window', async () => {
    const syncFailure = await runRendererMain({ mountBehavior: 'throw-sync' });
    expect(syncFailure.failedFlag).toBeTrue();
    expect(syncFailure.recoveryNode).not.toBeNull();
    expect(syncFailure.recoveryNode!.style.cssText).toContain('display:flex;height:100%');
    expect(syncFailure.recoveryNode!.innerHTML).toContain('Reload interface');
    expect(syncFailure.recoveryNode!.innerHTML).not.toContain('secret-internal-failure-message');
    expect(syncFailure.hasReloadButton).toBeTrue();
    expect(syncFailure.reloadCalls).toBe(1);

    const earlyWindowError = await runRendererMain({ mountBehavior: 'emit-error-during-mount' });
    expect(earlyWindowError.failedFlag).toBeTrue();
    expect(earlyWindowError.recoveryNode).not.toBeNull();
    expect(earlyWindowError.unmountCalls).toBe(0);

    const postMountRuntimeError = await runRendererMain({ mountBehavior: 'succeed', afterMount: 'emit-runtime-error' });
    expect(postMountRuntimeError.failedFlag).toBeFalse();
    expect(postMountRuntimeError.recoveryNode).toBeNull();
    expect(postMountRuntimeError.errorsLogged.some(([msg]) => msg === 'Eve renderer runtime error')).toBeTrue();

    const unhandledRejection = await runRendererMain({ mountBehavior: 'succeed', afterMount: 'emit-rejection' });
    expect(unhandledRejection.failedFlag).toBeFalse();
    expect(unhandledRejection.recoveryNode).toBeNull();
    expect(unhandledRejection.errorsLogged.some(([msg]) => msg === 'Eve renderer async operation rejected')).toBeTrue();
  });

  test('gives indeterminate model progress a direct accessible continuing label', () => {
    const indeterminateState: ModelDownloadState = {
      model: 'large-v3-turbo',
      size_gb: 1.5,
      status: 'downloading',
      phase: 'downloading',
    };
    const indeterminateHtml = render(ModelProgressCard, { props: { state: indeterminateState } }).body;
    expect(indeterminateHtml).toContain('aria-label="Downloading model: progress unavailable; transfer is continuing"');
    expect(indeterminateHtml).not.toContain('aria-valuetext');
    expect(indeterminateHtml).not.toMatch(/<progress[^>]*\svalue=/);

    const determinateHtml = render(ModelProgressCard, {
      props: { state: { ...indeterminateState, progress_percent: 42 } },
    }).body;
    expect(determinateHtml).toContain('value="42"');
    expect(determinateHtml).toContain('aria-label="Downloading model (42%): 42%"');
    expect(determinateHtml).not.toContain('aria-valuetext');
  });
});
