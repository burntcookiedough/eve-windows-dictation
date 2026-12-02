<script lang="ts">
  import type { EngineStatus, ModelCatalogItem, ModelDownloadState } from '$shared/types';
  import { presetPatch, speechModelPresetsFromCatalog, type SpeechModelPreset } from '../../../src/renderer/app/speech-model-presets';
  import { clearAppliedEngineSettings, mergeEngineSettingsPatch } from '../../../src/renderer/app/engine-settings-transaction';
  import SettingsGroup from '../../../src/renderer/app/components/SettingsGroup.svelte';
  import SettingsRow from '../../../src/renderer/app/components/SettingsRow.svelte';
  import SettingsSection from '../../../src/renderer/app/components/SettingsSection.svelte';
  import SpeechModelChooser from '../../../src/renderer/app/components/SpeechModelChooser.svelte';
  import SpeechModelSelectionSheet from '../../../src/renderer/app/components/SpeechModelSelectionSheet.svelte';
  import Toggle from '../../../src/renderer/app/components/Toggle.svelte';
  import EveDropdown from '../../../src/renderer/app/components/EveDropdown.svelte';

  type FixtureState = 'ready' | 'preparing' | 'error';

  const params = new URLSearchParams(globalThis.location.search);
  const fixtureState = (params.get('state') ?? 'ready') as FixtureState;
  const fixtureView = params.get('view') ?? 'all';
  let compatibilityNeedsAttention = $state(params.get('compatibility') === 'expanded');
  const fixtureCatalog: ModelCatalogItem[] = [
    {
      model: 'large-v3-turbo',
      label: 'Recommended Multilingual',
      summary: 'A balanced multilingual option.',
      repo_id: 'example/large-v3-turbo',
      size_gb: 1.5,
      language_label: 'Multilingual',
      languages: ['en', 'fr', 'de'],
      supports_hotwords: true,
    },
    {
      model: 'large-v3',
      label: 'Maximum Multilingual Accuracy',
      summary: 'A larger multilingual option for quality-focused use.',
      repo_id: 'example/large-v3',
      size_gb: 2.9,
      language_label: 'Multilingual',
      languages: ['en', 'fr', 'de'],
      supports_hotwords: true,
    },
    {
      model: 'small',
      label: 'Lightweight',
      summary: 'A smaller option for constrained hardware.',
      repo_id: 'example/small',
      size_gb: 0.5,
      language_label: 'Multilingual',
      languages: ['en', 'fr', 'de'],
      supports_hotwords: true,
    },
  ];
  const fixturePresets = speechModelPresetsFromCatalog(fixtureCatalog);
  let selectedPreset = $state<SpeechModelPreset>(
    fixtureState === 'ready'
      ? fixturePresets[0]!
      : fixturePresets[1]!,
  );

  const currentPreset = fixturePresets[0]!;
  const targetPreset = fixturePresets[1]!;
  const currentEngineStatus: EngineStatus = {
    current: 'whisper',
    status: 'ready',
    info: {
      id: 'whisper',
      name: 'Faster-Whisper',
      model: currentPreset.model,
      supports_hotwords: true,
      languages: ['en', 'fr', 'de'],
      model_size_gb: currentPreset.sizeGb,
      gpu_name: 'Fixture GPU',
      gpu_vram_gb: 16,
    },
  };

  const engineStatus: EngineStatus = fixtureState === 'preparing'
    ? { ...currentEngineStatus, pending: { engine: 'whisper', model: targetPreset.model, status: 'loading', message: 'Loading selected model' } }
    : fixtureState === 'error'
      ? { ...currentEngineStatus, pending: { engine: 'whisper', model: targetPreset.model, status: 'error', message: 'Selected model could not be prepared' } }
      : currentEngineStatus;

  const modelDownload: ModelDownloadState = fixtureState === 'preparing'
    ? {
        model: targetPreset.model,
        size_gb: targetPreset.sizeGb,
        status: 'downloading',
        phase: 'downloading',
        progress_percent: 62,
        downloaded_bytes: 1000000000,
        total_bytes: 1600000000,
        bytes_per_second: 3000000,
        eta_seconds: 120,
        current_file: 'model weights',
      }
    : fixtureState === 'error'
      ? {
          model: targetPreset.model,
          size_gb: targetPreset.sizeGb,
          status: 'error',
          phase: 'error',
          detail: 'The fixture selected-model preparation failed.',
        }
      : {
          model: currentPreset.model,
          size_gb: currentPreset.sizeGb,
          status: 'ready',
          phase: 'ready',
          cached: true,
        };

  let modelSheetOpen = $state(false);
  let modelSheetPending = $state<SpeechModelPreset | null>(null);
  let modelSheetPreparing = $state(false);
  let modelSheetApplyCalls = $state<string[]>([]);
  let pendingEngineSettings = $state<Record<string, unknown>>({ whisper_device: 'cuda', whisper_language: 'en' });
  let modelSheetApplyPatches = $state<Record<string, unknown>[]>([]);
  let advancedApplyPatches = $state<Record<string, unknown>[]>([]);
  let advancedApplyError = $state('');
  const committedAdvancedSettings = { whisper_device: 'cpu', whisper_language: 'auto' };
  let modelSheetSelected = $derived(modelSheetPending ?? currentPreset);
  let modelSheetEngineStatus = $derived(
    modelSheetPreparing && modelSheetPending
      ? {
          ...currentEngineStatus,
          pending: { engine: 'whisper' as const, model: modelSheetPending.model, status: 'loading' as const, message: 'Fixture preparation started.' },
        }
      : currentEngineStatus
  );
  let modelSheetDownload = $derived<ModelDownloadState>(
    modelSheetPreparing && modelSheetPending
      ? {
          model: modelSheetPending.model,
          size_gb: modelSheetPending.sizeGb,
          status: 'downloading',
          phase: 'downloading',
          progress_percent: 20,
          downloaded_bytes: 300000000,
          total_bytes: 1500000000,
          bytes_per_second: 3000000,
          eta_seconds: 400,
          current_file: 'fixture model weights',
        }
      : {
          model: currentPreset.model,
          size_gb: currentPreset.sizeGb,
          status: 'ready',
          phase: 'ready',
          cached: true,
        }
  );

  function selectPreset(preset: SpeechModelPreset): void {
    selectedPreset = preset;
  }

  function useModelSheetPreset(preset: SpeechModelPreset): void {
    const patch = presetPatch(preset);
    modelSheetPending = preset;
    modelSheetPreparing = true;
    pendingEngineSettings = mergeEngineSettingsPatch(pendingEngineSettings, patch);
    modelSheetApplyCalls = [...modelSheetApplyCalls, preset.model];
    modelSheetApplyPatches = [...modelSheetApplyPatches, patch];
  }

  function applyAdvancedSettings(requestedPatch: Record<string, unknown> = pendingEngineSettings): void {
    const patch = Object.fromEntries(Object.entries(requestedPatch));
    advancedApplyPatches = [...advancedApplyPatches, patch];
    if (advancedApplyPatches.length === 1) {
      advancedApplyError = 'Fixture request failed. Retry the staged changes.';
      return;
    }
    pendingEngineSettings = clearAppliedEngineSettings(pendingEngineSettings, patch);
    advancedApplyError = '';
  }

  function revertModelSheetPreset(): void {
    modelSheetPending = null;
    modelSheetPreparing = false;
  }
</script>

<div class="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[#08090a] text-zinc-100">
  <input type="checkbox" hidden aria-label="Fixture Advanced attention state" data-fixture-compatibility-attention bind:checked={compatibilityNeedsAttention} />
  <header class="flex h-12 shrink-0 items-center justify-between gap-3 px-4 sm:px-6">
    <h1 class="text-sm font-semibold text-zinc-100">Phase 2 Settings fixture</h1>
    <span data-fixture-state class="rounded-full border border-white/10 px-2.5 py-1 text-[11px] text-zinc-400">{fixtureState}</span>
  </header>

  <main data-fixture-main class="min-h-0 min-w-0 flex-1 overflow-hidden">
    <div class="flex h-full min-h-0 min-w-0 w-full justify-center px-4 sm:px-6">
      <div data-fixture-scroll-owner class="min-h-0 min-w-0 w-full max-w-[640px] overflow-x-hidden overflow-y-auto overscroll-contain pr-2 [overflow-anchor:none] [scroll-behavior:auto]">
        <div class="space-y-7 pb-8">
          {#if fixtureView === 'general' || fixtureView === 'all'}
            <SettingsSection title="General" description="Shortcuts, audio, dictation, vocabulary, and app behavior." variant="content">
              <div data-fixture-general class="space-y-6">
                <SettingsGroup title="Shortcuts &amp; activation">
                  <SettingsRow label="Fast dictation hotkey" description="Start or stop fast dictation">
                    <button type="button" class="min-h-9 cursor-pointer rounded-lg bg-zinc-800 px-3 py-2 text-xs font-mono text-zinc-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-100">Ctrl+Win</button>
                  </SettingsRow>
                  <SettingsRow label="Activation mode" description="Hold-to-talk or toggle on/off">
                    <div class="grid min-h-9 w-full max-w-full grid-cols-2 rounded-lg bg-zinc-800 p-1 sm:w-[120px]">
                      <button type="button" aria-pressed="true" class="cursor-pointer rounded-md text-xs text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-100">Hold</button>
                      <button type="button" aria-pressed="false" class="cursor-pointer rounded-md text-xs text-zinc-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-100">Toggle</button>
                    </div>
                  </SettingsRow>
                </SettingsGroup>

                <SettingsGroup title="Audio">
                  <SettingsRow label="Input device" description="Select microphone for recording">
                    <EveDropdown label="Input device" value="default" options={[{ value: 'default', label: 'Default' }]} onchange={() => undefined} />
                  </SettingsRow>
                </SettingsGroup>

                <SettingsGroup title="Dictation/output">
                  <SettingsRow label="Append period" description="Add a period at the end of transcriptions">
                    <Toggle enabled={false} label="Append period" />
                  </SettingsRow>
                  <SettingsRow label="Language" description="Language hint for transcription">
                    <EveDropdown label="Language" value="auto" options={[{ value: 'auto', label: 'Auto-detect' }]} onchange={() => undefined} />
                  </SettingsRow>
                </SettingsGroup>

                <SettingsGroup title="Hotwords" description="Keep important names and terms recognizable.">
                  <SettingsRow label="Enable hotwords" description="Bias transcription toward your custom terms">
                    <Toggle enabled label="Enable hotwords" />
                  </SettingsRow>
                  <div data-fixture-hotwords-editor class="p-4">
                    <label for="fixture-hotwords" class="block text-sm text-zinc-200">Custom hotwords (comma-separated)</label>
                    <p id="fixture-hotwords-help" class="mt-1 text-xs leading-5 text-zinc-500">Add product names, acronyms, and proper nouns that are often transcribed incorrectly.</p>
                    <textarea id="fixture-hotwords" aria-describedby="fixture-hotwords-help" class="mt-3 min-h-24 w-full max-w-full rounded-lg border border-zinc-700 bg-zinc-800 p-3 text-sm text-zinc-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-100" rows="3">Eve, Electron, Svelte, Whisper</textarea>
                    <div class="mt-3 flex min-w-0 flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <p class="min-w-0 text-xs text-amber-300">4 terms · Recognition quality may degrade with very long lists.</p>
                      <div class="flex min-w-0 flex-wrap gap-2">
                        <button type="button" class="min-h-9 cursor-pointer rounded-lg bg-zinc-800 px-3 py-2 text-xs text-zinc-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-100">Import</button>
                        <button type="button" class="min-h-9 cursor-pointer rounded-lg bg-zinc-800 px-3 py-2 text-xs text-zinc-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-100">Export</button>
                      </div>
                    </div>
                  </div>
                </SettingsGroup>

                <SettingsGroup title="App behavior">
                  <SettingsRow label="Auto-copy" description="Copy transcription to clipboard automatically"><Toggle enabled label="Auto-copy" /></SettingsRow>
                  <SettingsRow label="Auto-paste" description="Paste transcription into active window"><Toggle enabled label="Auto-paste" /></SettingsRow>
                  <SettingsRow label="Start minimized" description="Hide main window on application launch"><Toggle enabled={false} label="Start minimized" /></SettingsRow>
                </SettingsGroup>
              </div>
            </SettingsSection>
          {/if}

          {#if fixtureView === 'speech' || fixtureView === 'all'}
            <SettingsSection title="Speech model" variant="content">
              <SpeechModelChooser
                presets={fixturePresets}
                selected={selectedPreset}
                engineStatus={engineStatus}
                modelDownload={modelDownload}
                preparationFailed={fixtureState === 'error'}
                onSelect={selectPreset}
              >
                {#snippet children()}
                  {#if fixtureState === 'ready'}
                    <p data-fixture-preparation-status class="text-xs leading-5 text-emerald-300">Current model is ready. No preparation is pending.</p>
                  {:else if fixtureState === 'preparing'}
                    <p data-fixture-preparation-status class="text-xs leading-5 text-amber-300">Selected model is preparing; the current engine remains active until the selected model is ready.</p>
                    <div class="mt-3 flex flex-wrap items-center gap-2">
                      <button type="button" class="min-h-9 cursor-pointer rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-100">Preparing…</button>
                      <button type="button" class="min-h-9 cursor-pointer rounded-lg border border-zinc-700 px-3 py-2 text-xs text-zinc-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-100">Revert</button>
                    </div>
                  {:else if fixtureState === 'error'}
                    <p data-fixture-preparation-status class="text-xs leading-5 text-red-300">Preparation failed. Retry or revert your selected model.</p>
                    <div class="mt-3 flex flex-wrap items-center gap-2">
                      <button type="button" class="min-h-9 cursor-pointer rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-100">Retry preparation</button>
                      <button type="button" class="min-h-9 cursor-pointer rounded-lg border border-zinc-700 px-3 py-2 text-xs text-zinc-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-100">Revert</button>
                    </div>
                  {/if}
                {/snippet}
              </SpeechModelChooser>
            </SettingsSection>

            <SettingsSection
              title="Advanced"
              variant="content"
              collapsible
              summary="Device cuda · Precision int8"
              open={compatibilityNeedsAttention}
            >
              <div data-fixture-compatibility class="min-w-0 p-4">
                <div id="fixture-compatibility-controls" data-fixture-compatibility-controls class="divide-y divide-white/[0.08] border-t border-white/[0.08] pt-2">
                  <SettingsRow label="Whisper model" description="Raw compatibility model"><EveDropdown label="Whisper model" value="large-v3-turbo" options={[{ value: 'large-v3-turbo', label: 'large-v3-turbo' }, { value: 'large-v3', label: 'large-v3' }]} onchange={() => undefined} /></SettingsRow>
                  <SettingsRow label="Compute type" description="Precision used by Faster-Whisper"><EveDropdown label="Compute type" value="int8" options={[{ value: 'int8', label: 'int8' }, { value: 'float16', label: 'float16', disabled: true, description: 'CUDA support from the optional GPU pack is unavailable.' }, { value: 'int8_float16', label: 'int8_float16', disabled: true, description: 'CUDA support from the optional GPU pack is unavailable.' }, { value: 'int8_bfloat16', label: 'int8_bfloat16', disabled: true, description: 'CUDA support from the optional GPU pack is unavailable.' }, { value: 'float32', label: 'float32', disabled: true, description: 'CUDA support from the optional GPU pack is unavailable.' }]} onchange={() => undefined} /></SettingsRow>
                  <SettingsRow label="Language" description="Language hint for compatibility"><input aria-label="Whisper language" value="auto" class="min-h-9 w-full max-w-full rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs text-zinc-300 sm:w-28" /></SettingsRow>
                  <SettingsRow label="Device" description="Hardware device for inference"><EveDropdown label="Whisper device" value="cuda" options={[{ value: 'cuda', label: 'cuda', disabled: true, description: 'CUDA support from the optional GPU pack is unavailable.' }, { value: 'cpu', label: 'cpu' }]} onchange={() => undefined} /></SettingsRow>
                </div>
                <div data-fixture-compatibility-footer class="mt-4 border-t border-white/[0.08] pt-4">
                  <div class="flex flex-wrap items-center justify-between gap-3">
                    <p class="text-xs text-amber-300">Compatibility changes require an engine reload.</p>
                    <button type="button" data-fixture-advanced-apply onclick={() => applyAdvancedSettings()} class="min-h-9 cursor-pointer rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-100">{advancedApplyError ? 'Retry compatibility changes' : 'Apply compatibility changes'}</button>
                  </div>
                  {#if advancedApplyError}<p role="alert" data-fixture-advanced-error class="mt-2 text-xs text-red-300">{advancedApplyError}</p>{/if}
                  <p class="mt-2 text-xs text-zinc-500">Engine status: Ready · Faster-Whisper · 16 GB fixture GPU</p>
                </div>
              </div>
            </SettingsSection>
          {/if}
        </div>
      </div>
    </div>
  </main>
</div>

<button type="button" hidden data-fixture-sheet-open onclick={() => modelSheetOpen = true}>Open model sheet</button>
<span hidden data-sheet-current>{currentPreset.model}</span>
<span hidden data-sheet-pending>{modelSheetPending?.model ?? ''}</span>
<span hidden data-sheet-preparation-started>{modelSheetApplyCalls.at(-1) ?? ''}</span>
<span hidden data-model-apply-patch>{JSON.stringify(modelSheetApplyPatches.at(-1) ?? {})}</span>
<span hidden data-pending-engine-settings>{JSON.stringify(pendingEngineSettings)}</span>
<span hidden data-committed-advanced-settings>{JSON.stringify(committedAdvancedSettings)}</span>
<span hidden data-advanced-apply-patches>{JSON.stringify(advancedApplyPatches)}</span>

<SpeechModelSelectionSheet
  open={modelSheetOpen}
  serverAvailable
  presets={fixturePresets}
  selected={modelSheetSelected}
  selectedNeedsApply={modelSheetPending !== null}
  engineStatus={modelSheetEngineStatus}
  modelDownload={modelSheetDownload}
  preparationFailed={false}
  preparationActive={modelSheetPreparing}
  applying={false}
  canRevert={modelSheetPending !== null}
  revertDisabled={modelSheetPreparing}
  errorMessage=""
  onClose={() => modelSheetOpen = false}
  onUse={useModelSheetPreset}
  onRevert={revertModelSheetPreset}
/>
