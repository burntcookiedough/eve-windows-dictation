// Lifecycle guarantees of the ServerManager facade (#218 PR 3). Spawn, health and
// liveness are faked: nothing is launched or signalled.
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GpuPackManager, RuntimeLease, ValidatedGpuRuntime } from '../src/main/services/gpu-pack-manager.js';
import type { ServerManagerDeps } from '../src/main/services/server-manager.js';

const userDataDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'eve-facade-')));
afterAll(() => rmSync(userDataDir, { recursive: true, force: true }));

mock.module('electron', () => ({
  app: { getPath: () => userDataDir, getVersion: () => '1.0.0', isPackaged: false },
  BrowserWindow: class {},
}));

const { ServerManager } = await import('../src/main/services/server-manager.js');

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

/** A direct-runtime server whose process lives from spawn until its handle is killed. */
function fakeServer(events: string[]): ServerManagerDeps {
  const alive = new Set<number>();
  let pid = 9400;
  return {
    appVersion: '1.0.0',
    healthPollIntervalMs: 60_000,
    readPidFile: () => null,
    getServerCommand: () => ({ command: 'python', args: [], cwd: userDataDir, env: {}, directRuntimeProcess: true }),
    spawn: (() => {
      const childPid = ++pid;
      alive.add(childPid);
      events.push('spawn');
      return Object.assign(new EventEmitter(), {
        pid: childPid,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: () => alive.delete(childPid),
      });
    }) as unknown as ServerManagerDeps['spawn'],
    isProcessAlive: (target) => alive.has(target),
    waitForPidFile: async () => ({ pid, port: 51000, startedAt: 1 }),
    waitForHealth: async () => ({ healthy: true, version: '1.2.3' }),
  };
}

describe('ServerManager lifecycle guarantees', () => {
  test('stop forgets the stopped server version', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    const manager = new ServerManager(undefined, fakeServer([]));
    await manager.start();
    expect(manager.getState()).toMatchObject({ status: 'running', version: '1.2.3' });
    await manager.stop();
    expect(manager.getState().status).toBe('stopped');
    expect(manager.getState().version).toBeUndefined();
  });

  test('the CPU fallback restarts the server only once', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    const events: string[] = [];
    const manager = new ServerManager(undefined, fakeServer(events));
    const fallback = manager as unknown as {
      restartWithoutGpu: (notice: { code: 'cuda_unavailable'; reason: string; at: string }) => Promise<void>;
    };
    const notice = { code: 'cuda_unavailable', reason: 'synthetic', at: 'now' } as const;
    await manager.start();
    await fallback.restartWithoutGpu(notice);
    await fallback.restartWithoutGpu(notice);
    expect(events).toEqual(['spawn', 'spawn']);
    await manager.cleanup();
  });

  test('nothing can run between the last cleanup check and spawn', async () => {
    const events: string[] = [];
    const runtime = { packId: 'pack-a', directory: userDataDir } as ValidatedGpuRuntime;
    const lease: RuntimeLease = { runtime, bindServerPid: async () => {}, release: async () => {} };
    let cleanup: Promise<boolean> | undefined;
    const manager: InstanceType<typeof ServerManager> = new ServerManager(
      { getValidatedRuntime: async () => runtime, acquireRuntime: async () => lease } as unknown as GpuPackManager,
      {
        ...fakeServer(events),
        isPackaged: true,
        waitForPidFile: async () => null,
        isProcessAlive: () => false,
        // Read for the GPU deadline, after the last cleanup check and just before spawn.
        monotonicNow: () => {
          queueMicrotask(() => {
            if (cleanup) return;
            events.push('cleanup');
            cleanup = manager.cleanup();
          });
          return 0;
        },
      },
    );
    await manager.start();
    await cleanup;
    expect(events).toEqual(['spawn', 'cleanup']);
  });
});
