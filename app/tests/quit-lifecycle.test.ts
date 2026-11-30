import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { recordingDelivery } from '../src/main/services/delivery-status.js';

function probe() {
  // Exercise the actual listener, with only Electron and the clock controlled.
  const source = ts.createSourceFile('main.ts', readFileSync(new URL('../src/main/windows/main.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const statements = source.statements.filter(node => {
    const text = node.getText(source);
    return /^(let (isQuitting|quitFlushPending|mainWindowForQuit)\b|const QUIT_FLUSH_TIMEOUT_MS\b|app\.on\('before-quit'|export function showMainWindow\b)/.test(text);
  });
  const script = ts.transpileModule(statements.map(node => node.getText(source)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  let listener: (event: { preventDefault: () => void }) => void = () => { throw new Error('Missing actual listener'); };
  let quitCount = 0;
  let shown = 0;
  let attempts = 0;
  let pasteSuspended = false;
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let nextTimer = 0;
  let acknowledge: () => Promise<void> = () => new Promise(() => {});
  const window = {
    isDestroyed: () => false, isMinimized: () => false,
    show: () => { shown++; }, focus: () => {},
    webContents: { isDestroyed: () => false, executeJavaScript: () => { attempts++; return acknowledge(); } },
  };
  const context = {
    exports: {} as { setWindow: (window: unknown) => void; pending: () => boolean }, console: { error: () => {} },
    app: { on: (_: string, callback: typeof listener) => { listener = callback; }, quit: () => { quitCount++; } },
    suspendClipboardPaste: () => { pasteSuspended = true; },
    resumeClipboardPaste: () => { pasteSuspended = false; },
    setTimeout: (callback: () => void, delay: number) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id: number) => timers.delete(id),
  };
  runInNewContext(script + '\nexports.setWindow = value => { mainWindowForQuit = value; }; exports.pending = () => quitFlushPending;', context);
  context.exports.setWindow(window);
  return {
    fire: () => { let prevented = false; listener({ preventDefault: () => { prevented = true; } }); return prevented; },
    setAck: (callback: () => Promise<void>) => { acknowledge = callback; },
    pending: context.exports.pending,
    pasteSuspended: () => pasteSuspended,
    noWindow: () => context.exports.setWindow(null),
    timers, window,
    counts: () => ({ quitCount, shown, attempts }),
    expire: () => { for (const [id, timer] of [...timers]) { timers.delete(id); timer.callback(); } },
  };
}
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

test('quit timeout keeps deletion owner open; retry ignores the expired acknowledgement', async () => {
  const p = probe();
  let late!: () => void;
  p.setAck(() => new Promise(resolve => { late = resolve; }));
  expect(p.fire()).toBeTrue();
  expect(p.pasteSuspended()).toBeTrue();
  p.fire();
  await settle();
  expect(p.counts().attempts).toBe(1);
  expect(p.timers.size).toBe(1);
  expect([...p.timers.values()][0]!.delay).toBe(10_000);
  p.expire();
  await settle();
  expect(p.pending()).toBeFalse();
  expect(p.pasteSuspended()).toBeFalse();
  expect(p.counts()).toEqual({ quitCount: 0, shown: 1, attempts: 1 });
  let retry!: () => void;
  p.setAck(() => new Promise(resolve => { retry = resolve; }));
  p.fire();
  await settle();
  late();
  await settle();
  expect(p.counts().quitCount).toBe(0);
  expect(p.pending()).toBeTrue();
  retry();
  await settle();
  expect(p.counts().quitCount).toBe(1);
  expect(p.pasteSuspended()).toBeTrue();
  expect(p.timers.size).toBe(0);
});

test('rejected quit flush permits retry; success clears its deadline', async () => {
  const p = probe();
  p.setAck(() => Promise.reject(new Error('synthetic rejected flush')));
  p.fire();
  await settle();
  expect(p.pending()).toBeFalse();
  expect(p.pasteSuspended()).toBeFalse();
  expect(p.counts().quitCount).toBe(0);
  expect(p.counts().shown).toBe(1);
  expect(p.timers.size).toBe(0);
  p.setAck(() => Promise.resolve());
  p.fire();
  await settle();
  expect(p.counts().quitCount).toBe(1);
  expect(p.timers.size).toBe(0);
});

test('no renderer or a destroyed window does not block ordinary quit', () => {
  const missing = probe();
  missing.noWindow();
  expect(missing.fire()).toBeFalse();
  const destroyed = probe();
  destroyed.window.isDestroyed = () => true;
  expect(destroyed.fire()).toBeFalse();
});

function probeMainShutdown(cleanup: () => Promise<unknown>, overrides: Record<string, unknown> = {}) {
  const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const listener = source.statements.find(node => node.getText(source).startsWith("app.on('will-quit'"));
  const script = ts.transpileModule(listener!.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const events: string[] = [];
  let quit!: (event: { preventDefault: () => void }) => Promise<void>;
  const context = {
    app: { on: (_: string, handler: typeof quit) => { quit = handler; }, exit: () => events.push('exit') },
    suspendClipboardPaste: () => events.push('helper'),
    quitCleanupStarted: false,
    captureSession: { close: () => events.push('capture') },
    transcriptionService: {
      stop: () => events.push('stop'),
      abort: () => { events.push(context.transcriptionService === null ? 'abort detached' : 'abort attached'); },
    },
    historyService: { close: () => events.push('history') },
    serverManager: { cleanup: async () => { events.push('server'); await cleanup(); } },
    log: { error: () => events.push('error') },
    ...overrides,
  };
  runInNewContext(script, context);
  return { events, fire: () => quit({ preventDefault: () => events.push('preventDefault') }) };
}

test('main abandons unfinished transcription before closing History and stopping the server', async () => {
  let finishCleanup!: () => void;
  const p = probeMainShutdown(() => new Promise(resolve => { finishCleanup = resolve; }));
  const quitting = p.fire();
  expect(p.events).toEqual(['preventDefault', 'helper', 'capture', 'abort detached', 'history', 'server']);
  await p.fire();
  finishCleanup();
  await quitting;
  expect(p.events.slice(6)).toEqual(['preventDefault', 'exit']);
});

test('main exits if server cleanup rejects', async () => {
  const p = probeMainShutdown(() => Promise.reject(new Error('synthetic cleanup failure')));
  await p.fire();
  expect(p.events.slice(-3)).toEqual(['server', 'error', 'exit']);
});

test('a failing early quit step still closes History and stops the server', async () => {
  const p = probeMainShutdown(async () => {}, {
    suspendClipboardPaste: () => { throw new Error('synthetic helper failure'); },
  });
  await p.fire();
  expect(p.events).toEqual(['preventDefault', 'error', 'capture', 'abort detached', 'history', 'server', 'exit']);
});

test('a failed transcription abort still closes History and stops the server', async () => {
  const p = probeMainShutdown(async () => {}, {
    transcriptionService: { abort: () => { throw new Error('synthetic abort failure'); } },
  });
  await p.fire();
  expect(p.events).toEqual(['preventDefault', 'helper', 'capture', 'error', 'history', 'server', 'exit']);
});

function recordingListener(name: 'onFinal' | 'onClose'): string {
  const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const startRecording = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'startRecording');
  if (!startRecording || !ts.isFunctionDeclaration(startRecording)) throw new Error('Missing startRecording');
  const listener = startRecording.body!.statements.find(node => node.getText(source).startsWith(`service.${name}(`));
  return ts.transpileModule(listener!.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

test.each([false, true])('the Quick close hands off to Long only outside quit cleanup (quitting=%p)', quitCleanupStarted => {
  let close!: () => void;
  const service = { onClose: (handler: () => void) => { close = handler; } };
  const starts: unknown[][] = [];
  const context = {
    service, transcriptionService: service, quitCleanupStarted,
    perfTraceManager: { completeTrace: () => {} }, serviceTraceId: undefined, recordingPerfTraceId: undefined,
    startLongAfterStop: { hotkeyAt: 9, pasteTarget: null },
    recordingSessionMode: 'quick', recordingTerminalOverride: null, recordingSource: 'normal',
    currentRecordingState: { state: 'processing' }, updateRecordingState: () => {},
    serviceCapture: null, captureSession: null, overlayWindow: null, sessionGeneration: 1,
    latestTranscription: null, latestStatus: null, isRecording: false, isStopping: true,
    scheduleOverlayDismiss: () => {}, startRecording: (...args: unknown[]) => { starts.push(args); },
  };
  runInNewContext(recordingListener('onClose'), context);
  close();
  expect(starts).toEqual(quitCleanupStarted ? [] : [['normal', 'long', 9, undefined, null]]);
  expect(context.startLongAfterStop).toBeNull();
});

test('an accepted final still reaches the History pipeline if the overlay has closed', async () => {
  const frame = { text: 'synthetic final' };
  const history = {};
  const calls: unknown[] = [];
  let receiveFinal!: (value: typeof frame) => Promise<string>;
  const service = { onFinal: (handler: typeof receiveFinal) => { receiveFinal = handler; } };
  runInNewContext(recordingListener('onFinal'), {
    source: 'normal', service, transcriptionService: service, recordingTerminalOverride: null,
    serviceCapture: null, captureSession: null, isRecording: false, isStopping: true,
    currentRecordingState: { state: 'processing' }, serviceSessionMode: 'quick', sessionGeneration: 1,
    overlayWindow: {
      isDestroyed: () => true,
      get webContents() { throw new Error('Object has been destroyed'); },
    },
    perfTraceManager: { server: () => {}, completeTrace: () => {} }, serviceTraceId: undefined,
    getSettings: () => ({}), autoPaste: false, pasteTarget: null, historyService: history,
    sessionDelivery: 'copy_only', finalDelivery: () => 'history_only', recordingDelivery,
    processFinalTranscription: async (received: unknown, _settings: unknown, store: unknown) => {
      calls.push(received, store);
      return { delivery: { kind: 'saved' } };
    },
  });
  expect(await receiveFinal(frame)).toBe('saved');
  expect(calls).toEqual([frame, history]);
});
