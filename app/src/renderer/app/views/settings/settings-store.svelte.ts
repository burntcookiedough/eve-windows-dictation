import { toast } from '$lib/toast.svelte';
import { DEFAULT_SETTINGS, type Settings } from '$shared/types';

/** Saved app settings, as every Settings section reads and edits them. */
export function createSettingsStore() {
  // Local settings state - loaded from main process on mount
  let settings = $state<Settings>({
    ...DEFAULT_SETTINGS,
    hotkey: { ...DEFAULT_SETTINGS.hotkey },
    longHotkey: { ...DEFAULT_SETTINGS.longHotkey },
  });
  let settingsLoaded = $state(false);

  /** Resolves to the saved settings, or null when they could not be read. */
  async function load(): Promise<Settings | null> {
    try {
      const loadedSettings = await window.murmurMain.getSettings();
      settings = loadedSettings;
      settingsLoaded = true;
      return loadedSettings;
    } catch (error) {
      console.error('Failed to load settings:', error);
      settingsLoaded = true;
      toast('Failed to load saved settings', 'error');
      return null;
    }
  }

  async function updateSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
    const previous = settings[key];
    settings[key] = value;
    try {
      await window.murmurMain.updateSetting(key, value);
    } catch {
      if (settings[key] === value) {
        settings[key] = previous;
      }
      toast('Eve could not save that setting', 'error');
    }
  }

  async function updateLaunchOnBoot(enabled: boolean) {
    const previous = settings.launchOnBoot;
    settings.launchOnBoot = enabled;
    try {
      await window.murmurMain.updateSetting('launchOnBoot', enabled);
    } catch {
      settings.launchOnBoot = previous;
      toast('Eve could not update launch on boot', 'error');
    }
  }

  return {
    get values() { return settings; },
    get loaded() { return settingsLoaded; },
    load,
    updateSetting,
    updateLaunchOnBoot,
  };
}

export type SettingsStore = ReturnType<typeof createSettingsStore>;
