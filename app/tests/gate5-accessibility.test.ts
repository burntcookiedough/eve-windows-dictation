import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import * as url from 'node:url';
import * as constants from '../src/shared/constants';
import { fitMainWindowBounds } from '../src/main/windows/main-window-bounds';
import { calculateOverlayBounds } from '../src/main/windows/overlay-bounds';
import { condenseWarning } from '../src/renderer/overlay/pill-view';
import { probeComponent, type Probe } from './support/component-probe';
import { loadWithFakes } from './support/load-with-fakes';
import { styleRules, textOf } from './support/settings-ui';

// The switch's semantics and target size live in settings-layout.test.ts.
let titleBar: Probe;
let hotkeyModal: Probe;
let overlayView: Probe;

beforeAll(async () => {
  titleBar = await probeComponent('app/components/TitleBar.svelte');
  hotkeyModal = await probeComponent('app/components/HotkeyCaptureModal.svelte', {
    state: ['isOpen', 'dialogRef', 'cancelButton'],
  });
  overlayView = await probeComponent('overlay/App.svelte', {
    state: ['recordingState', 'warningMessage', 'busy', 'wordCount'],
  });
});
afterAll(() => [titleBar, hotkeyModal, overlayView].forEach((probe) => probe?.dispose()));

const globals = ['window', 'document', 'HTMLElement'] as const;
const previous = globals.map((name) => (globalThis as Record<string, unknown>)[name]);
afterEach(() => {
  globals.forEach((name, index) => { (globalThis as Record<string, unknown>)[name] = previous[index]; });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

type FakeWindow = { options: Record<string, any>; calls: unknown[][] };

/** A `BrowserWindow` that records its options and every method call. */
function fakeElectron() {
  const windows: FakeWindow[] = [];
  class BrowserWindow {
    constructor(options: Record<string, unknown>) {
      const target: Record<string, unknown> = {
        options, calls: [] as unknown[][],
        webContents: { setWindowOpenHandler: () => {} },
        isDestroyed: () => false, isMinimized: () => false, getBounds: () => ({ x: 0, y: 0, width: 400, height: 700 }),
      };
      const proxy = new Proxy(target, {
        get: (object, name: string) => name in object || name === 'then'
          ? object[name]
          : (...args: unknown[]) => { (object.calls as unknown[][]).push([name, ...args]); return Promise.resolve(); },
      });
      windows.push(proxy as unknown as FakeWindow);
      return proxy as BrowserWindow;
    }
  }
  const display = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const electron = {
    BrowserWindow,
    app: { isPackaged: true, on: () => {}, quit: () => {} },
    screen: { getAllDisplays: () => [display], getPrimaryDisplay: () => display, on: () => {}, off: () => {} },
    shell: {},
  };
  return { electron, windows };
}

function loadOverlayWindow() {
  const { electron, windows } = fakeElectron();
  const events: string[] = [];
  let guard: (() => void) | null = null;
  const module = loadWithFakes<typeof import('../src/main/windows/overlay')>('src/main/windows/overlay.ts', {
    electron, path, url,
    '../../shared/constants.js': constants,
    '../lib/logger.js': { createLogger: () => ({ debug: () => {} }) },
    './overlay-bounds.js': { calculateOverlayBounds },
  }, {
    process: { env: {} },
    setInterval: (run: () => void) => { guard = run; events.push('guard on'); return 1; },
    clearInterval: () => { guard = null; events.push('guard off'); },
  });
  return { module, windows, events, guard: () => guard };
}

describe('Gate 5 accessibility contracts', () => {
  test('uses native Windows caption controls and preserves drag regions', async () => {
    const { electron, windows } = fakeElectron();
    const { createMainWindow } = loadWithFakes<typeof import('../src/main/windows/main')>('src/main/windows/main.ts', {
      electron, path, url,
      './main-window-open.js': { handleMainWindowOpen: () => ({ action: 'deny' }) },
      '../services/settings.js': { getSettings: () => ({ appearance: 'dark' }), getMainWindowBounds: () => undefined, setMainWindowBounds: () => {} },
      '../services/app-icon.js': { getEveIcon: () => 'icon' },
      '../services/clipboard.js': { resumeClipboardPaste: () => {}, suspendClipboardPaste: () => {} },
      './main-window-bounds.js': { fitMainWindowBounds },
    }, { process: { env: {} } });
    await createMainWindow();

    const [{ options }] = windows as [FakeWindow];
    // A hidden title bar with an overlay keeps Windows' own caption buttons; `frame: false` would drop them.
    expect(options.titleBarStyle).toBe('hidden');
    expect(options.titleBarOverlay).toMatchObject({ height: 40 });
    expect(options.frame).not.toBe(false);

    const rendered = titleBar.render();
    expect(rendered.markup).toMatch(/<header class="app-titlebar"/);
    // No hand-drawn minimize, maximize or close beside the native ones.
    expect(rendered.markup).not.toMatch(/<button|data-click/);
    expect(styleRules('app.css').declared('.app-titlebar')['-webkit-app-region']).toBe('drag');
  });

  test('provides visible focus, forced-colors, reduced motion, and transparency fallbacks', () => {
    const app = styleRules('app.css');
    for (const control of ['button', 'a', 'input', 'textarea', 'select', '[tabindex]']) {
      expect(app.declared(`${control}:focus-visible`).outline).toBe('1px solid var(--fg2)');
    }
    const forced = '(forced-colors: active)';
    expect(app.declared(':focus-visible', forced).outline).toContain('2px solid Highlight');
    expect(app.declared('[role="switch"]', forced).border).toBe('1px solid ButtonText');
    expect(app.declared('body', '(prefers-reduced-transparency: reduce)').background).toBe('var(--bg)');

    const overlay = styleRules('../overlay/app.css');
    expect(overlay.declared('*', forced)['forced-color-adjust']).toBe('auto');
    expect(overlay.declared('.eve-pill', '(prefers-reduced-transparency: reduce)').background).toContain('#000');
    for (const sheet of [app, overlay]) {
      const still = sheet.declared('*', '(prefers-reduced-motion: reduce)');
      expect(still['animation-duration']).toMatch(/^0?\.01ms !important$/);
      expect(still['transition-duration']).toMatch(/^0?\.01ms !important$/);
      expect(still['animation-iteration-count']).toBe('1 !important');
    }
  });
});

describe('hotkey capture dialog', () => {
  class Element {
    isConnected = true;
    constructor(readonly name: string, private readonly focused: string[]) {}
    focus() { this.focused.push(this.name); }
  }

  function open() {
    const focused: string[] = [];
    const events: string[] = [];
    const captures: Array<{ resolve: (result: object) => void; reject: (error: Error) => void }> = [];
    (globalThis as Record<string, unknown>).window = {
      murmurMain: {
        startHotkeyCapture: () => new Promise((resolve, reject) => { captures.push({ resolve, reject }); }),
        cancelHotkeyCapture: async () => { events.push('stop capture'); },
      },
    };
    (globalThis as Record<string, unknown>).HTMLElement = Element;
    const opener = new Element('opener', focused);
    (globalThis as Record<string, unknown>).document = { activeElement: opener };
    const modal = hotkeyModal.render({
      isOpen: true,
      onCapture: (_hotkey: unknown, name: string) => events.push(`captured ${name}`),
      onCancel: () => events.push('cancelled'),
    });
    const [effect] = modal.effects;
    modal.write({ cancelButton: new Element('cancel button', focused) });
    effect!();
    const setOpen = (isOpen: boolean) => { modal.write({ isOpen }); effect!(); };
    return { modal, setOpen, opener, focused, events, captures };
  }

  const key = (name: string, shiftKey = false) => {
    const event = { key: name, shiftKey, prevented: false, preventDefault: () => { event.prevented = true; } };
    return event;
  };

  test('moves focus in, then returns it to an opener that is still on the page', async () => {
    const { setOpen, opener, focused } = open();
    await settle();
    expect(focused.splice(0)).toEqual(['cancel button']);
    setOpen(false);
    await settle();
    expect(focused.splice(0)).toEqual(['opener']);

    setOpen(true);
    setOpen(false);
    opener.isConnected = false;
    await settle();
    expect(focused).not.toContain('opener');
  });

  test('closes on Escape and keeps Tab inside the dialog', () => {
    const { modal, events, focused } = open();
    const [first, last] = [new Element('first', focused), new Element('last', focused)];
    let controls = [first, last];
    modal.write({ dialogRef: { querySelectorAll: () => controls, focus: () => focused.push('dialog') } });
    const press = (name: string, active: object | null, shiftKey = false) => {
      (globalThis as Record<string, unknown>).document = { activeElement: active };
      const event = key(name, shiftKey);
      modal.windowKeydown(event);
      return event.prevented;
    };

    expect(press('Tab', last)).toBeTrue();
    expect(press('Tab', first, true)).toBeTrue();
    expect(press('Tab', first)).toBeFalse();
    expect(press('Tab', last, true)).toBeFalse();
    expect(focused.splice(0)).toEqual(['first', 'last']);
    controls = [];
    expect(press('Tab', null)).toBeTrue();
    expect(focused).toEqual(['dialog']);

    expect(events).toEqual([]);
    expect(press('Escape', null)).toBeTrue();
    expect(events).toEqual(['stop capture', 'cancelled']);
  });

  test('ignores stale hotkey capture callbacks across cancel and reopen', async () => {
    for (const outcome of ['chord', 'failure'] as const) {
      const { modal, setOpen, events, captures } = open();
      modal.click('Cancel');
      setOpen(false);
      setOpen(true);
      expect(captures).toHaveLength(2);
      events.length = 0;

      if (outcome === 'chord') captures[0]!.resolve({ displayName: 'Stale chord' });
      else captures[0]!.reject(new Error('synthetic stale failure'));
      await settle();
      expect(events).toEqual([]);
      // The newer capture is still the running one, so nothing starts a third.
      setOpen(true);
      expect(captures).toHaveLength(2);

      captures[1]!.resolve({ displayName: 'New chord' });
      await settle();
      expect(events).toEqual(['captured New chord']);
    }
  });
});

describe('recording overlay', () => {
  /** The pill's hidden-from-assistive-technology half, and what is spoken instead. */
  function overlay(seed: Record<string, unknown>) {
    const { markup } = overlayView.render({}, seed);
    const split = markup.indexOf('<div role="status"');
    expect(split).toBeGreaterThan(0);
    const [visual, status] = [markup.slice(0, split), markup.slice(split)];
    expect(visual).toMatch(/^(?:<!--[^>]*-->)*<div class="[^"]*pointer-events-none[^"]*" aria-hidden="true">/);
    expect(status).toMatch(/^<div role="status" aria-live="polite" aria-atomic="true" class="sr-only">/);
    return { markup, visual, spoken: textOf(status) };
  }

  test('keeps the overlay click-through, non-focusable, and noninteractive', async () => {
    const { module, windows } = loadOverlayWindow();
    await module.createOverlayWindow();
    const [{ options, calls }] = windows as [FakeWindow];
    expect(options).toMatchObject({ focusable: false, show: false, skipTaskbar: true });
    expect(calls).toContainEqual(['setIgnoreMouseEvents', true]);

    for (const recordingState of ['idle', 'listening', 'processing', 'success', 'error']) {
      expect(overlay({ recordingState }).markup).not.toMatch(/<(?:button|a|input|select|textarea)\b|tabindex=|data-(?:click|keydown)/);
    }
  });

  test('keeps every overlay message inside the pill, with no transcript surface', () => {
    const emit: Record<string, (payload: object) => void> = {};
    (globalThis as Record<string, unknown>).window = {
      murmur: new Proxy({}, {
        get: (_target, name: string) => (callback: (payload: object) => void) => { emit[name] = callback; return () => {}; },
      }),
    };
    const live = overlayView.render();
    const teardown = live.mount();
    try {
      emit.onRecordingState!({ state: 'listening', isRecording: true });
      emit.onWarning!({ code: 'synthetic', message: 'Synthetic warning' });
      emit.onTranscription!({ type: 'partial', text: 'synthetic spoken words' });
      emit.onTranscription!({ type: 'final', text: 'synthetic spoken words' });
      const heard = live.read();
      expect(heard).toMatchObject({ recordingState: 'listening', warningMessage: condenseWarning('synthetic', 'Synthetic warning'), wordCount: 3 });

      const warned = overlay(heard);
      expect(warned.visual.match(/Synthetic warning/g)).toHaveLength(1);
      expect(warned.visual).toMatch(/<p class="label[^"]*">(?:<!--[^>]*-->)*Synthetic warning/);
      const done = overlay({ ...heard, recordingState: 'success' });
      expect(textOf(done.visual)).toContain('3 words');
      for (const { markup } of [warned, done]) expect(markup).not.toContain('synthetic spoken words');
    } finally {
      teardown();
    }

    const pill = styleRules('../overlay/components/Pill.svelte');
    expect(pill.declared('.label')).toMatchObject({ 'text-overflow': 'ellipsis', overflow: 'hidden' });
    expect(pill.declared('.eve-pill', '(forced-colors: active)')['border-color']).toBe('CanvasText');
    expect(pill.declared('.lobe', '(forced-colors: active)').background).toContain('CanvasText');
    expect(pill.declared('.lobe', '(prefers-reduced-motion: reduce)').transform).toContain('none');
  });

  test('exposes Busy and delivery status outside the decorative pill to assistive technology', () => {
    expect(overlay({ recordingState: 'processing', busy: true }).spoken).toBe('Busy');
    expect(overlay({ recordingState: 'success', wordCount: 2 }).spoken).toBe('2 words');
    expect(overlay({ recordingState: 'error' }).spoken).toBe('Failed');
    // The running timer would announce every second.
    for (const recordingState of ['idle', 'listening', 'transcribing']) expect(overlay({ recordingState }).spoken).toBe('');
  });

  test('keeps the overlay at the top of the window stack while it shows', async () => {
    const { module, windows, events, guard } = loadOverlayWindow();
    const window = await module.createOverlayWindow();
    const { calls } = windows[0]!;
    const raised = () => calls.splice(0).filter(([name]) => name !== 'showInactive');

    calls.length = 0;
    module.showOverlay(window);
    expect(raised()).toEqual([['setAlwaysOnTop', false], ['setAlwaysOnTop', true, 'screen-saver'], ['moveTop']]);
    guard()!();
    expect(raised()).toEqual([['setAlwaysOnTop', true, 'screen-saver'], ['moveTop']]);

    events.length = 0;
    (windows[0] as unknown as { hide: () => void }).hide = () => events.push('hide');
    module.hideOverlay(window);
    expect(events).toEqual(['guard off', 'hide']);
    expect(guard()).toBeNull();
  });
});
