<script lang="ts">
  import type { EngineSettings } from './engine-settings.svelte';
  import { formatGpuPackSize, getGpuPackProgress, type GpuPack } from './gpu-pack.svelte';

  interface Props {
    gpuPack: GpuPack;
    engine: EngineSettings;
    onRemove: () => void;
  }

  let { gpuPack, engine, onRemove }: Props = $props();
  let gpuPackState = $derived(gpuPack.state);
  let gpuPackOperating = $derived(gpuPack.operating);
  let gpuPackActionError = $derived(gpuPack.actionError);
  let sharedServerState = $derived(engine.sharedServerState);
  let gpuFallbackWarning = $derived(engine.gpuFallbackWarning);
</script>

<div data-gpu-pack-card class="settings-gpu-support">
  <div class="settings-gpu-heading">
    <span>Optional GPU support</span>
    {#if gpuPackState?.status === 'downloading'}
      <span>{getGpuPackProgress(gpuPackState)}%</span>
    {:else if gpuPackState?.status === 'missing'}
      <div class="settings-gpu-actions">
      <button
        type="button"
        data-gpu-pack-action
        class="settings-link settings-gpu-action"
        onclick={gpuPack.installGpuPack}
        disabled={gpuPackOperating}
        aria-busy={gpuPackOperating}
      >
        {gpuPackOperating ? 'starting…' : 'download GPU support'}
      </button>
        <button
          type="button"
          data-gpu-pack-remove
          class="settings-link settings-gpu-action"
          onclick={onRemove}
          disabled={gpuPackOperating}
          aria-busy={gpuPackOperating}
        >
          remove
        </button>
      </div>
    {:else if gpuPackState?.status === 'ready'}
      <div class="settings-gpu-actions">
        <button
          type="button"
          data-gpu-pack-repair
          class="settings-link settings-gpu-action"
          onclick={gpuPack.repairGpuPack}
          disabled={gpuPackOperating}
          aria-busy={gpuPackOperating}
        >
          {gpuPackOperating ? 'working…' : 'repair'}
        </button>
        <button
          type="button"
          data-gpu-pack-remove
          class="settings-link settings-gpu-action"
          onclick={onRemove}
          disabled={gpuPackOperating}
          aria-busy={gpuPackOperating}
        >
          remove
        </button>
      </div>
    {:else if gpuPackState?.status === 'failed'}
      <div class="settings-gpu-actions">
        {#if gpuPackState.code === 'pack_invalid' || gpuPackState.code === 'integrity_failed'}
          <button type="button" data-gpu-pack-repair class="settings-link settings-gpu-action"
            onclick={gpuPack.repairGpuPack} disabled={gpuPackOperating} aria-busy={gpuPackOperating}>
            {gpuPackOperating ? 'working…' : 'repair'}
          </button>
        {:else if gpuPackState.retryable}
        <button
          type="button"
          data-gpu-pack-action
          class="settings-link settings-gpu-action"
          onclick={gpuPack.installGpuPack}
          disabled={gpuPackOperating}
          aria-busy={gpuPackOperating}
        >
          {gpuPackOperating ? 'starting…' : 'try again'}
        </button>
        {/if}
          <button
            type="button"
            data-gpu-pack-remove
            class="settings-link settings-gpu-action"
            onclick={onRemove}
            disabled={gpuPackOperating}
            aria-busy={gpuPackOperating}
          >
            remove
          </button>
      </div>
    {/if}
  </div>
  <p data-gpu-pack-status>
    {#if !gpuPackState}
      Checking GPU support…
    {:else if gpuPackState.status === 'unavailable'}
      GPU support is unavailable; CPU remains available.
    {:else if gpuPackState.status === 'missing'}
      CUDA support is not installed; CPU remains available.
    {:else if gpuPackState.status === 'downloading'}
      Downloading {formatGpuPackSize(gpuPackState.receivedBytes)} of {formatGpuPackSize(gpuPackState.totalBytes)}.
    {:else if gpuPackState.status === 'validating'}
      Verifying downloaded GPU files…
    {:else if gpuPackState.status === 'ready'}
      {sharedServerState?.runtime?.pack_id === gpuPackState.packId
        ? sharedServerState.runtime?.effective_device === 'cuda'
          ? 'Installed · GPU active.'
          : sharedServerState.runtime?.effective_device === 'cpu'
            ? 'Installed · CPU fallback is active. Your device preference is unchanged.'
            : 'Installed · the speech server has not reported its active device.'
        : gpuFallbackWarning
          ? gpuFallbackWarning.message
          : 'Installed · restart Eve to use GPU support.'}
    {:else if gpuPackState.code === 'busy'}
      Another operation or running speech server is using GPU support. Stop the server through its owner, then retry.
    {:else if gpuPackState.code === 'insufficient_space'}
      Not enough disk space to install GPU support. Free space on the application data drive, then retry.
    {:else if gpuPackState.code === 'space_unknown'}
      Could not verify available disk space. Check that application storage is available, then retry.
    {:else if gpuPackState.code === 'integrity_failed' || gpuPackState.code === 'pack_invalid'}
      GPU files did not pass integrity checks.
    {:else if gpuPackState.code === 'download_failed'}
      The GPU support download was interrupted.
    {:else}
      Eve could not verify GPU support.
    {/if}
  </p>
  {#if gpuPackState?.status === 'downloading'}
    <progress value={getGpuPackProgress(gpuPackState)} max="100" aria-label="GPU support download progress"></progress>
  {/if}
  {#if gpuPackActionError}<p role="alert">{gpuPackActionError}</p>{/if}
  <p class="settings-note">Runtime: {engine.currentRuntimeSummary}. Installing support does not change the selected device.</p>
</div>
