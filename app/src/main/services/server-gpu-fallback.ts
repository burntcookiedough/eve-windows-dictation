import { GPU_FALLBACK_WARNING_PREFIX } from '../../shared/constants.js';
import type {
  DiagnosticWarning,
  EngineStatus,
  ServerDiagnostics,
  ServerRuntimeFingerprint,
  ServerStatus,
} from '../../shared/types.js';
import type { HealthState } from './server-health.js';
import type { GpuFallbackNotice } from './server-manager-contracts.js';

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
    action: 'Your saved model and device settings are unchanged. Restart Eve to retry GPU.',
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
