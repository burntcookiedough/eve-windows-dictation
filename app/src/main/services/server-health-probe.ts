import { parseHealthyResponse, type HealthState } from './server-health.js';
import { HEALTH_REQUEST_TIMEOUT_MS } from './server-manager-contracts.js';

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
