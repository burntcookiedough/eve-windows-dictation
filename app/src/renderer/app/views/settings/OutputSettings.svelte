<script lang="ts">
  import EveDropdown from '../../components/EveDropdown.svelte';
  import SettingsRow from '../../components/SettingsRow.svelte';
  import SettingsSection from '../../components/SettingsSection.svelte';
  import { parseHotwordsCsl } from '$shared/hotwords';
  import type { DeliveryMode } from '$shared/types';
  import type { SettingsStore } from './settings-store.svelte';

  const TEXT_OPTIONS = [
    { key: 'appendPeriod', label: 'final period', ariaLabel: 'Add final period' },
    { key: 'spokenLineBreaks', label: 'line breaks', ariaLabel: 'Spoken line breaks' },
    { key: 'appendSpace', label: 'space', ariaLabel: 'Add trailing space' },
  ] satisfies readonly { key: 'appendPeriod' | 'spokenLineBreaks' | 'appendSpace'; label: string; ariaLabel: string }[];
  const DELIVERY_OPTIONS = [
    { value: 'paste_keep_clipboard', label: 'Paste and keep my clipboard' },
    { value: 'paste_leave_text', label: 'Paste and leave text on clipboard' },
    { value: 'copy_only', label: 'Copy only' },
    { value: 'history_only', label: "Don't copy (History only)" },
  ] satisfies { value: DeliveryMode; label: string }[];

  interface Props {
    store: SettingsStore;
    hotwordsSupported: boolean;
    onOpenVocabulary: () => void;
  }

  let { store, hotwordsSupported, onOpenVocabulary }: Props = $props();
  let settings = $derived(store.values);
  let hotwordCount = $derived(parseHotwordsCsl(settings.hotwordsCsl).length);
</script>

<SettingsSection title="Output" id="settings-output" revealOrder={2}>
  <SettingsRow label="Text" description="Add a final period or trailing space. Line breaks turn “new line” and “new paragraph” into breaks.">
    <div class="settings-segments" role="group" aria-label="Text options">
      {#each TEXT_OPTIONS as option}
        <button
          type="button"
          class="settings-segment"
          class:selected={settings[option.key]}
          aria-pressed={settings[option.key]}
          aria-label={option.ariaLabel}
          onclick={() => store.updateSetting(option.key, !settings[option.key])}
        >{option.label}</button>
      {/each}
    </div>
  </SettingsRow>
  <SettingsRow label="Delivery" description="Choose what happens to finished text and your clipboard.">
    <EveDropdown
      label="Delivery"
      value={settings.delivery}
      options={DELIVERY_OPTIONS}
      onchange={(value) => store.updateSetting('delivery', value as DeliveryMode)}
    />
  </SettingsRow>
  <SettingsRow label="Vocabulary" description="Edit custom recognition terms, or import and export them.">
    <button type="button" class="settings-link settings-value-link" onclick={onOpenVocabulary}>
      {hotwordsSupported ? (settings.hotwordsEnabled ? hotwordCount + ' terms' : 'off') : 'unavailable'} <span class="settings-chevron" aria-hidden="true">›</span>
    </button>
  </SettingsRow>
</SettingsSection>
