import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { CaptureSession } from '../src/main/services/capture-session';
import { isPasteWarmingUp } from '../src/main/services/paste-helper';
import { IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S } from '../src/shared/constants';
import { DEFAULT_SETTINGS, finalDelivery } from '../src/shared/types';
import { recordingDelivery } from '../src/main/services/delivery-status';
import { SetupPractice } from '../src/main/services/setup-practice';
import type { SetupPracticeUpdate } from '../src/shared/types';
import { idleSession, isBusy, isCapturing, transition } from '../src/main/services/recording-session';
import { recordingGlobals, recordingShell, sessionIn, speechServer, waitFor } from './support/recording-shell';

for (const startupAutoPaste of [true, false]) {
  test(`hotkeys are live before Ready and auto-paste toggles never gate them (auto-paste at startup: ${startupAutoPaste})`, async () => {
    const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
    const start = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'startApplication');
    const script = ts.transpileModule(start!.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const server = Promise.withResolvers<void>();
    const serverStarted = Promise.withResolvers<void>();
    const events: string[] = [];
    let changeAutoPaste: ((value: boolean) => void) | undefined;
    let reportReadiness: ((readiness: string) => void) | undefined;
    const context = {
      log: { info: (message: string) => events.push(message), debug: () => {} },
      autoPasteEnabled: startupAutoPaste,
      getSetting: () => false,
      onAutoPasteChange: (callback: typeof changeAutoPaste) => { changeAutoPaste = callback; },
      // Warm-up never settles here: startup, hotkeys and Ready must not wait for it.
      pasteHelper: {
        setAutoPaste: (enabled: boolean) => events.push(`autoPaste:${enabled}`),
        readiness: () => startupAutoPaste ? 'warming' : 'off',
        onReadinessChange: (callback: typeof reportReadiness) => { reportReadiness = callback; },
      },
      historyService: null, gpuPackManager: null, serverManager: null, mainWindow: null, overlayWindow: null,
      HistoryService: class { initialize() {} },
      createAppGpuPackManager: () => ({}), gpuPackStorageRoot: () => '',
      createReleaseUpdateChecker: () => ({ checkOnLaunch: async () => null }),
      getReleaseCheckState: () => ({}),
      setReleaseCheckState: () => {},
      ServerManager: class {
        setMainWindow() {}
        setPasteReadiness(readiness: string) { events.push(`paste:${readiness}`); }
        detectExisting() { events.push('server'); serverStarted.resolve(); return server.promise; }
        getState() { return { status: 'running' }; }
      },
      setupIpcHandlers: () => {}, setupAudioHandler: () => {}, setupMainWindowHandlers: () => {},
      setupDisplayChangeHandlers: () => {}, setupTray: () => {}, secondInstanceShowRequested: false,
      createMainWindow: async () => ({}), createOverlayWindow: async () => ({}),
      setupHotkeyService: () => events.push('hotkeys'),
      app: { isPackaged: false, getPath: () => '', getVersion: () => '0.9.0-beta.2', on: () => {} },
      process: { platform: 'win32', arch: 'x64', argv: [], env: {} },
    };
    const startup = runInNewContext(script + '\nstartApplication();', context);
    await serverStarted.promise;
    // The server cannot publish running/engine-ready before the dictation hook exists.
    expect(events.indexOf('hotkeys')).toBeGreaterThan(-1);
    expect(events.indexOf('hotkeys')).toBeLessThan(events.indexOf('server'));
    expect(events.indexOf(`autoPaste:${startupAutoPaste}`)).toBeLessThan(events.indexOf('hotkeys'));
    const initialReadiness = events.indexOf(startupAutoPaste ? 'paste:warming' : 'paste:off');
    expect(initialReadiness).toBeGreaterThanOrEqual(0);
    expect(initialReadiness).toBeLessThan(events.indexOf('server'));
    server.resolve();
    await startup;
    expect(events.at(-1)).toBe('Eve ready');
    changeAutoPaste?.(!startupAutoPaste);
    changeAutoPaste?.(startupAutoPaste);
    expect(events.slice(-2)).toEqual([`autoPaste:${!startupAutoPaste}`, `autoPaste:${startupAutoPaste}`]);
    reportReadiness?.('ready');
    expect(events.at(-1)).toBe('paste:ready');
  });
}

test('recording keeps the destination selected at keydown, including private setup practice', async () => {
  const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const functions = source.statements.filter(node => ts.isFunctionDeclaration(node)
    && ['setupDictationTarget', 'resolveDictationTarget', 'dispatch', 'startRecording', 'stopRecording'].includes(node.name?.text ?? ''));
  const script = ts.transpileModule(functions.map(node => node.getText(source)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  // leaveText selects which paste mode is active whenever pasting is on.
  for (const [source, initial, updated, leaveText, failure, queued] of [
    ['normal', false, true, true], // Copy-only at start, paste enabled later.
    ['normal', false, false, false], // Copy-only throughout.
    ['normal', true, false, false], // Auto-paste at start.
    ['lab', true, true, false],
    ['normal', true, true, false, 'no_outputs'],
    ['normal', true, true, true, 'history_failed'],
    ['normal', true, true, true, 'copied_not_pasted'],
    ['normal', false, false, true, 'timeout'],
    ['normal', true, true, true, 'warming'],
    ['normal', true, true, false, 'user_stop'], // The user stops, then moves to another window.
    ['normal', true, true, false, undefined, true], // Keep the queued keydown target.
    ['normal', false, false, true, undefined, true], // Disabled before queued Long starts.
    ['normal', true, false, true, undefined, true], // Disabled before queued Long delivers.
    ['setup', true, true, true],
    ['setup-left', true, true, true],
    ['setup', true, true, true, undefined, true], // Queued in Setup, started while another window has focus.
  ] as const) {
    const isPractice = source === 'setup' || source === 'setup-left';
    // Setup stays on screen for practice even when another window has focus.
    let setupVisible = isPractice;
    const practiceUpdates: SetupPracticeUpdate[] = [];
    const setupPractice = new SetupPractice(update => practiceUpdates.push(update));
    let autoPaste: boolean = initial;
    const pasteDelivery = leaveText ? 'paste_leave_text' : 'paste_keep_clipboard';
    let captures = 0;
    let stopForeground: number | null | undefined;
    // Window 23456 is foreground when the user stops; 34567 when the final arrives.
    let foregroundNow = 34567;
    let finalReceivedAtUnixMs: number | undefined;
    const events: string[] = [];
    const warnings: unknown[] = [];
    const keydownTicks: unknown[] = [];
    let output: { delivery: string; target: number | null } | undefined;
    let onFinal!: (frame: { text: string }) => Promise<string | undefined>;
    let onClose!: () => void;
    let onTranscription!: (payload: { type: 'final'; text: string }) => void;
    const timedOut = Promise.withResolvers<void>();
    const context = {
      IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S, DEFAULT_SETTINGS,
      app: { isPackaged: false }, serverManager: null,
      mainWindow: { isDestroyed: () => false, isFocused: () => false, isVisible: () => setupVisible, isMinimized: () => false }, setupVisit: { practice: setupPractice }, setupPractice,
      overlayWindow: {
        isDestroyed: () => false,
        webContents: { send: (channel: string, payload: unknown) => {
          if (channel === IPC_CHANNELS.STATE_WARNING) warnings.push(payload);
        } },
      },
      ...recordingGlobals(), recordingPerfTraceId: undefined, overlaySessionGeneration: 0,
      currentRecordingState: { state: 'processing' },
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      transcriptionService: null, captureSession: null, latestTranscription: null,
      historyService: null, LOCAL_SERVER_URL: 'ws://localhost',
      beginOverlaySession: (): number => ++context.overlaySessionGeneration,
      isPerfTraceEnabled: () => false,
      perfTraceManager: { startTrace: () => null, mark: () => {}, server: () => {}, completeTrace: () => {} },
      finalDelivery, recordingDelivery,
      get autoPasteEnabled() { return autoPaste; },
      get deliveryMode() { return autoPaste ? pasteDelivery : 'copy_only'; },
      getSettings: () => {
        events.push('settings');
        return { delivery: autoPaste ? pasteDelivery : 'copy_only', hotwordsEnabled: false };
      },
      getSetting: () => false,
      stopForegrounds: new WeakMap(),
      pasteHelper: { currentForeground: async () => foregroundNow, foreground: async (keydownTick: unknown) => {
        captures++;
        events.push('foreground');
        keydownTicks.push(keydownTick);
        return failure === 'no_outputs' ? { reason: 'helper_absent' }
          : failure === 'warming' ? { reason: 'helper_unready' }
          : { handle: 12345 };
      } },
      isPasteWarmingUp,
      updateConnectionState: () => {}, sendOverlayRecordingState: () => {},
      updateRecordingState: () => {}, scheduleOverlayDismiss: () => {},
      updateTranscription: (payload: typeof context.latestTranscription) => { context.latestTranscription = payload; },
      positionOverlayOnActiveDisplay: () => {}, showOverlay: () => events.push('overlay'),
      TranscriptionService: class {
        onRecordingState() {}
        onConnectionState() {}
        onTranscription(callback: typeof onTranscription) { onTranscription = callback; }
        onClose(callback: typeof onClose) { onClose = callback; }
        onFinal(callback: typeof onFinal) { onFinal = callback; }
        async connect() {}
        stop() {}
      },
      CaptureSession: class { canCommit = true; close() {} async stop() { return true; } },
      processFinalTranscription: async (_frame: unknown, settings: { delivery: string },
        _history: unknown, _mode: unknown, target: Promise<{ handle?: number }> | null, _trace: unknown,
        options: { stopForeground?: Promise<number | null> | null; finalReceivedAtUnixMs?: number }) => {
        finalReceivedAtUnixMs = options.finalReceivedAtUnixMs;
        output = { delivery: settings.delivery, target: (await target)?.handle ?? null };
        stopForeground = await options.stopForeground;
        if (failure === 'no_outputs') {
          return { delivery: { kind: 'skipped_unsafe', reason: 'no_target', copied: false }, entryWithGroup: null, historyFailed: true };
        }
        if (failure === 'warming') {
          return { delivery: { kind: 'skipped_unsafe', reason: 'no_target', copied: true }, entryWithGroup: {} };
        }
        if (failure === 'history_failed' || failure === 'copied_not_pasted') {
          return {
            delivery: { kind: 'skipped_unsafe', reason: 'foreground_changed', copied: true },
            historyFailed: failure === 'history_failed',
          };
        }
        if (failure === 'timeout') {
          await timedOut.promise;
          return { delivery: { kind: 'failed' } };
        }
        return { delivery: { kind: 'pasted' } };
      },
    };
    const target = queued ? (isPractice ? 'null' : 'Promise.resolve({ handle: 23456 })') : 'undefined';
    const practiceAtKeydown = queued ? (isPractice ? 'setupPractice' : 'null') : 'setupDictationTarget()';
    const recordingSource = source === 'lab' ? 'lab' : 'normal';
    if (source === 'normal' && initial && !queued) {
      setupVisible = true;
      await runInNewContext(script + '\nstartRecording("normal", "quick", undefined, 777);', context);
      expect(isCapturing(context.session)).toBeFalse();
      expect(events).toEqual([]);
      setupVisible = false;
    }
    await runInNewContext(script + `\nstartRecording('${recordingSource}', '${queued ? 'long' : 'quick'}', undefined, 777, ${target}, ${practiceAtKeydown});`, context);
    expect(context.session.source).toBe(isPractice ? 'setup' : recordingSource);
    const shouldCapture = source === 'normal' && initial && !queued;
    expect(events).toEqual(shouldCapture
      ? ['foreground', 'settings', 'overlay']
      : ['settings', 'overlay']);
    // The capture is bound to the keydown that started this session.
    expect(keydownTicks).toEqual(shouldCapture ? [777] : []);
    await Promise.resolve();
    // Both helper_unready and helper_absent mean the helpers are still starting.
    expect(warnings).toEqual(failure === 'warming' || (failure === 'no_outputs' && source === 'normal')
      ? [{ code: 'paste_warming_up', message: 'Paste warming up' }] : []);
    autoPaste = updated;
    setupVisible = false;
    if (source === 'setup-left') setupPractice.cancel();
    const payload = { type: 'final', text: 'Synthetic final text' } as const;
    onTranscription(payload);
    if (failure === 'user_stop') {
      foregroundNow = 23456;
      await runInNewContext('stopRecording()', context);
      foregroundNow = 34567;
    }
    const finalizing = onFinal({ text: 'Synthetic final text' });
    if (failure === 'timeout') {
      await runInNewContext('startRecording("normal");', context);
      expect(isCapturing(context.session)).toBe(false);
      expect(isBusy(context.session)).toBe(true);
      timedOut.resolve();
    }
    const terminal = await finalizing;
    expect(captures).toBe(shouldCapture ? 1 : 0);
    // The paste mode is fixed at keydown; disabling paste before a queued Long delivers copies instead.
    expect(output).toEqual(source !== 'normal' ? undefined : {
      delivery: initial && (!queued || updated) ? pasteDelivery : 'copy_only',
      target: initial && failure !== 'no_outputs' && failure !== 'warming' ? (queued ? 23456 : 12345) : null,
    });
    if (isPractice) {
      expect(context.latestTranscription).toBeNull();
      expect(practiceUpdates).toEqual(source === 'setup-left'
        ? [{ phase: 'starting' }]
        : [{ phase: 'starting' }, { phase: 'result', text: payload.text }]);
      expect(terminal).toBe(source === 'setup-left' ? 'failed' : undefined);
    }
    // A session with a keydown target keeps the window sampled when the user
    // stopped, and samples it at the final only when the server stopped it.
    if (source === 'normal') expect(stopForeground).toBe(initial ? (failure === 'user_stop' ? 23456 : 34567) : null);
    // The activation window is anchored to the moment the final arrived.
    if (source === 'normal') expect(Math.abs(Date.now() - (finalReceivedAtUnixMs ?? 0))).toBeLessThan(2000);
    if (failure && failure !== 'user_stop') {
      expect(terminal).toBe(failure === 'no_outputs' || failure === 'timeout' ? 'failed'
        : failure === 'warming' ? 'copied_not_pasted' : failure);
    }
    if (failure === 'no_outputs' || failure === 'timeout') {
      onClose();
      expect(isBusy(context.session)).toBe(false);
      expect(context.latestTranscription).toEqual(payload);
      await runInNewContext(script + '\nstartRecording("normal");', context);
      expect(isCapturing(context.session)).toBe(true);
      expect(context.latestTranscription).toBeNull();
    }
  }
});

test('hotkeys signal Busy during finalization and retain startup timestamps when accepted', () => {
  const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const functions = source.statements.filter(node => ts.isFunctionDeclaration(node)
    && ['showRecordingBusy', 'toggleLongRecording'].includes(node.name?.text ?? ''));
  expect(functions).toHaveLength(2);
  let onHoldStart: ts.Expression | undefined;
  function findHotkeySetup(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'setupHotkeyService') {
      const options = node.arguments[0];
      if (options && ts.isObjectLiteralExpression(options)) {
        const property = options.properties.find(prop => prop.name?.getText(source) === 'onHoldStart');
        if (property && ts.isPropertyAssignment(property)) onHoldStart = property.initializer;
      }
    }
    ts.forEachChild(node, findHotkeySetup);
  }
  findHotkeySetup(source);
  const script = ts.transpileModule([
    ...functions.map(node => node.getText(source)),
    `const quickHotkey = ${onHoldStart!.getText(source)};`,
  ].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const events: unknown[] = [];
  const context = {
    ...recordingGlobals(), session: sessionIn('finalizing'), IPC_CHANNELS,
    overlayWindow: { isDestroyed: () => false, webContents: { send: (...args: unknown[]) => events.push(args) } },
    queueLongRecordingAfterStop: (hotkeyAt: number, keydownTick: number) => events.push(['queued', hotkeyAt, keydownTick]),
    startRecording: (...args: unknown[]) => events.push(['started', ...args]),
    stopRecording: () => events.push('stopped'),
    log: { info: () => {} },
    getSetting: () => false,
    resolveDictationTarget: (practice: unknown) => (practice === false ? undefined : practice ?? null),
  };

  const rejected = runInNewContext(script + '\n[quickHotkey(10), toggleLongRecording(20)];', context);
  const pulse = [IPC_CHANNELS.STATE_WARNING, { code: 'recording_busy', message: 'Busy' }];
  expect(events).toEqual([pulse, pulse]);
  expect(rejected).toEqual([false, false]);

  events.length = 0;
  context.session = idleSession();
  expect(runInNewContext(script + '\n[quickHotkey(30, 301, false), toggleLongRecording(40, 401, false)];', context)).toEqual([false, false]);
  expect(events).toEqual([]);

  events.length = 0;
  context.session = idleSession();
  runInNewContext(script + '\nquickHotkey(30, 301); toggleLongRecording(40, 401);', context);
  expect(events).toEqual([['started', 'normal', 'quick', 30, 301, undefined, null], ['started', 'normal', 'long', 40, 401, undefined, null]]);

  events.length = 0;
  context.session = sessionIn('recording');
  runInNewContext(script + '\ntoggleLongRecording(50, 501);', context);
  expect(events).toEqual([['queued', 50, 501], 'stopped']);

  // Setup on screen never blocks stopping a dictation that is already running.
  events.length = 0;
  context.session = sessionIn('recording', { mode: 'long' });
  expect(runInNewContext(script + '\ntoggleLongRecording(60, 601, false);', context)).toBeTrue();
  context.session = sessionIn('recording');
  expect(runInNewContext(script + '\nquickHotkey(70, 701, false);', context)).toBeTrue();
  expect(events).toEqual(['stopped', 'stopped']);
});

test('a queued Long dictation uses the target sampled at its own hotkey', async () => {
  const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const queue = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'queueLongRecordingAfterStop');
  const script = ts.transpileModule(queue!.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let focused = 12345;
  const keydownTicks: number[] = [];
  const practice = new SetupPractice(() => {});
  const context = {
    autoPasteEnabled: true,
    practice,
    pasteHelper: { foreground: async (keydownTick: number) => {
      keydownTicks.push(keydownTick);
      return { handle: focused };
    } },
  };
  const first = runInNewContext(script + '\nqueueLongRecordingAfterStop(50, 501, null);', context);
  focused = 23456;
  expect(first.hotkeyAt).toBe(50);
  expect(keydownTicks).toEqual([501]);
  expect(await first.pasteTarget).toEqual({ handle: 12345 });
  const second = runInNewContext('queueLongRecordingAfterStop(60, 601, practice);', context);
  expect(second).toEqual({ hotkeyAt: 60, pasteTarget: null, practice });
  expect(keydownTicks).toEqual([501]);
});

for (const outcome of ['drained', 'failed', 'superseded'] as const) {
test(`actual main stop/audio IPC handlers preserve queued PCM and ${outcome} provenance`, async () => {
  // Compile the actual coordinator functions without booting Electron, hooks or a microphone.
  const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const functions = source.statements.filter(node => ts.isFunctionDeclaration(node)
    && ['dispatch', 'stopRecording', 'setupAudioHandler'].includes(node.name?.text ?? ''));
  expect(functions.length).toBe(3);
  const script = ts.transpileModule(functions.map(node => node.getText(source)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const events: string[] = [];
  const listeners = new Map<string, (...args: any[]) => void>();
  const webContents = { id: 3, send: () => events.push('forced stop') };
  const service = { sendAudioBuffer: () => events.push('audio'), stop: () => events.push('stop'), abort: () => events.push('abort') };
  const capture = new CaptureSession(7, buffer => service.sendAudioBuffer(), () => events.push('drain'));
  const context = {
    IPC_CHANNELS, ArrayBuffer, ...recordingGlobals(), session: sessionIn('recording', { sessionId: 7 }),
    captureSession: capture, transcriptionService: service, log: { debug: () => {} },
    overlayWindow: { isDestroyed: () => false, webContents },
    ipcMain: { on: (channel: string, fn: (...args: any[]) => void) => listeners.set(channel, fn) },
    isPerfTraceEnabled: () => false, sendOverlayRecordingState: () => {},
    getAudioFrameLevel: () => 0, broadcastRecordingState: () => {},
    stopForegrounds: new WeakMap<object, Promise<number | null>>(),
    pasteHelper: { currentForeground: async () => 34567 },
  };
  runInNewContext(script + '\nsetupAudioHandler();', context);
  const stopped = runInNewContext('stopRecording()', context);
  expect(await context.stopForegrounds.get(service)).toBe(34567);
  listeners.get(IPC_CHANNELS.AUDIO_DATA)?.({ sender: webContents }, new ArrayBuffer(8), 7);
  listeners.get(IPC_CHANNELS.AUDIO_DATA)?.({ sender: webContents }, new ArrayBuffer(8), 6);
  expect(events).toEqual(['drain', 'audio']);
  listeners.get(IPC_CHANNELS.AUDIO_CAPTURE_STOPPED)?.({ sender: { id: 999 } }, 7, true);
  listeners.get(IPC_CHANNELS.AUDIO_CAPTURE_STOPPED)?.({ sender: webContents }, 6, true);
  expect(events).toEqual(['drain', 'audio']);
  if (outcome === 'superseded') context.session = { ...context.session, sessionId: 8 };
  listeners.get(IPC_CHANNELS.AUDIO_CAPTURE_STOPPED)?.({ sender: webContents }, 7, outcome !== 'failed');
  await stopped;
  // A failed drain also force-stops the renderer's capture before aborting.
  expect(events).toEqual(outcome === 'superseded' ? ['drain', 'audio']
    : outcome === 'drained' ? ['drain', 'audio', 'stop'] : ['drain', 'audio', 'forced stop', 'abort']);
  capture.close();
});
}

test.each(['draining', 'finalizing', 'delivering', 'idle'] as const)('T20 the overlay dismisses only an idle session (%s)', phase => {
  const shell = recordingShell();
  shell.context.session = sessionIn(phase);
  shell.run("scheduleOverlayDismiss(0, 'quick', 'error')");
  shell.expireTimers();
  shell.expireTimers();
  expect(shell.states()).toEqual(phase === 'idle' ? ['idle'] : []);
  expect(shell.hidden).toEqual(phase === 'idle' ? [0] : []);
});

test('T20 a dictation that begins during the exit animation keeps the overlay', () => {
  const shell = recordingShell();
  shell.run("scheduleOverlayDismiss(0, 'quick', 'success')");
  shell.expireTimers();
  shell.context.session = sessionIn('draining');
  shell.expireTimers();
  expect(shell.hidden).toEqual([]);
});

// Everything a rejected start must leave alone.
function startSnapshot(shell: ReturnType<typeof recordingShell>) {
  const { transcriptionService, overlaySessionGeneration, latestTranscription } = shell.context;
  return { transcriptionService, overlaySessionGeneration, latestTranscription, frames: shell.frames.length, sessions: shell.sessions.length };
}

test('T23 a failed session stays busy until its socket closes', async () => {
  const server = await speechServer(() => {});
  let practiceStarts = 0;
  const practice = { start: () => { practiceStarts++; return true; }, fail: () => {} };
  const shell = recordingShell({ url: server.url, globals: { practice } });
  try {
    shell.run('setupMainWindowHandlers()');
    const starting = shell.run("startRecording('normal', 'quick')");
    await waitFor(() => server.received.includes('start'), 'the start frame');
    await shell.run('stopRecording()');
    await starting;
    expect(shell.phase()).toBe('failed');
    shell.context.latestTranscription = { type: 'final', text: 'synthetic' };
    const before = startSnapshot(shell);

    expect(shell.hotkeys.onHoldStart!()).toBeFalse();
    expect(shell.run('toggleLongRecording()')).toBeFalse();
    expect(shell.warnings.map(warning => warning.code)).toEqual(['recording_busy', 'recording_busy']);
    const labStart = shell.handlers.get(IPC_CHANNELS.RECORDING_START)!;
    await expect(labStart({ sender: { id: 2 } }) as Promise<unknown>).rejects.toThrow('stopping');
    await shell.run("startRecording('normal', 'quick', undefined, undefined, undefined, practice)");
    expect(practiceStarts).toBe(0);
    expect(startSnapshot(shell)).toEqual(before);

    server.sockets[0]!.close();
    await shell.reaches('idle');
    const next = shell.run("startRecording('normal', 'quick')");
    await waitFor(() => server.received.filter(type => type === 'start').length === 2, 'the next start frame');
    expect(shell.sessions).toHaveLength(2);
    await shell.run('stopRecording()');
    await next;
  } finally {
    server.close();
  }
});

test('T23 a start the session refuses touches no handle', async () => {
  const refuseStart: typeof transition = (session, event, options) => event.type === 'START'
    ? { session, effects: [{ type: 'ignored', event: 'START', phase: session.phase }] }
    : transition(session, event, options);
  const shell = recordingShell({ globals: { transition: refuseStart } });
  shell.context.latestTranscription = { type: 'final', text: 'synthetic' };
  const before = startSnapshot(shell);
  await shell.run("startRecording('normal', 'quick')");
  expect(startSnapshot(shell)).toEqual(before);
});

test('an event raised by an effect waits for the rest of that transition', () => {
  const shell = recordingShell();
  const events: string[] = [];
  shell.context.session = sessionIn('recording');
  shell.context.transcriptionService = { abort: () => events.push('abort') };
  // Closing capture reports the socket closed before the abort has been issued.
  shell.context.captureSession = { close: () => shell.run("dispatch({ type: 'CLOSED', sessionId: 1 })") };
  shell.run("dispatch({ type: 'FAIL', cause: 'server', sessionId: 1 })");
  expect(events).toEqual(['abort']);
  expect(shell.phase()).toBe('idle');
});
