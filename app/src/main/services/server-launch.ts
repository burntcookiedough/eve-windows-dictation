import type { ChildProcess } from 'child_process';
import type { ServerPidFile } from '../../shared/types.js';
import type { RuntimeLease } from './gpu-pack-manager.js';
import type { RuntimeLeaseLedger } from './server-gpu-runtime.js';
import { matchesExpectedRuntime, type ExpectedRuntimeIdentity, type HealthState } from './server-health.js';
import { serverManagerLog as log, type TerminationTarget } from './server-manager-contracts.js';
import { START_HEALTH_TIMEOUT_MS, START_PID_TIMEOUT_MS } from './server-startup.js';

/**
 * Process identity and lease operations for one spawned server. Each child's
 * handlers keep their own instance, so a stale child can only release its own lease.
 */
export class ManagedLaunch {
  readonly childPid: number | undefined;
  boundServerPid: number | undefined;
  verifiedServerKnown = false;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(
    readonly child: ChildProcess,
    /**
     * The bundled standalone interpreter runs main.py in this child. Legacy
     * venv launchers may leave an undiscovered interpreter alive after exit.
     */
    readonly directRuntimeProcess: boolean,
    readonly lease: RuntimeLease | null,
    private readonly leases: RuntimeLeaseLedger,
    private readonly isProcessAlive: (pid: number) => boolean,
  ) {
    this.childPid = child.pid;
  }

  markServerVerified(pid: number): void {
    this.boundServerPid = pid;
    this.verifiedServerKnown = true;
  }

  async bind(pid: number, role: 'wrapper' | 'server' = 'server'): Promise<void> {
    const op = this.opQueue.then(async () => {
      if (!this.lease) return;
      if (this.leases.isReleased(this.lease)) {
        throw new Error('Runtime lease already released');
      }
      this.boundServerPid = pid;
      await this.lease.bindServerPid(pid, role);
    });
    this.opQueue = op.catch(() => {});
    return op;
  }

  async release(force = false): Promise<void> {
    const op = this.opQueue.then(async () => {
      if (!this.lease) return;
      // A launcher can exit before its daemon writes the PID file.
      // Until discovery completes, its exit cannot prove all consumers died.
      if (this.childPid && !this.verifiedServerKnown && !this.directRuntimeProcess) return;
      if (!force || this.directRuntimeProcess) {
        const liveness = this.liveness();
        if (liveness.isChildAlive || liveness.isServerAlive) {
          log.warn('Refusing to release runtime lease while process is still alive', liveness);
          return;
        }
      }
      this.leases.clearActiveIf(this.lease);
      try {
        await this.leases.release(this.lease);
      } catch (leaseErr) {
        log.warn('Failed to release runtime lease on process exit', { error: leaseErr });
      }
    });
    this.opQueue = op.catch(() => {});
    return op;
  }

  anyAlive(): boolean {
    const { isChildAlive, isServerAlive } = this.liveness();
    return isChildAlive || isServerAlive;
  }

  wrapperExitedWithLiveServer(): boolean {
    const serverPid = this.boundServerPid;
    return serverPid !== undefined && serverPid !== this.childPid && this.isProcessAlive(serverPid);
  }

  /** A failed startup may release only once every possible consumer is known to be dead. */
  canReleaseAfterFailure(): boolean {
    return !this.anyAlive() && (this.verifiedServerKnown || this.directRuntimeProcess || !this.childPid);
  }

  private liveness() {
    const childPid = this.childPid;
    const isChildAlive = childPid ? this.isProcessAlive(childPid) : false;
    const serverPid = this.boundServerPid;
    const isServerAlive = serverPid ? this.isProcessAlive(serverPid) : false;
    return { childPid, isChildAlive, serverPid, isServerAlive };
  }
}

export interface LaunchReadinessHost {
  waitForPidFile: (timeoutMs: number, spawnStartedAt: number) => Promise<ServerPidFile | null>;
  isProcessAlive: (pid: number) => boolean;
  isOwnedServerProcess: (pid: number, recordedStartedAt: number) => Promise<boolean>;
  terminateProcesses: (targets: TerminationTarget[]) => Promise<unknown>;
  waitForHealth: (port: number, timeoutMs: number, fullProbeWindow: boolean) => Promise<HealthState | null>;
  /** Runs once the PID file's process is proven to be Eve's server. */
  onServerVerified: (pidData: ServerPidFile) => void;
}

export interface LaunchBudget {
  spawnStartedAt: number;
  /** One monotonic deadline for a packaged GPU launch; undefined otherwise. */
  gpuDeadline: number | undefined;
  monotonicNow: () => number;
  expectedIdentity: ExpectedRuntimeIdentity | null;
}

export type LaunchReadiness =
  | { kind: 'ready'; pidData: ServerPidFile; health: HealthState }
  | { kind: 'gpu_timeout' };

/**
 * Take a spawned server from process start to verified health. Throws on failure
 * with messages that ServerManager maps to user-facing copy.
 */
export async function awaitLaunchReadiness(
  launch: ManagedLaunch,
  host: LaunchReadinessHost,
  budget: LaunchBudget,
): Promise<LaunchReadiness> {
  const { child, childPid, directRuntimeProcess, lease } = launch;
  const { spawnStartedAt, gpuDeadline, expectedIdentity } = budget;
  const startupWait = (defaultMs: number) => gpuDeadline === undefined
    ? defaultMs : Math.max(0, gpuDeadline - budget.monotonicNow());

  if (childPid && lease) {
    try {
      await launch.bind(childPid, directRuntimeProcess ? 'server' : 'wrapper');
    } catch (bindErr) {
      log.error('Failed to bind child process PID to runtime lease; stopping child', { error: bindErr });
      await host.terminateProcesses([{ pid: childPid, signal: (sig) => child.kill(sig) }]);
      throw new Error('Failed to bind runtime lease to server PID');
    }
  }

  // Wait for PID file to appear (indicates server is ready)
  const pidData = await host.waitForPidFile(startupWait(START_PID_TIMEOUT_MS), spawnStartedAt);
  if (!pidData) {
    if (gpuDeadline !== undefined && directRuntimeProcess && childPid && host.isProcessAlive(childPid)) {
      return { kind: 'gpu_timeout' };
    }
    throw new Error('Server did not write PID file within timeout');
  }

  if (!(await host.isOwnedServerProcess(pidData.pid, pidData.startedAt))) {
    throw new Error('Server process ownership could not be verified');
  }
  launch.markServerVerified(pidData.pid);
  host.onServerVerified(pidData);

  if (pidData.pid && lease) {
    try {
      await launch.bind(pidData.pid);
    } catch (bindErr) {
      log.error('Failed to bind PID file PID to runtime lease; stopping child', { error: bindErr });
      const targets: TerminationTarget[] = [{ pid: childPid, signal: (sig) => child.kill(sig) }];
      if (pidData.pid !== childPid) {
        targets.push({ pid: pidData.pid, signal: (sig) => process.kill(pidData.pid, sig) });
      }
      await host.terminateProcesses(targets);
      throw new Error('Failed to bind runtime lease to server PID');
    }
  }

  // Wait for health check to pass
  const health = await host.waitForHealth(pidData.port, startupWait(START_HEALTH_TIMEOUT_MS), gpuDeadline !== undefined);
  if (!health) {
    if (gpuDeadline !== undefined && host.isProcessAlive(pidData.pid)) {
      return { kind: 'gpu_timeout' };
    }
    throw new Error('Server health check did not pass within timeout');
  }
  if (expectedIdentity && !matchesExpectedRuntime(health.runtime, expectedIdentity)) {
    throw new Error('Server runtime identity did not match this Eve build');
  }

  if (!host.isProcessAlive(pidData.pid)) {
    throw new Error('Server process exited before startup completed');
  }

  return { kind: 'ready', pidData, health };
}
