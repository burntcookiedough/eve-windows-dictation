import type { DeliveryMode, Settings } from '../../shared/types.js';

/** The stored settings a migration reads and writes. */
export interface MigratableSettingsStore {
  readonly store: Readonly<Record<string, unknown>>;
  set(key: string, value: unknown): void;
}

/**
 * Records, for each legacy group, the legacy values the current settings were
 * last derived from. Legacy keys stay on disk so a rollback keeps working; the
 * snapshot keeps a later re-upgrade from overwriting choices made since.
 * Unread keys (pasteMethod, clipboardRestoreDelayMs, serverAutoStart) also stay
 * for the rollback; nothing in this build reads them.
 */
export const LEGACY_SNAPSHOT_KEY = 'legacySettingsSnapshot';

type StoredValues = Readonly<Record<string, unknown>>;

interface LegacyGroup {
  /** Legacy keys, with the defaults earlier builds write when a key is missing. */
  readonly defaults: StoredValues;
  /** A current key no earlier build writes. Migration sets it last. */
  readonly currentKey: keyof Settings;
  migrate(legacy: StoredValues): Partial<Settings>;
}

// These three modes ran identical code: sentence case plus a final period.
const FINAL_PERIOD_MODES = new Set<unknown>(['clean_prompt', 'codex_prompt', 'message_rewrite']);

function legacyDelivery({ autoCopy, autoPaste, restoreClipboardAfterPaste }: StoredValues): DeliveryMode {
  if (autoPaste !== true) return autoCopy === true ? 'copy_only' : 'history_only';
  // Restore was inert while auto-copy was on; keeping it selected meant the
  // user wanted the clipboard back, which is now what the default does.
  return restoreClipboardAfterPaste === true ? 'paste_keep_clipboard' : 'paste_leave_text';
}

const LEGACY_GROUPS: Readonly<Record<string, LegacyGroup>> = {
  dictationMode: {
    defaults: { dictationMode: 'clean_prompt' },
    currentKey: 'spokenLineBreaks',
    // A final period the user already enabled stays on; the mode only adds one.
    migrate: ({ dictationMode }) => ({
      ...(FINAL_PERIOD_MODES.has(dictationMode) ? { appendPeriod: true } : {}),
      spokenLineBreaks: dictationMode === 'command',
    }),
  },
  delivery: {
    defaults: { autoCopy: true, autoPaste: true, restoreClipboardAfterPaste: true },
    currentKey: 'delivery',
    migrate: (legacy) => ({ delivery: legacyDelivery(legacy) }),
  },
};

export interface SettingsMigration {
  updates: Partial<Settings>;
  /** Legacy groups whose values changed since they were last migrated. */
  migratedGroups: string[];
  snapshot: Record<string, StoredValues>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameValues(left: unknown, right: StoredValues): boolean {
  if (!isRecord(left)) return false;
  const keys = Object.keys(right);
  return Object.keys(left).length === keys.length && keys.every((key) => left[key] === right[key]);
}

/**
 * Derive current settings from legacy values that are new or changed since the
 * last migration: first launch after an upgrade, or a choice made in an earlier
 * build after a rollback. Unchanged legacy values leave current settings alone.
 *
 * `stored` is the file as found, before current defaults are merged in. Without
 * any legacy key (a fresh or hand-written profile), or with a group's current key
 * already present but no usable snapshot (a lost or corrupted snapshot), the
 * current values are kept and only the snapshot is written.
 */
export function migrateLegacySettings(stored: StoredValues): SettingsMigration {
  const recorded = isRecord(stored[LEGACY_SNAPSHOT_KEY]) ? stored[LEGACY_SNAPSHOT_KEY] as Record<string, unknown> : {};
  const snapshot: Record<string, StoredValues> = {};
  const updates: Partial<Settings> = {};
  const migratedGroups: string[] = [];

  for (const [name, group] of Object.entries(LEGACY_GROUPS)) {
    const legacy = Object.fromEntries(Object.entries(group.defaults).map(([key, fallback]) =>
      [key, key in stored ? stored[key] : fallback]));
    snapshot[name] = legacy;
    if (sameValues(recorded[name], legacy)) continue;
    migratedGroups.push(name);
    const hasLegacyKey = Object.keys(group.defaults).some((key) => key in stored);
    // A snapshot group without every legacy key is unusable, like a lost one.
    const validSnapshot = isRecord(recorded[name])
      && Object.keys(group.defaults).every((key) => key in (recorded[name] as Record<string, unknown>));
    const alreadyCurrent = !validSnapshot && group.currentKey in stored;
    if (hasLegacyKey && !alreadyCurrent) Object.assign(updates, group.migrate(legacy));
  }

  return { updates, migratedGroups, snapshot };
}

/**
 * Apply the migration in place. Updates are written before the snapshot, and each
 * group's current key is written last, so an interrupted run repeats with the
 * same result on the next launch.
 */
export function applyLegacySettingsMigration(
  target: MigratableSettingsStore,
  storedBeforeDefaults: StoredValues = target.store,
): SettingsMigration {
  const migration = migrateLegacySettings(storedBeforeDefaults);
  if (migration.migratedGroups.length === 0) return migration;
  for (const [key, value] of Object.entries(migration.updates)) target.set(key, value);
  target.set(LEGACY_SNAPSHOT_KEY, migration.snapshot);
  return migration;
}
