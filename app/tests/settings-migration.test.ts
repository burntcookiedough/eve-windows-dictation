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
});
