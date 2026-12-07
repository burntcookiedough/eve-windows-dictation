<script lang="ts">
  import { onMount } from 'svelte';
  import './settings/settings.css';
  import HotkeyCaptureModal from '../components/HotkeyCaptureModal.svelte';
  import PrimaryPage from '../components/PrimaryPage.svelte';
  import SettingsSkeleton from '../components/SettingsSkeleton.svelte';
  import SpeechModelSelectionSheet from '../components/SpeechModelSelectionSheet.svelte';
  import { toast } from '$lib/toast.svelte';
  import { presetMatchesReadyEngine } from '../speech-model-presets';
  import AppSettings from './settings/AppSettings.svelte';
  import DictationSettings from './settings/DictationSettings.svelte';
  import { createDownloadedModels } from './settings/downloaded-models.svelte';
  import EngineSettings from './settings/EngineSettings.svelte';
  import { createEngineSettings } from './settings/engine-settings.svelte';
  import { createGpuPack } from './settings/gpu-pack.svelte';
  import { createHotkeySettings } from './settings/hotkey-settings.svelte';
  import OutputSettings from './settings/OutputSettings.svelte';
  import RemoveGpuPackSheet from './settings/RemoveGpuPackSheet.svelte';
  import RemoveModelsSheet from './settings/RemoveModelsSheet.svelte';
  import { createSettingsStore } from './settings/settings-store.svelte';
  import { createVocabularyDraft } from './settings/vocabulary-draft.svelte';
  import VocabularySheet from './settings/VocabularySheet.svelte';

  interface Props {
    onReplayIntro?: () => void;
    onRunSetup?: () => void;
    engineRequest?: number;
  }

  let { onReplayIntro = () => {}, onRunSetup, engineRequest = 0 }: Props = $props();

  const store = createSettingsStore();
  const hotkeys = createHotkeySettings(store);
  const vocabulary = createVocabularyDraft(store);
  const gpuPack = createGpuPack();
  const engine = createEngineSettings();
  const downloadedModels = createDownloadedModels(() => engine.modelCatalog);

  // One sheet is open at a time.
  let activeSheet = $state<'model' | 'vocabulary' | 'removeGpuPack' | 'removeModels' | null>(null);
  let appVersion = $state('unknown');
  let handledEngineRequest = 0;

  $effect(() => {
    if (!store.loaded || !engineRequest || engineRequest === handledEngineRequest) return;
    const heading = document.getElementById('settings-engine');
    if (!heading) return;
    handledEngineRequest = engineRequest;
    heading.tabIndex = -1;
    heading.scrollIntoView({ block: 'start' });
    heading.focus({ preventScroll: true });
  });

  onMount(() => {
    const disconnectGpuPack = gpuPack.connect();
    void store.load().then((settings) => {
      if (settings) return hotkeys.loadDisplayNames(settings);
    });
    void engine.loadServerSettings();
    void window.murmurMain.getAppVersion()
      .then((version) => (appVersion = version))
      .catch((error) => console.error('Failed to load app version:', error));

    return disconnectGpuPack;
  });

  // After onMount, so the first read is in flight when the engine effects first run.
  engine.watch();

  function openModelSheet(): void {
    activeSheet = 'model';
  }

  function openVocabularySheet(): void {
    vocabulary.begin();
    activeSheet = 'vocabulary';
  }

  function openRemoveGpuPackSheet(): void {
    if (gpuPack.beginRemoval()) activeSheet = 'removeGpuPack';
  }

  function closeSettingsSheet(): void {
    activeSheet = null;
  }

  async function copyVersionToClipboard() {
    const versionLabel = `v${appVersion}`;
    try {
      await window.murmurMain.copyToClipboard(versionLabel);
      toast(`Copied ${versionLabel}`);
    } catch {
      toast('Could not copy the version', 'error');
    }
  }
</script>

<PrimaryPage page="settings" scrollOwner="settings-page" contentClass="pb-6">
  <div class="settings-view">
    {#if store.loaded}
      <header class="settings-page-header" data-r style="--r: 0">
        <h1>Settings</h1>
        <span class="settings-mono">saved as you go</span>
      </header>

      <DictationSettings {store} {hotkeys} />
      <OutputSettings {store} hotwordsSupported={engine.hotwordsSupported} onOpenVocabulary={openVocabularySheet} />
      <EngineSettings
        {store}
        {engine}
        {gpuPack}
        {downloadedModels}
        onOpenModels={openModelSheet}
        onRemoveModels={() => activeSheet = 'removeModels'}
        onRemoveGpuPack={openRemoveGpuPackSheet}
      />
      <AppSettings {store} />

      <footer data-settings-about class="settings-footer" data-r style="--r: 5">
        <span class="settings-mono">EVE · v{appVersion}</span>
        <button type="button" class="settings-link" onclick={copyVersionToClipboard} aria-label={'Copy Eve version ' + appVersion}>copy version</button>
        <span class="settings-footer-spacer"></span>
        {#if onRunSetup}
          <button type="button" class="settings-link" onclick={onRunSetup}>Run setup again</button>
        {/if}
        <button type="button" class="settings-link" onclick={onReplayIntro}>replay intro</button>
      </footer>
    {:else}
      <SettingsSkeleton />
    {/if}
  </div>
</PrimaryPage>

<!-- Sheets and the capture modal stay outside the scrolling page so they cover the window. -->
<SpeechModelSelectionSheet
  open={activeSheet === 'model'}
  serverAvailable={engine.serverConnected && engine.serverSettings !== null}
  presets={engine.speechModelPresets}
  selected={engine.selectedPreset}
  selectedNeedsApply={engine.stagedPreset !== null && !presetMatchesReadyEngine(engine.stagedPreset, engine.sharedEngineStatus)}
  engineStatus={engine.sharedEngineStatus}
  modelDownload={engine.currentServerSnapshot?.modelDownload}
  preparationFailed={engine.preparationFailed}
  preparationActive={engine.enginePreparationActive}
  applying={engine.engineApplying || engine.refreshingCommittedSettings}
  canRevert={engine.stagedPreset !== null}
  revertDisabled={engine.engineApplying || engine.engineRevertDisabled}
  errorMessage={engine.engineApplyError}
  onClose={closeSettingsSheet}
  onUse={engine.selectPreset}
  onRevert={engine.revertEngineSettings}
/>

<VocabularySheet
  open={activeSheet === 'vocabulary'}
  draft={vocabulary}
  hotwordsSupported={engine.hotwordsSupported}
  onClose={closeSettingsSheet}
/>

<RemoveGpuPackSheet open={activeSheet === 'removeGpuPack'} {gpuPack} onClose={closeSettingsSheet} />

<RemoveModelsSheet open={activeSheet === 'removeModels'} {downloadedModels} onClose={closeSettingsSheet} />

<HotkeyCaptureModal
  isOpen={hotkeys.isHotkeyModalOpen}
  onCapture={hotkeys.handleHotkeyCapture}
  onCancel={hotkeys.handleHotkeyCancel}
/>

<style>
  .settings-view {
    min-width: 0;
    color: var(--fg, #ececec);
    font-family: "Geist", "Segoe UI Variable", sans-serif;
  }

  .settings-page-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 16px 0 26px;
  }

  .settings-page-header h1 {
    margin: 0;
    color: var(--fg2, #9b9b9b);
    font-size: 12.5px;
    font-weight: 400;
    letter-spacing: 0.02em;
  }

  .settings-view :global(.settings-section):first-of-type {
    margin-top: 26px;
  }

  .settings-mono {
    color: var(--fg3, #565656);
    font-family: "Geist Mono", ui-monospace, monospace;
    font-size: 10.5px;
    letter-spacing: 0.04em;
    text-transform: none;
  }

  :global(.settings-view .settings-section .settings-disclosure-summary) {
    color: var(--fg, #ececec);
    font-family: "Geist", "Segoe UI Variable", sans-serif;
    font-size: 13.5px;
    letter-spacing: normal;
    text-transform: none;
  }

  :global(.settings-view .settings-section .settings-disclosure-action) {
    color: var(--fg3, #565656);
    font-family: Geist, "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
    font-size: 13px;
    letter-spacing: normal;
    text-transform: lowercase;
  }

  .settings-footer {
    display: flex;
    min-width: 0;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    margin-top: 44px;
    padding: 0;
  }
</style>
