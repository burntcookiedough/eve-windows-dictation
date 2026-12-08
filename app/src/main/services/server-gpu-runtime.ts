import type { GpuPackManager, RuntimeLease, ValidatedGpuRuntime } from './gpu-pack-manager.js';
import type { ExpectedRuntimeIdentity } from './server-health.js';
import { serverManagerLog as log } from './server-manager-contracts.js';

/** The runtime fingerprint a packaged server must report to count as this Eve build. */
export function expectedRuntimeIdentity(build: string, packId: string | null): ExpectedRuntimeIdentity {
  return { app_build: build, server_build: build, pack_id: packId };
}

/**
 * Lease the GPU runtime for a managed launch. Never rejects: without a lease the
 * launch runs on CPU.
 */
export async function acquireLaunchRuntime(
  gpuPackManager: GpuPackManager | undefined,
): Promise<{ lease: RuntimeLease | null; runtime: ValidatedGpuRuntime | null }> {
  if (!gpuPackManager || typeof gpuPackManager.acquireRuntime !== 'function') {
    return { lease: null, runtime: null };
  }
  try {
    const lease = await gpuPackManager.acquireRuntime();
    return { lease, runtime: lease ? lease.runtime : null };
  } catch (err) {
    log.warn('Failed to acquire GPU runtime lease; falling back to CPU', { error: err });
    return { lease: null, runtime: null };
  }
}

export type AdoptionLease =
  | { kind: 'no_manager' }
  | { kind: 'acquire_failed'; error: unknown }
  | { kind: 'none' }
  | { kind: 'mismatch'; lease: RuntimeLease }
  | { kind: 'bind_failed'; lease: RuntimeLease; error: unknown }
  | { kind: 'bound'; lease: RuntimeLease };

/**
 * Lease and bind the GPU runtime that an already running server reports.
 * Does not log or release: each caller decides what happens to the lease.
 */
export async function acquireAdoptionLease(
  gpuPackManager: GpuPackManager | undefined,
  packId: string,
  pid: number,
): Promise<AdoptionLease> {
  if (!gpuPackManager || typeof gpuPackManager.acquireRuntime !== 'function') {
    return { kind: 'no_manager' };
  }
  let lease: RuntimeLease | null;
  try {
    lease = await gpuPackManager.acquireRuntime();
  } catch (error) {
    return { kind: 'acquire_failed', error };
  }
  if (!lease) return { kind: 'none' };
  if (lease.runtime.packId !== packId) return { kind: 'mismatch', lease };
  try {
    await lease.bindServerPid(pid);
  } catch (error) {
    return { kind: 'bind_failed', lease, error };
  }
  return { kind: 'bound', lease };
}

export interface RuntimeConsumers {
  pids: number[];
  identified: boolean;
}

/**
 * Tracks which GPU runtime leases are held and which processes still consume
 * them. A lease stays protected until every consumer is confirmed dead.
 */
export class RuntimeLeaseLedger {
  active: RuntimeLease | null = null;
  consumers: RuntimeConsumers = { pids: [], identified: false };
  readonly retained = new Map<RuntimeLease, RuntimeConsumers>();
  private readonly releases = new WeakMap<RuntimeLease, Promise<void>>();

  release(lease: RuntimeLease): Promise<void> {
    const existingRelease = this.releases.get(lease);
    if (existingRelease) return existingRelease;

    // Keep completed releases shared with an exit event that arrives after stop.
    const release = Promise.resolve().then(() => lease.release()).catch((error) => {
      this.releases.delete(lease);
      throw error;
    });
    this.releases.set(lease, release);
    return release;
  }

  async replace(
    next: RuntimeLease | null,
    pids: number[],
    identified: boolean,
    isProcessAlive: (pid: number) => boolean,
  ): Promise<void> {
    const previous = this.active;
    if (previous && previous !== next) this.retained.set(previous, this.consumers);
    this.active = next;
    this.setConsumers(pids, identified);
    for (const [lease, consumers] of this.retained) {
      if (consumers.identified && consumers.pids.length > 0 && consumers.pids.every((pid) => !isProcessAlive(pid))) {
        try {
          await this.release(lease);
          this.retained.delete(lease);
        } catch (error) { log.warn('Failed to release prior runtime lease', { error }); }
      }
    }
  }

  /**
   * Release the lease of a stopped server. A lease that cannot be released stays
   * retained under its consumers, so the next replace() retries it.
   */
  async releaseStopped(
    lease: RuntimeLease | null,
    consumers: RuntimeConsumers,
    isProcessAlive: (pid: number) => boolean,
  ): Promise<void> {
    this.active = null;
    if (lease) {
      try {
        await this.release(lease);
      } catch (error) {
        this.retained.set(lease, consumers);
        log.warn('Failed to release runtime lease on stop', { error });
      }
    }
    await this.replace(null, [], false, isProcessAlive);
  }

  setConsumers(pids: number[], identified: boolean): void {
    this.consumers = { pids, identified };
  }

  clearActiveIf(lease: RuntimeLease | null): void {
    if (this.active === lease) this.active = null;
  }

  /** True once a release has started, until it fails. */
  isReleased(lease: RuntimeLease): boolean {
    return this.releases.has(lease);
  }

  hasOutstanding(): boolean {
    return this.active !== null || this.retained.size > 0;
  }
}
