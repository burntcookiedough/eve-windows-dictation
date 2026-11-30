import type { DeliveryMode, Settings } from '../../shared/types.js';

/** The stored keys a migration reads, writes, and removes. */
export interface MigratableSettingsStore {
  readonly store: Readonly<Record<string, unknown>>;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

export interface SettingsMigration {
  updates: Partial<Settings>;
  obsoleteKeys: string[];
}

// These three modes ran identical code: sentence case plus a final period.
const FINAL_PERIOD_MODES = new Set<unknown>(['clean_prompt', 'codex_prompt', 'message_rewrite']);

const LEGACY_DELIVERY_KEYS = ['autoCopy', 'autoPaste', 'restoreClipboardAfterPaste'] as const;

// Keys no build reads any more. `serverAutoStart` is ignored but kept, so a
// rollback to an earlier build still finds the choice it saved.
const UNREAD_KEYS = ['pasteMethod', 'clipboardRestoreDelayMs'] as const;

function legacyFlag(stored: Readonly<Record<string, unknown>>, key: string): boolean {
  // Earlier builds defaulted every delivery flag to true.
  return typeof stored[key] === 'boolean' ? stored[key] as boolean : true;
}

function legacyDelivery(stored: Readonly<Record<string, unknown>>): DeliveryMode {
  if (!legacyFlag(stored, 'autoPaste')) return 'copy_only';
  // Restore was inert while auto-copy was on; keeping it selected meant the
  // user wanted the clipboard back, which is now what the default does.
  return legacyFlag(stored, 'restoreClipboardAfterPaste') ? 'paste_keep_clipboard' : 'paste_leave_text';
}

/**
 * Translate settings saved by earlier builds into the current shape.
 *
 * Earlier settings only ever turn a current toggle on, so an explicit choice the
 * user already saved is never switched off.
 */
export function migrateLegacySettings(stored: Readonly<Record<string, unknown>>): SettingsMigration {
  const updates: Partial<Settings> = {};
  const obsoleteKeys: string[] = [];

  if ('dictationMode' in stored) {
    if (FINAL_PERIOD_MODES.has(stored.dictationMode)) updates.appendPeriod = true;
    if (stored.dictationMode === 'command') updates.spokenLineBreaks = true;
    obsoleteKeys.push('dictationMode');
  }

  const deliveryKeys = LEGACY_DELIVERY_KEYS.filter(key => key in stored);
  if (deliveryKeys.length > 0) {
    updates.delivery = legacyDelivery(stored);
    obsoleteKeys.push(...deliveryKeys);
  }

  obsoleteKeys.push(...UNREAD_KEYS.filter(key => key in stored));

  return { updates, obsoleteKeys };
}

/**
 * Apply the migration in place. Updates are written before legacy keys are removed,
 * so an interrupted run repeats with the same result on the next launch.
 */
export function applyLegacySettingsMigration(target: MigratableSettingsStore): SettingsMigration {
  const migration = migrateLegacySettings(target.store);
  for (const [key, value] of Object.entries(migration.updates)) target.set(key, value);
  for (const key of migration.obsoleteKeys) target.delete(key);
  return migration;
}
