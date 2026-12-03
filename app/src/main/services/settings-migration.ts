import type { DeliveryMode, Settings } from '../../shared/types.js';

type StoredValues = Readonly<Record<string, unknown>>;

// These three modes ran identical code: sentence case plus a final period.
const FINAL_PERIOD_MODES = new Set<unknown>(['clean_prompt', 'codex_prompt', 'message_rewrite']);
const LEGACY_DELIVERY_KEYS = ['autoCopy', 'autoPaste', 'restoreClipboardAfterPaste'];

function legacyDelivery({
  autoCopy = true,
  autoPaste = true,
  restoreClipboardAfterPaste = true,
}: StoredValues): DeliveryMode {
  if (autoPaste !== true) return autoCopy === true ? 'copy_only' : 'history_only';
  // Restore was inert while auto-copy was on; keeping it selected meant the
  // user wanted the clipboard back, which is now what the default does.
  return restoreClipboardAfterPaste === true ? 'paste_keep_clipboard' : 'paste_leave_text';
}

/** Derive missing current settings from the saved profile before merging defaults. */
export function migrateLegacySettings(stored: StoredValues): Partial<Settings> {
  const updates: Partial<Settings> = {};

  if (Object.hasOwn(stored, 'dictationMode') && !Object.hasOwn(stored, 'spokenLineBreaks')) {
    // Keep the final period if the user already enabled it.
    if (FINAL_PERIOD_MODES.has(stored.dictationMode)) updates.appendPeriod = true;
    updates.spokenLineBreaks = stored.dictationMode === 'command';
  }

  if (!Object.hasOwn(stored, 'delivery') && LEGACY_DELIVERY_KEYS.some(key => Object.hasOwn(stored, key))) {
    updates.delivery = legacyDelivery(stored);
  }

  return updates;
}
