import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Component } from 'svelte';
import { render } from 'svelte/server';
import type { createDownloadedModels } from '../src/renderer/app/views/settings/downloaded-models.svelte';
import { toWhisperLanguageOptions, whisperLanguageDropdownValue, whisperLanguageFromDropdown } from '../src/renderer/app/views/settings/engine-dropdown-options';
import type { createGpuPack } from '../src/renderer/app/views/settings/gpu-pack.svelte';
import type { createHotkeySettings } from '../src/renderer/app/views/settings/hotkey-settings.svelte';
import type { createSettingsStore } from '../src/renderer/app/views/settings/settings-store.svelte';
import type { createVocabularyDraft } from '../src/renderer/app/views/settings/vocabulary-draft.svelte';
import { presetPatch, speechModelPresetsFromCatalog } from '../src/renderer/app/speech-model-presets';
import { DEFAULT_SETTINGS, type GpuPackState, type Hotkey } from '../src/shared/types';
import { loadEngineSettings } from './support/engine-settings-probe';
import { loadSvelte } from './support/load-svelte';
import { loadSettingsModule } from './support/settings-modules';

// State behind the Settings sections, with synthetic IPC. Nothing is mounted.
let modules: {
  createSettingsStore: typeof createSettingsStore;
  createHotkeySettings: typeof createHotkeySettings;
  createVocabularyDraft: typeof createVocabularyDraft;
  createGpuPack: typeof createGpuPack;
  createDownloadedModels: typeof createDownloadedModels;
};
let engine: Awaited<ReturnType<typeof loadEngineSettings>>;
let sheet: Awaited<ReturnType<typeof loadSvelte<{ default: Component<Record<string, unknown>> }>>>;
declare global {
  var eveSheetDone: () => Promise<void>;
}
const unload: Array<() => void> = [];

beforeAll(async () => {
  const loaded = await Promise.all(
    ['settings-store', 'hotkey-settings', 'vocabulary-draft', 'gpu-pack', 'downloaded-models']
      .map((name) => loadSettingsModule<object>(`${name}.svelte.ts`)),
  );
  modules = Object.assign({}, ...loaded.map(({ module }) => module));
  engine = await loadEngineSettings();
  // A server render cannot click, so hand the sheet's `done` to the test.
  sheet = await loadSvelte(new URL('../src/renderer/app/views/settings/VocabularySheet.svelte', import.meta.url), {
    generate: 'server',
    transform: (source, file) => (file.endsWith('VocabularySheet.svelte')
      ? source.replace('</script>', 'globalThis.eveSheetDone = done;\n</script>')
      : source),
  });
  unload.push(...loaded.map(({ dispose }) => dispose), engine.unload, sheet.dispose);
});
afterAll(() => unload.forEach((dispose) => dispose()));

let previousWindow: typeof globalThis.window;
let toasts: string[];
beforeEach(() => {
  previousWindow = globalThis.window;
  toasts = [];
  globalThis.eveTestToast = (message) => toasts.push(message);
});
afterEach(() => {
  globalThis.window = previousWindow;
});

function useIpc(ipc: Record<string, unknown>): void {
  globalThis.window = { murmurMain: ipc } as unknown as typeof globalThis.window;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('saved settings', () => {
  test('a failed read still shows the page with defaults and says so', async () => {
    useIpc({ getSettings: async () => { throw new Error('Synthetic read failure'); } });
    const store = modules.createSettingsStore();
    expect(store.loaded).toBeFalse();
    const originalError = console.error;
    console.error = () => {};
    try {
      expect(await store.load()).toBeNull();
    } finally {
      console.error = originalError;
    }
    expect(store.loaded).toBeTrue();
    expect(store.values.delivery).toBe(DEFAULT_SETTINGS.delivery);
    expect(toasts).toEqual(['Failed to load saved settings']);
  });

  test('a failed launch-on-boot write restores the switch', async () => {
    useIpc({ updateSetting: async () => { throw new Error('Synthetic write failure'); } });
    const store = modules.createSettingsStore();
    const before = store.values.launchOnBoot;
    await store.updateLaunchOnBoot(!before);
    expect(store.values.launchOnBoot).toBe(before);
    expect(toasts).toEqual(['Eve could not update launch on boot']);
  });
});

describe('overlapping setting writes', () => {
  function heldWrites() {
    const held: Array<{ value: unknown; finish: (ok: boolean) => void }> = [];
    useIpc({
      updateSetting: (_key: string, value: unknown) => new Promise<void>((resolve, reject) => {
        held.push({ value, finish: (ok) => (ok ? resolve() : reject(new Error('Synthetic write failure'))) });
      }),
    });
    return held;
  }

  test('run one at a time and roll back to the last confirmed value', async () => {
    const held = heldWrites();
    const store = modules.createSettingsStore();
    const first = store.updateSetting('appearance', 'light');
    const second = store.updateSetting('appearance', 'dark');
    const third = store.updateSetting('appearance', 'light');
    await settle();
    expect(held.map(({ value }) => value)).toEqual(['light']);

    held[0]!.finish(false);
    await settle();
    // Newer writes are queued, so the latest choice stays on screen.
    expect(store.values.appearance).toBe('light');
    held[1]!.finish(true);
    await settle();
    held[2]!.finish(false);
    expect(await Promise.all([first, second, third])).toEqual([false, true, false]);
    expect(store.values.appearance).toBe('dark');
  });

  test('roll back to a value saved earlier in the same burst', async () => {
    const held = heldWrites();
    const store = modules.createSettingsStore();
    const first = store.updateSetting('appearance', 'light');
    const second = store.updateSetting('appearance', 'dark');
    await settle();
    held[0]!.finish(true);
    await settle();
    held[1]!.finish(false);
    await Promise.all([first, second]);
    expect(store.values.appearance).toBe('light');
  });

  test('never roll back to a value that was only shown', async () => {
    const held = heldWrites();
    const store = modules.createSettingsStore();
    const before = store.values.launchOnBoot;
    const first = store.updateLaunchOnBoot(!before);
    const second = store.updateLaunchOnBoot(before);
    const third = store.updateLaunchOnBoot(!before);
    for (let index = 0; index < 3; index += 1) {
      await settle();
      held[index]!.finish(false);
    }
    await Promise.all([first, second, third]);
    expect(store.values.launchOnBoot).toBe(before);
  });
});

describe('hotkeys', () => {
  const captured: Hotkey = { keycode: 57, ctrlKey: true, altKey: true, shiftKey: false, metaKey: false };

  test('capture saves the chosen chord and reset restores only that chord', async () => {
    const writes: Array<[string, unknown]> = [];
    useIpc({
      updateSetting: async (key: string, value: unknown) => { writes.push([key, value]); },
      getHotkeyDisplayName: async () => 'Default chord',
    });
    const store = modules.createSettingsStore();
    const hotkeys = modules.createHotkeySettings(store);

    hotkeys.openHotkeyCapture('long');
    expect(hotkeys.isHotkeyModalOpen).toBeTrue();
    hotkeys.handleHotkeyCapture(captured, 'Ctrl+Alt+Space');
    expect(hotkeys.isHotkeyModalOpen).toBeFalse();
    expect(hotkeys.longHotkeyDisplayName).toBe('Ctrl+Alt+Space');
    expect(hotkeys.isLongHotkeyChanged).toBeTrue();
    expect(hotkeys.isHotkeyChanged).toBeFalse();
    expect(writes).toEqual([['longHotkey', captured]]);

    await hotkeys.resetLongHotkey();
    expect(hotkeys.isLongHotkeyChanged).toBeFalse();
    expect(hotkeys.longHotkeyDisplayName).toBe('Default chord');
    expect(writes[1]).toEqual(['longHotkey', DEFAULT_SETTINGS.longHotkey]);
  });
});

describe('vocabulary draft', () => {
  test('writes nothing until saved, and reopening drops cancelled edits', async () => {
    const writes: Array<[string, unknown]> = [];
    useIpc({ updateSetting: async (key: string, value: unknown) => { writes.push([key, value]); } });
    const store = modules.createSettingsStore();
    store.values.hotwordsCsl = 'Eve';
    const draft = modules.createVocabularyDraft(store);

    draft.begin();
    draft.updateHotwordsCsl('cancelled');
    draft.begin();
    expect(draft.text).toBe('Eve');
    expect(writes).toEqual([]);

    draft.updateHotwordsCsl(' Svelte \n\nBun ');
    draft.setEnabled(true);
    expect(draft.count).toBe(2);
    expect(await draft.save()).toBeTrue();
    expect(writes.map(([key]) => key)).toEqual(['hotwordsCsl', 'hotwordsEnabled']);
    expect(String(writes[0]![1])).not.toContain(' Svelte ');
    expect(writes[1]![1]).toBeTrue();
  });

  test('done keeps the sheet and the draft until both writes succeed', async () => {
    let failing = '';
    const held: Array<() => void> = [];
    useIpc({
      updateSetting: (key: string) => new Promise<void>((resolve, reject) => {
        held.push(() => (key === failing ? reject(new Error('Synthetic write failure')) : resolve()));
      }),
    });
    const draft = modules.createVocabularyDraft(modules.createSettingsStore());
    draft.begin();
    draft.updateHotwordsCsl('Svelte');
    draft.setEnabled(true);
    let closed = 0;
    const mount = (open: boolean) => render(sheet.module.default, {
      props: { open, draft, hotwordsSupported: true, onClose: () => { closed += 1; } },
    }).body;
    expect(mount(true)).toContain('Vocabulary terms');
    async function pressDone(): Promise<void> {
      const done = globalThis.eveSheetDone();
      await settle();
      expect(closed).toBe(0);
      held.splice(0).forEach((finish) => finish());
      await done;
    }

    for (const key of ['hotwordsCsl', 'hotwordsEnabled']) {
      failing = key;
      await pressDone();
      expect(closed).toBe(0);
      expect([draft.text, draft.enabled]).toEqual(['Svelte', true]);
    }
    failing = '';
    await pressDone();
    expect(closed).toBe(1);

    // Dismissed while saving: a late success must not close whatever is open now.
    mount(false);
    const late = globalThis.eveSheetDone();
    await settle();
    held.splice(0).forEach((finish) => finish());
    await late;
    expect(closed).toBe(1);
  });

  test('a slow save leaves a reopened or further edited sheet alone', async () => {
    const held: Array<() => void> = [];
    useIpc({ updateSetting: () => new Promise<void>((resolve) => { held.push(resolve); }) });
    const draft = modules.createVocabularyDraft(modules.createSettingsStore());
    draft.begin();
    let closed = 0;
    void render(sheet.module.default, {
      props: { open: true, draft, hotwordsSupported: true, onClose: () => { closed += 1; } },
    }).body;

    for (const change of [() => draft.begin(), () => draft.updateHotwordsCsl('newer'), () => draft.setEnabled(true)]) {
      const done = globalThis.eveSheetDone();
      change();
      // Writes to one setting run in turn, so release until this save settles.
      for (let turn = 0; turn < 2; turn += 1) {
        await settle();
        held.splice(0).forEach((resolve) => resolve());
      }
      await done;
      expect(closed).toBe(0);
    }
  });

  test('import replaces the draft and a cancelled file dialog keeps it', async () => {
    let picked: string | null = null;
    useIpc({ importHotwordsFromFile: async () => picked });
    const draft = modules.createVocabularyDraft(modules.createSettingsStore());
    draft.updateHotwordsCsl('typed');

    await draft.importHotwords();
    expect(draft.text).toBe('typed');
    picked = 'one,two,three';
    await draft.importHotwords();
    expect(draft.count).toBe(3);
    expect(draft.fileMessage).toBe('Imported 3 terms');
  });
});

describe('GPU support', () => {
  test('a slow first read cannot replace a newer state event', async () => {
    let publish!: (state: GpuPackState) => void;
    let resolveRead!: (state: GpuPackState) => void;
    let unsubscribed = false;
    useIpc({
      onGpuPackStateChange: (listener: typeof publish) => {
        publish = listener;
        return () => { unsubscribed = true; };
      },
      getGpuPackState: () => new Promise<GpuPackState>((resolve) => { resolveRead = resolve; }),
    });
    const gpuPack = modules.createGpuPack();
    const disconnect = gpuPack.connect();

    publish({ status: 'validating' } as GpuPackState);
    resolveRead({ status: 'missing' } as GpuPackState);
    await settle();
    expect(gpuPack.state?.status).toBe('validating');

    disconnect();
    publish({ status: 'unavailable' } as GpuPackState);
    expect(unsubscribed).toBeTrue();
    expect(gpuPack.state?.status).toBe('validating');
  });

  test('removal closes the confirmation, runs once and reports leftover files', async () => {
    let removals = 0;
    let finish!: () => void;
    let closed = 0;
    useIpc({
      removeGpuPack: () => {
        removals += 1;
        return new Promise((resolve) => { finish = () => resolve({ status: 'failed', code: 'storage_failed', retryable: true }); });
      },
    });
    const gpuPack = modules.createGpuPack();
    expect(gpuPack.beginRemoval()).toBeTrue();
    const removal = gpuPack.confirmRemoveGpuPack(() => { closed += 1; });
    expect(closed).toBe(1);
    expect(gpuPack.beginRemoval()).toBeFalse();
    await gpuPack.confirmRemoveGpuPack(() => { closed += 1; });
    finish();
    await removal;
    expect(removals).toBe(1);
    expect(closed).toBe(1);
    expect(gpuPack.actionError).toContain('could not be removed');
    expect(gpuPack.operating).toBeFalse();
  });
});

describe('downloaded models', () => {
  test('reports the removal, offers a new download and settles once', async () => {
    useIpc({
      removeDownloadedModels: async () => ({ status: 'done', removed: ['tiny'], keptInUse: [], failed: [], freedBytes: 2 * 1024 ** 3 }),
    });
    const models = modules.createDownloadedModels(() => [{ model: 'tiny', label: 'Tiny' } as never]);
    let settled = 0;
    await models.confirmRemoveModels(() => { settled += 1; });
    expect(models.message).toStartWith('Removed Tiny and freed 2.0 GB.');
    expect(models.offerDownload).toBeTrue();
    expect(models.operating).toBeFalse();
    expect(settled).toBe(1);
  });

  test('a failed request leaves a message and offers nothing', async () => {
    useIpc({ removeDownloadedModels: async () => { throw new Error('Synthetic offline'); } });
    const models = modules.createDownloadedModels(() => []);
    let settled = 0;
    await models.confirmRemoveModels(() => { settled += 1; });
    expect(models.message).toContain('could not remove downloaded models');
    expect(models.offerDownload).toBeFalse();
    expect(settled).toBe(1);
  });
});

describe('interrupted engine applies', () => {
  const response = (language: string) => ({
    settings: { whisper_language: { value: language } },
    model_catalog: [],
    engine_status: { status: 'ready', current: language },
    reload_started: false,
  });

  for (const outcome of ['success', 'failure']) {
    test(`a ${outcome} after recovery alone leaves the recovered state`, async () => {
      let finish!: () => void;
      const { controller, dispose } = engine.create({
        getServerSettings: async () => response('de'),
        updateServerSettings: () => new Promise((resolve, reject) => {
          // The server kept another language, so nothing else re-runs the cleanup.
          finish = () => (outcome === 'success'
            ? resolve(response('de'))
            : reject(new Error('Synthetic apply failure')));
        }),
      }, { serverState: { status: 'running', managed: true }, watch: true });
      try {
        await settle();
        const stale = controller.applyEngineSettings({ whisper_language: 'fr' });
        engine.publish({ status: 'stopped', managed: true });
        await settle();
        const recovered = controller.snapshot();
        expect(recovered.serverSettings).toBeNull();

        finish();
        await stale;
        await settle();
        expect(controller.snapshot()).toEqual(recovered);
      } finally {
        dispose();
      }
    });
  }

  for (const outcome of ['success', 'failure']) {
    test(`a late ${outcome} cannot overwrite recovery or a newer apply`, async () => {
      const held: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
      const running = { status: 'running', managed: true };
      const { controller, dispose } = engine.create({
        getServerSettings: async () => response('de'),
        updateServerSettings: () => new Promise((resolve, reject) => { held.push({ resolve, reject }); }),
      }, { serverState: running, watch: true });
      const finishStale = () => (outcome === 'success'
        ? held[0]!.resolve(response('fr'))
        : held[0]!.reject(new Error('Synthetic apply failure')));
      try {
        await settle();
        const stale = controller.applyEngineSettings({ whisper_language: 'fr' });
        engine.publish({ status: 'stopped', managed: true });
        await settle();
        engine.publish({ ...running });
        await settle();
        const newer = controller.applyEngineSettings({ whisper_language: 'es' });
        const before = controller.snapshot();

        finishStale();
        await stale;
        expect(controller.snapshot()).toEqual(before);
        expect(controller.engineApplying).toBeTrue();

        held[1]!.resolve(response('es'));
        await newer;
        expect(controller.engineApplying).toBeFalse();
        expect(controller.snapshot().serverSettings).toEqual(response('es').settings);
      } finally {
        dispose();
      }
    });
  }
});

describe('engine settings edits', () => {
  test('using a model sends only that preset and keeps other staged edits', async () => {
    const preset = speechModelPresetsFromCatalog([
      { model: 'small', label: 'Lightweight', summary: '', repo_id: 'example/small', size_gb: 0.5, language_label: 'Multilingual', languages: ['en'], supports_hotwords: true },
    ])[0]!;
    const sent: unknown[] = [];
    const { controller, dispose } = engine.create({
      updateServerSettings: async (patch: unknown) => {
        sent.push(patch);
        throw new Error('Synthetic apply failure');
      },
    });
    try {
      controller.updateEngineSetting('whisper_language', 'fr');
      controller.selectPreset(preset);
      await settle();
      expect(sent).toEqual([presetPatch(preset)]);
      expect(controller.pendingEngine).toEqual({ ...presetPatch(preset), whisper_language: 'fr' });
      expect(controller.engineApplyError).not.toBe('');
    } finally {
      dispose();
    }
  });

  test('language choices map auto detect to null and keep an unlisted saved language visible', () => {
    const options = toWhisperLanguageOptions([{ value: null, label: 'Any' }], 'fr');
    expect(options.map(({ label, disabled }) => [label, disabled ?? false])).toEqual([['Auto detect', false], ['French (fr)', true]]);
    expect(whisperLanguageFromDropdown(whisperLanguageDropdownValue(null))).toBeNull();
    expect(whisperLanguageFromDropdown(whisperLanguageDropdownValue('fr'))).toBe('fr');
  });
});
