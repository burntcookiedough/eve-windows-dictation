import { afterAll, afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GpuPackManager, RuntimeLease, ValidatedGpuRuntime } from '../src/main/services/gpu-pack-manager.js';
import type { HealthState } from '../src/main/services/server-health.js';
import type { ServerManagerDeps } from '../src/main/services/server-manager.js';
import type { ServerStatePayload } from '../src/shared/types.js';
import { IPC_CHANNELS } from '../src/shared/constants';
import { recordingShell, syntheticFinalFrame, waitFor, type ObservedSession } from './support/recording-shell';

const userDataDir = mkdtempSync(join(tmpdir(), 'eve-server-manager-gpu-retry-'));
afterAll(() => rmSync(userDataDir, { recursive: true, force: true }));

mock.module('electron', () => ({
  app: { getPath: () => userDataDir, getVersion: () => '0.9.0-beta.6', isPackaged: true },
  BrowserWindow: class {},
  clipboard: { writeText: () => { throw new Error('Unexpected Electron clipboard call'); } },
  ClipboardItem: class {},
}));

const { ServerManager } = await import('../src/main/services/server-manager.js');

const VERSION = '0.9.0-beta.6';
const PACK_ID = 'pack-retry';
const originalFetch = globalThis.fetch;
const managers: Array<InstanceType<typeof ServerManager>> = [];

afterEach(() => {
  for (const manager of managers.splice(0)) {
    (manager as unknown as { stopHealthPolling: () => void }).stopHealthPolling();
  }
  globalThis.fetch = originalFetch;
});

class MockChildProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  constructor(readonly pid: number, private readonly onKill: () => boolean) {
    super();
  }
  kill = (signal?: NodeJS.Signals | number) => {
    if (this.onKill()) this.emit('exit', 0, signal);
    return true;
  };
}

function gpuPackStub(): GpuPackManager {
  const runtime: ValidatedGpuRuntime = { packId: PACK_ID, directory: 'C:/mock-gpu-pack', ctranslate2BuildId: 'ct2-4.6.3' };
  return {
    getState: async () => ({ status: 'ready', packId: PACK_ID, restartRequired: false }),
    install: async () => ({ status: 'ready', packId: PACK_ID, restartRequired: false }),
    repair: async () => ({ status: 'ready', packId: PACK_ID, restartRequired: false }),
    remove: async () => ({ status: 'missing', packId: PACK_ID, downloadBytes: 0 }),
    getValidatedRuntime: async () => runtime,
    acquireRuntime: async (): Promise<RuntimeLease> => ({
      runtime,
      bindServerPid: async () => {},
      release: async () => {},
    }),
    onStateChange: () => () => {},
  };
}

function health(gpu: boolean, outcome: 'ready' | 'cuda_dll_missing'): HealthState {
  return {
    healthy: true,
    version: VERSION,
    runtime: {
      app_build: VERSION,
      server_build: VERSION,
      pack_id: gpu ? PACK_ID : null,
      effective_device: !gpu ? 'cpu' : outcome === 'ready' ? 'cuda' : null,
    },
    engineStatus: outcome === 'ready'
      ? { current: 'whisper', status: 'ready' }
      : { current: 'whisper', status: 'error', error_code: 'cuda_dll_missing', message: 'CUDA runtime DLLs are missing.' },
  };
}

/**
 * A packaged manager whose GPU launches fail or succeed in the scripted order.
 * CPU launches always become ready. With `stuckCpu`, the first CPU server
 * ignores every stop signal.
 */
function scriptedManager(
  gpuOutcomes: Array<'ready' | 'cuda_dll_missing'>,
  { stuckCpu = false, persistPidFile = false, pollMs = 60_000 } = {},
) {
  const alive = new Set<number>();
  const launches: Array<{ pid: number; port: number; gpu: boolean; outcome: 'ready' | 'cuda_dll_missing' }> = [];
  const launchOn = (port: number) => launches.find((launch) => launch.port === port)!;
  const states: ServerStatePayload[] = [];
  const controls = {
    settings: () => '{"whisper_device":"auto"}',
    onSettingsRead: (_path: string) => {},
    onShutdown: async (_gpu: boolean) => {},
    afterSpawn: async (_gpu: boolean) => {},
    launchHealth: (initial: HealthState) => initial,
    polledHealth: (initial: HealthState) => initial,
  };
  let pidReads = 0;
  globalThis.fetch = (async () => {
    await controls.onShutdown(launches.at(-1)!.gpu);
    throw new Error('shutdown refused');
  }) as unknown as typeof fetch;

  const deps: ServerManagerDeps = {
    isPackaged: true,
    appVersion: VERSION,
    healthPollIntervalMs: pollMs,
    isProcessAlive: (pid) => alive.has(pid),
    isOwnedServerProcess: async () => true,
    readPidFile: () => {
      pidReads++;
      const cpu = persistPidFile && launches.find((launch) => !launch.gpu && alive.has(launch.pid));
      return cpu ? { pid: cpu.pid, port: cpu.port, startedAt: Date.now() } : null;
    },
    readPersistedSettings: (path) => {
      controls.onSettingsRead(path);
      return controls.settings();
    },
    waitForProcessExit: async (pid) => !alive.has(pid),
    getServerCommand: (gpuRuntime) => ({
      command: 'python.exe',
      args: ['main.py'],
      cwd: 'C:/mock-server',
      env: gpuRuntime ? { MURMUR_GPU_RUNTIME_DIR: gpuRuntime.directory, MURMUR_GPU_PACK_ID: gpuRuntime.packId } : {},
      directRuntimeProcess: true,
    }),
    spawn: ((_cmd: string, _args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
      const env = options?.env ?? {};
      const gpu = env.MURMUR_GPU_PACK_ID === PACK_ID;
      if (gpu !== (env.MURMUR_WHISPER_DEVICE === undefined)) throw new Error('GPU launch carries a CPU override');
      const pid = 41_000 + launches.length;
      const outcome = gpu ? gpuOutcomes.shift() : 'ready';
      if (!outcome) throw new Error('Unscripted GPU launch');
      const stuck = stuckCpu && !gpu && !launches.some((launch) => !launch.gpu);
      launches.push({ pid, port: 9_700 + launches.length, gpu, outcome });
      alive.add(pid);
      return new MockChildProcess(pid, () => !stuck && alive.delete(pid)) as unknown;
    }) as ServerManagerDeps['spawn'],
    waitForPidFile: async () => {
      const launch = launches[launches.length - 1];
      return { pid: launch.pid, port: launch.port, startedAt: Date.now() };
    },
    waitForHealth: async (port) => {
      await controls.afterSpawn(launchOn(port).gpu);
      return controls.launchHealth(health(launchOn(port).gpu, launchOn(port).outcome));
    },
    getHealthState: async (port) => controls.polledHealth(health(launchOn(port).gpu, launchOn(port).outcome)),
  };
  const manager = new ServerManager(gpuPackStub(), deps);
  manager.setMainWindow({
    isDestroyed: () => false,
    webContents: { send: (_channel: string, state: ServerStatePayload) => states.push(state) },
  } as never);
  managers.push(manager);
  const fallbackWarnings = () => (manager.getState().diagnostics?.warnings ?? [])
    .filter((warning) => warning.code === 'cuda_dll_missing');
  const episodeId = () => manager.getState().gpuFallbackEpisodeId!;
  const confirm = () => manager.retryGpuAfterEngineChange(episodeId());
  return { manager, devices: () => launches.map((launch) => (launch.gpu ? 'gpu' : 'cpu')),
    fallbackWarnings, controls, states, pidReads: () => pidReads, episodeId, confirm,
    loseProcess: () => alive.delete(launches.at(-1)!.pid) };
}

const settle = () => Bun.sleep(0);
function hold() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function dictationOn(
  manager: InstanceType<typeof ServerManager>,
  events: string[],
  processFinalTranscription: typeof import('../src/main/services/pipeline.js').processFinalTranscription,
) {
  const sessions: MockTranscription[] = [];
  class MockTranscription {
    final!: ObservedSession['final'];
    close!: ObservedSession['close'];
    recordingState!: (state: { state: string }) => void;
    constructor() { sessions.push(this); }
    onFinal(callback: ObservedSession['final']) { this.final = callback; }
    onClose(callback: ObservedSession['close']) { this.close = callback; }
    onRecordingState(callback: MockTranscription['recordingState']) { this.recordingState = callback; }
    onTranscription() {}
    onConnectionState() {}
    async connect() {}
    stop() {}
    abort() {}
  }
  const shell = recordingShell({
    globals: {
      app: { isPackaged: true }, serverManager: manager, TranscriptionService: MockTranscription,
      showTransientOverlayError: (code: string) => events.push(code),
      historyService: { save: () => events.push('save') },
      mainWindow: {
        isDestroyed: () => false,
        webContents: { id: 2, send: (channel: string) => {
          if (channel === IPC_CHANNELS.HISTORY_NEW_ENTRY) events.push('notify');
        } },
      },
      processFinalTranscription,
    },
  });
  manager.setSessionIdleCheck(() => shell.phase() === 'idle');
  return { shell, sessions };
}

describe('ServerManager GPU retry after a session CPU fallback (#420)', () => {
  test('an explicit restart after a CPU fallback retries GPU and clears the fallback notice', async () => {
    const { manager, devices, fallbackWarnings } = scriptedManager(['cuda_dll_missing', 'ready']);
    await manager.start();
    expect(devices()).toEqual(['gpu', 'cpu']);
    expect(manager.getState().runtime?.effective_device).toBe('cpu');
    expect(fallbackWarnings()).toHaveLength(1);

    await manager.restart();
    expect(devices()).toEqual(['gpu', 'cpu', 'gpu']);
    expect(manager.getState().status).toBe('running');
    expect(manager.getState().runtime?.effective_device).toBe('cuda');
    expect(fallbackWarnings()).toEqual([]);
  });

  test('a restart whose GPU retry fails again falls back to CPU once more and stops there', async () => {
    const { manager, devices, fallbackWarnings } = scriptedManager(['cuda_dll_missing', 'cuda_dll_missing']);
    await manager.start();
    await manager.restart();
    expect(devices()).toEqual(['gpu', 'cpu', 'gpu', 'cpu']);
    expect(manager.getState().status).toBe('running');
    expect(manager.getState().runtime?.effective_device).toBe('cpu');
    expect(fallbackWarnings()).toHaveLength(1);
  });

  test('a restart whose stop fails keeps the existing CPU fallback', async () => {
    const { manager, devices, fallbackWarnings } = scriptedManager(
      ['cuda_dll_missing', 'ready'], { stuckCpu: true, persistPidFile: true },
    );
    await manager.start();
    expect(devices()).toEqual(['gpu', 'cpu']);

    const kill = spyOn(process, 'kill').mockReturnValue(true);
    try {
      await manager.restart();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
    expect(devices()).toEqual(['gpu', 'cpu']);
    expect(manager.getState().runtime?.effective_device).toBe('cpu');
    expect(fallbackWarnings()).toHaveLength(1);
  });

  test.each(['auto', 'cuda', 'absent key', 'absent file'])('retries once using saved %s despite the effective CPU device', async (device) => {
    const { manager, devices, controls, states, confirm, episodeId } = scriptedManager(['cuda_dll_missing', 'ready']);
    await manager.start();
    const fallbackEpisode = episodeId();
    expect(fallbackEpisode).toBeString();
    expect(manager.getState().runtime?.effective_device).toBe('cpu');
    const checkedPaths: string[] = [];
    controls.onSettingsRead = (path) => checkedPaths.push(path);
    controls.settings = () => {
      if (device === 'absent file') throw Object.assign(new Error(), { code: 'ENOENT' });
      return device === 'absent key' ? '{}' : JSON.stringify({ whisper_device: device });
    };
    manager.setSessionIdleCheck(() => true);
    expect(confirm()).toBeUndefined();
    confirm();
    await waitFor(() => manager.getState().runtime?.effective_device === 'cuda', 'GPU retry');
    expect(devices()).toEqual(['gpu', 'cpu', 'gpu']);
    expect(checkedPaths).toEqual([join(userDataDir, 'server-settings.json')]);
    expect(states.filter(state => state.restartReason === 'gpu_retry').map(state => state.status))
      .toEqual(['stopping', 'stopped', 'stopped', 'starting', 'running']);
    expect(manager.getState().restartReason).toBeUndefined();
    manager.retryGpuAfterEngineChange(fallbackEpisode);
    await settle();
    expect(devices()).toEqual(['gpu', 'cpu', 'gpu']);
  });

  test.each([
    ['saved CPU', () => '{"whisper_device":"cpu"}'],
    ['invalid preference', () => '{"whisper_device":"gpu"}'],
    ['null preference', () => '{"whisper_device":null}'],
    ['invalid document', () => '[]'],
    ['malformed JSON', () => '{'],
    ['read failure', () => { throw Object.assign(new Error(), { code: 'EACCES' }); }],
  ] as const)('consumes a pending request for %s and makes no attempt', async (_name, settings) => {
    const { manager, devices, controls, confirm } = scriptedManager(['cuda_dll_missing', 'ready']);
    await manager.start();
    let idle = false;
    manager.setSessionIdleCheck(() => idle);
    confirm();
    await settle();
    controls.settings = settings;
    confirm(); // A later confirmation supersedes the pending request.
    idle = true;
    manager.notifySessionIdle();
    await settle();
    confirm(); // A model-only confirmation still honors saved CPU or invalid data.
    await settle();
    controls.settings = () => '{}';
    manager.notifySessionIdle();
    await settle();
    expect(devices()).toEqual(['gpu', 'cpu']);
  });

  test('fails closed until a session predicate exists and honors a wake received during coalescing', async () => {
    const { manager, devices, confirm } = scriptedManager(['cuda_dll_missing', 'ready']);
    await manager.start();
    confirm();
    await settle();
    expect(devices()).toEqual(['gpu', 'cpu']);
    let idle = false;
    manager.setSessionIdleCheck(() => {
      if (!idle) queueMicrotask(() => { idle = true; manager.notifySessionIdle(); });
      return idle;
    });
    manager.notifySessionIdle();
    await waitFor(() => manager.getState().runtime?.effective_device === 'cuda', 'coalesced retry wake');
  });

  test('waits through a health blip, pending preparation, and active download before retrying', async () => {
    const { manager, devices, controls, confirm } = scriptedManager(['cuda_dll_missing', 'ready'], { pollMs: 10 });
    await manager.start();
    controls.polledHealth = (initial) => ({ ...initial, healthy: false });
    await waitFor(() => manager.getState().status === 'error', 'health blip');
    manager.setSessionIdleCheck(() => true);
    confirm();
    controls.polledHealth = (initial) => ({
      ...initial, engineStatus: { current: 'whisper', status: 'ready', pending: { engine: 'whisper', status: 'loading' } },
    });
    await waitFor(() => Boolean(manager.getState().engineStatus?.pending), 'pending model');
    await settle();
    expect(devices()).toEqual(['gpu', 'cpu']);
    controls.polledHealth = (initial) => ({
      ...initial, modelDownload: { model: 'small', status: 'downloading', phase: 'downloading' },
    });
    await waitFor(() => manager.getState().modelDownload?.phase === 'downloading', 'active download');
    await settle();
    expect(devices()).toEqual(['gpu', 'cpu']);
    controls.polledHealth = (initial) => initial;
    await waitFor(() => manager.getState().runtime?.effective_device === 'cuda', 'healthy idle retry');
  });

  test('a retry can fall back once again, and rejects delayed confirmations from the old episode', async () => {
    const { manager, devices, controls, states, confirm, episodeId } = scriptedManager(
      ['cuda_dll_missing', 'cuda_dll_missing', 'ready'], { pollMs: 10 },
    );
    await manager.start();
    const firstEpisode = episodeId();
    controls.launchHealth = (initial) => initial.engineStatus?.error_code === 'cuda_dll_missing'
      ? { ...initial, engineStatus: { current: 'whisper', status: 'loading' } } : initial;
    manager.setSessionIdleCheck(() => true);
    confirm();
    await waitFor(() => manager.getState().status === 'running' && devices().length === 4, 'second CPU fallback');
    const transitional = states.findIndex(state => state.status === 'running' && state.engineStatus?.status === 'loading');
    expect(transitional).toBeGreaterThan(-1);
    expect(states[transitional + 1]).toMatchObject({ status: 'stopping', restartReason: 'gpu_retry' });
    expect(states[transitional]).toMatchObject({ restartReason: 'gpu_retry' });
    expect(episodeId()).not.toBe(firstEpisode);
    manager.retryGpuAfterEngineChange(firstEpisode);
    await settle();
    expect(devices()).toEqual(['gpu', 'cpu', 'gpu', 'cpu']);
    confirm();
    await waitFor(() => manager.getState().runtime?.effective_device === 'cuda', 'current episode retry');
  });

  test('a failed automatic stop keeps the fallback and repeated error marker without launching or adopting', async () => {
    const { manager, devices, states, confirm, episodeId, pidReads } = scriptedManager(['cuda_dll_missing', 'ready'], { stuckCpu: true });
    await manager.start();
    const firstEpisode = episodeId();
    const readsBeforeRetry = pidReads();
    manager.setSessionIdleCheck(() => true);
    confirm();
    await waitFor(() => manager.getState().status === 'error', 'stop failure');
    await settle();
    manager.setPasteReadiness('ready');
    expect(states.slice(-2).map(state => [state.status, state.restartReason, state.gpuFallbackEpisodeId]))
      .toEqual([['error', 'gpu_retry', firstEpisode], ['error', 'gpu_retry', firstEpisode]]);
    expect(pidReads()).toBe(readsBeforeRetry);
    expect(devices()).toEqual(['gpu', 'cpu']);
  });

  test.each(['explicit stop', 'process loss'])('%s invalidates the queued confirmation across Start', async (cause) => {
    const { manager, devices, confirm, episodeId, loseProcess } = scriptedManager(['cuda_dll_missing', 'ready'], { pollMs: 10 });
    await manager.start();
    const oldEpisode = episodeId();
    let idle = false;
    manager.setSessionIdleCheck(() => idle);
    confirm();
    await settle();
    if (cause === 'explicit stop') {
      await manager.stop();
    } else {
      loseProcess();
      await waitFor(() => manager.getState().status === 'error', 'process loss');
    }
    await manager.start();
    expect(episodeId()).not.toBe(oldEpisode);
    idle = true;
    manager.notifySessionIdle();
    manager.retryGpuAfterEngineChange(oldEpisode);
    await settle();
    expect(devices()).toEqual(['gpu', 'cpu', 'cpu']);
    confirm();
    await waitFor(() => manager.getState().runtime?.effective_device === 'cuda', 'fresh confirmation');
  });

  test.each(['queued', 'stopping', 'startup'])('cleanup during %s prevents later launches', async (phase) => {
    const { manager, devices, controls, confirm } = scriptedManager(['cuda_dll_missing', 'ready']);
    await manager.start();
    const reached = hold();
    const stage = hold();
    controls.onShutdown = async () => {
      if (phase === 'stopping' && manager.getState().restartReason === 'gpu_retry') {
        reached.release();
        await stage.promise;
      }
    };
    controls.afterSpawn = async (gpu) => {
      if (phase === 'startup' && gpu) {
        reached.release();
        await stage.promise;
      }
    };
    manager.setSessionIdleCheck(() => true);
    confirm();
    if (phase !== 'queued') await reached.promise;
    const cleanup = manager.cleanup();
    stage.release();
    expect(await cleanup).toBe(true);
    expect(manager.getState().status).toBe('stopped');
    expect(devices()).toEqual(phase === 'startup' ? ['gpu', 'cpu', 'gpu'] : ['gpu', 'cpu']);
  });

  if (process.env.EVE_TEST_GPU_RETRY_RECORDING_CHILD !== '1') {
    test('protects History and slow clipboard delivery across recording lifecycle orders', () => {
      // Other Bun test files replace the clipboard module for the whole process.
      const child = Bun.spawnSync([
        process.execPath, 'test', import.meta.path, '--test-name-pattern', 'protects History and slow clipboard delivery',
      ], {
        env: { ...process.env, EVE_TEST_GPU_RETRY_RECORDING_CHILD: '1' },
        timeout: 20_000,
        windowsHide: true,
      });
      const output = child.stderr.toString() + child.stdout.toString();
      if (child.exitCode !== 0) throw new Error(output);
      expect(output).toMatch(/\b3 pass\b/);
    }, 25_000);
    return;
  }

  test.each(['CLOSED first', 'DELIVERED first', 'queued Long'])('protects History and slow clipboard delivery (%s)', async (order) => {
    const { processFinalTranscription } = await import('../src/main/services/pipeline.js');
    const { pasteHelper } = await import('../src/main/services/paste-helper.js');
    const { manager, controls, confirm } = scriptedManager(['cuda_dll_missing', 'ready']);
    await manager.start();
    const events: string[] = [];
    const stop = hold();
    controls.onShutdown = async (gpu) => {
      if (!gpu) {
        events.push('shutdown');
        await stop.promise;
      }
    };
    const clipboard = hold();
    Object.defineProperty(pasteHelper, 'pasteWarmup', { value: undefined, configurable: true });
    const write = spyOn(pasteHelper, 'writeClipboard').mockImplementation(async () => {
      events.push('clipboard');
      await clipboard.promise;
      return { type: 'written', sequence: 42 };
    });
    const { shell, sessions } = dictationOn(manager, events, processFinalTranscription);
    try {
      await shell.run("startRecording('normal', 'quick')");
      expect(shell.phase()).toBe('recording');
      confirm();
      await settle();
      expect(events).toEqual([]);
      await shell.run(order === 'queued Long'
        ? "stopRecording(queueLongRecordingAfterStop(undefined, undefined, null))"
        : 'stopRecording()');
      const first = sessions[0]!;
      const final = first.final(syntheticFinalFrame);
      await waitFor(() => events.includes('clipboard'), 'mock clipboard write');
      expect(events).toEqual(['save', 'notify', 'clipboard']);
      if (order === 'CLOSED first') first.close();
      await settle();
      expect(events).toEqual(['save', 'notify', 'clipboard']);
      clipboard.release();
      await final;
      if (order !== 'CLOSED first') {
        await settle();
        expect(events).toEqual(['save', 'notify', 'clipboard']);
        first.close();
      }
      if (order === 'queued Long') {
        await shell.reaches('recording');
        expect(shell.context.session.mode).toBe('long');
        const long = sessions[1]!;
        long.recordingState({ state: 'error' });
        await settle();
        expect(shell.phase()).toBe('failed');
        expect(events).toEqual(['save', 'notify', 'clipboard']);
        long.close();
      }
      await waitFor(() => events.includes('shutdown'), 'shutdown after idle');
      expect(events).toEqual(['save', 'notify', 'clipboard', 'shutdown']);
      expect(manager.getState()).toMatchObject({ status: 'stopping', engineStatus: { status: 'ready' }, wsUrl: expect.any(String) });
      const sessionCount = sessions.length;
      await shell.run("startRecording('normal', 'quick')");
      expect(events.at(-1)).toBe('connecting');
      expect(sessions).toHaveLength(sessionCount);
    } finally {
      clipboard.release();
      write.mockRestore();
      Reflect.deleteProperty(pasteHelper, 'pasteWarmup');
      stop.release();
      await manager.cleanup();
    }
  });
});
