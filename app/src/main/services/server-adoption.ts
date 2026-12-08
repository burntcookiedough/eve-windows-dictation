import type { ServerPidFile } from '../../shared/types.js';
import type { GpuPackManager, RuntimeLease } from './gpu-pack-manager.js';
import { acquireAdoptionLease, type RuntimeLeaseLedger } from './server-gpu-runtime.js';
import { matchesExpectedRuntime, type ExpectedRuntimeIdentity, type HealthState } from './server-health.js';
import { serverManagerLog as log, type TerminationTarget } from './server-manager-contracts.js';

/** What adoption needs from ServerManager. Every call dispatches on the manager at call time. */
export interface AdoptionHost {
  gpuPackManager: GpuPackManager | undefined;
  leases: RuntimeLeaseLedger;
  isProcessAlive: (pid: number) => boolean;
  isOwnedServerProcess: (pid: number, recordedStartedAt: number) => Promise<boolean>;
  getHealthState: (port: number) => Promise<HealthState>;
  /** The identity a packaged build requires; null in development. */
  expectedIdentity: () => Promise<ExpectedRuntimeIdentity | null>;
  /** Keeps the lease protecting a server that is still running. */
  holdLease: (lease: RuntimeLease, pid: number) => Promise<void>;
  adoptServer: (
    pidData: ServerPidFile,
    health: HealthState,
    lease: RuntimeLease | null,
    identity: ExpectedRuntimeIdentity | null,
  ) => Promise<void>;
  terminateExisting: (targets: TerminationTarget[]) => Promise<{ exited: boolean; aborted?: boolean }>;
  shouldAbort: () => boolean;
  clearSnapshot: () => void;
  reportError: (message: string) => void;
}

/**
 * Adopt the live server named by the PID file, or report why it is refused.
 * Detection never signals the process.
 */
export async function adoptDetectedServer(pidData: ServerPidFile, host: AdoptionHost): Promise<boolean> {
  if (!(await host.isOwnedServerProcess(pidData.pid, pidData.startedAt))) {
    log.warn('PID file belongs to an unverified process; refusing adoption', {
      pid: pidData.pid,
    });
    host.reportError('Server process ownership could not be verified');
    return false;
  }

  // Check health only after process ownership is proven.
  const health = await host.getHealthState(pidData.port);
  if (!health.healthy) {
    log.warn('Server process alive but not responding to health checks');
    host.clearSnapshot();
    host.reportError('Server not responding');
    return false;
  }

  const expected = await host.expectedIdentity();
  if (expected && !matchesExpectedRuntime(health.runtime, expected)) {
    log.warn('Detected server runtime does not match this Eve build');
    host.reportError('Existing server uses a different runtime; start Eve server to replace it');
    return false;
  }

  let adoptedLease: RuntimeLease | null = null;
  if (health.runtime?.pack_id) {
    const adoption = await acquireAdoptionLease(host.gpuPackManager, health.runtime.pack_id, pidData.pid);
    switch (adoption.kind) {
      case 'no_manager':
        log.warn('Detected server requires GPU pack but GpuPackManager is unavailable; refusing adoption');
        host.reportError('GPU runtime lease unavailable for existing server');
        return false;
      case 'acquire_failed':
        log.warn('Failed to acquire runtime lease for detected server', { error: adoption.error });
        host.reportError('GPU runtime lease unavailable for existing server');
        return false;
      case 'none':
        log.warn('Failed to acquire runtime lease for detected server; refusing adoption');
        host.reportError('GPU runtime lease unavailable for existing server');
        return false;
      case 'mismatch':
        log.warn('Acquired lease packId does not match detected server packId; releasing and refusing adoption');
        try { await host.leases.release(adoption.lease); } catch {}
        host.reportError('GPU runtime mismatch for existing server');
        return false;
      case 'bind_failed':
        log.warn('Failed to bind server PID to acquired lease; retaining protection and refusing adoption', { error: adoption.error });
        await host.holdLease(adoption.lease, pidData.pid);
        host.reportError('Failed to bind GPU lease to existing server');
        return false;
      case 'bound':
        adoptedLease = adoption.lease;
    }
  }

  // Found a healthy server
  await host.adoptServer(pidData, health, adoptedLease, expected);

  log.info('Detected running server', { pid: pidData.pid, port: pidData.port });
  return true;
}

/**
 * Settle a live server found while starting: adopt it, or stop it. Returns true
 * only when it is gone and startup should continue.
 */
export async function adoptOrStopRunningServer(
  pidData: ServerPidFile,
  expected: ExpectedRuntimeIdentity | null,
  host: AdoptionHost,
): Promise<boolean> {
  const owned = await host.isOwnedServerProcess(pidData.pid, pidData.startedAt);
  if (host.shouldAbort()) return false;
  if (!owned) {
    log.warn('PID file belongs to an unverified process; refusing replacement', {
      pid: pidData.pid,
    });
    host.reportError('Server process ownership could not be verified');
    return false;
  }

  let adoptedLease: RuntimeLease | null = null;
  let leaseOk = true;
  const health = await host.getHealthState(pidData.port);
  if (host.shouldAbort()) return false;
  if (health.healthy && (!expected || matchesExpectedRuntime(health.runtime, expected))) {
    if (health.runtime?.pack_id) {
      const adoption = await acquireAdoptionLease(host.gpuPackManager, health.runtime.pack_id, pidData.pid);
      // A mismatched or unbound lease stays held until the server is confirmed dead.
      if ('lease' in adoption) adoptedLease = adoption.lease;
      leaseOk = adoption.kind === 'bound';
    }

    if (leaseOk) {
      log.info('Found existing healthy server, adopting');
      await host.adoptServer(pidData, health, adoptedLease, expected);
      return false;
    }

    log.warn('Existing server GPU pack could not be leased; terminating it to avoid unleased GPU runtime');
  }

  log.warn('Existing owned Eve server is unhealthy or uses a different runtime; terminating it');
  if (adoptedLease) await host.holdLease(adoptedLease, pidData.pid);
  try {
    const result = await host.terminateExisting(
      [{ pid: pidData.pid, signal: (sig) => process.kill(pidData.pid, sig) }],
    );
    if (result.aborted) {
      return false;
    }
    if (!result.exited) {
      host.reportError('Existing server did not stop');
      return false;
    }
  } catch {
    host.reportError('Existing server could not be stopped');
    return false;
  } finally {
    if (adoptedLease && !host.isProcessAlive(pidData.pid)) {
      try { await host.leases.release(adoptedLease); } catch {}
      host.leases.clearActiveIf(adoptedLease);
    }
  }
  return true;
}
