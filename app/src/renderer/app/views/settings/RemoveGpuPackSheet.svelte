<script lang="ts">
  import SettingsBottomSheet from '../../components/SettingsBottomSheet.svelte';
  import type { GpuPack } from './gpu-pack.svelte';

  interface Props {
    open: boolean;
    gpuPack: GpuPack;
    onClose: () => void;
  }

  let { open, gpuPack, onClose }: Props = $props();
</script>

<SettingsBottomSheet
  {open}
  title="Remove GPU support?"
  description="Remove downloaded GPU support files. Eve will use CPU for speech recognition until GPU support is downloaded again."
  {onClose}
>
  {#if open}
    <p class="settings-note">
      This removes local CUDA components. Your settings and downloaded models are not changed.
    </p>
    <div class="settings-action-row settings-gpu-remove-actions">
      <span class="settings-footer-spacer"></span>
      <button
        type="button"
        class="settings-link settings-secondary-link"
        onclick={onClose}
        disabled={gpuPack.operating}
        data-sheet-initial-focus
      >
        cancel
      </button>
      <button
        type="button"
        data-gpu-pack-confirm-remove
        class="settings-primary-action"
        onclick={() => gpuPack.confirmRemoveGpuPack(onClose)}
        disabled={gpuPack.operating}
        aria-busy={gpuPack.operating}
      >
        {gpuPack.operating ? 'removing…' : 'remove'}
      </button>
    </div>
  {/if}
</SettingsBottomSheet>
