import type { GpuStartupDeadline } from './server-gpu-fallback.js';
import { parseHealthyResponse, type HealthState } from './server-health.js';
import { HEALTH_REQUEST_TIMEOUT_MS, type GpuFallbackNotice } from './server-manager-contracts.js';

/**
 * Check server health by hitting the /health endpoint.
 */
export async function fetchHealthState(
  port: number,
  timeoutMs = HEALTH_REQUEST_TIMEOUT_MS,
): Promise<HealthState> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://localhost:${port}/health`, {
      signal: controller.signal,
    });

    if (!response.ok) {
      return { healthy: false };
    }

    return parseHealthyResponse(await response.json());
  } catch {
    return { healthy: false };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Wait for health check to pass within the outer deadline.
 */
export async function waitForHealthy(
  probeHealth: (port: number, timeoutMs?: number) => Promise<HealthState>,
  port: number,
  timeoutMs: number,
  fullProbeWindow = false,
): Promise<HealthState | null> {
  const deadline = performance.now() + timeoutMs;
  do {
    const remainingMs = deadline - performance.now();
    if (!fullProbeWindow && remainingMs <= 0) return null;
    // CUDA startup gets a complete probe before declaring a timeout.
    const probeTimeoutMs = fullProbeWindow ? HEALTH_REQUEST_TIMEOUT_MS : Math.min(HEALTH_REQUEST_TIMEOUT_MS, remainingMs);
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const health = await Promise.race([
        probeHealth(port, probeTimeoutMs),
        new Promise<null>((resolve) => {
          probeTimer = setTimeout(() => resolve(null), probeTimeoutMs);
        }),
      ]);
      if (health?.healthy) return health;
    } finally {
      if (probeTimer !== undefined) clearTimeout(probeTimer);
    }

    const remainingAfterCheckMs = deadline - performance.now();
    if (remainingAfterCheckMs <= 0) return null;

    await new Promise((resolve) => {
      setTimeout(resolve, Math.min(500, remainingAfterCheckMs));
    });
  } while (performance.now() < deadline);
  return null;
}

export interface HealthPollerOptions {
  serverPid: number | undefined;
  childPid: number | undefined;
  intervalMs: number;
  deadline?: GpuStartupDeadline;
}

export interface HealthPollerHost {
  probeHealth: (port: number) => Promise<HealthState>;
  isProcessAlive: (pid: number) => boolean;
  runtimeMatches: (health: HealthState) => boolean;
  monotonicNow: () => number;
  onProcessLost: () => Promise<void>;
  onGpuFallback: (fallback: GpuFallbackNotice, generation: number) => Promise<void>;
  onUnhealthy: () => void;
  onIdentityChanged: () => void;
  onHealthy: (health: HealthState) => void;
}

export class HealthPoller {
  private interval: ReturnType<typeof setInterval> | null = null;
  private generation = 0;

  isCurrent(gen: number): boolean {
    return gen === this.generation;
  }

  start(port: number, options: HealthPollerOptions, host: HealthPollerHost): void {
    this.stop();
    const generation = this.generation;
    const { serverPid, childPid, intervalMs, deadline } = options;
    let pollInFlight = false;
    this.interval = setInterval(async () => {
      if (pollInFlight || !this.isCurrent(generation)) return;
      pollInFlight = true;
      try {
        // Give the final probe its normal response window so we can distinguish
        // a completed load or a reported error from a server that is still stuck.
        const health = await host.probeHealth(port);
        if (!this.isCurrent(generation)) return;
        if (serverPid && !host.isProcessAlive(serverPid) && (!childPid || !host.isProcessAlive(childPid))) {
          await host.onProcessLost();
          return;
        }
        const runtimeMatches = host.runtimeMatches(health);
        if (deadline) {
          const verifiedHealth = health.healthy && runtimeMatches;
          const fallback = deadline.check(health, verifiedHealth, host.monotonicNow());
          if (fallback) {
            await host.onGpuFallback(fallback, generation);
            return;
          }
        }
        if (!health.healthy) {
          host.onUnhealthy();
          return;
        }
        if (!runtimeMatches) {
          host.onIdentityChanged();
          return;
        }
        host.onHealthy(health);
      } finally {
        pollInFlight = false;
      }
    }, intervalMs);
  }

  /** Bumps generation even when no interval is active (quirk d). */
  stop(): void {
    this.generation += 1;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }
}
