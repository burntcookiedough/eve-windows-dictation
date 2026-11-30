import Store from 'electron-store';
import { DEFAULT_SETTINGS, type Settings, type Hotkey, type WindowBounds } from '../../shared/types.js';
import { applyLegacySettingsMigration, type MigratableSettingsStore } from './settings-migration.js';

// Separate store for internal app state (not user-facing settings)
const internalStore = new Store<{ mainWindowBounds?: WindowBounds }>({
  name: 'internal',
});

// Read the file as found before defaults are merged in (and written back), so the
// migration can tell keys the user saved from defaults.
const storedBeforeDefaults = { ...new Store<Record<string, unknown>>({ name: 'settings' }).store };

const store = new Store<Settings>({
  name: 'settings',
  defaults: DEFAULT_SETTINGS,
  migrations: {
    // Migrate from string hotkey to object hotkey
    '1.0.0': (store) => {
      const hotkey = store.get('hotkey');
      if (typeof hotkey === 'string') {
        // Reset to default if old string format
        store.set('hotkey', DEFAULT_SETTINGS.hotkey);
      }
    },
  },
});

// Translate settings saved by earlier builds before anything reads them.
applyLegacySettingsMigration(store as unknown as MigratableSettingsStore, storedBeforeDefaults);

// Keep the hotkey path independent of settings-file reads before foreground capture.
export let autoPasteEnabled = store.get('autoPaste');
store.onDidChange('autoPaste', value => {
  autoPasteEnabled = value ?? DEFAULT_SETTINGS.autoPaste;
});

export function onAutoPasteChange(callback: (enabled: boolean) => void): void {
  store.onDidChange('autoPaste', value => callback(value ?? DEFAULT_SETTINGS.autoPaste));
}

/**
 * Validate that a hotkey object has the correct shape
 */
function isValidHotkey(hotkey: unknown): hotkey is Hotkey {
  return (
    typeof hotkey === 'object' &&
    hotkey !== null &&
    typeof (hotkey as Hotkey).keycode === 'number' &&
    typeof (hotkey as Hotkey).ctrlKey === 'boolean' &&
    typeof (hotkey as Hotkey).altKey === 'boolean' &&
    typeof (hotkey as Hotkey).shiftKey === 'boolean' &&
    typeof (hotkey as Hotkey).metaKey === 'boolean'
  );
}

function getStoredHotkey(key: 'hotkey' | 'longHotkey'): Hotkey {
  const storedHotkey = store.get(key);
  return isValidHotkey(storedHotkey) ? storedHotkey : DEFAULT_SETTINGS[key];
}

export function getSettings(): Settings {
  const hotkey = getStoredHotkey('hotkey');
  const longHotkey = getStoredHotkey('longHotkey');

  // Return all settings, falling back to defaults for any missing keys
  return {
    hotkey,
    longHotkey,
    holdToTalk: store.get('holdToTalk'),
    autoCopy: store.get('autoCopy'),
    autoPaste: store.get('autoPaste'),
    restoreClipboardAfterPaste: store.get('restoreClipboardAfterPaste'),
    clipboardRestoreDelayMs: store.get('clipboardRestoreDelayMs'),
    pasteMethod: store.get('pasteMethod'),
    silenceTimeout: store.get('silenceTimeout'),
    appendPeriod: store.get('appendPeriod'),
    appendSpace: store.get('appendSpace'),
    spokenLineBreaks: store.get('spokenLineBreaks'),
    selectedDeviceId: store.get('selectedDeviceId'),
    launchOnBoot: store.get('launchOnBoot'),
    startMinimized: store.get('startMinimized'),
    appearance: store.get('appearance') === 'light' ? 'light' : 'dark',
    serverAutoStart: store.get('serverAutoStart'),
    hotwordsEnabled: store.get('hotwordsEnabled'),
    hotwordsCsl: store.get('hotwordsCsl'),
  };
}

export function getSetting<K extends keyof Settings>(key: K): Settings[K] {
  if (key === 'hotkey' || key === 'longHotkey') {
    return getStoredHotkey(key) as Settings[K];
  }
  return store.get(key);
}

export function updateSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  store.set(key, value);
}

export function updateSettings(settings: Partial<Settings>): void {
  for (const [key, value] of Object.entries(settings)) {
    store.set(key as keyof Settings, value);
  }
}

// Window bounds persistence (internal, not user-facing)
export function getMainWindowBounds(): WindowBounds | undefined {
  return internalStore.get('mainWindowBounds');
}

export function setMainWindowBounds(bounds: WindowBounds): void {
  internalStore.set('mainWindowBounds', bounds);
}
