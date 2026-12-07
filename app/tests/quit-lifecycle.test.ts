import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { recordingDelivery } from '../src/main/services/delivery-status.js';
import { IPC_CHANNELS } from '../src/shared/constants.js';
import { applyDataReset, clearGpuPackData, createResetRelaunchArgument, gpuPackStorageRoot, isResetRelaunchArgument, prepareDataReset } from '../src/main/data-reset.js';
import { createDiagnosticLogTransport, ensureDiagnosticLogDirectory } from '../src/main/services/diagnostic-logs.js';
import { mainFunctions, recordingGlobals, sessionIn } from './support/recording-shell.js';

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
  const script = mainFunctions('dispatch') + ts.transpileModule(listener!.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const events: string[] = [];
  let quit!: (event: { preventDefault: () => void }) => Promise<void>;
  const context = {
    app: { on: (_: string, handler: typeof quit) => { quit = handler; }, exit: () => events.push('exit') },
    suspendClipboardPaste: () => events.push('helper'),
    ...recordingGlobals(),
    quitCleanupStarted: false,
    dataResetRequested: null,
    dialog: { showErrorBox: () => events.push('reset error') },
    relaunchForDataReset: async () => { events.push('reset and relaunch'); },
    captureSession: { close: () => events.push('capture') },
    transcriptionService: {
      stop: () => events.push('stop'),
      abort: () => { events.push(context.transcriptionService === null ? 'abort detached' : 'abort attached'); },
    },
    historyService: { close: () => events.push('history') },
    serverManager: { cleanup: async () => { events.push('server'); return await cleanup(); } },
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

test('the reset relaunch is scheduled only after successful managed server cleanup', async () => {
  const cleanup = Promise.withResolvers<boolean>();
  const p = probeMainShutdown(() => cleanup.promise, { dataResetRequested: [] });
  const quitting = p.fire();
  expect(p.events).toEqual(['preventDefault', 'helper', 'capture', 'abort detached', 'history', 'server']);
  cleanup.resolve(true);
  await quitting;
  expect(p.events.slice(-3)).toEqual(['server', 'reset and relaunch', 'exit']);

});

test.each([false, undefined])('a refused reset exits after a cleanup result of %p', async (unconfirmed) => {
  const failed = probeMainShutdown(async () => unconfirmed, { dataResetRequested: [] });
  await failed.fire();
  expect(failed.events.slice(-3)).toEqual(['server', 'reset error', 'exit']);
});

test.each(['cancel', 'confirm', 'relative-cache'] as const)('the main-process reset flow applies %s safely', async (outcome) => {
  const choice = outcome === 'cancel' ? 0 : 1;
  const accepted = outcome === 'confirm';
  const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const statements = source.statements.filter(node =>
    (ts.isFunctionDeclaration(node) && ['dispatch', 'setupMainWindowHandlers', 'requestDataReset', 'relaunchForDataReset'].includes(node.name?.text ?? '')) ||
    node.getText(source).startsWith("app.on('will-quit'"));
  const script = ts.transpileModule(statements.map(node => node.getText(source)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mainFrame = {};
  const sender = { id: 42, mainFrame };
  const mainWindow = { isDestroyed: () => false, webContents: sender };
  type Invoke = (event: { sender: typeof sender; senderFrame: object }, extra: unknown) => Promise<boolean>;
  const handlers = new Map<string, Invoke>();
  const confirmations: { defaultId: number; cancelId: number; buttons: string[] }[] = [];
  const response = Promise.withResolvers<{ response: number }>();
  const appData = mkdtempSync(path.join(tmpdir(), 'eve-reset-confirmation-'));
  const profile = path.join(appData, 'Eve');
  const env = { HF_HOME: outcome === 'relative-cache' ? 'shared-hf' : path.join(appData, 'shared-hf') };
  const gpuRoot = gpuPackStorageRoot(appData, undefined);
  const gpuFile = path.join(gpuRoot, 'synthetic-pack');
  const relaunches: string[][] = [];
  const cleanupIntents: boolean[] = [];
  const quitSteps: string[] = [];
  const resetErrors: string[] = [];
  const openedPaths: string[] = [];
  let willQuit!: (event: { preventDefault: () => void }) => Promise<void>;
  try {
    mkdirSync(profile);
    mkdirSync(gpuRoot);
    writeFileSync(gpuFile, 'synthetic');
    writeFileSync(path.join(profile, 'settings.json'), 'synthetic');
    createDiagnosticLogTransport(profile, () => true)({
      timestamp: new Date(), context: 'App', message: 'Eve starting', level: 'info',
    });
    runInNewContext(script + '\nsetupMainWindowHandlers();', {
      IPC_CHANNELS,
      ...recordingGlobals(),
      app: {
        isPackaged: true, getPath: (name: string) => name === 'userData' ? profile : appData,
        on: (_: string, handler: typeof willQuit) => { willQuit = handler; },
        relaunch: ({ args }: { args: string[] }) => { relaunches.push(args); },
        exit: () => {},
      },
      ipcMain: { handle: (channel: string, fn: Invoke) => handlers.set(channel, fn) },
      mainWindow,
      ensureDiagnosticLogDirectory,
      shell: { openPath: async (target: string) => { openedPaths.push(target); return ''; } },
      dataResetDialogOpen: false, dataResetRequested: null, quitCleanupStarted: false,
      dialog: {
        showMessageBox: (parent: unknown, options: typeof confirmations[number]) => {
          expect(parent).toBe(mainWindow);
          confirmations.push(options);
          return response.promise;
        },
        showErrorBox: (_title: string, message: string) => { resetErrors.push(message); },
      },
      cancelPendingClipboardCopies: () => { quitSteps.push('cancel copies'); },
      quitForDataReset: () => { quitSteps.push('quit'); },
      serverManager: { cleanup: async ({ forDataReset }: { forDataReset: boolean }) => {
        cleanupIntents.push(forDataReset);
        return true;
      } },
      captureSession: null, transcriptionService: null, historyService: null,
      suspendClipboardPaste: () => {},
      log: { error: (_message: string, detail: { error: Error }) => { throw detail.error; } },
      path, process: { argv: [], env, platform: process.platform },
      createResetRelaunchArgument, isResetRelaunchArgument, prepareDataReset,
    });
    const invoke = handlers.get(IPC_CHANNELS.DELETE_ALL_EVE_DATA)!;
    expect(() => invoke({ sender, senderFrame: {} }, true)).toThrow('Unauthorized IPC sender');
    expect(confirmations).toHaveLength(0);
    const event = { sender, senderFrame: mainFrame };
    const openLogFolder = handlers.get(IPC_CHANNELS.OPEN_DIAGNOSTIC_LOG_FOLDER)!;
    const logDir = path.join(profile, 'logs');
    expect(readdirSync(logDir)).toEqual(['eve.log']);
    await expect(openLogFolder({ sender, senderFrame: {} }, true)).rejects.toThrow('Unauthorized IPC sender');
    await expect(openLogFolder({ sender: { ...sender, id: 43 }, senderFrame: mainFrame }, true)).rejects.toThrow('Unauthorized IPC sender');
    expect(openedPaths).toEqual([]);
    // Any extra renderer-supplied argument is ignored.
    expect(await openLogFolder(event, gpuFile)).toBeTrue();
    expect(openedPaths).toEqual([logDir]);
    const answer = invoke(event, choice === 0);
    expect(await invoke(event, true)).toBeFalse();
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]?.buttons[confirmations[0].defaultId]).toBe('Cancel');
    expect(confirmations[0]?.cancelId).toBe(confirmations[0]?.defaultId);
    response.resolve({ response: choice });
    expect(await answer).toBe(accepted);
    if (accepted) expect(await openLogFolder(event, true)).toBeFalse();

    // An ordinary quit after Cancel or refusal must still leave the profile untouched.
    expect(quitSteps).toEqual(accepted ? ['cancel copies', 'quit'] : []);
    await willQuit({ preventDefault: () => {} });
    expect(relaunches).toHaveLength(accepted ? 1 : 0);
    expect(existsSync(gpuFile)).toBeTrue();
    if (!accepted) {
      expect(readdirSync(profile).sort()).toEqual(['gpu-packs', 'logs', 'settings.json']);
      expect(await applyDataReset(appData, [], async () => [])).toBeNull();
    } else {
      expect(await applyDataReset(appData, relaunches[0]!, async sharedPaths => {
        expect(readdirSync(profile).some(name => name.startsWith('.delete-all-data-'))).toBeTrue();
        expect(await clearGpuPackData(appData, env, async () => { unlinkSync(gpuFile); return true; }, sharedPaths)).toBeTrue();
        return [];
      })).toEqual([]);
      expect(readdirSync(gpuRoot)).toEqual([]);
      expect(readdirSync(profile)).toEqual(['gpu-packs']);
      expect(existsSync(logDir)).toBeFalse();
    }
    expect(cleanupIntents).toEqual([accepted]);
    if (outcome === 'relative-cache') expect(resetErrors[0]).toContain('absolute and accessible');
    else expect(resetErrors).toEqual([]);
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});

test('Settings permits retry after cancellation or an IPC error and blocks repeats after confirmation', async () => {
  const markup = readFileSync(new URL('../src/renderer/app/views/settings/AppSettings.svelte', import.meta.url), 'utf8');
  const script = markup.slice(markup.indexOf('>') + 1, markup.indexOf('</script>'));
  const source = ts.createSourceFile('AppSettings.svelte.ts', script, ts.ScriptTarget.Latest, true);
  const action = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'deleteAllEveData');
  const { outputText } = ts.transpileModule(action!.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  let requests = 0;
  const errors: string[] = [];
  const click: () => Promise<void> = runInNewContext(outputText + '\ndeleteAllEveData;', {
    dataResetPending: false,
    toast: (message: string) => { errors.push(message); },
    window: { murmurMain: { deleteAllEveData: async () => {
      requests += 1;
      if (requests === 1) return false;
      if (requests === 2) throw new Error('Synthetic IPC error');
      return true;
    } } },
  });
  await click();
  await click();
  await click();
  await click();
  expect(requests).toBe(3);
  expect(errors).toEqual(['Eve could not start the data reset']);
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
  return mainFunctions('dispatch') + ts.transpileModule(listener!.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function queuedLongClose() {
  let close!: () => void;
  const service = { onClose: (handler: () => void) => { close = handler; } };
  const starts: unknown[][] = [];
  const context = {
    service, transcriptionService: service,
    ...recordingGlobals(),
    session: sessionIn('finalizing', { queued: { hotkeyAt: 9, pasteTarget: null, practice: null } }),
    perfTraceManager: { completeTrace: () => {} }, recordingPerfTraceId: undefined,
    updateRecordingState: () => {}, sendOverlayRecordingState: () => {},
    captureSession: null, overlayWindow: null, sessionGeneration: 1,
    latestTranscription: null, log: { debug: () => {} },
    scheduleOverlayDismiss: () => {}, startRecording: (...args: unknown[]) => { starts.push(args); },
  };
  runInNewContext(recordingListener('onClose'), context);
  return { context, starts, close: () => close() };
}

test.each([false, true])('the Quick close hands off to Long only outside quit cleanup (quitting=%p)', quitting => {
  const p = queuedLongClose();
  if (quitting) runInNewContext('dispatch({ type: "QUIT" })', p.context);
  p.close();
  expect(p.starts).toEqual(quitting ? [] : [['normal', 'long', 9, undefined, null, null]]);
  expect(p.context.session.queuedLong).toBeNull();
});

test('a quitting session absorbs the close even with a Long still queued', () => {
  const p = queuedLongClose();
  p.context.session = { ...p.context.session, phase: 'quitting' };
  p.close();
  expect(p.starts).toEqual([]);
});

test('an accepted final still reaches the History pipeline if the overlay has closed', async () => {
  const frame = { text: 'synthetic final' };
  const history = {};
  const calls: unknown[] = [];
  let receiveFinal!: (value: typeof frame) => Promise<string>;
  const service = { onFinal: (handler: typeof receiveFinal) => { receiveFinal = handler; } };
  runInNewContext(recordingListener('onFinal'), {
    source: 'normal', practice: null, service, transcriptionService: service,
    ...recordingGlobals(), session: sessionIn('finalizing'),
    captureSession: null, sendOverlayRecordingState: () => {},
    serviceSessionMode: 'quick', sessionGeneration: 1,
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
