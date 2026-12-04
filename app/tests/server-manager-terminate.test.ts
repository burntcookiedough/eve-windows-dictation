import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GpuPackManager, RuntimeLease } from '../src/main/services/gpu-pack-manager.js';
import type { ServerManagerDeps } from '../src/main/services/server-manager.js';

// Test-owned userData, so stale-PID cleanup never touches a real server.pid.
const userDataDir = mkdtempSync(join(tmpdir(), 'eve-server-manager-terminate-'));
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

function createRunningDeps(options: {
  children: MockChildProcess[];
  pidForSpawn: (index: number) => number;
  isProcessAlive: (pid: number) => boolean;
  waitForProcessExit: (pid: number, timeoutMs: number) => Promise<boolean>;
  readPidFile?: () => { pid: number; port: number; startedAt: number } | null;
  getHealthState?: ServerManagerDeps['getHealthState'];
}): ServerManagerDeps {
  let spawnIndex = 0;
  return {
    isPackaged: true,
    appVersion: '0.9.0-beta.5',
    isProcessAlive: options.isProcessAlive,
    isOwnedServerProcess: async () => true,
    readPidFile: options.readPidFile ?? (() => null),
    getServerCommand: () => ({
      command: 'python.exe',
      args: ['main.py'],
      cwd: 'C:/mock-server',
      env: {},
      directRuntimeProcess: true,
    }),
    spawn: (() => options.children[spawnIndex++] as unknown) as ServerManagerDeps['spawn'],
    waitForPidFile: async () => ({
      pid: options.pidForSpawn(spawnIndex - 1),
      port: 9500 + spawnIndex,
      startedAt: Date.now(),
    }),
    waitForHealth: async () => ({
      healthy: true,
      version: '0.9.0-beta.5',
      runtime: { app_build: '0.9.0-beta.5', server_build: '0.9.0-beta.5', pack_id: null },
    }),
    waitForProcessExit: options.waitForProcessExit,
    getHealthState: options.getHealthState ?? (async () => ({
      healthy: true,
      version: '0.9.0-beta.5',
      runtime: { app_build: '0.9.0-beta.5', server_build: '0.9.0-beta.5', pack_id: null },
    })),
  };
}

describe('ServerManager stop, restart, exit, and termination paths', () => {
  test.each(['survives', 'ownership lost', 'exits'] as const)(
    'data reset requires a verified adopted CPU server to exit (%s)',
    async (outcome) => {
      const existing = { pid: 21070, port: 9540, startedAt: Date.now() };
      let alive = true;
      let owned = true;
      const requests: string[] = [];
      const signals: Array<NodeJS.Signals | number | undefined> = [];
      const manager = new ServerManager(undefined, {
        ...createRunningDeps({
          children: [],
          pidForSpawn: () => existing.pid,
          isProcessAlive: (pid) => pid === existing.pid && alive,
          waitForProcessExit: async () => !alive,
          readPidFile: () => existing,
        }),
        isOwnedServerProcess: async () => owned,
      });
      globalThis.fetch = (async (url) => {
        requests.push(String(url));
        if (outcome === 'exits') alive = false;
        return new Response(null, { status: 200 });
      }) as typeof fetch;
      process.kill = ((_pid, signal) => {
        signals.push(signal);
        return true;
      }) as typeof process.kill;

      await manager.start();
      expect(manager.getState()).toMatchObject({ status: 'running', managed: false });
      owned = outcome !== 'ownership lost';

      expect(await manager.cleanup({ forDataReset: true })).toBe(outcome === 'exits');
      expect(requests).toEqual(owned ? ['http://localhost:9540/shutdown'] : []);
      expect(signals).toEqual(outcome === 'survives' ? ['SIGTERM', 'SIGKILL'] : []);
      expect(manager.getState().status).toBe(outcome === 'exits' ? 'stopped' : 'error');
    },
  );

  test('ordinary quit leaves a separately started development server alone', async () => {
    const existing = { pid: 21071, port: 9541, startedAt: Date.now() };
    const fetchSpy = mock(async () => new Response(null, { status: 200 }));
    const killSpy = mock(() => true);
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    process.kill = killSpy as typeof process.kill;
    const manager = new ServerManager(undefined, {
      isPackaged: false,
      isProcessAlive: () => true,
      isOwnedServerProcess: async () => true,
      readPidFile: () => existing,
      getHealthState: async () => ({ healthy: true }),
    });

    expect(await manager.detectExisting()).toBeTrue();
    expect(await manager.cleanup()).toBeTrue();
    expect(manager.getState()).toMatchObject({ status: 'running', managed: false });
    expect(await manager.cleanup({ forDataReset: true })).toBeFalse();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  test('data reset is blocked by a live profile PID when startup never adopted it', async () => {
    const existing = { pid: 21072, port: 9542, startedAt: Date.now() };
    const fetchSpy = mock(async () => new Response(null, { status: 200 }));
    const killSpy = mock(() => true);
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    process.kill = killSpy as typeof process.kill;
    const manager = new ServerManager(undefined, {
      isPackaged: true,
      appVersion: '0.9.0-beta.5',
      isProcessAlive: (pid) => pid === existing.pid,
      isOwnedServerProcess: async () => false,
      readPidFile: () => existing,
    });

    await manager.start();
    expect(await manager.cleanup({ forDataReset: true })).toBeFalse();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  test.each([false, true])('data reset requires a legacy launcher to identify its daemon (direct runtime %p)', async (directRuntimeProcess) => {
    const child = new MockChildProcess(21073);
    let childAlive = true;
    const manager = new ServerManager(undefined, {
      ...createRunningDeps({
        children: [child],
        pidForSpawn: () => child.pid,
        isProcessAlive: (pid) => (pid === child.pid && childAlive) || (!directRuntimeProcess && pid === 21074),
        waitForProcessExit: async () => !childAlive,
      }),
      getServerCommand: () => ({ command: 'python.exe', args: ['main.py'], cwd: 'C:/mock-server', env: {}, directRuntimeProcess }),
      waitForPidFile: async () => {
        childAlive = false;
        child.emit('exit', 1, null);
        return null;
      },
    });
    await manager.start();
    expect(await manager.cleanup({ forDataReset: true })).toBe(directRuntimeProcess);
  });

  test('stop() escalates from SIGTERM to SIGKILL and transitions to stopped', async () => {
    let alive = true;
    const waits: Array<{ pid: number; timeoutMs: number }> = [];
    const child = new MockChildProcess(21001, (sig) => {
      if (sig === 'SIGKILL') alive = false;
    });
    globalThis.fetch = (async () => {
      throw new Error('shutdown endpoint unreachable');
    }) as unknown as typeof fetch;

    const manager = new ServerManager(undefined, createRunningDeps({
      children: [child],
      pidForSpawn: () => 21001,
      isProcessAlive: (pid) => pid === 21001 && alive,
      waitForProcessExit: async (pid, timeoutMs) => {
        waits.push({ pid, timeoutMs });
        return !alive;
      },
    }));

    await manager.start();
    expect(manager.getState().status).toBe('running');

    await manager.stop();
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(waits).toEqual([
      { pid: 21001, timeoutMs: 2000 },
      { pid: 21001, timeoutMs: 2000 },
    ]);
    expect(manager.getState().status).toBe('stopped');
  });

  test('stop() reports error when process survives SIGKILL', async () => {
    const child = new MockChildProcess(21002);
    globalThis.fetch = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;

    const manager = new ServerManager(undefined, createRunningDeps({
      children: [child],
      pidForSpawn: () => 21002,
      isProcessAlive: (pid) => pid === 21002,
      waitForProcessExit: async () => false,
    }));

    await manager.start();
    await manager.stop();

    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(manager.getState().status).toBe('error');
    expect(manager.getState().error).toBe('Failed to stop: server process is still running');
    // Stop health polling in case it remained active during error path
    (manager as unknown as { stopHealthPolling: () => void }).stopHealthPolling();
  });

  test('restart() stops the running server and starts a replacement child', async () => {
    const alive = new Set<number>([21010, 21011]);
    const first = new MockChildProcess(21010, (sig) => {
      if (sig === 'SIGKILL') {
        alive.delete(21010);
        first.emit('exit', 0, 'SIGKILL');
      }
    });
    const second = new MockChildProcess(21011);
    globalThis.fetch = (async () => {
      throw new Error('shutdown refused');
    }) as unknown as typeof fetch;

    const manager = new ServerManager(undefined, createRunningDeps({
      children: [first, second],
      pidForSpawn: (idx) => (idx === 0 ? 21010 : 21011),
      isProcessAlive: (pid) => alive.has(pid),
      waitForProcessExit: async (pid) => !alive.has(pid),
    }));

    await manager.start();
    expect(manager.getState().pid).toBe(21010);

    await manager.restart();
    expect(first.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(manager.getState().status).toBe('running');
    expect(manager.getState().pid).toBe(21011);

    (manager as unknown as { stopHealthPolling: () => void }).stopHealthPolling();
  });

  test('unexpected child exit sets error state while exit during stopping sets stopped', async () => {
    const alive = new Set<number>([21020, 21021]);
    const first = new MockChildProcess(21020);
    const second = new MockChildProcess(21021, (sig) => {
      if (sig !== 'SIGTERM') return;
      alive.delete(21021);
      second.emit('exit', 0, 'SIGTERM');
    });
    let statusDuringStopWait: string | undefined;

    const manager = new ServerManager(undefined, createRunningDeps({
      children: [first, second],
      pidForSpawn: (idx) => (idx === 0 ? 21020 : 21021),
      isProcessAlive: (pid) => alive.has(pid),
      waitForProcessExit: async (pid) => {
        if (pid === 21021) statusDuringStopWait = manager.getState().status;
        return !alive.has(pid);
      },
    }));

    await manager.start();
    alive.delete(21020);
    first.emit('exit', 1, null);
    await Promise.resolve();

    expect(manager.getState().status).toBe('error');
    expect(manager.getState().error).toBe('Server process exited unexpectedly');
    expect(manager.getState().pid).toBeUndefined();

    await manager.start();
    expect(manager.getState().status).toBe('running');

    globalThis.fetch = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    await manager.stop();
    // The exit listener's stopping branch, not stop() itself, reported stopped first.
    expect(statusDuringStopWait).toBe('stopped');
    expect(manager.getState().status).toBe('stopped');
  });

  test('start() terminates unhealthy stale PID with SIGTERM -> SIGKILL, or aborts on cleanup', async () => {
    const signals: Array<{ pid: number; sig: string | number | undefined }> = [];
    let staleAlive = true;
    process.kill = ((pid: number, sig?: NodeJS.Signals | number) => {
      signals.push({ pid, sig });
      if (sig === 'SIGKILL') staleAlive = false;
      return true;
    }) as typeof process.kill;

    const waits: Array<{ pid: number; timeoutMs: number }> = [];
    const freshChild = new MockChildProcess(21031);
    let readCount = 0;

    const manager = new ServerManager(undefined, createRunningDeps({
      children: [freshChild],
      pidForSpawn: () => 21031,
      readPidFile: () => (readCount++ === 0 ? { pid: 21030, port: 9499, startedAt: Date.now() - 5000 } : null),
      getHealthState: async () => ({ healthy: false }),
      isProcessAlive: (pid) => (pid === 21030 ? staleAlive : pid === 21031),
      waitForProcessExit: async (pid, timeoutMs) => {
        waits.push({ pid, timeoutMs });
        return !staleAlive;
      },
    }));

    await manager.start();
    expect(signals).toEqual([
      { pid: 21030, sig: 'SIGTERM' },
      { pid: 21030, sig: 'SIGKILL' },
    ]);
    expect(waits).toEqual([
      { pid: 21030, timeoutMs: 5000 },
      { pid: 21030, timeoutMs: 2000 },
    ]);
    expect(manager.getState().status).toBe('running');
    expect(manager.getState().pid).toBe(21031);
    (manager as unknown as { stopHealthPolling: () => void }).stopHealthPolling();

    // Cleanup during 5s grace wait aborts before SIGKILL
    const abortSignals: Array<{ pid: number; sig: string | number | undefined }> = [];
    process.kill = ((pid: number, sig?: NodeJS.Signals | number) => {
      abortSignals.push({ pid, sig });
      return true;
    }) as typeof process.kill;
    let releaseGrace!: (exited: boolean) => void;
    let graceStarted!: () => void;
    const gracePromise = new Promise<boolean>((resolve) => { releaseGrace = resolve; });
    const graceEntered = new Promise<void>((resolve) => { graceStarted = resolve; });

    const abortManager = new ServerManager(undefined, createRunningDeps({
      children: [],
      pidForSpawn: () => 21032,
      readPidFile: () => ({ pid: 21032, port: 9498, startedAt: Date.now() - 5000 }),
      getHealthState: async () => ({ healthy: false }),
      isProcessAlive: (pid) => pid === 21032,
      waitForProcessExit: async () => {
        graceStarted();
        return gracePromise;
      },
    }));

    const startPromise = abortManager.start();
    await graceEntered;
    const cleanupPromise = abortManager.cleanup();
    releaseGrace(false);
    await Promise.all([startPromise, cleanupPromise]);

    expect(abortSignals).toEqual([{ pid: 21032, sig: 'SIGTERM' }]);
    expect(abortManager.getState().status).toBe('idle');
  });

  test('dual-PID bind failure escalates SIGTERM -> SIGKILL for both wrapper and daemon', async () => {
    const processSignals: Array<{ pid: number; sig: string | number | undefined }> = [];
    let wrapperAlive = true;
    let daemonAlive = true;
    const wrapper = new MockChildProcess(21040, (sig) => {
      if (sig === 'SIGKILL') {
        wrapperAlive = false;
        wrapper.emit('exit', null, 'SIGKILL');
      }
    });
    process.kill = ((pid: number, sig?: NodeJS.Signals | number) => {
      processSignals.push({ pid, sig });
      if (pid === 21041 && sig === 'SIGKILL') daemonAlive = false;
      return true;
    }) as typeof process.kill;

    let bindCalls = 0;
    const lease: RuntimeLease = {
      runtime: { directory: 'E:/test-packs/gpu-pack', packId: 'gpu-pack-dual-bind' },
      bindServerPid: async () => {
        bindCalls += 1;
        if (bindCalls === 2) throw new Error('durable lease write denied');
      },
      release: async () => {},
    };
    const gpuPackManager: Partial<GpuPackManager> = {
      getValidatedRuntime: async () => lease.runtime,
      acquireRuntime: async () => lease,
    };

    const manager = new ServerManager(gpuPackManager as GpuPackManager, {
      isPackaged: true,
      appVersion: '0.9.0-beta.5',
      isProcessAlive: (pid) => (pid === 21040 ? wrapperAlive : pid === 21041 ? daemonAlive : false),
      isOwnedServerProcess: async () => true,
      readPidFile: () => null,
      getServerCommand: () => ({
        command: 'python.exe',
        args: ['main.py'],
        cwd: 'C:/mock-server',
        env: {},
        directRuntimeProcess: false,
      }),
      spawn: (() => wrapper as unknown) as ServerManagerDeps['spawn'],
      waitForPidFile: async () => ({ pid: 21041, port: 9510, startedAt: Date.now() }),
      waitForProcessExit: async (pid) => (pid === 21040 ? !wrapperAlive : pid === 21041 ? !daemonAlive : true),
    });

    await manager.start();
    expect(wrapper.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(processSignals).toEqual([
      { pid: 21041, sig: 'SIGTERM' },
      { pid: 21041, sig: 'SIGKILL' },
    ]);
    expect(manager.getState().status).toBe('error');
    expect(manager.getState().error).toBe('Failed to bind runtime lease to server process');
  });

  test('stop() refuses to signal a live unverified foreign daemon across SIGTERM and SIGKILL', async () => {
    const wrapper = new MockChildProcess(21050);
    const foreignPid = 21051;
    const processSignals: Array<{ pid: number; sig: string | number | undefined }> = [];
    const ownershipChecks: number[] = [];
    let leaseReleased = false;

    process.kill = ((pid: number, sig?: NodeJS.Signals | number) => {
      processSignals.push({ pid, sig });
      return true;
    }) as typeof process.kill;
    globalThis.fetch = (async () => {
      throw new Error('shutdown unreachable');
    }) as unknown as typeof fetch;

    const lease: RuntimeLease = {
      runtime: { directory: 'E:/test-packs/gpu-pack', packId: 'gpu-pack-foreign-live' },
      bindServerPid: async () => {},
      release: async () => {
        leaseReleased = true;
      },
    };
    const gpuPackManager: Partial<GpuPackManager> = {
      getValidatedRuntime: async () => lease.runtime,
      acquireRuntime: async () => lease,
    };

    const manager = new ServerManager(gpuPackManager as GpuPackManager, {
      isPackaged: true,
      appVersion: '0.9.0-beta.5',
      isProcessAlive: (pid) => pid === 21050 || pid === foreignPid,
      isOwnedServerProcess: async (pid) => {
        ownershipChecks.push(pid);
        return false;
      },
      waitForProcessExit: async () => false,
    });

    Object.assign(manager, {
      status: 'running',
      managed: true,
      childProcess: wrapper,
      pidFile: { pid: foreignPid, port: 9520, startedAt: Date.now() },
      activeRuntimeLease: lease,
    });

    await manager.stop();

    expect(wrapper.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(processSignals).toEqual([]);
    expect(ownershipChecks).toEqual([foreignPid, foreignPid]);
    expect(leaseReleased).toBeFalse();
    expect(manager.getState().status).toBe('error');
    expect(manager.getState().error).toBe('Failed to stop: server process is still running');
  });

  test('stop() re-verifies daemon ownership before SIGKILL when the PID is reused after SIGTERM', async () => {
    const wrapper = new MockChildProcess(21060);
    const daemonPid = 21061;
    const processSignals: Array<{ pid: number; sig: string | number | undefined }> = [];
    let pidReused = false;

    process.kill = ((pid: number, sig?: NodeJS.Signals | number) => {
      processSignals.push({ pid, sig });
      if (pid === daemonPid && sig === 'SIGTERM') pidReused = true;
      return true;
    }) as typeof process.kill;
    globalThis.fetch = (async () => {
      throw new Error('shutdown unreachable');
    }) as unknown as typeof fetch;

    const manager = new ServerManager(undefined, {
      isPackaged: true,
      appVersion: '0.9.0-beta.5',
      isProcessAlive: (pid) => pid === 21060 || pid === daemonPid,
      isOwnedServerProcess: async (pid) => pid === daemonPid && !pidReused,
      waitForProcessExit: async () => false,
    });

    Object.assign(manager, {
      status: 'running',
      managed: true,
      childProcess: wrapper,
      pidFile: { pid: daemonPid, port: 9530, startedAt: Date.now() },
    });

    await manager.stop();

    expect(wrapper.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(processSignals).toEqual([{ pid: daemonPid, sig: 'SIGTERM' }]);
  });
});
