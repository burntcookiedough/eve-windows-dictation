<script lang="ts">
  import SettingsGroup from '../../components/SettingsGroup.svelte';
  import SettingsRow from '../../components/SettingsRow.svelte';
  import SettingsSection from '../../components/SettingsSection.svelte';
  import Toggle from '../../components/Toggle.svelte';
  import { toast } from '$lib/toast.svelte';
  import type { SettingsStore } from './settings-store.svelte';

  let { store }: { store: SettingsStore } = $props();
  let settings = $derived(store.values);
  let dataResetPending = $state(false);

  async function deleteAllEveData() {
    if (dataResetPending) return;
    dataResetPending = true;
    try {
      dataResetPending = await window.murmurMain.deleteAllEveData();
    } catch {
      dataResetPending = false;
      toast('Eve could not start the data reset', 'error');
    }
  }
</script>

<SettingsSection title="App" id="settings-app" revealOrder={4}>
  <SettingsRow label="Open at login" description="Start Eve when you sign in to Windows.">
    <Toggle enabled={settings.launchOnBoot} onchange={(value) => void store.updateLaunchOnBoot(value)} label="Open at login" />
  </SettingsRow>
  <SettingsRow label="Start in tray" description="Open Eve minimized to the system tray.">
    <Toggle enabled={settings.startMinimized} onchange={(value) => store.updateSetting('startMinimized', value)} label="Start in tray" />
  </SettingsRow>
  <SettingsRow label="Appearance" description="Choose a dark or light window theme.">
    <div class="settings-segments" role="group" aria-label="Appearance">
      <button type="button" class="settings-segment" class:selected={settings.appearance === 'dark'} aria-pressed={settings.appearance === 'dark'} onclick={() => store.updateSetting('appearance', 'dark')}>dark</button>
      <button type="button" class="settings-segment" class:selected={settings.appearance === 'light'} aria-pressed={settings.appearance === 'light'} onclick={() => store.updateSetting('appearance', 'light')}>light</button>
    </div>
  </SettingsRow>
  <SettingsGroup
    title="Advanced"
    id="app-advanced-heading"
    variant="content"
    collapsible
    summary={settings.checkForUpdates ? 'Daily update check on' : 'Daily update check off'}
  >
    <SettingsRow
      label="Check for updates"
      description="Check GitHub Releases once a day for new Eve versions. GitHub sees your IP address and that Eve is running; no other identifiers or telemetry are sent."
    >
      <Toggle
        enabled={settings.checkForUpdates}
        onchange={(value) => store.updateSetting('checkForUpdates', value)}
        label="Check for updates"
      />
    </SettingsRow>
    <SettingsRow
      label="Delete all Eve data"
      description="Erase your Eve profile and remove optional GPU support, then restart Eve."
    >
      <button type="button" class="settings-link" onclick={deleteAllEveData} disabled={dataResetPending}>
        Delete all Eve data
      </button>
    </SettingsRow>
  </SettingsGroup>
</SettingsSection>
