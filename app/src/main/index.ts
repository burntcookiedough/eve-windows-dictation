import { isPerfTraceEnabled, perfTraceManager } from './services/perf-trace.js';
import { app, BrowserWindow, dialog, ipcMain, screen } from 'electron';
import path from 'node:path';
import { createOverlayWindow, showOverlay, hideOverlay, positionOverlayOnActiveDisplay } from './windows/overlay.js';
import { createMainWindow, showMainWindow } from './windows/main.js';
import { setupHotkeyService } from './services/hotkey.js';
import { setupTray } from './services/tray.js';
import { setupIpcHandlers } from './ipc/handlers.js';
import {
  TranscriptionConnectionCancelledError,
  TranscriptionService,
} from './services/transcription.js';
import { HistoryService } from './services/history.js';
import { ServerManager } from './services/server-manager.js';
import { createGpuPackManager, PINNED_GPU_PACK_DESCRIPTOR } from './services/gpu-pack-manager.js';
import { processFinalTranscription } from './services/pipeline.js';
import { recordingDelivery } from './services/delivery-status.js';
import { suspendClipboardPaste } from './services/clipboard.js';
import { isPasteWarmingUp, pasteHelper, type ForegroundSnapshot } from './services/paste-helper.js';
import { autoPasteEnabled, deliveryMode, getReleaseCheckState, getSettings, getSetting, onAutoPasteChange, setReleaseCheckState } from './services/settings.js';
import { createReleaseUpdateChecker } from './services/release-check.js';
import { LOCAL_SERVER_URL } from './services/server-api-url.js';
import type { TextFrameFinal } from '../shared/protocol.js';
import { GPU_PACK_CTRANSLATE2_BUILD_ID, IPC_CHANNELS } from '../shared/constants.js';
import { buildHotwordsPrompt } from '../shared/hotwords.js';
import { getAudioFrameLevel } from '../shared/audio-level.js';
import { getModelProgressShortSummary } from '../shared/model-progress.js';
import type {
  RecordingStatePayload,
  ConnectionStatePayload,
  TranscriptionPayload,
  RecordingDebugState,
  RecordingStatusPayload,
  DictationSessionMode,
  AudioCaptureErrorPayload,
} from '../shared/types.js';
import { finalDelivery } from '../shared/types.js';
import { createLogger } from './lib/logger.js';
import { CaptureSession } from './services/capture-session.js';

const log = createLogger('App');

let overlayWindow: BrowserWindow | null = null;
let mainWindow: BrowserWindow | null = null;
let secondInstanceShowRequested = false;
let transcriptionService: TranscriptionService | null = null;
let captureSession: CaptureSession | null = null;
let historyService: HistoryService | null = null;
let serverManager: ServerManager | null = null;
let gpuPackManager: ReturnType<typeof createGpuPackManager> | null = null;
let isRecording = false;
let recordingSource: 'lab' | 'normal' | null = null;
let recordingSessionMode: DictationSessionMode = 'quick';
let isStopping = false;
let quitCleanupStarted = false;
let startLongAfterStop: { hotkeyAt: number | undefined; pasteTarget: Promise<ForegroundSnapshot> | null } | null = null;
// The window that was foreground when each session stopped. A late paste may
// bring its keydown window back only while the user is still there.
const stopForegrounds = new WeakMap<object, Promise<number | null>>();
let currentRecordingState: RecordingStatePayload = { state: 'idle', isRecording: false, mode: 'quick' };
let currentConnectionState: ConnectionStatePayload = { status: 'disconnected' };
let latestTranscription: TranscriptionPayload | null = null;
let recordingPerfTraceId: string | undefined;
let latestStatus: RecordingStatusPayload | null = null;
let recordingTerminalOverride: 'error' | null = null;
let overlaySessionGeneration = 0;
let overlayExitTimer: ReturnType<typeof setTimeout> | null = null;
let overlayHideTimer: ReturnType<typeof setTimeout> | null = null;

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    showMainWindow(mainWindow);
  } else {
    secondInstanceShowRequested = true;
  }
});

const OVERLAY_SUCCESS_DWELL_MS = 900;
const OVERLAY_NOTICE_DWELL_MS = 1500;
const OVERLAY_ERROR_DWELL_MS = 2200;
const OVERLAY_EXIT_ANIMATION_MS = 200;

function resolveGpuPackStorageRoot(): string {
  const localAppData = process.env.LOCALAPPDATA?.trim();
  const basePath = localAppData || app.getPath('userData');
  return path.join(basePath, ...(localAppData ? ['Eve', 'gpu-packs'] : ['gpu-packs']));
}

function clearOverlayDismissTimers(): void {
  if (overlayExitTimer) {
    clearTimeout(overlayExitTimer);
    overlayExitTimer = null;
  }
  if (overlayHideTimer) {
    clearTimeout(overlayHideTimer);
    overlayHideTimer = null;
  }
}

function beginOverlaySession(): number {
  overlaySessionGeneration += 1;
  clearOverlayDismissTimers();
  return overlaySessionGeneration;
}

function sendOverlayRecordingState(payload: RecordingStatePayload): void {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.webContents.send(IPC_CHANNELS.STATE_RECORDING, payload);
  }
  updateRecordingState(payload);
}

function scheduleOverlayDismiss(
  generation: number,
  mode: DictationSessionMode,
  terminalState: RecordingStatePayload['state']
): void {
  clearOverlayDismissTimers();
  const dwellByState: Partial<Record<RecordingStatePayload['state'], number>> = {
    error: OVERLAY_ERROR_DWELL_MS,
    notice: OVERLAY_NOTICE_DWELL_MS,
    success: OVERLAY_SUCCESS_DWELL_MS,
  };
  const dwellMs = dwellByState[terminalState] ?? 0;

  overlayExitTimer = setTimeout(() => {
    overlayExitTimer = null;
    if (generation !== overlaySessionGeneration || isRecording) return;

    sendOverlayRecordingState({ state: 'idle', isRecording: false, mode });
    overlayHideTimer = setTimeout(() => {
      overlayHideTimer = null;
      if (generation !== overlaySessionGeneration || isRecording) return;
      if (overlayWindow && !overlayWindow.isDestroyed()) {
        hideOverlay(overlayWindow);
      }
    }, OVERLAY_EXIT_ANIMATION_MS);
  }, dwellMs);
}

function showRecordingBusy(): void {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.webContents.send(IPC_CHANNELS.STATE_WARNING, { code: 'recording_busy', message: 'Busy' });
  }
}

function showTransientOverlayError(
  code: 'engine_not_ready' | 'engine_failed',
  message: string,
  mode: DictationSessionMode
): void {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;

  const generation = beginOverlaySession();
  positionOverlayOnActiveDisplay(overlayWindow);
  showOverlay(overlayWindow);
  overlayWindow.webContents.send(IPC_CHANNELS.STATE_WARNING, {
    code,
    message,
  });
  sendOverlayRecordingState({ state: 'error', isRecording: false, mode });
  scheduleOverlayDismiss(generation, mode, 'error');
}

function broadcastRecordingState<T>(channel: string, payload: T): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function updateRecordingState(payload: RecordingStatePayload): void {
  const nextPayload = { ...payload, mode: payload.mode ?? recordingSessionMode };
  currentRecordingState = nextPayload;
  broadcastRecordingState(IPC_CHANNELS.STATE_RECORDING, nextPayload);
  if (nextPayload.state !== 'listening') broadcastRecordingState(IPC_CHANNELS.STATE_AUDIO_LEVEL, 0);
}

function updateConnectionState(payload: ConnectionStatePayload): void {
  currentConnectionState = payload;
  broadcastRecordingState(IPC_CHANNELS.STATE_CONNECTION, payload);
}

function updateTranscription(payload: TranscriptionPayload): void {
  latestTranscription = payload;
  broadcastRecordingState(IPC_CHANNELS.STATE_TRANSCRIPTION, payload);
}

function updateStatus(payload: RecordingStatusPayload): void {
  latestStatus = payload;
  broadcastRecordingState(IPC_CHANNELS.STATE_STATUS, payload);
}

function getRecordingDebugState(): RecordingDebugState {
  return {
    recording: currentRecordingState,
    connection: currentConnectionState,
    transcription: latestTranscription,
  };
}

async function startRecording(
  source: 'lab' | 'normal',
  sessionMode: DictationSessionMode = 'quick',
  hotkeyAt?: number,
  keydownTick?: number,
  queuedPasteTarget?: Promise<ForegroundSnapshot> | null,
) {
  if (isRecording || isStopping || !overlayWindow || overlayWindow.isDestroyed()) return;
  const dispatchedAt = isPerfTraceEnabled() ? performance.now() : undefined;
  // The target and delivery mode are bound to the keydown that started this session.
  const sessionDelivery = deliveryMode;
  let pasteTarget: Promise<ForegroundSnapshot> | null = null;
  if (source === 'normal' && autoPasteEnabled) {
    pasteTarget = queuedPasteTarget === undefined ? pasteHelper.foreground(keydownTick) : queuedPasteTarget;
  }
  const autoPaste = pasteTarget !== null;

  // Packaged builds only trust the URL discovered from the managed server.
  const serverState = serverManager?.getState();
  const discoveredServerUrl = serverState?.wsUrl;
  if (app.isPackaged && !discoveredServerUrl) {
    log.error('Cannot start recording: managed server URL unavailable', {
      serverStatus: serverState?.status,
      managed: serverState?.managed,
    });
    return;
  }

  if (
    app.isPackaged &&
    serverState?.engineStatus?.status !== 'ready'
  ) {
    const engineStatus = serverState?.engineStatus;
    const progressSummary = getModelProgressShortSummary(serverState?.modelDownload);
    const message = engineStatus?.status === 'error'
      ? (engineStatus.message ?? 'The transcription engine failed to load. Open Server settings for details.')
      : progressSummary ?? 'The speech model is still loading. Keep Eve open and try again when the Server status is ready.';
    log.warn('Cannot start recording: transcription engine is not ready', {
      engine: engineStatus?.current,
      engineStatus: engineStatus?.status ?? 'unknown',
      message: engineStatus?.message,
    });
    showTransientOverlayError(
      engineStatus?.status === 'error' ? 'engine_failed' : 'engine_not_ready',
      message,
      sessionMode
    );
    return;
  }

  const sessionGeneration = beginOverlaySession();
  const serviceTraceId = perfTraceManager.startTrace()?.correlationId;
  if (hotkeyAt !== undefined) perfTraceManager.mark(serviceTraceId, 'hotkeyAt', hotkeyAt);
  if (dispatchedAt !== undefined) perfTraceManager.mark(serviceTraceId, 'recordingStartDispatchedAt', dispatchedAt);
  recordingPerfTraceId = serviceTraceId;

  isRecording = true;
  recordingTerminalOverride = null;
  recordingSource = source;
  recordingSessionMode = sessionMode;
  const { hotwordsEnabled, hotwordsCsl } = getSettings();
  latestTranscription = null;
  latestStatus = null;
  updateConnectionState({ status: 'connecting' });
  // A restart can arrive before the last session's dismissal reached idle
  overlayWindow.webContents.send(IPC_CHANNELS.STATE_RECORDING, { state: 'idle', isRecording: false, mode: sessionMode });
  sendOverlayRecordingState({ state: 'processing', isRecording: true, mode: sessionMode });

  // Position and show overlay
  positionOverlayOnActiveDisplay(overlayWindow);
  showOverlay(overlayWindow);

  // Initialize transcription service
  // Silence auto-stop applies only to toggle-mode Quick dictation; hold-mode
  // Quick stops on key release and Long stops on its hotkey.
  const isHoldMode = getSetting('holdToTalk');
  const silenceTimeout = sessionMode === 'quick' && !isHoldMode
    ? getSetting('silenceTimeout')
    : null;
  const hotwords = hotwordsEnabled ? buildHotwordsPrompt(hotwordsCsl) : undefined;

  // Development can connect to a separately started localhost server.
  const serverUrl = discoveredServerUrl ?? LOCAL_SERVER_URL;

  const service = new TranscriptionService(
    serverUrl,
    silenceTimeout,
    overlayWindow,
    hotwords,
    sessionMode,
    serviceTraceId,
    source
  );
  transcriptionService = service;
  let serviceCapture: CaptureSession | null = null;
  // A session without a verified target keeps its copy and History fallback.
  void pasteTarget?.then(snapshot => {
    if (transcriptionService === service && isPasteWarmingUp(snapshot) && overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.webContents.send(IPC_CHANNELS.STATE_WARNING, { code: 'paste_warming_up', message: 'Paste warming up' });
    }
  });
  const serviceSessionMode = sessionMode;

  service.onRecordingState((payload) => {
    if (transcriptionService !== service) return;
    if (recordingTerminalOverride) return;
    updateRecordingState(payload);
  });

  service.onConnectionState((payload) => {
    if (transcriptionService !== service) return;
    updateConnectionState(payload);
  });

  service.onTranscription((payload) => {
    if (transcriptionService !== service) return;
    updateTranscription(payload);
  });

  service.onStatus((payload) => {
    if (transcriptionService !== service) return;
    updateStatus(payload);
  });

  // Set up transcription callbacks
  service.onFinal(async (frame: TextFrameFinal, receivedAt?: number) => {
    const finalReceivedAtUnixMs = Date.now() - (receivedAt === undefined ? 0 : performance.now() - receivedAt);
    if (transcriptionService !== service || recordingTerminalOverride) return 'failed';
    if (serviceCapture && !serviceCapture.canCommit) {
      log.warn('Server finalized before capture drained; available text is incomplete.');
      return 'failed';
    }
    isRecording = false;
    isStopping = true;
    if (currentRecordingState.state !== 'processing') {
      sendOverlayRecordingState({ state: 'processing', isRecording: true, mode: serviceSessionMode });
    }
    serviceCapture?.close();
    if (captureSession === serviceCapture) captureSession = null;
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.webContents.send(IPC_CHANNELS.COMMAND_STOP_RECORDING, sessionGeneration, false);
    }
    if (receivedAt !== undefined) perfTraceManager.mark(serviceTraceId, 'finalReceivedAt', receivedAt);
    perfTraceManager.server(serviceTraceId, frame.perf);

    if (source !== 'normal' || !frame.text) {
      perfTraceManager.completeTrace(serviceTraceId);
      return;
    }

    const finalSettings = () => {
      const settings = getSettings();
      const paste = autoPaste && (queuedPasteTarget === undefined || autoPasteEnabled);
      return { ...settings, delivery: finalDelivery(sessionDelivery, settings.delivery, paste) };
    };
    const result = await processFinalTranscription(
      frame,
      finalSettings(),
      historyService,
      serviceSessionMode,
      pasteTarget,
      serviceTraceId,
      {
        // A server-side stop (for example the silence timeout) is sampled now.
        stopForeground: pasteTarget ? (stopForegrounds.get(service) ?? pasteHelper.currentForeground()) : null,
        finalReceivedAtUnixMs,
        onHistorySaved: entry => {
          if (transcriptionService === service && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send(IPC_CHANNELS.HISTORY_NEW_ENTRY, entry);
          }
        },
      },
    );

    perfTraceManager.completeTrace(serviceTraceId);
    return recordingDelivery(result);
  });

  service.onClose(() => {
    if (transcriptionService !== service) return;
    perfTraceManager.completeTrace(serviceTraceId, 'closed');
    recordingPerfTraceId = undefined;
    const queuedLong = startLongAfterStop;
    startLongAfterStop = null;
    const closedSessionMode = recordingSessionMode;
    const terminalState = recordingTerminalOverride ?? currentRecordingState.state;

    // A server-initiated close must stop the renderer's microphone capture too.
    serviceCapture?.close();
    if (captureSession === serviceCapture) captureSession = null;
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.webContents.send(IPC_CHANNELS.COMMAND_STOP_RECORDING, sessionGeneration, false);
    }

    // End Lab state immediately while allowing the overlay to dwell on its
    // result before its renderer exit transition and native hide.
    updateRecordingState({ state: 'idle', isRecording: false, mode: closedSessionMode });

    isRecording = false;
    isStopping = false;
    transcriptionService = null;
    // The Lab can explicitly copy the last final transcript after a failed delivery.
    if (terminalState !== 'error') latestTranscription = null;
    latestStatus = null;
    recordingSource = null;
    recordingSessionMode = 'quick';
    recordingTerminalOverride = null;

    scheduleOverlayDismiss(sessionGeneration, closedSessionMode, terminalState);

    if (queuedLong && !quitCleanupStarted) {
      void startRecording('normal', 'long', queuedLong.hotkeyAt, undefined, queuedLong.pasteTarget);
    }
  });

  // Connect to server
  try {
    await service.connect();
    if (transcriptionService !== service || !isRecording) {
      return;
    }
    // Tell overlay to start audio capture with selected device
    const deviceId = getSetting('selectedDeviceId');
    serviceCapture = new CaptureSession(
      sessionGeneration,
      buffer => service.sendAudioBuffer(buffer),
      () => overlayWindow?.webContents.send(IPC_CHANNELS.COMMAND_STOP_RECORDING, sessionGeneration, true),
    );
    captureSession = serviceCapture;
    perfTraceManager.mark(serviceTraceId, 'captureCommandAt');
    overlayWindow.webContents.send(IPC_CHANNELS.COMMAND_START_RECORDING, deviceId, serviceTraceId, sessionGeneration);
  } catch (error) {
    if (transcriptionService !== service) {
      return;
    }
    perfTraceManager.completeTrace(serviceTraceId, 'cancelled');
    if (error instanceof TranscriptionConnectionCancelledError) {
      return;
    }
    log.error('Failed to connect to transcription server', { error: error as Error });
    recordingTerminalOverride = 'error';
    await stopRecording();
    sendOverlayRecordingState({ state: 'error', isRecording: false, mode: sessionMode });
  }
}

async function stopRecording() {
  if (!isRecording) return;
  if (isPerfTraceEnabled()) {
    perfTraceManager.mark(recordingPerfTraceId, 'stopRequestedAt');
  }
  isRecording = false;
  isStopping = true;
  const service = transcriptionService;
  const capture = captureSession;
  if (service) stopForegrounds.set(service, pasteHelper.currentForeground());

  // Tell overlay to stop audio capture
  sendOverlayRecordingState({ state: 'processing', isRecording: true, mode: recordingSessionMode });
  const drained = capture ? await capture.stop() : true;
  if (transcriptionService !== service) return;
  if (!drained) {
    recordingTerminalOverride = 'error';
    service?.abort('Audio capture could not drain; available text is incomplete.');
    return;
  }

  // Send stop to server
  if (isPerfTraceEnabled()) {
    perfTraceManager.mark(recordingPerfTraceId, 'stopDispatchedAt');
  }
  service?.stop();
}

function queueLongRecordingAfterStop(hotkeyAt?: number, keydownTick?: number): void {
  startLongAfterStop = { hotkeyAt, pasteTarget: autoPasteEnabled ? pasteHelper.foreground(keydownTick) : null };
}

function toggleLongRecording(hotkeyAt?: number, keydownTick?: number): boolean {
  if (isStopping) {
    showRecordingBusy();
    return false;
  }
  if (isRecording && recordingSessionMode === 'long') {
    log.info('Long dictation stopped');
    startLongAfterStop = null;
    stopRecording();
  } else if (isRecording) {
    queueLongRecordingAfterStop(hotkeyAt, keydownTick);
    log.info('Long dictation queued after quick dictation stop');
    stopRecording();
  } else {
    startRecording('normal', 'long', hotkeyAt, keydownTick);
    log.info('Long dictation started');
  }
  return true;
}

// Handle audio data from overlay renderer
function setupAudioHandler() {
  ipcMain.on(IPC_CHANNELS.PERF_OVERLAY_EVENT, (event, payload: unknown) => {
    if (overlayWindow && event.sender === overlayWindow.webContents) {
      perfTraceManager.renderer(payload);
    }
  });
  let lastLevelAt = 0;
  ipcMain.on(IPC_CHANNELS.AUDIO_DATA, (event, audioData: ArrayBuffer, sessionId: number) => {
    if (
      !overlayWindow ||
      overlayWindow.isDestroyed() ||
      event.sender.id !== overlayWindow.webContents.id ||
      !(audioData instanceof ArrayBuffer)
    ) {
      return;
    }
    if (captureSession?.forward(sessionId, audioData)) {
      if (isPerfTraceEnabled()) {
        perfTraceManager.mark(recordingPerfTraceId, 'lastAudioDispatchedAt');
      }
      const now = Date.now();
      if (now - lastLevelAt >= 33) {
        lastLevelAt = now;
        broadcastRecordingState(IPC_CHANNELS.STATE_AUDIO_LEVEL, getAudioFrameLevel(audioData));
      }
    }
  });
  ipcMain.on(IPC_CHANNELS.AUDIO_CAPTURE_STOPPED, (event, sessionId: unknown, drained: unknown) => {
    if (!overlayWindow || overlayWindow.isDestroyed() || event.sender !== overlayWindow.webContents) return;
    if (typeof sessionId !== 'number' || !Number.isSafeInteger(sessionId) || typeof drained !== 'boolean') return;
    captureSession?.acknowledge(sessionId, drained);
  });

  ipcMain.on(
    IPC_CHANNELS.AUDIO_CAPTURE_ERROR,
    (event, payload: AudioCaptureErrorPayload) => {
      if (
        !isRecording ||
        !overlayWindow ||
        overlayWindow.isDestroyed() ||
        event.sender.id !== overlayWindow.webContents.id ||
        !payload ||
        typeof payload !== 'object' ||
        typeof payload.code !== 'string' ||
        typeof payload.message !== 'string' ||
        payload.sessionId !== captureSession?.id ||
        (payload.deviceId !== undefined && typeof payload.deviceId !== 'string')
      ) {
        return;
      }

      log.error('Audio capture failed', {
        code: payload.code,
        message: payload.message,
        deviceId: payload.deviceId,
      });

      const mode = recordingSessionMode;
      recordingTerminalOverride = 'error';
      overlayWindow.webContents.send(IPC_CHANNELS.STATE_WARNING, {
        code: `audio_capture_${payload.code}`,
        message: payload.message,
      });
      transcriptionService?.abort(payload.message);
      sendOverlayRecordingState({ state: 'error', isRecording: false, mode });
    }
  );
}

// Handle main window controls
function setupMainWindowHandlers() {
  const isMainWindowSender = (senderId: number) =>
    !!mainWindow && !mainWindow.isDestroyed() && senderId === mainWindow.webContents.id;

  ipcMain.on(IPC_CHANNELS.MAIN_WINDOW_CLOSE, (event) => {
    if (!isMainWindowSender(event.sender.id)) return;
    mainWindow?.hide();
  });

  ipcMain.on(IPC_CHANNELS.MAIN_WINDOW_MINIMIZE, (event) => {
    if (!isMainWindowSender(event.sender.id)) return;
    mainWindow?.minimize();
  });

  ipcMain.on(IPC_CHANNELS.MAIN_WINDOW_MAXIMIZE, (event) => {
    if (!isMainWindowSender(event.sender.id)) return;
    if (!mainWindow?.isMaximizable()) return;
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  });

  ipcMain.handle(IPC_CHANNELS.RECORDING_GET_STATE, (event) => {
    if (!isMainWindowSender(event.sender.id)) throw new Error('Unauthorized IPC sender');
    return getRecordingDebugState();
  });

  ipcMain.handle(IPC_CHANNELS.RECORDING_START, async (event) => {
    if (!isMainWindowSender(event.sender.id)) throw new Error('Unauthorized IPC sender');
    if (isRecording && recordingSource !== 'lab') {
      throw new Error('Cannot start Lab session while regular recording is active');
    }
    if (isStopping) {
      throw new Error('Recording is stopping, please wait a moment');
    }
    await startRecording('lab');
    return getRecordingDebugState();
  });

  ipcMain.handle(IPC_CHANNELS.RECORDING_STOP, async (event) => {
    if (!isMainWindowSender(event.sender.id)) throw new Error('Unauthorized IPC sender');
    await stopRecording();
    return getRecordingDebugState();
  });

  ipcMain.handle(IPC_CHANNELS.RECORDING_TOGGLE, async (event) => {
    if (!isMainWindowSender(event.sender.id)) throw new Error('Unauthorized IPC sender');
    if (isStopping) {
      throw new Error('Recording is stopping, please wait a moment');
    }
    if (isRecording) {
      await stopRecording();
    } else {
      await startRecording('lab');
    }
    return getRecordingDebugState();
  });
}

// Handle display configuration changes (monitors added/removed/changed)
function setupDisplayChangeHandlers() {
  screen.on('display-removed', (_event, oldDisplay) => {
    log.info('Display removed', { displayId: oldDisplay.id, bounds: oldDisplay.bounds });
    if (isRecording && overlayWindow) {
      // Reposition overlay to ensure it's on a valid display
      positionOverlayOnActiveDisplay(overlayWindow);
      log.debug('Repositioned overlay after display removal');
    }
  });

  screen.on('display-added', (_event, newDisplay) => {
    log.info('Display added', { displayId: newDisplay.id, bounds: newDisplay.bounds });
    // No action needed - overlay will position correctly on next show
  });

  screen.on('display-metrics-changed', (_event, display, changedMetrics) => {
    log.info('Display metrics changed', { displayId: display.id, changedMetrics });
    if (isRecording && overlayWindow) {
      // Reposition overlay in case work area changed
      positionOverlayOnActiveDisplay(overlayWindow);
      log.debug('Repositioned overlay after display metrics change');
    }
  });
}

async function startApplication(): Promise<void> {
  log.info('Eve starting');
  // Start the foreground tracker before registering hotkeys. Dictation can
  // capture audio while the helpers finish warming.
  pasteHelper.setAutoPaste(autoPasteEnabled);
  onAutoPasteChange(enabled => pasteHelper.setAutoPaste(enabled));

  // Initialize history service early
  historyService = new HistoryService();
  historyService.initialize();
  log.info('History service initialized');

  // Register retention before speech startup so a server startup failure cannot skip it.
  historyService.startRetentionSchedule?.(
    () => getSetting('historyRetention'),
    (result, status) => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
      if (status) {
        mainWindow.webContents.send(IPC_CHANNELS.HISTORY_RETENTION_STATUS, status);
      }
      if (result.deletedCount > 0) {
        mainWindow.webContents.send(IPC_CHANNELS.HISTORY_RETENTION_PRUNED, result);
      }
    },
  );

  // GPU-pack identity and storage are machine-local; installation requires an explicit user action.
  gpuPackManager = createGpuPackManager({
    descriptor: PINNED_GPU_PACK_DESCRIPTOR,
    root: resolveGpuPackStorageRoot(),
    identity: {
      ctranslate2BuildId: GPU_PACK_CTRANSLATE2_BUILD_ID,
      platform: `${process.platform}-${process.arch}`,
    },
  });

  // Initialize server manager
  const server = new ServerManager(gpuPackManager);
  serverManager = server;
  // Ready also waits, for a bounded time, until auto-paste can insert text.
  pasteHelper.onReadinessChange(readiness => server.setPasteReadiness(readiness));
  server.setPasteReadiness(pasteHelper.readiness());
  log.info('Server manager initialized');

  // Set up IPC handlers before creating windows (renderers call handlers on mount)
  const releaseChecker = createReleaseUpdateChecker({
    currentVersion: app.getVersion(),
    isEnabled: () => getSettings().checkForUpdates,
    getState: getReleaseCheckState,
    setState: setReleaseCheckState,
  });
  setupIpcHandlers(historyService, serverManager, gpuPackManager, releaseChecker);
  setupAudioHandler();
  setupMainWindowHandlers();
  setupDisplayChangeHandlers();
  void releaseChecker.checkOnLaunch().catch(() => {});

  // The explicit launcher flag shows Eve without changing the saved preference.
  const showOnLaunch = process.argv.includes('--show-window');
  const startMinimized = getSetting('startMinimized') && !showOnLaunch;
  mainWindow = await createMainWindow({ startMinimized });
  log.info('Main window created', { startMinimized });
  if (secondInstanceShowRequested) {
    secondInstanceShowRequested = false;
    showMainWindow(mainWindow);
  }

  // Give server manager reference to main window for state broadcasts
  serverManager.setMainWindow(mainWindow);

  // Create overlay window (pre-warmed, hidden)
  overlayWindow = await createOverlayWindow();
  log.info('Overlay window created');

  // Open DevTools in development
  if (['dev', 'development'].includes(process.env.NODE_ENV?.toLowerCase() ?? '')) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  // Register the dictation hook before the server can report Ready.
  setupHotkeyService({
    onHoldStart: (hotkeyAt, keydownTick) => {
      if (isStopping) {
        showRecordingBusy();
        return false;
      }
      if (!isRecording) {
        startRecording('normal', 'quick', hotkeyAt, keydownTick);
        log.info(getSetting('holdToTalk') ? 'Quick dictation started (hold mode)' : 'Quick dictation started (toggle mode)');
      } else if (!getSetting('holdToTalk')) {
        log.info('Quick dictation stopped (toggle mode)');
        stopRecording();
      }
      return true;
    },
    onHoldEnd: () => {
      if (getSetting('holdToTalk') && recordingSessionMode === 'quick') {
        log.info('Quick dictation stopped (hold mode)');
        stopRecording();
      }
    },
    onDoubleTap: (hotkeyAt, keydownTick) => {
      if (!toggleLongRecording(hotkeyAt, keydownTick)) return false;
      log.info('Long dictation toggled (double-tap)');
      return true;
    },
    onLongShortcut: (hotkeyAt, keydownTick) => {
      if (!toggleLongRecording(hotkeyAt, keydownTick)) return false;
      log.info('Long dictation toggled (long hotkey)');
      return true;
    },
  });

  // Set up system tray with main window reference for show/focus
  setupTray(() => {
    if (mainWindow) {
      showMainWindow(mainWindow);
    }
  });

  // Packaged Eve always starts its speech service. MURMUR_SERVER_AUTOSTART=0 is
  // for test harnesses that must observe a packaged build without a backend.
  if (!app.isPackaged) {
    log.info('Development mode: detecting existing server');
    await server.detectExisting();
  } else if (process.env.MURMUR_SERVER_AUTOSTART === '0') {
    log.info('Production mode: server start skipped by environment, detecting existing');
    await server.detectExisting();
  } else {
    log.info('Production mode: starting server');
    await server.start();
  }
  log.info('Eve ready');

  // Handle app lifecycle
  app.on('window-all-closed', () => {
    // Don't quit - we live in the tray
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createOverlayWindow().then(win => {
        overlayWindow = win;
      });
    }
  });
}

void app.whenReady()
  .then(startApplication)
  .catch((error: unknown) => {
    const cause = error instanceof Error ? error : new Error(String(error));
    log.error('Application startup failed', { error: cause });
    dialog.showErrorBox(
      'Eve could not start',
      'Eve could not initialize its application data. Verify that the application data folder is accessible and valid, then try again.'
    );
    app.quit();
  });

app.on('will-quit', async (event) => {
  event.preventDefault();
  if (quitCleanupStarted) return;
  quitCleanupStarted = true;

  // Isolate shutdown failures so the remaining steps still run.
  const step = (name: string, run: () => void): void => {
    try {
      run();
    } catch (error) {
      log.error('Application shutdown step failed', { step: name, error: error as Error });
    }
  };

  try {
    step('suspend clipboard paste', suspendClipboardPaste);
    // A received final is saved synchronously before clipboard delivery. Detach
    // the session before aborting so its close callback cannot restart capture.
    const service = transcriptionService;
    transcriptionService = null;
    step('close capture', () => captureSession?.close());
    captureSession = null;
    step('abort transcription', () => service?.abort('Application is quitting.'));
    step('close history', () => historyService?.close());
    await serverManager?.cleanup();
  } catch (error) {
    log.error('Application shutdown step failed', { step: 'stop server', error: error as Error });
  } finally {
    app.exit(0);
  }
});
