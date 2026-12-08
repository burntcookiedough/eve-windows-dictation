// Focused unit tests for GPU runtime lease ownership (#218 PR 3).
import { describe, expect, test } from 'bun:test';
import type { GpuPackManager, RuntimeLease, ValidatedGpuRuntime } from '../src/main/services/gpu-pack-manager.js';
import {
  acquireAdoptionLease,
  acquireLaunchRuntime,
  RuntimeLeaseLedger,
} from '../src/main/services/server-gpu-runtime.js';

function fakeLease({ packId = 'pack-a', bindFails = false, releaseFailures = 0 } = {}) {
  const calls = { binds: [] as number[], releases: 0 };
  const lease: RuntimeLease = {
    runtime: { packId, directory: 'C:\\mock-pack' } as ValidatedGpuRuntime,
    async bindServerPid(pid) {
      calls.binds.push(pid);
      if (bindFails) throw new Error('bind refused');
    },
    async release() {
      calls.releases += 1;
      if (calls.releases <= releaseFailures) throw new Error('release refused');
    },
  };
  return { lease, calls };
}

const managerReturning = (acquireRuntime: () => Promise<RuntimeLease | null>) =>
  ({ acquireRuntime }) as unknown as GpuPackManager;

describe('acquireLaunchRuntime', () => {
  test('hands back the lease with its runtime', async () => {
    const { lease } = fakeLease();
    expect(await acquireLaunchRuntime(managerReturning(async () => lease)))
      .toEqual({ lease, runtime: lease.runtime });
  });

  test('launches on CPU when there is no manager, no lease, or acquisition throws', async () => {
    const cpu = { lease: null, runtime: null };
    expect(await acquireLaunchRuntime(undefined)).toEqual(cpu);
    expect(await acquireLaunchRuntime(managerReturning(async () => null))).toEqual(cpu);
    expect(await acquireLaunchRuntime(managerReturning(async () => { throw new Error('locked'); }))).toEqual(cpu);
  });
});

describe('acquireAdoptionLease', () => {
  test('reports why no lease is available', async () => {
    const error = new Error('locked');
    expect(await acquireAdoptionLease(undefined, 'pack-a', 7)).toEqual({ kind: 'no_manager' });
    expect(await acquireAdoptionLease(managerReturning(async () => { throw error; }), 'pack-a', 7))
      .toEqual({ kind: 'acquire_failed', error });
    expect(await acquireAdoptionLease(managerReturning(async () => null), 'pack-a', 7)).toEqual({ kind: 'none' });
  });

  test('returns a mismatched lease unbound and unreleased for the caller to dispose', async () => {
    const { lease, calls } = fakeLease({ packId: 'pack-b' });
    expect(await acquireAdoptionLease(managerReturning(async () => lease), 'pack-a', 7))
      .toEqual({ kind: 'mismatch', lease });
    expect(calls).toEqual({ binds: [], releases: 0 });
  });

  test('returns an unbindable lease still held', async () => {
    const { lease, calls } = fakeLease({ bindFails: true });
    const result = await acquireAdoptionLease(managerReturning(async () => lease), 'pack-a', 7);
    expect(result).toMatchObject({ kind: 'bind_failed', lease });
    expect(calls).toEqual({ binds: [7], releases: 0 });
  });

  test('binds a matching lease to the server PID', async () => {
    const { lease, calls } = fakeLease();
    expect(await acquireAdoptionLease(managerReturning(async () => lease), 'pack-a', 7))
      .toEqual({ kind: 'bound', lease });
    expect(calls.binds).toEqual([7]);
  });
});

describe('RuntimeLeaseLedger', () => {
  test('shares one release between concurrent and later callers', async () => {
    const ledger = new RuntimeLeaseLedger();
    const { lease, calls } = fakeLease();
    await Promise.all([ledger.release(lease), ledger.release(lease)]);
    await ledger.release(lease);
    expect(calls.releases).toBe(1);
    expect(ledger.isReleased(lease)).toBeTrue();
  });

  test('lets a failed release be retried', async () => {
    const ledger = new RuntimeLeaseLedger();
    const { lease, calls } = fakeLease({ releaseFailures: 1 });
    await expect(ledger.release(lease)).rejects.toThrow('release refused');
    expect(ledger.isReleased(lease)).toBeFalse();
    await ledger.release(lease);
    expect(calls.releases).toBe(2);
  });

  test('retains a replaced lease until every identified consumer is dead', async () => {
    const ledger = new RuntimeLeaseLedger();
    const alive = new Set([1, 2]);
    const isAlive = (pid: number) => alive.has(pid);
    const first = fakeLease();
    await ledger.replace(first.lease, [1, 2], true, isAlive);
    await ledger.replace(null, [], false, isAlive);
    alive.delete(1);
    await ledger.replace(null, [], false, isAlive);
    expect(first.calls.releases).toBe(0);
    expect(ledger.hasOutstanding()).toBeTrue();
    alive.delete(2);
    await ledger.replace(null, [], false, isAlive);
    expect(first.calls.releases).toBe(1);
    expect(ledger.hasOutstanding()).toBeFalse();
  });

  test('never releases a replaced lease whose consumers were not identified', async () => {
    const ledger = new RuntimeLeaseLedger();
    const { lease, calls } = fakeLease();
    await ledger.replace(lease, [1], false, () => false);
    await ledger.replace(null, [], false, () => false);
    expect(calls.releases).toBe(0);
    expect(ledger.retained.has(lease)).toBeTrue();
  });

  test('assigning the active lease keeps the recorded consumers', async () => {
    const ledger = new RuntimeLeaseLedger();
    const next = fakeLease();
    await ledger.replace(fakeLease().lease, [5], true, () => true);
    ledger.active = next.lease;
    await ledger.replace(null, [], false, () => true);
    expect(ledger.retained.get(next.lease)).toEqual({ pids: [5], identified: true });
  });

  test('releaseStopped drops the active lease', async () => {
    const ledger = new RuntimeLeaseLedger();
    const { lease, calls } = fakeLease();
    await ledger.replace(lease, [1], true, () => false);
    await ledger.releaseStopped(lease, ledger.consumers, () => false);
    expect(calls.releases).toBe(1);
    expect(ledger.hasOutstanding()).toBeFalse();
  });

  test('releaseStopped retains a lease it cannot release and retries it', async () => {
    const ledger = new RuntimeLeaseLedger();
    const { lease, calls } = fakeLease({ releaseFailures: 2 });
    await ledger.replace(lease, [1], true, () => false);
    await ledger.releaseStopped(lease, ledger.consumers, () => false);
    expect(ledger.active).toBeNull();
    expect(ledger.retained.has(lease)).toBeTrue();
    await ledger.replace(null, [], false, () => false);
    expect(calls.releases).toBe(3);
    expect(ledger.hasOutstanding()).toBeFalse();
  });

  test('clearActiveIf leaves a newer lease alone', () => {
    const ledger = new RuntimeLeaseLedger();
    const newer = fakeLease().lease;
    ledger.active = newer;
    ledger.clearActiveIf(fakeLease().lease);
    expect(ledger.active).toBe(newer);
  });
});
