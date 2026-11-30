import type { MurmurAPI } from '../main/preload/overlay.js';
import type {
  AvailableEngine,
  ConnectionStatePayload,
  EngineStatus,
  GpuPackState,
  HistoryEntryWithGroup,
  HistoryDeleteResult,
  HistoryExportRequest,
  HistoryExportResult,
  HistoryFilters,
  HistoryResponse,
  HistoryRetention,
  HistoryRetentionDryRun,
  HistoryRetentionPruneResult,
  HistoryRetentionSetRequest,
  HistoryRetentionSetResult,
  HistoryRetentionStatus,
  Hotkey,
  InsightsRange,
  InsightsResponse,
  RecordingDebugState,
  RecordingStatePayload,
  ServerLogEntry,
  ServerSettingsResponse,
  ServerStatePayload,
  Settings,
  TranscriptionPayload,
} from '$shared/types';
import type { ReleaseUpdateNotice } from '$shared/release-update';

declare global {
  interface Window {
    murmurMain: {
      closeWindow: () => void;
      minimizeWindow: () => void;
      maximizeWindow: () => void;
      getAppVersion: () => Promise<string>;
      getSettings: () => Promise<Settings>;
      onSettingsChanged: (callback: (settings: Settings) => void) => () => void;
      onAudioLevel: (callback: (level: number) => void) => () => void;
      updateSetting: <K extends keyof Settings>(key: K, value: Settings[K]) => Promise<void>;
      importHotwordsFromFile: () => Promise<string | null>;
      exportHotwordsToFile: (hotwordsCsl: string) => Promise<boolean>;
      startHotkeyCapture: () => Promise<{ hotkey: Hotkey; displayName: string }>;
      cancelHotkeyCapture: () => Promise<void>;
      getHotkeyDisplayName: (hotkey: Hotkey) => Promise<string>;
      getHistoryEntries: (offset: number, limit: number, filters?: HistoryFilters) => Promise<HistoryResponse>;
      getHistoryEntryIds: (filters?: HistoryFilters) => Promise<string[]>;
      exportHistory: (request: HistoryExportRequest) => Promise<HistoryExportResult>;
      deleteHistoryEntry: (id: string) => Promise<void>;
      deleteHistoryEntries: (ids: string[]) => Promise<HistoryDeleteResult>;
      previewHistoryRetention: (retention: HistoryRetention) => Promise<HistoryRetentionDryRun>;
      getHistoryRetentionStatus: () => Promise<HistoryRetentionStatus>;
      setHistoryRetention: (request: HistoryRetentionSetRequest) => Promise<HistoryRetentionSetResult>;
      onHistoryRetentionPruned: (callback: (result: HistoryRetentionPruneResult) => void) => () => void;
      onHistoryRetentionStatus: (callback: (status: HistoryRetentionStatus) => void) => () => void;
      getInsights: (range: InsightsRange) => Promise<InsightsResponse | null>;
      rebuildInsights: () => Promise<void>;
      onNewHistoryEntry: (callback: (entry: HistoryEntryWithGroup) => void) => () => void;
      copyToClipboard: (text: string) => Promise<void>;
      copyDiagnostics: () => Promise<void>;
      getRecordingDebugState: () => Promise<RecordingDebugState>;
      startRecording: () => Promise<RecordingDebugState>;
      stopRecording: () => Promise<RecordingDebugState>;
      toggleRecording: () => Promise<RecordingDebugState>;
      onRecordingState: (callback: (payload: RecordingStatePayload) => void) => () => void;
      onConnectionState: (callback: (payload: ConnectionStatePayload) => void) => () => void;
      onTranscription: (callback: (payload: TranscriptionPayload) => void) => () => void;
      removeRecordingListeners: () => void;
      getServerStatus: () => Promise<ServerStatePayload>;
      startServer: () => Promise<ServerStatePayload>;
      stopServer: () => Promise<ServerStatePayload>;
      restartServer: () => Promise<ServerStatePayload>;
      getServerLogs: () => Promise<ServerLogEntry[]>;
      getGpuPackState: () => Promise<GpuPackState>;
      installGpuPack: () => Promise<GpuPackState>;
      repairGpuPack: () => Promise<GpuPackState>;
      removeGpuPack: () => Promise<GpuPackState>;
      onGpuPackStateChange: (callback: (state: GpuPackState) => void) => () => void;
      onServerStateChange: (callback: (state: ServerStatePayload) => void) => () => void;
      onServerLog: (callback: (entry: ServerLogEntry) => void) => () => void;
      removeServerListeners: () => void;
      getServerSettings: () => Promise<ServerSettingsResponse>;
      updateServerSettings: (patch: Record<string, unknown>) => Promise<ServerSettingsResponse>;
      getEngineStatus: () => Promise<EngineStatus>;
      getAvailableEngines: () => Promise<AvailableEngine[]>;
      getReleaseUpdateNotice: () => Promise<ReleaseUpdateNotice | null>;
      dismissReleaseUpdate: (version: string) => Promise<void>;
      openReleasePage: (url: string) => Promise<void>;
      onReleaseUpdateNotice: (callback: (notice: ReleaseUpdateNotice | null) => void) => () => void;
      removeAllListeners: () => void;
    };
    murmur: MurmurAPI;
  }
}

export {};
