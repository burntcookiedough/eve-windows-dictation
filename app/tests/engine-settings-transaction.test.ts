import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  clearAppliedEngineSettings,
  enginePreparationPhase,
  engineSettingsPatchMatches,
  mergeEngineSettingsPatch,
  shouldDisableEngineRevert,
  shouldRefreshCommittedSettings,
} from '../src/renderer/app/engine-settings-transaction.js';
import { formatReadinessMessage, getReadinessMessage } from '../src/shared/readiness-messages';
import type { EngineStatus } from '../src/shared/types';
import { loadEngineSettings } from './support/engine-settings-probe';
import { loadSettingsUi, serverResponse, type SettingsUi } from './support/settings-ui';

describe('Engine settings transaction UI', () => {
  test('reconciles only the submitted values and preserves later staged edits', () => {
    const pending = {
      whisper_device: 'cuda',
      whisper_language: 'en',
    };
    const presetPatch = { whisper_model: 'large-v3' };
    const staged = mergeEngineSettingsPatch(pending, presetPatch);

    expect(staged).toEqual({ ...pending, ...presetPatch });
    expect(clearAppliedEngineSettings(staged, presetPatch)).toEqual(pending);
    expect(clearAppliedEngineSettings({ ...staged, whisper_language: 'fr' }, presetPatch)).toEqual({
      whisper_device: 'cuda',
      whisper_language: 'fr',
    });
    expect(engineSettingsPatchMatches(presetPatch, {
      whisper_model: { value: 'large-v3' },
      whisper_device: { value: 'cpu' },
      whisper_language: { value: 'auto' },
    })).toBeTrue();
  });

  test('keeps a curated candidate staged through failure for Retry or Revert', () => {
    const pending = { engine: 'whisper', whisper_model: 'medium' };
    expect(shouldRefreshCommittedSettings(pending, true, true, true, {
      current: 'whisper', status: 'error', message: 'Preparation failed.',
    })).toBeFalse();
    expect(shouldDisableEngineRevert(true)).toBeTrue();
    expect(shouldDisableEngineRevert(false)).toBeFalse();
  });

  test('refreshes committed settings before clearing a ready advanced candidate', () => {
    const pending = {
      whisper_device: 'cuda',
      whisper_compute_type: 'float16',
      whisper_language: 'en',
    };
    expect(shouldRefreshCommittedSettings(pending, true, false, false, {
      current: 'whisper', status: 'ready',
    })).toBeFalse();
    expect(shouldRefreshCommittedSettings(pending, true, true, false, {
      current: 'whisper', status: 'ready',
    })).toBeTrue();
    expect(shouldRefreshCommittedSettings(pending, false, true, false, {
      current: 'whisper', status: 'ready',
    })).toBeFalse();
  });

  test('treats a refreshed terminal failure as complete when loading was missed', () => {
    expect(enginePreparationPhase({
      current: 'whisper', status: 'ready', message: 'Preparation failed.',
    })).toBe('failed');
    expect(shouldDisableEngineRevert(false)).toBeFalse();
  });

});

// The production engine settings controller behind the rendered Engine section, with synthetic IPC.
describe('Retry and Revert in the Engine section', () => {
  const ready: EngineStatus = { current: 'whisper', status: 'ready' };
  const loading: EngineStatus = { current: 'whisper', status: 'loading' };
  const edit = { whisper_compute_type: 'float16', whisper_language: 'fr' };
  const running = { status: 'running', managed: true, engineStatus: ready };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  let section: SettingsUi;
  let engine: Awaited<ReturnType<typeof loadEngineSettings>>;

  beforeAll(async () => {
    section = await loadSettingsUi('views/settings/EngineSettings.svelte');
    engine = await loadEngineSettings();
  });
  afterAll(() => {
    section?.dispose();
    engine?.unload();
  });

  /** A connected controller with both edits staged, and a fresh render of its section on demand. */
  async function staged(ipc: object) {
    const { controller, dispose } = engine.create(
      { getServerSettings: async () => serverResponse(), ...ipc },
      { serverState: running, watch: true },
    );
    await settle();
    expect(controller.serverConnected).toBeTrue();
    for (const [key, value] of Object.entries(edit)) controller.updateEngineSetting(key, value);
    const view = () => section.render({
      engine: controller,
      store: { values: {} },
      gpuPack: { state: null },
      downloadedModels: { operating: false, message: '', offerDownload: false },
    });
    return { controller, dispose, view };
  }

  const alertText = (markup: string) => markup.match(/<p data-settings-readiness[^>]*role="alert"[^>]*>([^<]*)<\/p>/)?.[1];

  test('Apply sends every staged change and re-reads committed settings before clearing them', async () => {
    const events: unknown[] = [];
    let committed = false;
    const { controller, dispose, view } = await staged({
      getServerSettings: async () => {
        if (committed) events.push('read');
        return serverResponse(committed ? edit : {});
      },
      // The preparation finished before the response, so no loading state is ever seen.
      updateServerSettings: async (patch: unknown) => {
        events.push(patch);
        committed = true;
        return serverResponse(edit, ready, true);
      },
    });
    try {
      await view().click('apply changes');
      expect(events).toEqual([edit, 'read']);
      expect(controller.pendingEngine).toEqual({});
      expect(view().button('apply changes')).toBeUndefined();
    } finally {
      dispose();
    }
  });

  test('locks Apply and Revert through the request and preparation, and confirms on health, not a timer', async () => {
    let reads = 0;
    let respond!: () => void;
    const { controller, dispose, view } = await staged({
      getServerSettings: async () => { reads++; return serverResponse(reads > 1 ? edit : {}); },
      updateServerSettings: () => new Promise((resolve) => { respond = () => resolve(serverResponse(edit, loading, true)); }),
    });
    const timers: unknown[] = [];
    const { setTimeout: realTimeout, setInterval: realInterval } = globalThis;
    const expectLocked = () => {
      const rendered = view();
      expect(rendered.button('preparing…')!.disabled).toBeTrue();
      expect(rendered.button('revert')!.disabled).toBeTrue();
      rendered.click('revert');
      expect(controller.pendingEngine).toEqual(edit);
    };
    try {
      const applying = view().click('apply changes');
      expectLocked();

      globalThis.setTimeout = ((...args: unknown[]) => { timers.push(args[1]); return 0; }) as unknown as typeof setTimeout;
      globalThis.setInterval = ((...args: unknown[]) => { timers.push(args[1]); return 0; }) as unknown as typeof setInterval;
      respond();
      await applying;
      globalThis.setTimeout = realTimeout;
      globalThis.setInterval = realInterval;
      await settle();
      expectLocked();
      expect(timers).toEqual([]);
      expect(reads).toBe(1);
      expect(view().markup).toMatch(/<p data-settings-readiness="" class="[^"]*" data-state="pending">/);

      engine.publish({ ...running });
      await settle();
      expect(reads).toBe(2);
      expect(controller.pendingEngine).toEqual({});
    } finally {
      globalThis.setTimeout = realTimeout;
      globalThis.setInterval = realInterval;
      dispose();
    }
  });

  test('a failed preparation raises an alert and keeps the candidate for Retry or Revert', async () => {
    const sent: unknown[] = [];
    let status = ready;
    const { controller, dispose, view } = await staged({
      getServerSettings: async () => serverResponse({}, status),
      updateServerSettings: async (patch: unknown) => {
        sent.push(patch);
        status = { current: 'whisper', status: 'ready', message: 'Preparation failed.' };
        return serverResponse({}, ready, true);
      },
    });
    try {
      await view().click('apply changes');
      await settle();
      expect(alertText(view().markup)).toBeTruthy();
      expect(controller.pendingEngine).toEqual(edit);
      expect(view().button('revert')!.disabled).toBeFalse();

      await view().click('retry changes');
      expect(sent).toEqual([edit, edit]);

      status = ready;
      view().click('revert');
      await settle();
      expect(controller.pendingEngine).toEqual({});
      expect(view().button('revert')).toBeUndefined();
      expect(alertText(view().markup)).toBeUndefined();
    } finally {
      dispose();
    }
  });

  test('a managed server stopping mid-preparation releases the candidate and says why', async () => {
    const { controller, dispose, view } = await staged({
      updateServerSettings: async () => serverResponse(edit, loading, true),
    });
    try {
      await view().click('apply changes');
      expect(controller.enginePreparationActive).toBeTrue();

      engine.publish({ status: 'stopped', managed: true });
      await settle();
      const interrupted = formatReadinessMessage(getReadinessMessage('preparation_interrupted'));
      expect(controller.pendingEngine).toEqual({});
      expect(controller.enginePreparationActive).toBeFalse();
      expect(controller.engineApplyError).toBe(interrupted);
      expect(alertText(view().markup)).toBe(interrupted);
    } finally {
      dispose();
    }
  });
});

test('loading messages are informational while explicit failures retain precedence', () => {
  expect(enginePreparationPhase({ current: 'whisper', status: 'loading', message: 'Faster-Whisper runtime is stopping.' })).toBe('preparing');
  expect(enginePreparationPhase({ current: 'whisper', status: 'loading', pending: { engine: 'whisper', status: 'error', message: 'Failed.' } })).toBe('failed');
  expect(enginePreparationPhase({ current: 'whisper', status: 'ready', pending: { engine: 'whisper', status: 'loading', message: 'Loading selected model.' } })).toBe('preparing');
});
