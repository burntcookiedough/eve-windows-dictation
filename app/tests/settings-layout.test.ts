import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { createSettingsStore } from '../src/renderer/app/views/settings/settings-store.svelte';
import type { createVocabularyDraft } from '../src/renderer/app/views/settings/vocabulary-draft.svelte';
import { presetPatch, speechModelPresetsFromCatalog } from '../src/renderer/app/speech-model-presets';
import { HOTWORDS_WARNING_THRESHOLD } from '../src/shared/hotwords';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { loadEngineSettings } from './support/engine-settings-probe';
import { loadSettingsModule } from './support/settings-modules';
import { CATALOG, loadSettingsUi, serverResponse, styleRules, type SettingsUi } from './support/settings-ui';

// Settings components are server-rendered and acted on, with synthetic IPC and no DOM.
const COMPONENTS = {
  page: 'views/SettingsView.svelte',
  dictation: 'views/settings/DictationSettings.svelte',
  output: 'views/settings/OutputSettings.svelte',
  appSection: 'views/settings/AppSettings.svelte',
  vocabulary: 'views/settings/VocabularySheet.svelte',
  gpuCard: 'views/settings/GpuPackCard.svelte',
  bottomSheet: 'components/SettingsBottomSheet.svelte',
  dropdown: 'components/EveDropdown.svelte',
  toggle: 'components/Toggle.svelte',
  hotkeyModal: 'components/HotkeyCaptureModal.svelte',
};
const ui = {} as Record<keyof typeof COMPONENTS, SettingsUi>;
let engine: Awaited<ReturnType<typeof loadEngineSettings>>;
let modules: { createSettingsStore: typeof createSettingsStore; createVocabularyDraft: typeof createVocabularyDraft };
const unload: Array<() => void> = [];

beforeAll(async () => {
  for (const [name, path] of Object.entries(COMPONENTS)) {
    const loaded = await loadSettingsUi(path);
    ui[name as keyof typeof COMPONENTS] = loaded;
    unload.push(loaded.dispose);
  }
  const state = await Promise.all(['settings-store', 'vocabulary-draft'].map((name) => loadSettingsModule<object>(`${name}.svelte.ts`)));
  modules = Object.assign({}, ...state.map(({ module }) => module));
  engine = await loadEngineSettings();
  unload.push(...state.map(({ dispose }) => dispose), engine.unload);
});
afterAll(() => unload.forEach((dispose) => dispose()));

const globals = ['window', 'document', 'HTMLElement'] as const;
let previous: unknown[];
beforeEach(() => {
  previous = globals.map((name) => (globalThis as Record<string, unknown>)[name]);
});
afterEach(() => {
  globals.forEach((name, index) => { (globalThis as Record<string, unknown>)[name] = previous[index]; });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const running = { status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'ready' } };
const useIpc = (ipc: object) => { (globalThis as Record<string, unknown>).window = { murmurMain: ipc }; };

async function connected(ipc: object = {}) {
  const created = engine.create({ getServerSettings: async () => serverResponse(), ...ipc }, { serverState: running });
  expect(await created.controller.loadServerSettings()).toBeTrue();
  return created;
}

/** A key press that records what the handler did to it. */
function key(name: string, shiftKey = false) {
  const event = {
    key: name, shiftKey, prevented: false, stopped: false,
    preventDefault: () => { event.prevented = true; },
    stopPropagation: () => { event.stopped = true; },
  };
  return event;
}

describe('Settings layout', () => {
  test('keeps four sections on one scrolling page with compact divider rows', async () => {
    const { controller, dispose } = await connected();
    try {
      const { markup } = ui.page.render({}, { engine: controller });
      expect([...markup.matchAll(/<h2 id="settings-[a-z]+"[^>]*>([^<]*)<\/h2>/g)].map(([, title]) => title)).toEqual(['Dictation', 'Output', 'Engine', 'App']);
      expect(markup.match(/data-scroll-owner="[^"]*"/g)).toEqual(['data-scroll-owner="settings-page"']);
      expect(markup).toMatch(/<div data-primary-page="settings"[^>]*>\s*<div data-primary-page-scroll[^>]*data-scroll-owner="settings-page"[^>]*class="primary-page__scroll"/);
      expect(markup).not.toContain('overflow-y-auto');
    } finally {
      dispose();
    }

    expect(styleRules('app.css').declared('.primary-page__scroll')['overflow-y']).toBe('auto');
    expect(styleRules('views/settings/settings.css').rules.flatMap(({ declarations }) => [declarations.overflow, declarations['overflow-y']])).not.toContain('auto');
    const section = styleRules('components/SettingsSection.svelte');
    expect(section.declared('.settings-section')['margin-top']).toBe('26px');
    expect(section.declared('.settings-section-heading')).toMatchObject({ 'font-size': '10px', 'letter-spacing': '0.12em' });
    const row = styleRules('components/SettingsRow.svelte').declared('.settings-row');
    expect(row['min-height']).toBe('46px');
    expect(row['border-top']).toStartWith('1px solid var(--line');
  });

  test('keeps the Settings surface free of coloured blocks in every state', async () => {
    const { controller, dispose } = await connected();
    try {
      controller.updateEngineSetting('whisper_language', 'fr');
      const serverView = /<div data-server-view[\s\S]*data-server-section="logs"[\s\S]*?<\/section>/;
      // ServerView owns its own status colours and neutralises them in its stylesheet.
      const surface = [ui.page.render({}, { engine: controller }).markup.replace(serverView, '')];
      expect(surface[0]).not.toContain('data-server-view');
      useIpc({});
      surface.push(ui.vocabulary.render({
        open: true, draft: modules.createVocabularyDraft(modules.createSettingsStore()), hotwordsSupported: false, onClose: () => {},
      }).markup);
      for (const gpuState of [
        { status: 'missing' }, { status: 'ready', packId: 'synthetic' }, { status: 'downloading', receivedBytes: 1, totalBytes: 2 },
        { status: 'failed', code: 'pack_invalid' }, { status: 'failed', code: 'download_failed', retryable: true },
      ]) {
        surface.push(ui.gpuCard.render({
          gpuPack: { state: gpuState, actionError: 'Synthetic failure' },
          engine: { sharedServerState: running, gpuFallbackWarning: null },
        }).markup);
      }
      for (const markup of surface) expect(markup).not.toMatch(/rounded-xl|(?:bg|text|border|accent)-(?:emerald|sky|amber|red)-/);
    } finally {
      dispose();
    }
  });

  test('marks each segment with a dot that follows its pressed state in every theme', () => {
    const textOptions = { appendPeriod: false, spokenLineBreaks: false, appendSpace: false };
    for (const [values, pressed] of [
      [{ holdToTalk: true, appearance: 'dark', ...textOptions }, ['hold', 'dark']],
      [{ holdToTalk: false, appearance: 'light', ...textOptions, spokenLineBreaks: true }, ['toggle', 'line breaks', 'light']],
    ] as const) {
      const store = { values: { ...DEFAULT_SETTINGS, ...values } };
      const markup = [
        ui.dictation.render({ store, hotkeys: {} }),
        ui.output.render({ store, hotwordsSupported: true, onOpenVocabulary: () => {} }),
        ui.appSection.render({ store }),
      ].map((section) => section.markup).join('');
      const segments = [...markup.matchAll(/(<button[^>]*class="settings-segment[^>]*>)([^<]*)</g)];
      expect(segments).toHaveLength(7);
      expect(segments.filter(([, tag]) => tag!.includes('aria-pressed="true"')).map(([, , label]) => label)).toEqual([...pressed]);
      // The dot follows aria-pressed itself, so it cannot drift from what assistive technology hears.
      for (const [, tag] of segments) {
        expect(tag).toMatch(/aria-pressed="(?:true|false)"/);
        expect(/class="[^"]*\bselected\b/.test(tag!)).toBe(tag!.includes('aria-pressed="true"'));
      }
    }
    const { declared } = styleRules('views/settings/settings.css');
    const forced = '(forced-colors: active)';
    expect(declared('.settings-segment::before').border).toBe('1px solid currentColor');
    expect(declared('.settings-segment[aria-pressed="true"]::before').background).toBe('currentColor');
    expect(declared('.settings-segment::before', forced)['forced-color-adjust']).toBe('none');
    expect(declared('.settings-segment[aria-pressed="true"]::before', forced).background).toBe('Highlight');
  });
});

describe('Settings actions', () => {
  test('captures and resets each hotkey on its own', () => {
    const calls: string[] = [];
    const hotkeys = (changed: boolean) => ({
      hotkeyDisplayName: 'Quick chord',
      longHotkeyDisplayName: 'Long chord',
      isHotkeyChanged: changed,
      isLongHotkeyChanged: changed,
      openHotkeyCapture: (target: string) => calls.push(`capture ${target}`),
      resetHotkey: () => calls.push('reset quick'),
      resetLongHotkey: () => calls.push('reset long'),
    });
    const section = (changed: boolean) => ui.dictation.render({ store: { values: DEFAULT_SETTINGS }, hotkeys: hotkeys(changed) });

    const unchanged = section(false);
    expect(unchanged.button('Reset quick hotkey to Ctrl+Win')).toBeUndefined();
    expect(unchanged.button('Reset long hotkey to Ctrl+Shift+Win')).toBeUndefined();

    const changed = section(true);
    for (const name of ['Quick chord', 'Long chord', 'Reset quick hotkey to Ctrl+Win', 'Reset long hotkey to Ctrl+Shift+Win']) changed.click(name);
    expect(calls).toEqual(['capture quick', 'capture long', 'reset quick', 'reset long']);
  });

  test('every activation, microphone, output and app control saves its setting', async () => {
    const writes: Array<[string, unknown]> = [];
    const { controller, dispose } = await connected({ updateSetting: async (name: string, value: unknown) => { writes.push([name, value]); } });
    try {
      const view = ui.page.render({}, { engine: controller });
      async function saved(act: () => unknown): Promise<unknown> {
        act();
        await settle();
        return writes.splice(0);
      }
      for (const [button, name, value] of [
        ['hold', 'holdToTalk', true],
        ['toggle', 'holdToTalk', false],
        ['Add final period', 'appendPeriod', !DEFAULT_SETTINGS.appendPeriod],
        ['Spoken line breaks', 'spokenLineBreaks', !DEFAULT_SETTINGS.spokenLineBreaks],
        ['Add trailing space', 'appendSpace', !DEFAULT_SETTINGS.appendSpace],
        ['Open at login', 'launchOnBoot', !DEFAULT_SETTINGS.launchOnBoot],
        ['Start in tray', 'startMinimized', !DEFAULT_SETTINGS.startMinimized],
        ['dark', 'appearance', 'dark'],
        ['light', 'appearance', 'light'],
      ] as const) {
        expect(await saved(() => view.click(button))).toEqual([[name, value]]);
      }
      for (const [name, shown] of [['Add final period', 'final period'], ['Spoken line breaks', 'line breaks'], ['Add trailing space', 'space']]) {
        expect(view.markup).toMatch(new RegExp(`aria-label="${name}"[^>]*>${shown}</button>`));
      }

      expect(await saved(() => view.choose('Input device', 'default'))).toEqual([['selectedDeviceId', 'default']]);
      const delivery = view.dropdown('Delivery').options;
      expect(delivery.map(({ value, label }) => [value, label])).toEqual([
        ['paste_keep_clipboard', 'Paste and keep my clipboard'],
        ['paste_leave_text', 'Paste and leave text on clipboard'],
        ['copy_only', 'Copy only'],
        ['history_only', "Don't copy (History only)"],
      ]);
      for (const { value } of delivery) {
        expect(await saved(() => view.choose('Delivery', value))).toEqual([['delivery', value]]);
      }
    } finally {
      dispose();
    }
  });

  test('keeps the microphone choice locked until devices are listed', () => {
    const writes: unknown[] = [];
    const section = ui.dictation.render(
      { store: { values: DEFAULT_SETTINGS, updateSetting: (...write: unknown[]) => writes.push(write) }, hotkeys: {} },
      { devicesLoading: true },
    );
    expect(section.button('Input device')!.disabled).toBeTrue();
    section.choose('Input device', 'default');
    expect(writes).toEqual([]);
  });

  test('offers no retired mode, paste or model controls', async () => {
    const { controller, dispose } = await connected();
    try {
      const view = ui.page.render({}, { engine: controller });
      expect(view.markup).not.toMatch(/Clean Prompt|Codex Prompt|Message Rewrite|Command Mode|Paste method|Auto.?copy|Auto-start server|Raw compatibility model/i);
      // Only the model sheet picks a model.
      expect([...view.markup.matchAll(/role="combobox" aria-label="([^"]*)"/g)].map(([, label]) => label))
        .toEqual(['Input device', 'Delivery', 'Language hint', 'Whisper device', 'Precision']);
    } finally {
      dispose();
    }
    for (const retired of ['dictationMode', 'autoCopy', 'restoreClipboardAfterPaste', 'pasteMethod', 'serverAutoStart']) {
      expect(Object.keys(DEFAULT_SETTINGS)).not.toContain(retired);
    }
  });

  test('replays the intro on request, and does nothing without a handler', () => {
    let replays = 0;
    ui.page.render({ onReplayIntro: () => { replays += 1; } }).click('replay intro');
    expect(replays).toBe(1);
    expect(() => ui.page.render().click('replay intro')).not.toThrow();
  });
});

describe('vocabulary sheet', () => {
  test('opens from its row and imports, exports and enables the draft', async () => {
    const exported: string[] = [];
    const { controller, dispose } = await connected();
    try {
      const view = ui.page.render({}, { engine: controller });
      expect(globalThis.eveUi.activeSheet!()).toBeNull();
      view.click(/^(?:off|\d+ terms) ›$/);
      expect(globalThis.eveUi.activeSheet!()).toBe('vocabulary');
    } finally {
      dispose();
    }

    useIpc({
      importHotwordsFromFile: async () => 'alpha,beta',
      exportHotwordsToFile: async (value: string) => { exported.push(value); return true; },
    });
    const draft = modules.createVocabularyDraft(modules.createSettingsStore());
    const sheet = (hotwordsSupported: boolean) => ui.vocabulary.render({ open: true, draft, hotwordsSupported, onClose: () => {} });

    const supported = sheet(true);
    await supported.click('import');
    expect(draft.count).toBe(2);
    supported.click('export');
    await settle();
    expect(exported).toEqual([draft.text]);
    supported.click('Use vocabulary');
    expect(draft.enabled).toBeTrue();

    const unsupported = sheet(false);
    for (const name of ['import', 'export', 'Use vocabulary']) expect(unsupported.button(name)!.disabled).toBeTrue();
    expect(unsupported.markup).toMatch(/<textarea[^>]*\sdisabled\b/);
  });

  test('describes the editor and warns only about a long list', () => {
    const draft = modules.createVocabularyDraft(modules.createSettingsStore());
    const sheet = (terms: number) => {
      draft.updateHotwordsCsl(Array.from({ length: terms }, (_, index) => `term${index}`).join('\n'));
      return ui.vocabulary.render({ open: true, draft, hotwordsSupported: true, onClose: () => {} }).markup;
    };
    const warning = 'Recognition quality may degrade with a long list.';

    const markup = sheet(HOTWORDS_WARNING_THRESHOLD);
    expect(markup).not.toContain(warning);
    expect(sheet(HOTWORDS_WARNING_THRESHOLD + 1)).toContain(warning);
    const editor = markup.match(/<textarea[^>]*>/)![0];
    expect(editor).toContain('placeholder="One term per line"');
    const describedBy = editor.match(/aria-describedby="([^"]*)"/)![1]!.split(' ');
    expect(describedBy).toEqual(['settings-vocabulary-help', 'settings-vocabulary-count']);
    for (const id of describedBy) expect(markup).toContain(`<p id="${id}"`);
  });
});

describe('sheets and keyboard controls', () => {
  test('the speech model row opens the sheet, and Use applies the chosen preset', async () => {
    const [, large] = speechModelPresetsFromCatalog(CATALOG);
    const sent: unknown[] = [];
    const { controller, dispose } = await connected({
      updateServerSettings: async (patch: unknown) => { sent.push(patch); return serverResponse(patch as Record<string, unknown>); },
    });
    try {
      const view = ui.page.render({}, { engine: controller, sheetDraft: large!.id });
      expect(view.markup.match(/<div class="sheet-layer[^>]*>/g)!.every((layer) => /\sinert\b/.test(layer))).toBeTrue();
      view.click(`${controller.speechModelSummary}›`);
      expect(globalThis.eveUi.activeSheet!()).toBe('model');
      view.click('use model');
      await settle();
      expect(sent).toEqual([presetPatch(large!)]);
      expect(globalThis.eveUi.activeSheet!()).toBeNull();
    } finally {
      dispose();
    }
  });

  test('the page opens only the sheet it has chosen', async () => {
    const { controller, dispose } = await connected();
    try {
      for (const [openSheet, titles] of [
        [null, []],
        ['model', ['Speech model']],
        ['vocabulary', ['Vocabulary']],
        ['removeGpuPack', ['Remove GPU support?']],
        ['removeModels', ['Remove downloaded models?']],
      ] as const) {
        const layers = ui.page.render({}, { engine: controller, openSheet }).markup.split(/(?=<div class="sheet-layer)/).slice(1);
        expect(layers).toHaveLength(4);
        expect(layers.filter((layer) => !/^<div[^>]*\sinert\b/.test(layer)).map((layer) => layer.match(/<h2[^>]*>([^<]*)<\/h2>/)![1]))
          .toEqual([...titles]);
      }
    } finally {
      dispose();
    }
  });

  const sheetProps = (onClose: () => void, open = true) => ({ open, title: 'Synthetic sheet', onClose, children: () => {} });

  test('is a modal dialog only while open', () => {
    const open = ui.bottomSheet.render(sheetProps(() => {})).markup;
    expect(open).toMatch(/role="dialog" aria-modal="true"/);
    expect(open).not.toMatch(/\sinert\b/);
    const closed = ui.bottomSheet.render(sheetProps(() => {}, false)).markup;
    expect(closed).toMatch(/aria-hidden="true" inert\b/);
    expect(closed).toMatch(/role="dialog" aria-modal="false"/);
  });

  test('closes on Escape and keeps Tab among the controls a user can reach', () => {
    let closed = 0;
    const sheet = ui.bottomSheet.render(sheetProps(() => { closed += 1; }));
    const focused: string[] = [];
    const control = (name: string, { visible = true, within = '' } = {}) => ({
      focus: () => focused.push(name),
      getClientRects: () => (visible ? [{}] : []),
      closest: (selector: string) => (selector.split(', ').includes(within) ? {} : null),
    });
    const [first, last] = [control('first'), control('last')];
    // Unreachable ones sit outside the first and last, where counting one would move the wrap.
    let controls = [
      control('unrendered', { visible: false }), control('hidden', { within: '[hidden]' }), first,
      last, control('inert', { within: '[inert]' }), control('unannounced', { within: '[aria-hidden="true"]' }),
    ];
    globalThis.eveUi.sheet!.attach({ focus: () => focused.push('panel'), closest: () => null, querySelectorAll: () => controls });
    function press(name: string, active: object | null, shiftKey = false) {
      (globalThis as Record<string, unknown>).document = { activeElement: active };
      const event = key(name, shiftKey);
      sheet.keydown('role="dialog"', event);
      return event;
    }

    expect(press('Tab', last).prevented).toBeTrue();
    expect(press('Tab', first, true).prevented).toBeTrue();
    expect(press('Tab', first).prevented).toBeFalse();
    expect(focused.splice(0)).toEqual(['first', 'last']);
    controls = [];
    expect(press('Tab', null).prevented).toBeTrue();
    expect(focused).toEqual(['panel']);

    const escape = press('Escape', null);
    expect([closed, escape.prevented, escape.stopped]).toEqual([1, true, true]);
    globalThis.eveUi.sheet!.setOpen(false);
    press('Escape', null);
    expect(closed).toBe(1);
  });

  test('a quick close and reopen never restores focus from the earlier opening', async () => {
    const focused: string[] = [];
    class Element {
      isConnected = true;
      constructor(readonly name: string) {}
      focus() { focused.push(this.name); }
    }
    ui.bottomSheet.render(sheetProps(() => {}, false));
    const sheet = globalThis.eveUi.sheet!;
    const [effect] = globalThis.eveUi.effects;
    (globalThis as Record<string, unknown>).HTMLElement = Element;
    for (const opener of [new Element('first opener'), new Element('second opener')]) {
      (globalThis as Record<string, unknown>).document = { activeElement: opener };
      for (const open of [true, false]) {
        sheet.setOpen(open);
        effect!();
      }
    }
    await settle();
    expect(focused).toEqual(['second opener']);
  });

  test('a dropdown takes Escape only while its list is open', () => {
    const view = ui.dropdown.render({ label: 'Synthetic', value: 'a', options: [{ value: 'a', label: 'A' }], onchange: () => {} });
    expect(view.markup).toContain('data-eve-dropdown');
    const trigger = (name: string) => {
      const event = key(name);
      view.keydown('aria-label="Synthetic"', event);
      return event;
    };
    // Closed, Escape must reach the sheet around it; open, it must close only the list.
    expect([trigger('Escape').prevented, trigger('Escape').stopped]).toEqual([false, false]);
    trigger('ArrowDown');
    const escape = trigger('Escape');
    expect([escape.prevented, escape.stopped]).toEqual([true, true]);
    expect(trigger('Escape').stopped).toBeFalse();

    expect(view.markup).not.toContain('sky-');
    expect(JSON.stringify(styleRules('components/EveDropdown.svelte').rules)).not.toContain('sky-');
  });

  test('switches announce their state and keep a usable hit target', () => {
    for (const enabled of [true, false]) {
      const changes: boolean[] = [];
      const view = ui.toggle.render({ enabled, label: 'Synthetic switch', onchange: (value: boolean) => changes.push(value) });
      expect(view.markup).toContain(`role="switch" aria-checked="${enabled}" aria-label="Synthetic switch"`);
      view.click('Synthetic switch');
      expect(changes).toEqual([!enabled]);
    }
    const { declared } = styleRules('components/Toggle.svelte');
    expect(declared('.settings-switch')).toMatchObject({ width: '40px', height: '40px' });
    expect(declared('.settings-switch::before')).toMatchObject({ width: '30px', height: '16px' });
    expect(declared('.settings-switch-knob', '(prefers-reduced-motion: reduce)')['transition-duration']).toBe('1ms');
  });

  test('a cancelled hotkey capture ignores a chord that arrives late', async () => {
    let finish!: (result: object) => void;
    const events: string[] = [];
    useIpc({
      startHotkeyCapture: () => new Promise((resolve) => { finish = resolve; }),
      cancelHotkeyCapture: async () => { events.push('stop capture'); },
    });
    (globalThis as Record<string, unknown>).HTMLElement = class {};
    (globalThis as Record<string, unknown>).document = { activeElement: null };
    const render = (isOpen: boolean) => ui.hotkeyModal.render({
      isOpen, onCapture: () => events.push('captured'), onCancel: () => events.push('cancelled'),
    });
    expect(render(false).markup).not.toContain('role="dialog"');

    const modal = render(true);
    expect(modal.markup).toMatch(/<div class="hotkey-capture-layer[^>]*>[\s\S]*role="dialog" aria-modal="true"/);
    globalThis.eveUi.effects[0]!();
    modal.click('Cancel');
    finish({ hotkey: DEFAULT_SETTINGS.hotkey, displayName: 'Late chord' });
    await settle();
    expect(events).toEqual(['stop capture', 'cancelled']);

    const { declared } = styleRules('components/HotkeyCaptureModal.svelte');
    expect(declared('.hotkey-capture-indicator span', '(prefers-reduced-motion: reduce)').animation).toBe('none');
  });
});

describe('engine disclosures', () => {
  test('keeps GPU support in view, with compatibility and server controls inside disclosures', async () => {
    const { controller, dispose } = await connected();
    try {
      const { markup, dropdown } = ui.page.render({}, { engine: controller });
      expect(dropdown('Language hint').options.map(({ label }) => label)).toEqual(['Auto detect', 'French (fr)']);
      const inEngine = markup.slice(markup.indexOf('id="settings-engine"'), markup.indexOf('id="settings-app"'));
      const [primary, advanced, troubleshooting, ...rest] = inEngine.split(/(?=<details data-settings-group)/);
      expect(rest).toEqual([]);
      expect(primary).toContain('data-gpu-pack-status');
      expect(advanced).toContain('id="advanced-settings-heading"');
      expect(advanced).toContain('id="compatibility-controls"');
      expect(advanced).toContain('aria-label="Language hint"');
      expect(troubleshooting).toContain('id="troubleshooting-heading"');
      for (const internal of ['aria-label="Whisper device"', 'aria-label="Precision"', 'data-server-diagnostics', 'data-server-view', 'data-server-logs-toggle']) {
        expect(troubleshooting).toContain(internal);
      }
    } finally {
      dispose();
    }
  });
});
