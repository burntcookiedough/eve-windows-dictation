import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GpuPackManager, RuntimeLease, ValidatedGpuRuntime } from '../src/main/services/gpu-pack-manager.js';
import type { HealthState } from '../src/main/services/server-health.js';
import type { ServerManagerDeps } from '../src/main/services/server-manager.js';

const userDataDir = mkdtempSync(join(tmpdir(), 'eve-server-manager-gpu-retry-'));
afterAll(() => rmSync(userDataDir, { recursive: true, force: true }));

mock.module('electron', () => ({
  app: { getPath: () => userDataDir, getVersion: () => '0.9.0-beta.6', isPackaged: true },
  BrowserWindow: class {},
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
  constructor(readonly pid: number, private readonly onKill: () => void) {
    super();
  }
  kill = (signal?: NodeJS.Signals | number) => {
    this.onKill();
    this.emit('exit', 0, signal);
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
function scriptedManager(gpuOutcomes: Array<'ready' | 'cuda_dll_missing'>, { stuckCpu = false } = {}) {
  const alive = new Set<number>();
  const launches: Array<{ pid: number; port: number; gpu: boolean; outcome: 'ready' | 'cuda_dll_missing' }> = [];
  const launchOn = (port: number) => launches.find((launch) => launch.port === port)!;
  globalThis.fetch = (async () => {
    throw new Error('shutdown refused');
  }) as unknown as typeof fetch;

  const deps: ServerManagerDeps = {
    isPackaged: true,
    appVersion: VERSION,
    healthPollIntervalMs: 60_000,
    isProcessAlive: (pid) => alive.has(pid),
    isOwnedServerProcess: async () => true,
    readPidFile: () => null,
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
      return new MockChildProcess(pid, () => { if (!stuck) alive.delete(pid); }) as unknown;
    }) as ServerManagerDeps['spawn'],
    waitForPidFile: async () => {
      const launch = launches[launches.length - 1];
      return { pid: launch.pid, port: launch.port, startedAt: Date.now() };
    },
    waitForHealth: async (port) => health(launchOn(port).gpu, launchOn(port).outcome),
    getHealthState: async (port) => health(launchOn(port).gpu, launchOn(port).outcome),
  };
  const manager = new ServerManager(gpuPackStub(), deps);
  managers.push(manager);
  const fallbackWarnings = () => (manager.getState().diagnostics?.warnings ?? [])
    .filter((warning) => warning.code === 'cuda_dll_missing');
  return { manager, devices: () => launches.map((launch) => (launch.gpu ? 'gpu' : 'cpu')), fallbackWarnings };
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

  test('a restart whose stop fails keeps the CPU fallback for the next server', async () => {
    // A spare GPU outcome lets a wrongly cleared fallback show up as a GPU launch.
    const { manager, devices, fallbackWarnings } = scriptedManager(['cuda_dll_missing', 'ready'], { stuckCpu: true });
    await manager.start();
    expect(devices()).toEqual(['gpu', 'cpu']);

    await manager.restart();
    expect(devices()).toEqual(['gpu', 'cpu', 'cpu']);
    expect(manager.getState().runtime?.effective_device).toBe('cpu');
    expect(fallbackWarnings()).toHaveLength(1);
  });

  test('an engine change retries GPU after a CPU fallback, but a CPU choice or another setting does not', async () => {
    // A spare GPU outcome lets an unwanted restart show up as a launch.
    const { manager, devices } = scriptedManager(['cuda_dll_missing', 'ready', 'ready']);
    await manager.start();
    expect(devices()).toEqual(['gpu', 'cpu']);

    await manager.retryGpuAfterEngineChange({ whisper_language: 'en' });
    await manager.retryGpuAfterEngineChange({ whisper_device: 'cpu', whisper_model: 'small' });
    expect(devices()).toEqual(['gpu', 'cpu']);

    await manager.retryGpuAfterEngineChange({ whisper_model: 'large-v3-turbo' });
    expect(devices()).toEqual(['gpu', 'cpu', 'gpu']);
    expect(manager.getState().runtime?.effective_device).toBe('cuda');

    // Already on GPU: the settings change needs no restart.
    await manager.retryGpuAfterEngineChange({ whisper_device: 'cuda' });
    expect(devices()).toEqual(['gpu', 'cpu', 'gpu']);
  });
});
