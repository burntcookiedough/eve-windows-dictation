import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { speechModelPresetsFromCatalog } from '../src/renderer/app/speech-model-presets';
import type { EngineStatus, ModelDownloadState } from '../src/shared/types';
import { loadEngineSettings } from './support/engine-settings-probe';
import { CATALOG, componentStyles, loadSettingsUi, serverResponse, textOf, type SettingsUi } from './support/settings-ui';

const PRESETS = speechModelPresetsFromCatalog(CATALOG);
const [turbo, large, small] = [PRESETS[0]!, PRESETS[1]!, PRESETS[2]!];
const running = { status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'ready' } };

let page: SettingsUi;
let section: SettingsUi;
let chooser: SettingsUi;
let sheet: SettingsUi;
let engine: Awaited<ReturnType<typeof loadEngineSettings>>;

beforeAll(async () => {
  [page, section, chooser, sheet] = await Promise.all([
    'views/SettingsView.svelte',
    'views/settings/EngineSettings.svelte',
    'components/SpeechModelChooser.svelte',
    'components/SpeechModelSelectionSheet.svelte',
  ].map(loadSettingsUi)) as [SettingsUi, SettingsUi, SettingsUi, SettingsUi];
  engine = await loadEngineSettings();
});
afterAll(() => {
  for (const loaded of [page, section, chooser, sheet]) loaded?.dispose();
  engine?.unload();
});

async function connected(ipc: object = {}, serverState: object = running, response = serverResponse()) {
  const created = engine.create({ getServerSettings: async () => response, ...ipc }, { serverState });
  expect(await created.controller.loadServerSettings()).toBeTrue();
  return created;
}

const engineSection = (controller: object) => section.render({
  engine: controller,
  store: { values: {} },
  gpuPack: { state: null },
  downloadedModels: { operating: false, message: '', offerDownload: false },
});

const rowNames = (markup: string) => [...markup.matchAll(/data-settings-row[^>]*role="group" aria-label="([^"]*)"/g)].map(([, name]) => name!);

describe('Settings engine and speech controls', () => {
  test('shows the four approved groups with the model and server in Engine', async () => {
    const { controller, dispose } = await connected();
    try {
      const { markup } = page.render({}, { engine: controller });
      expect(markup).toMatch(/<header class="settings-page-header[^>]*>\s*<h1[^>]*>Settings<\/h1>/);
      expect([...markup.matchAll(/<h2 id="settings-[a-z]+"[^>]*>([^<]*)<\/h2>/g)].map(([, title]) => title)).toEqual(['Dictation', 'Output', 'Engine', 'App']);

      const inEngine = markup.slice(markup.indexOf('id="settings-engine"'), markup.indexOf('id="settings-app"'));
      expect(rowNames(inEngine)).toContain('Speech model. Choose and prepare a speech model.');
      expect(rowNames(inEngine)).toContain('Server. running · model ready');
      expect(textOf(inEngine.match(/<div class="settings-server-inline[\s\S]*?<\/div>/)![0])).toBe('running · model ready restart');
      expect(rowNames(markup).filter((name) => /^(Paste method|Auto-start server)\b/.test(name))).toEqual([]);
      expect(markup).not.toContain('Loading saved settings');
    } finally {
      dispose();
    }
  });

  test('announces loading, without any controls, until saved settings are read', () => {
    const { markup } = page.render({}, { loaded: false });
    expect(markup).toMatch(/<div class="settings-loading[^"]*" role="status">Loading saved settings…<\/div>/);
    expect(markup).not.toContain('id="settings-engine"');
    expect(markup.match(/class="settings-loading[^"]*"/)![0]).not.toContain('rounded');
  });

  test('restarts only a running managed speech server', () => {
    for (const [serverState, restarts] of [
      [running, 1],
      [{ ...running, managed: false }, 0],
      [{ ...running, status: 'starting' }, 0],
    ] as const) {
      let calls = 0;
      const { controller, dispose } = engine.create({ restartServer: async () => { calls++; } }, { serverState });
      try {
        const rendered = engineSection(controller);
        expect(rendered.button('Restart managed speech server')!.disabled).toBe(restarts === 0);
        rendered.click('Restart managed speech server');
        expect(calls).toBe(restarts);
      } finally {
        dispose();
      }
    }
  });
});

describe('curated speech model chooser', () => {
  const info = { id: 'whisper', name: 'Faster-Whisper', model: turbo.model, languages: [], model_size_gb: 1.5 };
  const ready: EngineStatus = { current: 'whisper', status: 'ready', info };
  const preparing = (model?: string): EngineStatus => ({ current: 'whisper', status: 'ready', info, pending: { engine: 'whisper', model, status: 'loading' } });
  const failing: EngineStatus = { current: 'whisper', status: 'ready', info, pending: { engine: 'whisper', model: large.model, status: 'error' } };
  const download = (model: string, status: 'downloading' | 'error'): ModelDownloadState => ({ model, size_gb: 1, status });

  const chooserWith = (props: Record<string, unknown>) =>
    chooser.render({ presets: PRESETS, selected: null, engineStatus: ready, preparationFailed: false, onSelect: () => {}, ...props }).markup;
  const states = (markup: string) => [...markup.matchAll(/<span data-speech-model-state[^>]*class="([^"]*)"[^>]*>([^<]*)</g)].map(([, style, label]) => ({ style: style!, label: label! }));

  const cases = [
    { name: 'the running model', props: { selected: turbo }, labels: ['Current', 'Available', 'Available'] },
    { name: 'a choice not yet running', props: { selected: large }, labels: ['Current', 'Selected', 'Available'] },
    { name: 'the chosen model preparing', props: { selected: large, engineStatus: preparing(large.model) }, labels: ['Current', 'Selected · Preparing', 'Available'] },
    { name: 'another model preparing', props: { engineStatus: preparing(large.model) }, labels: ['Current', 'Preparing', 'Available'] },
    { name: 'a download without a named target', props: { engineStatus: preparing(), modelDownload: download(small.model, 'downloading') }, labels: ['Current', 'Available', 'Preparing'] },
    { name: 'the chosen model failing', props: { selected: large, engineStatus: failing, preparationFailed: true }, labels: ['Current', 'Selected · Error', 'Available'] },
    { name: 'another model failing', props: { engineStatus: failing, preparationFailed: true }, labels: ['Current', 'Error', 'Available'] },
    { name: 'a failed download of the running model', props: { modelDownload: download(turbo.model, 'error'), preparationFailed: true }, labels: ['Error', 'Available', 'Available'] },
  ];

  test.each(cases)('labels $name from the engine data', ({ props, labels }) => {
    const markup = chooserWith(props);
    expect(states(markup).map(({ label }) => label)).toEqual(labels);
    expect(markup.split('Preparation failed. Use Retry preparation or Revert below.').length - 1).toBe(labels.filter((label) => label.endsWith('Error')).length);
  });

  test('groups the radios accessibly and styles every state the same, without colour', () => {
    const markup = chooserWith({ selected: large, engineStatus: failing, preparationFailed: true });
    expect(markup).toMatch(/<div data-speech-model-panel[^>]*>\s*<fieldset[^>]*>\s*<legend/);
    expect(markup).toMatch(/<div data-speech-model-list[^>]*role="radiogroup" aria-label="Curated speech models"/);
    expect(markup.match(/<label data-speech-model-option/g)).toHaveLength(3);
    expect(markup.match(/<input class="model-choice-control[^"]*" type="radio"/g)).toHaveLength(3);
    expect(new Set(states(markup).map(({ style }) => style)).size).toBe(1);
    expect(states(markup)[0]!.style.split(' ')).toContain('model-state');
    expect(markup).not.toMatch(/(?:text|accent)-(?:emerald|sky|amber|red)-|rounded-/);
    expect(markup).not.toContain('Apply and prepare model confirms');

    const styles = componentStyles('components/SpeechModelChooser.svelte');
    const declared = (selector: string) => styles.find((rule) => rule.selector === selector)!.declarations;
    expect(declared('.model-choice-control').appearance).toBe('none');
    expect(declared('.model-state').color).toStartWith('var(--fg2');
    const paint = styles.flatMap((rule) => Object.entries(rule.declarations))
      .filter(([property]) => /color|background|border|outline|shadow/.test(property))
      .map(([, value]) => value).join(' ');
    for (const [, name] of paint.matchAll(/var\(--([\w-]+)/g)) expect(['fg', 'fg2', 'fg3', 'bg', 'line', 'line2']).toContain(name!);
    for (const [, hex] of paint.matchAll(/#([0-9a-f]{6})\b/gi)) expect(hex!.slice(0, 2).repeat(3).toLowerCase()).toBe(hex!.toLowerCase());
    for (const [, red, green, blue] of paint.matchAll(/rgba?\((\d+),\s*(\d+),\s*(\d+)/g)) expect([green, blue]).toEqual([red, red]);
    expect(paint).not.toMatch(/\b(?:red|green|blue|yellow|orange|purple|hsla?)\b/i);
  });
});

describe('staged model choices', () => {
  const sheetProps = {
    open: true, serverAvailable: true, presets: PRESETS, selected: turbo, selectedNeedsApply: false,
    engineStatus: { current: 'whisper', status: 'ready' }, preparationFailed: false, preparationActive: false,
    applying: false, canRevert: false, revertDisabled: false, errorMessage: '',
  };
  const WAITING = 'The current engine stays active until the selected model is ready.';

  function modelSheet(props: Record<string, unknown> = {}, sheetDraft: string | null = null) {
    const events: string[] = [];
    const rendered = sheet.render({
      ...sheetProps,
      onClose: () => events.push('close'),
      onRevert: () => events.push('revert'),
      onUse: (preset: { model: string }) => events.push(`use ${preset.model}`),
      ...props,
    }, { sheetDraft });
    return { ...rendered, events };
  }

  test('Use applies the drafted model once and Cancel applies nothing', () => {
    const use = modelSheet({}, large.id);
    expect(use.markup).toContain('data-model-sheet-actions');
    use.click('use model');
    expect(use.events).toEqual([`use ${large.model}`, 'close']);

    const cancel = modelSheet({}, large.id);
    cancel.click('cancel');
    expect(cancel.events).toEqual(['close']);
  });

  test('offers Revert only for a staged model, and refuses it while preparing', () => {
    expect(modelSheet().button('revert')).toBeUndefined();

    const staged = modelSheet({ canRevert: true });
    staged.click('revert');
    expect(staged.events).toEqual(['revert', 'close']);

    const busy = modelSheet({ canRevert: true, revertDisabled: true });
    expect(busy.button('revert')!.disabled).toBeTrue();
    busy.click('revert');
    expect(busy.events).toEqual([]);
  });

  test('says the current engine stays active while a model waits, or that it failed', () => {
    expect(modelSheet().markup).not.toContain(WAITING);
    expect(modelSheet({ selectedNeedsApply: true }).markup).toContain(WAITING);
    const failed = modelSheet({ selectedNeedsApply: true, preparationFailed: true }).markup;
    expect(failed).toContain('Preparation failed. Retry or revert the selected model.');
    expect(failed).not.toContain(WAITING);
  });

  test('the Settings sheet waits on a staged model only until the engine runs it', async () => {
    const info = { id: 'whisper', name: 'Faster-Whisper', model: turbo.model, languages: [], model_size_gb: 1.5 };
    const { controller, dispose } = await connected({}, running, serverResponse({}, { current: 'whisper', status: 'ready', info }));
    try {
      controller.updateEngineSetting('whisper_model', large.model);
      expect(page.render({}, { engine: controller }).markup).toContain(WAITING);
      controller.updateEngineSetting('whisper_model', turbo.model);
      expect(page.render({}, { engine: controller }).markup).not.toContain(WAITING);
    } finally {
      dispose();
    }
  });

  test('the Settings sheet marks the model whose download failed', async () => {
    const failed = { ...running, modelDownload: { model: large.model, size_gb: 2.9, status: 'error' } };
    const { controller, dispose } = await connected({}, failed, serverResponse({}, { current: 'whisper', status: 'error' }));
    try {
      const { markup } = page.render({}, { engine: controller });
      expect(markup).toContain(`aria-label="${large.label}, Error"`);
      expect(markup).toContain(`aria-label="${turbo.label}, Available"`);
    } finally {
      dispose();
    }
  });
});

describe('compatibility controls and disclosures', () => {
  test('opens Advanced and Troubleshooting only for what needs attention', async () => {
    const cases: Array<{ edit: Record<string, string>; server?: object; advanced: boolean; troubleshooting: boolean }> = [
      { edit: {}, advanced: false, troubleshooting: false },
      { edit: { whisper_language: 'fr' }, advanced: true, troubleshooting: false },
      { edit: { whisper_device: 'cuda' }, advanced: true, troubleshooting: true },
      { edit: { whisper_model: large.model }, advanced: false, troubleshooting: false },
      { edit: {}, server: { status: 'error', managed: true }, advanced: false, troubleshooting: true },
    ];
    for (const { edit, server, advanced, troubleshooting } of cases) {
      const { controller, dispose } = await connected({}, server ?? running);
      try {
        for (const [key, value] of Object.entries(edit)) controller.updateEngineSetting(key, value);
        const rendered = engineSection(controller);
        expect(rendered.disclosure('advanced-settings-heading').open).toBe(advanced);
        expect(rendered.disclosure('troubleshooting-heading').open).toBe(troubleshooting);
        expect(rendered.disclosure('advanced-settings-heading').summary).toBe(`Language ${edit.whisper_language ?? 'auto detect'}`);
      } finally {
        dispose();
      }
    }
  });

  test('stages the language, device and precision from their dropdowns', async () => {
    const { controller, dispose } = await connected();
    try {
      const rendered = engineSection(controller);
      expect(rendered.markup).toMatch(/<div id="compatibility-controls" data-compatibility-controls[^>]*>[\s\S]*aria-label="Language\./);
      rendered.choose('Language hint', 'fr');
      rendered.choose('Whisper device', 'cuda');
      rendered.choose('Precision', 'float16');
      expect(controller.pendingEngine).toEqual({ whisper_language: 'fr', whisper_device: 'cuda', whisper_compute_type: 'float16' });
    } finally {
      dispose();
    }
  });

  test('uses a native disclosure that animates open and respects reduced motion', async () => {
    const { controller, dispose } = await connected();
    try {
      expect(engineSection(controller).markup.match(/<details data-settings-group/g)).toHaveLength(2);
    } finally {
      dispose();
    }
    const styles = componentStyles('components/SettingsGroup.svelte');
    const declared = (selector: string, media = '') => styles.find((rule) => rule.selector === selector && rule.media === media)!.declarations;
    expect(declared('.settings-disclosure-content')['grid-template-rows']).toBe('0fr');
    expect(declared('.settings-disclosure[open] .settings-disclosure-content')['grid-template-rows']).toBe('1fr');
    expect(declared('.settings-disclosure-content', '(prefers-reduced-motion: reduce)')['transition-duration']).toBe('1ms');
  });
});
