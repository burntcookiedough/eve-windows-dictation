import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import type { GpuPackManager, RuntimeLease, ValidatedGpuRuntime } from '../src/main/services/gpu-pack-manager.js';
import type { HealthState } from '../src/main/services/server-health.js';
import type { ServerManagerDeps } from '../src/main/services/server-manager.js';
import { GPU_FALLBACK_WARNING_PREFIX, IPC_CHANNELS } from '../src/shared/constants.js';
import { selectGpuFallbackWarning } from '../src/renderer/app/server-status';
import {
  formatReadinessMessage,
  getReadinessMessage,
  selectReadinessFailure,
} from '../src/shared/readiness-messages.js';

const userDataDir = mkdtempSync(join(tmpdir(), 'eve-server-manager-cuda-fallback-'));
afterAll(() => rmSync(userDataDir, { recursive: true, force: true }));

mock.module('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getVersion: () => '0.9.0-beta.5',
    isPackaged: true,
  },
  BrowserWindow: class {},
}));

const { ServerManager } = await import('../src/main/services/server-manager.js');
const { CPU_FALLBACK_MODEL, GPU_STARTUP_TIMEOUT_MS } = await import('../src/main/services/server-startup.js');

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

function createGpuPackStub(packId = 'pack-gpu-123', onRelease?: () => void | Promise<void>) {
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
          await onRelease?.();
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

describe('ServerManager GPU startup deadline (#308)', () => {
  function simulateStartup({ stallBefore, downloading = false, gpuExits = true, releaseGpuLease, firstHealthResponseMs }: {
    stallBefore?: 'pid' | 'health';
    downloading?: boolean;
    gpuExits?: boolean;
    releaseGpuLease?: () => Promise<void>;
    firstHealthResponseMs?: number;
  } = {}) {
    const events: string[] = [];
    globalThis.fetch = (async () => {
      events.push('request graceful shutdown');
      throw new Error('fake GPU server is unresponsive');
    }) as typeof fetch;
    const gpuPid = 30801;
    const cpuPid = 30802;
    const alive = new Set<number>();
    const gpuPack = createGpuPackStub('watchdog-pack', () => {
      events.push('release GPU lease');
      return releaseGpuLease?.();
    });
    const version = '0.9.0-beta.5';
    let now = 0;
    let polls = 0;
    let healthResponseMs = 0;
    let pidWaitMs: number | undefined;
    let healthWaitMs: number | undefined;
    const spawnEnvs: NodeJS.ProcessEnv[] = [];
    const cpuHealth: HealthState = {
      healthy: true,
      runtime: { app_build: version, server_build: version, pack_id: null, effective_device: 'cpu' },
      engineStatus: { current: 'whisper', status: 'ready' },
    };
    const gpuLoading: HealthState = {
      healthy: true,
      runtime: { app_build: version, server_build: version, pack_id: gpuPack.runtime.packId, effective_device: null },
      engineStatus: { current: 'whisper', status: 'loading' },
      modelDownload: downloading ? {
        model: 'large-v3-turbo', size_gb: 1.6, status: 'downloading', phase: 'downloading', downloaded_bytes: 0,
      } : undefined,
    };
    let gpuHealth: HealthState = firstHealthResponseMs === undefined ? gpuLoading : {
      ...gpuLoading,
      engineStatus: { current: 'whisper', status: 'ready' },
    };
    const manager = new ServerManager(gpuPack.manager, {
      isPackaged: true,
      appVersion: version,
      healthPollIntervalMs: 5,
      monotonicNow: () => now,
      readPidFile: () => null,
      isProcessAlive: (pid) => alive.has(pid),
      isOwnedServerProcess: async (pid) => alive.has(pid),
      waitForProcessExit: async (pid) => !alive.has(pid),
      getServerCommand: () => ({
        command: 'python.exe', args: ['main.py'], cwd: 'C:/mock-server', env: {}, directRuntimeProcess: true,
      }),
      spawn: ((_cmd: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnEnvs.push(options.env);
        const gpu = spawnEnvs.length === 1;
        const pid = gpu ? gpuPid : cpuPid;
        alive.add(pid);
        events.push(gpu ? 'spawn GPU' : 'spawn CPU');
        const child = new MockChildProcess(pid, (signal) => {
          if (gpu && !gpuExits) return;
          if (gpu) events.push('GPU exited');
          alive.delete(pid);
          child.emit('exit', null, signal);
        });
        return child as unknown;
      }) as ServerManagerDeps['spawn'],
      waitForPidFile: async (_read, timeoutMs) => {
        if (spawnEnvs.length === 1) {
          pidWaitMs = timeoutMs;
          now += stallBefore === 'pid' ? timeoutMs : firstHealthResponseMs === undefined ? 45_000 : timeoutMs - 5;
          if (stallBefore === 'pid') return null;
        }
        const pid = spawnEnvs.length === 1 ? gpuPid : cpuPid;
        return { pid, port: pid, startedAt: Date.now() };
      },
      waitForHealth: firstHealthResponseMs === undefined ? async (port, timeoutMs) => {
        if (port !== gpuPid) return cpuHealth;
        healthWaitMs = timeoutMs;
        if (stallBefore !== 'health') return gpuLoading;
        now += timeoutMs;
        return null;
      } : undefined,
      getHealthState: async (port, timeoutMs = Infinity) => {
        polls += 1;
        if (port === gpuPid && firstHealthResponseMs !== undefined && polls === 1) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(firstHealthResponseMs, timeoutMs)));
          if (firstHealthResponseMs > timeoutMs) return { healthy: false };
        }
        if (port === gpuPid && healthResponseMs > timeoutMs) return { healthy: false };
        return port === gpuPid ? gpuHealth : cpuHealth;
      },
    });
    return {
      manager, events, spawnEnvs, gpuLoading,
      budgets: () => ({ pidWaitMs, healthWaitMs }),
      pollAt: async (time: number, health: HealthState, responseMs = 0) => {
        now = time;
        gpuHealth = health;
        healthResponseMs = responseMs;
        const before = polls;
        await waitFor(() => polls > before);
      },
    };
  }

  function expectCpuFallback(startup: ReturnType<typeof simulateStartup>) {
    expect(startup.spawnEnvs).toHaveLength(2);
    expect(startup.spawnEnvs[1].MURMUR_WHISPER_DEVICE).toBe('cpu');
    expect(startup.spawnEnvs[1].MURMUR_WHISPER_MODEL).toBe(CPU_FALLBACK_MODEL);
    const { events } = startup;
    expect(events).not.toContain('request graceful shutdown');
    expect(events.indexOf('GPU exited')).toBeGreaterThan(events.indexOf('spawn GPU'));
    expect(events.indexOf('release GPU lease')).toBeGreaterThan(events.indexOf('GPU exited'));
    expect(events.indexOf('spawn CPU')).toBeGreaterThan(events.lastIndexOf('release GPU lease'));
    expect(selectGpuFallbackWarning(startup.manager.getState())).toMatchObject({
      code: 'cuda_load_timeout',
      message: `${GPU_FALLBACK_WARNING_PREFIX} CUDA model startup timed out.`,
    });
  }

  test.each(['pid', 'health'] as const)('falls back when startup hangs before first %s', async (stage) => {
    const startup = simulateStartup({ stallBefore: stage });
    try {
      await startup.manager.start();
      expectCpuFallback(startup);
      expect(startup.budgets()).toEqual({
        pidWaitMs: GPU_STARTUP_TIMEOUT_MS,
        healthWaitMs: stage === 'pid' ? undefined : GPU_STARTUP_TIMEOUT_MS - 45_000,
      });
    } finally {
      stopPolling(startup.manager);
    }
  });

  test('retries a lease release shared by timeout shutdown and the GPU exit event before CPU startup', async () => {
    const firstRelease = Promise.withResolvers<void>();
    let releaseAttempts = 0;
    const startup = simulateStartup({
      stallBefore: 'pid',
      releaseGpuLease: async () => {
        releaseAttempts += 1;
        if (releaseAttempts === 1) await firstRelease.promise;
      },
    });
    const starting = startup.manager.start();
    try {
      await waitFor(() => releaseAttempts === 1);
      expect(startup.spawnEnvs).toHaveLength(1);
      firstRelease.reject(Object.assign(new Error('Synthetic lease unlink failure'), { code: 'EACCES' }));
      await starting;
      expectCpuFallback(startup);
      expect(releaseAttempts).toBe(2);
    } finally {
      firstRelease.resolve();
      await starting;
      stopPolling(startup.manager);
    }
  });

  test('accepts the first healthy response when PID discovery leaves only five milliseconds', async () => {
    const startup = simulateStartup({ firstHealthResponseMs: 20 });
    try {
      await startup.manager.start();
      expect(startup.spawnEnvs).toHaveLength(1);
      expect(startup.manager.getState().engineStatus?.status).toBe('ready');
    } finally {
      stopPolling(startup.manager);
    }
  });

  test('keeps the GPU lease and reports a stop error if the hung process stays alive', async () => {
    const startup = simulateStartup({ stallBefore: 'pid', gpuExits: false });
    try {
      await startup.manager.start();
      expect(startup.manager.getState()).toMatchObject({
        status: 'error', error: 'Failed to stop: server process is still running',
      });
      expect(startup.events).toEqual(['spawn GPU']);
      expect(selectGpuFallbackWarning(startup.manager.getState())).toBeNull();
    } finally {
      stopPolling(startup.manager);
    }
  });

  test('lets a slow cold load become ready and disarms the deadline', async () => {
    const startup = simulateStartup();
    try {
      await startup.manager.start();
      await startup.pollAt(GPU_STARTUP_TIMEOUT_MS - 5_000, startup.gpuLoading);
      expect(startup.spawnEnvs).toHaveLength(1);
      await startup.pollAt(GPU_STARTUP_TIMEOUT_MS - 1, {
        ...startup.gpuLoading,
        engineStatus: { current: 'whisper', status: 'ready' },
      });
      await startup.pollAt(GPU_STARTUP_TIMEOUT_MS + 5_000, { healthy: false });
      expect(startup.spawnEnvs).toHaveLength(1);
    } finally {
      stopPolling(startup.manager);
    }
  });

  test('keeps the GPU when the final health probe confirms the model is ready', async () => {
    const startup = simulateStartup();
    try {
      await startup.manager.start();
      await startup.pollAt(GPU_STARTUP_TIMEOUT_MS + 1, {
        ...startup.gpuLoading,
        engineStatus: { current: 'whisper', status: 'ready' },
      }, 20);
      expect(startup.spawnEnvs).toHaveLength(1);
      expect(startup.manager.getState().engineStatus?.status).toBe('ready');
    } finally {
      stopPolling(startup.manager);
    }
  });

  test.each(['stalled download', 'lost health', 'hung load after download'] as const)(
    'extends the deadline only for observed progress before %s', async (scenario) => {
      const startup = simulateStartup({ downloading: true });
      const timeout = GPU_STARTUP_TIMEOUT_MS;
      try {
        await startup.manager.start();
        const progress = { ...startup.gpuLoading.modelDownload!, downloaded_bytes: 1024 };
        const downloading = { ...startup.gpuLoading, modelDownload: progress };
        await startup.pollAt(timeout - 1, downloading);
        let stalled: HealthState = scenario === 'lost health' ? { healthy: false } : downloading;
        await startup.pollAt(timeout + 1, stalled);
        expect(startup.spawnEnvs).toHaveLength(1);

        let deadline = 2 * timeout - 1;
        if (scenario === 'hung load after download') {
          // The server keeps status=downloading until CUDA initialization finishes.
          stalled = { ...downloading, modelDownload: { ...progress, phase: 'loading' } };
          await startup.pollAt(deadline - 1, stalled);
          await startup.pollAt(deadline + 1, stalled);
          expect(startup.spawnEnvs).toHaveLength(1);
          deadline += timeout - 1;
        }
        await startup.pollAt(deadline + 1, stalled);
        await waitFor(() => selectGpuFallbackWarning(startup.manager.getState()) !== null);
        expectCpuFallback(startup);
      } finally {
        stopPolling(startup.manager);
      }
    },
  );
});

describe('ServerManager GPU-to-CPU single-attempt fallback (#167)', () => {
  test('uses small as the session-only CPU fallback model', () => {
    expect(CPU_FALLBACK_MODEL).toBe('small');
  });

  test('a missing CUDA DLL falls back to CPU once, and a fresh Eve launch retries GPU', async () => {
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
    const cpuChild = new MockChildProcess(31002, (signal) => {
      alive.delete(31002);
      cpuChild.emit('exit', 0, signal);
    });
    const spawnEnvs: NodeJS.ProcessEnv[] = [];
    let spawnIndex = 0;
    let cpuReady = false;

    globalThis.fetch = (async () => {
      throw new Error('shutdown refused');
    }) as unknown as typeof fetch;

    const deps: ServerManagerDeps = {
      isPackaged: true,
      appVersion: '0.9.0-beta.5',
      healthPollIntervalMs: 10,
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
        pid: spawnIndex === 1 ? 31001 : 31002,
        port: 9600 + spawnIndex,
        startedAt: Date.now(),
      }),
      waitForHealth: async (port): Promise<HealthState> => {
        if (port === 9601) {
          return {
            healthy: true,
            version: '0.9.0-beta.5',
            runtime: {
              app_build: '0.9.0-beta.5',
              server_build: '0.9.0-beta.5',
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
          version: '0.9.0-beta.5',
          runtime: {
            app_build: '0.9.0-beta.5',
            server_build: '0.9.0-beta.5',
            pack_id: null,
            effective_device: 'cpu',
          },
          engineStatus: { current: 'whisper', status: 'loading' },
        };
      },
      getHealthState: async (): Promise<HealthState> => ({
        healthy: true,
        version: '0.9.0-beta.5',
        runtime: {
          app_build: '0.9.0-beta.5',
          server_build: '0.9.0-beta.5',
          pack_id: null,
          effective_device: 'cpu',
        },
        engineStatus: cpuReady
          ? {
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
            }
          : { current: 'whisper', status: 'loading' },
      }),
    };

    const manager = new ServerManager(gpuPack.manager, deps);
    await manager.start();

    // While CPU is still loading, must not claim "running on CPU" yet.
    expect(manager.getState().engineStatus?.status).toBe('loading');
    expect(manager.getState().diagnostics?.warnings ?? []).toHaveLength(0);

    cpuReady = true;
    await waitFor(() => manager.getState().engineStatus?.status === 'ready');
    stopPolling(manager);

    expect(spawnEnvs).toHaveLength(2);
    expect(spawnEnvs[0].MURMUR_GPU_PACK_ID).toBe('pack-dll-err');
    expect(spawnEnvs[0].MURMUR_WHISPER_DEVICE).toBeUndefined();
    expect(spawnEnvs[0].MURMUR_WHISPER_MODEL).toBeUndefined();

    expect(spawnEnvs[1].MURMUR_GPU_PACK_ID).toBeUndefined();
    expect(spawnEnvs[1].MURMUR_GPU_RUNTIME_DIR).toBeUndefined();
    expect(spawnEnvs[1].MURMUR_WHISPER_DEVICE).toBe('cpu');
    expect(spawnEnvs[1].MURMUR_WHISPER_MODEL).toBe('small');

    expect(gpuChild.signals).toContain('SIGTERM');
    expect(gpuPack.stats().acquireCount).toBe(1);
    expect(gpuPack.stats().releaseCount).toBe(1);

    expect(readFileSync(savedSettingsPath, 'utf-8')).toBe(savedSettingsContent);

    const state = manager.getState();
    expect(state.status).toBe('running');
    expect(state.pid).toBe(31002);
    expect(state.runtime?.pack_id).toBeNull();
    expect(state.runtime?.effective_device).toBe('cpu');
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

    await manager.stop();
    expect(manager.getState().status).toBe('stopped');

    const freshGpuChild = new MockChildProcess(31003);
    alive.add(freshGpuChild.pid);
    const freshLaunch = new ServerManager(gpuPack.manager, {
      ...deps,
      spawn: ((_cmd: string, _args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
        spawnEnvs.push({ ...(options?.env ?? {}) });
        return freshGpuChild as unknown;
      }) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({ pid: freshGpuChild.pid, port: 9603, startedAt: Date.now() }),
      waitForHealth: async () => ({
        healthy: true,
        runtime: {
          app_build: '0.9.0-beta.5',
          server_build: '0.9.0-beta.5',
          pack_id: gpuPack.runtime.packId,
          effective_device: 'cuda',
        },
        engineStatus: { current: 'whisper', status: 'ready' },
      }),
    });
    await freshLaunch.start();
    stopPolling(freshLaunch);

    expect(spawnEnvs).toHaveLength(3);
    expect(spawnEnvs[2].MURMUR_GPU_PACK_ID).toBe(gpuPack.runtime.packId);
    expect(spawnEnvs[2].MURMUR_WHISPER_DEVICE).toBeUndefined();
    expect(spawnEnvs[2].MURMUR_WHISPER_MODEL).toBeUndefined();
    expect(gpuPack.stats().acquireCount).toBe(2);
    expect(freshLaunch.getState().runtime?.effective_device).toBe('cuda');
  });

  test('polled GPU cuda_unavailable restarts once CPU-only with small, releases lease once, and surfaces generic notice when ready', async () => {
    const gpuPack = createGpuPackStub('pack-polled-err');
    const alive = new Set<number>([32001, 32002]);
    const gpuChild = new MockChildProcess(32001, (sig) => {
      if (sig === 'SIGTERM' || sig === 'SIGKILL') {
        alive.delete(32001);
        gpuChild.emit('exit', 0, sig);
      }
    });
    const cpuChild = new MockChildProcess(32002);
    const spawnEnvs: NodeJS.ProcessEnv[] = [];
    let spawnIndex = 0;

    globalThis.fetch = (async () => {
      throw new Error('shutdown refused');
    }) as unknown as typeof fetch;

    const manager = new ServerManager(gpuPack.manager, {
      isPackaged: true,
      appVersion: '0.9.0-beta.5',
      healthPollIntervalMs: 10,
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
        startedAt: Date.now(),
      }),
      waitForHealth: async (port): Promise<HealthState> => ({
        healthy: true,
        version: '0.9.0-beta.5',
        runtime: {
          app_build: '0.9.0-beta.5',
          server_build: '0.9.0-beta.5',
          pack_id: port === 9701 ? 'pack-polled-err' : null,
          effective_device: port === 9701 ? 'cuda' : 'cpu',
        },
        engineStatus: port === 9701
          ? { current: 'whisper', status: 'loading' }
          : {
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
      }),
      getHealthState: async (port): Promise<HealthState> => {
        if (port === 9701) {
          return {
            healthy: true,
            version: '0.9.0-beta.5',
            runtime: {
              app_build: '0.9.0-beta.5',
              server_build: '0.9.0-beta.5',
              pack_id: 'pack-polled-err',
              effective_device: null,
            },
            engineStatus: {
              current: 'whisper',
              status: 'error',
              error_code: 'cuda_unavailable',
              message: 'The selected model could not initialize the CUDA runtime.',
            },
          };
        }
        return {
          healthy: true,
          version: '0.9.0-beta.5',
          runtime: {
            app_build: '0.9.0-beta.5',
            server_build: '0.9.0-beta.5',
            pack_id: null,
            effective_device: 'cpu',
          },
          engineStatus: { current: 'whisper', status: 'ready' },
        };
      },
    });

    await manager.start();
    await waitFor(() => manager.getState().pid === 32002 && manager.getState().engineStatus?.status === 'ready');
    stopPolling(manager);

    expect(spawnEnvs).toHaveLength(2);
    expect(gpuPack.stats().releaseCount).toBeGreaterThanOrEqual(1);
    expect(spawnEnvs[1].MURMUR_WHISPER_DEVICE).toBe('cpu');
    expect(spawnEnvs[1].MURMUR_WHISPER_MODEL).toBe('small');
    expect(manager.getState().diagnostics?.warnings[0]).toMatchObject({
      code: 'cuda_unavailable',
      severity: 'warning',
    });
    expect(manager.getState().diagnostics?.warnings[0].message).toContain('GPU unavailable — running on CPU');
  });

  test('CPU fallback failure hides the running-on-CPU notice and does not loop; CPU-only failure does not loop', async () => {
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
      appVersion: '0.9.0-beta.5',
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
        version: '0.9.0-beta.5',
        runtime: {
          app_build: '0.9.0-beta.5',
          server_build: '0.9.0-beta.5',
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
        version: '0.9.0-beta.5',
        runtime: {
          app_build: '0.9.0-beta.5',
          server_build: '0.9.0-beta.5',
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
    expect(gpuPack.stats().releaseCount).toBeGreaterThanOrEqual(1);
    expect(manager.getState().engineStatus?.status).toBe('error');
    // Must not claim "running on CPU" when the CPU fallback failed.
    expect(manager.getState().diagnostics?.warnings ?? []).toHaveLength(0);

    let cpuOnlySpawns = 0;
    const cpuOnlyChild = new MockChildProcess(33010);
    const cpuOnlyManager = new ServerManager(undefined, {
      isPackaged: true,
      appVersion: '0.9.0-beta.5',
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
        version: '0.9.0-beta.5',
        runtime: {
          app_build: '0.9.0-beta.5',
          server_build: '0.9.0-beta.5',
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
        version: '0.9.0-beta.5',
        runtime: {
          app_build: '0.9.0-beta.5',
          server_build: '0.9.0-beta.5',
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

  test('disk preflight and offline errors do not trigger CPU fallback', async () => {
    const gpuPack = createGpuPackStub('pack-preparation-error');
    const child = new MockChildProcess(34001);
    const seenEnvs: NodeJS.ProcessEnv[] = [];

    const makeDeps = (errorCode: string): ServerManagerDeps => ({
      isPackaged: true,
      appVersion: '0.9.0-beta.5',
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
        version: '0.9.0-beta.5',
        runtime: {
          app_build: '0.9.0-beta.5',
          server_build: '0.9.0-beta.5',
          pack_id: gpuPack.runtime.packId,
          effective_device: null,
        },
        engineStatus: {
          current: 'whisper',
          status: 'error',
          error_code: errorCode,
          message: 'The selected speech model could not be prepared.',
        },
      }),
      getHealthState: async () => ({ healthy: true }),
    });

    for (const nonCudaCode of ['preparation_failed', 'offline_cache_miss']) {
      const spawnsBefore = seenEnvs.length;
      const manager = new ServerManager(gpuPack.manager, makeDeps(nonCudaCode));
      await manager.start();
      stopPolling(manager);

      expect(seenEnvs).toHaveLength(spawnsBefore + 1);
      expect(manager.getState().engineStatus?.status).toBe('error');
      expect(manager.getState().diagnostics).toBeUndefined();
    }
  });

  test('hotkey during the packaged no-URL switch gap shows transient overlay feedback instead of silently aborting', async () => {
    const source = ts.createSourceFile(
      'index.ts',
      readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const startRecordingNode = source.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'startRecording',
    );
    expect(startRecordingNode).toBeDefined();
    const script = ts.transpileModule(startRecordingNode!.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;

    for (const [serverState, expectedCode] of [
      [{ status: 'stopping', managed: true }, 'connecting'],
      [{ status: 'starting', managed: true }, 'connecting'],
      [{ status: 'error', managed: true, error: 'Failed to start server' }, 'server_unresponsive'],
    ] as const) {
      const overlayErrors: Array<{ code: string; message: string; mode: string }> = [];
      const context = {
        app: { isPackaged: true },
        isRecording: false,
        isStopping: false,
        overlayWindow: { isDestroyed: () => false },
        isPerfTraceEnabled: () => false,
        deliveryMode: 'paste_keep_clipboard',
        autoPasteEnabled: false,
        resolveDictationTarget: (practice: unknown) => (practice === false ? undefined : practice ?? null),
        pasteHelper: { foreground: async () => null },
        serverManager: { getState: () => serverState },
        log: { error: () => {}, warn: () => {}, info: () => {} },
        IPC_CHANNELS,
        formatReadinessMessage,
        getReadinessMessage,
        selectReadinessFailure,
        showTransientOverlayError: (code: string, message: string, mode: string) => {
          overlayErrors.push({ code, message, mode });
        },
      };

      await runInNewContext(`${script}\nstartRecording('normal', 'quick');`, context);
      expect(overlayErrors).toHaveLength(1);
      expect(overlayErrors[0].code).toBe(expectedCode);
      expect(overlayErrors[0].mode).toBe('quick');
      expect(overlayErrors[0].message.length).toBeGreaterThan(0);
    }
  });

  test('retries a failed lease release when exit settles before stop completes', async () => {
    const runtime: ValidatedGpuRuntime = {
      packId: 'pack-lease-retry',
      directory: 'C:/mock-gpu-pack',
      ctranslate2BuildId: 'ct2-4.6.3',
    };
    let releaseCalls = 0;
    let firstReleaseSettled!: () => void;
    const firstReleaseDone = new Promise<void>((resolve) => {
      firstReleaseSettled = resolve;
    });
    const gpuPack: GpuPackManager = {
      getState: async () => ({ status: 'ready', packId: runtime.packId, restartRequired: true }),
      install: async () => ({ status: 'ready', packId: runtime.packId, restartRequired: true }),
      repair: async () => ({ status: 'ready', packId: runtime.packId, restartRequired: true }),
      remove: async () => ({ status: 'missing', packId: runtime.packId, downloadBytes: 0 }),
      getValidatedRuntime: async () => runtime,
      acquireRuntime: async () => ({
        runtime,
        bindServerPid: async () => {},
        release: async () => {
          releaseCalls += 1;
          if (releaseCalls === 1) {
            firstReleaseSettled();
            throw Object.assign(new Error('Synthetic lease unlink failure'), { code: 'EACCES' });
          }
        },
      }),
      onStateChange: () => () => {},
    };

    const alive = new Set<number>([35001, 35002]);
    const gpuChild = new MockChildProcess(35001);
    const cpuChild = new MockChildProcess(35002);
    let spawnIndex = 0;

    globalThis.fetch = (async () => {
      // Graceful /shutdown succeeds: child exits and settles its exit-time release before waitForProcessExit finishes.
      alive.delete(35001);
      gpuChild.emit('exit', 0, null);
      return new Response(JSON.stringify({ status: 'shutting_down' }), { status: 200 });
    }) as unknown as typeof fetch;

    const manager = new ServerManager(gpuPack, {
      isPackaged: true,
      appVersion: '0.9.0-beta.5',
      healthPollIntervalMs: 5000,
      isProcessAlive: (pid) => alive.has(pid),
      isOwnedServerProcess: async () => true,
      readPidFile: () => null,
      waitForProcessExit: async (pid) => {
        if (pid === 35001) {
          await firstReleaseDone;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return !alive.has(pid);
      },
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
      spawn: (() => (spawnIndex++ === 0 ? gpuChild : cpuChild) as unknown) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({
        pid: spawnIndex === 1 ? 35001 : 35002,
        port: 9950 + spawnIndex,
        startedAt: Date.now(),
      }),
      waitForHealth: async (port): Promise<HealthState> => ({
        healthy: true,
        version: '0.9.0-beta.5',
        runtime: {
          app_build: '0.9.0-beta.5',
          server_build: '0.9.0-beta.5',
          pack_id: port === 9951 ? runtime.packId : null,
          effective_device: port === 9951 ? null : 'cpu',
        },
        engineStatus: port === 9951
          ? {
              current: 'whisper',
              status: 'error',
              error_code: 'cuda_unavailable',
              message: 'The selected model could not initialize the CUDA runtime.',
            }
          : { current: 'whisper', status: 'ready' },
      }),
      getHealthState: async () => ({ healthy: true }),
    });

    await manager.start();
    stopPolling(manager);

    expect(spawnIndex).toBe(2);
    expect(releaseCalls).toBe(2);
  });

  test('deduplicates concurrent in-flight lease releases while sharing one active release', async () => {
    const runtime: ValidatedGpuRuntime = {
      packId: 'pack-lease-inflight',
      directory: 'C:/mock-gpu-pack',
      ctranslate2BuildId: 'ct2-4.6.3',
    };
    let releaseCalls = 0;
    let firstReleaseStarted!: () => void;
    const releaseStarted = new Promise<void>((resolve) => {
      firstReleaseStarted = resolve;
    });
    let resolveFirstRelease!: () => void;
    const firstReleaseGate = new Promise<void>((resolve) => {
      resolveFirstRelease = resolve;
    });
    const gpuPack: GpuPackManager = {
      getState: async () => ({ status: 'ready', packId: runtime.packId, restartRequired: true }),
      install: async () => ({ status: 'ready', packId: runtime.packId, restartRequired: true }),
      repair: async () => ({ status: 'ready', packId: runtime.packId, restartRequired: true }),
      remove: async () => ({ status: 'missing', packId: runtime.packId, downloadBytes: 0 }),
      getValidatedRuntime: async () => runtime,
      acquireRuntime: async () => ({
        runtime,
        bindServerPid: async () => {},
        release: async () => {
          releaseCalls += 1;
          firstReleaseStarted();
          await firstReleaseGate;
        },
      }),
      onStateChange: () => () => {},
    };

    const alive = new Set<number>([35101, 35102]);
    const gpuChild = new MockChildProcess(35101);
    const cpuChild = new MockChildProcess(35102);
    let spawnIndex = 0;

    globalThis.fetch = (async () => {
      alive.delete(35101);
      gpuChild.emit('exit', 0, null);
      return new Response(JSON.stringify({ status: 'shutting_down' }), { status: 200 });
    }) as unknown as typeof fetch;

    const manager = new ServerManager(gpuPack, {
      isPackaged: true,
      appVersion: '0.9.0-beta.5',
      healthPollIntervalMs: 5000,
      isProcessAlive: (pid) => alive.has(pid),
      isOwnedServerProcess: async () => true,
      readPidFile: () => null,
      waitForProcessExit: async (pid) => {
        if (pid === 35101) {
          await releaseStarted;
        }
        return !alive.has(pid);
      },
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
      spawn: (() => (spawnIndex++ === 0 ? gpuChild : cpuChild) as unknown) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({
        pid: spawnIndex === 1 ? 35101 : 35102,
        port: 9970 + spawnIndex,
        startedAt: Date.now(),
      }),
      waitForHealth: async (port): Promise<HealthState> => ({
        healthy: true,
        version: '0.9.0-beta.5',
        runtime: {
          app_build: '0.9.0-beta.5',
          server_build: '0.9.0-beta.5',
          pack_id: port === 9971 ? runtime.packId : null,
          effective_device: port === 9971 ? null : 'cpu',
        },
        engineStatus: port === 9971
          ? {
              current: 'whisper',
              status: 'error',
              error_code: 'cuda_unavailable',
              message: 'The selected model could not initialize the CUDA runtime.',
            }
          : { current: 'whisper', status: 'ready' },
      }),
      getHealthState: async () => ({ healthy: true }),
    });

    const startPromise = manager.start();
    await releaseStarted;
    // Allow shutdown to reach its release while the exit-triggered release is still pending.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(releaseCalls).toBe(1);
    resolveFirstRelease();
    await startPromise;
    stopPolling(manager);

    expect(spawnIndex).toBe(2);
    expect(releaseCalls).toBe(1);
  });

  test('removes GPU env keys case-insensitively before spawning CPU fallback', async () => {
    const prevLowerDir = process.env.murmur_gpu_runtime_dir;
    const prevMixedPack = process.env.Murmur_Gpu_Pack_Id;
    process.env.murmur_gpu_runtime_dir = 'C:/inherited-lowercase-gpu';
    process.env.Murmur_Gpu_Pack_Id = 'inherited-mixed-pack';

    try {
      const gpuPack = createGpuPackStub('pack-env-case');
      const alive = new Set<number>([36001, 36002]);
      const gpuChild = new MockChildProcess(36001, (sig) => {
        if (sig === 'SIGTERM' || sig === 'SIGKILL') {
          alive.delete(36001);
          gpuChild.emit('exit', 0, sig);
        }
      });
      const cpuChild = new MockChildProcess(36002);
      const spawnEnvs: NodeJS.ProcessEnv[] = [];
      let spawnIndex = 0;

      globalThis.fetch = (async () => {
        throw new Error('shutdown refused');
      }) as unknown as typeof fetch;

      const manager = new ServerManager(gpuPack.manager, {
        isPackaged: true,
        appVersion: '0.9.0-beta.5',
        healthPollIntervalMs: 5000,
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
          pid: spawnIndex === 1 ? 36001 : 36002,
          port: 9960 + spawnIndex,
          startedAt: Date.now(),
        }),
        waitForHealth: async (port): Promise<HealthState> => ({
          healthy: true,
          version: '0.9.0-beta.5',
          runtime: {
            app_build: '0.9.0-beta.5',
            server_build: '0.9.0-beta.5',
            pack_id: port === 9961 ? 'pack-env-case' : null,
            effective_device: port === 9961 ? null : 'cpu',
          },
          engineStatus: port === 9961
            ? {
                current: 'whisper',
                status: 'error',
                error_code: 'cuda_unavailable',
                message: 'The selected model could not initialize the CUDA runtime.',
              }
            : { current: 'whisper', status: 'ready' },
        }),
        getHealthState: async () => ({ healthy: true }),
      });

      await manager.start();
      stopPolling(manager);

      expect(spawnEnvs).toHaveLength(2);
      expect(spawnEnvs[0].MURMUR_GPU_RUNTIME_DIR).toBe('C:/mock-gpu-pack');
      expect(spawnEnvs[0].MURMUR_GPU_PACK_ID).toBe('pack-env-case');
      const cpuGpuKeys = Object.keys(spawnEnvs[1]).filter(
        (key) => key.toUpperCase() === 'MURMUR_GPU_RUNTIME_DIR' || key.toUpperCase() === 'MURMUR_GPU_PACK_ID',
      );
      expect(cpuGpuKeys).toEqual([]);
      expect(spawnEnvs[1].MURMUR_WHISPER_DEVICE).toBe('cpu');
    } finally {
      if (prevLowerDir === undefined) delete process.env.murmur_gpu_runtime_dir;
      else process.env.murmur_gpu_runtime_dir = prevLowerDir;
      if (prevMixedPack === undefined) delete process.env.Murmur_Gpu_Pack_Id;
      else process.env.Murmur_Gpu_Pack_Id = prevMixedPack;
    }
  });
});
