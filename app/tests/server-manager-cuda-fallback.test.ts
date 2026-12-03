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
import { IPC_CHANNELS } from '../src/shared/constants.js';
import {
  formatReadinessMessage,
  getReadinessMessage,
  resolveServerReadinessErrorCode,
} from '../src/shared/readiness-messages.js';

const userDataDir = mkdtempSync(join(tmpdir(), 'eve-server-manager-cuda-fallback-'));
afterAll(() => rmSync(userDataDir, { recursive: true, force: true }));

mock.module('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getVersion: () => '0.9.0-beta.4',
    isPackaged: true,
  },
  BrowserWindow: class {},
}));

const { ServerManager } = await import('../src/main/services/server-manager.js');
const { CPU_FALLBACK_MODEL } = await import('../src/main/services/server-startup.js');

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
      appVersion: '0.9.0-beta.4',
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
            version: '0.9.0-beta.4',
            runtime: {
              app_build: '0.9.0-beta.4',
              server_build: '0.9.0-beta.4',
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
          version: '0.9.0-beta.4',
          runtime: {
            app_build: '0.9.0-beta.4',
            server_build: '0.9.0-beta.4',
            pack_id: null,
            effective_device: 'cpu',
          },
          engineStatus: { current: 'whisper', status: 'loading' },
        };
      },
      getHealthState: async (): Promise<HealthState> => ({
        healthy: true,
        version: '0.9.0-beta.4',
        runtime: {
          app_build: '0.9.0-beta.4',
          server_build: '0.9.0-beta.4',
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
    // Exit handler + stopOnce share an in-flight release and may retry after settlement.
    expect(gpuPack.stats().releaseCount).toBeGreaterThanOrEqual(1);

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
          app_build: '0.9.0-beta.4',
          server_build: '0.9.0-beta.4',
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
      appVersion: '0.9.0-beta.4',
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
        version: '0.9.0-beta.4',
        runtime: {
          app_build: '0.9.0-beta.4',
          server_build: '0.9.0-beta.4',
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
            version: '0.9.0-beta.4',
            runtime: {
              app_build: '0.9.0-beta.4',
              server_build: '0.9.0-beta.4',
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
          version: '0.9.0-beta.4',
          runtime: {
            app_build: '0.9.0-beta.4',
            server_build: '0.9.0-beta.4',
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
      appVersion: '0.9.0-beta.4',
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
        version: '0.9.0-beta.4',
        runtime: {
          app_build: '0.9.0-beta.4',
          server_build: '0.9.0-beta.4',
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
        version: '0.9.0-beta.4',
        runtime: {
          app_build: '0.9.0-beta.4',
          server_build: '0.9.0-beta.4',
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
      appVersion: '0.9.0-beta.4',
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
        version: '0.9.0-beta.4',
        runtime: {
          app_build: '0.9.0-beta.4',
          server_build: '0.9.0-beta.4',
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
        version: '0.9.0-beta.4',
        runtime: {
          app_build: '0.9.0-beta.4',
          server_build: '0.9.0-beta.4',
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
      appVersion: '0.9.0-beta.4',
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
        version: '0.9.0-beta.4',
        runtime: {
          app_build: '0.9.0-beta.4',
          server_build: '0.9.0-beta.4',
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
      [{ status: 'stopping', managed: true }, 'engine_not_ready'],
      [{ status: 'starting', managed: true }, 'engine_not_ready'],
      [{ status: 'error', managed: true, error: 'Failed to start server' }, 'engine_failed'],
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
        pasteHelper: { foreground: async () => null },
        serverManager: { getState: () => serverState },
        log: { error: () => {}, warn: () => {}, info: () => {} },
        IPC_CHANNELS,
        formatReadinessMessage,
        getReadinessMessage,
        resolveServerReadinessErrorCode,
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

  test('retries a settled lease release when exit resolves after a swallowed failure before stop completes', async () => {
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
          // Simulates RuntimeLease.release() swallowing an unlink error on the first call and resolving.
          if (releaseCalls === 1) {
            firstReleaseSettled();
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
      appVersion: '0.9.0-beta.4',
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
        version: '0.9.0-beta.4',
        runtime: {
          app_build: '0.9.0-beta.4',
          server_build: '0.9.0-beta.4',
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
      appVersion: '0.9.0-beta.4',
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
        version: '0.9.0-beta.4',
        runtime: {
          app_build: '0.9.0-beta.4',
          server_build: '0.9.0-beta.4',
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
    // Allow stopOnce to reach releaseRuntimeLease while the exit-triggered release is still pending.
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
        appVersion: '0.9.0-beta.4',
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
          version: '0.9.0-beta.4',
          runtime: {
            app_build: '0.9.0-beta.4',
            server_build: '0.9.0-beta.4',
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
