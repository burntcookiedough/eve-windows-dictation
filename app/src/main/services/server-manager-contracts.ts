import type { spawn } from 'child_process';
import type { ServerPidFile } from '../../shared/types.js';
import { createLogger } from '../lib/logger.js';
import type { ValidatedGpuRuntime } from './gpu-pack-manager.js';
import type { HealthState } from './server-health.js';

export const serverManagerLog = createLogger('ServerManager');

export const MAX_LOG_ENTRIES = 500;
export const SERVER_LOG_DELIVERY_INTERVAL_MS = 50;
export const SERVER_LOG_DELIVERY_BATCH_SIZE = 50;
export const HEALTH_POLL_INTERVAL_MS = 3000;
// Server-side GPU probes may consume their full two-second timeout. Keep
// enough response overhead here while still finishing before the next poll.
export const HEALTH_REQUEST_TIMEOUT_MS = 2500;
export const STOP_TIMEOUT_MS = 10000;
export const QUIT_SERVER_GRACE_MS = 2000;
export const FORCE_KILL_GRACE_MS = 5000;
export const FORCE_STOP_TIMEOUT_MS = 2000;

export interface GpuFallbackNotice {
  code: 'cuda_dll_missing' | 'cuda_unavailable' | 'cuda_load_timeout';
  reason: string;
  at: string;
}

export type LifecycleRequestKind = 'start' | 'stop' | 'restart' | 'gpu-fallback' | 'gpu-retry' | 'cleanup';

export interface TerminationTarget {
  pid?: number;
  signal: (sig: 'SIGTERM' | 'SIGKILL') => void;
  canSignal?: () => Promise<boolean>;
}

export interface ServerCommand {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  directRuntimeProcess?: boolean;
}

export interface ProcessProbe {
  isProcessAlive: (pid: number) => boolean;
  waitForProcessExit: (pid: number, timeoutMs: number) => Promise<boolean>;
  isOwnedServerProcess: (pid: number, recordedStartedAt: number) => Promise<boolean>;
}

export interface ServerManagerDeps {
  spawn?: typeof spawn;
  isProcessAlive?: (pid: number) => boolean;
  isOwnedServerProcess?: (pid: number, recordedStartedAt: number) => Promise<boolean>;
  getHealthState?: (port: number, timeoutMs?: number) => Promise<HealthState>;
  getServerCommand?: (gpuRuntime: ValidatedGpuRuntime | null) => ServerCommand | null;
  waitForPidFile?: (
    readFn: () => ServerPidFile | null,
    timeoutMs: number,
    spawnStartedAt?: number,
  ) => Promise<ServerPidFile | null>;
  waitForHealth?: (port: number, timeoutMs: number) => Promise<HealthState | null>;
  waitForProcessExit?: (pid: number, timeoutMs: number) => Promise<boolean>;
  readPidFile?: (requireCurrentApp?: boolean) => ServerPidFile | null;
  readPersistedSettings?: (path: string) => string;
  healthPollIntervalMs?: number;
  monotonicNow?: () => number;
  appVersion?: string;
  isPackaged?: boolean;
}
