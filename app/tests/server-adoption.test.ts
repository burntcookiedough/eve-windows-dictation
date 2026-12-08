// Focused unit tests for adopting a running server and for lifecycle serialization (#218 PR 3).
// PIDs are synthetic and no test ever calls a termination target's signal.
import { describe, expect, test } from 'bun:test';
import type { GpuPackManager, RuntimeLease, ValidatedGpuRuntime } from '../src/main/services/gpu-pack-manager.js';
import { adoptOrStopRunningServer, type AdoptionHost } from '../src/main/services/server-adoption.js';
import { RuntimeLeaseLedger } from '../src/main/services/server-gpu-runtime.js';
import { LifecycleQueue } from '../src/main/services/server-lifecycle-queue.js';

const pidData = { pid: 9300, port: 51000, startedAt: 1 };

function setup(overrides: Partial<AdoptionHost> = {}, { exits = true } = {}) {
  const events: string[] = [];
  let alive = true;
  const mismatched: RuntimeLease = {
    runtime: { packId: 'pack-b' } as ValidatedGpuRuntime,
    async bindServerPid() {},
    async release() { events.push('release'); },
  };
  const leases = new RuntimeLeaseLedger();
  const host: AdoptionHost = {
    gpuPackManager: { acquireRuntime: async () => mismatched } as unknown as GpuPackManager,
    leases,
    isProcessAlive: () => alive,
    isOwnedServerProcess: async () => true,
    getHealthState: async () => {
      events.push('health');
      return { healthy: true, runtime: { app_build: 'a', server_build: 'a', pack_id: 'pack-a' } };
    },
    expectedIdentity: async () => null,
    holdLease: async (lease) => { events.push('hold'); leases.active = lease; },
    adoptServer: async () => { events.push('adopt'); },
    terminateExisting: async () => {
      events.push('terminate');
      alive = !exits;
      return { exited: exits };
    },
    shouldAbort: () => false,
    clearSnapshot: () => events.push('clear'),
    reportError: (message) => events.push(message),
    ...overrides,
  };
  return { events, leases, mismatched, host };
}

describe('adoptOrStopRunningServer', () => {
  test('holds a mismatched lease until the old server is dead, then clears the way', async () => {
    const { events, leases, host } = setup();
    expect(await adoptOrStopRunningServer(pidData, null, host)).toBeTrue();
    expect(events).toEqual(['health', 'hold', 'terminate', 'release']);
    expect(leases.active).toBeNull();
  });

  test('keeps the lease when the old server survives', async () => {
    const { events, leases, mismatched, host } = setup({}, { exits: false });
    expect(await adoptOrStopRunningServer(pidData, null, host)).toBeFalse();
    expect(events).toEqual(['health', 'hold', 'terminate', 'Existing server did not stop']);
    expect(leases.active).toBe(mismatched);
  });

  test('stops before probing health when cleanup begins during the ownership check', async () => {
    const { events, host } = setup({ shouldAbort: () => true });
    expect(await adoptOrStopRunningServer(pidData, null, host)).toBeFalse();
    expect(events).toEqual([]);
  });
});

describe('LifecycleQueue', () => {
  test('runs requests in order and shares a run between consecutive requests of one kind', async () => {
    const queue = new LifecycleQueue();
    const events: string[] = [];
    const gate = Promise.withResolvers<void>();
    const first = queue.enqueue('start', async () => { await gate.promise; events.push('start'); });
    const joined = queue.enqueue('start', async () => { events.push('duplicate'); });
    const stopped = queue.enqueue('stop', async () => { events.push('stop'); });
    expect(joined).toBe(first);
    expect(queue.busy).toBeTrue();
    gate.resolve();
    await stopped;
    expect(events).toEqual(['start', 'stop']);
    await Bun.sleep(0);
    expect(queue.busy).toBeFalse();
  });

  test('never merges cleanup, and a failed request does not block the next', async () => {
    const queue = new LifecycleQueue();
    const events: string[] = [];
    const failed = queue.enqueue('cleanup', async () => { throw new Error('boom'); });
    const next = queue.enqueue('cleanup', async () => { events.push('cleanup'); });
    await expect(failed).rejects.toThrow('boom');
    await next;
    expect(events).toEqual(['cleanup']);
  });
});
