import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { readFile, writeFile } from 'node:fs/promises';
import { arch, release } from 'node:os';
import { IPC_CHANNELS } from '../../shared/constants.js';
import { isSafeReleasePageUrl } from '../../shared/release-update.js';
import { DEFAULT_SETTINGS, DELIVERY_MODES, type DeliveryMode, type GpuPackState, type HistoryFilters, type Settings, type Hotkey } from '../../shared/types.js';
import { isHistoryExportRequest, isHistoryFilters } from '../../shared/history-validation.js';
import { formatHotwordsCsl, parseHotwordsCsl } from '../../shared/hotwords.js';
import { isInsightsRange } from '../../shared/insights.js';
import { copyToClipboard } from '../services/clipboard.js';
import { formatDiagnosticsReport } from '../services/diagnostics-report.js';
import type { HistoryService } from '../services/history.js';
import { exportHistoryToFile } from '../services/history-export.js';
import {
  createHistoryRetentionIpcHandlers,
  validateSettingUpdate,
} from '../services/history-retention.js';
import type { ServerManager } from '../services/server-manager.js';
import type { GpuPackManager } from '../services/gpu-pack-manager.js';
import type { ReleaseUpdateChecker } from '../services/release-check.js';
import { getSetting, getSettings, updateSetting } from '../services/settings.js';
import { applyMainWindowAppearance } from '../windows/main.js';
import {
  getServerSettings,
  removeDownloadedModels,
  updateServerSettings,
} from '../services/server-settings.js';
import { startHotkeyCapture, cancelHotkeyCapture } from '../services/hotkey.js';
import { formatHotkey } from '../services/keycodes.js';
import { LOCAL_SERVER_URL, resolveServerApiUrl } from '../services/server-api-url.js';
import { createLogger } from '../lib/logger.js';
import {
  applyLaunchOnBoot,
  reconcileLegacyLoginItems,
} from '../login-item-policy.js';

const log = createLogger('IpcHandlers');
let historyServiceRef: HistoryService | null = null;
let serverManagerRef: ServerManager | null = null;
let gpuPackManagerRef: GpuPackManager | null = null;
const retentionIpcHandlers = createHistoryRetentionIpcHandlers({
  getRetention: () => getSetting('historyRetention'),
  setRetention: (retention) => updateSetting('historyRetention', retention),
  getSettings,
  getHistoryService: () => historyServiceRef,
  onUpdated: (settings, status) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(IPC_CHANNELS.SETTINGS_CHANGED, settings);
        window.webContents.send(IPC_CHANNELS.HISTORY_RETENTION_STATUS, status);
      }
    }
  },
});
let releaseCheckerRef: ReleaseUpdateChecker | null = null;
let unsubscribeReleaseNotice: (() => void) | null = null;

const GPU_PACK_UNAVAILABLE_STATE: GpuPackState = {
  status: 'unavailable',
  code: 'descriptor_missing',
};

function getServerApiUrl(): string {
  const configuredUrl = app.isPackaged ? undefined : LOCAL_SERVER_URL;
  const serverUrl = resolveServerApiUrl(configuredUrl, serverManagerRef?.getState());
  if (!serverUrl) {
    throw new Error('Managed server URL unavailable');
  }
  return serverUrl;
}

export function setupIpcHandlers(
  historyService?: HistoryService,
  serverManager?: ServerManager,
  gpuPackManager?: GpuPackManager,
  releaseChecker?: ReleaseUpdateChecker
): void {
  // Store references to services
  if (historyService) {
    historyServiceRef = historyService;
  }
  if (serverManager) {
    serverManagerRef = serverManager;
  }
  if (gpuPackManager) {
    gpuPackManagerRef = gpuPackManager;
    gpuPackManager.onStateChange((state) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send(IPC_CHANNELS.GPU_PACK_STATE_CHANGE, state);
        }
      }
    });
  }
  if (releaseChecker) {
    unsubscribeReleaseNotice?.();
    releaseCheckerRef = releaseChecker;
    unsubscribeReleaseNotice = releaseChecker.onNoticeChange((notice) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send(IPC_CHANNELS.RELEASE_UPDATE_CHANGED, notice);
        }
      }
    });
  }

  try {
    const result = reconcileLegacyLoginItems(app, {
      localAppData: process.env.LOCALAPPDATA,
    });
    if (result.ignoredLegacyCandidates > 0) {
      log.warn('Left unrecognized launch-on-login entries unchanged', {
        count: result.ignoredLegacyCandidates,
      });
    }
  } catch {
    log.warn('Could not reconcile exact legacy launch-on-login entries');
  }

  // Handle clipboard copy requests
  ipcMain.handle(IPC_CHANNELS.COMMAND_COPY_TO_CLIPBOARD, async (_event, text: unknown) => {
    if (typeof text !== 'string') throw new TypeError('Clipboard text must be a string.');
    if ((await copyToClipboard(text)).kind === 'failed') throw new Error('Could not write to clipboard.');
  });

  ipcMain.handle(IPC_CHANNELS.COMMAND_COPY_DIAGNOSTICS, async () => {
    const report = formatDiagnosticsReport({
      appVersion: app.getVersion(),
      windowsRelease: release(),
      architecture: arch(),
      serverState: serverManagerRef?.getState(),
    });
    if ((await copyToClipboard(report)).kind === 'failed') throw new Error('Could not write to clipboard.');
  });

  // Handle settings requests
  ipcMain.handle(IPC_CHANNELS.GET_APP_VERSION, () => {
    return app.getVersion();
  });

  ipcMain.handle(IPC_CHANNELS.GET_SETTINGS, () => {
    return getSettings();
  });

  // Handle setting updates
  ipcMain.handle(
    IPC_CHANNELS.UPDATE_SETTING,
    (_event, key: keyof Settings, value: Settings[keyof Settings]) => {
      // Removed settings must not reappear in the store.
      if (!Object.hasOwn(DEFAULT_SETTINGS, key) || key === 'firstRunCompleted') {
        throw new TypeError('Unknown setting');
      }
      if (key === 'delivery' && !DELIVERY_MODES.includes(value as DeliveryMode)) {
        throw new TypeError('Invalid delivery');
      }
      if (key === 'appearance' && value !== 'dark' && value !== 'light') {
        throw new TypeError('Invalid appearance');
      }
      validateSettingUpdate(key, value, () => getSetting('historyRetention'));
      if (key === 'checkForUpdates' || key === 'diagnosticLogs') {
        if (typeof value !== 'boolean') {
          throw new TypeError(`Invalid ${key}`);
        }
      }
      const enablingDiagnosticLogs = key === 'diagnosticLogs' && value === true && !getSetting('diagnosticLogs');
      if (key === 'launchOnBoot') {
        const result = applyLaunchOnBoot(app, value, {
          localAppData: process.env.LOCALAPPDATA,
        });
        if (result.ignoredLegacyCandidates > 0) {
          log.warn('Left unrecognized launch-on-login entries unchanged', {
            count: result.ignoredLegacyCandidates,
          });
        }
      }

      updateSetting(key, value);
      if (enablingDiagnosticLogs) log.info('Diagnostic logging enabled');
      if (key === 'historyRetention' && value === 'forever') {
        try {
          historyServiceRef?.clearAutoRetentionState();
        } catch (error) {
          log.warn('Could not clear History auto-retention metadata after disabling', {
            error: error as Error,
          });
        }
      }
      if (key === 'checkForUpdates') {
        if (value === true) {
          void releaseCheckerRef?.checkOnLaunch().catch(() => {});
        } else {
          releaseCheckerRef?.clearNotice();
        }
      }
      const settings = getSettings();
      const senderWindow = BrowserWindow.fromWebContents(_event.sender);
      if (key === 'appearance' && senderWindow && !senderWindow.isDestroyed()) {
        applyMainWindowAppearance(senderWindow, settings.appearance);
      }
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send(IPC_CHANNELS.SETTINGS_CHANGED, settings);
        }
      }
    }
  );

  ipcMain.handle(IPC_CHANNELS.HOTWORDS_IMPORT, async () => {
    const result = await dialog.showOpenDialog({
      title: 'Import Hotwords',
      properties: ['openFile'],
      filters: [
        { name: 'Text and CSV', extensions: ['txt', 'csv'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    const content = await readFile(result.filePaths[0]!, 'utf-8');
    return formatHotwordsCsl(parseHotwordsCsl(content));
  });

  ipcMain.handle(IPC_CHANNELS.HOTWORDS_EXPORT, async (_event, hotwordsCsl: string) => {
    const result = await dialog.showSaveDialog({
      title: 'Export Hotwords',
      defaultPath: 'eve-hotwords.csv',
      filters: [
        { name: 'CSV', extensions: ['csv'] },
        { name: 'Text', extensions: ['txt'] },
      ],
    });

    if (result.canceled || !result.filePath) {
      return false;
    }

    const normalized = formatHotwordsCsl(parseHotwordsCsl(hotwordsCsl));
    await writeFile(result.filePath, normalized, 'utf-8');
    return true;
  });

  // Handle history get entries
  ipcMain.handle(
    IPC_CHANNELS.HISTORY_GET_ENTRIES,
    (_event, offset: number, limit: number, filters?: HistoryFilters) => {
      if (!historyServiceRef) {
        return { entries: [], hasMore: false };
      }
      return historyServiceRef.getEntries(offset, limit, filters);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.HISTORY_GET_ENTRY_IDS,
    (_event, filters: unknown) => {
      if (!isHistoryFilters(filters)) {
        throw new TypeError('Invalid history filters');
      }
      if (!historyServiceRef) {
        return [];
      }
      return historyServiceRef.getEntryIds(filters);
    }
  );

  ipcMain.handle(IPC_CHANNELS.HISTORY_EXPORT, async (_event, request: unknown) => {
    if (!isHistoryExportRequest(request)) {
      throw new TypeError('Invalid history export request');
    }
    if (!historyServiceRef) {
      throw new Error('History service is unavailable; try again.');
    }

    const extension = request.format;
    const result = await dialog.showSaveDialog({
      title: 'Export History',
      defaultPath: `eve-history-${new Date().toISOString().slice(0, 10)}.${extension}`,
      filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
    });

    if (result.canceled || !result.filePath) {
      const requestedCount = request.scope === 'selected' ? new Set(request.ids).size : 0;
      return {
        status: 'cancelled',
        requestedCount,
        exportedCount: 0,
        missingCount: 0,
      };
    }

    const snapshot = historyServiceRef.createExportSnapshot();
    try {
      return await exportHistoryToFile(snapshot, request, result.filePath);
    } finally {
      snapshot.close();
    }
  });

  // Handle history delete
  ipcMain.handle(IPC_CHANNELS.HISTORY_DELETE, (_event, id: string) => {
    if (!historyServiceRef) {
      return;
    }
    historyServiceRef.delete(id);
  });

  ipcMain.handle(IPC_CHANNELS.HISTORY_DELETE_BULK, (_event, ids: unknown) => {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id.length === 0)) {
      throw new TypeError('Invalid history entry IDs');
    }
    if (!historyServiceRef) {
      throw new Error('History service is unavailable; try again.');
    }
    return historyServiceRef.deleteMany(ids);
  });

  ipcMain.handle(IPC_CHANNELS.HISTORY_RETENTION_PREVIEW, (_event, retention: unknown) => {
    return retentionIpcHandlers.preview(retention);
  });

  ipcMain.handle(IPC_CHANNELS.HISTORY_RETENTION_STATUS, () => {
    return retentionIpcHandlers.status();
  });

  ipcMain.handle(IPC_CHANNELS.HISTORY_RETENTION_SET, (_event, request: unknown) => {
    return retentionIpcHandlers.set(request);
  });

  ipcMain.handle(IPC_CHANNELS.INSIGHTS_GET, (_event, range: unknown) => {
    if (!isInsightsRange(range)) {
      throw new TypeError('Invalid insights range');
    }
    if (!historyServiceRef) {
      return null;
    }
    return historyServiceRef.getInsights(range);
  });

  // Handle hotkey capture
  ipcMain.handle(IPC_CHANNELS.HOTKEY_START_CAPTURE, async () => {
    return startHotkeyCapture();
  });

  ipcMain.handle(IPC_CHANNELS.HOTKEY_CANCEL_CAPTURE, () => {
    cancelHotkeyCapture();
  });

  // Get display name for a hotkey (for initial render)
  ipcMain.handle(IPC_CHANNELS.HOTKEY_GET_DISPLAY_NAME, (_event, hotkey: Hotkey) => {
    return formatHotkey(hotkey);
  });

  // Server management handlers
  ipcMain.handle(IPC_CHANNELS.SERVER_GET_STATUS, () => {
    if (!serverManagerRef) {
      return { status: 'idle', managed: false };
    }
    return serverManagerRef.getState();
  });

  ipcMain.handle(IPC_CHANNELS.SERVER_START, async () => {
    if (!serverManagerRef) {
      throw new Error('Server manager not initialized');
    }
    await serverManagerRef.start();
    return serverManagerRef.getState();
  });

  ipcMain.handle(IPC_CHANNELS.SERVER_STOP, async () => {
    if (!serverManagerRef) {
      throw new Error('Server manager not initialized');
    }
    await serverManagerRef.stop();
    return serverManagerRef.getState();
  });

  ipcMain.handle(IPC_CHANNELS.SERVER_RESTART, async () => {
    if (!serverManagerRef) {
      throw new Error('Server manager not initialized');
    }
    await serverManagerRef.restart();
    return serverManagerRef.getState();
  });

  // The renderer calls this once the server confirms an engine change is saved.
  ipcMain.handle(IPC_CHANNELS.SERVER_RETRY_GPU, (_event, confirmation: unknown) => {
    if (!confirmation || typeof confirmation !== 'object' || Object.getPrototypeOf(confirmation) !== Object.prototype
      || Reflect.ownKeys(confirmation).length !== 1 || !Object.hasOwn(confirmation, 'episodeId')
      || !('episodeId' in confirmation) || typeof confirmation.episodeId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(confirmation.episodeId)) {
      throw new TypeError('Invalid GPU retry confirmation');
    }
    serverManagerRef?.retryGpuAfterEngineChange(confirmation.episodeId);
  });

  ipcMain.handle(IPC_CHANNELS.SERVER_GET_LOGS, () => {
    if (!serverManagerRef) {
      return [];
    }
    return serverManagerRef.getLogs();
  });

  // GPU-pack controls are local to Electron main and remain available while the server is down.
  ipcMain.handle(IPC_CHANNELS.GPU_PACK_GET_STATE, async () => {
    return gpuPackManagerRef?.getState() ?? GPU_PACK_UNAVAILABLE_STATE;
  });

  ipcMain.handle(IPC_CHANNELS.GPU_PACK_INSTALL, async () => {
    return gpuPackManagerRef?.install() ?? GPU_PACK_UNAVAILABLE_STATE;
  });

  ipcMain.handle(IPC_CHANNELS.GPU_PACK_REPAIR, async () => {
    return gpuPackManagerRef?.repair() ?? GPU_PACK_UNAVAILABLE_STATE;
  });

  ipcMain.handle(IPC_CHANNELS.GPU_PACK_REMOVE, async () => {
    return gpuPackManagerRef?.remove() ?? GPU_PACK_UNAVAILABLE_STATE;
  });

  // Server settings (REST API proxy)
  ipcMain.handle(IPC_CHANNELS.GET_SERVER_SETTINGS, async () => {
    return getServerSettings(getServerApiUrl());
  });

  ipcMain.handle(
    IPC_CHANNELS.UPDATE_SERVER_SETTINGS,
    async (_event, patch: Record<string, unknown>) => {
      return updateServerSettings(patch, getServerApiUrl());
    }
  );

  ipcMain.handle(IPC_CHANNELS.REMOVE_DOWNLOADED_MODELS, async (_event, request: unknown) => {
    return removeDownloadedModels(request, getServerApiUrl());
  });

  // Notify-only release update check
  ipcMain.handle(IPC_CHANNELS.RELEASE_UPDATE_GET, () => {
    return releaseCheckerRef?.getCurrentNotice() ?? null;
  });

  ipcMain.handle(IPC_CHANNELS.RELEASE_UPDATE_DISMISS, (_event, version: unknown) => {
    if (typeof version !== 'string' || version.trim().length === 0) {
      throw new TypeError('Invalid release version');
    }
    releaseCheckerRef?.dismiss(version);
  });

  ipcMain.handle(IPC_CHANNELS.RELEASE_UPDATE_OPEN, async (_event, url: unknown) => {
    if (!isSafeReleasePageUrl(url)) {
      throw new TypeError('Invalid release URL');
    }
    await shell.openExternal(url);
  });
}
