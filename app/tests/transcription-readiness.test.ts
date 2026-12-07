import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { runInNewContext } from 'node:vm';
import type { BrowserWindow } from 'electron';
import { WebSocketServer, type WebSocket } from 'ws';
import { CaptureSession } from '../src/main/services/capture-session';
import { perfTraceManager } from '../src/main/services/perf-trace';
import { IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S } from '../src/shared/constants';
import { createAudioFrame, type ControlFrameStart } from '../src/shared/protocol';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import type { RecordingDelivery, RecordingStatePayload } from '../src/shared/types';
import {
  TranscriptionConnectionCancelledError,
  TranscriptionService,
} from '../src/main/services/transcription';
import {
  formatReadinessMessage,
  getModelProgressPhase,
  getReadinessMessage,
  selectReadinessFailure,
} from '../src/shared/readiness-messages';
import {
  mainFunctions, recordingGlobals, recordingShell, speechServer, syntheticFinalFrame, waitFor,
} from './support/recording-shell';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

describe('Recording start silence timeout', () => {
  const script = mainFunctions('dispatch', 'startRecording');

  const cases = [
    ['Long', 'long', false, 15, 600],
    ['Long with hold-to-talk enabled', 'long', true, 15, 600],
    ['hold-to-talk Quick', 'quick', true, 15, 300],
    ['toggle Quick with default settings', 'quick', false, DEFAULT_SETTINGS.silenceTimeout, 15],
    ['toggle Quick with a valid custom timeout', 'quick', false, 23.5, 23.5],
    ...[null, '20', true, 0, -1, Infinity, NaN].map(value =>
      [`toggle Quick with invalid timeout ${String(value)}`, 'quick', false, value, 15] as const),
  ] as const;

  for (const [label, mode, holdToTalk, storedTimeout, expectedTimeout] of cases) {
    test(`${label} sends a ${expectedTimeout}s silence timeout`, async () => {
      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await once(server, 'listening');
      let startFrame: ControlFrameStart | undefined;
      server.on('connection', socket => {
        socket.on('message', data => {
          const frame = JSON.parse(data.toString());
          if (frame.type !== 'start') return;
          startFrame = frame;
          socket.send(JSON.stringify({ frame: 'control', type: 'ready' }));
        });
      });

      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('No test address');
        const settings = { ...DEFAULT_SETTINGS, holdToTalk, silenceTimeout: storedTimeout };
        const noop = () => {};
        await runInNewContext(`${script}\nstartRecording('normal', '${mode}');`, {
          IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S, DEFAULT_SETTINGS,
          app: { isPackaged: false }, serverManager: null,
          overlayWindow: { isDestroyed: () => false, webContents: { send: noop } },
          ...recordingGlobals(), overlaySessionGeneration: 0,
          currentRecordingState: { state: 'processing' }, recordingPerfTraceId: undefined,
          transcriptionService: null, captureSession: null, latestTranscription: null,
          LOCAL_SERVER_URL: `ws://127.0.0.1:${address.port}`,
          autoPasteEnabled: false, deliveryMode: 'copy_only',
          resolveDictationTarget: (practice: unknown) => (practice === false ? undefined : practice ?? null),
          beginOverlaySession: () => 1, isPerfTraceEnabled: () => false,
          perfTraceManager: { startTrace: () => null, mark: noop, completeTrace: noop },
          getSettings: () => settings,
          getSetting: (key: keyof typeof settings) => settings[key],
          updateConnectionState: noop, sendOverlayRecordingState: noop,
          updateRecordingState: noop, updateTranscription: noop,
          positionOverlayOnActiveDisplay: noop, showOverlay: noop, scheduleOverlayDismiss: noop,
          TranscriptionService, TranscriptionConnectionCancelledError, CaptureSession, log: console,
        });
        expect(startFrame?.silence_timeout).toBe(expectedTimeout);
      } finally {
        const closed = once(server, 'close');
        for (const client of server.clients) client.terminate();
        server.close();
        await closed;
      }
    });
  }

  test.each([
    [
      'downloading with percentage',
      {
        wsUrl: 'ws://127.0.0.1:1234',
        status: 'running',
        managed: true,
        engineStatus: { current: 'whisper', status: 'loading' },
        modelDownload: { model: 'large-v3-turbo', size_gb: 1.5, status: 'downloading', phase: 'downloading', progress_percent: 42 },
      },
      'downloading',
      'Downloading model (42%). Keep Eve open until the download finishes.',
    ],
    [
      'loading after the download completes',
      {
        wsUrl: 'ws://127.0.0.1:1234',
        status: 'running',
        managed: true,
        engineStatus: { current: 'whisper', status: 'loading' },
        modelDownload: { model: 'large-v3-turbo', size_gb: 1.5, status: 'downloading', phase: 'loading', progress_percent: 100 },
      },
      'loading',
      'Preparing large-v3-turbo. Keep Eve open and try again in a moment.',
    ],
    [
      'disk space failure',
      {
        wsUrl: 'ws://127.0.0.1:1234',
        status: 'running',
        managed: true,
        engineStatus: { current: 'whisper', status: 'error', message: 'The selected speech model could not be prepared.' },
        modelDownload: { model: 'large-v3', size_gb: 2.9, status: 'error', phase: 'error', detail: 'Not enough free space to prepare the selected model (needs about 3.1 GB free; 1.0 GB available).' },
      },
      'insufficient_space',
      'Not enough disk space. Free up disk space, then try again in Settings.',
    ],
    [
      'CUDA failure',
      {
        wsUrl: 'ws://127.0.0.1:1234',
        status: 'running',
        managed: true,
        engineStatus: { current: 'whisper', status: 'error', message: 'The selected model could not initialize the CUDA runtime.' },
      },
      'cuda_unavailable',
      'GPU setup failed. Switch to CPU in Settings, or restart Eve.',
    ],
    [
      'process error with cached ready engine and WebSocket URL',
      {
        wsUrl: 'ws://127.0.0.1:4321',
        status: 'error',
        managed: true,
        error: 'Server runtime identity changed',
        engineStatus: { current: 'whisper', status: 'ready' },
      },
      'server_identity_mismatch',
      'Speech setup needs restart. Restart Eve to finish updating.',
    ],
  ])('packaged startRecording emits plain-language overlay error for %s', async (_label, serverState, expectedCode, expectedMessage) => {
    const warnings: Array<{ code: string; message: string }> = [];
    let overlaySessionStarted = false;
    const noop = () => {};
    await runInNewContext(`${script}\nstartRecording('normal', 'quick');`, {
      IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S, DEFAULT_SETTINGS,
      app: { isPackaged: true },
      serverManager: { getState: () => serverState },
      overlayWindow: { isDestroyed: () => false, webContents: { send: noop } },
      ...recordingGlobals(), overlaySessionGeneration: 0,
      currentRecordingState: { state: 'idle' }, recordingPerfTraceId: undefined,
      transcriptionService: null, captureSession: null, latestTranscription: null,
      LOCAL_SERVER_URL: 'ws://127.0.0.1:1234',
      autoPasteEnabled: false, deliveryMode: 'copy_only',
      resolveDictationTarget: (practice: unknown) => (practice === false ? undefined : practice ?? null),
      getModelProgressPhase, getReadinessMessage, formatReadinessMessage, selectReadinessFailure,
      showTransientOverlayError: (code: string, message: string) => warnings.push({ code, message }),
      beginOverlaySession: () => { overlaySessionStarted = true; return 1; },
      isPerfTraceEnabled: () => false,
      perfTraceManager: { startTrace: () => null, mark: noop, completeTrace: noop },
      getSettings: () => DEFAULT_SETTINGS,
      getSetting: (key: keyof typeof DEFAULT_SETTINGS) => DEFAULT_SETTINGS[key],
      updateConnectionState: noop, sendOverlayRecordingState: noop,
      updateRecordingState: noop, updateTranscription: noop,
      positionOverlayOnActiveDisplay: noop, showOverlay: noop, scheduleOverlayDismiss: noop,
      TranscriptionService, TranscriptionConnectionCancelledError, CaptureSession,
      log: { info: noop, warn: noop, error: noop, debug: noop },
    });
    expect(overlaySessionStarted).toBeFalse();
    expect(warnings).toEqual([{ code: expectedCode, message: expectedMessage }]);
  });

  test('packaged startRecording keeps a ready engine usable after a failed model switch', async () => {
    const warnings: Array<{ code: string; message: string }> = [];
    let overlaySessionStarted = false;
    const noop = () => {};
    await runInNewContext(`${script}
startRecording('normal', 'quick');`, {
      IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S, DEFAULT_SETTINGS,
      app: { isPackaged: true },
      serverManager: {
        getState: () => ({
          wsUrl: 'ws://127.0.0.1:4321',
          status: 'running',
          managed: true,
          engineStatus: { current: 'whisper', status: 'ready' },
          modelDownload: { status: 'error', model: 'medium', detail: 'No space left on device' },
        }),
      },
      overlayWindow: { isDestroyed: () => false, webContents: { send: noop } },
      ...recordingGlobals(), overlaySessionGeneration: 0,
      currentRecordingState: { state: 'idle' }, recordingPerfTraceId: undefined,
      transcriptionService: null, captureSession: null, latestTranscription: null,
      LOCAL_SERVER_URL: 'ws://127.0.0.1:1234',
      autoPasteEnabled: false, deliveryMode: 'copy_only',
      resolveDictationTarget: (practice: unknown) => (practice === false ? undefined : practice ?? null),
      getReadinessMessage, formatReadinessMessage, selectReadinessFailure,
      showTransientOverlayError: (code: string, message: string) => warnings.push({ code, message }),
      beginOverlaySession: () => { overlaySessionStarted = true; throw new Error('gate passed'); },
      isPerfTraceEnabled: () => false,
      perfTraceManager: { startTrace: () => null, mark: noop, completeTrace: noop },
      getSettings: () => DEFAULT_SETTINGS,
      getSetting: (key: keyof typeof DEFAULT_SETTINGS) => DEFAULT_SETTINGS[key],
      updateConnectionState: noop, sendOverlayRecordingState: noop,
      updateRecordingState: noop, updateTranscription: noop,
      positionOverlayOnActiveDisplay: noop, showOverlay: noop, scheduleOverlayDismiss: noop,
      TranscriptionService, TranscriptionConnectionCancelledError, CaptureSession,
      log: { info: noop, warn: noop, error: noop, debug: noop },
    }).catch(() => {});
    expect(warnings).toEqual([]);
    expect(overlaySessionStarted).toBeTrue();
  });

  test('packaged startRecording without wsUrl preserves the resolved server error code', async () => {
    const warnings: Array<{ code: string; message: string }> = [];
    const noop = () => {};
    await runInNewContext(`${script}\nstartRecording('normal', 'quick');`, {
      IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S, DEFAULT_SETTINGS,
      app: { isPackaged: true },
      serverManager: {
        getState: () => ({ status: 'error', managed: true, error: 'Cannot find server executable' }),
      },
      overlayWindow: { isDestroyed: () => false, webContents: { send: noop } },
      ...recordingGlobals(), overlaySessionGeneration: 0,
      currentRecordingState: { state: 'idle' }, recordingPerfTraceId: undefined,
      transcriptionService: null, captureSession: null, latestTranscription: null,
      LOCAL_SERVER_URL: 'ws://127.0.0.1:1234',
      autoPasteEnabled: false, deliveryMode: 'copy_only',
      resolveDictationTarget: (practice: unknown) => (practice === false ? undefined : practice ?? null),
      getReadinessMessage, formatReadinessMessage, selectReadinessFailure,
      showTransientOverlayError: (code: string, message: string) => warnings.push({ code, message }),
      beginOverlaySession: () => 1, isPerfTraceEnabled: () => false,
      perfTraceManager: { startTrace: () => null, mark: noop, completeTrace: noop },
      getSettings: () => DEFAULT_SETTINGS,
      getSetting: (key: keyof typeof DEFAULT_SETTINGS) => DEFAULT_SETTINGS[key],
      updateConnectionState: noop, sendOverlayRecordingState: noop,
      updateRecordingState: noop, updateTranscription: noop,
      positionOverlayOnActiveDisplay: noop, showOverlay: noop, scheduleOverlayDismiss: noop,
      TranscriptionService, TranscriptionConnectionCancelledError, CaptureSession,
      log: { info: noop, warn: noop, error: noop, debug: noop },
    });
    expect(warnings).toEqual([
      {
        code: 'server_not_found',
        message: 'Speech files missing. Restart Eve, or reinstall if the problem continues.',
      },
    ]);
  });
});

describe('TranscriptionService protocol readiness', () => {
  const sources = [
    { name: 'hold-to-talk Quick', source: 'normal', mode: 'quick', timeout: 300 },
    { name: 'toggle Quick', source: 'normal', mode: 'quick', timeout: 5 },
    { name: 'Long', source: 'normal', mode: 'long', timeout: 5 },
    { name: 'Lab', source: 'lab', mode: 'quick', timeout: 5 },
  ] as const;

  for (const { name, source, mode, timeout } of sources) {
    test(`${name} starts with the expected draft policy and drains PCM before stop`, async () => {
      const server = new WebSocketServer({ port: 0 });
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No test address');
      const received: (string | number)[] = [];
      const draftReceived = deferred<void>();
      const closed = deferred<void>();
      const traceId = `mode-${source}-${mode}-${timeout}`;
      const oldPerf = process.env.MURMUR_PERF_TRACE;
      process.env.MURMUR_PERF_TRACE = '1';
      perfTraceManager.startTrace(traceId);
      const overlay = { isDestroyed: () => false, webContents: { send: () => {} } } as unknown as BrowserWindow;
      const service = new TranscriptionService(
        `ws://127.0.0.1:${address.port}`, timeout, overlay, undefined, mode, traceId, source,
      );
      const states: string[] = [];
      const finals: string[] = [];
      let start: { silence_timeout: number; speculative_partials?: boolean } | undefined;
      service.onRecordingState(payload => states.push(payload.state));
      service.onTranscription(payload => {
        if (payload.type === 'partial') draftReceived.resolve();
      });
      service.onFinal(frame => { finals.push(frame.text); });
      service.onClose(() => closed.resolve());

      server.on('connection', socket => {
        const send = (frame: Record<string, unknown>) => socket.send(JSON.stringify(frame));
        const text = { frame: 'text', text: 'fixture words', confidence: 0.9, transcription_time: 0.1, audio_duration: 1 };
        socket.on('message', (data, isBinary) => {
          if (isBinary) {
            const value = (data as Buffer)[0]!;
            received.push(value);
            if (value === 1 && start?.speculative_partials) send({ ...text, type: 'partial' });
            return;
          }
          const frame = JSON.parse(data.toString());
          received.push(frame.type);
          if (frame.type === 'start') {
            start = frame;
            send({ frame: 'control', type: 'ready' });
          } else if (frame.type === 'stop') {
            send({ frame: 'control', type: 'status', status: 'long_dictation_processing' });
            send({ ...text, type: 'final' });
            send({ frame: 'control', type: 'closing', reason: 'stop_received' });
          }
        });
      });

      try {
        await service.connect();
        expect(start?.silence_timeout).toBe(timeout);
        expect(start?.speculative_partials).toBe(source === 'lab' ? true : undefined);
        expect(states).toEqual(['listening']);
        const capture = new CaptureSession(1, audio => service.sendAudioBuffer(audio), () => {});
        capture.forward(1, Uint8Array.of(1).buffer);
        if (source === 'lab') await draftReceived.promise;
        const drained = capture.stop();
        capture.forward(1, Uint8Array.of(2).buffer);
        capture.acknowledge(1, true);
        expect(await drained).toBe(true);
        service.stop();
        await closed.promise;

        expect(received).toEqual(['start', 1, 2, 'stop']);
        expect(states).toEqual(source === 'lab'
          ? ['listening', 'transcribing', 'processing', 'success']
          : ['listening', 'processing', 'success']);
        expect(finals).toEqual(['fixture words']);
        const trace = perfTraceManager.getRecentTraces().find(item => item.correlationId === traceId);
        expect(trace).toBeDefined();
        if (source === 'lab') expect(trace?.main.firstPartialReceivedAt).toBeNumber();
        else expect(trace?.main.firstPartialReceivedAt).toBeNull();
      } finally {
        perfTraceManager.completeTrace(traceId);
        if (oldPerf === undefined) delete process.env.MURMUR_PERF_TRACE;
        else process.env.MURMUR_PERF_TRACE = oldPerf;
        for (const client of server.clients) client.terminate();
        server.close();
      }
    });
  }

  test('unexpected closure before readiness remains an error, not user cancellation', async () => {
    const server = new WebSocketServer({ port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test address');
    server.on('connection', socket => socket.close());
    const service = new TranscriptionService(`ws://127.0.0.1:${address.port}`, 10,
      { isDestroyed: () => false, webContents: { send: () => {} } } as unknown as BrowserWindow);
    const states: string[] = [];
    service.onRecordingState(payload => states.push(payload.state));
    try {
      await expect(service.connect()).rejects.toThrow('closed');
      expect(states.at(-1)).toBe('error');
    } finally {
      for (const client of server.clients) client.terminate();
      server.close();
    }
  });

  for (const ending of ['error', 'disconnect', 'closing', 'success'] as const) {
    test(`partial then ${ending} preserves terminal provenance and commits once only on success`, async () => {
      const server = new WebSocketServer({ port: 0 });
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No test address');
      const accepted = deferred<WebSocket>();
      server.on('connection', socket => {
        accepted.resolve(socket);
        socket.on('message', () => socket.send(JSON.stringify({ frame: 'control', type: 'ready' })));
      });
      const overlay = { isDestroyed: () => false, webContents: { send: () => {} } } as unknown as BrowserWindow;
      const service = new TranscriptionService(`ws://127.0.0.1:${address.port}`, 10, overlay);
      const finals: string[] = [];
      const states: string[] = [];
      const closed = deferred<void>();
      let closes = 0;
      service.onFinal(frame => { finals.push(frame.text); });
      service.onRecordingState(payload => states.push(payload.state));
      service.onClose(() => { closes++; closed.resolve(); });
      try {
        await service.connect();
        const socket = await accepted.promise;
        const socketClosed = once(socket, 'close');
        const text = (type: string) => JSON.stringify({ frame: 'text', type, text: 'synthetic available words', confidence: 0.9, transcription_time: 0.1, audio_duration: 1 });
        socket.send(text('partial'));
        if (ending === 'success') {
          socket.send(text('final'));
          socket.send(text('final')); // Duplicate terminal frames cannot paste twice.
          socket.send(text('partial')); // Nor regress success back to transcribing.
        }
        if (ending === 'error') {
          socket.send(JSON.stringify({ frame: 'control', type: 'error', code: 'internal', message: 'Incomplete inference' }));
        }
        if (ending !== 'disconnect') socket.send(JSON.stringify({ frame: 'control', type: 'closing', reason: 'stop_received' }));
        socket.close();
        await closed.promise;
        await socketClosed;
        expect(finals).toEqual(ending === 'success' ? ['synthetic available words'] : []);
        expect(states.at(-1)).toBe(ending === 'success' ? 'success' : 'error');
        expect(closes).toBe(1);
      } finally {
        for (const client of server.clients) client.terminate();
        server.close();
      }
    });
  }

  test.each([
    ['pasted', 'success'],
    ['copied_not_pasted', 'notice'],
    ['saved_not_pasted', 'notice'],
    ['admin_copied', 'notice'],
    ['admin_saved', 'notice'],
    ['failed', 'error'],
    ['rejected', 'error'],
  ] as const)('publishes the %s pill outcome and closes the session only after delivery settles', async (outcome, state) => {
    const server = new WebSocketServer({ port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test address');
    const socketClosed = deferred<void>();
    const delivery = Promise.withResolvers<RecordingDelivery>();
    const finalReceived = deferred<void>();
    const sessionClosed = deferred<void>();
    const states: RecordingStatePayload[] = [];
    const overlay = { isDestroyed: () => false, webContents: { send: () => {} } } as unknown as BrowserWindow;
    const service = new TranscriptionService(`ws://127.0.0.1:${address.port}`, 10, overlay);
    service.onRecordingState(payload => states.push(payload));
    let closes = 0;
    service.onFinal(() => {
      finalReceived.resolve();
      return delivery.promise;
    });
    service.onClose(() => { closes++; sessionClosed.resolve(); });

    server.on('connection', socket => {
      socket.once('close', () => socketClosed.resolve());
      socket.on('message', data => {
        const send = (frame: Record<string, unknown>) => socket.send(JSON.stringify(frame));
        if (JSON.parse(data.toString()).type === 'start') {
          send({ frame: 'control', type: 'ready' });
        } else {
          send({ frame: 'control', type: 'status', status: 'long_dictation_processing' });
          send({ frame: 'text', type: 'final', text: 'synthetic fixture', confidence: 1, audio_duration: 1, transcription_time: 0.5 });
          send({ frame: 'control', type: 'closing', reason: 'stop_received' });
          socket.close();
        }
      });
    });

    try {
      await service.connect();
      service.stop();
      await finalReceived.promise;
      await socketClosed.promise;
      expect(states.map(payload => payload.state)).toEqual(['listening', 'processing']);
      expect(closes).toBe(0);

      if (outcome === 'rejected') delivery.reject(new Error('Synthetic delivery failure'));
      else delivery.resolve(outcome);
      await sessionClosed.promise;

      expect(states.map(payload => payload.state)).toEqual(['listening', 'processing', state]);
      expect(states.at(-1)).toMatchObject({ state, isRecording: false, delivery: outcome === 'rejected' ? 'failed' : outcome });
      expect(closes).toBe(1);
    } finally {
      delivery.resolve('failed');
      for (const client of server.clients) client.terminate();
      server.close();
    }
  });

  test.each([false, true])('gates connection and first audio on ready (trace enabled: %s)', async (enabled) => {
    const server = new WebSocketServer({ port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (typeof address === 'string' || address === null) {
      throw new Error('Expected an ephemeral TCP address');
    }

    const accepted = deferred<WebSocket>();
    const startReceived = deferred<void>();
    const audioReceived = deferred<void>();
    let binaryFrames = 0;

    server.on('connection', (socket) => {
      accepted.resolve(socket);
      socket.on('message', (_data, isBinary) => {
        if (isBinary) {
          binaryFrames += 1;
          audioReceived.resolve();
        } else {
          startReceived.resolve();
        }
      });
    });

    const overlay = {
      isDestroyed: () => false,
      webContents: { send: () => undefined },
    } as unknown as BrowserWindow;
    const previousTraceSetting = process.env.MURMUR_PERF_TRACE;
    if (enabled) process.env.MURMUR_PERF_TRACE = '1';
    else delete process.env.MURMUR_PERF_TRACE;
    const traceId = 'fake-websocket-startup';
    perfTraceManager.startTrace(traceId);
    const trace = () => perfTraceManager.getRecentTraces().find(entry => entry.correlationId === traceId);
    const service = new TranscriptionService(
      `ws://127.0.0.1:${address.port}`,
      10,
      overlay, undefined, 'quick', traceId
    );
    let connected = false;

    try {
      const connectPromise = service.connect().then(() => {
        connected = true;
      });
      const socket = await accepted.promise;
      await startReceived.promise;

      expect(connected).toBeFalse();
      service.sendAudioBuffer(new ArrayBuffer(8));
      expect(binaryFrames).toBe(0);
      if (enabled) {
        expect(trace()!.main.wsOpenedAt).toBeNumber();
        expect(trace()!.main.wsReadyAt).toBeNull();
        expect(trace()!.main.firstAudioSentAt).toBeNull();
      }

      socket.send(JSON.stringify({ frame: 'control', type: 'ready' }));
      await connectPromise;
      expect(connected).toBeTrue();

      service.sendAudioBuffer(createAudioFrame(0, new Int16Array([12345, -23456])));
      await audioReceived.promise;
      expect(binaryFrames).toBe(1);
      if (enabled) {
        const { wsOpenedAt, wsReadyAt, firstAudioSentAt } = trace()!.main;
        expect(wsReadyAt).toBeGreaterThanOrEqual(wsOpenedAt!);
        expect(firstAudioSentAt).toBeGreaterThanOrEqual(wsReadyAt!);
        expect(JSON.stringify(trace())).not.toContain('-23456');
      } else {
        expect(trace()).toBeUndefined();
      }

    } finally {
      perfTraceManager.clear();
      if (previousTraceSetting === undefined) delete process.env.MURMUR_PERF_TRACE;
      else process.env.MURMUR_PERF_TRACE = previousTraceSetting;
      for (const client of server.clients) {
        client.terminate();
      }
      server.close();
    }
  });

  test.each(['connecting', 'open'] as const)('cancelling before readiness (socket %s) closes it without an error',async (socketState) => {
    const server = await speechServer(() => {});
    const overlay = { isDestroyed: () => false, webContents: { send: () => {} } } as unknown as BrowserWindow;
    const service = new TranscriptionService(server.url, 10, overlay);
    const closed = deferred<void>();
    const recordingStates: string[] = [];
    const connectionStates: string[] = [];
    service.onClose(() => closed.resolve());
    service.onRecordingState(payload => recordingStates.push(payload.state));
    service.onConnectionState(payload => connectionStates.push(payload.status));

    try {
      const connectPromise = service.connect();
      if (socketState === 'open') await waitFor(() => server.received.includes('start'), 'the start frame');
      service.cancelConnect();

      await expect(connectPromise).rejects.toBeInstanceOf(TranscriptionConnectionCancelledError);
      await closed.promise;
      expect(recordingStates).toEqual([]);
      expect(connectionStates).toEqual(socketState === 'open'
        ? ['connecting', 'connected', 'disconnected']
        : ['connecting', 'disconnected']);
    } finally {
      server.close();
    }
  });
});

describe('Recording session shell over a real socket', () => {
  const ready = { frame: 'control', type: 'ready' };
  const partial = { ...syntheticFinalFrame, type: 'partial' };
  const answersStart = (type: string, send: (frame: object) => void) => {
    if (type === 'start') send(ready);
  };
  const finalOnStop = (type: string, send: (frame: object) => void) => {
    answersStart(type, send);
    if (type === 'stop') send(syntheticFinalFrame);
  };
  const copiedNotPasted = { delivery: { kind: 'skipped_unsafe', reason: 'foreground_changed', copied: true } };

  async function withShell(
    server: Awaited<ReturnType<typeof speechServer>>,
    options: Parameters<typeof recordingShell>[0],
    run: (shell: ReturnType<typeof recordingShell>) => Promise<void>,
  ) {
    const shell = recordingShell({ url: server.url, ...options });
    try {
      await run(shell);
    } finally {
      server.close();
    }
  }

  async function dictate(shell: ReturnType<typeof recordingShell>) {
    await shell.run("startRecording('normal', 'quick')");
    await shell.reaches('recording');
  }

  // This server never answers, so only the client can end the session.
  test('T10 a stop during connect drops the open socket and ends quietly without starting capture', async () => {
    const connections: string[] = [];
    const mainWindow = {
      isDestroyed: () => false,
      webContents: {
        id: 2,
        send: (channel: string, payload: { status: string }) => {
          if (channel === IPC_CHANNELS.STATE_CONNECTION) connections.push(payload.status);
        },
      },
    };
    const server = await speechServer(() => {});
    await withShell(server, { globals: { mainWindow } }, async shell => {
      const starting = shell.run("startRecording('normal', 'quick')");
      await waitFor(() => server.received.includes('start'), 'the start frame');
      await shell.run('stopRecording()');
      await starting;
      await shell.reaches('idle');
      await waitFor(() => server.sockets[0]!.readyState === server.sockets[0]!.CLOSED, 'the server socket to close');
      expect(shell.context.session.outcome).toBe('cancelled');
      expect(server.received).toEqual(['start']);
      expect(shell.commands.filter(([channel]) => channel === IPC_CHANNELS.COMMAND_START_RECORDING)).toEqual([]);
      expect(shell.states()).not.toContain('error');
      expect(connections).not.toContain('error');
      expect(connections.at(-1)).toBe('disconnected');
    });
  });

  test('T10 a Long queued during connect starts once the unready socket is dropped', async () => {
    const server = await speechServer((_type, send) => { if (server.sockets.length === 2) send(ready); });
    await withShell(server, {}, async shell => {
      const starting = shell.run("startRecording('normal', 'quick')");
      await waitFor(() => server.received.includes('start'), 'the start frame');
      expect(shell.run('toggleLongRecording()')).toBeTrue();
      await starting;
      await shell.reaches('recording');
      expect(shell.context.session).toMatchObject({ sessionId: 2, mode: 'long' });
      expect(shell.states()).not.toContain('error');
    });
  });

  test('T11 a disconnect after a partial delivers nothing and shows an error', async () => {
    let deliveries = 0;
    const server = await speechServer(answersStart);
    await withShell(server, { globals: { processFinalTranscription: async () => { deliveries++; } } }, async shell => {
      await dictate(shell);
      server.sockets[0]!.send(JSON.stringify(partial));
      await waitFor(() => shell.states().includes('transcribing'), 'the partial');
      server.sockets[0]!.close();
      await shell.reaches('idle');
      expect(deliveries).toBe(0);
      expect(shell.states()).toEqual(['idle', 'processing', 'listening', 'transcribing', 'error']);
    });
  });

  // The service raises its error from inside its own socket handler, where the
  // session's abort re-enters it.
  test('a refused connection shows one error and frees the hotkey', async () => {
    const server = await speechServer(() => {});
    server.close();
    const shell = recordingShell({ url: server.url });
    await shell.run("startRecording('normal', 'quick')");
    await shell.reaches('idle');
    expect(shell.states()).toEqual(['idle', 'processing', 'error']);
    expect([...shell.timers.values()].map(timer => timer.delay)).toEqual([2200]);
    expect(shell.context.transcriptionService).toBeNull();
  });

  test('T16 a close before ready shows one error and asks for engine advice', async () => {
    const reasons: string[] = [];
    const practice = { start: () => true, fail: (reason: string) => reasons.push(reason), listening: () => {} };
    const server = await speechServer(() => {}, socket => socket.close());
    await withShell(server, { globals: { practice } }, async shell => {
      await shell.run("startRecording('normal', 'quick', undefined, undefined, undefined, practice)");
      await shell.reaches('idle');
      expect(shell.states().filter(state => state === 'error')).toHaveLength(1);
      expect(reasons).toEqual(['engine']);
      // The connect rejection arrives after the session has already ended.
      expect(shell.debugLogs).toContainEqual({ event: 'FAIL', phase: 'idle', sessionId: 1 });
    });
  });

  test('T17 a close during delivery holds the hotkey and queued Long until delivery settles', async () => {
    const delivery = Promise.withResolvers<object>();
    let deliveries = 0;
    const server = await speechServer(finalOnStop);
    const globals = { processFinalTranscription: () => { deliveries++; return delivery.promise; } };
    await withShell(server, { globals }, async shell => {
      await dictate(shell);
      expect(shell.run('toggleLongRecording()')).toBeTrue();
      await waitFor(() => deliveries === 1, 'delivery');
      // The real service defers its close until delivery, so force the other order.
      shell.sessions[0]!.close();
      expect(shell.phase()).toBe('delivering');
      expect(shell.run('toggleLongRecording()')).toBeFalse();
      expect(shell.warnings).toContainEqual({ code: 'recording_busy', message: 'Busy' } as never);
      expect(shell.sessions).toHaveLength(1);

      delivery.resolve(copiedNotPasted);
      await waitFor(() => shell.sessions.length === 2, 'the queued Long');
      const states = shell.states();
      const notice = states.indexOf('notice');
      // The notice is the last pill before the next session resets the overlay.
      expect(states.slice(notice - 1, notice + 2)).toEqual(['processing', 'notice', 'idle']);
      await shell.reaches('recording');
      expect(shell.context.session.mode).toBe('long');
    });
  });

  test('T18 late service states cannot overwrite the pill after a stop', async () => {
    const server = await speechServer(answersStart);
    await withShell(server, { autoDrain: false }, async shell => {
      await dictate(shell);
      const stoppedAt = shell.frames.length;
      void shell.run('stopRecording()');
      server.sockets[0]!.send(JSON.stringify(partial));
      server.sockets[0]!.send(JSON.stringify({ frame: 'control', type: 'error', code: 'internal', message: 'Synthetic' }));
      await shell.reaches('idle');
      expect(shell.states().slice(stoppedAt)).toEqual(['processing', 'error']);
    });
  });

  test.each([
    ['paste_leave_text', 'copy_only', { kind: 'copied' }, 'copied_not_pasted'],
    ['paste_keep_clipboard', 'history_only', { kind: 'saved' }, 'saved_not_pasted'],
  ] as const)('T18 a server final that beats the drain is kept without a paste (%s)', async (mode, unpasted, result, outcome) => {
    const deliveries: { text: string; delivery: string }[] = [];
    const server = await speechServer(answersStart);
    const globals = {
      autoPasteEnabled: true, deliveryMode: mode,
      getSettings: () => ({ ...DEFAULT_SETTINGS, delivery: mode }),
      processFinalTranscription: async (frame: { text: string }, settings: { delivery: string }) => {
        deliveries.push({ text: frame.text, delivery: settings.delivery });
        return { delivery: result, entryWithGroup: {}, historyFailed: false };
      },
    };
    await withShell(server, { autoDrain: false, globals }, async shell => {
      await dictate(shell);
      const stoppedAt = shell.frames.length;
      void shell.run('stopRecording()');
      server.sockets[0]!.send(JSON.stringify(syntheticFinalFrame));
      await shell.reaches('idle');
      expect(deliveries).toEqual([{ text: syntheticFinalFrame.text, delivery: unpasted }]);
      expect(shell.sessions[0]!.results).toEqual([outcome]);
      expect(shell.states().slice(stoppedAt)).toEqual(['processing', 'notice']);
      expect(shell.frames.at(-1)).toMatchObject({ state: 'notice', delivery: outcome });
      expect([...shell.timers.values()].map(timer => timer.delay)).toEqual([1500]);
    });
  });

  test('T18 an empty server final that beats the drain fails without delivery', async () => {
    let deliveries = 0;
    const server = await speechServer(answersStart);
    const globals = { processFinalTranscription: async () => { deliveries++; } };
    await withShell(server, { autoDrain: false, globals }, async shell => {
      await dictate(shell);
      const stoppedAt = shell.frames.length;
      void shell.run('stopRecording()');
      server.sockets[0]!.send(JSON.stringify({ ...syntheticFinalFrame, text: '' }));
      await shell.reaches('idle');
      expect(shell.sessions[0]!.results).toEqual(['failed']);
      expect(shell.states().slice(stoppedAt)).toEqual(['processing', 'error']);
      expect(deliveries).toBe(0);
    });
  });

  test.each([
    ['history_failed', { ...copiedNotPasted, historyFailed: true }, 'error', 2200, syntheticFinalFrame.text],
    ['copied_not_pasted', copiedNotPasted, 'notice', 1500, undefined],
  ] as const)('T19 %s sets the pill, dwell and Lab copy', async (outcome, result, state, dwell, kept) => {
    const server = await speechServer(finalOnStop);
    await withShell(server, { globals: { processFinalTranscription: async () => result } }, async shell => {
      await dictate(shell);
      await shell.run('stopRecording()');
      await shell.reaches('idle');
      expect(shell.frames.at(-1)).toMatchObject({ state, delivery: outcome, isRecording: false });
      expect([...shell.timers.values()].map(timer => timer.delay)).toEqual([dwell]);
      expect(shell.context.latestTranscription?.text).toBe(kept);
    });
  });

  test('T24 a re-entrant final is refused while the first is still delivering', async () => {
    const delivery = Promise.withResolvers<object>();
    let deliveries = 0;
    const server = await speechServer(answersStart);
    const globals = { processFinalTranscription: () => { deliveries++; return delivery.promise; } };
    await withShell(server, { globals }, async shell => {
      await dictate(shell);
      await shell.run('stopRecording()');
      const first = shell.sessions[0]!.final(syntheticFinalFrame);
      const second = shell.sessions[0]!.final(syntheticFinalFrame);
      expect(deliveries).toBe(1);
      expect(await second).toBe('failed');
      delivery.resolve({ delivery: { kind: 'pasted' } });
      expect(await first).toBe('pasted');
      expect(shell.states().filter(state => state === 'success')).toHaveLength(1);
    });
  });

  test.each([false, true])('T25 a delivery that throws still ends the session (queued Long: %p)', async queueLong => {
    const server = await speechServer(finalOnStop);
    const globals = { processFinalTranscription: async () => { throw new Error('Synthetic delivery failure'); } };
    await withShell(server, { globals }, async shell => {
      await dictate(shell);
      shell.run(queueLong ? 'toggleLongRecording()' : 'stopRecording()');
      await waitFor(() => shell.sessions[0]!.results.length === 1, 'the final callback');
      expect(shell.sessions[0]!.results).toEqual(['failed']);
      expect(shell.frames).toContainEqual(expect.objectContaining({ state: 'error', delivery: 'failed' }));
      if (queueLong) {
        await waitFor(() => shell.sessions.length === 2, 'the queued Long');
        await shell.reaches('recording');
        expect(shell.sessions).toHaveLength(2);
      } else {
        await shell.reaches('idle');
        expect([...shell.timers.values()].map(timer => timer.delay)).toEqual([2200]);
        expect(shell.context.latestTranscription?.text).toBe(syntheticFinalFrame.text);
        expect(shell.hotkeys.onHoldStart!()).toBeTrue();
        expect(shell.sessions).toHaveLength(2);
      }
    });
  });
});
