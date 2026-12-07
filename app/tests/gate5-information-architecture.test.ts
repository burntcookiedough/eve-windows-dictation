import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { serverStatusState } from '../src/renderer/app/server-status';
import { editableElement, keyPress, overlayElement, probeAppShell, useShellDom } from './support/app-shell';
import { fakeIpc, probeComponent, type Probe } from './support/component-probe';
import { loadEngineSettings } from './support/engine-settings-probe';
import { loadSettingsUi, serverResponse, type SettingsUi } from './support/settings-ui';

// Server status and diagnostics inside Troubleshooting, and Start/Stop/Restart,
// live in settings-server-cohesion.test.ts; the inert closed sheet in settings-layout.test.ts.
let shell: Probe;
let serverView: Probe;
let settingsPage: SettingsUi;
let engine: Awaited<ReturnType<typeof loadEngineSettings>>;

beforeAll(async () => {
  shell = await probeAppShell();
  serverView = await probeComponent('app/views/ServerView.svelte', { state: ['logs', 'logsLoadState'] });
  settingsPage = await loadSettingsUi('views/SettingsView.svelte');
  engine = await loadEngineSettings();
});
afterAll(() => {
  for (const loaded of [shell, serverView, settingsPage]) loaded?.dispose();
  engine?.unload();
});

let dom: ReturnType<typeof useShellDom>;
beforeEach(() => { dom = useShellDom(); });
afterEach(() => {
  dom.restore();
  serverStatusState.set({ state: null, phase: 'connecting', announcement: '' });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const TABS = ['home', 'insights', 'history', 'settings'];

function app(seed: Record<string, unknown> = {}) {
  return shell.render({}, { introVisible: false, ...seed });
}

const navigation = (markup: string) => markup.match(/<nav class="app-nav"[\s\S]*?<\/nav>/)![0];
const navItems = (markup: string) => [...navigation(markup).matchAll(/<button([^>]*)>([^<]*)<\/button>/g)]
  .map(([, tag, label]) => ({ label: label!.trim(), current: tag!.includes('aria-current="page"') }));

describe('Gate 5 information architecture', () => {
  test('keeps production navigation to Home, History, Insights, and Settings', () => {
    expect(navItems(app().markup).map(({ label }) => label)).toEqual(TABS);
    for (const tab of TABS) {
      const view = app();
      view.click(tab);
      expect(view.read().activeView).toBe(tab);
    }
    // Packaged Eve has no key that reaches Lab.
    const view = app();
    const zero = keyPress('0');
    view.read().handleGlobalShortcut(zero);
    expect([view.read().activeView, zero.prevented]).toEqual(['home', false]);
  });

  test('keeps number navigation aligned with the visible tab order', () => {
    const view = app();
    for (const [index, tab] of [...TABS.entries()].reverse()) {
      const event = keyPress(String(index + 1));
      view.read().handleGlobalShortcut(event);
      expect([view.read().activeView, event.prevented]).toEqual([tab, true]);
    }
  });

  test('leaves number keys alone when something else owns them', () => {
    const view = app();
    const ignored = (overrides: Record<string, unknown> = {}) => {
      view.write({ activeView: 'home' });
      view.read().handleGlobalShortcut(keyPress('4', overrides));
      return view.read().activeView === 'home';
    };
    for (const claimed of ['defaultPrevented', 'repeat', 'altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
      expect(ignored({ [claimed]: true })).toBeTrue();
    }
    for (const field of ['input', 'textarea', 'select', '[contenteditable="true"]', '[role="textbox"]']) {
      expect(ignored({ target: editableElement(field) })).toBeTrue();
    }
    dom.open.push(overlayElement());
    expect(ignored()).toBeTrue();
    // A closed sheet stays in the document, so only a visible dialog or menu counts.
    for (const hidden of [{ width: 0 }, { height: 0 }, { display: 'none' }, { visibility: 'hidden' }]) {
      dom.open.splice(0, dom.open.length, overlayElement(hidden));
      expect(ignored()).toBeFalse();
    }
    expect(app({ activeView: 'setup' }).read().handleGlobalShortcut(keyPress('1'))).toBeUndefined();
    const duringIntro = app({ introVisible: true });
    duringIntro.read().handleGlobalShortcut(keyPress('4'));
    expect(duringIntro.read().activeView).toBe('home');
  });

  test('marks the current page and moves the indicator under its tab', () => {
    for (const tab of TABS) {
      expect(navItems(app({ activeView: tab }).markup).filter((item) => item.current).map(({ label }) => label)).toEqual([tab]);
    }
    expect(navigation(app().markup)).toMatch(/<span class="app-nav__indicator" aria-hidden="true"/);
    const view = app({
      activeView: 'history',
      navElement: { querySelector: (selector: string) => (selector === '[data-view="history"]' ? { offsetLeft: 100, offsetWidth: 80 } : null) },
    });
    view.read().updateIndicator();
    expect(view.read().indicator).toEqual({ left: 115, width: 50 });
  });

  test('keeps server controls in Engine Troubleshooting with diagnostics', async () => {
    let restarts = 0;
    const running = { status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'ready' } } as const;
    const { controller, dispose } = engine.create({ getServerSettings: async () => serverResponse() }, { serverState: running });
    try {
      expect(await controller.loadServerSettings()).toBeTrue();
      const page = settingsPage.render({}, { engine: controller });
      const engineSection = page.markup.slice(page.markup.indexOf('id="settings-engine"'), page.markup.indexOf('id="settings-app"'));
      const troubleshooting = engineSection.slice(engineSection.indexOf('id="troubleshooting-heading"'));
      expect(troubleshooting).toContain('aria-label="Restart managed speech server"');
      (globalThis as Record<string, unknown>).window = { murmurMain: { restartServer: async () => { restarts += 1; } } };
      await page.click('Restart managed speech server');
      expect(restarts).toBe(1);
    } finally {
      dispose();
    }
  });

  test('loads server logs once shown, follows new ones, and releases only its own listener', async () => {
    const line = { timestamp: 0, level: 'stdout', message: 'synthetic line' };
    const ipc = fakeIpc({ getServerLogs: async () => [line] });
    (globalThis as Record<string, unknown>).window = { murmurMain: ipc.api };
    const view = serverView.render();
    const teardown = view.mount();
    await settle();
    expect(view.read()).toMatchObject({ logs: [line], logsLoadState: 'ready' });
    teardown();
    // No settings write: packaged Eve always starts its speech service, so there is no switch for it.
    expect(ipc.calls).toEqual(['getServerLogs', 'onServerLog', 'off onServerLog']);

    let answer!: (logs: object[]) => void;
    const slow = fakeIpc({ getServerLogs: () => new Promise((resolve) => { answer = resolve; }) });
    (globalThis as Record<string, unknown>).window = { murmurMain: slow.api };
    const closed = serverView.render();
    closed.mount()();
    answer([line]);
    await settle();
    expect(closed.read()).toMatchObject({ logs: [], logsLoadState: 'loading' });
    expect(slow.calls).toEqual(['getServerLogs']);
  });
});
