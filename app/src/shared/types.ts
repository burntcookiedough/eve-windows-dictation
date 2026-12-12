// Recording/Session states
export type RecordingState = 'idle' | 'listening' | 'transcribing' | 'processing' | 'success' | 'notice' | 'error';
export type RecordingDelivery =
  | 'pasted'
  | 'copied'
  | 'saved'
  | 'copied_not_pasted'
  | 'saved_not_pasted'
  | 'admin_copied'
  | 'admin_saved'
  | 'paste_skipped'
  | 'failed'
  | 'history_failed';
export type DictationSessionMode = 'quick' | 'long';
export type InsightsRange = 'today' | '7d' | '30d' | '90d' | '1y' | 'all';

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error';

// Server management states
export type ServerStatus = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped' | 'error';

/** Runtime identity reported by the Python health endpoint. */
export interface ServerRuntimeFingerprint {
  app_build: string | null;
  server_build: string;
  pack_id: string | null;
  effective_device: string | null;
}

export type GpuPackFailureCode =
  | 'download_failed'
  | 'integrity_failed'
  | 'pack_invalid'
  | 'storage_failed'
  | 'insufficient_space'
  | 'space_unknown'
  | 'busy';

export type GpuPackUnavailableCode =
  | 'descriptor_missing'
  | 'invalid_descriptor'
  | 'incompatible_build';

/** GPU pack state safe to serialize over IPC. Never includes a URL or path. */
export type GpuPackState =
  | { status: 'unavailable'; code: GpuPackUnavailableCode }
  | { status: 'missing'; packId: string; downloadBytes: number }
  | { status: 'downloading'; packId: string; receivedBytes: number; totalBytes: number }
  | { status: 'validating'; packId: string }
  | { status: 'ready'; packId: string; restartRequired: true }
  | {
      status: 'failed';
      code: GpuPackFailureCode;
      retryable: boolean;
    };

export interface ServerPidFile {
  pid: number;
  port: number;
  startedAt: number;
}

/**
 * Whether auto-paste can insert text. `warming` holds the user-visible Ready
 * state for a bounded time while the paste helpers start; `degraded` means they
 * did not become ready, so dictation keeps its copy and History fallback.
 */
export type PasteReadiness = 'off' | 'warming' | 'ready' | 'degraded';

export interface ServerStatePayload {
  status: ServerStatus;
  pid?: number;
  port?: number;
  version?: string;
  uptime?: number;
  error?: string;
  wsUrl?: string;
  managed: boolean; // false when Eve detected an already-running server
  engineStatus?: EngineStatus;
  diagnostics?: ServerDiagnostics;
  modelDownload?: ModelDownloadState;
  runtime?: ServerRuntimeFingerprint;
  pasteReadiness?: PasteReadiness;
  gpuFallbackEpisodeId?: string;
  restartReason?: 'gpu_retry';
}

export interface ServerLogEntry {
  timestamp: number;
  level: 'stdout' | 'stderr';
  message: string;
}

export interface DiagnosticWarning {
  code: string;
  message: string;
  action?: string;
  url?: string;
  severity: 'warning' | 'error';
}

export interface CudaDiagnostics {
  available: boolean;
  device: string;
  reason?: string | null;
  name?: string | null;
  compute_capability?: string | null;
}

export interface CudaDllDiagnostics {
  available: boolean;
  detail?: string | null;
}

export interface NvidiaDriverDiagnostics {
  available: boolean;
  version?: string | null;
  minimum_version?: string | null;
  meets_minimum?: boolean | null;
}

export interface VcRedistDiagnostics {
  required: boolean;
  installed?: boolean | null;
  missing?: string[] | null;
  url?: string | null;
}

export interface ServerDiagnostics {
  generated_at: string;
  cuda: CudaDiagnostics;
  cuda_dlls: CudaDllDiagnostics;
  nvidia_driver: NvidiaDriverDiagnostics;
  vc_redist: VcRedistDiagnostics;
  warnings: DiagnosticWarning[];
}

export interface ModelDownloadState {
  model: string;
  size_gb: number;
  status: 'missing' | 'partial' | 'downloading' | 'ready' | 'error';
  cached?: boolean;
  detail?: string;
  repo_id?: string;
  path?: string;
  missing_files?: string[];
  partial_files?: string[];
  updated_at?: string;
  phase?: 'checking' | 'downloading' | 'loading' | 'ready' | 'error';
  progress_percent?: number;
  downloaded_bytes?: number;
  total_bytes?: number;
  bytes_per_second?: number;
  eta_seconds?: number;
  current_file?: string;
  started_at?: string;
}

// IPC State payloads
export interface RecordingStatePayload {
  state: RecordingState;
  delivery?: RecordingDelivery;
  isRecording: boolean;
  mode?: DictationSessionMode;
}

export type SetupAction = 'start' | 'pause' | 'leave' | 'complete';

export type SetupPracticeUpdate =
  | { phase: 'starting' | 'listening' | 'paused' }
  | { phase: 'retry'; reason: 'engine' | 'audio' }
  | { phase: 'result'; text: string };

export interface ConnectionStatePayload {
  status: ConnectionState;
  error?: string;
}

export interface RecordingWarningPayload {
  code: string;
  message: string;
}

export interface AudioCaptureErrorPayload {
  code: string;
  message: string;
  deviceId?: string;
  sessionId?: number;
}

export interface RecordingStatusPayload {
  status: 'long_dictation_started' | 'long_dictation_processing';
  message?: string;
  chunkIndex?: number;
  chunkTotal?: number;
  audioDuration?: number;
}

export interface TranscriptionPayload {
  type: 'partial' | 'final';
  text: string;
  confidence: number;
  perfTraceId?: string;
}

export interface OverlayPerfObservation {
  traceId: string;
  clockDomain: 'overlay_performance_now';
  captureStartedAt: number | null;
  mediaResolvedAt: number | null;
  contextCreatedAt: number | null;
  workletModuleLoadedAt: number | null;
  captureReadyAt: number | null;
  firstAudioPostedAt: number | null;
  lastAudioAt: number | null;
  stopRequestedAt: number | null;
  firstPartialReceivedAt: number | null;
  finalReceivedAt: number | null;
  finalDomCommittedAt: number | null;
}

export interface RecordingDebugState {
  recording: RecordingStatePayload;
  connection: ConnectionStatePayload;
  transcription: TranscriptionPayload | null;
}

// Transcription history entry
export interface TranscriptionEntry {
  id: string;
  timestamp: number;
  text: string;
  audioDuration: number;
  confidence: number;
  transcriptionTime: number;
  wordCount?: number;
  sessionMode?: DictationSessionMode;
  engine?: string;
  model?: string;
  device?: string;
  computeType?: string;
  cudaActive?: boolean;
  editedAt?: number;
  originalText?: string;
}

// History entry with date group for UI display
export interface HistoryEntryWithGroup extends TranscriptionEntry {
  dateGroup: string; // "Today", "Yesterday", "This Week", "Jan 15", etc.
}

// Filters for history queries
export interface HistoryFilters {
  sessionMode?: DictationSessionMode;
  text?: string;
  dateFrom?: number;
  dateTo?: number;
  minDuration?: number;
  maxDuration?: number;
  minConfidence?: number;
}

// Response from history queries
export interface HistoryResponse {
  entries: HistoryEntryWithGroup[];
  hasMore: boolean;
}

// requestedCount counts the deduplicated, non-empty IDs supplied by the caller.
export interface HistoryDeleteResult {
  requestedCount: number;
  deletedCount: number;
  deletedIds: string[];
  missingIds: string[];
}

export type HistoryExportFormat = 'json' | 'csv';

export type HistoryExportRequest =
  | { format: HistoryExportFormat; scope: 'all' }
  | { format: HistoryExportFormat; scope: 'selected'; ids: string[] };

export interface HistoryExportResult {
  status: 'saved' | 'cancelled';
  requestedCount: number;
  exportedCount: number;
  missingCount: number;
}

export type HistoryRetention = 'forever' | '90d' | '30d' | '7d';

export const HISTORY_RETENTION_OPTIONS: readonly HistoryRetention[] = ['forever', '90d', '30d', '7d'];

export interface HistoryRetentionDryRun {
  retention: HistoryRetention;
  cutoffTimestamp: number | null;
  expiredCount: number;
  confirmationToken?: string;
}

export type HistoryRetentionPauseReason = 'missing_cutoff' | 'clock_jump';

export interface HistoryRetentionStatus {
  retention: HistoryRetention;
  lastAutoCutoff: number | null;
  lastAutoRunAt: number | null;
  catchingUp: boolean;
  paused: boolean;
  pauseReason?: HistoryRetentionPauseReason;
}

export interface HistoryRetentionPruneResult {
  retention: HistoryRetention;
  deletedCount: number;
  deletedIds: string[];
  effectiveCutoff: number | null;
  targetCutoff: number | null;
  catchingUp: boolean;
  paused: boolean;
  pauseReason?: HistoryRetentionPauseReason;
  skippedReason?:
    | 'retention_forever'
    | 'invalid_clock'
    | 'lengthened'
    | 'missing_last_auto_cutoff'
    | 'paused_needs_confirmation'
    | 'cooldown_active'
    | 'cooldown_future_clock';
}

export interface HistoryRetentionSetRequest {
  retention: HistoryRetention;
  confirmationToken?: string;
}

export interface HistoryRetentionSetResult {
  settings: Settings;
  pruned: HistoryRetentionPruneResult;
}

export interface InsightSourceEntry {
  id: string;
  timestamp: number;
  text: string;
  audioDuration: number;
  transcriptionTime: number;
  confidence: number;
  wordCount?: number;
}

export interface InsightsSummary {
  totalDictations: number;
  totalWords: number;
  totalAudioSeconds: number;
  totalProcessingMs: number;
  avgConfidence: number;
  avgWpm: number;
  avgProcessingRatio: number;
  avgWordsPerDictation: number;
  longestStreakDays: number;
  busiestDay?: {
    date: string;
    label: string;
    words: number;
    dictations: number;
  };
}

export interface InsightsTrendPoint {
  date: string;
  label: string;
  dictations: number;
  words: number;
  audioSeconds: number;
  processingMs: number;
  avgWpm: number;
  avgConfidence: number;
  avgProcessingRatio: number;
}

export interface InsightsWordStat {
  text: string;
  count: number;
}

export interface InsightsEntryStat {
  id: string;
  timestamp: number;
  text: string;
  wordCount: number;
  audioDuration: number;
  transcriptionTime: number;
  processingRatio: number;
}

export interface InsightsResponse {
  range: InsightsRange;
  generatedAt: number;
  hasData: boolean;
  indexing: {
    isIndexing: boolean;
    processedEntries: number;
    totalEntries: number;
  };
  summary: InsightsSummary;
  trends: InsightsTrendPoint[];
  commonWords: InsightsWordStat[];
  commonPhrases: InsightsWordStat[];
  longestEntries: InsightsEntryStat[];
  slowestEntries: InsightsEntryStat[];
  yearActivity?: Array<{ date: string; words: number; dictations: number }>;
  currentStreakDays?: number;
  hourlyDictations?: number[];
  previousPeriodWords?: number;
  fastestEntry?: InsightsEntryStat;
}

// Hotkey configuration
export interface Hotkey {
  keycode: number;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

/**
 * Where finished text goes. Paste modes paste into the window that was active
 * when dictation started; they differ only in what the clipboard holds afterwards.
 */
export type DeliveryMode =
  | 'paste_keep_clipboard' // Paste, then restore the clipboard the user had before.
  | 'paste_leave_text' // Paste and leave the dictated text on the clipboard.
  | 'copy_only' // Copy to the clipboard without pasting.
  | 'history_only'; // Leave the clipboard alone; the text is only saved to History.

export const DELIVERY_MODES: readonly DeliveryMode[] = ['paste_keep_clipboard', 'paste_leave_text', 'copy_only', 'history_only'];

export function deliveryPastes(delivery: DeliveryMode): boolean {
  return delivery === 'paste_keep_clipboard' || delivery === 'paste_leave_text';
}

function leavesTextOnClipboard(delivery: DeliveryMode | undefined): boolean {
  return delivery === 'copy_only' || delivery === 'paste_leave_text';
}

/**
 * Delivery for a finished dictation. Whether to paste is fixed when the session
 * starts. The text stays on the clipboard only when both the choice at keydown and
 * the current choice leave it there, so a change during recording never puts the
 * transcript on a clipboard either choice meant to keep.
 */
export function finalDelivery(atKeydown: DeliveryMode, current: DeliveryMode | undefined, paste: boolean): DeliveryMode {
  const leaveText = leavesTextOnClipboard(atKeydown) && leavesTextOnClipboard(current);
  if (paste) return leaveText ? 'paste_leave_text' : 'paste_keep_clipboard';
  return leaveText ? 'copy_only' : 'history_only';
}

// Settings (v0 uses hardcoded values, but define the shape)
export interface Settings {
  hotkey: Hotkey;
  longHotkey: Hotkey;
  holdToTalk: boolean;
  delivery: DeliveryMode;
  silenceTimeout: number;
  // Post-processing
  appendPeriod: boolean;
  appendSpace: boolean;
  /** Turn the spoken phrases "new line" and "new paragraph" into line breaks. */
  spokenLineBreaks: boolean;
  // Audio
  selectedDeviceId: string; // 'default' uses system default
  // Startup behavior
  firstRunCompleted: boolean;
  launchOnBoot: boolean;
  startMinimized: boolean;
  appearance: 'dark' | 'light';
  checkForUpdates: boolean;
  diagnosticLogs: boolean;
  // Recognition vocabulary hints
  hotwordsEnabled: boolean;
  hotwordsCsl: string;
  // History retention
  historyRetention: HistoryRetention;
}

// Server settings types (fetched from server REST API)
export interface ServerSettingOption<T> {
  value: T;
  label: string;
  description?: string;
  disabled?: boolean;
  reason?: string;
  device_compatibility?: Record<string, { disabled: boolean; reason?: string | null }>;
}

export interface ServerSetting<T> {
  value: T;
  label: string;
  description: string;
  type: 'select' | 'number' | 'bool' | 'text';
  options?: Array<ServerSettingOption<T>>;
  range?: [number, number];
  requires_reload: boolean;
  category: string;
  visible_when?: Record<string, unknown>;
  readonly?: boolean;
}

/**
 * Presentation metadata supplied by the server-owned model catalog.
 *
 * The renderer treats this as optional metadata, not an allowlist: raw model
 * and local/custom repository settings remain usable when an older server does
 * not return a catalog entry.
 */
export interface ModelCatalogItem {
  model: string;
  label: string;
  summary: string;
  repo_id: string;
  size_gb: number;
  language_label: string;
  languages: string[];
  supports_hotwords: boolean;
}

export interface EngineInfo {
  id: string;
  name: string;
  model: string;
  supports_hotwords: boolean;
  languages: string[];
  model_size_gb: number;
  gpu_name?: string | null;
  gpu_vram_gb?: number | null;
  estimated_max_duration_s?: number | null;
  repo_id?: string | null;
  model_path?: string | null;
  device?: string | null;
  compute_type?: string | null;
  cuda_active?: boolean | null;
  load_time_s?: number | null;
  last_transcription_latency_s?: number | null;
  vram_used_gb?: number | null;
}

export interface EngineStatus {
  current: string;
  status: 'loading' | 'ready' | 'error';
  info?: EngineInfo;
  message?: string;
  error_code?: string;
  pending?: {
    engine: string;
    model?: string;
    status: 'loading' | 'ready' | 'error';
    message?: string;
    error_code?: string;
  };
  recovery?: {
    action: 'restart_server';
    message: string;
  };
}

export interface ServerSettingsResponse {
  settings: Record<string, ServerSetting<unknown>>;
  engine_status: EngineStatus;
  model_catalog?: ModelCatalogItem[];
  reload_required?: boolean;
  reload_started?: boolean;
  active_sessions?: number;
  note?: string;
}

/** Outcome of removing the speech models Eve downloaded; model IDs come from the catalog. */
export type RemoveDownloadedModelsResult =
  | { status: 'done'; removed: string[]; keptInUse: string[]; failed: string[]; freedBytes: number }
  | { status: 'busy' };

// Window bounds for position/size persistence
export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

// Default settings for v0
export const DEFAULT_SETTINGS: Settings = {
  hotkey: {
    keycode: 3675, // Meta/Windows in libuiohook
    ctrlKey: true,
    altKey: false,
    shiftKey: false,
    metaKey: false,
  },
  longHotkey: {
    keycode: 3675, // Ctrl+Shift+Win in the Windows UI; Meta in libuiohook storage
    ctrlKey: true,
    altKey: false,
    shiftKey: true,
    metaKey: false,
  },
  holdToTalk: true,
  delivery: 'paste_keep_clipboard',
  silenceTimeout: 15,
  // Post-processing
  appendPeriod: true,
  appendSpace: false,
  spokenLineBreaks: false,
  // Audio
  selectedDeviceId: 'default',
  // Startup behavior
  firstRunCompleted: false,
  launchOnBoot: false,
  startMinimized: false,
  appearance: 'dark',
  checkForUpdates: true,
  diagnosticLogs: false,
  // Recognition vocabulary hints
  hotwordsEnabled: false,
  hotwordsCsl: '',
  // History retention
  historyRetention: 'forever',
};
