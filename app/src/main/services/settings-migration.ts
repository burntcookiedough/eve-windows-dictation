import type { Settings } from '../../shared/types.js';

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
