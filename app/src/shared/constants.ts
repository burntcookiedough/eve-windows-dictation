export const LONG_SILENCE_TIMEOUT_S = 600;

// IPC Channel names
export const IPC_CHANNELS = {
  // Main → Renderer (state updates)
  STATE_RECORDING: 'state:recording',
  STATE_CONNECTION: 'state:connection',
  STATE_TRANSCRIPTION: 'state:transcription',
  STATE_WARNING: 'state:warning',
  STATE_STATUS: 'state:status',
  STATE_AUDIO_LEVEL: 'state:audio-level',
  SETTINGS_CHANGED: 'settings:changed',

  // Main → Renderer (commands to start/stop audio capture)
  COMMAND_START_RECORDING: 'command:start-recording',
  COMMAND_STOP_RECORDING: 'command:stop-recording',

  // Renderer → Main (audio data)
  AUDIO_DATA: 'audio:data',
  AUDIO_CAPTURE_STOPPED: 'audio:capture-stopped',
  AUDIO_CAPTURE_ERROR: 'audio:capture-error',
  PERF_OVERLAY_EVENT: 'perf:overlay-event',

  // Renderer → Main (commands)
  COMMAND_COPY_TO_CLIPBOARD: 'command:copy-to-clipboard',
  COMMAND_COPY_DIAGNOSTICS: 'command:copy-diagnostics',
  OPEN_DIAGNOSTIC_LOG_FOLDER: 'command:open-diagnostic-log-folder',

  // Request/Response
  GET_APP_VERSION: 'get:app-version',
  DELETE_ALL_EVE_DATA: 'reset:all-eve-data',
  GET_SETTINGS: 'get:settings',
  UPDATE_SETTING: 'update:setting',
  SETUP_ACTION: 'setup:action',
  SETUP_PRACTICE_UPDATE: 'setup:practice-update',
  HOTWORDS_IMPORT: 'hotwords:import',
  HOTWORDS_EXPORT: 'hotwords:export',

  // Hotkey capture
  HOTKEY_START_CAPTURE: 'hotkey:start-capture',
  HOTKEY_CANCEL_CAPTURE: 'hotkey:cancel-capture',
  HOTKEY_GET_DISPLAY_NAME: 'hotkey:get-display-name',

  // History
  HISTORY_GET_ENTRIES: 'history:get-entries',
  HISTORY_GET_ENTRY_IDS: 'history:get-entry-ids',
  HISTORY_EXPORT: 'history:export',
  HISTORY_DELETE: 'history:delete',
  HISTORY_DELETE_BULK: 'history:delete-bulk',
  HISTORY_NEW_ENTRY: 'history:new-entry',
  HISTORY_RETENTION_PREVIEW: 'history:retention-preview',
  HISTORY_RETENTION_STATUS: 'history:retention-status',
  HISTORY_RETENTION_SET: 'history:retention-set',
  HISTORY_RETENTION_PRUNED: 'history:retention-pruned',

  // Insights
  INSIGHTS_GET: 'insights:get',

  // Recording test controls
  RECORDING_GET_STATE: 'recording:get-state',
  RECORDING_START: 'recording:start',
  RECORDING_STOP: 'recording:stop',

  // Server management - Request/Response
  SERVER_GET_STATUS: 'server:get-status',
  SERVER_START: 'server:start',
  SERVER_STOP: 'server:stop',
  SERVER_RESTART: 'server:restart',
  SERVER_RETRY_GPU: 'server:retry-gpu',
  SERVER_GET_LOGS: 'server:get-logs',

  // Server management - Push (main → renderer)
  SERVER_STATE_CHANGE: 'server:state-change',
  SERVER_LOG: 'server:log',

  // Optional GPU runtime pack - independent from server connectivity
  GPU_PACK_GET_STATE: 'gpu-pack:get-state',
  GPU_PACK_INSTALL: 'gpu-pack:install',
  GPU_PACK_REPAIR: 'gpu-pack:repair',
  GPU_PACK_REMOVE: 'gpu-pack:remove',
  GPU_PACK_STATE_CHANGE: 'gpu-pack:state-change',

  // Server settings (REST API proxy)
  GET_SERVER_SETTINGS: 'server:get-settings',
  UPDATE_SERVER_SETTINGS: 'server:update-settings',
  REMOVE_DOWNLOADED_MODELS: 'server:remove-downloaded-models',

  // Notify-only release update check
  RELEASE_UPDATE_GET: 'release-update:get',
  RELEASE_UPDATE_DISMISS: 'release-update:dismiss',
  RELEASE_UPDATE_OPEN: 'release-update:open',
  RELEASE_UPDATE_CHANGED: 'release-update:changed',
} as const;

/** Exact CTranslate2 wheel/build identity used by the reviewed GPU-pack descriptor. */
export const GPU_PACK_CTRANSLATE2_BUILD_ID =
  'ctranslate2-4.6.3-cp311-cp311-win_amd64-sha256:fa2f3dcda893a3f4dedeb32b5059e4085738934d93ea8dccdce4bbef2be5d3dc' as const;

// Schema 1 hashes this historical value into the pack ID used by alpha.9
// installations, partial downloads, and leases. Keep it fixed across releases.
export const GPU_PACK_V1_MANIFEST_APP_BUILD_ID = '0.8.2-alpha.9';

export const GPU_FALLBACK_WARNING_PREFIX = 'GPU unavailable — running on CPU:';

// Overlay window constants
export const OVERLAY_CONFIG = {
  WIDTH: 320,
  HEIGHT: 56,
  BOTTOM_MARGIN: 92,
} as const;

// Audio processing constants
export const AUDIO_CONFIG = {
  SAMPLE_RATE: 16000,
  WAVEFORM_BARS: 26,
} as const;

// Main window constants
export const MAIN_WINDOW_CONFIG = {
  WIDTH: 600,
  HEIGHT: 900,
  MIN_WIDTH: 400,
  MIN_HEIGHT: 600,
} as const;
