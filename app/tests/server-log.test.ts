import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Component } from 'svelte';
import { compileModule, parse } from 'svelte/compiler';
import { render } from 'svelte/server';
import { get } from 'svelte/store';
import ts from 'typescript';
import type { ServerLogEntry } from '../src/shared/types.js';
import { serverStatusState } from '../src/renderer/app/server-status.js';
import {
  getServerLogBodySize,
  getServerLogCountLabel,
  MAX_SERVER_LOG_ENTRIES,
  SHORT_SERVER_LOG_ENTRY_LIMIT,
  SERVER_LOG_LOAD_ERROR,
} from '../src/renderer/app/server-log.js';
import {
  BoundedLogDeliveryQueue,
  MAX_PENDING_FRAME_BYTES,
  ServerLogFramer,
} from '../src/main/services/server-log-transport.js';
import { loadSvelte } from './support/load-svelte.js';
import { loadSettingsUi, type SettingsUi } from './support/settings-ui.js';

const serverViewUrl = new URL('../src/renderer/app/views/ServerView.svelte', import.meta.url);
const fixtureUrl = new URL('./fixtures/ui/settings-server-fixture.ts', import.meta.url);

let serverViewUi: SettingsUi;
let rawServerView: Component<Record<string, unknown>>;
let rawServerViewDispose: () => void;
let mountedServerView: Component<Record<string, unknown>>;
let mountedServerViewDispose: () => void;
let probeDir = '';
let createServerLogProbe: (env: {
  getServerLogs: () => Promise<ServerLogEntry[]>;
  onServerLog?: (cb: (entry: ServerLogEntry) => void) => () => void;
  copyToClipboard?: (text: string) => Promise<void>;
  logsContainer?: { scrollHeight: number; scrollTop: number; clientHeight: number } | null;
}) => {
  snapshot: () => {
    logs: ServerLogEntry[];
    logsLoadState: string;
    showLogs: boolean;
    logsCopied: boolean;
    logsCopyError: boolean;
  };
  setShowLogs: (next: boolean) => void;
  setLogsContainer: (container: { scrollHeight: number; scrollTop: number; clientHeight: number } | null) => void;
  retryLogs: () => Promise<void>;
  copyLogs: () => Promise<void>;
  flushFrames: () => void;
  clearTimersCount: () => number;
  dispose: () => void;
};

function keepClickHandlers(source: string): string {
  const found: Array<{ start: number; end: number; expression: string }> = [];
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
        if (attr.name !== 'onclick' || !attr.value?.expression) continue;
        found.push({
          start: attr.start,
          end: attr.end,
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
      (result, { start, end, expression }) =>
        `${result.slice(0, start)}data-click={globalThis.__eveServerRetryProbe.handlers.push(${expression}) - 1}${result.slice(end)}`,
      source,
    );
}

beforeAll(async () => {
  serverViewUi = await loadSettingsUi('views/ServerView.svelte');
  const rawLoaded = await loadSvelte<{ default: Component<Record<string, unknown>> }>(serverViewUrl, { generate: 'server' });
  rawServerView = rawLoaded.module.default;
  rawServerViewDispose = rawLoaded.dispose;

  const mountedLoaded = await loadSvelte<{ default: Component<Record<string, unknown>> }>(serverViewUrl, {
    generate: 'server',
    transform: (source, file) => {
      if (!file.endsWith('ServerView.svelte')) return source;
      const withClicks = keepClickHandlers(source);
      return [
        ["let logsLoadState = $state<ServerLogLoadState>('loading');", "let logsLoadState = $state<ServerLogLoadState>('error');"],
        ['let showLogs = $state(false);', 'let showLogs = $state(true);'],
        ['onMount(', 'globalThis.__eveServerRetryProbe.registerMount('],
        ['onDestroy(', 'globalThis.__eveServerRetryProbe.registerDestroy('],
      ].reduce((result, [search, replacement]) => {
        if (!result.includes(search!)) throw new Error(`ServerView seam not found: ${search}`);
        return result.replace(search!, () => replacement!);
      }, withClicks);
    },
  });
  mountedServerView = mountedLoaded.module.default;
  mountedServerViewDispose = mountedLoaded.dispose;

  probeDir = mkdtempSync(join(tmpdir(), 'eve-server-log-probe-'));
  const serverViewSource = readFileSync(serverViewUrl, 'utf8');
  const script = serverViewSource.split('<script lang="ts">')[1]!.split('</script>')[0]!;
  const parsed = ts.createSourceFile('ServerView.svelte.ts', script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const bodyStatements = parsed.statements.filter(
    (stmt) => !ts.isImportDeclaration(stmt) && !(ts.isVariableStatement(stmt) && stmt.getText(parsed).includes('$props()')),
  );
  const onMountStmt = bodyStatements.find((stmt) => ts.isExpressionStatement(stmt) && stmt.getText(parsed).startsWith('onMount('));
  const onDestroyStmt = bodyStatements.find((stmt) => ts.isExpressionStatement(stmt) && stmt.getText(parsed).startsWith('onDestroy('));
  if (
    !onMountStmt || !ts.isExpressionStatement(onMountStmt) || !ts.isCallExpression(onMountStmt.expression)
    || !onDestroyStmt || !ts.isExpressionStatement(onDestroyStmt) || !ts.isCallExpression(onDestroyStmt.expression)
  ) {
    throw new Error('ServerView lifecycle hooks not found');
  }

  const mountCallback = onMountStmt.expression.arguments[0]!.getText(parsed);
  const destroyCallback = onDestroyStmt.expression.arguments[0]!.getText(parsed);
  const nonLifecycle = bodyStatements
    .filter((stmt) => stmt !== onMountStmt && stmt !== onDestroyStmt)
    .map((stmt) => stmt.getText(parsed).replace('$props.id()', "'probe'").replaceAll('$serverStatusState', 'get(serverStatusState)'))
    .join('\n');

  const modelProgressUrl = new URL('../src/shared/model-progress.ts', import.meta.url).href;
  const readinessUrl = new URL('../src/shared/readiness-messages.ts', import.meta.url).href;
  const serverStatusUrl = new URL('../src/renderer/app/server-status.ts', import.meta.url).href;
  const serverLogUrl = new URL('../src/renderer/app/server-log.ts', import.meta.url).href;

  const probeSource = `
    import { get } from 'svelte/store';
    import { shouldShowModelProgress } from '${modelProgressUrl}';
    import { formatDiagnosticWarning, selectReadinessFailure } from '${readinessUrl}';
    import { serverStatusState } from '${serverStatusUrl}';
    import { getServerLogBodySize, getServerLogCountLabel, MAX_SERVER_LOG_ENTRIES, SERVER_LOG_LOAD_ERROR } from '${serverLogUrl}';

    export function createServerLogProbe(env) {
      let nextId = 1;
      const frames = new Map();
      const timers = new Map();
      let clearedTimerCount = 0;

      const window = {
        murmurMain: {
          getServerLogs: env.getServerLogs,
          onServerLog: env.onServerLog ?? (() => () => {}),
          copyToClipboard: env.copyToClipboard ?? (async () => {}),
          copyDiagnostics: async () => {},
          startServer: async () => {},
          stopServer: async () => {},
          restartServer: async () => {},
        },
      };
      const requestAnimationFrame = (cb) => {
        const id = nextId++;
        frames.set(id, cb);
        return id;
      };
      const cancelAnimationFrame = (id) => {
        frames.delete(id);
      };
      const setTimeout = (cb, ms) => {
        const id = nextId++;
        timers.set(id, { cb, ms });
        return id;
      };
      const clearTimeout = (id) => {
        if (timers.delete(id)) clearedTimerCount += 1;
      };

      let controls;
      let stopMount = () => {};
      let runDestroy = () => {};
      const disposeRoot = $effect.root(() => {
        ${nonLifecycle}
        logsContainer = env.logsContainer ?? null;
        stopMount = (${mountCallback})() ?? (() => {});
        runDestroy = ${destroyCallback};
        controls = {
          snapshot: () => ({ logs, logsLoadState, showLogs, logsCopied, logsCopyError }),
          setShowLogs: (next) => { showLogs = next; },
          setLogsContainer: (container) => { logsContainer = container; },
          retryLogs,
          copyLogs,
          flushFrames: () => {
            while (frames.size > 0) {
              const batch = [...frames.entries()];
              frames.clear();
              for (const [, cb] of batch) cb(0);
            }
          },
          clearTimersCount: () => clearedTimerCount,
        };
      });

      return {
        ...controls,
        dispose: () => {
          stopMount();
          runDestroy();
          disposeRoot();
        },
      };
    }
  `;

  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(probeSource);
  const compiled = compileModule(js, { filename: 'server-log-probe.svelte.js', generate: 'client', dev: false }).js.code
    .replaceAll('svelte/internal/client', import.meta.resolve('svelte/internal/client'))
    .replace(/from ['"]svelte\/store['"]/g, `from ${JSON.stringify(import.meta.resolve('svelte/store'))}`);
  const outPath = join(probeDir, 'server-log-probe.mjs');
  writeFileSync(outPath, compiled);
  ({ createServerLogProbe } = await import(pathToFileURL(outPath).href));
});

afterAll(() => {
  serverViewUi?.dispose();
  rawServerViewDispose?.();
  mountedServerViewDispose?.();
  if (probeDir) rmSync(probeDir, { recursive: true, force: true });
});

const prevWindow = globalThis.window;
afterEach(() => {
  globalThis.window = prevWindow;
});

function makeEntries(count: number, prefix = 'line'): ServerLogEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    timestamp: Date.UTC(2026, 11, 7, 12, 0, index),
    level: 'stdout',
    message: `${prefix} ${index}`,
  }));
}

async function runServerFixtureState(state: string) {
  const dir = mkdtempSync(join(tmpdir(), 'eve-server-fixture-'));
  const prevLocation = globalThis.location;
  const prevDocument = globalThis.document;
  const prevWindowLocal = globalThis.window;
  const prevStatus = get(serverStatusState);
  try {
    const svelteStub = join(dir, 'svelte.mjs');
    writeFileSync(svelteStub, 'export function mount() {}\n');
    const viewStub = join(dir, 'fixture-view.mjs');
    writeFileSync(viewStub, 'export default {};\n');
    const cssStub = join(dir, 'app.css.mjs');
    writeFileSync(cssStub, '');

    const rawFixture = readFileSync(fixtureUrl, 'utf8');
    const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(rawFixture)
      .replace(/(['"])svelte\1/g, JSON.stringify(pathToFileURL(svelteStub).href))
      .replace(/(['"])\$shared\/types\1/g, JSON.stringify(new URL('../src/shared/types.ts', import.meta.url).href))
      .replace(/(['"])\.\.\/\.\.\/\.\.\/src\/renderer\/app\/server-status\1/g, JSON.stringify(new URL('../src/renderer/app/server-status.ts', import.meta.url).href))
      .replace(/(['"])\.\/SettingsServerFixture\.svelte\1/g, JSON.stringify(pathToFileURL(viewStub).href))
      .replace(/(['"])\.\.\/\.\.\/\.\.\/src\/renderer\/app\/app\.css\1/g, JSON.stringify(pathToFileURL(cssStub).href));
    const entry = join(dir, 'fixture.mjs');
    writeFileSync(entry, js);

    const windowObj = {} as Record<string, unknown>;
    globalThis.location = { search: `?state=${state}` } as Location;
    globalThis.document = { querySelector: () => ({}) } as unknown as Document;
    globalThis.window = windowObj as unknown as Window & typeof globalThis;

    await import(`${pathToFileURL(entry).href}?state=${state}&n=${Math.random()}`);
    return windowObj.murmurMain as { getServerLogs: () => Promise<ServerLogEntry[]> };
  } finally {
    serverStatusState.set(prevStatus);
    globalThis.location = prevLocation;
    globalThis.document = prevDocument;
    globalThis.window = prevWindowLocal;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Server log state and sizing contracts', () => {
  test('keeps loading, empty, short, and long body states deterministic', () => {
    expect(getServerLogBodySize('loading', 0)).toBe('empty');
    expect(getServerLogBodySize('error', 42)).toBe('empty');
    expect(getServerLogBodySize('ready', 0)).toBe('empty');
    expect(getServerLogBodySize('ready', 1)).toBe('short');
    expect(getServerLogBodySize('ready', SHORT_SERVER_LOG_ENTRY_LIMIT)).toBe('short');
    expect(getServerLogBodySize('ready', SHORT_SERVER_LOG_ENTRY_LIMIT + 1)).toBe('long');
    expect(getServerLogBodySize('ready', MAX_SERVER_LOG_ENTRIES)).toBe('long');
    expect(getServerLogBodySize('ready', Number.NaN)).toBe('empty');
  });

  test('uses honest accessible count labels for every retrieval state', () => {
    expect(getServerLogCountLabel('loading', 0)).toBe('Loading');
    expect(getServerLogCountLabel('error', 42)).toBe('Unavailable');
    expect(getServerLogCountLabel('ready', 0)).toBe('No logs');
    expect(getServerLogCountLabel('ready', 1)).toBe('1 log');
    expect(getServerLogCountLabel('ready', 3)).toBe('3 logs');
  });

  test('exposes loading, empty, and unavailable states with a safe retry', async () => {
    const initialHtml = render(rawServerView).body;
    const toggleControlsId = initialHtml.match(/data-server-logs-toggle[^>]*aria-controls="([^"]+)"/)?.[1];
    expect(toggleControlsId).toBeDefined();
    const logPanelPos = initialHtml.indexOf(`<div id="${toggleControlsId}" hidden`);
    const loadingPos = initialHtml.indexOf('data-server-logs-state="loading"');
    expect(logPanelPos).toBeGreaterThanOrEqual(0);
    expect(loadingPos).toBeGreaterThan(logPanelPos);
    expect(initialHtml).toMatch(/data-server-logs-state="loading"[^>]*role="status"[^>]*aria-live="polite"/);

    const emptyView = serverViewUi.render({}, { logs: { state: 'ready', entries: [], open: true } });
    expect(emptyView.markup).toContain('data-server-logs-state="empty"');

    const errorView = serverViewUi.render({}, { logs: { state: 'error', open: true } });
    expect(errorView.markup).toMatch(/data-server-logs-state="error"[^>]*role="alert"/);
    expect(errorView.markup).toContain(SERVER_LOG_LOAD_ERROR);
    expect(SERVER_LOG_LOAD_ERROR).toBe('Server logs are unavailable right now.');
    expect(errorView.button('Retry')).toBeDefined();
    expect(errorView.button('Retry')?.handler).toBeDefined();

    let callCount = 0;
    const firstBatch = Promise.withResolvers<ServerLogEntry[]>();
    const secondBatch = Promise.withResolvers<ServerLogEntry[]>();
    const retryHandlers: Array<() => unknown> = [];
    let mountFn: (() => (() => void) | void) | undefined;
    let destroyFn: (() => void) | undefined;
    const prevRetryProbe = (globalThis as Record<string, unknown>).__eveServerRetryProbe;
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;

    (globalThis as Record<string, unknown>).__eveServerRetryProbe = {
      handlers: retryHandlers,
      registerMount: (fn: () => (() => void) | void) => { mountFn = fn; },
      registerDestroy: (fn: () => void) => { destroyFn = fn; },
    };
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
    globalThis.window = {
      murmurMain: {
        getServerLogs: () => {
          callCount += 1;
          return callCount === 1 ? firstBatch.promise : secondBatch.promise;
        },
        onServerLog: () => () => {},
      },
    } as unknown as Window & typeof globalThis;

    let unmountMount: (() => void) | void;
    try {
      const mountedHtml = render(mountedServerView).body;
      const retryButtonMatch = mountedHtml.match(/<button\b([^>]*)>\s*Retry\s*<\/button>/);
      expect(retryButtonMatch).not.toBeNull();
      const retryClickIndex = retryButtonMatch![1]!.match(/data-click="(\d+)"/)?.[1];
      expect(retryClickIndex).toBeDefined();

      unmountMount = mountFn?.();
      expect(callCount).toBe(1);
      // Clicking Retry while the initial request is still loading is ignored.
      await retryHandlers[Number(retryClickIndex)]!();
      expect(callCount).toBe(1);

      firstBatch.reject(new Error('IPC failed'));
      await new Promise((resolve) => setTimeout(resolve, 0));

      const retryPromise = retryHandlers[Number(retryClickIndex)]!();
      expect(callCount).toBe(2);
      secondBatch.resolve([]);
      await retryPromise;
    } finally {
      unmountMount?.();
      destroyFn?.();
      (globalThis as Record<string, unknown>).__eveServerRetryProbe = prevRetryProbe;
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
    }

    let probeCallCount = 0;
    const probeFirstBatch = Promise.withResolvers<ServerLogEntry[]>();
    const probeSecondBatch = Promise.withResolvers<ServerLogEntry[]>();
    const probe = createServerLogProbe({
      getServerLogs: () => {
        probeCallCount += 1;
        return probeCallCount === 1 ? probeFirstBatch.promise : probeSecondBatch.promise;
      },
    });
    try {
      expect(probe.snapshot().logsLoadState).toBe('loading');
      await probe.retryLogs();
      expect(probeCallCount).toBe(1);

      probeFirstBatch.reject(new Error('IPC failed'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(probe.snapshot().logsLoadState).toBe('error');
      expect(probe.snapshot().logs).toEqual([]);

      const retryPromise = probe.retryLogs();
      expect(probeCallCount).toBe(2);
      probeSecondBatch.resolve([]);
      await retryPromise;
      expect(probe.snapshot().logsLoadState).toBe('ready');
      expect(probe.snapshot().logs).toEqual([]);
    } finally {
      probe.dispose();
    }
  });

  test('keeps short content natural and bounds only long content to the nested log scroller', async () => {
    const shortHtml = serverViewUi.render({}, { logs: { state: 'ready', entries: makeEntries(SHORT_SERVER_LOG_ENTRY_LIMIT), open: true } }).markup;
    const shortOutput = shortHtml.match(/<div data-server-log-output[^>]*>/)?.[0] ?? '';
    expect(shortOutput).toContain('data-log-size="short"');
    expect(shortOutput).toContain('min-h-16 overflow-hidden');
    expect(shortOutput).not.toContain('max-h-64 overflow-y-auto overscroll-contain');

    const longHtml = serverViewUi.render({}, { logs: { state: 'ready', entries: makeEntries(SHORT_SERVER_LOG_ENTRY_LIMIT + 1), open: true } }).markup;
    const longOutput = longHtml.match(/<div data-server-log-output[^>]*>/)?.[0] ?? '';
    expect(longOutput).toContain('data-log-size="long"');
    expect(longOutput).toContain('max-h-64 overflow-y-auto overscroll-contain');

    let emitLog: ((entry: ServerLogEntry) => void) | undefined;
    const probe = createServerLogProbe({
      getServerLogs: async () => makeEntries(MAX_SERVER_LOG_ENTRIES + 10, 'initial'),
      onServerLog: (cb) => {
        emitLog = cb;
        return () => {};
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(probe.snapshot().logs).toHaveLength(MAX_SERVER_LOG_ENTRIES);
      expect(probe.snapshot().logs[0]!.message).toBe('initial 10');

      for (let i = 0; i < MAX_SERVER_LOG_ENTRIES + 12; i += 1) {
        emitLog!({ timestamp: i, level: 'stdout', message: `stream ${i}` });
      }
      probe.flushFrames();
      expect(probe.snapshot().logs).toHaveLength(MAX_SERVER_LOG_ENTRIES);
      expect(probe.snapshot().logs[0]!.message).toBe('stream 12');
      expect(probe.snapshot().logs.at(-1)!.message).toBe(`stream ${MAX_SERVER_LOG_ENTRIES + 11}`);
    } finally {
      probe.dispose();
    }
  });

  test('preserves privacy, keyboard access, auto-follow, copy guards, and listener cleanup', async () => {
    const html = serverViewUi.render({}, { logs: { state: 'ready', entries: makeEntries(2), open: true } }).markup;
    const privacyId = html.match(/id="([^"]+)"[^>]*data-server-logs-privacy/)?.[1];
    expect(privacyId).toBeDefined();
    expect(html).toMatch(new RegExp(`data-server-logs-toggle[^>]*aria-describedby="${privacyId}"`));
    expect(html).toMatch(new RegExp(`data-server-logs-copy[^>]*aria-describedby="${privacyId}"`));
    const logRegion = html.match(/<div data-server-log-output[^>]*>/)?.[0] ?? '';
    expect(logRegion).toContain('tabindex="0"');
    expect(logRegion).toContain('role="log"');
    expect(logRegion).toContain('aria-label="Server log output"');

    const emptyView = serverViewUi.render({}, { logs: { state: 'ready', entries: [], open: true } });
    expect(emptyView.button('Copy raw logs')?.disabled).toBeTrue();
    const loadingView = serverViewUi.render({}, { logs: { state: 'loading', open: true } });
    expect(loadingView.button('Copy raw logs')?.disabled).toBeTrue();

    const copied: string[] = [];
    let listenerCleanups = 0;
    let emitLog: ((entry: ServerLogEntry) => void) | undefined;
    class FakeLogContainer {
      scrollHeight = 500;
      scrollTop = 480;
      clientHeight = 100;
    }
    const container = new FakeLogContainer();
    const probe = createServerLogProbe({
      getServerLogs: async () => [],
      onServerLog: (cb) => {
        emitLog = cb;
        return () => { listenerCleanups += 1; };
      },
      copyToClipboard: async (text) => { copied.push(text); },
      logsContainer: container,
    });

    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Empty logs: copyLogs refuses to copy.
      await probe.copyLogs();
      expect(copied).toEqual([]);

      // Does not auto-follow while logs panel is closed even when near bottom.
      probe.setShowLogs(false);
      container.scrollHeight = 500;
      container.scrollTop = 400;
      emitLog!({ timestamp: 500, level: 'stdout', message: 'panel closed' });
      container.scrollHeight = 560;
      probe.flushFrames();
      expect(container.scrollTop).toBe(400);

      // Auto-follow when scrolled to bottom while logs panel is open.
      probe.setShowLogs(true);
      container.scrollHeight = 500;
      container.scrollTop = 400;
      emitLog!({ timestamp: 1000, level: 'stdout', message: 'near bottom' });
      container.scrollHeight = 620;
      probe.flushFrames();
      expect(container.scrollTop).toBe(620);

      // Does not snap when user scrolled up.
      container.scrollTop = 100;
      emitLog!({ timestamp: 2000, level: 'stdout', message: 'scrolled up' });
      container.scrollHeight = 720;
      probe.flushFrames();
      expect(container.scrollTop).toBe(100);

      // Copy works once entries exist and clears prior timer on repeated copy.
      await probe.copyLogs();
      expect(copied).toHaveLength(1);
      expect(copied[0]).toMatch(/near bottom[\s\S]*scrolled up/);
      expect(probe.snapshot().logsCopied).toBeTrue();
      await probe.copyLogs();
      expect(probe.clearTimersCount()).toBe(1);
    } finally {
      probe.dispose();
    }
    expect(listenerCleanups).toBe(1);
    expect(probe.clearTimersCount()).toBe(2);
  });

  test('provides deterministic fixture states without private or random log content', async () => {
    const shortA = await (await runServerFixtureState('managed-short')).getServerLogs();
    const shortB = await (await runServerFixtureState('managed-short')).getServerLogs();
    expect(shortA).toHaveLength(3);
    expect(shortA).toEqual(shortB);
    expect(shortA.every((entry) => entry.message.startsWith('Fixture server log entry '))).toBeTrue();

    const emptyLogs = await (await runServerFixtureState('managed-empty')).getServerLogs();
    expect(emptyLogs).toEqual([]);

    await expect((await runServerFixtureState('managed-log-error')).getServerLogs()).rejects.toThrow(
      'fixture log retrieval failed',
    );

    const loadingPromise = (await runServerFixtureState('managed-log-loading')).getServerLogs();
    const settled = await Promise.race([
      loadingPromise.then(() => 'resolved', () => 'rejected'),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 20)),
    ]);
    expect(settled).toBe('pending');
  });

  test('frames fragmented UTF-8 output and bare carriage-return progress updates', () => {
    const framer = new ServerLogFramer();

    expect(framer.push(Buffer.from('ready: 50'))).toEqual([]);
    expect(framer.push(Buffer.from('%\rready: 100%\nnext '))).toEqual([
      'ready: 50%',
      'ready: 100%',
    ]);
    expect(framer.push(Buffer.from('entry\r\nlast'))).toEqual(['next entry']);
    expect(framer.flush()).toEqual(['last']);
  });

  test('bounds delimiter-free UTF-8 output without losing code points', () => {
    const framer = new ServerLogFramer();
    const payload = '🙂'.repeat(Math.ceil(MAX_PENDING_FRAME_BYTES / 4) + 7);

    const firstFrames = framer.push(payload);
    const finalFrames = framer.flush();
    const frames = [...firstFrames, ...finalFrames];

    expect(frames.length).toBeGreaterThan(1);
    expect(frames.every((frame) => Buffer.byteLength(frame, 'utf8') <= MAX_PENDING_FRAME_BYTES)).toBeTrue();
    expect(frames.join('')).toBe(payload);
  });

  test('bounds high-rate delivery queue while retaining the newest diagnostics', () => {
    const queue = new BoundedLogDeliveryQueue<number>(3);

    for (let entry = 1; entry <= 6; entry += 1) queue.enqueue(entry);

    expect(queue.size).toBe(3);
    expect(queue.drain(2)).toEqual([4, 5]);
    expect(queue.drain(2)).toEqual([6]);
    expect(queue.size).toBe(0);
  });
});
