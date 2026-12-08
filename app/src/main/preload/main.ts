import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants.js';
import type {
  HistoryFilters,
  HistoryDeleteResult,
  HistoryExportRequest,
  HistoryExportResult,
  HistoryResponse,
  HistoryEntryWithGroup,
  HistoryRetention,
  HistoryRetentionDryRun,
  HistoryRetentionPruneResult,
  HistoryRetentionSetRequest,
  HistoryRetentionSetResult,
  HistoryRetentionStatus,
  InsightsRange,
  InsightsResponse,
  Settings,
  SetupAction,
  SetupPracticeUpdate,
  Hotkey,
  ServerStatePayload,
  ServerLogEntry,
  RecordingDebugState,
  RecordingStatePayload,
  ConnectionStatePayload,
  TranscriptionPayload,
  ServerSettingsResponse,
  RemoveDownloadedModelsResult,
  GpuPackState,
} from '../../shared/types.js';
import type { ReleaseUpdateNotice } from '../../shared/release-update.js';

// Define the API exposed to the main window renderer
const murmurMainAPI = {
  // Settings
  getAppVersion: (): Promise<string> => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_APP_VERSION);
  },

  getSettings: (): Promise<Settings> => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_SETTINGS);
  },

  deleteAllEveData: (): Promise<boolean> => {
    return ipcRenderer.invoke(IPC_CHANNELS.DELETE_ALL_EVE_DATA);
  },

  updateSetting: <K extends keyof Settings>(key: K, value: Settings[K]) => {
    return ipcRenderer.invoke(IPC_CHANNELS.UPDATE_SETTING, key, value);
  },

  onSettingsChanged: (callback: (settings: Settings) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, settings: Settings) => callback(settings);
    ipcRenderer.on(IPC_CHANNELS.SETTINGS_CHANGED, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.SETTINGS_CHANGED, handler);
  },

  enterSetup: (): Promise<number> => {
    return ipcRenderer.invoke(IPC_CHANNELS.SETUP_ACTION, 'enter');
  },

  setupAction: (action: SetupAction, visitId: number): Promise<void> => {
    return ipcRenderer.invoke(IPC_CHANNELS.SETUP_ACTION, action, visitId);
  },

  onSetupPracticeUpdate: (callback: (visitId: number, update: SetupPracticeUpdate) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, visitId: number, update: SetupPracticeUpdate) => callback(visitId, update);
    ipcRenderer.on(IPC_CHANNELS.SETUP_PRACTICE_UPDATE, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.SETUP_PRACTICE_UPDATE, handler);
  },

  onAudioLevel: (callback: (level: number) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, level: number) => callback(level);
    ipcRenderer.on(IPC_CHANNELS.STATE_AUDIO_LEVEL, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.STATE_AUDIO_LEVEL, handler);
  },

  importHotwordsFromFile: (): Promise<string | null> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HOTWORDS_IMPORT);
  },

  exportHotwordsToFile: (hotwordsCsl: string): Promise<boolean> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HOTWORDS_EXPORT, hotwordsCsl);
  },

  // Hotkey capture
  startHotkeyCapture: (): Promise<{ hotkey: Hotkey; displayName: string }> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HOTKEY_START_CAPTURE);
  },

  cancelHotkeyCapture: (): Promise<void> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HOTKEY_CANCEL_CAPTURE);
  },

  getHotkeyDisplayName: (hotkey: Hotkey): Promise<string> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HOTKEY_GET_DISPLAY_NAME, hotkey);
  },

  // History
  getHistoryEntries: (offset: number, limit: number, filters?: HistoryFilters): Promise<HistoryResponse> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HISTORY_GET_ENTRIES, offset, limit, filters);
  },

  getHistoryEntryIds: (filters?: HistoryFilters): Promise<string[]> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HISTORY_GET_ENTRY_IDS, filters);
  },

  exportHistory: (request: HistoryExportRequest): Promise<HistoryExportResult> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HISTORY_EXPORT, request);
  },

  deleteHistoryEntry: (id: string): Promise<void> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HISTORY_DELETE, id);
  },

  deleteHistoryEntries: (ids: string[]): Promise<HistoryDeleteResult> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HISTORY_DELETE_BULK, ids);
  },

  previewHistoryRetention: (retention: HistoryRetention): Promise<HistoryRetentionDryRun> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HISTORY_RETENTION_PREVIEW, retention);
  },

  getHistoryRetentionStatus: (): Promise<HistoryRetentionStatus> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HISTORY_RETENTION_STATUS);
  },

  setHistoryRetention: (request: HistoryRetentionSetRequest): Promise<HistoryRetentionSetResult> => {
    return ipcRenderer.invoke(IPC_CHANNELS.HISTORY_RETENTION_SET, request);
  },

  onHistoryRetentionPruned: (callback: (result: HistoryRetentionPruneResult) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, result: HistoryRetentionPruneResult) => {
      callback(result);
    };
    ipcRenderer.on(IPC_CHANNELS.HISTORY_RETENTION_PRUNED, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.HISTORY_RETENTION_PRUNED, handler);
  },

  onHistoryRetentionStatus: (callback: (status: HistoryRetentionStatus) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: HistoryRetentionStatus) => {
      callback(status);
    };
    ipcRenderer.on(IPC_CHANNELS.HISTORY_RETENTION_STATUS, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.HISTORY_RETENTION_STATUS, handler);
  },

  getInsights: (range: InsightsRange): Promise<InsightsResponse | null> => {
    return ipcRenderer.invoke(IPC_CHANNELS.INSIGHTS_GET, range);
  },

  onNewHistoryEntry: (callback: (entry: HistoryEntryWithGroup) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, entry: HistoryEntryWithGroup) => {
      callback(entry);
    };
    ipcRenderer.on(IPC_CHANNELS.HISTORY_NEW_ENTRY, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.HISTORY_NEW_ENTRY, handler);
  },

  // Clipboard
  copyToClipboard: (text: string): Promise<void> => {
    return ipcRenderer.invoke(IPC_CHANNELS.COMMAND_COPY_TO_CLIPBOARD, text);
  },

  copyDiagnostics: (): Promise<void> => {
    return ipcRenderer.invoke(IPC_CHANNELS.COMMAND_COPY_DIAGNOSTICS);
  },

  openDiagnosticLogFolder: (): Promise<boolean> => {
    return ipcRenderer.invoke(IPC_CHANNELS.OPEN_DIAGNOSTIC_LOG_FOLDER);
  },

  // Recording controls and state (for Test view)
  getRecordingDebugState: (): Promise<RecordingDebugState> => {
    return ipcRenderer.invoke(IPC_CHANNELS.RECORDING_GET_STATE);
  },

  startRecording: (): Promise<RecordingDebugState> => {
    return ipcRenderer.invoke(IPC_CHANNELS.RECORDING_START);
  },

  stopRecording: (): Promise<RecordingDebugState> => {
    return ipcRenderer.invoke(IPC_CHANNELS.RECORDING_STOP);
  },

  onRecordingState: (callback: (payload: RecordingStatePayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: RecordingStatePayload) => {
      callback(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.STATE_RECORDING, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.STATE_RECORDING, handler);
  },

  onConnectionState: (callback: (payload: ConnectionStatePayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: ConnectionStatePayload) => {
      callback(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.STATE_CONNECTION, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.STATE_CONNECTION, handler);
  },

  onTranscription: (callback: (payload: TranscriptionPayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: TranscriptionPayload) => {
      callback(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.STATE_TRANSCRIPTION, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.STATE_TRANSCRIPTION, handler);
  },

  removeRecordingListeners: (): void => {
    ipcRenderer.removeAllListeners(IPC_CHANNELS.STATE_AUDIO_LEVEL);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.STATE_RECORDING);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.STATE_CONNECTION);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.STATE_TRANSCRIPTION);
  },

  // Server management
  getServerStatus: (): Promise<ServerStatePayload> => {
    return ipcRenderer.invoke(IPC_CHANNELS.SERVER_GET_STATUS);
  },

  startServer: (): Promise<ServerStatePayload> => {
    return ipcRenderer.invoke(IPC_CHANNELS.SERVER_START);
  },

  stopServer: (): Promise<ServerStatePayload> => {
    return ipcRenderer.invoke(IPC_CHANNELS.SERVER_STOP);
  },

  restartServer: (): Promise<ServerStatePayload> => {
    return ipcRenderer.invoke(IPC_CHANNELS.SERVER_RESTART);
  },

  /** Retries GPU after a confirmed engine change while a session CPU fallback is active. */
  retryGpuAfterEngineChange: (patch: Record<string, unknown>): Promise<ServerStatePayload | null> => {
    return ipcRenderer.invoke(IPC_CHANNELS.SERVER_RETRY_GPU, patch);
  },

  getServerLogs: (): Promise<ServerLogEntry[]> => {
    return ipcRenderer.invoke(IPC_CHANNELS.SERVER_GET_LOGS);
  },

  // Optional GPU runtime pack (independent from Python server state)
  getGpuPackState: (): Promise<GpuPackState> => {
    return ipcRenderer.invoke(IPC_CHANNELS.GPU_PACK_GET_STATE);
  },

  installGpuPack: (): Promise<GpuPackState> => {
    return ipcRenderer.invoke(IPC_CHANNELS.GPU_PACK_INSTALL);
  },

  repairGpuPack: (): Promise<GpuPackState> => {
    return ipcRenderer.invoke(IPC_CHANNELS.GPU_PACK_REPAIR);
  },

  removeGpuPack: (): Promise<GpuPackState> => {
    return ipcRenderer.invoke(IPC_CHANNELS.GPU_PACK_REMOVE);
  },

  onGpuPackStateChange: (callback: (state: GpuPackState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: GpuPackState) => {
      callback(state);
    };
    ipcRenderer.on(IPC_CHANNELS.GPU_PACK_STATE_CHANGE, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.GPU_PACK_STATE_CHANGE, handler);
  },

  onServerStateChange: (callback: (state: ServerStatePayload) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: ServerStatePayload) => {
      callback(state);
    };
    ipcRenderer.on(IPC_CHANNELS.SERVER_STATE_CHANGE, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.SERVER_STATE_CHANGE, handler);
  },

  onServerLog: (callback: (entry: ServerLogEntry) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, entry: ServerLogEntry) => {
      callback(entry);
    };
    ipcRenderer.on(IPC_CHANNELS.SERVER_LOG, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.SERVER_LOG, handler);
  },

  // Server settings (REST API proxy)
  getServerSettings: (): Promise<ServerSettingsResponse> => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_SERVER_SETTINGS);
  },

  updateServerSettings: (patch: Record<string, unknown>): Promise<ServerSettingsResponse> => {
    return ipcRenderer.invoke(IPC_CHANNELS.UPDATE_SERVER_SETTINGS, patch);
  },

  removeDownloadedModels: (): Promise<RemoveDownloadedModelsResult> => {
    return ipcRenderer.invoke(IPC_CHANNELS.REMOVE_DOWNLOADED_MODELS, { confirmed: true });
  },

  // Notify-only release update check
  getReleaseUpdateNotice: (): Promise<ReleaseUpdateNotice | null> => {
    return ipcRenderer.invoke(IPC_CHANNELS.RELEASE_UPDATE_GET);
  },

  dismissReleaseUpdate: (version: string): Promise<void> => {
    return ipcRenderer.invoke(IPC_CHANNELS.RELEASE_UPDATE_DISMISS, version);
  },

  openReleasePage: (url: string): Promise<void> => {
    return ipcRenderer.invoke(IPC_CHANNELS.RELEASE_UPDATE_OPEN, url);
  },

  onReleaseUpdateNotice: (callback: (notice: ReleaseUpdateNotice | null) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, notice: ReleaseUpdateNotice | null) => {
      callback(notice);
    };
    ipcRenderer.on(IPC_CHANNELS.RELEASE_UPDATE_CHANGED, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.RELEASE_UPDATE_CHANGED, handler);
  },

  // Cleanup
  removeAllListeners: () => {
    ipcRenderer.removeAllListeners(IPC_CHANNELS.SETTINGS_CHANGED);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.SETUP_PRACTICE_UPDATE);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.STATE_AUDIO_LEVEL);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.HISTORY_NEW_ENTRY);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.HISTORY_RETENTION_PRUNED);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.HISTORY_RETENTION_STATUS);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.SERVER_STATE_CHANGE);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.SERVER_LOG);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.STATE_RECORDING);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.STATE_CONNECTION);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.STATE_TRANSCRIPTION);
    ipcRenderer.removeAllListeners(IPC_CHANNELS.RELEASE_UPDATE_CHANGED);
  },
};

// Expose the API to the renderer
contextBridge.exposeInMainWorld('murmurMain', murmurMainAPI);

// TypeScript declaration for the exposed API
export type MurmurMainAPI = typeof murmurMainAPI;
