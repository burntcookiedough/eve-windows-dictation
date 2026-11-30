import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getRetentionCutoffTimestamp,
  isHistoryRetention,
  isHistoryRetentionSetRequest,
  MS_PER_DAY,
  requiresRetentionConfirmation,
} from '../src/shared/history-retention.js';
import { applyHistoryRetentionSetting } from '../src/main/services/history-retention.js';
import { DEFAULT_SETTINGS, type HistoryRetention, type Settings } from '../src/shared/types.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const appDir = join(testDir, '..');

function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

describe('History retention policy & confirmation', () => {
  test('defaults to Keep forever so existing users keep all history', () => {
    expect(DEFAULT_SETTINGS.historyRetention).toBe('forever');
    expect(getRetentionCutoffTimestamp('forever', Date.now())).toBeNull();
  });

  test('computes exact 30/90/365 day cutoffs and validates retention options', () => {
    const now = 1_800_000_000_000;
    expect(getRetentionCutoffTimestamp('30d', now)).toBe(now - 30 * MS_PER_DAY);
    expect(getRetentionCutoffTimestamp('90d', now)).toBe(now - 90 * MS_PER_DAY);
    expect(getRetentionCutoffTimestamp('1y', now)).toBe(now - 365 * MS_PER_DAY);
    expect(getRetentionCutoffTimestamp('30d', Number.NaN)).toBeNull();
    expect(getRetentionCutoffTimestamp('30d', 0)).toBeNull();

    expect(isHistoryRetention('forever')).toBe(true);
    expect(isHistoryRetention('30d')).toBe(true);
    expect(isHistoryRetention('90d')).toBe(true);
    expect(isHistoryRetention('1y')).toBe(true);
    expect(isHistoryRetention('7d')).toBe(false);

    expect(isHistoryRetentionSetRequest({ retention: '30d', confirmed: true })).toBe(true);
    expect(isHistoryRetentionSetRequest({ retention: '30d', confirmed: 'yes' })).toBe(false);
    expect(isHistoryRetentionSetRequest({ retention: '30d', extra: true })).toBe(false);
  });

  test('requires explicit confirmation before enabling or shortening finite retention', () => {
    expect(requiresRetentionConfirmation('forever', '30d')).toBe(true);
    expect(requiresRetentionConfirmation('forever', '90d')).toBe(true);
    expect(requiresRetentionConfirmation('forever', '1y')).toBe(true);
    expect(requiresRetentionConfirmation('1y', '90d')).toBe(true);
    expect(requiresRetentionConfirmation('90d', '30d')).toBe(true);

    expect(requiresRetentionConfirmation('forever', 'forever')).toBe(false);
    expect(requiresRetentionConfirmation('30d', 'forever')).toBe(false);
    expect(requiresRetentionConfirmation('30d', '90d')).toBe(false);
    expect(requiresRetentionConfirmation('90d', '1y')).toBe(false);
    expect(requiresRetentionConfirmation('30d', '30d')).toBe(false);
  });

  test('rejects unconfirmed activation at the main-process setting boundary', () => {
    let savedRetention: HistoryRetention = 'forever';
    const pruneCalls: HistoryRetention[] = [];
    const store = {
      getRetention: () => savedRetention,
      setRetention: (next: HistoryRetention) => {
        savedRetention = next;
      },
      getSettings: (): Settings => ({ ...DEFAULT_SETTINGS, historyRetention: savedRetention }),
    };
    const historyPort = {
      pruneExpiredEntries: (retention: HistoryRetention) => {
        pruneCalls.push(retention);
        return { retention, deletedCount: 2, deletedIds: ['a', 'b'] };
      },
    };

    expect(() => applyHistoryRetentionSetting(store, historyPort, { retention: '30d' })).toThrow(
      'Explicit confirmation is required to enable History retention',
    );
    expect(() => applyHistoryRetentionSetting(store, historyPort, { retention: '30d', confirmed: false })).toThrow(
      'Explicit confirmation is required to enable History retention',
    );
    expect(savedRetention).toBe('forever');
    expect(pruneCalls).toEqual([]);

    const enabled = applyHistoryRetentionSetting(store, historyPort, { retention: '30d', confirmed: true });
    expect(enabled.settings.historyRetention).toBe('30d');
    expect(enabled.pruned.deletedCount).toBe(2);
    expect(pruneCalls).toEqual(['30d']);

    // Tightening 90d -> 30d also requires confirmation; relaxing 30d -> 90d or disabling does not.
    const relaxed = applyHistoryRetentionSetting(store, historyPort, { retention: '90d' });
    expect(relaxed.settings.historyRetention).toBe('90d');

    expect(() => applyHistoryRetentionSetting(store, historyPort, { retention: '30d' })).toThrow(
      'Explicit confirmation is required to enable History retention',
    );
    expect(savedRetention).toBe('90d');

    const disabled = applyHistoryRetentionSetting(store, historyPort, { retention: 'forever' });
    expect(disabled.settings.historyRetention).toBe('forever');
    expect(disabled.pruned.skippedReason).toBe('retention_forever');
  });

  test('wires dry-run preview, confirmation requirement, and startup/daily scheduling across IPC and UI', () => {
    const handlers = source('../src/main/ipc/handlers.ts');
    const preload = source('../src/main/preload/main.ts');
    const index = source('../src/main/index.ts');
    const historyView = source('../src/renderer/app/views/HistoryView.svelte');

    expect(handlers).toContain("if (key === 'historyRetention')");
    expect(handlers).toContain('IPC_CHANNELS.HISTORY_RETENTION_PREVIEW');
    expect(handlers).toContain('IPC_CHANNELS.HISTORY_RETENTION_SET');
    expect(preload).toContain('previewHistoryRetention:');
    expect(preload).toContain('setHistoryRetention:');
    expect(index).toContain("historyService.startRetentionSchedule?.(");
    expect(index).toContain("getSetting('historyRetention')");

    expect(historyView).toContain('data-history-retention-trigger');
    expect(historyView).toContain('data-history-retention-preview');
    expect(historyView).toContain('data-history-retention-confirm');
    expect(historyView).toContain('permanently deleted');
    expect(historyView).toContain('window.murmurMain.previewHistoryRetention(retentionDraft)');
    expect(historyView).toContain('window.murmurMain.setHistoryRetention(');
  });

  test('SQLite retention: default keeps all, 30/90/365 boundary cutoffs, clock-skew protection, rollup consistency, and schedule', () => {
    const executable = process.platform === 'win32'
      ? join(appDir, 'node_modules', 'electron', 'dist', 'electron.exe')
      : join(appDir, 'node_modules', 'electron', 'dist', 'electron');

    const result = spawnSync(executable, [join(testDir, 'history-retention.node-check.mjs')], {
      cwd: appDir,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
    });

    if (result.error) throw result.error;
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('history retention node check passed');
  });
});
