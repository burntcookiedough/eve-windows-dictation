<script lang="ts">
  import EveDropdown from '../../components/EveDropdown.svelte';
  import SettingsGroup from '../../components/SettingsGroup.svelte';
  import SettingsRow from '../../components/SettingsRow.svelte';
  import SettingsSection from '../../components/SettingsSection.svelte';
  import { hasPendingCompatibilityChanges } from '../../speech-model-presets';
  import type { DownloadedModels } from './downloaded-models.svelte';
  import { toWhisperLanguageOptions, whisperLanguageDropdownValue, whisperLanguageFromDropdown } from './engine-dropdown-options';
  import type { EngineSettings } from './engine-settings.svelte';
  import GpuPackCard from './GpuPackCard.svelte';
  import type { GpuPack } from './gpu-pack.svelte';
  import type { SettingsStore } from './settings-store.svelte';
  import TroubleshootingSettings from './TroubleshootingSettings.svelte';

  interface Props {
    store: SettingsStore;
    engine: EngineSettings;
    gpuPack: GpuPack;
    downloadedModels: DownloadedModels;
    onOpenModels: () => void;
    onRemoveModels: () => void;
    onRemoveGpuPack: () => void;
  }

  let { store, engine, gpuPack, downloadedModels, onOpenModels, onRemoveModels, onRemoveGpuPack }: Props = $props();
  let serverSettings = $derived(engine.serverSettings);
</script>

<SettingsSection title="Engine" id="settings-engine" revealOrder={3}>
  <SettingsRow label="Speech model" description="Choose and prepare a speech model.">
    <button type="button" class="settings-link settings-model-link" onclick={onOpenModels}>
      <span>{engine.speechModelSummary}</span><span class="settings-chevron" aria-hidden="true">›</span>
    </button>
  </SettingsRow>
  {#if engine.engineFailureMessage}
    <p data-settings-readiness role="alert" class="settings-engine-message" data-state="error">{engine.engineFailureMessage}</p>
  {:else if engine.enginePendingMessage}
    <p data-settings-readiness class="settings-engine-message" data-state="pending">{engine.enginePendingMessage}</p>
  {/if}

  <GpuPackCard {gpuPack} {engine} onRemove={onRemoveGpuPack} />

  <SettingsGroup
    title="Advanced"
    id="advanced-settings-heading"
    variant="content"
    collapsible
    summary={engine.advancedSettingsSummary}
    open={engine.advancedSettingsNeedAttention}
  >
    <div data-advanced-settings class="settings-advanced">
      <SettingsRow label="Downloaded models" description="Free disk space used by speech models Eve downloaded.">
        <button type="button" data-model-remove class="settings-link" onclick={onRemoveModels} disabled={downloadedModels.operating}>
          {downloadedModels.operating ? 'removing…' : 'remove downloaded models'}
        </button>
      </SettingsRow>
      {#if downloadedModels.message}
        <p data-model-removal-status role="status" class="settings-note">
          {downloadedModels.message}
          {#if downloadedModels.offerDownload}
            <button type="button" class="settings-link" onclick={onOpenModels}>choose model</button>
          {/if}
        </p>
      {/if}
      {#if !engine.serverConnected}
        <p class="settings-note">Language settings are available once speech setup finishes.</p>
      {:else if !serverSettings}
        <p class="settings-note">Loading speech settings…</p>
      {:else}
        <div id="compatibility-controls" data-compatibility-controls>
          {#if serverSettings.whisper_language && engine.isVisible(serverSettings.whisper_language)}
            <SettingsRow label="Language" description={serverSettings.whisper_language.description ?? 'Language hint for transcription.'}>
              <EveDropdown
                label={serverSettings.whisper_language.label}
                value={whisperLanguageDropdownValue(engine.getSettingValue('whisper_language'))}
                options={toWhisperLanguageOptions(engine.getOptions('whisper_language'), engine.getSettingValue('whisper_language'))}
                onchange={(value) => engine.updateEngineSetting('whisper_language', whisperLanguageFromDropdown(value))}
              />
            </SettingsRow>
          {/if}
        </div>
      {/if}
    </div>
  </SettingsGroup>

  <TroubleshootingSettings {store} {engine} />

  {#if engine.serverConnected && serverSettings}
    {#if hasPendingCompatibilityChanges(engine.pendingEngine, engine.stagedPreset)}
      <div data-compatibility-footer class="settings-pending-actions">
        <p>These changes require reloading the speech model.</p>
        {#if !engine.stagedPreset}
          <div class="settings-action-row">
            <button type="button" class="settings-link" onclick={() => engine.applyEngineSettings()} disabled={engine.engineApplying || engine.enginePreparationActive || engine.refreshingCommittedSettings}>
              {engine.engineApplying || engine.enginePreparationActive ? 'preparing…' : engine.preparationFailed ? 'retry changes' : 'apply changes'}
            </button>
            <button type="button" class="settings-link settings-secondary-link" onclick={engine.revertEngineSettings} disabled={engine.engineApplying || engine.engineRevertDisabled}>revert</button>
          </div>
        {/if}
        {#if engine.engineApplyError}<p role="alert" data-state="error">{engine.engineApplyError}</p>{/if}
      </div>
    {/if}
  {/if}
</SettingsSection>
