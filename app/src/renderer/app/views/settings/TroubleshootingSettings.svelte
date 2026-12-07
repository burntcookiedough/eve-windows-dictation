<script lang="ts">
  import EveDropdown from '../../components/EveDropdown.svelte';
  import SettingsGroup from '../../components/SettingsGroup.svelte';
  import SettingsRow from '../../components/SettingsRow.svelte';
  import Toggle from '../../components/Toggle.svelte';
  import ServerView from '../ServerView.svelte';
  import { toast } from '$lib/toast.svelte';
  import { formatReadinessMessage, getModelProgressPhase, getReadinessMessage } from '$shared/readiness-messages';
  import type { EngineStatus } from '$shared/types';
  import { getServerStatusPhase, serverStatusState } from '../../server-status';
  import { toDropdownOptions } from './engine-dropdown-options';
  import type { EngineSettings } from './engine-settings.svelte';
  import type { SettingsStore } from './settings-store.svelte';

  let { store, engine }: { store: SettingsStore; engine: EngineSettings } = $props();
  let serverSettings = $derived(engine.serverSettings);
  let sharedServerState = $derived(engine.sharedServerState);
  let sharedEngineStatus = $derived(engine.sharedEngineStatus);
  let currentServerSnapshot = $derived(engine.currentServerSnapshot);
  let engineFailure = $derived(engine.engineFailure);
  let serverStatusLabel = $derived(engine.serverStatusLabel);

  let serverRestarting = $state(false);
  let canRestartServer = $derived(
    !serverRestarting && sharedServerState?.managed === true && sharedServerState.status === 'running'
  );

  async function restartServer(): Promise<void> {
    if (!canRestartServer) return;
    serverRestarting = true;
    try {
      await window.murmurMain.restartServer();
    } catch {
      toast('Eve could not restart the speech server', 'error');
    } finally {
      serverRestarting = false;
    }
  }

  async function openDiagnosticLogFolder() {
    try {
      if (await window.murmurMain.openDiagnosticLogFolder()) return;
    } catch {
      // Use the same message when the folder or the IPC call is unavailable.
    }
    toast('Eve could not open the log folder', 'error');
  }

  function formatEstimatedDuration(seconds: number): string {
    if (seconds < 60) {
      return `~${seconds}s`;
    }
    if (seconds < 120) {
      return `~${(seconds / 60).toFixed(1)} min`;
    }
    return `~${Math.round(seconds / 60)} min`;
  }

  function estimatedDurationTooltip(info: NonNullable<EngineStatus['info']>): string {
    const vram = info.gpu_vram_gb != null ? `${info.gpu_vram_gb.toFixed(1)} GB` : 'available';
    return [
      `${info.name} allocates GPU memory proportional to recording length.`,
      `The longer a recording runs, the more VRAM it needs.`,
      ``,
      `This estimate is derived from your GPU's ${vram} total VRAM`,
      `minus the model's base memory footprint, divided by its`,
      `per-second memory growth rate.`,
      ``,
      `Actual limits may vary depending on other GPU workloads.`,
    ].join('\n');
  }
</script>

<SettingsGroup
  title="Troubleshooting"
  id="troubleshooting-heading"
  variant="content"
  collapsible
  summary={engine.troubleshootingSummary}
  open={engine.troubleshootingNeedsAttention}
>
  <div data-settings-troubleshooting class="settings-troubleshooting">
    <SettingsRow label="Server" description={serverStatusLabel}>
      <div class="settings-server-inline" data-state={$serverStatusState.phase}>
        <span class="settings-state-mark" aria-hidden="true"></span>
        <span>{serverStatusLabel}</span>
        <button type="button" class="settings-link settings-secondary-link settings-server-restart" onclick={restartServer} disabled={!canRestartServer} aria-label="Restart managed speech server">
          {serverRestarting ? 'restarting…' : 'restart'}
        </button>
      </div>
    </SettingsRow>
    {#if engine.serverConnected && serverSettings}
      <div data-engine-internals>
        {#if serverSettings.whisper_device && engine.isVisible(serverSettings.whisper_device)}
          <SettingsRow label="Device" description="Hardware device used for speech inference.">
            <EveDropdown
              label="Whisper device"
              value={String(engine.getSettingValue('whisper_device') ?? serverSettings.whisper_device.value)}
              options={toDropdownOptions(engine.getOptions('whisper_device'))}
              onchange={(value) => engine.updateEngineSetting('whisper_device', value)}
            />
          </SettingsRow>
        {/if}
        {#if serverSettings.whisper_compute_type}
          <SettingsRow label="Precision" description={serverSettings.whisper_compute_type.description ?? 'Numeric precision used by the speech engine.'}>
            <EveDropdown
              label={serverSettings.whisper_compute_type.label}
              value={String(engine.getSettingValue('whisper_compute_type') ?? serverSettings.whisper_compute_type.value)}
              options={toDropdownOptions(engine.getWhisperComputeOptions())}
              onchange={(value) => engine.updateEngineSetting('whisper_compute_type', value)}
            />
          </SettingsRow>
        {/if}
      </div>
      {#if sharedEngineStatus}
        <div data-engine-status class="settings-engine-details">
          <div class="settings-engine-summary">
            <span>Speech model: {getServerStatusPhase(currentServerSnapshot) === 'error' || sharedEngineStatus.status === 'error' ? 'needs attention' : sharedEngineStatus.status === 'ready' && (!sharedEngineStatus.pending || sharedEngineStatus.pending.status === 'error') ? 'ready' : 'preparing'}</span>
            {#if sharedEngineStatus.info}
              <span>~{sharedEngineStatus.info.model_size_gb} GB model</span>
            {/if}
          </div>
          {#if engineFailure}
            <span>{engineFailure.formatted}</span>
          {:else if sharedEngineStatus.pending && sharedEngineStatus.pending.status !== 'error'}
            {@const download = currentServerSnapshot?.modelDownload}
            <span>{formatReadinessMessage(getReadinessMessage(getModelProgressPhase(download) ?? 'loading', { percent: download?.progress_percent }))}</span>
          {/if}
          {#if sharedEngineStatus.info}
            {#if sharedEngineStatus.info.gpu_vram_gb != null}
              <span title={sharedEngineStatus.info.gpu_name ?? 'GPU'}>{sharedEngineStatus.info.gpu_name ?? 'GPU'} · {sharedEngineStatus.info.gpu_vram_gb.toFixed(1)} GB VRAM</span>
            {/if}
            {#if sharedEngineStatus.info.estimated_max_duration_s != null}
              <span title={estimatedDurationTooltip(sharedEngineStatus.info)}>Estimated max recording: {formatEstimatedDuration(sharedEngineStatus.info.estimated_max_duration_s)}</span>
            {/if}
          {/if}
        </div>
      {/if}
    {/if}
    <div data-server-diagnostics class="settings-diagnostics">
      <SettingsRow label="Save diagnostic logs">
        <Toggle
          enabled={store.values.diagnosticLogs}
          onchange={(value) => store.updateSetting('diagnosticLogs', value)}
          label="Save diagnostic logs"
        />
      </SettingsRow>
      <SettingsRow label="Diagnostic log folder">
        <button type="button" class="settings-link" onclick={openDiagnosticLogFolder}>Open log folder</button>
      </SettingsRow>
      <p class="settings-note">
        Keep up to three small log files on this device to help troubleshoot startup and speech setup.
        The files contain no dictation, audio, clipboard contents, or personal file paths.
        Turning this off stops new entries. Delete all Eve data removes the files.
      </p>
      <ServerView />
    </div>
  </div>
</SettingsGroup>
