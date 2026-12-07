/**
 * Runs the main process's recording shell from `index.ts` in a `vm` context,
 * with the real session reducer and no Electron.
 */
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { WebSocketServer, type WebSocket } from 'ws';
import { CaptureSession } from '../../src/main/services/capture-session';
import { recordingDelivery } from '../../src/main/services/delivery-status';
import {
  idleSession,
  isBusy,
  isCapturing,
  transition,
  type RecordingEvent,
  type RecordingPhase,
  type RecordingSource,
} from '../../src/main/services/recording-session';
import { TranscriptionConnectionCancelledError, TranscriptionService } from '../../src/main/services/transcription';
import { IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S } from '../../src/shared/constants';
import { DEFAULT_SETTINGS, finalDelivery } from '../../src/shared/types';
import type { DictationSessionMode, RecordingStatePayload } from '../../src/shared/types';

/** The lifecycle globals `dispatch` and its readers need. */
export function recordingGlobals() {
  return {
    session: idleSession<unknown>(), transition, isBusy, isCapturing,
    pendingEvents: null, recordingPractice: null,
  };
}

/** A session driven to `phase` by real events. */
export function sessionIn(
  phase: RecordingPhase,
  { mode = 'quick', sessionId = 1, source = 'normal', queued }: {
    mode?: DictationSessionMode; sessionId?: number; source?: RecordingSource; queued?: unknown;
  } = {},
) {
  const stop: RecordingEvent = queued === undefined
    ? { type: 'STOP', sessionId }
    : { type: 'QUEUE_LONG', sessionId, queued };
  const start: RecordingEvent = { type: 'START', sessionId, source, mode };
  const ready: RecordingEvent = { type: 'READY', sessionId };
  const drained: RecordingEvent = { type: 'DRAINED', sessionId, ok: true };
  const paths: Record<RecordingPhase, RecordingEvent[]> = {
    idle: [],
    starting: [start],
    recording: [start, ready],
    draining: [start, ready, stop],
    finalizing: [start, ready, stop, drained],
    delivering: [start, ready, stop, drained, { type: 'FINAL', sessionId, hasText: true }],
    failed: [start, ready, { type: 'FAIL', sessionId, cause: 'server' }],
    quitting: [{ type: 'QUIT' }],
  };
  return paths[phase].reduce(
    (session, event) => transition(session, event, { strict: true }).session,
    idleSession<unknown>(),
  );
}

const source = ts.createSourceFile('index.ts',
  readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);

const transpile = (nodes: ts.Node[]) => ts.transpileModule(nodes.map(node => node.getText(source)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

/** The named top-level functions of `index.ts`, ready to run in a context. */
export function mainFunctions(...names: string[]): string {
  const found = source.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ''));
  if (found.length !== names.length) throw new Error(`Missing a function in index.ts: ${names.join(', ')}`);
  return transpile(found);
}

function shellScript(): string {
  const dwells = source.statements.filter(node =>
    ts.isVariableStatement(node) && node.getText(source).startsWith('const OVERLAY_'));
  const startApplication = source.statements.find(node =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'startApplication') as ts.FunctionDeclaration;
  const hotkeys = startApplication.body!.statements.find(node => node.getText(source).startsWith('setupHotkeyService('))!;
  // `var` keeps the dwell constants re-readable across later runs in the context.
  return transpile(dwells).replaceAll('const ', 'var ') + mainFunctions(
    'dispatch', 'startRecording', 'stopRecording', 'queueLongRecordingAfterStop', 'toggleLongRecording',
    'showRecordingBusy', 'beginOverlaySession', 'clearOverlayDismissTimers', 'sendOverlayRecordingState',
    'scheduleOverlayDismiss', 'broadcastRecordingState', 'updateRecordingState', 'updateConnectionState',
    'updateTranscription', 'getRecordingDebugState', 'setupMainWindowHandlers',
  ) + transpile([hotkeys]);
}

export const syntheticFinalFrame = {
  frame: 'text', type: 'final', text: 'synthetic final words', confidence: 1,
  audio_duration: 1, transcription_time: 0.5,
} as const;

type FinalCallback = Parameters<TranscriptionService['onFinal']>[0];

/** The listeners one session registered, and what its final callback returned. */
export interface ObservedSession {
  final: FinalCallback;
  close: () => void;
  results: unknown[];
}

export async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(2);
  }
}

/** A localhost speech server. `onFrame` receives each control frame by type. */
export async function speechServer(
  onFrame: (type: string, send: (frame: object) => void, socket: WebSocket) => void,
  onConnection?: (socket: WebSocket) => void,
) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test address');
  const sockets: WebSocket[] = [];
  const received: string[] = [];
  server.on('connection', socket => {
    sockets.push(socket);
    const send = (frame: object) => socket.send(JSON.stringify(frame));
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      const { type } = JSON.parse(data.toString()) as { type: string };
      received.push(type);
      onFrame(type, send, socket);
    });
    onConnection?.(socket);
  });
  return {
    url: `ws://127.0.0.1:${address.port}`,
    sockets,
    received,
    close: () => {
      for (const client of server.clients) client.terminate();
      server.close();
    },
  };
}

export function recordingShell({ url = 'ws://127.0.0.1:9', autoDrain = true, globals = {} }: {
  url?: string;
  /** Acknowledge each capture drain request, as the overlay renderer would. */
  autoDrain?: boolean;
  globals?: Record<string, unknown>;
} = {}) {
  /** Every recording state the overlay received, from any sender. */
  const frames: RecordingStatePayload[] = [];
  const commands: unknown[][] = [];
  const warnings: { code: string }[] = [];
  const debugLogs: unknown[] = [];
  const hidden: number[] = [];
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const sessions: ObservedSession[] = [];
  const hotkeys: Record<string, (...args: unknown[]) => unknown> = {};
  let nextTimer = 0;
  const noop = () => {};

  class ObservedService extends TranscriptionService {
    private readonly observed = { results: [] as unknown[] } as ObservedSession;
    constructor(...args: ConstructorParameters<typeof TranscriptionService>) {
      super(...args);
      sessions.push(this.observed);
    }
    override onFinal(callback: FinalCallback): void {
      this.observed.final = callback;
      super.onFinal(async (frame, receivedAt) => {
        const result = await callback(frame, receivedAt);
        this.observed.results.push(result);
        return result;
      });
    }
    override onClose(callback: () => void): void {
      this.observed.close = callback;
      super.onClose(callback);
    }
  }

  const context: Record<string, any> = {
    ...recordingGlobals(),
    IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S, DEFAULT_SETTINGS,
    app: { isPackaged: false }, serverManager: null, historyService: null,
    overlayWindow: {
      isDestroyed: () => false,
      webContents: {
        id: 1,
        send: (channel: string, ...args: any[]) => {
          if (channel === IPC_CHANNELS.STATE_RECORDING) frames.push({ ...args[0] });
          else if (channel === IPC_CHANNELS.STATE_WARNING) warnings.push({ ...args[0] });
          else commands.push([channel, ...args]);
          if (autoDrain && channel === IPC_CHANNELS.COMMAND_STOP_RECORDING && args[1] === true) {
            queueMicrotask(() => context.captureSession?.acknowledge(args[0], true));
          }
        },
      },
    },
    mainWindow: { isDestroyed: () => false, webContents: { id: 2, send: noop } },
    ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
    transcriptionService: null, captureSession: null, latestTranscription: null,
    currentRecordingState: { state: 'idle', isRecording: false }, currentConnectionState: { status: 'disconnected' },
    recordingPerfTraceId: undefined, overlaySessionGeneration: 0, overlayExitTimer: null, overlayHideTimer: null,
    quitCleanupStarted: false, setupVisit: null, setupVisitId: 0,
    LOCAL_SERVER_URL: url, autoPasteEnabled: false, deliveryMode: 'copy_only',
    getSettings: () => ({ ...DEFAULT_SETTINGS, delivery: 'copy_only' }),
    getSetting: (key: keyof typeof DEFAULT_SETTINGS) => DEFAULT_SETTINGS[key],
    setupDictationTarget: () => null,
    resolveDictationTarget: (practice: unknown) => (practice === false ? undefined : practice ?? null),
    setupHotkeyService: (callbacks: typeof hotkeys) => Object.assign(hotkeys, callbacks),
    pasteHelper: { foreground: async () => ({ handle: 1 }), currentForeground: async () => 1 },
    stopForegrounds: new WeakMap(), isPasteWarmingUp: () => false,
    finalDelivery, recordingDelivery,
    processFinalTranscription: async () => ({ delivery: { kind: 'pasted' } }),
    TranscriptionService: ObservedService, TranscriptionConnectionCancelledError, CaptureSession,
    isPerfTraceEnabled: () => false,
    perfTraceManager: { startTrace: () => null, mark: noop, server: noop, completeTrace: noop },
    positionOverlayOnActiveDisplay: noop, showOverlay: noop,
    hideOverlay: () => hidden.push(context.overlaySessionGeneration),
    setTimeout: (callback: () => void, delay: number) => { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: (id: number) => timers.delete(id),
    log: { info: noop, warn: noop, error: noop, debug: (_: string, detail: unknown) => debugLogs.push({ ...(detail as object) }) },
    ...globals,
  };
  runInNewContext(shellScript(), context);

  return {
    context, frames, commands, warnings, debugLogs, hidden, timers, handlers, sessions, hotkeys,
    run: (code: string): any => runInNewContext(code, context),
    states: () => frames.map(frame => frame.state),
    phase: (): RecordingPhase => context.session.phase,
    reaches: (phase: RecordingPhase) => waitFor(() => context.session.phase === phase, phase),
    expireTimers: () => {
      for (const [id, timer] of [...timers]) {
        timers.delete(id);
        timer.callback();
      }
    },
  };
}
