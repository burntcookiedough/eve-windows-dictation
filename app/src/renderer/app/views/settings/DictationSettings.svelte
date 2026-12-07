<script lang="ts">
  import { onMount } from 'svelte';
  import EveDropdown from '../../components/EveDropdown.svelte';
  import SettingsRow from '../../components/SettingsRow.svelte';
  import SettingsSection from '../../components/SettingsSection.svelte';
  import { formatReadinessMessage, getReadinessMessage } from '$shared/readiness-messages';
  import type { HotkeySettings } from './hotkey-settings.svelte';
  import type { SettingsStore } from './settings-store.svelte';

  const ACTIVATION_OPTIONS = [
    { value: true, label: 'hold' },
    { value: false, label: 'toggle' },
  ] satisfies readonly { value: boolean; label: string }[];

  let { store, hotkeys }: { store: SettingsStore; hotkeys: HotkeySettings } = $props();
  let settings = $derived(store.values);

  // Input devices from system enumeration
  let inputDevices = $state<Array<{ id: string; label: string }>>([
    { id: 'default', label: 'Default' },
  ]);
  let isLoadingDevices = $state(true);
  let audioDeviceError = $state('');

  async function loadAudioDevices() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(track => track.stop());
      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = devices.filter(d => d.kind === 'audioinput');

      inputDevices = [
        { id: 'default', label: 'Default' },
        ...audioInputs
          .filter(d => d.deviceId !== 'default') // Avoid duplicate default
          .map(d => ({
            id: d.deviceId,
            label: d.label || `Microphone ${d.deviceId.slice(0, 8)}`,
          })),
      ];
      audioDeviceError = '';
    } catch (err) {
      console.error('Failed to enumerate audio devices:', err);
      const code = err instanceof DOMException ? err.name : 'AudioCaptureError';
      audioDeviceError = formatReadinessMessage(getReadinessMessage(`audio_capture_${code}`));
    } finally {
      isLoadingDevices = false;
    }
  }

  onMount(() => {
    void loadAudioDevices();
  });
</script>

<SettingsSection title="Dictation" id="settings-dictation" revealOrder={1}>
  <SettingsRow label="Quick" description="Start or stop quick dictation. Click to record a new hotkey.">
    <button type="button" class="settings-link settings-hotkey" onclick={() => hotkeys.openHotkeyCapture('quick')}>
      {hotkeys.hotkeyDisplayName}
    </button>
    {#if hotkeys.isHotkeyChanged}
      <button type="button" class="settings-link settings-secondary-link" onclick={hotkeys.resetHotkey} aria-label="Reset quick hotkey to Ctrl+Win">reset</button>
    {/if}
  </SettingsRow>
  <SettingsRow label="Long" description="Start or stop long dictation. Click to record a new hotkey.">
    <button type="button" class="settings-link settings-hotkey" onclick={() => hotkeys.openHotkeyCapture('long')}>
      {hotkeys.longHotkeyDisplayName}
    </button>
    {#if hotkeys.isLongHotkeyChanged}
      <button type="button" class="settings-link settings-secondary-link" onclick={hotkeys.resetLongHotkey} aria-label="Reset long hotkey to Ctrl+Shift+Win">reset</button>
    {/if}
  </SettingsRow>
  <SettingsRow label="Shortcut" description="Choose hold-to-talk or toggle activation.">
    <div class="settings-segments" role="group" aria-label="Shortcut activation">
      {#each ACTIVATION_OPTIONS as option}
        <button
          type="button"
          class="settings-segment"
          class:selected={settings.holdToTalk === option.value}
          aria-pressed={settings.holdToTalk === option.value}
          onclick={() => store.updateSetting('holdToTalk', option.value)}
        >{option.label}</button>
      {/each}
    </div>
  </SettingsRow>
  <SettingsRow label="Microphone" description={audioDeviceError || 'Select the microphone used for recording.'}>
    <EveDropdown
      label="Input device"
      value={settings.selectedDeviceId}
      options={inputDevices.map((device) => ({ value: device.id, label: device.label }))}
      onchange={(value) => store.updateSetting('selectedDeviceId', value)}
      disabled={isLoadingDevices}
      class="settings-device-dropdown"
    />
  </SettingsRow>
</SettingsSection>
