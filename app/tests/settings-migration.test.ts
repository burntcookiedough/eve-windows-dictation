import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateLegacySettings } from '../src/main/services/settings-migration.js';
import { DEFAULT_SETTINGS } from '../src/shared/types.js';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const settingsModuleUrl = new URL('../src/main/services/settings.ts', import.meta.url).href;
const diagnosticLogsModuleUrl = new URL('../src/main/services/diagnostic-logs.ts', import.meta.url).href;

function runSettingsSession<T>(userDataDir: string, actionCode: string): T {
  const script = `
    import { mock } from 'bun:test';
    const userDataDir = process.env.EVE_TEST_USER_DATA;
    const electronMock = {
      app: {
        getPath: () => userDataDir,
        getVersion: () => '0.9.0-beta.5',
      },
      ipcMain: {
        on: () => {},
      },
    };
    mock.module('electron', () => ({ ...electronMock, default: electronMock }));
    const settingsService = await import(${JSON.stringify(settingsModuleUrl)});
    const result = await (${actionCode})(settingsService);
    if (result !== undefined) process.stdout.write(JSON.stringify(result));
  `;
  const proc = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: appRoot,
    env: { ...process.env, EVE_TEST_USER_DATA: userDataDir },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (proc.exitCode !== 0) {
    throw new Error(`Settings subprocess failed (${proc.exitCode}): ${proc.stderr.toString()}`);
  }
  const stdout = proc.stdout.toString().trim();
  return (stdout ? JSON.parse(stdout) : undefined) as T;
}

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

test('migrates a synthetic settings file on startup and preserves values across reopen', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'eve-settings-startup-'));
  const settingsPath = join(userDataDir, 'settings.json');
  try {
    writeFileSync(settingsPath, JSON.stringify({
      dictationMode: 'command',
      appendPeriod: false,
      autoCopy: true,
      autoPaste: false,
      restoreClipboardAfterPaste: true,
      appearance: 'light',
      hotwordsCsl: 'Eve',
    }));

    const firstLaunch = runSettingsSession<{
      settings: Record<string, unknown>;
      deliveryMode: string;
      autoPasteEnabled: boolean;
    }>(userDataDir, '(svc) => ({ settings: svc.getSettings(), deliveryMode: svc.deliveryMode, autoPasteEnabled: svc.autoPasteEnabled })');

    expect(firstLaunch.settings).toMatchObject({
      spokenLineBreaks: true,
      appendPeriod: false,
      delivery: 'copy_only',
      appearance: 'light',
      hotwordsCsl: 'Eve',
    });
    expect(firstLaunch.deliveryMode).toBe('copy_only');
    expect(firstLaunch.autoPasteEnabled).toBeFalse();

    const persistedAfterLaunch = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(persistedAfterLaunch).toMatchObject({
      spokenLineBreaks: true,
      appendPeriod: false,
      delivery: 'copy_only',
    });

    const reopenBeforeEdits = runSettingsSession<Record<string, unknown>>(userDataDir, `(svc) => {
      const current = svc.getSettings();
      svc.updateSetting('spokenLineBreaks', false);
      svc.updateSetting('delivery', 'history_only');
      return current;
    }`);
    expect(reopenBeforeEdits).toMatchObject({
      spokenLineBreaks: true,
      appendPeriod: false,
      delivery: 'copy_only',
      appearance: 'light',
      hotwordsCsl: 'Eve',
    });

    const reopenAfterEdits = runSettingsSession<Record<string, unknown>>(userDataDir, '(svc) => svc.getSettings()');
    expect(reopenAfterEdits).toMatchObject({
      spokenLineBreaks: false,
      appendPeriod: false,
      delivery: 'history_only',
    });
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('fresh setup stays available until completion and stays dismissed after reopen', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'eve-setup-settings-'));
  const completed = '(svc) => svc.getSettings().firstRunCompleted';
  try {
    expect(runSettingsSession(userDataDir, completed)).toBeFalse();
    expect(runSettingsSession(userDataDir, completed)).toBeFalse();
    runSettingsSession(userDataDir, '(svc) => svc.updateSetting("firstRunCompleted", true)');
    expect(runSettingsSession(userDataDir, completed)).toBeTrue();
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('upgrading an initialized profile keeps setup dismissed and preserves the shortcut', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'eve-setup-upgrade-'));
  const hotkey = { ...DEFAULT_SETTINGS.hotkey, altKey: true };
  try {
    writeFileSync(join(userDataDir, 'settings.json'), JSON.stringify({ hotkey }));
    for (let launch = 0; launch < 2; launch++) {
      expect(runSettingsSession(userDataDir, '(svc) => svc.getSettings()')).toMatchObject({
        firstRunCompleted: true,
        hotkey,
      });
    }
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('diagnostic logging defaults off, remembers opt-in, and stops immediately when disabled', () => {
  const profile = mkdtempSync(join(tmpdir(), 'eve-diagnostic-setting-'));
  const logDir = join(profile, 'logs');
  const logFile = join(logDir, 'eve.log');
  const runLogSession = (changeSetting = '') => runSettingsSession<boolean>(profile, `async (svc) => {
    const { createDiagnosticLogTransport } = await import(${JSON.stringify(diagnosticLogsModuleUrl)});
    const transport = createDiagnosticLogTransport(process.env.EVE_TEST_USER_DATA, () => svc.getSetting('diagnosticLogs'));
    ${changeSetting}
    transport({ timestamp: new Date(), context: 'App', message: 'Eve starting', level: 'info' });
    return svc.getSettings().diagnosticLogs;
  }`);
  try {
    expect(runLogSession()).toBeFalse();
    expect(existsSync(logDir)).toBeFalse();
    expect(runLogSession("svc.updateSetting('diagnosticLogs', 'true');")).toBeFalse();
    expect(existsSync(logDir)).toBeFalse();

    expect(runLogSession("svc.updateSetting('diagnosticLogs', true);")).toBeTrue();
    expect(runLogSession()).toBeTrue();
    const enabledContent = readFileSync(logFile, 'utf8');
    expect(enabledContent.trim().split('\n').map(line => JSON.parse(line).event)).toEqual(['eve_starting', 'eve_starting']);

    expect(runLogSession("svc.updateSetting('diagnosticLogs', false);")).toBeFalse();
    expect(runLogSession()).toBeFalse();
    expect(readFileSync(logFile, 'utf8')).toBe(enabledContent);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});
