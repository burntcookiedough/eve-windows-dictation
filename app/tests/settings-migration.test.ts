import { describe, expect, test } from 'bun:test';
import { migrateLegacySettings } from '../src/main/services/settings-migration.js';

describe('legacy text settings', () => {
  test.each([
    ['raw', { spokenLineBreaks: false }],
    ['clean_prompt', { appendPeriod: true, spokenLineBreaks: false }],
    ['codex_prompt', { appendPeriod: true, spokenLineBreaks: false }],
    ['message_rewrite', { appendPeriod: true, spokenLineBreaks: false }],
    ['command', { spokenLineBreaks: true }],
    ['unknown_future_mode', { spokenLineBreaks: false }],
  ])('maps dictationMode %s to the text toggles', (dictationMode, expected) => {
    expect(migrateLegacySettings({ dictationMode, appendPeriod: false, hotwordsCsl: 'Eve' })).toEqual(expected);
  });

  test('keeps a final period the user already enabled', () => {
    const saved = { dictationMode: 'command', appendPeriod: true };
    expect({ ...saved, ...migrateLegacySettings(saved) }).toEqual({ ...saved, spokenLineBreaks: true });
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
  ] as const)('maps saved delivery flags %j to %s', (legacy, delivery) => {
    expect(migrateLegacySettings({ ...legacy, appearance: 'light' })).toEqual({ delivery });
  });
});

test('upgrades a beta.2 profile once and keeps unrelated settings', () => {
  const saved = {
    dictationMode: 'clean_prompt', appendPeriod: false, appendSpace: false,
    autoCopy: true, autoPaste: true, restoreClipboardAfterPaste: true,
    holdToTalk: true, silenceTimeout: 15, appearance: 'light', hotwordsCsl: 'Eve',
  };
  const updates = migrateLegacySettings(saved);
  expect(updates).toEqual({ appendPeriod: true, spokenLineBreaks: false, delivery: 'paste_keep_clipboard' });
  expect(migrateLegacySettings({ ...saved, ...updates })).toEqual({});
});

test('ignores a saved rollback snapshot even if the recorded legacy values differ', () => {
  expect(migrateLegacySettings({
    dictationMode: 'clean_prompt',
    autoCopy: true, autoPaste: false, restoreClipboardAfterPaste: false,
    spokenLineBreaks: true, appendPeriod: false, delivery: 'history_only',
    legacySettingsSnapshot: {
      dictationMode: { dictationMode: 'command' },
      delivery: { autoCopy: true, autoPaste: true, restoreClipboardAfterPaste: true },
    },
  })).toEqual({});
});

test('only migrates the group missing its current setting', () => {
  expect(migrateLegacySettings({
    dictationMode: 'command', spokenLineBreaks: false, autoPaste: false,
  })).toEqual({ delivery: 'copy_only' });
  expect(migrateLegacySettings({
    dictationMode: 'command', autoPaste: false, delivery: 'paste_leave_text',
  })).toEqual({ spokenLineBreaks: true });
});

test.each([
  {},
  { appendPeriod: false },
  { spokenLineBreaks: false, appendPeriod: false, delivery: 'copy_only', holdToTalk: false },
])('leaves profiles without legacy settings alone: %j', (saved) => {
  expect(migrateLegacySettings(saved)).toEqual({});
});
