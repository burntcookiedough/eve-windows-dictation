// Focused unit tests for one managed launch, from spawn to ready (#218 PR 3).
// PIDs are synthetic and no test ever calls a termination target's signal.
import { describe, expect, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { RuntimeLease, ValidatedGpuRuntime } from '../src/main/services/gpu-pack-manager.js';
import { RuntimeLeaseLedger } from '../src/main/services/server-gpu-runtime.js';
import {
  awaitLaunchReadiness,
  ManagedLaunch,
  releaseLeaseAfterFailedStartup,
  startupFailureMessage,
  watchLaunchedChild,
  type LaunchReadinessHost,
} from '../src/main/services/server-launch.js';
import type { ServerStatus } from '../src/shared/types.js';

const CHILD = 9100;
const SERVER = 9200;

function setup({ direct = true, alive = [CHILD] as number[], bind = async (_pid: number) => {} } = {}) {
  const events: string[] = [];
  const living = new Set(alive);
  const lease: RuntimeLease = {
    runtime: { packId: 'pack-a' } as ValidatedGpuRuntime,
    async bindServerPid(pid, role) {
      events.push(`bind ${pid} ${role}`);
      await bind(pid);
    },
    async release() { events.push('release'); },
  };
  const leases = new RuntimeLeaseLedger();
  leases.active = lease;
  const child = Object.assign(new EventEmitter(), { pid: CHILD }) as unknown as ChildProcess;
  const launch = new ManagedLaunch(child, direct, lease, leases, (pid) => living.has(pid));
  return { events, living, lease, leases, child, launch };
}

describe('ManagedLaunch', () => {
  test('a legacy launcher keeps its lease until the daemon is identified', async () => {
    const { events, living, leases, lease, launch } = setup({ direct: false, alive: [] });
    await launch.release(true);
    expect(events).toEqual([]);
    expect(leases.active).toBe(lease);
    expect(launch.canReleaseAfterFailure()).toBeFalse();

    launch.markServerVerified(SERVER);
    living.add(SERVER);
    await launch.release();
    expect(events).toEqual([]);
    expect(launch.wrapperExitedWithLiveServer()).toBeTrue();

    living.delete(SERVER);
    await launch.release();
    expect(events).toEqual(['release']);
    expect(leases.active).toBeNull();
  });

  test('a living direct runtime keeps its lease even when forced', async () => {
    const { events, launch } = setup();
    await launch.release(true);
    expect(events).toEqual([]);
    expect(launch.anyAlive()).toBeTrue();
  });

  test('release waits for an in-flight bind, and a later bind cannot revive the lease', async () => {
    const gate = Promise.withResolvers<void>();
    const { events, launch } = setup({ alive: [], bind: () => gate.promise });
    const binding = launch.bind(CHILD, 'server');
    const releasing = launch.release();
    await Bun.sleep(0);
    expect(events).toEqual([`bind ${CHILD} server`]);
    gate.resolve();
    await Promise.all([binding, releasing]);
    await expect(launch.bind(SERVER)).rejects.toThrow('Runtime lease already released');
    expect(events).toEqual([`bind ${CHILD} server`, 'release']);
  });
});

function readinessHost(events: string[], overrides: Partial<LaunchReadinessHost> = {}): LaunchReadinessHost {
  return {
    waitForPidFile: async () => ({ pid: SERVER, port: 51000, startedAt: 1 }),
    isProcessAlive: () => true,
    isOwnedServerProcess: async () => { events.push('ownership'); return true; },
    terminateProcesses: async (targets) => { events.push(`terminate ${targets.map((t) => t.pid).join(',')}`); },
    waitForHealth: async () => { events.push('health'); return { healthy: true }; },
    onServerVerified: () => events.push('verified'),
    ...overrides,
  };
}

const budget = { spawnStartedAt: 0, gpuDeadline: undefined, monotonicNow: () => 0, expectedIdentity: null };

async function failureCopy(attempt: Promise<unknown>): Promise<string> {
  try {
    await attempt;
  } catch (error) {
    return startupFailureMessage(error);
  }
  throw new Error('expected startup to fail');
}

describe('awaitLaunchReadiness', () => {
  test('binds the wrapper, proves ownership, binds the daemon, then waits for health', async () => {
    const { events, launch } = setup({ direct: false });
    const result = await awaitLaunchReadiness(launch, readinessHost(events), budget);
    expect(result.kind).toBe('ready');
    expect(events).toEqual([`bind ${CHILD} wrapper`, 'ownership', 'verified', `bind ${SERVER} server`, 'health']);
  });

  test('never probes health of an unowned process', async () => {
    const { events, launch } = setup();
    const copy = await failureCopy(awaitLaunchReadiness(launch, readinessHost(events, {
      isOwnedServerProcess: async () => false,
    }), budget));
    expect(copy).toBe('Server process ownership could not be verified');
    expect(events).toEqual([`bind ${CHILD} server`]);
  });

  test('stops both wrapper and daemon when the daemon cannot be bound', async () => {
    const { events, launch } = setup({
      direct: false,
      bind: async (pid) => { if (pid === SERVER) throw new Error('refused'); },
    });
    const copy = await failureCopy(awaitLaunchReadiness(launch, readinessHost(events), budget));
    expect(copy).toBe('Failed to bind runtime lease to server process');
    expect(events).toContain(`terminate ${CHILD},${SERVER}`);
    expect(events).not.toContain('health');
  });

  test('reports a GPU timeout only for a living direct runtime without a PID file', async () => {
    const noPidFile = { waitForPidFile: async () => null };
    const gpu = { ...budget, gpuDeadline: 10 };
    const direct = setup();
    expect(await awaitLaunchReadiness(direct.launch, readinessHost([], noPidFile), gpu))
      .toEqual({ kind: 'gpu_timeout' });
    const legacy = setup({ direct: false });
    expect(await failureCopy(awaitLaunchReadiness(legacy.launch, readinessHost([], noPidFile), gpu)))
      .toBe('Server did not write PID file within timeout');
  });
});

describe('watchLaunchedChild', () => {
  function watch(current: boolean, status: ServerStatus, options?: Parameters<typeof setup>[0]) {
    const context = setup(options);
    watchLaunchedChild(context.launch, {
      isCurrent: () => current,
      detachChild: () => context.events.push('detach'),
      forgetServer: () => context.events.push('forget'),
      status: () => status,
      updateStatus: (next, error) => context.events.push(error ? `${next}: ${error}` : next),
    });
    return context;
  }

  test('a stale child exit releases its own lease and touches nothing else', async () => {
    const { events, child } = watch(false, 'running', { alive: [] });
    child.emit('exit', 0, null);
    await Bun.sleep(0);
    expect(events).toEqual(['release']);
  });

  test('an exit during stop ends stopped', async () => {
    const { events, child } = watch(true, 'stopping', { alive: [] });
    child.emit('exit', 0, null);
    await Bun.sleep(0);
    expect(events).toEqual(['detach', 'forget', 'stopped', 'release']);
  });

  test('an error from a living process keeps its handle and lease', async () => {
    const { events, child } = watch(true, 'running');
    child.emit('error', new Error('stream'));
    await Bun.sleep(0);
    expect(events).toEqual(['error: Server process error']);
  });
});

describe('releaseLeaseAfterFailedStartup', () => {
  test('releases the active lease when spawn itself failed', async () => {
    const { events, lease, leases } = setup();
    await releaseLeaseAfterFailedStartup(undefined, lease, leases);
    expect(events).toEqual(['release']);
    expect(leases.active).toBeNull();
  });

  test('leaves the lease alone once a newer one is active', async () => {
    const { events, lease, leases } = setup();
    leases.active = null;
    await releaseLeaseAfterFailedStartup(undefined, lease, leases);
    expect(events).toEqual([]);
  });
});
