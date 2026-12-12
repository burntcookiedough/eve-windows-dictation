import { readFileSync } from 'node:fs';
import { GPU_FALLBACK_WARNING_PREFIX } from '../../shared/constants.js';
import type {
  DiagnosticWarning,
  EngineStatus,
  ModelDownloadState,
  ServerDiagnostics,
  ServerRuntimeFingerprint,
  ServerStatus,
} from '../../shared/types.js';
import type { HealthState } from './server-health.js';
import type { GpuFallbackNotice } from './server-manager-contracts.js';
import { GPU_STARTUP_TIMEOUT_MS } from './server-startup.js';

/** The fallback server's environment shadows the persisted device in its settings API. */
export function shouldRetryPersistedGpu(
  settingsPath: string,
  readSettings: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): boolean {
  try {
    const settings = JSON.parse(readSettings(settingsPath));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
    return !Object.hasOwn(settings, 'whisper_device')
      || settings.whisper_device === 'auto' || settings.whisper_device === 'cuda';
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
  }
}

export function gpuStartupFinished(health: HealthState): boolean {
  return health.engineStatus?.status === 'ready' || health.engineStatus?.status === 'error'
    || health.runtime?.effective_device === 'cpu';
}

export function gpuStartupTimeoutNotice(): GpuFallbackNotice {
  return {
    code: 'cuda_load_timeout',
    reason: 'CUDA model startup timed out.',
    at: new Date().toISOString(),
  };
}

export function classifyGpuModelError({ engineStatus, runtime }: HealthState): GpuFallbackNotice | null {
  if (runtime?.effective_device === 'cpu' || engineStatus?.status !== 'error' || engineStatus.info) return null;

  const code = engineStatus.error_code;
  if (code !== 'cuda_dll_missing' && code !== 'cuda_unavailable') return null;

  const reason = engineStatus.message?.trim() || (
    code === 'cuda_dll_missing'
      ? 'CUDA runtime DLLs are missing.'
      : 'The selected model could not initialize the CUDA runtime.'
  );
  return {
    code,
    reason,
    at: new Date().toISOString(),
  };
}

export function withGpuFallbackDiagnostics(
  diagnostics: ServerDiagnostics | null,
  notice: GpuFallbackNotice | null,
  state: {
    status: ServerStatus;
    engineStatus: EngineStatus | null;
    runtime: ServerRuntimeFingerprint | null;
  },
): ServerDiagnostics | null {
  if (!notice || state.status !== 'running' || state.engineStatus?.status !== 'ready'
    || state.runtime?.effective_device !== 'cpu') {
    return diagnostics;
  }
  const warning: DiagnosticWarning = {
    code: notice.code,
    message: `${GPU_FALLBACK_WARNING_PREFIX} ${notice.reason}`,
    action: 'Your saved model and device settings are unchanged. Restart the speech server in Settings, or restart Eve, to retry GPU.',
    severity: 'warning',
  };
  if (!diagnostics) {
    return {
      generated_at: notice.at,
      cuda: { available: false, device: 'cpu', reason: notice.reason },
      cuda_dlls: {
        available: notice.code !== 'cuda_dll_missing',
        detail: notice.code === 'cuda_dll_missing' ? notice.reason : null,
      },
      nvidia_driver: { available: false },
      vc_redist: { required: false },
      warnings: [warning],
    };
  }
  const existing = diagnostics.warnings ?? [];
  const filtered = existing.filter((item) => item.code !== warning.code);
  return {
    ...diagnostics,
    cuda_dlls: notice.code === 'cuda_dll_missing'
      ? { available: false, detail: notice.reason }
      : diagnostics.cuda_dlls,
    warnings: [warning, ...filtered],
  };
}

export class GpuStartupDeadline {
  private deadline: number | undefined;
  private downloadPhase: 'checking' | 'downloading' | 'loading' = 'checking';
  private downloadedBytes: number | undefined;

  constructor(deadline: number, now: number, initialDownload?: ModelDownloadState) {
    this.deadline = deadline;
    this.observeDownload(initialDownload, now);
  }

  private observeDownload(download: ModelDownloadState | undefined, now: number): void {
    if (this.downloadPhase === 'loading') return;
    if (download?.phase === 'downloading') {
      this.downloadPhase = 'downloading';
      const bytes = download.downloaded_bytes;
      if (bytes !== undefined) {
        // The first count can include cached bytes. Only subsequent growth
        // proves progress, and repeated/stale health snapshots buy no time.
        if (this.downloadedBytes !== undefined && bytes > this.downloadedBytes) {
          this.deadline = now + GPU_STARTUP_TIMEOUT_MS;
        }
        this.downloadedBytes = Math.max(this.downloadedBytes ?? 0, bytes);
      }
    } else if (this.downloadPhase === 'downloading' && download?.phase === 'loading') {
      this.downloadPhase = 'loading';
      this.deadline = now + GPU_STARTUP_TIMEOUT_MS;
    }
  }

  check(health: HealthState, verified: boolean, now: number): GpuFallbackNotice | null {
    if (this.deadline === undefined) return null;
    let fallback = verified ? classifyGpuModelError(health) : null;
    if (verified && gpuStartupFinished(health)) {
      this.deadline = undefined;
    } else if (now >= this.deadline) {
      fallback = gpuStartupTimeoutNotice();
    } else if (verified) {
      this.observeDownload(health.modelDownload, now);
    }
    if (fallback) {
      this.deadline = undefined;
      return fallback;
    }
    return null;
  }
}
