import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { get } from 'svelte/store';
import * as constants from '../src/shared/constants';
import type { ServerStatePayload } from '../src/shared/types';
import { recordingRendererState, type RecordingRendererState } from '../src/renderer/app/recording-renderer-state';
import {
  disposeServerStatus,
  getDownloadMilestone,
  getServerStatusAnnouncement,
  getServerStatusPhase,
  initializeServerStatus,
  refresh,
  retryManagedServer,
  serverStatusState,
} from '../src/renderer/app/server-status';
import { keyPress, probeAppShell, useShellDom } from './support/app-shell';
import { fakeIpc, probeComponent, type Probe } from './support/component-probe';
import { loadWithFakes } from './support/load-with-fakes';
import { styleRules, textOf } from './support/settings-ui';

let shell: Probe;
let home: Probe;
let banner: Probe;
let card: Probe;

beforeAll(async () => {
  shell = await probeAppShell();
  home = await probeComponent('app/views/HomeView.svelte', {
    state: ['now', 'insights', 'latestEntry', 'quickHotkey', 'longHotkey', 'retrying'],
  });
  banner = await probeComponent('app/components/ModelProgressBanner.svelte');
  card = await probeComponent('app/components/ModelProgressCard.svelte');
});
afterAll(() => [shell, home, banner, card].forEach((probe) => probe?.dispose()));

const idleRecording = get(recordingRendererState);
const previousWindow = globalThis.window;
afterEach(() => {
  stopStatusController();
  globalThis.window = previousWindow;
  serverStatusState.set({ state: null, phase: 'connecting', announcement: '' });
  recordingRendererState.set(idleRecording);
});

/** The controller removes its focus listener from `window`, so give it one to remove it from. */
function stopStatusController(): void {
  (globalThis as { window: unknown }).window ??= { removeEventListener: () => {} };
  disposeServerStatus();
}

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const ready: ServerStatePayload = { status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'ready' } };
const failed: ServerStatePayload = { status: 'error', managed: true, error: 'Server process exited unexpectedly' };
const downloading: ServerStatePayload = {
  status: 'running', managed: true,
  modelDownload: { model: 'large-v3-turbo', size_gb: 1.5, status: 'downloading', phase: 'downloading', progress_percent: 42 },
};

/** Show `state` to the views without running the controller. */
function show(state: ServerStatePayload | null): void {
  const phase = getServerStatusPhase(state);
  serverStatusState.set({ state, phase, announcement: getServerStatusAnnouncement(phase, state) });
}

const entry = (id: string, text: string) => ({ id, text, timestamp: Date.now() });

function localDay(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

const todayInsights = () => ({
  summary: { totalWords: 1234, totalAudioSeconds: 90, avgWpm: 151.6 },
  yearActivity: [{ date: localDay(new Date()), words: 1234, dictations: 3 }],
  currentStreakDays: 4,
  hasData: true,
  indexing: { isIndexing: false },
});

/** `window` for a mounted Home, with its timers and window listeners in hand. */
function homeWindow(answers: Record<string, (...args: any[]) => unknown> = {}) {
  const requests: unknown[][] = [];
  const intervals: Array<{ run: () => void; ms: number }> = [];
  const listeners = new Map<string, (event: object) => void>();
  const ipc = fakeIpc({
    getSettings: async () => ({ hotkey: 'quick-chord', longHotkey: 'long-chord' }),
    getHotkeyDisplayName: async (chord: string) => (chord === 'quick-chord' ? 'Ctrl+Win' : 'Ctrl+Shift+Win'),
    getInsights: async (range: string) => { requests.push(['insights', range]); return todayInsights(); },
    getHistoryEntries: async (offset: number, limit: number) => {
      requests.push(['history', offset, limit]);
      return { entries: [entry('saved', 'synthetic saved words')] };
    },
    ...answers,
  });
  (globalThis as { window: unknown }).window = {
    murmurMain: ipc.api,
    setInterval: (run: () => void, ms: number) => { intervals.push({ run, ms }); return intervals.length; },
    clearInterval: () => { intervals.length = 0; },
    addEventListener: (type: string, listener: (event: object) => void) => { listeners.set(type, listener); },
    removeEventListener: (type: string) => { listeners.delete(type); },
  };
  return { ipc, requests, intervals, listeners };
}

const homeStatus = (markup: string) => textOf(markup.match(/<div class="home-status" [^>]*>[\s\S]*?<\/div>/)![0]);

describe('Home and shared server status', () => {
  test('announces model loading when the completed download still reports downloading', () => {
    const state: ServerStatePayload = {
      status: 'running',
      managed: true,
      engineStatus: { current: 'whisper', status: 'loading' },
      modelDownload: {
        model: 'large-v3-turbo',
        size_gb: 1.5,
        status: 'downloading',
        phase: 'loading',
        progress_percent: 100,
      },
    };

    const phase = getServerStatusPhase(state);
    expect(phase).toBe('loading');
    expect(getServerStatusAnnouncement(phase, state)).toBe(
      'Preparing large-v3-turbo. Keep Eve open and try again in a moment.',
    );
  });

  test('publishes updated announcements when paste readiness changes within Ready', async () => {
    const degraded: ServerStatePayload = {
      status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'ready' },
      pasteReadiness: 'degraded',
    };
    let publish: (state: ServerStatePayload) => void = () => { throw new Error('Server status is not subscribed'); };
    (globalThis as { window: unknown }).window = {
      murmurMain: {
        getServerStatus: async () => degraded,
        onServerStateChange: (callback: typeof publish) => { publish = callback; return () => {}; },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    initializeServerStatus();
    try {
      await Promise.resolve();
      for (const readiness of ['off', 'ready'] as const) {
        publish(degraded);
        expect(get(serverStatusState)).toMatchObject({
          phase: 'ready',
          announcement: 'Dictation is ready. Auto-paste is unavailable.',
        });
        publish({ ...degraded, pasteReadiness: readiness });
        expect(get(serverStatusState)).toMatchObject({ phase: 'ready', announcement: 'Speech model is ready.' });
      }
    } finally {
      disposeServerStatus();
    }
  });

  test('refreshes live announcement when the mapped recovery message changes within error phase', async () => {
    const offlineError: ServerStatePayload = {
      status: 'running',
      managed: true,
      engineStatus: { current: 'whisper', status: 'error', error_code: 'offline_cache_miss' },
    };
    const processExitError: ServerStatePayload = {
      status: 'error',
      managed: true,
      error: 'Server process exited unexpectedly',
    };
    let publish: (state: ServerStatePayload) => void = () => { throw new Error('Server status is not subscribed'); };
    (globalThis as { window: unknown }).window = {
      murmurMain: {
        getServerStatus: async () => offlineError,
        onServerStateChange: (callback: typeof publish) => { publish = callback; return () => {}; },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    initializeServerStatus();
    try {
      await Promise.resolve();
      expect(get(serverStatusState)).toMatchObject({
        phase: 'error',
        announcement: 'Internet connection needed. Connect to the internet, then try again in Settings.',
      });
      publish(processExitError);
      expect(get(serverStatusState)).toMatchObject({
        phase: 'error',
        announcement: 'Speech setup stopped. Try again in Settings, or restart Eve.',
      });
    } finally {
      disposeServerStatus();
    }
  });

  test('initializes one subscription, reseeds on focus, and tears down only its own listener', async () => {
    let getCalls = 0;
    let stateSubscriptions = 0;
    let stateUnsubscriptions = 0;
    let focusHandler: (() => void) | undefined;
    let removedFocusHandler: (() => void) | undefined;
    const ready = { status: 'running' as const, managed: true, engineStatus: { current: 'whisper', status: 'ready' as const } };

    (globalThis as { window: unknown }).window = {
      murmurMain: {
        getServerStatus: async () => { getCalls += 1; return ready; },
        onServerStateChange: () => { stateSubscriptions += 1; return () => { stateUnsubscriptions += 1; }; },
        restartServer: async () => ready,
      },
      addEventListener: (_type: string, handler: () => void) => { focusHandler = handler; },
      removeEventListener: (_type: string, handler: () => void) => { removedFocusHandler = handler; },
    };

    initializeServerStatus();
    initializeServerStatus();
    await Promise.resolve();
    expect(stateSubscriptions).toBe(1);
    expect(getCalls).toBe(1);
    expect(get(serverStatusState).phase).toBe('ready');

    focusHandler?.();
    await Promise.resolve();
    expect(getCalls).toBe(2);

    disposeServerStatus();
    expect(stateUnsubscriptions).toBe(1);
    expect(removedFocusHandler).toBe(focusHandler);
  });

  test('clears a previously ready snapshot after a refresh failure and retries only managed servers', async () => {
    let resolveStatus = true;
    let restartCalls = 0;
    let stateCallback: ((state: { status: 'running'; managed: boolean; engineStatus: { current: string; status: 'ready' } }) => void) | undefined;
    const ready = { status: 'running' as const, managed: true, engineStatus: { current: 'whisper', status: 'ready' as const } };

    (globalThis as { window: unknown }).window = {
      murmurMain: {
        getServerStatus: async () => {
          if (!resolveStatus) throw new Error('offline');
          return ready;
        },
        onServerStateChange: (callback: typeof stateCallback) => { stateCallback = callback; return () => {}; },
        restartServer: async () => { restartCalls += 1; return ready; },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    initializeServerStatus();
    await Promise.resolve();
    expect(await retryManagedServer()).toBeTrue();
    expect(restartCalls).toBe(1);

    resolveStatus = false;
    await refresh();
    expect(get(serverStatusState)).toMatchObject({ state: null, phase: 'unavailable' });

    stateCallback?.({ ...ready, managed: false });
    expect(await retryManagedServer()).toBeFalse();
    expect(restartCalls).toBe(1);
    disposeServerStatus();
  });

  test('does not let an older status snapshot overwrite an event or a new controller lifecycle', async () => {
    let resolveFirstStatus: ((state: { status: 'running'; managed: boolean; engineStatus: { current: string; status: 'ready' } }) => void) | undefined;
    const firstStatus = new Promise<{ status: 'running'; managed: boolean; engineStatus: { current: string; status: 'ready' } }>((resolve) => {
      resolveFirstStatus = resolve;
    });
    let stateCallback: ((state: { status: 'running'; managed: boolean; engineStatus: { current: string; status: 'ready' } }) => void) | undefined;
    const eventStatus = { status: 'running' as const, managed: false, engineStatus: { current: 'event', status: 'ready' as const } };
    const reinitializedStatus = { status: 'running' as const, managed: true, engineStatus: { current: 'new', status: 'ready' as const } };

    (globalThis as { window: unknown }).window = {
      murmurMain: {
        getServerStatus: async () => firstStatus,
        onServerStateChange: (callback: typeof stateCallback) => { stateCallback = callback; return () => {}; },
        restartServer: async () => reinitializedStatus,
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    initializeServerStatus();
    stateCallback?.(eventStatus);
    resolveFirstStatus?.({ status: 'running', managed: true, engineStatus: { current: 'old', status: 'ready' } });
    await Promise.resolve();
    await Promise.resolve();
    expect(get(serverStatusState).state).toEqual(eventStatus);

    disposeServerStatus();
    let resolveDisposedStatus: ((state: typeof reinitializedStatus) => void) | undefined;
    const disposedStatus = new Promise<typeof reinitializedStatus>((resolve) => {
      resolveDisposedStatus = resolve;
    });
    (globalThis as { window: { murmurMain: { getServerStatus: () => Promise<typeof reinitializedStatus> } } }).window.murmurMain.getServerStatus = async () => disposedStatus;
    initializeServerStatus();
    disposeServerStatus();
    (globalThis as { window: { murmurMain: { getServerStatus: () => Promise<typeof reinitializedStatus> } } }).window.murmurMain.getServerStatus = async () => reinitializedStatus;
    initializeServerStatus();
    await Promise.resolve();
    resolveDisposedStatus?.({ status: 'running', managed: false, engineStatus: { current: 'disposed', status: 'ready' } });
    await Promise.resolve();
    await Promise.resolve();
    expect(get(serverStatusState).state).toEqual(reinitializedStatus);
    disposeServerStatus();
  });

  test('makes Home the default and keeps primary navigation in the required order', async () => {
    const dom = useShellDom();
    try {
      const app = shell.render({}, { introVisible: false });
      expect(app.read().activeView).toBe('home');
      expect([...app.markup.matchAll(/data-view="([^"]*)"/g)].map(([, view]) => view)).toEqual(['home', 'insights', 'history', 'settings']);
      // Only the page in use is built; the others wait for a first visit.
      expect(Object.keys(app.stubs).filter((name) => name.endsWith('View'))).toEqual(['HomeView']);
      (app.stubs.HomeView!.onNavigate as (view: string) => void)('settings');
      expect(app.read().activeView).toBe('settings');
      const space = keyPress(' ', { code: 'Space' });
      app.read().handleGlobalShortcut(space);
      expect([app.read().activeView, space.prevented]).toEqual(['settings', false]);

      // Shortcuts listen after the focused control, so it can claim a key first.
      const teardown = app.mount();
      await settle();
      expect(dom.listeners.find(({ type }) => type === 'keydown')).toMatchObject({ listener: app.read().handleGlobalShortcut });
      expect(dom.listeners.find(({ type }) => type === 'keydown')!.options).toBeFalsy();
      teardown();
      expect(dom.listeners).toEqual([]);
    } finally {
      dom.restore();
    }
  });

  test('covers connecting, stale, unavailable, model, loading, ready, and error phases without stale Ready', () => {
    expect(getServerStatusPhase(null)).toBe('unavailable');
    expect(getServerStatusPhase({ status: 'starting', managed: true })).toBe('connecting');
    expect(getServerStatusPhase({ status: 'idle', managed: true })).toBe('stale');
    expect(getServerStatusPhase({ status: 'running', managed: true, modelDownload: { model: 'm', size_gb: 1, status: 'missing' } })).toBe('missing');
    expect(getServerStatusPhase({ status: 'running', managed: true, modelDownload: { model: 'm', size_gb: 1, status: 'partial' } })).toBe('partial');
    expect(getServerStatusPhase({ status: 'running', managed: true, modelDownload: { model: 'm', size_gb: 1, status: 'missing', phase: 'checking' } })).toBe('checking');
    expect(getServerStatusPhase({ status: 'running', managed: true, modelDownload: { model: 'm', size_gb: 1, status: 'downloading' } })).toBe('downloading');
    expect(getServerStatusPhase({ status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'loading' } })).toBe('loading');
    expect(getServerStatusPhase({ status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'ready' } })).toBe('ready');
    expect(getServerStatusPhase({ status: 'error', managed: true })).toBe('error');
  });

  test('holds Ready while auto-paste warms and reports a degraded paste honestly', () => {
    const engine = { current: 'whisper', status: 'ready' } as const;
    const running = { status: 'running', managed: true, engineStatus: engine } as const;
    expect(getServerStatusPhase({ ...running, pasteReadiness: 'warming' })).toBe('preparing');
    expect(getServerStatusPhase({ ...running, pasteReadiness: 'ready' })).toBe('ready');
    expect(getServerStatusPhase({ ...running, pasteReadiness: 'off' })).toBe('ready');
    expect(getServerStatusPhase({ ...running, pasteReadiness: 'degraded' })).toBe('ready');
    // The speech model still decides first: a loading model is not "preparing auto-paste".
    expect(getServerStatusPhase({ ...running, engineStatus: { current: 'whisper', status: 'loading' }, pasteReadiness: 'warming' })).toBe('loading');
    expect(getServerStatusAnnouncement('preparing', { ...running, pasteReadiness: 'warming' }))
      .toBe('Dictation is ready. Auto-paste is still starting.');
    expect(getServerStatusAnnouncement('ready', { ...running, pasteReadiness: 'degraded' }))
      .toBe('Dictation is ready. Auto-paste is unavailable.');
    expect(getServerStatusAnnouncement('ready', { ...running, pasteReadiness: 'ready' })).toBe('Speech model is ready.');
    expect(getServerStatusAnnouncement('downloading', {
      status: 'running',
      managed: true,
      modelDownload: { model: 'large-v3-turbo', size_gb: 1.5, status: 'downloading', phase: 'downloading', progress_percent: 42 },
    })).toBe('Downloading model (42%). Keep Eve open until the download finishes.');
    expect(getServerStatusAnnouncement('error', {
      status: 'running',
      managed: true,
      engineStatus: { current: 'whisper', status: 'error', message: 'Not enough free space to prepare the selected model.' },
    })).toBe('Not enough disk space. Free up disk space, then try again in Settings.');
    expect(getServerStatusAnnouncement('error', {
      status: 'error',
      managed: true,
      error: 'Server runtime identity changed',
      engineStatus: {
        current: 'whisper',
        status: 'error',
        error_code: 'authentication_failed',
        message: 'Hugging Face authentication failed while preparing this model.',
        pending: {
          engine: 'whisper',
          model: 'custom/private',
          status: 'error',
          error_code: 'authentication_failed',
          message: 'Hugging Face authentication failed while preparing this model.',
        },
      },
      modelDownload: {
        model: 'custom/private',
        size_gb: 1.5,
        status: 'error',
        detail: 'download failed',
      },
    })).toBe('Speech setup needs restart. Restart Eve to finish updating.');
  });
  test('announces only bounded download milestones after 25%', () => {
    expect(getDownloadMilestone(0)).toBeNull();
    expect(getDownloadMilestone(24)).toBeNull();
    expect(getDownloadMilestone(25)).toBe(25);
    expect(getDownloadMilestone(50)).toBe(50);
    expect(getDownloadMilestone(75)).toBe(75);
    expect(getDownloadMilestone(100)).toBe(100);
    expect(getDownloadMilestone(99)).toBe(75);
  });

  test('owns one root subscription and bounded transfer-only polling with cleanup', async () => {
    const timers = new Map<number, { run: () => void; ms: number }>();
    const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval };
    let next = 0;
    let intervals = 0;
    const ipc = fakeIpc({ getServerStatus: async () => downloading });
    (globalThis as { window: unknown }).window = { murmurMain: ipc.api, addEventListener: () => {}, removeEventListener: () => {} };
    const statusCalls = () => ipc.calls.filter((name) => name === 'getServerStatus').length;
    Object.assign(globalThis, {
      setTimeout: (run: () => void, ms: number) => { timers.set(++next, { run, ms }); return next; },
      clearTimeout: (id: number) => { timers.delete(id); },
      setInterval: () => { intervals += 1; return 0; },
    });
    try {
      initializeServerStatus();
      await refresh();
      await Promise.resolve();
      expect([...timers.values()].map(({ ms }) => ms)).toEqual([3000]);
      const seeded = statusCalls();
      [...timers.values()][0]!.run();
      await Promise.resolve();
      expect(statusCalls()).toBe(seeded + 1);

      ipc.listeners.onServerStateChange!(ready);
      expect(timers.size).toBe(0);
      ipc.listeners.onServerStateChange!(downloading);
      ipc.listeners.onServerStateChange!(downloading);
      expect(timers.size).toBe(1);
      disposeServerStatus();
      expect(timers.size).toBe(0);
      expect(ipc.calls.filter((name) => name.endsWith('onServerStateChange'))).toEqual(['onServerStateChange', 'off onServerStateChange']);
      expect(intervals).toBe(0);
    } finally {
      Object.assign(globalThis, real);
    }

    // The banner only reads the shared state: it never fetches or subscribes itself.
    const quiet = fakeIpc();
    (globalThis as { window: unknown }).window = { murmurMain: quiet.api, removeEventListener: () => {} };
    show(downloading);
    banner.render().mount()();
    expect(quiet.calls).toEqual([]);
  });

  test('uses individual preload unsubscriptions so the settings view cannot remove root state listeners', () => {
    const ipcRenderer = new EventEmitter();
    let api!: Window['murmurMain'];
    loadWithFakes('src/main/preload/main.ts', {
      electron: { ipcRenderer, contextBridge: { exposeInMainWorld: (_name: string, exposed: typeof api) => { api = exposed; } } },
      '../../shared/constants.js': constants,
    });
    for (const [subscribe, channel] of [
      [api.onServerStateChange, constants.IPC_CHANNELS.SERVER_STATE_CHANGE],
      [api.onServerLog, constants.IPC_CHANNELS.SERVER_LOG],
    ] as const) {
      const heard: string[] = [];
      const root = (subscribe as (listener: () => void) => () => void)(() => heard.push('root'));
      const view = (subscribe as (listener: () => void) => () => void)(() => heard.push('view'));
      view();
      ipcRenderer.emit(channel, {}, {});
      expect(heard).toEqual(['root']);
      root();
      expect(ipcRenderer.listenerCount(channel)).toBe(0);
    }
  });

  test('keeps Home read-only until an explicit managed retry click', async () => {
    let restarts = 0;
    let finish!: (state: ServerStatePayload) => void;
    const { ipc } = homeWindow({
      getServerStatus: async () => failed,
      restartServer: () => { restarts += 1; return new Promise((resolve) => { finish = resolve; }); },
    });
    initializeServerStatus();
    await settle();
    ipc.calls.length = 0;

    const view = home.render({ onNavigate: () => {} });
    const teardown = view.mount();
    await settle();
    expect([...new Set(ipc.calls)].sort()).toEqual([
      'getHistoryEntries', 'getHotkeyDisplayName', 'getInsights', 'getSettings', 'onNewHistoryEntry', 'onSettingsChanged',
    ]);
    // The retry button is Home's only control: nothing starts or stops a recording.
    expect([...view.markup.matchAll(/data-(?:click|keydown)=/g)]).toHaveLength(1);
    expect(textOf(view.markup)).not.toMatch(/hold to record|external server|Open Server and use Restart/i);

    const first = view.click('retry') as Promise<void>;
    await view.click('retry');
    expect([restarts, view.read().retrying]).toEqual([1, true]);
    expect(home.render({ onNavigate: () => {} }, { retrying: true }).button('retrying')!.disabled).toBeTrue();
    finish(ready);
    await first;
    expect(view.read().retrying).toBeFalse();
    teardown();
  });

  test('shares phase and progress UI while retaining factual shortcuts, actions, and restrained live announcements', async () => {
    const dom = useShellDom();
    try {
      show(downloading);
      for (const [activeView, visible] of [['home', false], ['insights', true], ['history', true], ['settings', false]] as const) {
        const app = shell.render({}, { introVisible: false, activeView });
        expect(app.stubs.ModelProgressBanner!.visible).toBe(visible);
      }
      const app = shell.render({}, { introVisible: false });
      expect(app.markup).toContain(`<p class="sr-only" aria-live="polite" aria-atomic="true">${get(serverStatusState).announcement}</p>`);
      (app.stubs.ModelProgressBanner!.onNavigate as () => void)();
      expect(app.read().activeView).toBe('settings');
    } finally {
      dom.restore();
    }

    expect(home.render({ onNavigate: () => {} }).markup).not.toMatch(/<progress|model-progress/);
    for (const state of [null, failed, downloading]) {
      show(state);
      const { markup } = banner.render();
      expect(markup).toContain('aria-live="off"');
      expect(markup).not.toContain('aria-live="assertive"');
    }
    const model = downloading.modelDownload;
    expect(card.render({ state: model, announce: true }).markup).toMatch(/<section aria-live="polite" aria-atomic="true"/);
    expect(card.render({ state: model }).markup).not.toContain('aria-live');

    let opened = 0;
    show({ status: 'running', managed: true, modelDownload: { model: 'm', size_gb: 1, status: 'missing' } });
    banner.render({ onNavigate: () => { opened += 1; } }).click('settings');
    expect(opened).toBe(1);

    homeWindow();
    const view = home.render({ onNavigate: () => {} });
    const teardown = view.mount();
    await settle();
    const shown = home.render({ onNavigate: () => {} }, view.read()).markup;
    expect(textOf(shown.match(/<footer class="home-keys[\s\S]*?<\/footer>/)![0])).toBe('quickctrl+win longctrl+shift+win');
    teardown();
  });

  test('keeps detected development servers separate from managed retry actions', () => {
    const unmanaged = { ...failed, managed: false };
    expect(getServerStatusPhase({ ...ready, managed: false })).toBe('ready');
    show(unmanaged);
    const destinations: string[] = [];
    const view = home.render({ onNavigate: (to: string) => destinations.push(to) });
    expect(view.button('retry')).toBeUndefined();
    view.click('open settings');
    expect(destinations).toEqual(['settings']);
    expect(banner.render().button('retry')).toBeUndefined();
    expect(banner.render().button('settings')).toBeDefined();
    show(failed);
    expect(banner.render().button('retry')).toBeDefined();
  });

  test('shows real Home activity and follows new, deleted and next-day History', async () => {
    const slow: Array<(response: object) => void> = [];
    let holdHistory = false;
    const requests: string[] = [];
    const { ipc, intervals, listeners, requests: asked } = homeWindow({
      getHistoryEntries: (offset: number, limit: number) => {
        requests.push(`history ${offset} ${limit}`);
        if (holdHistory) return new Promise((resolve) => { slow.push(resolve); });
        return Promise.resolve({ entries: [entry('saved', 'synthetic saved words')] });
      },
    });
    const view = home.render({ onNavigate: () => {} });
    const teardown = view.mount();
    await settle();
    expect([asked, requests]).toEqual([[['insights', 'today']], ['history 0 1']]);

    const shown = home.render({ onNavigate: () => {} }, view.read()).markup;
    expect(textOf(shown)).toContain('1,234 words');
    expect(textOf(shown)).toContain('Spoken1.5min Pace152wpm Streak4days');
    expect(shown.match(/<span class="home-activity-cell[^"]*"/g)).toHaveLength(35);
    expect(shown.match(/home-activity-cell--today/g)).toHaveLength(1);
    expect(shown).toContain('synthetic saved words');
    expect(textOf(shown)).not.toMatch(/goal|Your words, ready to move/i);

    // A reply that was already on its way cannot replace a newer entry.
    holdHistory = true;
    const remove = (detail: object) => listeners.get('history-delete-committed')!({ detail });
    remove({ ids: ['other'], deleted: true });
    ipc.listeners.onNewHistoryEntry!(entry('new', 'synthetic new words'));
    slow.splice(0).forEach((resolve) => resolve({ entries: [entry('saved', 'synthetic saved words')] }));
    await settle();
    expect(view.read().latestEntry.id).toBe('new');

    asked.length = 0;
    requests.length = 0;
    remove({ ids: ['new'], deleted: false });
    expect(view.read().latestEntry.id).toBe('new');
    expect(asked).toEqual([]);
    remove({ ids: ['new'], deleted: true });
    expect(view.read().latestEntry).toBeNull();
    expect([asked.length, requests.length]).toEqual([1, 1]);

    expect(intervals.map(({ ms }) => ms)).toEqual([1000]);
    intervals[0]!.run();
    expect([asked.length, requests.length]).toEqual([1, 1]);
    view.write({ now: new Date(Date.now() - 86_400_000) });
    intervals[0]!.run();
    expect([asked.length, requests.length]).toEqual([2, 2]);

    teardown();
    expect(intervals).toEqual([]);
    expect(listeners.size).toBe(0);
    expect(ipc.calls.filter((name) => name.startsWith('off '))).toEqual(['off onNewHistoryEntry', 'off onSettingsChanged']);

    const empty = { ...todayInsights(), hasData: false };
    expect(home.render({ onNavigate: () => {} }, { insights: empty }).markup).toContain('No dictations yet');
    expect(home.render({ onNavigate: () => {} }).markup).not.toContain('No dictations yet');
  });

  test('mirrors recording passively on the prototype cactus artwork', () => {
    const recording = (state: 'listening' | 'error', cactusState: RecordingRendererState['cactusState']) => {
      recordingRendererState.set({
        recording: { state, isRecording: state === 'listening' }, cactusState,
        audioLevel: state === 'listening' ? 0.5 : 0, listeningSince: state === 'listening' ? Date.now() - 2000 : null,
      });
      return home.render({ onNavigate: () => {} }).markup;
    };
    show(ready);
    const listening = recording('listening', 'listening');
    expect(homeStatus(listening)).toMatch(/^listening · 0:0\d$/);
    const cactus = listening.match(/<svg class="cactus[\s\S]*?<\/svg>/)![0];
    expect(cactus).toMatch(/^<svg class="cactus home-cactus-svg cactus--listening[^"]*cactus--mascot[^"]*" style="--lvl:0\.5"/);
    expect(cactus).toContain('data-home-cactus="true"');
    // The drawn outline is the artwork itself, as the launch flight and styles expect it.
    expect(cactus).toContain('d="M100 172 H84 Q46 172 46 138 V102"');
    expect(cactus).toContain('d="M140 182 H164 Q200 182 200 152 V124"');
    for (const part of ['c-trunk', 'c-face', 'c-sparks']) expect(cactus).toContain(`class="${part}"`);
    expect(cactus).not.toContain('data-click');
    expect(homeStatus(recording('error', 'idle'))).toBe('dictation error');

    const { declared } = styleRules('app.css');
    expect(declared('.cactus .c-face').stroke).toBe('var(--cactus-face, var(--bg))');
    for (const theme of [':root', '.eve-shell--light']) expect(declared(theme)['--cactus-ground']).toStartWith('rgb(');
    expect(declared('.home-view', '(max-width: 440px)')['padding-left']).toBe('18px');
  });

  test('preserves the frozen Eve identity and cross-runtime version baseline', () => {
    // Release metadata, not behavior: read the files the packager and server read.
    const { version: appVersion, build } = JSON.parse(source('../package.json')) as {
      version: string; build: { appId: string; nsisWeb: { guid: string } };
    };
    const serverVersion = source('../../server/src/version.py');
    const backendVersion = serverVersion.match(/^SERVER_VERSION = "([^"]+)"$/m)?.[1];
    const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
    for (const version of ['1.2.3-beta.2+exp.sha.5114f85', '0.8.2-alpha.1']) {
      expect(version).toMatch(semverPattern);
    }
    for (const version of ['1.2.3-', '1.2.3-alpha.', '1.2.3-alpha..1', '1.2.3-alpha.01']) {
      expect(version).not.toMatch(semverPattern);
    }
    expect(appVersion).toMatch(semverPattern);
    expect(appVersion).toBe(backendVersion);
    expect(build.appId).toBe('io.github.burntcookiedough.eve');
    expect(build.nsisWeb.guid).toBe('0204d005-75b3-5b31-b1f6-ef2831e2b204');
  });
});
