import { DEFAULT_SETTINGS, type Hotkey, type Settings } from '$shared/types';
import type { SettingsStore } from './settings-store.svelte';

// Default hotkey (Ctrl+Win on Windows; stored as the libuiohook Meta keycode)
const DEFAULT_HOTKEY: Hotkey = DEFAULT_SETTINGS.hotkey;

// Default long dictation hotkey (Ctrl+Shift+Win on Windows)
const DEFAULT_LONG_HOTKEY: Hotkey = DEFAULT_SETTINGS.longHotkey;

function differs(hotkey: Hotkey, fallback: Hotkey): boolean {
  return hotkey.keycode !== fallback.keycode ||
    hotkey.ctrlKey !== fallback.ctrlKey ||
    hotkey.altKey !== fallback.altKey ||
    hotkey.shiftKey !== fallback.shiftKey ||
    hotkey.metaKey !== fallback.metaKey;
}

/** Quick and Long hotkey names, capture and reset. */
export function createHotkeySettings(store: SettingsStore) {
  // Hotkey display name (human-readable)
  let hotkeyDisplayName = $state('Ctrl+Win');
  let longHotkeyDisplayName = $state('Ctrl+Shift+Win');
  let isHotkeyModalOpen = $state(false);
  let hotkeyCaptureTarget = $state<'quick' | 'long'>('quick');

  // Check if hotkey differs from default
  let isHotkeyChanged = $derived(differs(store.values.hotkey, DEFAULT_HOTKEY));
  let isLongHotkeyChanged = $derived(differs(store.values.longHotkey, DEFAULT_LONG_HOTKEY));

  async function loadDisplayNames(settings: Settings): Promise<void> {
    const displayNames = await Promise.allSettled([
      window.murmurMain.getHotkeyDisplayName(settings.hotkey),
      window.murmurMain.getHotkeyDisplayName(settings.longHotkey),
    ]);
    if (displayNames[0].status === 'fulfilled') {
      hotkeyDisplayName = displayNames[0].value;
    }
    if (displayNames[1].status === 'fulfilled') {
      longHotkeyDisplayName = displayNames[1].value;
    }
  }

  function openHotkeyCapture(target: 'quick' | 'long') {
    hotkeyCaptureTarget = target;
    isHotkeyModalOpen = true;
  }

  function handleHotkeyCapture(hotkey: Hotkey, displayName: string) {
    isHotkeyModalOpen = false;
    if (hotkeyCaptureTarget === 'long') {
      store.values.longHotkey = hotkey;
      longHotkeyDisplayName = displayName;
      window.murmurMain.updateSetting('longHotkey', hotkey);
    } else {
      store.values.hotkey = hotkey;
      hotkeyDisplayName = displayName;
      window.murmurMain.updateSetting('hotkey', hotkey);
    }
  }

  function handleHotkeyCancel() {
    isHotkeyModalOpen = false;
  }

  async function resetHotkey() {
    store.values.hotkey = { ...DEFAULT_HOTKEY };
    hotkeyDisplayName = await window.murmurMain.getHotkeyDisplayName(DEFAULT_HOTKEY);
    window.murmurMain.updateSetting('hotkey', DEFAULT_HOTKEY);
  }

  async function resetLongHotkey() {
    store.values.longHotkey = { ...DEFAULT_LONG_HOTKEY };
    longHotkeyDisplayName = await window.murmurMain.getHotkeyDisplayName(DEFAULT_LONG_HOTKEY);
    window.murmurMain.updateSetting('longHotkey', DEFAULT_LONG_HOTKEY);
  }

  return {
    get hotkeyDisplayName() { return hotkeyDisplayName; },
    get longHotkeyDisplayName() { return longHotkeyDisplayName; },
    get isHotkeyModalOpen() { return isHotkeyModalOpen; },
    get isHotkeyChanged() { return isHotkeyChanged; },
    get isLongHotkeyChanged() { return isLongHotkeyChanged; },
    loadDisplayNames,
    openHotkeyCapture,
    handleHotkeyCapture,
    handleHotkeyCancel,
    resetHotkey,
    resetLongHotkey,
  };
}

export type HotkeySettings = ReturnType<typeof createHotkeySettings>;
