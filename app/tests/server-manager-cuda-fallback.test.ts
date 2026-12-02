import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GpuPackManager, RuntimeLease, ValidatedGpuRuntime } from '../src/main/services/gpu-pack-manager.js';
import type { HealthState } from '../src/main/services/server-health.js';
import type { ServerManagerDeps } from '../src/main/services/server-manager.js';

const userDataDir = mkdtempSync(join(tmpdir(), 'eve-server-manager-cuda-fallback-'));
afterAll(() => rmSync(userDataDir, { recursive: true, force: true }));

mock.module('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getVersion: () => '0.9.0-beta.3',
    isPackaged: true,
  },
  BrowserWindow: class {},
}));

const { ServerManager } = await import('../src/main/services/server-manager.js');
const { CPU_FALLBACK_MODEL, GPU_MODEL_READY_TIMEOUT_MS } = await import('../src/main/services/server-startup.js');

class MockChildProcess extends EventEmitter {
  pid: number;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  signals: Array<NodeJS.Signals | number | undefined> = [];
  onKill?: (signal: NodeJS.Signals | number | undefined) => void;

  constructor(pid: number, onKill?: (signal: NodeJS.Signals | number | undefined) => void) {
    super();
    this.pid = pid;
    this.onKill = onKill;
  }

  kill = (signal?: NodeJS.Signals | number) => {
    this.signals.push(signal);
    this.onKill?.(signal);
    return true;
  };
}

const originalFetch = globalThis.fetch;
const originalKill = process.kill;

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.kill = originalKill;
});

function stopPolling(manager: InstanceType<typeof ServerManager>): void {
  (manager as unknown as { stopHealthPolling: () => void }).stopHealthPolling();
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

function createGpuPackStub(packId = 'pack-gpu-123') {
  const runtime: ValidatedGpuRuntime = {
    packId,
    directory: 'C:/mock-gpu-pack',
    ctranslate2BuildId: 'ct2-4.6.3',
  };
  let acquireCount = 0;
  let releaseCount = 0;
  const boundPids: number[] = [];

  const manager: GpuPackManager = {
    getState: async () => ({ status: 'ready', packId, restartRequired: true }),
    install: async () => ({ status: 'ready', packId, restartRequired: true }),
    repair: async () => ({ status: 'ready', packId, restartRequired: true }),
    remove: async () => ({ status: 'missing', packId, downloadBytes: 0 }),
    getValidatedRuntime: async () => runtime,
    acquireRuntime: async (): Promise<RuntimeLease> => {
      acquireCount += 1;
      return {
        runtime,
        bindServerPid: async (pid: number) => {
          boundPids.push(pid);
        },
        release: async () => {
          releaseCount += 1;
        },
      };
    },
    onStateChange: () => () => {},
  };

  return {
    manager,
    runtime,
    stats: () => ({ acquireCount, releaseCount, boundPids }),
  };
}

describe('ServerManager GPU-to-CPU single-attempt fallback (#167)', () => {
  test('uses evidence-backed 15s model-readiness deadline and small CPU fallback model', () => {
    expect(GPU_MODEL_READY_TIMEOUT_MS).toBe(15_000);
    expect(CPU_FALLBACK_MODEL).toBe('small');
  });

  test('immediate GPU model-load error stops GPU server, restarts once CPU-only with small, keeps saved settings, and reports typed missing-DLL notice', async () => {
    const savedSettingsPath = join(userDataDir, 'server-settings.json');
    const savedSettingsContent = JSON.stringify({
      whisper_model: 'large-v3-turbo',
      whisper_device: 'cuda',
      whisper_compute_type: 'float16',
    });
    writeFileSync(savedSettingsPath, savedSettingsContent, 'utf-8');

    const gpuPack = createGpuPackStub('pack-dll-err');
    const alive = new Set<number>([31001, 31002]);
    const gpuChild = new MockChildProcess(31001, (sig) => {
      if (sig === 'SIGTERM' || sig === 'SIGKILL') {
        alive.delete(31001);
        gpuChild.emit('exit', 0, sig);
      }
    });
    const cpuChild = new MockChildProcess(31002);
    const spawnCalls: Array<{ gpuRuntime: ValidatedGpuRuntime | null; env: NodeJS.ProcessEnv }> = [];
    let spawnIndex = 0;

    globalThis.fetch = (async () => {
      throw new Error('shutdown refused');
    }) as unknown as typeof fetch;

    const deps: ServerManagerDeps = {
      isPackaged: true,
      appVersion: '0.9.0-beta.3',
      isProcessAlive: (pid) => alive.has(pid),
      isOwnedServerProcess: async () => true,
      readPidFile: () => null,
      waitForProcessExit: async (pid) => !alive.has(pid),
      getServerCommand: (gpuRuntime) => ({
        command: 'python.exe',
        args: ['main.py'],
        cwd: 'C:/mock-server',
        env: gpuRuntime
          ? {
              MURMUR_GPU_RUNTIME_DIR: gpuRuntime.directory,
              MURMUR_GPU_PACK_ID: gpuRuntime.packId,
            }
          : {},
        directRuntimeProcess: true,
      }),
      spawn: ((_cmd: string, _args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
        const idx = spawnIndex++;
        spawnCalls.push({
          gpuRuntime: idx === 0 ? gpuPack.runtime : null,
          env: { ...(options?.env ?? {}) },
        });
        return (idx === 0 ? gpuChild : cpuChild) as unknown;
      }) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({
        pid: spawnIndex === 1 ? 31001 : 31002,
        port: 9600 + spawnIndex,
        startedAt: Date.now(),
      }),
      waitForHealth: async (port): Promise<HealthState> => {
        if (port === 9601) {
          return {
            healthy: true,
            version: '0.9.0-beta.3',
            runtime: {
              app_build: '0.9.0-beta.3',
              server_build: '0.9.0-beta.3',
              pack_id: 'pack-dll-err',
              effective_device: null,
            },
            engineStatus: {
              current: 'whisper',
              status: 'error',
              error_code: 'cuda_dll_missing',
              message: 'CUDA runtime DLLs are missing. Install/update the NVIDIA driver or switch to CPU mode.',
            },
          };
        }
        return {
          healthy: true,
          version: '0.9.0-beta.3',
          runtime: {
            app_build: '0.9.0-beta.3',
            server_build: '0.9.0-beta.3',
            pack_id: null,
            effective_device: 'cpu',
          },
          engineStatus: {
            current: 'whisper',
            status: 'ready',
            info: {
              id: 'whisper',
              name: 'Faster-Whisper',
              model: 'small',
              supports_hotwords: true,
              languages: ['en'],
              model_size_gb: 0.5,
              device: 'cpu',
              cuda_active: false,
            },
          },
        };
      },
      getHealthState: async () => ({
        healthy: true,
        version: '0.9.0-beta.3',
        runtime: {
          app_build: '0.9.0-beta.3',
          server_build: '0.9.0-beta.3',
          pack_id: null,
          effective_device: 'cpu',
        },
        engineStatus: { current: 'whisper', status: 'ready' },
      }),
      healthPollIntervalMs: 5000,
    };

    const manager = new ServerManager(gpuPack.manager, deps);
    await manager.start();
    stopPolling(manager);

    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[0].env.MURMUR_GPU_PACK_ID).toBe('pack-dll-err');
    expect(spawnCalls[0].env.MURMUR_WHISPER_DEVICE).toBeUndefined();
    expect(spawnCalls[0].env.MURMUR_WHISPER_MODEL).toBeUndefined();

    expect(spawnCalls[1].env.MURMUR_GPU_PACK_ID).toBeUndefined();
    expect(spawnCalls[1].env.MURMUR_GPU_RUNTIME_DIR).toBeUndefined();
    expect(spawnCalls[1].env.MURMUR_WHISPER_DEVICE).toBe('cpu');
    expect(spawnCalls[1].env.MURMUR_WHISPER_MODEL).toBe('small');

    expect(gpuChild.signals).toContain('SIGTERM');
    expect(gpuPack.stats().acquireCount).toBe(1);
    expect(gpuPack.stats().releaseCount).toBeGreaterThanOrEqual(1);

    // Saved settings file must remain completely untouched.
    expect(readFileSync(savedSettingsPath, 'utf-8')).toBe(savedSettingsContent);

    const state = manager.getState();
    expect(state.status).toBe('running');
    expect(state.pid).toBe(31002);
    expect(state.runtime?.pack_id).toBeNull();
    expect(state.runtime?.effective_device).toBe('cpu');
    expect(state.engineStatus?.status).toBe('ready');
    expect(state.engineStatus?.info?.model).toBe('small');
    expect(state.diagnostics?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'cuda_dll_missing',
          message: expect.stringContaining('GPU unavailable — running on CPU'),
        }),
      ]),
    );
    expect(state.diagnostics?.warnings[0].message).toContain('CUDA runtime DLLs are missing');
  });

  test('GPU model hang past deadline kills hung server and restarts once CPU-only with small, while pausing during download', async () => {
    const gpuPack = createGpuPackStub('pack-hang');
    const alive = new Set<number>([32001, 32002]);
    const gpuChild = new MockChildProcess(32001, (sig) => {
      if (sig === 'SIGKILL') {
        alive.delete(32001);
        gpuChild.emit('exit', null, 'SIGKILL');
      }
    });
    const cpuChild = new MockChildProcess(32002);
    const spawnEnvs: NodeJS.ProcessEnv[] = [];
    let spawnIndex = 0;
    let fakeNow = 1000;
    let gpuPollCount = 0;

    globalThis.fetch = (async () => {
      throw new Error('hung server unreachable');
    }) as unknown as typeof fetch;

    const deps: ServerManagerDeps = {
      isPackaged: true,
      appVersion: '0.9.0-beta.3',
      now: () => fakeNow,
      healthPollIntervalMs: 10,
      gpuModelReadyTimeoutMs: 50,
      isProcessAlive: (pid) => alive.has(pid),
      isOwnedServerProcess: async () => true,
      readPidFile: () => null,
      waitForProcessExit: async (pid) => !alive.has(pid),
      getServerCommand: (gpuRuntime) => ({
        command: 'python.exe',
        args: ['main.py'],
        cwd: 'C:/mock-server',
        env: gpuRuntime
          ? {
              MURMUR_GPU_RUNTIME_DIR: gpuRuntime.directory,
              MURMUR_GPU_PACK_ID: gpuRuntime.packId,
            }
          : {},
        directRuntimeProcess: true,
      }),
      spawn: ((_cmd: string, _args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
        spawnEnvs.push({ ...(options?.env ?? {}) });
        return (spawnIndex++ === 0 ? gpuChild : cpuChild) as unknown;
      }) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({
        pid: spawnIndex === 1 ? 32001 : 32002,
        port: 9700 + spawnIndex,
        startedAt: fakeNow,
      }),
      waitForHealth: async (port): Promise<HealthState> => {
        if (port === 9701) {
          return {
            healthy: true,
            version: '0.9.0-beta.3',
            runtime: {
              app_build: '0.9.0-beta.3',
              server_build: '0.9.0-beta.3',
              pack_id: 'pack-hang',
              effective_device: 'cuda',
            },
            engineStatus: { current: 'whisper', status: 'loading' },
            modelDownload: {
              model: 'large-v3-turbo',
              size_gb: 1.5,
              status: 'downloading',
              phase: 'downloading',
            },
          };
        }
        return {
          healthy: true,
          version: '0.9.0-beta.3',
          runtime: {
            app_build: '0.9.0-beta.3',
            server_build: '0.9.0-beta.3',
            pack_id: null,
            effective_device: 'cpu',
          },
          engineStatus: {
            current: 'whisper',
            status: 'ready',
            info: {
              id: 'whisper',
              name: 'Faster-Whisper',
              model: 'small',
              supports_hotwords: true,
              languages: ['en'],
              model_size_gb: 0.5,
              device: 'cpu',
              cuda_active: false,
            },
          },
        };
      },
      getHealthState: async (port): Promise<HealthState> => {
        if (port === 9701) {
          gpuPollCount += 1;
          // First 2 polls are still downloading (>50ms elapsed) and must NOT trigger timeout.
          if (gpuPollCount <= 2) {
            fakeNow += 40;
            return {
              healthy: true,
              version: '0.9.0-beta.3',
              runtime: {
                app_build: '0.9.0-beta.3',
                server_build: '0.9.0-beta.3',
                pack_id: 'pack-hang',
                effective_device: 'cuda',
              },
              engineStatus: { current: 'whisper', status: 'loading' },
              modelDownload: {
                model: 'large-v3-turbo',
                size_gb: 1.5,
                status: 'downloading',
                phase: 'downloading',
              },
            };
          }
          // Download finished; native CUDA load now hangs across deadline.
          fakeNow += 30;
          return {
            healthy: true,
            version: '0.9.0-beta.3',
            runtime: {
              app_build: '0.9.0-beta.3',
              server_build: '0.9.0-beta.3',
              pack_id: 'pack-hang',
              effective_device: 'cuda',
            },
            engineStatus: { current: 'whisper', status: 'loading' },
            modelDownload: {
              model: 'large-v3-turbo',
              size_gb: 1.5,
              status: 'downloading',
              phase: 'loading',
            },
          };
        }
        return {
          healthy: true,
          version: '0.9.0-beta.3',
          runtime: {
            app_build: '0.9.0-beta.3',
            server_build: '0.9.0-beta.3',
            pack_id: null,
            effective_device: 'cpu',
          },
          engineStatus: { current: 'whisper', status: 'ready' },
        };
      },
    };

    const manager = new ServerManager(gpuPack.manager, deps);
    await manager.start();
    await waitFor(() => manager.getState().pid === 32002 && manager.getState().status === 'running');
    stopPolling(manager);

    // Download polls (1 and 2) did not abort; polls 3..5 crossed the 50ms loading deadline.
    expect(gpuPollCount).toBeGreaterThanOrEqual(4);
    expect(spawnEnvs).toHaveLength(2);
    expect(gpuChild.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(spawnEnvs[1].MURMUR_WHISPER_DEVICE).toBe('cpu');
    expect(spawnEnvs[1].MURMUR_WHISPER_MODEL).toBe('small');
    expect(spawnEnvs[1].MURMUR_GPU_PACK_ID).toBeUndefined();

    const state = manager.getState();
    expect(state.runtime?.effective_device).toBe('cpu');
    expect(state.diagnostics?.warnings[0]).toMatchObject({
      code: 'cuda_unavailable',
      severity: 'warning',
    });
    expect(state.diagnostics?.warnings[0].message).toContain('GPU unavailable — running on CPU');
    expect(state.diagnostics?.warnings[0].message).toContain('timed out');
  });

  test('CPU failure after fallback and CPU-only startup failure report error with no retry loop', async () => {
    // Part A: GPU fails -> single CPU restart -> CPU ALSO fails -> stays in error, no 3rd spawn.
    const gpuPack = createGpuPackStub('pack-no-loop');
    const alive = new Set<number>([33001, 33002]);
    const gpuChild = new MockChildProcess(33001, (sig) => {
      if (sig === 'SIGTERM' || sig === 'SIGKILL') {
        alive.delete(33001);
        gpuChild.emit('exit', 0, sig);
      }
    });
    const cpuChild = new MockChildProcess(33002);
    let spawnCount = 0;

    globalThis.fetch = (async () => {
      throw new Error('shutdown refused');
    }) as unknown as typeof fetch;

    const manager = new ServerManager(gpuPack.manager, {
      isPackaged: true,
      appVersion: '0.9.0-beta.3',
      healthPollIntervalMs: 10,
      isProcessAlive: (pid) => alive.has(pid),
      isOwnedServerProcess: async () => true,
      readPidFile: () => null,
      waitForProcessExit: async (pid) => !alive.has(pid),
      getServerCommand: (gpuRuntime) => ({
        command: 'python.exe',
        args: ['main.py'],
        cwd: 'C:/mock-server',
        env: gpuRuntime ? { MURMUR_GPU_PACK_ID: gpuRuntime.packId } : {},
        directRuntimeProcess: true,
      }),
      spawn: (() => (spawnCount++ === 0 ? gpuChild : cpuChild) as unknown) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({
        pid: spawnCount === 1 ? 33001 : 33002,
        port: 9800 + spawnCount,
        startedAt: Date.now(),
      }),
      waitForHealth: async (port): Promise<HealthState> => ({
        healthy: true,
        version: '0.9.0-beta.3',
        runtime: {
          app_build: '0.9.0-beta.3',
          server_build: '0.9.0-beta.3',
          pack_id: port === 9801 ? 'pack-no-loop' : null,
          effective_device: null,
        },
        engineStatus: {
          current: 'whisper',
          status: 'error',
          error_code: port === 9801 ? 'cuda_unavailable' : 'preparation_failed',
          message: port === 9801
            ? 'The selected model could not initialize the CUDA runtime.'
            : 'The selected speech model could not be prepared.',
        },
      }),
      getHealthState: async (): Promise<HealthState> => ({
        healthy: true,
        version: '0.9.0-beta.3',
        runtime: {
          app_build: '0.9.0-beta.3',
          server_build: '0.9.0-beta.3',
          pack_id: null,
          effective_device: null,
        },
        engineStatus: {
          current: 'whisper',
          status: 'error',
          error_code: 'preparation_failed',
          message: 'The selected speech model could not be prepared.',
        },
      }),
    });

    await manager.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    stopPolling(manager);

    expect(spawnCount).toBe(2);
    expect(manager.getState().engineStatus?.status).toBe('error');
    expect(manager.getState().diagnostics?.warnings[0].code).toBe('cuda_unavailable');

    // Part B: CPU-only machine (no GPU pack) with model load error -> stays at 1 spawn, no loop.
    let cpuOnlySpawns = 0;
    const cpuOnlyChild = new MockChildProcess(33010);
    const cpuOnlyManager = new ServerManager(undefined, {
      isPackaged: true,
      appVersion: '0.9.0-beta.3',
      healthPollIntervalMs: 10,
      isProcessAlive: (pid) => pid === 33010,
      isOwnedServerProcess: async () => true,
      readPidFile: () => null,
      waitForProcessExit: async () => true,
      getServerCommand: () => ({
        command: 'python.exe',
        args: ['main.py'],
        cwd: 'C:/mock-server',
        env: {},
        directRuntimeProcess: true,
      }),
      spawn: (() => {
        cpuOnlySpawns += 1;
        return cpuOnlyChild as unknown;
      }) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({ pid: 33010, port: 9810, startedAt: Date.now() }),
      waitForHealth: async (): Promise<HealthState> => ({
        healthy: true,
        version: '0.9.0-beta.3',
        runtime: {
          app_build: '0.9.0-beta.3',
          server_build: '0.9.0-beta.3',
          pack_id: null,
          effective_device: null,
        },
        engineStatus: {
          current: 'whisper',
          status: 'error',
          error_code: 'preparation_failed',
          message: 'The selected speech model could not be prepared.',
        },
      }),
      getHealthState: async (): Promise<HealthState> => ({
        healthy: true,
        version: '0.9.0-beta.3',
        runtime: {
          app_build: '0.9.0-beta.3',
          server_build: '0.9.0-beta.3',
          pack_id: null,
          effective_device: null,
        },
        engineStatus: {
          current: 'whisper',
          status: 'error',
          error_code: 'preparation_failed',
          message: 'The selected speech model could not be prepared.',
        },
      }),
    });

    await cpuOnlyManager.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    stopPolling(cpuOnlyManager);

    expect(cpuOnlySpawns).toBe(1);
    expect(cpuOnlyManager.getState().engineStatus?.status).toBe('error');
    expect(cpuOnlyManager.getState().diagnostics).toBeUndefined();
  });

  test('non-GPU provider/offline errors do not trigger CPU fallback, and next app start tries GPU again', async () => {
    const gpuPack = createGpuPackStub('pack-next-start');
    const child = new MockChildProcess(34001);
    const seenEnvs: NodeJS.ProcessEnv[] = [];

    const deps = (errorCode: string | null): ServerManagerDeps => ({
      isPackaged: true,
      appVersion: '0.9.0-beta.3',
      healthPollIntervalMs: 5000,
      isProcessAlive: (pid) => pid === 34001,
      isOwnedServerProcess: async () => true,
      readPidFile: () => null,
      waitForProcessExit: async () => true,
      getServerCommand: (gpuRuntime) => ({
        command: 'python.exe',
        args: ['main.py'],
        cwd: 'C:/mock-server',
        env: gpuRuntime ? { MURMUR_GPU_PACK_ID: gpuRuntime.packId } : {},
        directRuntimeProcess: true,
      }),
      spawn: ((_cmd: string, _args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
        seenEnvs.push({ ...(options?.env ?? {}) });
        return child as unknown;
      }) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({ pid: 34001, port: 9901, startedAt: Date.now() }),
      waitForHealth: async (): Promise<HealthState> => ({
        healthy: true,
        version: '0.9.0-beta.3',
        runtime: {
          app_build: '0.9.0-beta.3',
          server_build: '0.9.0-beta.3',
          pack_id: 'pack-next-start',
          effective_device: errorCode ? null : 'cuda',
        },
        engineStatus: errorCode
          ? {
              current: 'whisper',
              status: 'error',
              error_code: errorCode,
              message: 'This model is not fully cached and Eve is offline.',
            }
          : { current: 'whisper', status: 'ready' },
      }),
      getHealthState: async () => ({ healthy: true }),
    });

    const offlineManager = new ServerManager(gpuPack.manager, deps('offline_cache_miss'));
    await offlineManager.start();
    stopPolling(offlineManager);

    expect(seenEnvs).toHaveLength(1);
    expect(offlineManager.getState().engineStatus?.status).toBe('error');
    expect(offlineManager.getState().diagnostics).toBeUndefined();

    // Fresh ServerManager (simulating next app launch) tries GPU again with no CPU session overrides.
    const nextLaunchManager = new ServerManager(gpuPack.manager, deps(null));
    await nextLaunchManager.start();
    stopPolling(nextLaunchManager);

    expect(seenEnvs).toHaveLength(2);
    expect(seenEnvs[1].MURMUR_GPU_PACK_ID).toBe('pack-next-start');
    expect(seenEnvs[1].MURMUR_WHISPER_DEVICE).toBeUndefined();
    expect(seenEnvs[1].MURMUR_WHISPER_MODEL).toBeUndefined();
    expect(nextLaunchManager.getState().runtime?.effective_device).toBe('cuda');
  });

  test('stalled unhealthy /health past deadline during GPU model load still falls back once to CPU small', async () => {
    const gpuPack = createGpuPackStub('pack-stalled-health');
    const alive = new Set<number>([35001, 35002]);
    const gpuChild = new MockChildProcess(35001, (sig) => {
      if (sig === 'SIGKILL') {
        alive.delete(35001);
        gpuChild.emit('exit', null, 'SIGKILL');
      }
    });
    const cpuChild = new MockChildProcess(35002);
    const spawnEnvs: NodeJS.ProcessEnv[] = [];
    let spawnIndex = 0;
    let fakeNow = 2000;

    globalThis.fetch = (async () => {
      throw new Error('stalled server unreachable');
    }) as unknown as typeof fetch;

    const manager = new ServerManager(gpuPack.manager, {
      isPackaged: true,
      appVersion: '0.9.0-beta.3',
      now: () => fakeNow,
      healthPollIntervalMs: 10,
      gpuModelReadyTimeoutMs: 40,
      isProcessAlive: (pid) => alive.has(pid),
      isOwnedServerProcess: async () => true,
      readPidFile: () => null,
      waitForProcessExit: async (pid) => !alive.has(pid),
      getServerCommand: (gpuRuntime) => ({
        command: 'python.exe',
        args: ['main.py'],
        cwd: 'C:/mock-server',
        env: gpuRuntime ? { MURMUR_GPU_PACK_ID: gpuRuntime.packId } : {},
        directRuntimeProcess: true,
      }),
      spawn: ((_cmd: string, _args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
        spawnEnvs.push({ ...(options?.env ?? {}) });
        return (spawnIndex++ === 0 ? gpuChild : cpuChild) as unknown;
      }) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({
        pid: spawnIndex === 1 ? 35001 : 35002,
        port: 9950 + spawnIndex,
        startedAt: fakeNow,
      }),
      waitForHealth: async (port): Promise<HealthState> => ({
        healthy: true,
        version: '0.9.0-beta.3',
        runtime: {
          app_build: '0.9.0-beta.3',
          server_build: '0.9.0-beta.3',
          pack_id: port === 9951 ? 'pack-stalled-health' : null,
          effective_device: port === 9951 ? 'cuda' : 'cpu',
        },
        engineStatus: {
          current: 'whisper',
          status: port === 9951 ? 'loading' : 'ready',
        },
      }),
      getHealthState: async (port): Promise<HealthState> => {
        if (port === 9951) {
          fakeNow += 25;
          // Simulates /health timing out while native CUDA init holds the GIL.
          return { healthy: false };
        }
        return {
          healthy: true,
          version: '0.9.0-beta.3',
          runtime: {
            app_build: '0.9.0-beta.3',
            server_build: '0.9.0-beta.3',
            pack_id: null,
            effective_device: 'cpu',
          },
          engineStatus: { current: 'whisper', status: 'ready' },
        };
      },
    });

    await manager.start();
    await waitFor(() => manager.getState().pid === 35002 && manager.getState().status === 'running');
    stopPolling(manager);

    expect(spawnEnvs).toHaveLength(2);
    expect(gpuChild.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(spawnEnvs[1].MURMUR_WHISPER_DEVICE).toBe('cpu');
    expect(spawnEnvs[1].MURMUR_WHISPER_MODEL).toBe('small');
    expect(manager.getState().diagnostics?.warnings[0].code).toBe('cuda_unavailable');
    expect(manager.getState().diagnostics?.warnings[0].message).toContain('GPU unavailable — running on CPU');
  });
});
