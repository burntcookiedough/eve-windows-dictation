/**
 * Owns the services startup creates. Read the bindings directly and write them
 * only through `attachAppServices`.
 */
import type { createAppGpuPackManager } from './services/gpu-pack-manager.js';
import type { HistoryService } from './services/history.js';
import type { ServerManager } from './services/server-manager.js';

export let historyService: HistoryService | null = null;
export let gpuPackManager: ReturnType<typeof createAppGpuPackManager> | null = null;
export let serverManager: ServerManager | null = null;

/** Attach each service as soon as it exists, so quit cleanup reaches it if startup fails later. */
export function attachAppServices(services: {
  historyService?: HistoryService;
  gpuPackManager?: ReturnType<typeof createAppGpuPackManager>;
  serverManager?: ServerManager;
}): void {
  historyService = services.historyService ?? historyService;
  gpuPackManager = services.gpuPackManager ?? gpuPackManager;
  serverManager = services.serverManager ?? serverManager;
}
