import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compile, preprocess } from 'svelte/compiler';
import { render as renderSvelteServer } from 'svelte/server';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import type { InsightsRange, InsightsResponse, InsightsTrendPoint } from '../src/shared/types';

type RenderHome = (insights: InsightsResponse | null) => string;
type RenderInsights = (insights: InsightsResponse | null, range?: InsightsRange) => string;

let renderHome: RenderHome;
let renderInsights: RenderInsights;
let workDir: string;

async function transpileSvelteForSsr(
  svelteSource: string,
  filename: string,
  rewrites: Array<[RegExp, string]>,
  transformSource: (source: string) => string = (source) => source,
): Promise<string> {
  const svelteInternalServer = import.meta.resolve('svelte/internal/server');
  const preprocessed = await preprocess(transformSource(svelteSource), vitePreprocess(), { filename });
  let code = compile(preprocessed.code, { filename, generate: 'server', dev: false }).js.code
    .replaceAll('svelte/internal/server', svelteInternalServer)
    .replace(/from ['"]svelte['"]/g, `from ${JSON.stringify(import.meta.resolve('svelte'))}`);
  for (const [pattern, replacement] of rewrites) {
    code = code.replace(pattern, replacement);
  }
  return code;
}

function makeTrendPoint(date: string, words: number): InsightsTrendPoint {
  return {
    date,
    label: date,
    dictations: words > 0 ? 1 : 0,
    words,
    audioSeconds: words > 0 ? 30 : 0,
    processingMs: words > 0 ? 500 : 0,
    avgWpm: words > 0 ? words * 2 : 0,
    avgConfidence: words > 0 ? 0.95 : 0,
    avgProcessingRatio: words > 0 ? 60 : 0,
  };
}

function makeInsights(options: {
  range?: InsightsRange;
  currentStreakDays?: number;
  longestStreakDays?: number;
  activeDays?: number;
}): InsightsResponse {
  const activeCount = options.activeDays ?? 0;
  const trends: InsightsTrendPoint[] = [];
  const yearActivity: Array<{ date: string; dictations: number; words: number }> = [];
  const today = new Date();
  for (let i = 0; i < Math.max(activeCount, 2); i += 1) {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    const words = i < activeCount ? 100 : 0;
    trends.unshift(makeTrendPoint(key, words));
    yearActivity.unshift({ date: key, dictations: words > 0 ? 1 : 0, words });
  }

  return {
    range: options.range ?? '30d',
    generatedAt: Date.now(),
    hasData: activeCount > 0 || (options.longestStreakDays ?? 0) > 0,
    indexing: { isIndexing: false, processedEntries: 10, totalEntries: 10 },
    summary: {
      totalDictations: activeCount,
      totalWords: activeCount * 100,
      totalAudioSeconds: activeCount * 30,
      totalProcessingMs: activeCount * 500,
      avgConfidence: activeCount > 0 ? 0.95 : 0,
      avgWpm: activeCount > 0 ? 200 : 0,
      avgProcessingRatio: activeCount > 0 ? 60 : 0,
      avgWordsPerDictation: activeCount > 0 ? 100 : 0,
      longestStreakDays: options.longestStreakDays ?? 0,
    },
    trends,
    commonWords: [],
    commonPhrases: [],
    longestEntries: [],
    slowestEntries: [],
    yearActivity,
    currentStreakDays: options.currentStreakDays,
  };
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'eve-day-pluralization-'));
  const sharedInsightsUrl = new URL('../src/shared/insights.ts', import.meta.url).href;
  const sharedReadinessUrl = new URL('../src/shared/readiness-messages.ts', import.meta.url).href;
  const latestRequestUrl = new URL('../src/renderer/app/latest-request.ts', import.meta.url).href;
  const insightsChartUrl = new URL('../src/renderer/app/insights-chart.ts', import.meta.url).href;
  const localeFormatUrl = new URL('../src/renderer/app/locale-format.ts', import.meta.url).href;

  const statusStubPath = join(workDir, 'status-stub.mjs');
  writeFileSync(
    statusStubPath,
    `import { readable } from ${JSON.stringify(import.meta.resolve('svelte/store'))};
    export const serverStatusState = readable({ phase: 'ready', announcement: 'ready', state: { status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'ready' } } });
    export const recordingRendererState = readable({ recording: null, cactusState: 'idle', audioLevel: 0, listeningSince: null });
    export async function retryManagedServer() {}
    `,
  );
  const statusStubUrl = pathToFileURL(statusStubPath).href;

  const primaryPageSvelte = readFileSync(new URL('../src/renderer/app/components/PrimaryPage.svelte', import.meta.url), 'utf8');
  const primaryPagePath = join(workDir, 'PrimaryPage.mjs');
  writeFileSync(primaryPagePath, await transpileSvelteForSsr(primaryPageSvelte, 'PrimaryPage.svelte', []));
  const primaryPageUrl = pathToFileURL(primaryPagePath).href;

  const cactusSvelte = readFileSync(new URL('../src/renderer/app/components/Cactus.svelte', import.meta.url), 'utf8');
  const cactusPath = join(workDir, 'Cactus.mjs');
  writeFileSync(cactusPath, await transpileSvelteForSsr(cactusSvelte, 'Cactus.svelte', []));
  const cactusUrl = pathToFileURL(cactusPath).href;

  const homeSvelte = readFileSync(new URL('../src/renderer/app/views/HomeView.svelte', import.meta.url), 'utf8');
  const homePath = join(workDir, 'HomeView.mjs');
  writeFileSync(
    homePath,
    await transpileSvelteForSsr(
      homeSvelte,
      'HomeView.svelte',
      [
        [/from ['"]\.\.\/components\/PrimaryPage\.svelte['"]/g, `from ${JSON.stringify(primaryPageUrl)}`],
        [/from ['"]\.\.\/locale-format['"]/g, `from ${JSON.stringify(localeFormatUrl)}`],
        [/from ['"]\.\.\/components\/Cactus\.svelte['"]/g, `from ${JSON.stringify(cactusUrl)}`],
        [/from ['"]\.\.\/(?:server-status|recording-renderer-state)['"]/g, `from ${JSON.stringify(statusStubUrl)}`],
        [/from ['"]\$shared\/insights['"]/g, `from ${JSON.stringify(sharedInsightsUrl)}`],
        [/from ['"]\$shared\/readiness-messages['"]/g, `from ${JSON.stringify(sharedReadinessUrl)}`],
      ],
      (source) => {
        const needle = 'let insights = $state<InsightsResponse | null>(null);';
        if (!source.includes(needle)) throw new Error('HomeView insights state declaration not found');
        return source.replace(
          needle,
          'let insights = $state<InsightsResponse | null>((globalThis as { __eveTestInsights?: InsightsResponse | null }).__eveTestInsights ?? null);',
        );
      },
    ),
  );
  const homeMod = await import(pathToFileURL(homePath).href);

  const insightsSvelte = readFileSync(new URL('../src/renderer/app/views/InsightsView.svelte', import.meta.url), 'utf8');
  const insightsPath = join(workDir, 'InsightsView.mjs');
  writeFileSync(
    insightsPath,
    await transpileSvelteForSsr(
      insightsSvelte,
      'InsightsView.svelte',
      [
        [/from ['"]\.\.\/components\/PrimaryPage\.svelte['"]/g, `from ${JSON.stringify(primaryPageUrl)}`],
        [/from ['"]\.\.\/locale-format['"]/g, `from ${JSON.stringify(localeFormatUrl)}`],
        [/from ['"]\.\.\/latest-request['"]/g, `from ${JSON.stringify(latestRequestUrl)}`],
        [/from ['"]\.\.\/insights-chart['"]/g, `from ${JSON.stringify(insightsChartUrl)}`],
        [/from ['"]\$shared\/insights['"]/g, `from ${JSON.stringify(sharedInsightsUrl)}`],
        [/from ['"]\$shared\/readiness-messages['"]/g, `from ${JSON.stringify(sharedReadinessUrl)}`],
      ],
      (source) => {
        const rangeNeedle = "let range = $state<InsightsRange>('30d');";
        const insightsNeedle = 'let insights = $state<InsightsResponse | null>(null);';
        if (!source.includes(rangeNeedle) || !source.includes(insightsNeedle)) {
          throw new Error('InsightsView state declarations not found');
        }
        return source
          .replace(
            rangeNeedle,
            "let range = $state<InsightsRange>((globalThis as { __eveTestRange?: InsightsRange }).__eveTestRange ?? '30d');",
          )
          .replace(
            insightsNeedle,
            'let insights = $state<InsightsResponse | null>((globalThis as { __eveTestInsights?: InsightsResponse | null }).__eveTestInsights ?? null);',
          );
      },
    ),
  );
  const insightsMod = await import(pathToFileURL(insightsPath).href);

  renderHome = (insights) => {
    const testGlobals = globalThis as { __eveTestInsights?: InsightsResponse | null };
    testGlobals.__eveTestInsights = insights;
    try {
      return renderSvelteServer(homeMod.default, { props: { onNavigate: () => {} } }).body;
    } finally {
      delete testGlobals.__eveTestInsights;
    }
  };

  renderInsights = (insights, range = '30d') => {
    const testGlobals = globalThis as {
      __eveTestInsights?: InsightsResponse | null;
      __eveTestRange?: InsightsRange;
    };
    testGlobals.__eveTestInsights = insights;
    testGlobals.__eveTestRange = range;
    try {
      return renderSvelteServer(insightsMod.default).body;
    } finally {
      delete testGlobals.__eveTestInsights;
      delete testGlobals.__eveTestRange;
    }
  };
});

afterAll(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe('day count pluralization in HomeView and InsightsView', () => {
  test('renders HomeView Streak as "day" for 1 and "days" for 0 and 2', () => {
    for (const [count, unit] of [
      [0, 'days'],
      [1, 'day'],
      [2, 'days'],
    ] as const) {
      const html = renderHome(makeInsights({ currentStreakDays: count }));
      expect(html).toContain(`<div class="home-stat-row"><span>Streak</span><b><span>${count}</span><small>${unit}</small></b></div>`);
    }

    const emptyHtml = renderHome(null);
    expect(emptyHtml).toContain('<div class="home-stat-row"><span>Streak</span><b><span>—</span><small>days</small></b></div>');
  });

  test('renders InsightsView Longest streak as "1 day" for 1, "2 days" for 2, and hides it for 0', () => {
    const zeroHtml = renderInsights(makeInsights({ longestStreakDays: 0 }));
    expect(zeroHtml).not.toContain('Longest streak');

    const oneHtml = renderInsights(makeInsights({ longestStreakDays: 1 }));
    expect(oneHtml).toMatch(/<p class="section-label[^"]*">Longest streak<\/p><p class="record-value[^"]*">1 day<\/p>/);

    const twoHtml = renderInsights(makeInsights({ longestStreakDays: 2 }));
    expect(twoHtml).toMatch(/<p class="section-label[^"]*">Longest streak<\/p><p class="record-value[^"]*">2 days<\/p>/);
  });

  test('renders InsightsView Active days and Activity heatmap counts as singular for 1 and plural for 0 and 2', () => {
    for (const [count, unit] of [
      [0, 'days'],
      [1, 'day'],
      [2, 'days'],
    ] as const) {
      const html = renderInsights(makeInsights({ range: 'all', activeDays: count }), 'all');
      expect(html).toMatch(
        new RegExp(`<p class="section-label[^"]*">Active days</p><p class="metric-value[^"]*">${count}<small[^>]*>${unit}</small></p>`),
      );
      expect(html).toMatch(new RegExp(`<span[^>]*>${count} active ${unit} · ${count * 100} words this year</span>`));
      expect(html).toContain(`aria-label="${count} active ${unit} in the past year"`);
    }
  });
});
