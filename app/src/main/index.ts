import { isPerfTraceEnabled, perfTraceManager } from './services/perf-trace.js';
import { app, BrowserWindow, dialog, ipcMain, screen, shell } from 'electron';
import { createOverlayWindow, showOverlay, hideOverlay, positionOverlayOnActiveDisplay } from './windows/overlay.js';
import { createMainWindow, quitForDataReset, showMainWindow } from './windows/main.js';
import { setupHotkeyService } from './services/hotkey.js';
import { setupTray } from './services/tray.js';
import { setupIpcHandlers } from './ipc/handlers.js';
import {
  TranscriptionConnectionCancelledError,
  TranscriptionService,
} from './services/transcription.js';
import { HistoryService } from './services/history.js';
import { ServerManager } from './services/server-manager.js';
import { createAppGpuPackManager } from './services/gpu-pack-manager.js';
import { processFinalTranscription } from './services/pipeline.js';
import { recordingDelivery } from './services/delivery-status.js';
import { cancelPendingClipboardCopies, suspendClipboardPaste } from './services/clipboard.js';
import { isPasteWarmingUp, pasteHelper, type ForegroundSnapshot } from './services/paste-helper.js';
import { autoPasteEnabled, deliveryMode, getReleaseCheckState, getSettings, getSetting, onAutoPasteChange, setReleaseCheckState, updateSetting } from './services/settings.js';
import { createReleaseUpdateChecker } from './services/release-check.js';
import { LOCAL_SERVER_URL } from './services/server-api-url.js';
import type { TextFrameFinal } from '../shared/protocol.js';
import { IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S } from '../shared/constants.js';
import { buildHotwordsPrompt } from '../shared/hotwords.js';
import { getAudioFrameLevel } from '../shared/audio-level.js';
import {
  formatReadinessMessage,
  getModelProgressPhase,
  getReadinessMessage,
  selectReadinessFailure,
} from '../shared/readiness-messages.js';
import type {
  RecordingStatePayload,
  ConnectionStatePayload,
  TranscriptionPayload,
  RecordingDebugState,
  SetupPracticeUpdate,
  DictationSessionMode,
  AudioCaptureErrorPayload,
  RecordingDelivery,
} from '../shared/types.js';
import { DEFAULT_SETTINGS, finalDelivery } from '../shared/types.js';
import { createLogger } from './lib/logger.js';
import { CaptureSession } from './services/capture-session.js';
import {
  idleSession,
  isBusy,
  isCapturing,
  transition,
  type RecordingEffect,
  type RecordingEvent,
} from './services/recording-session.js';
import { SetupPractice } from './services/setup-practice.js';
import { createResetRelaunchArgument, gpuPackStorageRoot, isResetRelaunchArgument, prepareDataReset } from './data-reset.js';
import { ensureDiagnosticLogDirectory } from './services/diagnostic-logs.js';

const log = createLogger('App');

let overlayWindow: BrowserWindow | null = null;
let mainWindow: BrowserWindow | null = null;
let secondInstanceShowRequested = false;
let transcriptionService: TranscriptionService | null = null;
let captureSession: CaptureSession | null = null;
let historyService: HistoryService | null = null;
let serverManager: ServerManager | null = null;
let gpuPackManager: ReturnType<typeof createAppGpuPackManager> | null = null;
let quitCleanupStarted = false;
let dataResetDialogOpen = false;
let dataResetRequested: readonly string[] | null = null;
let setupVisit: { id: number; practice: SetupPractice | null; close: () => void } | null = null;
let setupVisitId = 0;
/** A Long dictation requested while another was running, bound to its own hotkey. */
type QueuedLong = {
  hotkeyAt: number | undefined;
  pasteTarget: Promise<ForegroundSnapshot> | null;
  practice: SetupPractice | null;
};
// The recording lifecycle. Only dispatch() changes it.
let session = idleSession<QueuedLong>();
let pendingEvents: RecordingEvent<QueuedLong>[] | null = null;
let recordingPractice: SetupPractice | null = null;
// The window that was foreground when each session stopped. A late paste may
// bring its keydown window back only while the user is still there.
const stopForegrounds = new WeakMap<object, Promise<number | null>>();
let currentRecordingState: RecordingStatePayload = { state: 'idle', isRecording: false, mode: 'quick' };
let currentConnectionState: ConnectionStatePayload = { status: 'disconnected' };
let latestTranscription: TranscriptionPayload | null = null;
let recordingPerfTraceId: string | undefined;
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
    if (generation !== overlaySessionGeneration || session.phase !== 'idle') return;

    sendOverlayRecordingState({ state: 'idle', isRecording: false, mode });
    overlayHideTimer = setTimeout(() => {
      overlayHideTimer = null;
      if (generation !== overlaySessionGeneration || session.phase !== 'idle') return;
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
  code: string,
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
  const nextPayload = { ...payload, mode: payload.mode ?? session.mode };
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

function getRecordingDebugState(): RecordingDebugState {
  return {
    recording: currentRecordingState,
    connection: currentConnectionState,
    transcription: latestTranscription,
  };
}

// While Setup is on screen, whichever window has focus, a new dictation goes only to
// its armed practice; without armed practice it is refused. Hiding or minimizing
// Setup pauses practice, and ordinary dictation works again until Setup returns.
function setupDictationTarget(): SetupPractice | false | null {
  if (!setupVisit || !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) return null;
  return setupVisit.practice ?? false;
}

// Rechecks a keydown's destination when it dispatches. Undefined rejects the press,
// so the gesture recognizer never counts a start that did not happen.
function resolveDictationTarget(atKeydown: SetupPractice | false | null | undefined): SetupPractice | null | undefined {
  const current = setupDictationTarget();
  if (atKeydown === false || current === false) return undefined;
  if (atKeydown) return atKeydown === current && atKeydown.isOpen() ? atKeydown : undefined;
  return current === null ? null : undefined;
}

// Applies a lifecycle event and runs its effects. The new phase is committed
// before any effect runs, and events an effect raises wait until it has finished;
// those nested calls report nothing, so their callers must not read the result.
// `effects` are this event's own; `settled` resolves once a capture drain has.
function dispatch(event: RecordingEvent<QueuedLong>): {
  accepted: boolean;
  effects: RecordingEffect<QueuedLong>[];
  settled: Promise<void>;
} {
  let settled = Promise.resolve();
  if (pendingEvents) {
    pendingEvents.push(event);
    return { accepted: false, effects: [], settled };
  }
  const queue = (pendingEvents = [event]);
  let own: RecordingEffect<QueuedLong>[] | undefined;
  let queuedLong: QueuedLong | null = null;
  try {
    for (const next of queue) {
      const step = transition(session, next);
      session = step.session;
      own ??= step.effects;
      const { sessionId, mode } = session;
      for (const effect of step.effects) {
        switch (effect.type) {
          case 'startCapture': {
            // Tell overlay to start audio capture with selected device
            const service = transcriptionService!;
            const practice = recordingPractice;
            const deviceId = getSetting('selectedDeviceId');
            captureSession = new CaptureSession(
              sessionId,
              buffer => {
                service.sendAudioBuffer(buffer);
                practice?.listening();
              },
              () => overlayWindow?.webContents.send(IPC_CHANNELS.COMMAND_STOP_RECORDING, sessionId, true),
            );
            perfTraceManager.mark(recordingPerfTraceId, 'captureCommandAt');
            overlayWindow!.webContents.send(IPC_CHANNELS.COMMAND_START_RECORDING, deviceId, recordingPerfTraceId, sessionId);
            break;
          }
          case 'drainCapture':
            settled = (captureSession?.stop() ?? Promise.resolve(true))
              .then(ok => dispatch({ type: 'DRAINED', sessionId, ok }).settled);
            break;
          case 'cancelConnect':
            transcriptionService?.cancelConnect();
            break;
          case 'sendStop':
            if (isPerfTraceEnabled()) perfTraceManager.mark(recordingPerfTraceId, 'stopDispatchedAt');
            transcriptionService?.stop();
            break;
          case 'stopCapture':
            captureSession?.close();
            captureSession = null;
            if (overlayWindow && !overlayWindow.isDestroyed()) {
              overlayWindow.webContents.send(IPC_CHANNELS.COMMAND_STOP_RECORDING, sessionId, false);
            }
            break;
          case 'abort':
            transcriptionService?.abort(effect.message ?? (effect.cause === 'audio'
              ? 'Audio capture could not drain; available text is incomplete.'
              : 'Dictation ended early; available text is incomplete.'));
            break;
          case 'pill':
            sendOverlayRecordingState({
              state: effect.state,
              isRecording: effect.state === 'processing',
              mode,
              ...(effect.delivery ? { delivery: effect.delivery } : {}),
            });
            break;
          case 'publishIdle':
            perfTraceManager.completeTrace(recordingPerfTraceId, 'closed');
            recordingPerfTraceId = undefined;
            // Silence and microphone failures need mic advice; anything else is the engine.
            recordingPractice?.fail(session.terminal === 'error' && !session.audioFailed ? 'engine' : 'audio');
            recordingPractice = null;
            // End Lab state immediately while allowing the overlay to dwell on its
            // result before its renderer exit transition and native hide.
            updateRecordingState({ state: 'idle', isRecording: false, mode });
            transcriptionService = null;
            // The Lab can explicitly copy the last final transcript after a failed delivery.
            if (session.terminal !== 'error') latestTranscription = null;
            break;
          case 'scheduleDismiss':
            scheduleOverlayDismiss(sessionId, mode, effect.terminal ?? 'idle');
            break;
          case 'startQueuedLong':
            queuedLong = effect.queued;
            break;
          case 'ignored':
            log.debug('Recording event ignored', {
              event: effect.event,
              phase: effect.phase,
              sessionId: 'sessionId' in next ? next.sessionId : sessionId,
            });
            break;
        }
      }
    }
  } finally {
    pendingEvents = null;
  }
  // Started once the queue is empty, so its own START is applied at once.
  if (queuedLong) {
    void startRecording('normal', 'long', queuedLong.hotkeyAt, undefined, queuedLong.pasteTarget, queuedLong.practice);
  }
  const effects = own ?? [];
  return { accepted: !effects.some(effect => effect.type === 'ignored'), effects, settled };
}

async function startRecording(
  source: 'lab' | 'normal',
  sessionMode: DictationSessionMode = 'quick',
  hotkeyAt?: number,
  keydownTick?: number,
  queuedPasteTarget?: Promise<ForegroundSnapshot> | null,
  practice: SetupPractice | null = null,
) {
  if (session.phase !== 'idle' || !overlayWindow || overlayWindow.isDestroyed()) return;
  // A queued Long or a shortcut pressed just before Setup opened must still match Setup now.
  if (source === 'normal' && resolveDictationTarget(practice) !== practice) return;
  const dispatchedAt = isPerfTraceEnabled() ? performance.now() : undefined;
  // The target and delivery mode are bound to the keydown that started this session.
  if (practice && !practice.start()) return;
  const sessionDelivery = deliveryMode;
  let pasteTarget: Promise<ForegroundSnapshot> | null = null;
  if (source === 'normal' && !practice && autoPasteEnabled) {
    pasteTarget = queuedPasteTarget === undefined ? pasteHelper.foreground(keydownTick) : queuedPasteTarget;
  }
  const autoPaste = pasteTarget !== null;

  // Packaged builds only trust the URL discovered from the managed server.
  const serverState = serverManager?.getState();
  const discoveredServerUrl = serverState?.wsUrl;
  // A failed switch to another model leaves the current engine ready; only a
  // failed process or an engine that is not ready blocks recording.
  const processFailed =
    serverState?.status === 'error' || Boolean(serverState?.error?.trim());
  const readinessFailure =
    app.isPackaged && (processFailed || serverState?.engineStatus?.status !== 'ready')
      ? selectReadinessFailure(serverState)
      : null;
  if (app.isPackaged && readinessFailure) {
    log.warn('Cannot start recording: speech setup needs attention', {
      serverStatus: serverState?.status,
      engineStatus: serverState?.engineStatus?.status ?? 'unknown',
      code: readinessFailure.code,
    });
    showTransientOverlayError(readinessFailure.code, readinessFailure.formatted, sessionMode);
    practice?.fail('engine');
    return;
  }

  if (app.isPackaged && !discoveredServerUrl) {
    log.error('Cannot start recording: managed server URL unavailable', {
      serverStatus: serverState?.status,
      managed: serverState?.managed,
    });
    const message = formatReadinessMessage(getReadinessMessage('connecting'));
    showTransientOverlayError('connecting', message, sessionMode);
    practice?.fail('engine');
    return;
  }

  if (
    app.isPackaged &&
    serverState?.engineStatus?.status !== 'ready'
  ) {
    const engineStatus = serverState?.engineStatus;
    const modelDownload = serverState?.modelDownload;
    const code = getModelProgressPhase(modelDownload) ?? 'engine_not_ready';
    const message = formatReadinessMessage(
      getReadinessMessage(code, {
        percent: code === 'downloading' ? modelDownload?.progress_percent : undefined,
        model: modelDownload?.model,
      }),
    );
    log.warn('Cannot start recording: speech model is not ready', {
      engine: engineStatus?.current,
      engineStatus: engineStatus?.status ?? 'unknown',
      code,
      message: engineStatus?.message,
    });
    showTransientOverlayError(code, message, sessionMode);
    practice?.fail('engine');
    return;
  }

  // Nothing below may touch a handle until the session has accepted the start.
  const started = dispatch({
    type: 'START',
    sessionId: overlaySessionGeneration + 1,
    source: practice ? 'setup' : source,
    mode: sessionMode,
  });
  if (!started.accepted) {
    practice?.fail('engine');
    return;
  }
  recordingPractice = practice;
  const sessionGeneration = beginOverlaySession();
  const serviceTraceId = perfTraceManager.startTrace()?.correlationId;
  if (hotkeyAt !== undefined) perfTraceManager.mark(serviceTraceId, 'hotkeyAt', hotkeyAt);
  if (dispatchedAt !== undefined) perfTraceManager.mark(serviceTraceId, 'recordingStartDispatchedAt', dispatchedAt);
  recordingPerfTraceId = serviceTraceId;

  const { hotwordsEnabled, hotwordsCsl } = getSettings();
  latestTranscription = null;
  updateConnectionState({ status: 'connecting' });
  // A restart can arrive before the last session's dismissal reached idle
  overlayWindow.webContents.send(IPC_CHANNELS.STATE_RECORDING, { state: 'idle', isRecording: false, mode: sessionMode });
  sendOverlayRecordingState({ state: 'processing', isRecording: true, mode: sessionMode });

  // Position and show overlay
  positionOverlayOnActiveDisplay(overlayWindow);
  showOverlay(overlayWindow);

  let silenceTimeout: number;
  if (sessionMode === 'long') {
    silenceTimeout = LONG_SILENCE_TIMEOUT_S;
  } else if (getSetting('holdToTalk')) {
    silenceTimeout = 300; // Hold-to-talk Quick normally stops on key release.
  } else {
    const storedTimeout = getSetting('silenceTimeout');
    silenceTimeout = Number.isFinite(storedTimeout) && storedTimeout > 0
      ? storedTimeout
      : DEFAULT_SETTINGS.silenceTimeout;
  }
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
  // A session without a verified target keeps its copy and History fallback.
  void pasteTarget?.then(snapshot => {
    if (transcriptionService === service && isPasteWarmingUp(snapshot) && overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.webContents.send(IPC_CHANNELS.STATE_WARNING, { code: 'paste_warming_up', message: 'Paste warming up' });
    }
  });
  const serviceSessionMode = sessionMode;

  service.onRecordingState((payload) => {
    // A service error ends the session. The session also owns the terminal pill,
    // so the service's success and notice states are dropped.
    if (payload.state === 'error') {
      dispatch({ type: 'FAIL', cause: 'server', sessionId: sessionGeneration });
    } else if (
      payload.state !== 'success' && payload.state !== 'notice' &&
      session.sessionId === sessionGeneration && (session.phase === 'starting' || session.phase === 'recording')
    ) {
      sendOverlayRecordingState(payload);
    }
  });

  service.onConnectionState((payload) => {
    if (transcriptionService !== service) return;
    updateConnectionState(payload);
  });

  service.onTranscription((payload) => {
    if (transcriptionService !== service || practice) return;
    updateTranscription(payload);
  });

  // Set up transcription callbacks
  service.onFinal(async (frame: TextFrameFinal, receivedAt?: number) => {
    const finalReceivedAtUnixMs = Date.now() - (receivedAt === undefined ? 0 : performance.now() - receivedAt);
    // Only this call's own permission lets it deliver, so one final inserts once.
    const { effects } = dispatch({ type: 'FINAL', sessionId: sessionGeneration, hasText: Boolean(frame.text) });
    const permit = effects.find(effect => effect.type === 'deliver');
    if (!permit) {
      if (effects.some(effect => effect.type === 'abort')) {
        log.warn('Server finalized with no text before capture drained.');
      }
      return 'failed';
    }
    if (!permit.paste) log.warn('Server finalized before capture drained; saving without pasting.');
    if (receivedAt !== undefined) perfTraceManager.mark(serviceTraceId, 'finalReceivedAt', receivedAt);
    perfTraceManager.server(serviceTraceId, frame.perf);

    // Every accepted path reports DELIVERED, or the session would never end.
    let delivery: RecordingDelivery | undefined;
    try {
      if (practice) {
        delivery = practice.finish(frame.text) ? undefined : 'failed';
      } else if (source === 'normal' && frame.text) {
        const finalSettings = () => {
          const settings = getSettings();
          const paste = permit.paste && autoPaste && (queuedPasteTarget === undefined || autoPasteEnabled);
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
        delivery = recordingDelivery(result, !permit.paste);
      }
      perfTraceManager.completeTrace(serviceTraceId);
    } catch {
      log.error('Final transcription delivery failed');
      delivery = 'failed';
    }

    dispatch({ type: 'DELIVERED', sessionId: sessionGeneration, delivery });
    return delivery;
  });

  service.onClose(() => {
    dispatch({ type: 'CLOSED', sessionId: sessionGeneration });
  });

  // Connect to server
  try {
    await service.connect();
    dispatch({ type: 'READY', sessionId: sessionGeneration });
  } catch (error) {
    if (transcriptionService === service) perfTraceManager.completeTrace(serviceTraceId, 'cancelled');
    if (error instanceof TranscriptionConnectionCancelledError) return;
    log.error('Failed to connect to transcription server', { error: error as Error });
    dispatch({ type: 'FAIL', cause: 'connect', sessionId: sessionGeneration });
  }
}

async function stopRecording(queued?: QueuedLong) {
  if (!isCapturing(session)) return;
  if (isPerfTraceEnabled()) {
    perfTraceManager.mark(recordingPerfTraceId, 'stopRequestedAt');
  }
  if (transcriptionService) stopForegrounds.set(transcriptionService, pasteHelper.currentForeground());

  const { sessionId } = session;
  await dispatch(queued ? { type: 'QUEUE_LONG', sessionId, queued } : { type: 'STOP', sessionId }).settled;
}

function queueLongRecordingAfterStop(hotkeyAt: number | undefined, keydownTick: number | undefined, practice: SetupPractice | null): QueuedLong {
  return {
    hotkeyAt,
    practice,
    pasteTarget: !practice && autoPasteEnabled ? pasteHelper.foreground(keydownTick) : null,
  };
}

function toggleLongRecording(hotkeyAt?: number, keydownTick?: number, atKeydown: SetupPractice | false | null = null): boolean {
  if (isBusy(session)) {
    showRecordingBusy();
    return false;
  }
  if (isCapturing(session) && session.mode === 'long') {
    log.info('Long dictation stopped');
    stopRecording();
    return true;
  }
  const practice = resolveDictationTarget(atKeydown);
  if (practice === undefined) return false;
  if (isCapturing(session)) {
    const queued = queueLongRecordingAfterStop(hotkeyAt, keydownTick, practice);
    log.info('Long dictation queued after quick dictation stop');
    stopRecording(queued);
  } else {
    startRecording('normal', 'long', hotkeyAt, keydownTick, undefined, practice);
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
        (session.phase !== 'recording' && session.phase !== 'draining') ||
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

      overlayWindow.webContents.send(IPC_CHANNELS.STATE_WARNING, {
        code: `audio_capture_${payload.code}`,
        message: payload.message,
      });
      dispatch({ type: 'FAIL', cause: 'audio', sessionId: session.sessionId, message: payload.message });
    }
  );
}

// Handle main window controls
function setupMainWindowHandlers() {
  const isMainWindowSender = (senderId: number) =>
    !!mainWindow && !mainWindow.isDestroyed() && senderId === mainWindow.webContents.id;

  ipcMain.handle(IPC_CHANNELS.RECORDING_GET_STATE, (event) => {
    if (!isMainWindowSender(event.sender.id)) throw new Error('Unauthorized IPC sender');
    return getRecordingDebugState();
  });

  ipcMain.handle(IPC_CHANNELS.SETUP_ACTION, (event, action: unknown, visitId: unknown) => {
    const window = mainWindow;
    if (!window || !isMainWindowSender(event.sender.id) || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Unauthorized IPC sender');
    }

    const contents = event.sender;
    const report = (id: number, update: SetupPracticeUpdate) => {
      if (!contents.isDestroyed()) contents.send(IPC_CHANNELS.SETUP_PRACTICE_UPDATE, id, update);
    };
    const pause = () => {
      if (!setupVisit?.practice) return;
      setupVisit.practice.cancel();
      setupVisit.practice = null;
      if (session.source === 'setup' && session.phase !== 'quitting') void stopRecording();
    };

    if (action === 'enter') {
      if (isCapturing(session) || isBusy(session) || quitCleanupStarted) throw new Error('Cannot enter setup now');
      setupVisit?.close();
      const id = ++setupVisitId;
      const suspend = () => {
        if (setupVisit?.id !== id || !setupVisit.practice) return;
        pause();
        report(id, { phase: 'paused' });
      };
      const close = () => {
        if (setupVisit?.id !== id) return;
        pause();
        setupVisit = null;
        contents.removeListener('did-start-loading', close);
        contents.removeListener('render-process-gone', close);
        contents.removeListener('destroyed', close);
        window.removeListener('close', suspend);
        window.removeListener('hide', suspend);
        window.removeListener('minimize', suspend);
        app.removeListener('before-quit', suspend);
      };
      setupVisit = { id, practice: null, close };
      contents.once('did-start-loading', close);
      contents.once('render-process-gone', close);
      contents.once('destroyed', close);
      window.on('close', suspend);
      window.on('hide', suspend);
      window.on('minimize', suspend);
      app.on('before-quit', suspend);
      return id;
    }

    const visit = setupVisit;
    if (!visit || visit.id !== visitId) {
      if (action === 'leave') return;
      throw new Error('Setup visit has ended');
    }

    if (action === 'start') {
      if (!window.isFocused() || !window.isVisible() || window.isMinimized() || isCapturing(session) || isBusy(session) || quitCleanupStarted) {
        throw new Error('Cannot start setup practice now');
      }
      visit.practice ??= new SetupPractice(update => report(visit.id, update));
    } else if (action === 'pause') {
      pause();
    } else if (action === 'leave') {
      visit.close();
    } else if (action === 'complete' && visit.practice) {
      visit.practice.complete(() => {
        if (getSetting('firstRunCompleted') !== true) updateSetting('firstRunCompleted', true);
      });
      visit.practice = null;
    } else {
      throw new Error('Invalid setup action');
    }
  });

  ipcMain.handle(IPC_CHANNELS.DELETE_ALL_EVE_DATA, (event) => {
    const window = mainWindow;
    if (!window || !isMainWindowSender(event.sender.id) || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Unauthorized IPC sender');
    }
    return requestDataReset(window);
  });

  ipcMain.handle(IPC_CHANNELS.OPEN_DIAGNOSTIC_LOG_FOLDER, async (event) => {
    if (!isMainWindowSender(event.sender.id) || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Unauthorized IPC sender');
    }
    if (dataResetRequested || quitCleanupStarted) return false;
    try {
      return (await shell.openPath(ensureDiagnosticLogDirectory(app.getPath('userData')))) === '';
    } catch {
      return false;
    }
  });

  if (app.isPackaged) return;

  ipcMain.handle(IPC_CHANNELS.RECORDING_START, async (event) => {
    if (!isMainWindowSender(event.sender.id)) throw new Error('Unauthorized IPC sender');
    if (isCapturing(session) && session.source !== 'lab') {
      throw new Error('Cannot start Lab session while regular recording is active');
    }
    if (isBusy(session)) {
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
}

async function requestDataReset(window: BrowserWindow): Promise<boolean> {
  if (dataResetDialogOpen || dataResetRequested || quitCleanupStarted) return false;
  dataResetDialogOpen = true;
  try {
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning',
      title: 'Delete all Eve data',
      message: 'Permanently delete all Eve data?',
      detail: 'Any dictation in progress will be discarded. Eve will remove your settings, History, Insights, diagnostic logs, Eve profile and cache files, and the optional GPU pack. Open at login will be turned off.\n\nEve will restart with default settings. Shared Hugging Face speech models, the separate legacy profile, and exports saved outside Eve’s data folders will be kept.',
      buttons: ['Cancel', 'Delete all Eve data'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (response !== 1 || quitCleanupStarted || window.isDestroyed()) return false;
    try {
      dataResetRequested = prepareDataReset(app.getPath('appData'), process.env);
    } catch {
      dialog.showErrorBox('Eve data reset did not start', 'Eve could not safely protect the shared Hugging Face cache. Check that any custom cache location is absolute and accessible, then try again.');
      return false;
    }
    cancelPendingClipboardCopies();
    quitForDataReset();
    return true;
  } finally {
    dataResetDialogOpen = false;
  }
}

function relaunchForDataReset(sharedPaths: readonly string[]): void {
  const appData = app.getPath('appData');
  const argument = createResetRelaunchArgument(appData, sharedPaths);
  const args = process.argv.slice(1).filter(arg => arg !== '--show-window' && !isResetRelaunchArgument(arg));
  app.relaunch({ args: [...args, '--show-window', argument] });
}

// Handle display configuration changes (monitors added/removed/changed)
function setupDisplayChangeHandlers() {
  screen.on('display-removed', (_event, oldDisplay) => {
    log.info('Display removed', { displayId: oldDisplay.id, bounds: oldDisplay.bounds });
    if (isCapturing(session) && overlayWindow) {
      // Reposition overlay to ensure it's on a valid display
      positionOverlayOnActiveDisplay(overlayWindow);
      log.debug('Repositioned overlay after display removal');
    }
  });

  screen.on('display-metrics-changed', (_event, display, changedMetrics) => {
    log.info('Display metrics changed', { displayId: display.id, changedMetrics });
    if (isCapturing(session) && overlayWindow) {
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
  gpuPackManager = createAppGpuPackManager(gpuPackStorageRoot(app.getPath('appData'), process.env.LOCALAPPDATA));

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
  mainWindow = await createMainWindow({ startMinimized, onCreated: window => { mainWindow = window; } });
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
    captureContext: () => setupDictationTarget(),
    onHoldStart: (hotkeyAt, keydownTick, atKeydown) => {
      if (isBusy(session)) {
        showRecordingBusy();
        return false;
      }
      if (!isCapturing(session)) {
        const practice = resolveDictationTarget(atKeydown);
        if (practice === undefined) return false;
        startRecording('normal', 'quick', hotkeyAt, keydownTick, undefined, practice);
        log.info(getSetting('holdToTalk') ? 'Quick dictation started (hold mode)' : 'Quick dictation started (toggle mode)');
      } else if (!getSetting('holdToTalk')) {
        log.info('Quick dictation stopped (toggle mode)');
        stopRecording();
      }
      return true;
    },
    onHoldEnd: () => {
      if (getSetting('holdToTalk') && session.mode === 'quick') {
        log.info('Quick dictation stopped (hold mode)');
        stopRecording();
      }
    },
    onDoubleTap: (hotkeyAt, keydownTick, practice) => {
      if (!toggleLongRecording(hotkeyAt, keydownTick, practice)) return false;
      log.info('Long dictation toggled (double-tap)');
      return true;
    },
    onLongShortcut: (hotkeyAt, keydownTick, practice) => {
      if (!toggleLongRecording(hotkeyAt, keydownTick, practice)) return false;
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
    // A received final is saved synchronously before clipboard delivery. End the
    // lifecycle and detach the service before aborting, so its close callback
    // cannot restart capture.
    step('end recording session', () => dispatch({ type: 'QUIT' }));
    const service = transcriptionService;
    transcriptionService = null;
    step('close capture', () => captureSession?.close());
    captureSession = null;
    step('abort transcription', () => service?.abort('Application is quitting.'));
    step('close history', () => historyService?.close());
    const serverStopped = await serverManager?.cleanup({ forDataReset: dataResetRequested !== null });
    if (dataResetRequested) {
      if (serverStopped !== true) {
        dialog.showErrorBox('Eve data reset did not start', 'The speech service could not be stopped. Reopen Eve and try again once the speech service has stopped.');
      } else {
        relaunchForDataReset(dataResetRequested);
      }
    }
  } catch (error) {
    if (dataResetRequested) {
      dialog.showErrorBox('Eve data reset incomplete', 'Eve could not finish the reset. Some data may remain. Reopen Eve and try again.');
    } else {
      log.error('Application shutdown step failed', { step: 'stop server', error: error as Error });
    }
  } finally {
    app.exit(0);
  }
});
