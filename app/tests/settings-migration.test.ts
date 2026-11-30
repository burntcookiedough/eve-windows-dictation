import { describe, expect, test } from 'bun:test';
import { applyLegacySettingsMigration, type MigratableSettingsStore } from '../src/main/services/settings-migration.js';

function memoryStore(initial: Record<string, unknown>): MigratableSettingsStore & { store: Record<string, unknown> } {
  const store = { ...initial };
  return {
    store,
    set: (key, value) => { store[key] = value; },
    delete: (key) => { delete store[key]; },
  };
}

describe('legacy settings migration', () => {
  test.each([
    ['raw', { appendPeriod: false, spokenLineBreaks: false }],
    ['clean_prompt', { appendPeriod: true, spokenLineBreaks: false }],
    ['codex_prompt', { appendPeriod: true, spokenLineBreaks: false }],
    ['message_rewrite', { appendPeriod: true, spokenLineBreaks: false }],
    ['command', { appendPeriod: false, spokenLineBreaks: true }],
    ['unknown_future_mode', { appendPeriod: false, spokenLineBreaks: false }],
  ])('maps dictationMode %s to the text toggles and removes it', (dictationMode, expected) => {
    const target = memoryStore({ dictationMode, appendPeriod: false, spokenLineBreaks: false, hotwordsCsl: 'Eve' });

    applyLegacySettingsMigration(target);

    expect(target.store).toEqual({ ...expected, hotwordsCsl: 'Eve' });
  });

  test('keeps a final period the user already enabled, whatever the old mode', () => {
    for (const dictationMode of ['raw', 'command']) {
      const target = memoryStore({ dictationMode, appendPeriod: true, spokenLineBreaks: false });
      applyLegacySettingsMigration(target);
      expect(target.store.appendPeriod).toBe(true);
    }
  });

  test('is a no-op on settings that are already current', () => {
    const current = { appendPeriod: false, spokenLineBreaks: true, appendSpace: true };
    const target = memoryStore(current);

    expect(applyLegacySettingsMigration(target)).toEqual({ updates: {}, obsoleteKeys: [] });
    expect(target.store).toEqual(current);
  });

  test('converges after an interrupted run left the legacy key behind', () => {
    const target = memoryStore({ dictationMode: 'command', appendPeriod: false, spokenLineBreaks: true });
    applyLegacySettingsMigration(target);
    applyLegacySettingsMigration(target);
    expect(target.store).toEqual({ appendPeriod: false, spokenLineBreaks: true });
  });

  test.each([
    [{ autoCopy: true, autoPaste: true, restoreClipboardAfterPaste: true }, 'paste_keep_clipboard'],
    [{ autoCopy: false, autoPaste: true, restoreClipboardAfterPaste: true }, 'paste_keep_clipboard'],
    [{ autoCopy: true, autoPaste: true, restoreClipboardAfterPaste: false }, 'paste_leave_text'],
    [{ autoCopy: false, autoPaste: true, restoreClipboardAfterPaste: false }, 'paste_leave_text'],
    [{ autoCopy: true, autoPaste: false, restoreClipboardAfterPaste: true }, 'copy_only'],
    [{ autoCopy: false, autoPaste: false, restoreClipboardAfterPaste: false }, 'copy_only'],
    [{ autoPaste: true }, 'paste_keep_clipboard'],
  ] as const)('maps saved delivery flags %j to %s', (legacy, delivery) => {
    const target = memoryStore({ ...legacy, appearance: 'light' });

    applyLegacySettingsMigration(target);

    expect(target.store).toEqual({ delivery, appearance: 'light' });
  });

  test('drops unread settings but keeps serverAutoStart for a rollback', () => {
    const target = memoryStore({ pasteMethod: 'vbscript', clipboardRestoreDelayMs: 250, serverAutoStart: false });

    applyLegacySettingsMigration(target);

    expect(target.store).toEqual({ serverAutoStart: false });
  });

  test('migrates a complete settings file saved by v0.9.0-beta.2', () => {
    const target = memoryStore({
      holdToTalk: true, autoCopy: true, autoPaste: true, restoreClipboardAfterPaste: true,
      clipboardRestoreDelayMs: 250, pasteMethod: 'sendinput', silenceTimeout: 15,
      appendPeriod: false, appendSpace: false, dictationMode: 'clean_prompt',
      selectedDeviceId: 'default', launchOnBoot: false, startMinimized: false, appearance: 'dark',
      serverAutoStart: true, hotwordsEnabled: true, hotwordsCsl: 'Eve',
    });

    applyLegacySettingsMigration(target);

    expect(target.store).toEqual({
      holdToTalk: true, delivery: 'paste_keep_clipboard', silenceTimeout: 15,
      appendPeriod: true, appendSpace: false,
      selectedDeviceId: 'default', launchOnBoot: false, startMinimized: false, appearance: 'dark',
      serverAutoStart: true, hotwordsEnabled: true, hotwordsCsl: 'Eve',
    });
  });
});
