<script lang="ts">
  import SettingsBottomSheet from '../../components/SettingsBottomSheet.svelte';
  import SettingsRow from '../../components/SettingsRow.svelte';
  import Toggle from '../../components/Toggle.svelte';
  import type { VocabularyDraft } from './vocabulary-draft.svelte';

  interface Props {
    open: boolean;
    draft: VocabularyDraft;
    hotwordsSupported: boolean;
    onClose: () => void;
  }

  let { open, draft, hotwordsSupported, onClose }: Props = $props();

  async function done(): Promise<void> {
    const saving = draft.revision;
    // Stay open after a failure, and leave a dismissed, reopened or edited sheet alone.
    if (await draft.save() && open && draft.revision === saving) onClose();
  }
</script>

<SettingsBottomSheet
  {open}
  title="Vocabulary"
  description="Names and terms Eve should recognize. Use one term per line."
  {onClose}
>
  {#if open}
    {#if !hotwordsSupported}
      <p class="settings-note" role="status">Vocabulary hints are unavailable for the current speech model.</p>
    {/if}
    <label for="settings-vocabulary" class="settings-sheet-label">Vocabulary terms</label>
    <textarea
      id="settings-vocabulary"
      data-sheet-initial-focus={hotwordsSupported ? '' : undefined}
      value={draft.text}
      oninput={(event) => draft.updateHotwordsCsl(event.currentTarget.value)}
      rows="7"
      disabled={!hotwordsSupported}
      aria-describedby="settings-vocabulary-help settings-vocabulary-count"
      class="settings-vocabulary-editor"
      placeholder="One term per line"
    ></textarea>
    <p id="settings-vocabulary-help" class="settings-note">Add names, acronyms, and product terms that are often transcribed incorrectly. Large lists can reduce recognition quality.</p>
    <SettingsRow label="Use vocabulary" description="Bias recognition toward the terms above.">
      <Toggle enabled={draft.enabled && hotwordsSupported} onchange={draft.setEnabled} label="Use vocabulary" disabled={!hotwordsSupported} />
    </SettingsRow>
    <p id="settings-vocabulary-count" class="settings-vocabulary-count" role="status">
      {draft.count} {draft.count === 1 ? 'term' : 'terms'}
      {#if draft.hasOverflowWarning} · Recognition quality may degrade with a long list.{/if}
    </p>
    {#if draft.fileMessage}<p class="settings-note" role="status">{draft.fileMessage}</p>{/if}
    <div class="settings-action-row settings-vocabulary-actions">
      <button type="button" class="settings-link" onclick={draft.importHotwords} disabled={!hotwordsSupported}>import</button>
      <button type="button" class="settings-link" onclick={() => void draft.exportHotwords()} disabled={!hotwordsSupported}>export</button>
      <span class="settings-footer-spacer"></span>
      <button type="button" class="settings-link settings-secondary-link" onclick={onClose}>cancel</button>
      <button type="button" class="settings-primary-action" onclick={done}>done</button>
    </div>
  {/if}
</SettingsBottomSheet>
