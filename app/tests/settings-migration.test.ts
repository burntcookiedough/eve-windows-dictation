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
const BETA2_DEFAULTS = {
  dictationMode: 'clean_prompt', appendPeriod: false, appendSpace: false,
  autoCopy: true, autoPaste: true, restoreClipboardAfterPaste: true,
  clipboardRestoreDelayMs: 250, pasteMethod: 'sendinput', serverAutoStart: true,
};

function launchBeta2(target: MemoryStore, changes: Record<string, unknown> = {}): void {
  Object.assign(target.store, { ...BETA2_DEFAULTS, ...target.store }, changes);
}

function current(target: MemoryStore): Record<string, unknown> {
  const { [LEGACY_SNAPSHOT_KEY]: _snapshot, ...settings } = target.store;
  return settings;
}

describe('legacy text settings', () => {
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

    expect(current(target)).toMatchObject({ ...expected, dictationMode, hotwordsCsl: 'Eve' });
  });

  test('keeps a final period the user already enabled, whatever the old mode', () => {
    for (const dictationMode of ['raw', 'command']) {
      const target = memoryStore({ dictationMode, appendPeriod: true });
      applyLegacySettingsMigration(target);
      expect(target.store.appendPeriod).toBe(true);
    }
  });

  test('a rollback and re-upgrade keep a text choice made after the upgrade', () => {
    const target = memoryStore({ ...BETA2_DEFAULTS });
    applyLegacySettingsMigration(target);
    expect(target.store.appendPeriod).toBe(true);

    target.store.appendPeriod = false; // The user turns the final period off.
    launchBeta2(target); // Rollback: beta.2 rewrites its legacy keys unchanged.
    applyLegacySettingsMigration(target); // Re-upgrade.

    expect(target.store.appendPeriod).toBe(false);
  });

  test('a mode changed in beta.2 after a rollback is migrated on re-upgrade', () => {
    const target = memoryStore({ ...BETA2_DEFAULTS });
    applyLegacySettingsMigration(target);

    launchBeta2(target, { dictationMode: 'command' });
    applyLegacySettingsMigration(target);

    expect(target.store.spokenLineBreaks).toBe(true);
  });
});

describe('legacy delivery settings', () => {
  test.each([
    [{ autoCopy: true, autoPaste: true, restoreClipboardAfterPaste: true }, 'paste_keep_clipboard'],
    [{ autoCopy: false, autoPaste: true, restoreClipboardAfterPaste: true }, 'paste_keep_clipboard'],
    [{ autoCopy: true, autoPaste: true, restoreClipboardAfterPaste: false }, 'paste_leave_text'],
    [{ autoCopy: false, autoPaste: true, restoreClipboardAfterPaste: false }, 'paste_leave_text'],
    [{ autoCopy: true, autoPaste: false, restoreClipboardAfterPaste: true }, 'copy_only'],
    [{ autoCopy: false, autoPaste: false, restoreClipboardAfterPaste: true }, 'history_only'],
    [{ autoPaste: true }, 'paste_keep_clipboard'],
  ] as const)('maps saved delivery flags %j to %s and keeps them', (legacy, delivery) => {
    const target = memoryStore({ ...legacy, appearance: 'light' });

    applyLegacySettingsMigration(target);

    expect(current(target)).toMatchObject({ ...legacy, delivery, appearance: 'light' });
  });

  test.each(['copy_only', 'paste_leave_text', 'history_only'] as const)(
    'a rollback and re-upgrade keep %s chosen after the upgrade',
    (choice) => {
      const target = memoryStore({ ...BETA2_DEFAULTS });
      applyLegacySettingsMigration(target);
      expect(target.store.delivery).toBe('paste_keep_clipboard');

      target.store.delivery = choice;
      launchBeta2(target);
      applyLegacySettingsMigration(target);

      expect(target.store.delivery).toBe(choice);
    },
  );

  test('a fresh profile keeps its delivery when a rollback writes beta.2 defaults', () => {
    const target = memoryStore({});
    applyLegacySettingsMigration(target);
    target.store.delivery = 'copy_only';

    launchBeta2(target);
    applyLegacySettingsMigration(target);

    expect(target.store.delivery).toBe('copy_only');
  });

  test('flags changed in beta.2 after a rollback are migrated on re-upgrade', () => {
    const target = memoryStore({ ...BETA2_DEFAULTS });
    applyLegacySettingsMigration(target);

    launchBeta2(target, { autoPaste: false });
    applyLegacySettingsMigration(target);

    expect(target.store.delivery).toBe('copy_only');
  });
});

describe('migration bookkeeping', () => {
  test('keeps every key a rollback needs, including unread ones', () => {
    const target = memoryStore({ ...BETA2_DEFAULTS });

    applyLegacySettingsMigration(target);

    // appendPeriod and appendSpace are current settings too; every other key is legacy only.
    const { appendPeriod: _period, appendSpace: _space, ...legacyOnly } = BETA2_DEFAULTS;
    expect(current(target)).toMatchObject(legacyOnly);
  });

  test('runs once: a second launch changes nothing', () => {
    const target = memoryStore({ dictationMode: 'command', autoPaste: false });
    applyLegacySettingsMigration(target);
    const afterFirst = structuredClone(target.store);

    expect(applyLegacySettingsMigration(target).migratedGroups).toEqual([]);
    expect(target.store).toEqual(afterFirst);
  });

  test('an interrupted run before the snapshot repeats with the same result', () => {
    const target = memoryStore({ dictationMode: 'command', autoPaste: false, autoCopy: false });
    const interrupted = memoryStore({ ...target.store, spokenLineBreaks: true, delivery: 'history_only' });

    applyLegacySettingsMigration(target);
    applyLegacySettingsMigration(interrupted);

    expect(interrupted.store).toEqual(target.store);
  });

  test('migrates a complete settings file saved by v0.9.0-beta.2', () => {
    const target = memoryStore({
      ...BETA2_DEFAULTS, holdToTalk: true, silenceTimeout: 15, selectedDeviceId: 'default',
      launchOnBoot: false, startMinimized: false, appearance: 'dark', hotwordsEnabled: true, hotwordsCsl: 'Eve',
    });

    applyLegacySettingsMigration(target);

    expect(current(target)).toMatchObject({ appendPeriod: true, spokenLineBreaks: false, delivery: 'paste_keep_clipboard' });
  });

  test.each([
    // The simulated acceptance seed: current keys only.
    { appendPeriod: false, spokenLineBreaks: false, delivery: 'copy_only', holdToTalk: false },
    { appendPeriod: false }, // No key the migration writes last.
    { delivery: 'paste_leave_text' },
  ])('keeps explicit values in a hand-written profile with no legacy keys: %j', (seed) => {
    const target = memoryStore(seed);

    applyLegacySettingsMigration(target);

    expect(current(target)).toEqual(seed);
    expect(target.store[LEGACY_SNAPSHOT_KEY]).toEqual({
      dictationMode: { dictationMode: 'clean_prompt' },
      delivery: { autoCopy: true, autoPaste: true, restoreClipboardAfterPaste: true },
    });
  });

  test.each([
    ['missing', undefined],
    ['corrupted', 'not a snapshot'],
    ['malformed group', { dictationMode: {} }],
  ])('a %s snapshot does not clobber values already migrated', (_label, snapshot) => {
    const migrated = {
      ...BETA2_DEFAULTS, appendPeriod: false, spokenLineBreaks: true, delivery: 'copy_only',
    };
    const target = memoryStore(migrated);
    if (snapshot !== undefined) target.store[LEGACY_SNAPSHOT_KEY] = snapshot;

    applyLegacySettingsMigration(target);
    const repaired = structuredClone(target.store);
    applyLegacySettingsMigration(target);

    expect(current(target)).toEqual(migrated);
    expect(target.store).toEqual(repaired);
  });

  test('migrates from the file as found, not from merged defaults', () => {
    const found = { dictationMode: 'command', autoPaste: false, autoCopy: false };
    const target = memoryStore({ ...found, spokenLineBreaks: false, delivery: 'paste_keep_clipboard' }); // Defaults merged in.

    applyLegacySettingsMigration(target, found);

    expect(target.store).toMatchObject({ spokenLineBreaks: true, delivery: 'history_only' });
  });

  test('keeps a harness seed that carries both settings shapes with the same meaning', () => {
    // scripts/sim_acceptance/hosted.py seeds legacy and current keys for published and new builds.
    const seed = {
      delivery: 'paste_keep_clipboard', autoCopy: false, autoPaste: true, restoreClipboardAfterPaste: true,
      dictationMode: 'raw', appendPeriod: false, spokenLineBreaks: false, serverAutoStart: true,
    };
    const target = memoryStore(seed);

    applyLegacySettingsMigration(target);
    applyLegacySettingsMigration(target);

    expect(current(target)).toEqual(seed);
  });
});
