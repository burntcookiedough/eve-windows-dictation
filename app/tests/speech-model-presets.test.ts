import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Component } from 'svelte';
import { render } from 'svelte/server';
import type { EngineStatus, ModelCatalogItem } from '../src/shared/types';
import { loadEngineSettings } from './support/engine-settings-probe';
import { loadSvelte } from './support/load-svelte';
import { hasPendingCompatibilityChanges, presetDownloadLabel, presetIsPreparing, presetMatchesCurrentEngine, presetMatchesReadyEngine, presetPatch, speechModelPresetsFromCatalog, stagedPresetFromPending } from '../src/renderer/app/speech-model-presets';

const MODEL_CATALOG: ModelCatalogItem[] = [
  { model: 'large-v3-turbo', label: 'Recommended Multilingual', summary: 'A balanced multilingual option.', repo_id: 'example/large-v3-turbo', size_gb: 1.5, language_label: 'Multilingual', languages: ['en', 'de'], supports_hotwords: true },
  { model: 'large-v3', label: 'Maximum Multilingual Accuracy', summary: 'A larger multilingual option for quality-focused use.', repo_id: 'example/large-v3', size_gb: 2.9, language_label: 'Multilingual', languages: ['en', 'de'], supports_hotwords: true },
  { model: 'small', label: 'Lightweight', summary: 'A smaller option for constrained hardware.', repo_id: 'example/small', size_gb: 0.5, language_label: 'Multilingual', languages: ['en', 'de'], supports_hotwords: true },
];
const SPEECH_MODEL_PRESETS = speechModelPresetsFromCatalog(MODEL_CATALOG);

describe('speech model presets', () => {
  test('keeps the three exact shipped mappings and factual established sizes', () => {
    expect(SPEECH_MODEL_PRESETS.map(({ id }) => id)).toEqual([
      'large-v3-turbo',
      'large-v3',
      'small',
    ]);
    expect(SPEECH_MODEL_PRESETS.map(({ label, model, sizeGb }) => ({ label, model, sizeGb }))).toEqual([
      { label: 'Recommended Multilingual', model: 'large-v3-turbo', sizeGb: 1.5 },
      { label: 'Maximum Multilingual Accuracy', model: 'large-v3', sizeGb: 2.9 },
      { label: 'Lightweight', model: 'small', sizeGb: 0.5 },
    ]);
    expect(presetPatch(SPEECH_MODEL_PRESETS[0]!)).toEqual({ whisper_model: 'large-v3-turbo' });
    expect(presetPatch(SPEECH_MODEL_PRESETS[1]!)).toEqual({ whisper_model: 'large-v3' });
  });

  test('does not warn for a pure staged preset patch but warns for an additional pending model', () => {
    const preset = SPEECH_MODEL_PRESETS[0];
    const patch = presetPatch(preset);
    expect(hasPendingCompatibilityChanges(patch, preset)).toBeFalse();
    expect(hasPendingCompatibilityChanges({ ...patch, whisper_model: 'medium' }, preset)).toBeTrue();
  });

  test('warns when a staged preset model has a different pending value', () => {
    const preset = SPEECH_MODEL_PRESETS[1];
    expect(hasPendingCompatibilityChanges(presetPatch(preset), preset)).toBeFalse();
    expect(hasPendingCompatibilityChanges({ ...presetPatch(preset), whisper_model: 'medium' }, preset)).toBeTrue();
  });

  test('promotes a selected preset only when its actual engine status is ready', () => {
    const preset = SPEECH_MODEL_PRESETS[0];
    const previousModelDuringReplacement = { current: 'whisper', status: 'loading', pending: { engine: 'whisper' }, info: { id: 'whisper', name: 'Faster-Whisper', model: 'large-v3-turbo', languages: [], model_size_gb: 1.5 } };
    expect(presetMatchesCurrentEngine(preset, previousModelDuringReplacement)).toBeTrue();
    expect(presetMatchesReadyEngine(preset, previousModelDuringReplacement)).toBeFalse();
    expect(presetMatchesReadyEngine(preset, { current: 'whisper', status: 'ready', info: { id: 'whisper', name: 'Faster-Whisper', model: 'large-v3-turbo', languages: [], model_size_gb: 1.5 } })).toBeTrue();
    expect(presetDownloadLabel({ model: 'large-v3-turbo', size_gb: 1.5, status: 'partial' }, preset)).toBe('Partial download');
  });

  test('attributes preparation to the pending model and ignores stale download state', () => {
    const previous = SPEECH_MODEL_PRESETS[0]!;
    const target = SPEECH_MODEL_PRESETS[1]!;
    const replacing = {
      current: 'whisper' as const,
      status: 'loading' as const,
      pending: { engine: 'whisper', model: target.model, status: 'loading' as const },
    };
    const staleDownload = { model: previous.model, size_gb: previous.sizeGb, status: 'downloading' as const };

    expect(presetIsPreparing(target, replacing, staleDownload)).toBeTrue();
    expect(presetIsPreparing(previous, replacing, staleDownload)).toBeFalse();
  });

  test('uses the download target only as a scoped fallback for older servers', () => {
    const target = SPEECH_MODEL_PRESETS[1]!;
    const loadingWithoutModel = {
      current: 'whisper' as const,
      status: 'loading' as const,
      pending: { engine: 'whisper', status: 'loading' as const },
    };
    const staleDownload = { model: SPEECH_MODEL_PRESETS[0]!.model, size_gb: 1.5, status: 'downloading' as const };
    const targetDownload = { model: target.model, size_gb: target.sizeGb, status: 'downloading' as const };

    expect(presetIsPreparing(target, loadingWithoutModel, staleDownload)).toBeFalse();
    expect(presetIsPreparing(target, loadingWithoutModel, targetDownload)).toBeTrue();
  });

  test('routes only an actual staged preset through model preparation', () => {
    expect(stagedPresetFromPending({ whisper_compute_type: 'int8' }, SPEECH_MODEL_PRESETS)).toBeNull();
    expect(stagedPresetFromPending({ whisper_model: 'medium' }, SPEECH_MODEL_PRESETS)).toBeNull();
    expect(stagedPresetFromPending({ whisper_model: 'large-v3-turbo', whisper_compute_type: 'int8' }, SPEECH_MODEL_PRESETS)?.id).toBe('large-v3-turbo');
    expect(stagedPresetFromPending({ whisper_model: 'custom/local-model', whisper_device: 'cuda' }, SPEECH_MODEL_PRESETS)).toBeNull();
  });
});

type LoadedComponent = Awaited<ReturnType<typeof loadSvelte<{ default: Component<Record<string, unknown>> }>>>;

declare global {
  var eveModelSheet: { draftPresetId: string | null; useDraft?: () => void };
}

describe('speech model selection in Settings', () => {
  const [turbo, large] = [SPEECH_MODEL_PRESETS[0]!, SPEECH_MODEL_PRESETS[1]!];
  const ready: EngineStatus = { current: 'whisper', status: 'ready' };
  let chooser: LoadedComponent;
  let sheet: LoadedComponent;
  let section: LoadedComponent;
  let page: LoadedComponent;
  let engine: Awaited<ReturnType<typeof loadEngineSettings>>;

  const component = (path: string, transform?: (source: string, file: string) => string) => loadSvelte<{ default: Component<Record<string, unknown>> }>(
    new URL(`../src/renderer/app/${path}`, import.meta.url),
    { generate: 'server', transform },
  );

  beforeAll(async () => {
    chooser = await component('components/SpeechModelChooser.svelte');
    // A server render runs no effects and cannot click: seed the sheet's draft and hand `useDraft` to the test.
    sheet = await component('components/SpeechModelSelectionSheet.svelte', (source, file) => (file.endsWith('SpeechModelSelectionSheet.svelte')
      ? source.replace('</script>', 'draftPresetId = globalThis.eveModelSheet.draftPresetId;\nglobalThis.eveModelSheet.useDraft = useDraft;\n</script>')
      : source));
    section = await component('views/settings/EngineSettings.svelte');
    page = await component('views/SettingsView.svelte');
    engine = await loadEngineSettings();
  });
  afterAll(() => {
    for (const loaded of [chooser, sheet, section, page]) loaded?.dispose();
    engine?.unload();
  });

  const html = (loaded: LoadedComponent, props: Record<string, unknown> = {}) =>
    render(loaded.module.default, { props }).body.replace(/<!--[\s\S]*?-->/g, '');
  /** Attributes of the button with this text, or undefined when it is not offered. */
  const button = (markup: string, text: string) => markup.match(new RegExp(`<button([^>]*)>\\s*${text}\\s*</button>`))?.[1];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  // The server still sends a model setting, and an old one could send retired engine keys.
  const serverResponse = () => ({
    settings: {
      whisper_model: { value: large.model, label: 'Raw model setting', options: [{ value: large.model, label: 'Raw model option' }] },
      whisper_language: { value: null, label: 'Language hint', options: [{ value: null, label: 'Any' }] },
      whisper_device: { value: 'cpu', label: 'Device', options: [{ value: 'cpu', label: 'Processor only' }] },
      whisper_compute_type: { value: 'int8', label: 'Precision', options: [{ value: 'int8', label: 'Eight bit' }] },
      nemotron_model: { value: 'retired', label: 'Nemotron model', options: [{ value: 'retired', label: 'Nemotron streaming' }] },
      nemotron_device: { value: 'cuda', label: 'Nemotron device', options: [{ value: 'cuda', label: 'Nemotron GPU' }] },
      unload_before_swap: { value: true, label: 'Unload before swap' },
    },
    model_catalog: MODEL_CATALOG,
    engine_status: ready,
    reload_started: false,
  });

  async function connectedEngine() {
    const created = engine.create({ getServerSettings: async () => serverResponse() });
    expect(await created.controller.loadServerSettings()).toBeTrue();
    return created;
  }

  const engineSection = (controller: unknown) => html(section, {
    engine: controller,
    store: { values: {} },
    gpuPack: { state: null },
    downloadedModels: { operating: false, message: '', offerDownload: false },
  });

  test('offers one labelled radio group with a choice for each catalog preset', () => {
    const markup = html(chooser, {
      presets: SPEECH_MODEL_PRESETS, selected: large, engineStatus: null, preparationFailed: false, onSelect: () => {},
    });
    expect(markup).toMatch(/<legend[^>]*>Choose a speech model<\/legend>/);
    const radios = [...markup.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map(([radio]) => radio);
    expect(radios.map((radio) => radio.match(/aria-label="([^"]*)"/)?.[1])).toEqual([
      'Recommended Multilingual, Available',
      'Maximum Multilingual Accuracy, Selected',
      'Lightweight, Available',
    ]);
    expect(new Set(radios.map((radio) => radio.match(/name="([^"]*)"/)?.[1])).size).toBe(1);
    expect(radios.map((radio) => /\schecked\b/.test(radio))).toEqual([false, true, false]);
  });

  test('the model sheet only lets a model that needs applying be used, and offers retry after a failure', () => {
    const cases = [
      { draft: turbo, props: {}, text: 'use model', usable: false },
      { draft: large, props: {}, text: 'use model', usable: true },
      { draft: turbo, props: { selectedNeedsApply: true, preparationFailed: true }, text: 'retry preparation', usable: true },
      { draft: large, props: { preparationActive: true }, text: 'preparing…', usable: false },
      { draft: large, props: { applying: true }, text: 'preparing…', usable: false },
      { draft: large, props: { serverAvailable: false }, text: 'use model', usable: false },
    ];
    for (const { draft, props, text, usable } of cases) {
      const used: string[] = [];
      globalThis.eveModelSheet = { draftPresetId: draft.id };
      const markup = html(sheet, {
        open: true, serverAvailable: true, presets: SPEECH_MODEL_PRESETS, selected: turbo, selectedNeedsApply: false,
        engineStatus: ready, preparationFailed: false, preparationActive: false, applying: false, canRevert: false,
        revertDisabled: false, errorMessage: '', onClose: () => {}, onRevert: () => {},
        onUse: (preset: { model: string }) => used.push(preset.model), ...props,
      });
      expect(markup).toContain('Runs on this machine. Nothing you say leaves it.');
      const attributes = button(markup, text);
      expect(attributes).toBeDefined();
      expect(/\sdisabled\b/.test(attributes!)).toBe(!usable);
      globalThis.eveModelSheet.useDraft!();
      expect(used).toEqual(usable ? [draft.model] : []);
    }
  });

  test('the Settings page mounts the speech model sheet', () => {
    const markup = html(page);
    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('Runs on this machine. Nothing you say leaves it.');
  });

  test('the Engine section has no second model selector and no retired engine controls', async () => {
    const { controller, dispose } = await connectedEngine();
    try {
      const markup = engineSection(controller);
      // The other server settings do render, so a model dropdown would show here too.
      for (const shown of ['Language hint', 'Auto detect', 'Processor only', 'Eight bit']) expect(markup).toContain(shown);
      for (const absent of ['Raw model', 'Nemotron', 'Unload before swap']) expect(markup).not.toContain(absent);
    } finally {
      dispose();
    }
  });

  test('a staged model is handled by its sheet, so the Engine footer applies only other changes', async () => {
    const { controller, dispose } = await connectedEngine();
    try {
      controller.updateEngineSetting('whisper_compute_type', 'float16');
      const advancedOnly = engineSection(controller);
      expect(button(advancedOnly, 'apply changes')).toBeDefined();
      expect(button(advancedOnly, 'revert')).toBeDefined();

      controller.updateEngineSetting('whisper_model', turbo.model);
      const withModel = engineSection(controller);
      expect(withModel).toContain('These changes require reloading the speech model.');
      expect(button(withModel, 'apply changes')).toBeUndefined();
      expect(button(withModel, 'revert')).toBeUndefined();
    } finally {
      dispose();
    }
  });

  test('shows the staged model over the saved one, and revert drops the whole candidate', async () => {
    const { controller, dispose } = await connectedEngine();
    try {
      expect(controller.selectedPreset?.model).toBe(large.model);
      controller.updateEngineSetting('whisper_model', turbo.model);
      controller.updateEngineSetting('whisper_compute_type', 'float16');
      expect(controller.selectedPreset?.model).toBe(turbo.model);

      controller.revertEngineSettings();
      await settle();
      expect(controller.pendingEngine).toEqual({});
      expect(controller.selectedPreset?.model).toBe(large.model);
    } finally {
      dispose();
    }
  });

  test('reports a preparation as failed when the server says the pending model failed', () => {
    const state = (status: 'loading' | 'error') => ({
      status: 'running', managed: true,
      engineStatus: { current: 'whisper', status: 'ready', pending: { engine: 'whisper', model: turbo.model, status } },
    });
    const { controller, dispose } = engine.create({}, { serverState: state('loading') });
    try {
      expect(controller.preparationFailed).toBeFalse();
      engine.publish(state('error'));
      expect(controller.preparationFailed).toBeTrue();
    } finally {
      dispose();
    }
  });

  test('re-reads speech settings once for each new server state until one read succeeds', async () => {
    let reads = 0;
    let offline = true;
    const running = (status: 'loading' | 'ready') => ({ status: 'running', managed: true, engineStatus: { current: 'whisper', status } });
    const { controller, dispose } = engine.create({
      getServerSettings: async () => {
        if (++reads > 4) return new Promise(() => {}); // Bound a broken retry loop.
        if (offline) throw new Error('Synthetic offline');
        return serverResponse();
      },
    }, { serverState: running('loading'), watch: true });
    try {
      await settle();
      engine.publish(running('loading'));
      await settle();
      expect(reads).toBe(1);
      expect(controller.serverConnected).toBeFalse();

      offline = false;
      engine.publish(running('ready'));
      await settle();
      expect(reads).toBe(2);
      expect(controller.serverConnected).toBeTrue();

      engine.publish(running('loading'));
      await settle();
      expect(reads).toBe(2);
    } finally {
      dispose();
    }
  });
});
