import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { ModelCatalogItem } from '../src/shared/types';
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

  test('keeps selection and preparation explicit in the Settings surface', () => {
    const settings = readFileSync(new URL('../src/renderer/app/views/SettingsView.svelte', import.meta.url), 'utf8');
    const settingsMarkup = settings.replace(/<script[\s\S]*?<\/script>/, '');
    const chooser = readFileSync(new URL('../src/renderer/app/components/SpeechModelChooser.svelte', import.meta.url), 'utf8');
    const modelSheet = readFileSync(new URL('../src/renderer/app/components/SpeechModelSelectionSheet.svelte', import.meta.url), 'utf8');
    const transaction = readFileSync(new URL('../src/renderer/app/engine-settings-transaction.ts', import.meta.url), 'utf8');
    expect(chooser).toContain('type="radio"');
    expect(chooser).toContain('name={`speech-model-preset-${componentId}`}');
    expect(chooser).toContain('<legend class="model-legend">Choose a speech model</legend>');
    expect(chooser).toContain('class="model-choice-control"');
    expect(chooser).not.toMatch(/(?:text|accent)-(?:emerald|sky|amber|red)-/);
    expect(chooser).not.toContain('rounded-xl');
    expect(modelSheet).toContain('data-model-sheet-actions');
    expect(modelSheet).toContain('disabled={!canUseDraft}');
    expect(settings).toContain('<SettingsBottomSheet');
    expect(settings).toContain('<SpeechModelSelectionSheet');
    expect(modelSheet).toContain('description="Runs on this machine. Nothing you say leaves it."');
    expect(settings).toContain("getSettingValue<string>('whisper_model') === preset.model");
    expect(settings).toContain('serverStatusState');
    expect(settings).toContain('shouldRetryServerSettings');
    expect(settings).toContain('shouldClearServerSettings');
    expect(settings).toContain('serverSettingsLoading');
    expect(settings).not.toContain('async function pollEngineStatus');
    expect(settings).toContain("enginePreparationPhase(sharedEngineStatus) === 'failed'");
    expect(transaction).toContain("status.pending?.status === 'error'");
    expect(settings).toContain('sharedEngineStatus?.pending?.message ?? sharedEngineStatus?.message');
    expect(modelSheet).toContain("? 'retry preparation' : 'use model'");
    expect(settingsMarkup).not.toContain('Nemotron');
    expect(settingsMarkup).not.toContain('nemotron_model');
    expect(settingsMarkup).not.toContain('nemotron_device');
    expect(settingsMarkup).not.toContain('unload_before_swap');
    expect(settings).toContain("'whisper_language'");
    const config = readFileSync(new URL('../../server/src/config.py', import.meta.url), 'utf8');
    expect(config).toContain('model_setting_options');
    expect(config).not.toContain('"medium"');
    expect(config).not.toContain('"tiny"');
    expect(settings).toContain('whisper_compute_type');
    // Speech model is the only model selector.
    expect(settings).not.toContain("options={toDropdownOptions(getOptions('whisper_model'))}");
    expect(settings).not.toContain("updateEngineSetting('whisper_model', value)");
    expect(settings).toContain('!stagedPreset');
    expect(settings).toContain('function revertEngineSettings()');
    expect(settings).toContain('pendingEngine = {};');
  });

  test('routes only an actual staged preset through model preparation and clears the full candidate on revert', () => {
    expect(stagedPresetFromPending({ whisper_compute_type: 'int8' }, SPEECH_MODEL_PRESETS)).toBeNull();
    expect(stagedPresetFromPending({ whisper_model: 'medium' }, SPEECH_MODEL_PRESETS)).toBeNull();
    expect(stagedPresetFromPending({ whisper_model: 'large-v3-turbo', whisper_compute_type: 'int8' }, SPEECH_MODEL_PRESETS)?.id).toBe('large-v3-turbo');
    expect(stagedPresetFromPending({ whisper_model: 'custom/local-model', whisper_device: 'cuda' }, SPEECH_MODEL_PRESETS)).toBeNull();
  });
});
