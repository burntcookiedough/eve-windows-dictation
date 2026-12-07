import { afterAll, afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import type { GpuPackManager, RuntimeLease, ValidatedGpuRuntime } from '../src/main/services/gpu-pack-manager.js';
import type { HealthState } from '../src/main/services/server-health.js';
import type { ServerManagerDeps } from '../src/main/services/server-manager.js';
import { formatDiagnosticLogEvent } from '../src/main/services/diagnostics-report.js';
import { addTransport, type LogEntry } from '../src/main/lib/logger.js';
import { GPU_STARTUP_TIMEOUT_MS } from '../src/main/services/server-startup.js';
import { GPU_FALLBACK_WARNING_PREFIX, IPC_CHANNELS } from '../src/shared/constants.js';
import type { ServerDiagnostics, ServerStatePayload } from '../src/shared/types.js';

const userDataDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'eve-contract-')));
afterAll(() => rmSync(userDataDir, { recursive: true, force: true }));

mock.module('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getVersion: () => '0.9.0-beta.6',
    isPackaged: true,
  },
  BrowserWindow: class {},
}));

const { ServerManager } = await import('../src/main/services/server-manager.js');
const { app: electronApp } = await import('electron');

class MockChild extends EventEmitter {
  pid: number;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  signals: Array<NodeJS.Signals | number | undefined> = [];
  onKill?: (sig: NodeJS.Signals | number | undefined) => void;
  constructor(pid: number, onKill?: (sig: NodeJS.Signals | number | undefined) => void) {
    super();
    this.pid = pid;
    this.onKill = onKill;
  }
  kill = (sig?: NodeJS.Signals | number) => {
    this.signals.push(sig);
    this.onKill?.(sig);
    return true;
  };
}

type PrivateManager = {
  getHealthState: (port: number, timeoutMs?: number) => Promise<HealthState>;
  startHealthPolling: (port: number, gpuDeadline?: number) => void;
  stopHealthPolling: () => void;
  updateStatus: (status: 'idle' | 'starting' | 'running' | 'stopping' | 'stopped' | 'error', error?: string) => void;
  replaceRuntimeLease: (next: RuntimeLease | null, pids: number[], identified: boolean) => Promise<void>;
  activeRuntimeLease: RuntimeLease | null;
  retainedRuntimeLeases: Map<RuntimeLease, { pids: number[]; identified: boolean }>;
  pidFile: { pid: number; port: number; startedAt: number } | null;
  startedAt: number | null;
  childProcess: unknown;
  managed: boolean;
};

const asPrivate = (m: InstanceType<typeof ServerManager>) => m as unknown as PrivateManager;

function restoreDescriptor(obj: object, prop: PropertyKey, desc: PropertyDescriptor | undefined): void {
  if (desc) Object.defineProperty(obj, prop, desc);
  else delete (obj as Record<PropertyKey, unknown>)[prop];
}

function makeRuntime(packId = 'pack-gpu-1', directory = 'C:\\mock-gpu-pack'): ValidatedGpuRuntime {
  return { packId, directory, ctranslate2BuildId: 'ct2-4.6.3' } as ValidatedGpuRuntime;
}

function makeGpuManager(opts: {
  packId?: string;
  leasePackId?: string;
  acquireResult?: 'lease' | 'null' | 'throws';
  bindThrows?: boolean;
  onRelease?: () => void | Promise<void>;
} = {}) {
  const runtime = makeRuntime(opts.packId);
  const leaseRuntime = opts.leasePackId ? makeRuntime(opts.leasePackId) : runtime;
  let releases = 0;
  const bound: Array<{ pid: number; role?: string }> = [];
  const lease: RuntimeLease = {
    runtime: leaseRuntime,
    bindServerPid: async (pid: number, role?: string) => {
      if (opts.bindThrows) throw new Error('bind rejected');
      bound.push({ pid, role });
    },
    release: async () => {
      releases += 1;
      await opts.onRelease?.();
    },
  };
  const manager: GpuPackManager = {
    getState: async () => ({ status: 'ready', packId: runtime.packId, restartRequired: true }),
    install: async () => ({ status: 'ready', packId: runtime.packId, restartRequired: true }),
    repair: async () => ({ status: 'ready', packId: runtime.packId, restartRequired: true }),
    remove: async () => ({ status: 'missing', packId: runtime.packId, downloadBytes: 0 }),
    getValidatedRuntime: async () => runtime,
    acquireRuntime: async () => {
      if (opts.acquireResult === 'throws') throw new Error('acquire failed');
      if (opts.acquireResult === 'null') return null;
      return lease;
    },
    onStateChange: () => () => {},
  };
  return { manager, runtime, lease, releases: () => releases, bound };
}

const origFetch = globalThis.fetch;
const origKill = process.kill;
afterEach(() => {
  globalThis.fetch = origFetch;
  process.kill = origKill;
});

describe('ServerManager characterization contracts (C1-C10)', () => {
  test('C1 Launch environment: GPU PATH prepend, session keys, TRANSFORMERS_CACHE strip, and missing executable release', async () => {
    const resDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'eve-res-')));
    const serverDir = path.join(resDir, 'server');
    const runtimePy = path.join(serverDir, '.runtime', 'python.exe');
    const sitePackages = path.join(serverDir, '.venv', 'Lib', 'site-packages');
    const prevResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    const prevCache = process.env.TRANSFORMERS_CACHE;
    const prevPath = process.env.PATH;
    const packagedApp = electronApp as unknown as { isPackaged: boolean };
    const prevPackaged = packagedApp.isPackaged;
    const existsSet = new Set([runtimePy, sitePackages]);
    const existsSpy = spyOn(fs, 'existsSync').mockImplementation((p) => existsSet.has(path.normalize(String(p))));
    const spawnCalls: Array<{ cmd: string; args: string[]; opts: { cwd?: string; stdio?: unknown; detached?: boolean; windowsHide?: boolean; env?: NodeJS.ProcessEnv } }> = [];

    try {
      packagedApp.isPackaged = true;
      Object.defineProperty(process, 'resourcesPath', { configurable: true, writable: true, value: resDir });
      process.env.TRANSFORMERS_CACHE = 'C:\\stale-transformers-cache';
      process.env.PATH = 'C:\\Windows\\System32';
      process.kill = (() => true) as typeof process.kill;

      const gpu = makeGpuManager({ packId: 'pack-c1' });
      const child = new MockChild(91001);
      const manager = new ServerManager(gpu.manager, {
        readPidFile: () => null,
        isProcessAlive: (pid) => pid === 91001,
        spawn: ((cmd: string, args: string[], opts: unknown) => {
          spawnCalls.push({ cmd, args, opts: opts as typeof spawnCalls[0]['opts'] });
          return child as unknown;
        }) as ServerManagerDeps['spawn'],
        waitForPidFile: async () => ({ pid: 91001, port: 51901, startedAt: Date.now() }),
        waitForHealth: async () => ({
          healthy: true,
          runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: 'pack-c1', effective_device: 'cuda' },
          engineStatus: { current: 'whisper', status: 'ready' },
        }),
      });
      await manager.start();
      asPrivate(manager).stopHealthPolling();

      expect(spawnCalls).toHaveLength(1);
      const { cmd, opts } = spawnCalls[0]!;
      expect(cmd).toBe(runtimePy);
      expect(opts).toMatchObject({
        cwd: serverDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
        windowsHide: true,
      });
      const env = opts.env!;
      const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path');
      expect(pathKeys).toEqual(['PATH']);
      expect(env.PATH!.startsWith(`${gpu.runtime.directory}${path.delimiter}`)).toBe(true);
      expect(env).toMatchObject({
        MURMUR_GPU_RUNTIME_DIR: gpu.runtime.directory,
        MURMUR_GPU_PACK_ID: 'pack-c1',
        MURMUR_APP_BUILD_ID: '0.9.0-beta.6',
        PYTHONNOUSERSITE: '1',
        PYTHONUTF8: '1',
        MURMUR_PID_FILE: path.join(userDataDir, 'server.pid'),
        MURMUR_SETTINGS_FILE: path.join(userDataDir, 'server-settings.json'),
        MURMUR_HOST: '127.0.0.1',
        MURMUR_PORT: '0',
      });
      expect(env.PYTHONPATH).toContain(sitePackages);
      expect('TRANSFORMERS_CACHE' in env).toBe(false);

      // Missing site-packages -> error and lease released once
      existsSet.delete(sitePackages);
      const gpuNoSite = makeGpuManager({ packId: 'pack-nosite' });
      const mNoSite = new ServerManager(gpuNoSite.manager, { readPidFile: () => null });
      await mNoSite.start();
      expect(mNoSite.getState()).toMatchObject({ status: 'error', error: 'Cannot find server executable' });
      expect(gpuNoSite.releases()).toBe(1);

      // Neither interpreter present -> error and lease released once
      existsSet.clear();
      const gpuNone = makeGpuManager({ packId: 'pack-none' });
      const mNone = new ServerManager(gpuNone.manager, { readPidFile: () => null });
      await mNone.start();
      expect(mNone.getState()).toMatchObject({ status: 'error', error: 'Cannot find server executable' });
      expect(gpuNone.releases()).toBe(1);
    } finally {
      existsSpy.mockRestore();
      packagedApp.isPackaged = prevPackaged;
      restoreDescriptor(process, 'resourcesPath', prevResources);
      if (prevCache === undefined) delete process.env.TRANSFORMERS_CACHE;
      else process.env.TRANSFORMERS_CACHE = prevCache;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      rmSync(resDir, { recursive: true, force: true });
    }
  });

  test('C2 Snapshot publication: dedup, recovery, eager 4-field update, version preservation, uptime, and model error log', async () => {
    const origInterval = Object.getOwnPropertyDescriptor(globalThis, 'setInterval');
    let pollCb: (() => Promise<void>) | undefined;
    Object.defineProperty(globalThis, 'setInterval', {
      configurable: true, writable: true,
      value: ((fn: () => Promise<void>) => { pollCb = fn; return 1 as unknown as ReturnType<typeof setInterval>; }) as typeof setInterval,
    });
    let alive = true;
    const manager = new ServerManager(undefined, {
      isPackaged: false,
      isProcessAlive: () => alive,
    });
    const priv = asPrivate(manager);
    const startedAt = Date.now() - 1000;
    priv.pidFile = { pid: 92001, port: 51902, startedAt };
    priv.startedAt = startedAt;
    const sent: ServerStatePayload[] = [];
    manager.setMainWindow({
      isDestroyed: () => false,
      webContents: { send: (ch: string, payload: ServerStatePayload) => { if (ch === IPC_CHANNELS.SERVER_STATE_CHANGE) sent.push(payload); } },
    } as unknown as BrowserWindow);

    const logEntries: LogEntry[] = [];
    let transportActive = true;
    addTransport((entry) => { if (transportActive) logEntries.push(entry); });

    const diag1: ServerDiagnostics = {
      generated_at: 't1', cuda: { available: false, device: 'cpu' },
      cuda_dlls: { available: false }, nvidia_driver: { available: false }, vc_redist: { required: false }, warnings: [],
    };
    const diag2: ServerDiagnostics = { ...diag1, generated_at: 't2' };
    let nextHealth: HealthState = {
      healthy: true, version: '1.2.3', diagnostics: diag1,
      modelDownload: { model: 'small', size_gb: 0.5, status: 'downloading', phase: 'downloading', downloaded_bytes: 10 },
      engineStatus: { current: 'whisper', status: 'error', error_code: 'offline_cache_miss' },
      runtime: { app_build: '0.9', server_build: '0.9', pack_id: null, effective_device: 'cpu' },
    };
    priv.getHealthState = async () => nextHealth;

    try {
      priv.updateStatus('running');
      priv.startHealthPolling(51902);
      await pollCb?.();
      const countAfterFirst = sent.length;
      expect(manager.getState().version).toBe('1.2.3');
      expect(manager.getState().uptime).toBeGreaterThan(0);

      // Repeated identical health -> no extra broadcast; model error logged once
      await pollCb?.();
      expect(sent.length).toBe(countAfterFirst);
      expect(logEntries.filter((e) => e.message === 'Speech model preparation failed')).toHaveLength(1);

      // All 4 fields change together -> all 4 update (quirk e)
      nextHealth = {
        healthy: true, version: '1.2.3', diagnostics: diag2,
        modelDownload: { model: 'small', size_gb: 0.5, status: 'ready', phase: 'ready' },
        engineStatus: { current: 'whisper', status: 'error', error_code: 'download_failed' },
        runtime: { app_build: '0.9', server_build: '0.9', pack_id: null, effective_device: 'cuda' },
      };
      await pollCb?.();
      expect(sent.length).toBe(countAfterFirst + 1);
      const expectedFourFields = {
        diagnostics: diag2,
        modelDownload: { status: 'ready' },
        engineStatus: { error_code: 'download_failed' },
        runtime: { effective_device: 'cuda' },
      };
      expect(sent.at(-1)).toMatchObject(expectedFourFields);
      expect(manager.getState()).toMatchObject(expectedFourFields);
      expect(logEntries.filter((e) => e.message === 'Speech model preparation failed')).toHaveLength(2);

      // Health failure keeps version (quirk a), uptime undefined when error
      nextHealth = { healthy: false };
      await pollCb?.();
      expect(manager.getState()).toMatchObject({ status: 'error', version: '1.2.3', uptime: undefined });

      // Recovery produces 1 broadcast
      const beforeRecover = sent.length;
      nextHealth = { healthy: true, version: '1.2.3' };
      await pollCb?.();
      expect(sent.length).toBe(beforeRecover + 1);
      expect(manager.getState().status).toBe('running');

      // Process loss keeps version (quirk a)
      alive = false;
      await pollCb?.();
      expect(manager.getState()).toMatchObject({ status: 'error', error: 'Server process exited unexpectedly', version: '1.2.3' });
    } finally {
      transportActive = false;
      priv.stopHealthPolling();
      restoreDescriptor(globalThis, 'setInterval', origInterval);
    }
  });

  test('C3 Log capture: close flush, 500 cap, launch reset, 50/tick batching, destroyed drop, and copy isolation', async () => {
    const origTimeout = Object.getOwnPropertyDescriptor(globalThis, 'setTimeout');
    const logTimers: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    Object.defineProperty(globalThis, 'setTimeout', {
      configurable: true, writable: true,
      value: ((fn: () => void, ms?: number, ...rest: unknown[]) => {
        if (ms === 50) { logTimers.push(fn); return (logTimers.length + 100) as unknown as ReturnType<typeof setTimeout>; }
        return realSetTimeout(fn, ms, ...rest);
      }) as typeof setTimeout,
    });

    const children: MockChild[] = [];
    const manager = new ServerManager(undefined, {
      isPackaged: false,
      readPidFile: () => null,
      isProcessAlive: () => true,
      getServerCommand: () => ({ command: 'python', args: [], cwd: 'C:\\srv', env: {}, directRuntimeProcess: true }),
      spawn: (() => {
        const c = new MockChild(93001 + children.length);
        children.push(c);
        return c as unknown;
      }) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({ pid: 93001 + children.length - 1, port: 51903, startedAt: Date.now() }),
      waitForHealth: async () => ({ healthy: true }),
    });
    const sentLogs: string[] = [];
    let destroyed = false;
    manager.setMainWindow({
      isDestroyed: () => destroyed,
      webContents: { send: (ch: string, e: { message: string }) => { if (ch === IPC_CHANNELS.SERVER_LOG) sentLogs.push(e.message); } },
    } as unknown as BrowserWindow);

    try {
      await manager.start();
      asPrivate(manager).stopHealthPolling();
      const child1 = children[0]!;

      // Partial line flushed on close
      child1.stdout.emit('data', Buffer.from('partial-before-close'));
      expect(manager.getLogs()).toHaveLength(0);
      child1.emit('close');
      expect(manager.getLogs().map((l) => l.message)).toEqual(['partial-before-close']);
      logTimers.shift()?.();

      // Copy isolation
      const copy = manager.getLogs();
      copy.pop();
      expect(manager.getLogs()).toHaveLength(1);

      // 50/tick batching + 501 ring cap
      sentLogs.length = 0;
      const lines55 = Array.from({ length: 55 }, (_, i) => `b-${i}`).join('\n') + '\n';
      child1.stdout.emit('data', Buffer.from(lines55));
      expect(sentLogs).toHaveLength(0);
      logTimers.shift()?.();
      expect(sentLogs).toHaveLength(50);
      logTimers.shift()?.();
      expect(sentLogs).toHaveLength(55);

      // Destroyed window drops pending queue
      sentLogs.length = 0;
      child1.stdout.emit('data', Buffer.from('drop-1\ndrop-2\n'));
      destroyed = true;
      logTimers.shift()?.();
      expect(sentLogs).toHaveLength(0);
      destroyed = false;
      child1.stdout.emit('data', Buffer.from('keep-1\n'));
      logTimers.shift()?.();
      expect(sentLogs).toEqual(['keep-1']);

      // 501 total lines keeps newest 500
      const lines450 = Array.from({ length: 450 }, (_, i) => `cap-${i}`).join('\n') + '\n';
      child1.stdout.emit('data', Buffer.from(lines450));
      const allLogs = manager.getLogs();
      expect(allLogs).toHaveLength(500);
      expect(allLogs[0]!.message).toBe('b-8');
      expect(allLogs.at(-1)!.message).toBe('cap-449');

      // New launch clears logs
      asPrivate(manager).updateStatus('stopped');
      await manager.start();
      asPrivate(manager).stopHealthPolling();
      expect(manager.getLogs()).toHaveLength(0);
    } finally {
      asPrivate(manager).stopHealthPolling();
      restoreDescriptor(globalThis, 'setTimeout', origTimeout);
    }
  });

  test('C4 Adoption matrix, malformed PID strict throw, and activeRuntimeLease setter consumer retention', async () => {
    const cases = ['no_manager', 'null', 'throws', 'mismatch', 'bind_failed', 'bound'] as const;
    for (const mode of cases) {
      let alive = true;
      const signals: Array<{ pid: number; sig: unknown }> = [];
      process.kill = ((pid: number, sig?: NodeJS.Signals | number) => {
        signals.push({ pid, sig });
        if (sig === 'SIGKILL') alive = false;
        return true;
      }) as typeof process.kill;

      const gpu = makeGpuManager({
        packId: 'expected-pack',
        leasePackId: mode === 'mismatch' ? 'wrong-pack' : undefined,
        acquireResult: mode === 'null' ? 'null' : mode === 'throws' ? 'throws' : 'lease',
        bindThrows: mode === 'bind_failed',
      });
      const existing = { pid: 94001, port: 51904, startedAt: 10_000 };
      const deps: ServerManagerDeps = {
        isPackaged: mode !== 'no_manager',
        appVersion: '0.9.0-beta.6',
        readPidFile: () => existing,
        isProcessAlive: (pid) => pid === existing.pid && alive,
        isOwnedServerProcess: async () => true,
        getHealthState: async () => ({
          healthy: true,
          runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: 'expected-pack', effective_device: 'cuda' },
        }),
        waitForProcessExit: async () => !alive,
        getServerCommand: () => null,
      };
      const detMgr = new ServerManager(mode === 'no_manager' ? undefined : gpu.manager, deps);
      const detected = await detMgr.detectExisting();
      asPrivate(detMgr).stopHealthPolling();
      expect(signals).toHaveLength(0);
      expect(detected).toBe(mode === 'bound');
      expect(gpu.releases()).toBe(mode === 'mismatch' ? 1 : 0);
      if (mode === 'bound') expect(detMgr.getState()).toMatchObject({ status: 'running', managed: false });
      else if (mode === 'mismatch') expect(detMgr.getState().error).toBe('GPU runtime mismatch for existing server');
      else if (mode === 'bind_failed') expect(detMgr.getState().error).toBe('Failed to bind GPU lease to existing server');
      else expect(detMgr.getState().error).toBe('GPU runtime lease unavailable for existing server');

      if (mode !== 'bound' && mode !== 'no_manager') {
        alive = true;
        const startGpu = makeGpuManager({
          packId: 'expected-pack',
          leasePackId: mode === 'mismatch' ? 'wrong-pack' : undefined,
          acquireResult: mode === 'null' ? 'null' : mode === 'throws' ? 'throws' : 'lease',
          bindThrows: mode === 'bind_failed',
        });
        const startMgr = new ServerManager(startGpu.manager, deps);
        await startMgr.start();
        expect(signals.map((s) => s.sig)).toEqual(['SIGTERM', 'SIGKILL']);
        if (mode === 'mismatch' || mode === 'bind_failed') {
          expect(startGpu.releases()).toBe(1);
          expect(asPrivate(startMgr).activeRuntimeLease).toBeNull();
        }
      }
    }

    // Malformed PID file on disk throws from both detectExisting() and start() (quirk g)
    const pidFilePath = path.join(userDataDir, 'server.pid');
    writeFileSync(pidFilePath, '{bad json', 'utf-8');
    try {
      const m = new ServerManager(undefined, { isPackaged: false });
      await expect(m.detectExisting()).rejects.toThrow('Server PID state is invalid or inaccessible');
      await expect(m.start()).rejects.toThrow('Server PID state is invalid or inaccessible');
    } finally {
      rmSync(pidFilePath, { force: true });
    }

    // activeRuntimeLease setter keeps activeRuntimeConsumers intact (M19)
    let consumerAlive = true;
    const leaseA = makeGpuManager({ packId: 'a' }).lease;
    const gpuB = makeGpuManager({ packId: 'b' });
    const leaseMgr = new ServerManager(undefined, { isProcessAlive: () => consumerAlive });
    const priv = asPrivate(leaseMgr);
    await priv.replaceRuntimeLease(leaseA, [94099], true);
    priv.activeRuntimeLease = gpuB.lease;
    await priv.replaceRuntimeLease(null, [], false);
    expect(gpuB.releases()).toBe(0);
    expect(priv.retainedRuntimeLeases.has(gpuB.lease)).toBe(true);
    consumerAlive = false;
    await priv.replaceRuntimeLease(null, [], false);
    expect(gpuB.releases()).toBe(1);
    expect(priv.retainedRuntimeLeases.has(gpuB.lease)).toBe(false);
  });

  test('C5 Poll ordering: dead-with-healthy, identity drift, starting no-demote, call-time getHealthState, falsy interval, and overlap guard', async () => {
    const origInterval = Object.getOwnPropertyDescriptor(globalThis, 'setInterval');
    let pollCb: (() => Promise<void>) | undefined;
    let fakeIntervalId: unknown = 1;
    Object.defineProperty(globalThis, 'setInterval', {
      configurable: true, writable: true,
      value: ((fn: () => Promise<void>) => { pollCb = fn; return fakeIntervalId as ReturnType<typeof setInterval>; }) as typeof setInterval,
    });
    const packagedApp = electronApp as unknown as { isPackaged: boolean };
    const prevPackaged = packagedApp.isPackaged;
    packagedApp.isPackaged = true;

    try {
      // Starting + unhealthy does not demote; runtime drift errors in packaged, ignored in dev; call-time getHealthState; overlap guard
      let probeCalls = 0;
      const deferred = Promise.withResolvers<HealthState>();
      const mgr = new ServerManager(undefined, { isPackaged: true, isProcessAlive: () => true });
      const priv = asPrivate(mgr);
      priv.pidFile = { pid: 95001, port: 51905, startedAt: Date.now() };
      (priv as unknown as { runningRuntimeIdentity: unknown }).runningRuntimeIdentity = {
        app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: null,
      };

      priv.updateStatus('starting');
      priv.startHealthPolling(51905);
      // Reassign getHealthState AFTER startHealthPolling (M27)
      priv.getHealthState = async () => {
        probeCalls += 1;
        return deferred.promise;
      };
      // Invoke poll callback twice while first probe is pending (M29)
      const p1 = pollCb?.();
      const p2 = pollCb?.();
      expect(probeCalls).toBe(1);
      deferred.resolve({ healthy: false });
      await Promise.all([p1, p2]);
      expect(mgr.getState().status).toBe('starting');

      // Packaged identity drift -> error
      priv.updateStatus('running');
      priv.getHealthState = async () => ({
        healthy: true,
        runtime: { app_build: 'other', server_build: 'other', pack_id: null, effective_device: 'cpu' },
      });
      await pollCb?.();
      expect(mgr.getState()).toMatchObject({ status: 'error', error: 'Server runtime identity changed' });
      priv.stopHealthPolling();

      // Dev ignores drift
      const devMgr = new ServerManager(undefined, { isPackaged: false, isProcessAlive: () => true });
      const devPriv = asPrivate(devMgr);
      devPriv.pidFile = { pid: 95002, port: 51905, startedAt: Date.now() };
      (devPriv as unknown as { runningRuntimeIdentity: unknown }).runningRuntimeIdentity = {
        app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: null,
      };
      devPriv.updateStatus('running');
      devPriv.startHealthPolling(51905);
      devPriv.getHealthState = async () => ({
        healthy: true,
        runtime: { app_build: 'other', server_build: 'other', pack_id: null, effective_device: 'cpu' },
      });
      await pollCb?.();
      expect(devMgr.getState().status).toBe('running');
      devPriv.stopHealthPolling();

      // Dead process with healthy reply gives process-exited error and releases lease (M30)
      let c5Alive = true;
      const c5Gpu = makeGpuManager({ packId: 'pack-c5' });
      const deadMgr = new ServerManager(c5Gpu.manager, { isPackaged: false, isProcessAlive: () => c5Alive });
      const deadPriv = asPrivate(deadMgr);
      deadPriv.pidFile = { pid: 95003, port: 51905, startedAt: Date.now() };
      await deadPriv.replaceRuntimeLease(c5Gpu.lease, [95003], true);
      deadPriv.updateStatus('running');
      deadPriv.startHealthPolling(51905);
      deadPriv.getHealthState = async () => ({ healthy: true });
      c5Alive = false;
      await pollCb?.();
      expect(deadMgr.getState()).toMatchObject({ status: 'error', error: 'Server process exited unexpectedly' });
      expect(c5Gpu.releases()).toBe(1);
      deadPriv.stopHealthPolling();

      // Falsy interval still bumps generation on stopHealthPolling (M28)
      fakeIntervalId = null;
      const late = Promise.withResolvers<HealthState>();
      const falsyMgr = new ServerManager(undefined, { isPackaged: false, isProcessAlive: () => true });
      const falsyPriv = asPrivate(falsyMgr);
      falsyPriv.updateStatus('running');
      falsyPriv.startHealthPolling(51905);
      falsyPriv.getHealthState = async () => late.promise;
      const inFlight = pollCb?.();
      falsyPriv.stopHealthPolling();
      late.resolve({ healthy: true, version: 'stale-ignored' });
      await inFlight;
      expect(falsyMgr.getState().version).toBeUndefined();
    } finally {
      packagedApp.isPackaged = prevPackaged;
      restoreDescriptor(globalThis, 'setInterval', origInterval);
    }
  });

  test('C6 Deadline edge cases: error+cuda_unavailable falls back, mismatch/info do not, first byte count does not extend', async () => {
    const origInterval = Object.getOwnPropertyDescriptor(globalThis, 'setInterval');
    let pollCb: (() => Promise<void>) | undefined;
    Object.defineProperty(globalThis, 'setInterval', {
      configurable: true, writable: true,
      value: ((fn: () => Promise<void>) => { pollCb = fn; return 1 as unknown as ReturnType<typeof setInterval>; }) as typeof setInterval,
    });

    const shutdownCalls: string[] = [];
    globalThis.fetch = (async (url) => {
      shutdownCalls.push(String(url));
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    try {
      const runPollCase = async (healths: Array<{ at: number; health: HealthState }>) => {
        shutdownCalls.length = 0;
        let now = 0;
        let spawns = 0;
        const gpu = makeGpuManager({ packId: 'pack-c6' });
        const mgr = new ServerManager(gpu.manager, {
          isPackaged: true, appVersion: '0.9.0-beta.6', monotonicNow: () => now,
          readPidFile: () => null, isProcessAlive: () => true,
          isOwnedServerProcess: async () => true, waitForProcessExit: async () => true,
          getServerCommand: () => ({ command: 'py', args: [], cwd: 'C:\\srv', env: {}, directRuntimeProcess: true }),
          spawn: (() => { spawns += 1; return new MockChild(96000 + spawns) as unknown; }) as ServerManagerDeps['spawn'],
          waitForPidFile: async () => ({ pid: 96000 + spawns, port: 51906, startedAt: Date.now() }),
          waitForHealth: async () => (spawns === 1 ? {
            healthy: true,
            runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: 'pack-c6', effective_device: null },
            engineStatus: { current: 'whisper', status: 'loading' },
          } : {
            healthy: true,
            runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: null, effective_device: 'cpu' },
            engineStatus: { current: 'whisper', status: 'ready' },
          }),
          getHealthState: async () => ({ healthy: true, engineStatus: { current: 'whisper', status: 'ready' }, runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: null, effective_device: 'cpu' } }),
        });
        await mgr.start();
        const priv = asPrivate(mgr);
        for (const step of healths) {
          now = step.at;
          priv.getHealthState = async () => step.health;
          await pollCb?.();
        }
        priv.stopHealthPolling();
        return { spawns, state: mgr.getState(), shutdowns: [...shutdownCalls] };
      };

      // error + cuda_unavailable falls back even though engineStatus=error means gpuStartupFinished=true (M22)
      const cudaErrRes = await runPollCase([{
        at: 1000,
        health: {
          healthy: true,
          runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: 'pack-c6', effective_device: null },
          engineStatus: { current: 'whisper', status: 'error', error_code: 'cuda_unavailable' },
        },
      }]);
      expect(cudaErrRes.spawns).toBe(2);
      expect(cudaErrRes.shutdowns).toEqual(['http://localhost:51906/shutdown']);
      expect(cudaErrRes.state).toMatchObject({
        status: 'running',
        engineStatus: { current: 'whisper', status: 'ready' },
        runtime: { pack_id: null, effective_device: 'cpu' },
      });

      // Identity-mismatched health never triggers fallback
      const mismatchRes = await runPollCase([{
        at: 1000,
        health: {
          healthy: true,
          runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: 'other-pack', effective_device: null },
          engineStatus: { current: 'whisper', status: 'error', error_code: 'cuda_unavailable' },
        },
      }]);
      expect(mismatchRes.spawns).toBe(1);
      expect(mismatchRes.shutdowns).toEqual([]);

      // Error with info never falls back (M20)
      const infoRes = await runPollCase([{
        at: 1000,
        health: {
          healthy: true,
          runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: 'pack-c6', effective_device: null },
          engineStatus: {
            current: 'whisper',
            status: 'error',
            error_code: 'cuda_unavailable',
            info: {
              id: 'whisper',
              name: 'Whisper',
              model: 'large-v3-turbo',
              supports_hotwords: true,
              languages: ['en'],
              model_size_gb: 1.6,
            },
          },
        },
      }]);
      expect(infoRes.spawns).toBe(1);
      expect(infoRes.shutdowns).toEqual([]);

      // First downloaded_bytes count does not extend gpuDeadline (M21)
      const timeoutRes = await runPollCase([
        {
          at: 50_000,
          health: {
            healthy: true,
            runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: 'pack-c6', effective_device: null },
            modelDownload: { model: 'large-v3-turbo', size_gb: 1.6, status: 'downloading', phase: 'downloading', downloaded_bytes: 500 },
          },
        },
        {
          at: GPU_STARTUP_TIMEOUT_MS,
          health: {
            healthy: true,
            runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: 'pack-c6', effective_device: null },
            modelDownload: { model: 'large-v3-turbo', size_gb: 1.6, status: 'downloading', phase: 'downloading', downloaded_bytes: 500 },
          },
        },
      ]);
      expect(timeoutRes.spawns).toBe(2);
      expect(timeoutRes.shutdowns).toEqual([]);
      expect(timeoutRes.state).toMatchObject({
        status: 'running',
        engineStatus: { current: 'whisper', status: 'ready' },
        runtime: { pack_id: null, effective_device: 'cpu' },
      });
    } finally {
      restoreDescriptor(globalThis, 'setInterval', origInterval);
    }
  });

  test('C7 Ownership short-circuit: spawned child PID is owned even if deps.isOwnedServerProcess returns false', async () => {
    let ownershipCalls = 0;
    const manager = new ServerManager(undefined, {
      isPackaged: false,
      readPidFile: () => null,
      isProcessAlive: (pid) => pid === 97001,
      isOwnedServerProcess: async () => { ownershipCalls += 1; return false; },
      getServerCommand: () => ({ command: 'py', args: [], cwd: 'C:\\srv', env: {}, directRuntimeProcess: true }),
      spawn: (() => new MockChild(97001) as unknown) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({ pid: 97001, port: 51907, startedAt: Date.now() }),
      waitForHealth: async () => ({ healthy: true }),
    });
    await manager.start();
    asPrivate(manager).stopHealthPolling();
    expect(ownershipCalls).toBe(0);
    expect(manager.getState().status).toBe('running');
  });

  test('C8-C10 Fallback diagnostics overlay, stop mode (/shutdown vs skipGraceful), and file event', async () => {
    const shutdownCalls: string[] = [];
    globalThis.fetch = (async (url) => {
      shutdownCalls.push(String(url));
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    const entries: LogEntry[] = [];
    let transportActive = true;
    addTransport((e) => { if (transportActive) entries.push(e); });

    const runFallback = async (mode: 'cuda_dll_missing' | 'cuda_load_timeout') => {
      shutdownCalls.length = 0;
      const alive = new Set<number>();
      let spawns = 0;
      let now = 0;
      const gpu = makeGpuManager({ packId: 'pack-c8' });
      const cpuDiag: ServerDiagnostics = {
        generated_at: 'cpu', cuda: { available: false, device: 'cpu' },
        cuda_dlls: { available: true }, nvidia_driver: { available: false }, vc_redist: { required: false },
        warnings: [
          { code: 'other_warn', message: 'other', severity: 'warning' },
          { code: 'cuda_dll_missing', message: 'old-msg', severity: 'warning' },
        ],
      };
      const mgr = new ServerManager(gpu.manager, {
        isPackaged: true, appVersion: '0.9.0-beta.6', monotonicNow: () => now,
        readPidFile: () => null, isProcessAlive: (pid) => alive.has(pid),
        isOwnedServerProcess: async () => true, waitForProcessExit: async (pid) => !alive.has(pid),
        getServerCommand: () => ({ command: 'py', args: [], cwd: 'C:\\srv', env: {}, directRuntimeProcess: true }),
        spawn: (() => {
          spawns += 1;
          const pid = 98000 + spawns;
          alive.add(pid);
          const c = new MockChild(pid, (sig) => { alive.delete(pid); c.emit('exit', null, sig); });
          return c as unknown;
        }) as ServerManagerDeps['spawn'],
        waitForPidFile: async () => ({ pid: 98000 + spawns, port: 51900 + spawns, startedAt: Date.now() }),
        waitForHealth: async (port) => {
          if (port === 51901) {
            if (mode === 'cuda_load_timeout') { now += GPU_STARTUP_TIMEOUT_MS; return null; }
            return {
              healthy: true,
              runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: 'pack-c8', effective_device: null },
              engineStatus: { current: 'whisper', status: 'error', error_code: 'cuda_dll_missing' },
            };
          }
          return {
            healthy: true,
            runtime: { app_build: '0.9.0-beta.6', server_build: '0.9.0-beta.6', pack_id: null, effective_device: 'cpu' },
            engineStatus: { current: 'whisper', status: mode === 'cuda_load_timeout' ? 'ready' : 'loading' },
            diagnostics: cpuDiag,
          };
        },
      });
      await mgr.start();
      const priv = asPrivate(mgr);
      priv.stopHealthPolling();
      return { mgr, priv, spawns, shutdowns: [...shutdownCalls] };
    };

    try {
      // C9: timeout sends 0 /shutdown and completes CPU restart
      const timeoutRes = await runFallback('cuda_load_timeout');
      expect(timeoutRes.shutdowns).toEqual([]);
      expect(timeoutRes.spawns).toBe(2);
      expect(timeoutRes.mgr.getState()).toMatchObject({
        status: 'running',
        pid: 98002,
        port: 51902,
        engineStatus: { current: 'whisper', status: 'ready' },
        runtime: { pack_id: null, effective_device: 'cpu' },
      });

      // C9: cuda_dll_missing sends 1 /shutdown; C8 overlay hidden while loading (M23)
      entries.length = 0;
      const dllRes = await runFallback('cuda_dll_missing');
      expect(dllRes.shutdowns).toEqual(['http://localhost:51901/shutdown']);
      expect(dllRes.mgr.getState().diagnostics?.warnings.map((w) => w.code)).toEqual(['other_warn', 'cuda_dll_missing']);

      // C10: fallback log entry maps to server_cpu_fallback
      const fallbackEntry = entries.find((e) => e.context === 'ServerManager' && e.message === 'GPU model initialization failed; restarting once in CPU-only mode');
      expect(fallbackEntry).toBeDefined();
      expect(fallbackEntry?.data).toEqual({ code: 'cuda_dll_missing' });
      expect(JSON.parse(formatDiagnosticLogEvent(fallbackEntry!)!)).toMatchObject({
        event: 'server_cpu_fallback',
        code: 'cuda_dll_missing',
      });

      // C8: overlay replaces same-code warning first and overrides cuda_dlls when running+ready+cpu; synthesizes when null
      (dllRes.priv as unknown as { engineStatus: unknown }).engineStatus = { current: 'whisper', status: 'ready' };
      const diag = dllRes.mgr.getState().diagnostics!;
      expect(diag.cuda_dlls.available).toBe(false);
      expect(diag.warnings[0]!.code).toBe('cuda_dll_missing');
      expect(diag.warnings[0]!.message).toContain(GPU_FALLBACK_WARNING_PREFIX);
      expect(diag.warnings.map((w) => w.code)).toEqual(['cuda_dll_missing', 'other_warn']);

      (dllRes.priv as unknown as { diagnostics: null }).diagnostics = null;
      const synth = dllRes.mgr.getState().diagnostics!;
      expect(synth.cuda_dlls.available).toBe(false);
      expect(synth.warnings).toHaveLength(1);
      expect(synth.warnings[0]!.code).toBe('cuda_dll_missing');
    } finally {
      transportActive = false;
    }
  });
});
