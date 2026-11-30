import { describe, expect, test } from 'bun:test';
import {
  applyLegacySettingsMigration,
  LEGACY_SNAPSHOT_KEY,
  type MigratableSettingsStore,
} from '../src/main/services/settings-migration.js';

type MemoryStore = MigratableSettingsStore & { store: Record<string, unknown> };

function memoryStore(initial: Record<string, unknown>): MemoryStore {
  const store = { ...initial };
  return { store, set: (key, value) => { store[key] = value; } };
}

// v0.9.0-beta.2 merges its defaults into the file whenever it opens the store.
const BETA2_TEXT_DEFAULTS = { dictationMode: 'clean_prompt', appendPeriod: false, appendSpace: false };

function launchBeta2(target: MemoryStore, changes: Record<string, unknown> = {}): void {
  Object.assign(target.store, { ...BETA2_TEXT_DEFAULTS, ...target.store }, changes);
}

function current(target: MemoryStore): Record<string, unknown> {
  const { [LEGACY_SNAPSHOT_KEY]: _snapshot, ...settings } = target.store;
  return settings;
}

describe('legacy settings migration', () => {
  test.each([
    ['raw', { appendPeriod: false, spokenLineBreaks: false }],
    ['clean_prompt', { appendPeriod: true, spokenLineBreaks: false }],
    ['codex_prompt', { appendPeriod: true, spokenLineBreaks: false }],
    ['message_rewrite', { appendPeriod: true, spokenLineBreaks: false }],
    ['command', { appendPeriod: false, spokenLineBreaks: true }],
    ['unknown_future_mode', { appendPeriod: false, spokenLineBreaks: false }],
  ])('maps dictationMode %s to the text toggles and keeps the legacy key', (dictationMode, expected) => {
    const target = memoryStore({ dictationMode, appendPeriod: false, hotwordsCsl: 'Eve' });

    applyLegacySettingsMigration(target);

    expect(current(target)).toEqual({ ...expected, dictationMode, hotwordsCsl: 'Eve' });
  });

  test('keeps a final period the user already enabled, whatever the old mode', () => {
    for (const dictationMode of ['raw', 'command']) {
      const target = memoryStore({ dictationMode, appendPeriod: true });
      applyLegacySettingsMigration(target);
      expect(target.store.appendPeriod).toBe(true);
    }
  });

  test('runs once: a second launch changes nothing', () => {
    const target = memoryStore({ dictationMode: 'command', appendPeriod: false });
    applyLegacySettingsMigration(target);
    const afterFirst = structuredClone(target.store);

    expect(applyLegacySettingsMigration(target).migratedGroups).toEqual([]);
    expect(target.store).toEqual(afterFirst);
  });

  test('a rollback and re-upgrade keep a choice made after the upgrade', () => {
    const target = memoryStore({ ...BETA2_TEXT_DEFAULTS });
    applyLegacySettingsMigration(target);
    expect(target.store.appendPeriod).toBe(true);

    target.store.appendPeriod = false; // The user turns the final period off.
    launchBeta2(target); // Rollback: beta.2 rewrites its legacy keys unchanged.
    applyLegacySettingsMigration(target); // Re-upgrade.

    expect(target.store.appendPeriod).toBe(false);
  });

  test('a fresh profile survives a rollback that writes beta.2 defaults', () => {
    const target = memoryStore({});
    applyLegacySettingsMigration(target);
    target.store.spokenLineBreaks = true;

    launchBeta2(target);
    applyLegacySettingsMigration(target);

    expect(target.store.spokenLineBreaks).toBe(true);
  });

  test('a choice changed in beta.2 after a rollback is migrated on re-upgrade', () => {
    const target = memoryStore({ ...BETA2_TEXT_DEFAULTS });
    applyLegacySettingsMigration(target);

    launchBeta2(target, { dictationMode: 'command' });
    applyLegacySettingsMigration(target);

    expect(target.store.spokenLineBreaks).toBe(true);
  });

  test('an interrupted run before the snapshot repeats with the same result', () => {
    const target = memoryStore({ dictationMode: 'command', appendPeriod: false });
    const interrupted = memoryStore({ ...target.store, spokenLineBreaks: true }); // Updates written, no snapshot.

    applyLegacySettingsMigration(target);
    applyLegacySettingsMigration(interrupted);

    expect(interrupted.store).toEqual(target.store);
  });

  test.each([
    { appendPeriod: false, spokenLineBreaks: false, holdToTalk: false }, // The simulated acceptance seed.
    { appendPeriod: false }, // No key the migration writes last.
  ])('keeps explicit values in a hand-written profile with no legacy keys: %j', (seed) => {
    const target = memoryStore(seed);

    applyLegacySettingsMigration(target);

    expect(current(target)).toEqual(seed);
    expect(target.store[LEGACY_SNAPSHOT_KEY]).toEqual({ dictationMode: { dictationMode: 'clean_prompt' } });
  });

  test.each([
    ['missing', undefined],
    ['corrupted', 'not a snapshot'],
    ['malformed group', { dictationMode: {} }],
  ])('a %s snapshot does not clobber values already migrated', (_label, snapshot) => {
    const target = memoryStore({ dictationMode: 'clean_prompt', appendPeriod: false, spokenLineBreaks: true });
    if (snapshot !== undefined) target.store[LEGACY_SNAPSHOT_KEY] = snapshot;

    applyLegacySettingsMigration(target);
    const repaired = structuredClone(target.store);
    applyLegacySettingsMigration(target);

    expect(current(target)).toEqual({ dictationMode: 'clean_prompt', appendPeriod: false, spokenLineBreaks: true });
    expect(target.store).toEqual(repaired);
  });

  test('migrates from the file as found, not from merged defaults', () => {
    const found = { dictationMode: 'command', appendPeriod: false };
    const target = memoryStore({ ...found, spokenLineBreaks: false }); // Defaults merged in on open.

    applyLegacySettingsMigration(target, found);

    expect(target.store.spokenLineBreaks).toBe(true);
  });
});
