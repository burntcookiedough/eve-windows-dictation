import Store from 'electron-store';
import { isHistoryRetention } from '../../shared/history-retention.js';
import {
  DEFAULT_SETTINGS,
  DELIVERY_MODES,
  deliveryPastes,
  type DeliveryMode,
  type HistoryRetention,
  type Hotkey,
  type Settings,
  type WindowBounds,
} from '../../shared/types.js';
import { sanitizeReleaseCheckState, type ReleaseCheckStoreState } from '../../shared/release-update.js';
import { migrateLegacySettings } from './settings-migration.js';

export type { ReleaseCheckStoreState };

// Separate store for internal app state (not user-facing settings)
const internalStore = new Store<{
  mainWindowBounds?: WindowBounds;
  releaseCheck?: ReleaseCheckStoreState;
}>({
  name: 'internal',
});

// Save translated settings together before the defaulted store writes missing keys.
const savedSettings = new Store<Record<string, unknown>>({ name: 'settings' });
const previousSettings = savedSettings.store;
const migratedSettings = migrateLegacySettings(previousSettings);
// Profiles from before onboarding already have a saved hotkey, including the default.
if (!Object.hasOwn(previousSettings, 'firstRunCompleted') && Object.hasOwn(previousSettings, 'hotkey')) {
  migratedSettings.firstRunCompleted = true;
}
if (Object.keys(migratedSettings).length > 0) savedSettings.set(migratedSettings);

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

function storedDelivery(value: unknown): DeliveryMode {
  return DELIVERY_MODES.includes(value as DeliveryMode) ? value as DeliveryMode : DEFAULT_SETTINGS.delivery;
}

function storedHistoryRetention(value: unknown): HistoryRetention {
  return isHistoryRetention(value) ? value : DEFAULT_SETTINGS.historyRetention;
}

// Keep the hotkey path independent of settings-file reads before foreground capture.
export let deliveryMode = storedDelivery(store.get('delivery'));
export let autoPasteEnabled = deliveryPastes(deliveryMode);
store.onDidChange('delivery', value => {
  deliveryMode = storedDelivery(value);
  autoPasteEnabled = deliveryPastes(deliveryMode);
});

/** Notify when delivery switches between pasting and copy only. */
export function onAutoPasteChange(callback: (enabled: boolean) => void): void {
  store.onDidChange('delivery', (value, previous) => {
    const enabled = deliveryPastes(storedDelivery(value));
    if (enabled !== deliveryPastes(storedDelivery(previous))) callback(enabled);
  });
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
    delivery: storedDelivery(store.get('delivery')),
    silenceTimeout: store.get('silenceTimeout'),
    appendPeriod: store.get('appendPeriod'),
    appendSpace: store.get('appendSpace'),
    spokenLineBreaks: store.get('spokenLineBreaks'),
    selectedDeviceId: store.get('selectedDeviceId'),
    firstRunCompleted: store.get('firstRunCompleted') === true,
    launchOnBoot: store.get('launchOnBoot'),
    startMinimized: store.get('startMinimized'),
    appearance: store.get('appearance') === 'light' ? 'light' : 'dark',
    checkForUpdates: store.get('checkForUpdates') !== false,
    diagnosticLogs: getSetting('diagnosticLogs'),
    hotwordsEnabled: store.get('hotwordsEnabled'),
    hotwordsCsl: store.get('hotwordsCsl'),
    historyRetention: storedHistoryRetention(store.get('historyRetention')),
  };
}

export function getSetting<K extends keyof Settings>(key: K): Settings[K] {
  if (key === 'hotkey' || key === 'longHotkey') {
    return getStoredHotkey(key) as Settings[K];
  }
  if (key === 'historyRetention') {
    return storedHistoryRetention(store.get(key)) as Settings[K];
  }
  if (key === 'diagnosticLogs') return (store.get(key) === true) as Settings[K];
  return store.get(key);
}

export function updateSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  store.set(key, value);
}

// Window bounds persistence (internal, not user-facing)
export function getMainWindowBounds(): WindowBounds | undefined {
  return internalStore.get('mainWindowBounds');
}

export function setMainWindowBounds(bounds: WindowBounds): void {
  internalStore.set('mainWindowBounds', bounds);
}

export function getReleaseCheckState(): ReleaseCheckStoreState {
  return sanitizeReleaseCheckState(internalStore.get('releaseCheck'));
}

export function setReleaseCheckState(state: ReleaseCheckStoreState): void {
  internalStore.set('releaseCheck', state);
}
