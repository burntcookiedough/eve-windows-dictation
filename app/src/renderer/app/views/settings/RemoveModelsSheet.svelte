<script lang="ts">
  import SettingsBottomSheet from '../../components/SettingsBottomSheet.svelte';
  import { closeUnlessRemoving } from '../../model-removal';
  import type { DownloadedModels } from './downloaded-models.svelte';

  interface Props {
    open: boolean;
    downloadedModels: DownloadedModels;
    onClose: () => void;
  }

  let { open, downloadedModels, onClose }: Props = $props();

  function confirm(): void {
    // Another sheet may have opened by the time removal finishes.
    void downloadedModels.confirmRemoveModels(() => {
      if (open) onClose();
    });
  }
</script>

<SettingsBottomSheet
  {open}
  title="Remove downloaded models?"
  description="Delete the speech models Eve downloaded to free disk space."
  onClose={closeUnlessRemoving(() => downloadedModels.operating, onClose)}
>
  {#if open}
    <p class="settings-note">
      Eve deletes only model folders it created itself. It keeps the model dictation is using and any model that was
      already in the shared Hugging Face cache. Other apps may also use a model Eve downloaded; they would download it again.
      A removed model downloads again when you choose it under Speech model.
    </p>
    <div class="settings-action-row">
      <span class="settings-footer-spacer"></span>
      <button type="button" class="settings-link settings-secondary-link" onclick={onClose} disabled={downloadedModels.operating} data-sheet-initial-focus>
        cancel
      </button>
      <button type="button" data-model-confirm-remove class="settings-primary-action" onclick={confirm} disabled={downloadedModels.operating} aria-busy={downloadedModels.operating}>
        {downloadedModels.operating ? 'removing…' : 'remove'}
      </button>
    </div>
  {/if}
</SettingsBottomSheet>
