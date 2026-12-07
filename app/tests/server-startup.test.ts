import { afterAll, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import type { GpuPackManager, RuntimeLease, ValidatedGpuRuntime } from '../src/main/services/gpu-pack-manager.js';
import type { ServerManagerDeps } from '../src/main/services/server-manager.js';
import {
  START_HEALTH_TIMEOUT_MS,
  START_PID_TIMEOUT_MS,
  waitForPidFile,
} from '../src/main/services/server-startup.js';
import { buildChildEnvironment } from '../src/main/services/server-environment.js';
import { IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S } from '../src/shared/constants.js';
import {
  formatReadinessMessage,
  getModelProgressPhase,
  getReadinessMessage,
  selectReadinessFailure,
} from '../src/shared/readiness-messages.js';
import { DEFAULT_SETTINGS } from '../src/shared/types.js';
import { CaptureSession } from '../src/main/services/capture-session.js';
import {
  TranscriptionConnectionCancelledError,
  TranscriptionService,
} from '../src/main/services/transcription.js';
import { mainFunctions, recordingGlobals, speechServer } from './support/recording-shell.js';

const userDataDir = mkdtempSync(join(tmpdir(), 'eve-server-startup-'));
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

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const settingsModuleUrl = new URL('../src/main/services/settings.ts', import.meta.url).href;
const handlersModuleUrl = new URL('../src/main/ipc/handlers.ts', import.meta.url).href;

const PID_FILE = {
  pid: 19736,
  port: 63328,
  startedAt: 30_001,
};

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

function fakeClock() {
  let elapsed = 0;
  return {
    now: () => elapsed,
    sleep: async (milliseconds: number) => {
      elapsed += milliseconds;
    },
    elapsed: () => elapsed,
  };
}

function stopPolling(manager: InstanceType<typeof ServerManager>): void {
  (manager as unknown as { stopHealthPolling: () => void }).stopHealthPolling();
}

function createGpuPackStub(packId = 'startup-pack') {
  const runtime: ValidatedGpuRuntime = {
    packId,
    directory: 'C:/mock-gpu-pack',
    ctranslate2BuildId: 'ct2-4.6.3',
  };
  const boundPids: number[] = [];
  let releaseCount = 0;

  const lease: RuntimeLease = {
    runtime,
    bindServerPid: async (pid: number) => {
      boundPids.push(pid);
    },
    release: async () => {
      releaseCount += 1;
    },
  };

  const manager: GpuPackManager = {
    getState: async () => ({ status: 'ready', packId, restartRequired: false }),
    install: async () => ({ status: 'ready', packId, restartRequired: false }),
    repair: async () => ({ status: 'ready', packId, restartRequired: false }),
    remove: async () => ({ status: 'missing', packId, downloadBytes: 0 }),
    getValidatedRuntime: async () => runtime,
    acquireRuntime: async () => lease,
    onStateChange: () => () => {},
  };

  return { manager, boundPids, releaseCount: () => releaseCount };
}

function runIsolatedSettingsProbe<T>(profileDir: string, probeCode: string): T {
  const script = `
    import { mock } from 'bun:test';
    const userDataDir = process.env.EVE_TEST_USER_DATA;
    const handlers = new Map();
    const electronMock = {
      app: {
        getPath: () => userDataDir,
        getVersion: () => '0.9.0-beta.5',
        isPackaged: true,
        getLoginItemSettings: () => ({ openAtLogin: false }),
        setLoginItemSettings: () => {},
        on: () => {},
      },
      BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
      ClipboardItem: class {},
      clipboard: {},
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) },
      ipcMain: {
        on: () => {},
        handle: (channel, handler) => handlers.set(channel, handler),
      },
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
      powerMonitor: { on: () => {}, removeListener: () => {} },
      screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
      shell: { openExternal: async () => {} },
    };
    mock.module('electron', () => ({ ...electronMock, default: electronMock }));
    const settingsService = await import(${JSON.stringify(settingsModuleUrl)});
    const handlersModule = await import(${JSON.stringify(handlersModuleUrl)});
    const result = await (${probeCode})(settingsService, handlersModule, handlers);
    if (result !== undefined) process.stdout.write(JSON.stringify(result));
  `;
  const proc = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: appRoot,
    env: { ...process.env, EVE_TEST_USER_DATA: profileDir },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (proc.exitCode !== 0) {
    throw new Error(`Settings probe failed (${proc.exitCode}): ${proc.stderr.toString()}`);
  }
  const stdout = proc.stdout.toString().trim();
  return (stdout ? JSON.parse(stdout) : undefined) as T;
}

describe('packaged server startup timing', () => {
  test('accepts a PID file that appears after the former 30-second boundary', async () => {
    const clock = fakeClock();
    const result = await waitForPidFile(
      () => (clock.elapsed() > 30_000 ? PID_FILE : null),
      START_PID_TIMEOUT_MS,
      0,
      clock,
    );

    expect(result).toEqual(PID_FILE);
    expect(clock.elapsed()).toBeGreaterThan(30_000);
    expect(clock.elapsed()).toBeLessThanOrEqual(START_PID_TIMEOUT_MS);
  });

  test('caps a non-aligned timeout without extending the bounded wait', async () => {
    const clock = fakeClock();
    const result = await waitForPidFile(() => null, 30_001, undefined, clock);

    expect(result).toBeNull();
    expect(clock.elapsed()).toBe(30_001);
    expect(START_PID_TIMEOUT_MS).toBe(180_000);
    expect(START_HEALTH_TIMEOUT_MS).toBe(180_000);
  });

  test.each([true, false])(
    'verifies PID ownership before health readiness in ServerManager startup (owned: %p)',
    async (owned) => {
      const events: string[] = [];
      const childPid = 41001;
      const reportedPid = 41002;
      let childAlive = true;
      let healthChecks = 0;
      const gpuPack = createGpuPackStub();
      const child = new MockChildProcess(childPid, (signal) => {
        if (signal === 'SIGTERM' || signal === 'SIGKILL') {
          childAlive = false;
          child.emit('exit', 0, signal);
        }
      });

      const manager = new ServerManager(gpuPack.manager, {
        isPackaged: true,
        appVersion: '0.9.0-beta.5',
        readPidFile: () => null,
        isProcessAlive: (pid) => ((pid === childPid || pid === reportedPid) ? childAlive : false),
        waitForProcessExit: async (pid) => (pid === childPid ? !childAlive : true),
        getServerCommand: () => ({
          command: 'python.exe',
          args: ['main.py'],
          cwd: 'C:/mock-server',
          env: {},
          directRuntimeProcess: true,
        }),
        spawn: (() => child as unknown) as ServerManagerDeps['spawn'],
        waitForPidFile: async () => {
          events.push('waitForPidFile');
          return { pid: reportedPid, port: 9650, startedAt: Date.now() };
        },
        isOwnedServerProcess: async (pid) => {
          events.push(`isOwnedServerProcess:${pid}`);
          return owned;
        },
        waitForHealth: async (port) => {
          events.push(`waitForHealth:${port}`);
          healthChecks += 1;
          return {
            healthy: true,
            version: '0.9.0-beta.5',
            runtime: { app_build: '0.9.0-beta.5', server_build: '0.9.0-beta.5', pack_id: 'startup-pack' },
          };
        },
        getHealthState: async () => {
          healthChecks += 1;
          return { healthy: true };
        },
      });

      try {
        await manager.start();
        if (owned) {
          expect(events).toEqual([
            'waitForPidFile',
            `isOwnedServerProcess:${reportedPid}`,
            'waitForHealth:9650',
          ]);
          expect(gpuPack.boundPids).toEqual([childPid, reportedPid]);
          expect(manager.getState().status).toBe('running');
        } else {
          expect(events).toEqual(['waitForPidFile', `isOwnedServerProcess:${reportedPid}`]);
          expect(healthChecks).toBe(0);
          expect(gpuPack.boundPids).toEqual([childPid]);
          expect(child.signals).toContain('SIGTERM');
          expect(gpuPack.releaseCount()).toBe(1);
          expect(manager.getState()).toMatchObject({
            status: 'error',
            error: 'Server process ownership could not be verified',
          });
        }
      } finally {
        stopPolling(manager);
      }
    },
  );

  test('keeps packaged recording on discovered managed readiness and ignores external URLs', async () => {
    const script = mainFunctions('dispatch', 'startRecording');
    const localFallbackServer = await speechServer((type, send) => {
      if (type === 'start') send({ frame: 'control', type: 'ready' });
    });
    const managedServer = await speechServer((type, send) => {
      if (type === 'start') send({ frame: 'control', type: 'ready' });
    });

    const invokeStartRecording = async (
      isPackaged: boolean,
      serverState: Record<string, unknown> | undefined,
      settingsOverrides: Record<string, unknown> = {},
    ) => {
      const warnings: Array<{ code: string; message: string }> = [];
      let overlaySessionStarted = false;
      const noop = () => {};
      const settings = { ...DEFAULT_SETTINGS, ...settingsOverrides };
      await runInNewContext(`${script}\nstartRecording('normal', 'quick');`, {
        IPC_CHANNELS,
        LONG_SILENCE_TIMEOUT_S,
        DEFAULT_SETTINGS,
        app: { isPackaged },
        serverManager: serverState ? { getState: () => serverState } : null,
        overlayWindow: { isDestroyed: () => false, webContents: { send: noop } },
        ...recordingGlobals(),
        overlaySessionGeneration: 0,
        currentRecordingState: { state: 'idle' },
        recordingPerfTraceId: undefined,
        transcriptionService: null,
        captureSession: null,
        latestTranscription: null,
        LOCAL_SERVER_URL: localFallbackServer.url,
        autoPasteEnabled: false,
        deliveryMode: 'copy_only',
        resolveDictationTarget: (practice: unknown) => (practice === false ? undefined : practice ?? null),
        getModelProgressPhase,
        getReadinessMessage,
        formatReadinessMessage,
        selectReadinessFailure,
        showTransientOverlayError: (code: string, message: string) => warnings.push({ code, message }),
        beginOverlaySession: () => {
          overlaySessionStarted = true;
          return 1;
        },
        isPerfTraceEnabled: () => false,
        perfTraceManager: { startTrace: () => null, mark: noop, completeTrace: noop },
        getSettings: () => settings,
        getSetting: (key: string) => settings[key as keyof typeof settings],
        updateConnectionState: noop,
        sendOverlayRecordingState: noop,
        updateRecordingState: noop,
        updateTranscription: noop,
        positionOverlayOnActiveDisplay: noop,
        showOverlay: noop,
        scheduleOverlayDismiss: noop,
        TranscriptionService,
        TranscriptionConnectionCancelledError,
        CaptureSession,
        log: { info: noop, warn: noop, error: noop, debug: noop },
      });
      return { warnings, overlaySessionStarted };
    };

    try {
      const missingWsUrl = await invokeStartRecording(
        true,
        { status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'ready' } },
        { useExternalServer: true, serverUrl: localFallbackServer.url },
      );
      expect(missingWsUrl.overlaySessionStarted).toBeFalse();
      expect(missingWsUrl.warnings.map((w) => w.code)).toEqual(['connecting']);
      expect(localFallbackServer.received).toEqual([]);

      const unreadyEngine = await invokeStartRecording(true, {
        status: 'running',
        managed: true,
        wsUrl: managedServer.url,
        engineStatus: { current: 'whisper', status: 'loading' },
      });
      expect(unreadyEngine.overlaySessionStarted).toBeFalse();
      expect(unreadyEngine.warnings.map((w) => w.code)).toEqual(['engine_not_ready']);
      expect(managedServer.received).toEqual([]);

      const packagedReady = await invokeStartRecording(true, {
        status: 'running',
        managed: true,
        wsUrl: managedServer.url,
        engineStatus: { current: 'whisper', status: 'ready' },
      });
      expect(packagedReady.overlaySessionStarted).toBeTrue();
      expect(packagedReady.warnings).toEqual([]);
      expect(managedServer.received).toEqual(['start']);
      expect(localFallbackServer.received).toEqual([]);

      const devFallback = await invokeStartRecording(false, undefined);
      expect(devFallback.overlaySessionStarted).toBeTrue();
      expect(localFallbackServer.received).toEqual(['start']);
    } finally {
      localFallbackServer.close();
      managedServer.close();
    }
  });

  test('ignores legacy external endpoint keys in public settings and IPC updates', () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'eve-settings-external-keys-'));
    try {
      writeFileSync(
        join(profileDir, 'settings.json'),
        JSON.stringify({
          serverUrl: 'http://192.0.2.50:8765',
          useExternalServer: true,
          appearance: 'light',
        }),
      );

      const probe = runIsolatedSettingsProbe<{
        settings: Record<string, unknown>;
        serverUrlError: string | null;
        useExternalError: string | null;
      }>(
        profileDir,
        `async (svc, handlersMod, handlers) => {
          handlersMod.setupIpcHandlers();
          const updateHandler = handlers.get(${JSON.stringify(IPC_CHANNELS.UPDATE_SETTING)});
          const tryUpdate = (key, value) => {
            try {
              updateHandler({ sender: {} }, key, value);
              return null;
            } catch (error) {
              return error instanceof Error ? error.message : String(error);
            }
          };
          return {
            settings: svc.getSettings(),
            serverUrlError: tryUpdate('serverUrl', 'http://192.0.2.99:9000'),
            useExternalError: tryUpdate('useExternalServer', true),
          };
        }`,
      );

      expect(probe.settings.appearance).toBe('light');
      expect('serverUrl' in probe.settings).toBeFalse();
      expect('useExternalServer' in probe.settings).toBeFalse();
      expect(Object.keys(probe.settings).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
      expect(probe.serverUrlError).toBe('Unknown setting');
      expect(probe.useExternalError).toBe('Unknown setting');
    } finally {
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  test('keeps one definitive PATH and binds localhost 127.0.0.1 when starting packaged server', async () => {
    const childEnvironment = buildChildEnvironment(
      {
        Path: 'system-path',
        KEEP_ME: 'base-value',
        MURMUR_HOST: '0.0.0.0',
      },
      {
        PATH: 'torch-path;system-path',
        path: 'stale-case-variant',
        SERVER_ONLY: 'server-value',
      },
      { MURMUR_HOST: '127.0.0.1', MURMUR_PORT: '0' },
    );

    const pathKeys = Object.keys(childEnvironment).filter(
      (key) => key.toLowerCase() === 'path',
    );
    expect(pathKeys).toEqual(['PATH']);
    expect(childEnvironment.PATH).toBe('torch-path;system-path');
    expect(childEnvironment.KEEP_ME).toBe('base-value');
    expect(childEnvironment.SERVER_ONLY).toBe('server-value');
    expect(childEnvironment.MURMUR_HOST).toBe('127.0.0.1');
    expect(childEnvironment.MURMUR_PORT).toBe('0');

    let spawnedEnv: NodeJS.ProcessEnv | undefined;
    const child = new MockChildProcess(42001);
    const manager = new ServerManager(undefined, {
      isPackaged: true,
      appVersion: '0.9.0-beta.5',
      readPidFile: () => null,
      isProcessAlive: (pid) => pid === 42001,
      isOwnedServerProcess: async () => true,
      getServerCommand: () => ({
        command: 'python.exe',
        args: ['main.py'],
        cwd: 'C:/mock-server',
        env: {
          PATH: 'pack-path;system-path',
          path: 'stale-path',
          MURMUR_HOST: '0.0.0.0',
          MURMUR_PORT: '8765',
        },
        directRuntimeProcess: true,
      }),
      spawn: ((_cmd: string, _args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
        spawnedEnv = options?.env;
        return child as unknown;
      }) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({ pid: 42001, port: 9651, startedAt: Date.now() }),
      waitForHealth: async () => ({
        healthy: true,
        version: '0.9.0-beta.5',
        runtime: { app_build: '0.9.0-beta.5', server_build: '0.9.0-beta.5', pack_id: null },
      }),
    });

    try {
      await manager.start();
      expect(spawnedEnv).toBeDefined();
      const spawnedPathKeys = Object.keys(spawnedEnv!).filter((key) => key.toLowerCase() === 'path');
      expect(spawnedPathKeys).toEqual(['PATH']);
      expect(spawnedEnv!.PATH).toBe('pack-path;system-path');
      expect(spawnedEnv!.MURMUR_HOST).toBe('127.0.0.1');
      expect(spawnedEnv!.MURMUR_PORT).toBe('0');
      expect(spawnedEnv!.MURMUR_PID_FILE).toBe(join(userDataDir, 'server.pid'));
      expect(spawnedEnv!.MURMUR_SETTINGS_FILE).toBe(join(userDataDir, 'server-settings.json'));
    } finally {
      stopPolling(manager);
    }
  });
});
