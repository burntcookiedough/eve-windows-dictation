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

  // Per setting: writes run in order, and `saved` is the last confirmed value.
  type WriteQueue = { saved: Settings[keyof Settings]; unsettled: number; tail: Promise<boolean> };
  const writes = new Map<keyof Settings, WriteQueue>();

  /** Shows the value at once; resolves to whether it was saved. */
  function write<K extends keyof Settings>(key: K, value: Settings[K], failureMessage: string): Promise<boolean> {
    const queue = writes.get(key) ?? { saved: settings[key], unsettled: 0, tail: Promise.resolve(true) };
    writes.set(key, queue);
    settings[key] = value;

    async function send(): Promise<boolean> {
      let saved = true;
      try {
        await window.murmurMain.updateSetting(key, value);
        queue.saved = value;
      } catch {
        saved = false;
        toast(failureMessage, 'error');
      }
      queue.unsettled -= 1;
      // A newer write, queued or made elsewhere, owns the shown value.
      if (queue.unsettled === 0) {
        writes.delete(key);
        if (!saved && settings[key] === value) settings[key] = queue.saved as Settings[K];
      }
      return saved;
    }

    queue.tail = queue.unsettled++ === 0 ? send() : queue.tail.then(send);
    return queue.tail;
  }

  function updateSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<boolean> {
    return write(key, value, 'Eve could not save that setting');
  }

  function updateLaunchOnBoot(enabled: boolean): Promise<boolean> {
    return write('launchOnBoot', enabled, 'Eve could not update launch on boot');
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
