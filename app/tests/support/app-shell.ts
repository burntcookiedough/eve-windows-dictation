import { fakeIpc, probeComponent } from './component-probe';

const CHILDREN = [
  'TitleBar', 'Toasts', 'ModelProgressBanner', 'ReleaseUpdateNotice', 'LaunchIntro',
  'HistoryView', 'InsightsView', 'SettingsView', 'HomeView', 'SetupView',
];

/** `App.svelte` with its pages stubbed, as a packaged build without Lab. */
export const probeAppShell = () => probeComponent('app/App.svelte', {
  state: ['activeView', 'introVisible', 'navElement', 'indicator'],
  expose: ['handleGlobalShortcut', 'updateIndicator'],
  stubs: CHILDREN,
  replace: [['__EVE_DEV_LAB__ ?', 'false ?']],
});

class FakeElement {
  isContentEditable = false;
  closest(_selector: string): object | null { return null; }
}

/** An element a menu, dialog or listbox query returns; hidden ones have no size. */
export const overlayElement = ({ width = 100, height = 100, display = 'block', visibility = 'visible' } = {}) =>
  Object.assign(new FakeElement(), { style: { display, visibility }, getBoundingClientRect: () => ({ width, height }) });

export const editableElement = (selectorHit: string) =>
  Object.assign(new FakeElement(), { closest: (selector: string) => (selector.split(', ').includes(selectorHit) ? {} : null) });

/** The globals the shell's handlers read. `restore` puts the previous ones back. */
export function useShellDom(ipc = fakeIpc()) {
  const globals = globalThis as Record<string, unknown>;
  const names = ['window', 'document', 'HTMLElement', 'requestAnimationFrame', 'ResizeObserver'];
  const previous = names.map((name) => globals[name]);
  const open: object[] = [];
  const listeners: Array<{ type: string; listener: unknown; options: unknown }> = [];
  Object.assign(globals, {
    window: {
      murmurMain: ipc.api,
      getComputedStyle: (element: { style: object }) => element.style,
      addEventListener: (type: string, listener: unknown, options?: unknown) => { listeners.push({ type, listener, options }); },
      removeEventListener: (type: string, listener: unknown) => {
        const found = listeners.findIndex((entry) => entry.type === type && entry.listener === listener);
        if (found >= 0) listeners.splice(found, 1);
      },
    },
    document: { querySelectorAll: () => open },
    HTMLElement: FakeElement,
    requestAnimationFrame: () => 0,
    ResizeObserver: class { observe() {} disconnect() {} },
  });
  return {
    /** Elements the shell finds when it looks for an open menu or dialog. */
    open,
    listeners,
    restore: () => names.forEach((name, index) => { globals[name] = previous[index]; }),
  };
}

export function keyPress(key: string, overrides: Record<string, unknown> = {}) {
  const event = {
    key, defaultPrevented: false, repeat: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
    target: null, prevented: false,
    preventDefault: () => { event.prevented = true; },
    ...overrides,
  };
  return event;
}
