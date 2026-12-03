import { GPU_FALLBACK_WARNING_PREFIX } from './constants.js';
import type { DiagnosticWarning, EngineStatus, ModelDownloadState, ServerStatePayload } from './types.js';

export interface ReadinessMessage {
  title: string;
  nextStep: string;
}

export interface FormattedDiagnosticWarning {
  message: string;
  action?: string;
  url?: string;
}

export interface ReadinessMessageOptions {
  percent?: number | null;
  model?: string | null;
}

export interface ReadinessFailureSnapshot {
  status?: ServerStatePayload['status'] | null;
  error?: string | null;
  engineStatus?: EngineStatus | null;
  modelDownload?: ModelDownloadState | null;
  model?: string | null;
}

export interface ReadinessFailureSelection {
  code: string;
  message: ReadinessMessage;
  formatted: string;
}

export interface ReadinessErrorInput {
  errorCode?: string | null;
  engineMessage?: string | null;
  downloadDetail?: string | null;
  serverError?: string | null;
}

const DEFAULT_ERROR_MESSAGE: ReadinessMessage = {
  title: 'Speech setup needs attention',
  nextStep: 'Try again in Settings, or restart Eve.',
};

function normalizePercent(percent: number | null | undefined): number | null {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  return Math.max(0, Math.min(100, Math.round(percent)));
}

function modelLabel(model: string | null | undefined): string | null {
  if (typeof model !== 'string') return null;
  const trimmed = model.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Map a readiness, microphone, or speech-setup code to plain-language copy
 * with a single next step. Shared across main, overlay, and app surfaces.
 */
export function findReadinessMessage(
  code: string,
  options: ReadinessMessageOptions = {},
): ReadinessMessage | null {
  const percent = normalizePercent(options.percent);
  const model = modelLabel(options.model);

  if (code.startsWith('audio_capture_') || code === 'NotAllowedError' || code === 'NotFoundError' || code === 'OverconstrainedError' || code === 'AudioCaptureError') {
    const rawCode = code.startsWith('audio_capture_') ? code.slice('audio_capture_'.length) : code;
    if (rawCode === 'NotAllowedError') {
      return {
        title: 'Microphone blocked',
        nextStep: 'Allow microphone access in Windows Settings and try again.',
      };
    }
    if (rawCode === 'NotFoundError' || rawCode === 'OverconstrainedError') {
      return {
        title: 'No microphone found',
        nextStep: 'Reconnect your microphone or choose another in Settings.',
      };
    }
    return {
      title: 'Microphone unavailable',
      nextStep: 'Check your microphone in Settings and try again.',
    };
  }

  switch (code) {
    case 'connecting':
      return {
        title: 'Starting speech setup',
        nextStep: 'Keep Eve open until it is ready.',
      };
    case 'stale':
      return {
        title: 'Checking speech model',
        nextStep: 'Keep Eve open for a moment.',
      };
    case 'checking':
      return {
        title: model ? `Checking ${model}` : 'Checking speech model files',
        nextStep: 'Keep Eve open until the check finishes.',
      };
    case 'downloading':
      return {
        title: percent !== null ? `Downloading model (${percent}%)` : 'Downloading model',
        nextStep: 'Keep Eve open until the download finishes.',
      };
    case 'loading':
      return {
        title: model ? `Preparing ${model}` : 'Preparing speech model',
        nextStep: 'Keep Eve open and try again in a moment.',
      };
    case 'engine_not_ready':
      if (percent !== null) {
        return {
          title: `Downloading model (${percent}%)`,
          nextStep: 'Keep Eve open until the download finishes.',
        };
      }
      return {
        title: 'Preparing speech model',
        nextStep: 'Keep Eve open and try again in a moment.',
      };
    case 'preparing':
      return {
        title: 'Dictation is ready',
        nextStep: 'Auto-paste is still starting.',
      };
    case 'ready':
      return {
        title: 'Speech model is ready',
        nextStep: '',
      };
    case 'paste_degraded':
      return {
        title: 'Dictation is ready',
        nextStep: 'Auto-paste is unavailable.',
      };
    case 'missing':
      return {
        title: model ? `${model} is not ready` : 'Speech model is not ready',
        nextStep: 'Open Settings to download or choose a speech model.',
      };
    case 'partial':
      return {
        title: model ? `${model} needs more files` : 'Speech model download incomplete',
        nextStep: 'Open Settings to finish downloading the model.',
      };
    case 'unavailable':
      return {
        title: 'Speech setup unavailable',
        nextStep: 'Try again in Settings, or restart Eve.',
      };
    case 'insufficient_space':
      return {
        title: 'Not enough disk space',
        nextStep: 'Free up disk space, then try again in Settings.',
      };
    case 'disk_check_failed':
      return {
        title: 'Could not check disk space',
        nextStep: 'Check your storage drive, then try again in Settings.',
      };
    case 'offline_cache_miss':
      return {
        title: 'Internet connection needed',
        nextStep: 'Connect to the internet, then try again in Settings.',
      };
    case 'provider_unreachable':
      return {
        title: 'Could not download model',
        nextStep: 'Check your internet connection, then try again in Settings.',
      };
    case 'download_failed':
      return {
        title: 'Model download failed',
        nextStep: 'Check your internet connection and try again in Settings.',
      };
    case 'authentication_failed':
      return {
        title: 'Model access denied',
        nextStep: 'Check your model access or choose another model in Settings.',
      };
    case 'repository_unavailable':
      return {
        title: 'Speech model not found',
        nextStep: 'Choose another speech model in Settings and try again.',
      };
    case 'cuda_unavailable':
      return {
        title: 'GPU setup failed',
        nextStep: 'Switch to CPU in Settings, or restart Eve.',
      };
    case 'cuda_dll_missing':
      return {
        title: 'GPU support unavailable',
        nextStep: 'Update your NVIDIA driver or switch to CPU in Settings.',
      };
    case 'vc_redist_missing':
      return {
        title: 'Windows runtime component missing',
        nextStep: 'Install the Microsoft Visual C++ Redistributable, then restart Eve.',
      };
    case 'nvidia_driver_old':
      return {
        title: 'NVIDIA driver needs an update',
        nextStep: 'Update your NVIDIA driver and restart Eve.',
      };
    case 'diagnostics_refreshing':
      return {
        title: 'Checking system hardware',
        nextStep: 'Wait a moment and check again.',
      };
    case 'vram_exhausted':
      return {
        title: 'GPU memory low',
        nextStep: 'Close other GPU apps or choose a smaller model in Settings.',
      };
    case 'server_identity_mismatch':
      return {
        title: 'Speech setup needs restart',
        nextStep: 'Restart Eve to finish updating.',
      };
    case 'server_not_found':
      return {
        title: 'Speech files missing',
        nextStep: 'Restart Eve, or reinstall if the problem continues.',
      };
    case 'server_unresponsive':
    case 'server_exited':
    case 'server_start_failed':
      return {
        title: 'Speech setup stopped',
        nextStep: 'Try again in Settings, or restart Eve.',
      };
    case 'preparation_interrupted':
      return {
        title: 'Model setup interrupted',
        nextStep: 'Restart speech setup in Settings, then select your model again.',
      };
    case 'preparation_failed':
    case 'model_load_failed':
    case 'engine_failed':
    case 'error':
      return DEFAULT_ERROR_MESSAGE;
    case 'recording_busy':
      return {
        title: 'Busy',
        nextStep: 'Wait for the current dictation to finish.',
      };
    case 'paste_warming_up':
      return {
        title: 'Auto-paste starting',
        nextStep: 'Dictation works now; text will copy if paste is not ready.',
      };
    default:
      return null;
  }
}

export function getReadinessMessage(
  code: string,
  options: ReadinessMessageOptions = {},
): ReadinessMessage {
  return findReadinessMessage(code, options) ?? DEFAULT_ERROR_MESSAGE;
}

export function formatReadinessMessage(message: ReadinessMessage): string {
  const title = message.title.trim();
  const nextStep = message.nextStep.trim();
  const withPeriod = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
  if (!title) return nextStep ? withPeriod(nextStep) : '';
  if (!nextStep) return withPeriod(title);
  return `${withPeriod(title)} ${withPeriod(nextStep)}`;
}

const GENERIC_ERROR_CODES = new Set(['preparation_failed', 'engine_failed', 'error']);

/**
 * Resolve a stable readiness error code from server/model error payloads
 * without leaking raw exception or server terminology to the UI.
 */
export function resolveReadinessErrorCode(input: ReadinessErrorInput): string {
  const explicitCode = typeof input.errorCode === 'string' ? input.errorCode.trim() : '';
  if (explicitCode.length > 0 && !GENERIC_ERROR_CODES.has(explicitCode) && findReadinessMessage(explicitCode)) {
    return explicitCode;
  }

  const combined = [input.downloadDetail, input.engineMessage, input.serverError]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join('\n')
    .toLowerCase();

  if (combined.includes('not enough free space') || combined.includes('disk space') || combined.includes('enospc') || combined.includes('insufficient_space')) {
    return 'insufficient_space';
  }
  if (combined.includes('cannot inspect') && (combined.includes('free space') || combined.includes('cache filesystem'))) {
    return 'disk_check_failed';
  }
  if (combined.includes('offline') || combined.includes('outgoing traffic has been disabled')) {
    return 'offline_cache_miss';
  }
  if (
    combined.includes('could not reach the model provider') ||
    combined.includes('network error') ||
    combined.includes('timed out') ||
    combined.includes('timeout') ||
    combined.includes('connection') ||
    combined.includes('tls') ||
    combined.includes('ssl')
  ) {
    return 'provider_unreachable';
  }
  if (combined.includes('authentication failed') || combined.includes('unauthorized') || combined.includes('invalid token')) {
    return 'authentication_failed';
  }
  if (combined.includes('repository could not be accessed') || combined.includes('repository not found') || combined.includes('gated')) {
    return 'repository_unavailable';
  }
  if (combined.includes('cuda runtime dlls are missing') || combined.includes('ctranslate2 did not confirm cuda')) {
    return 'cuda_dll_missing';
  }
  if (combined.includes('cuda') || combined.includes('cudnn') || combined.includes('cublas')) {
    return 'cuda_unavailable';
  }
  if (combined.includes('vram')) {
    return 'vram_exhausted';
  }
  if (combined.includes('download failed')) {
    return 'download_failed';
  }
  if (combined.includes('different runtime') || combined.includes('runtime identity')) {
    return 'server_identity_mismatch';
  }
  if (combined.includes('cannot find server executable')) {
    return 'server_not_found';
  }
  if (
    combined.includes('exited unexpectedly') ||
    combined.includes('health check') ||
    combined.includes('pid file') ||
    combined.includes('not responding') ||
    combined.includes('failed to start server')
  ) {
    return 'server_unresponsive';
  }
  if (combined.includes('stopped while model settings were being prepared')) {
    return 'preparation_interrupted';
  }
  return explicitCode.length > 0 && findReadinessMessage(explicitCode) ? explicitCode : 'engine_failed';
}

export function resolveServerReadinessErrorCode(
  state: Pick<ServerStatePayload, 'error' | 'engineStatus' | 'modelDownload'> | null | undefined,
): string {
  return resolveReadinessErrorCode({
    errorCode: state?.engineStatus?.pending?.error_code ?? state?.engineStatus?.error_code,
    engineMessage: state?.engineStatus?.pending?.message ?? state?.engineStatus?.message,
    downloadDetail: state?.modelDownload?.detail,
    serverError: state?.error,
  });
}

function selectFailureCode(snapshot: ReadinessFailureSnapshot): string | null {
  const hasProcessError = typeof snapshot.error === 'string' && snapshot.error.trim().length > 0;
  if (snapshot.status === 'error' || hasProcessError) {
    return resolveReadinessErrorCode({ serverError: snapshot.error });
  }
  if (snapshot.engineStatus?.status === 'error') {
    const engineCode = resolveReadinessErrorCode({
      errorCode: snapshot.engineStatus.error_code,
      engineMessage: snapshot.engineStatus.message,
    });
    if (!GENERIC_ERROR_CODES.has(engineCode)) {
      return engineCode;
    }
    if (snapshot.modelDownload?.status === 'error') {
      const downloadCode = resolveReadinessErrorCode({
        downloadDetail: snapshot.modelDownload.detail,
      });
      if (!GENERIC_ERROR_CODES.has(downloadCode)) {
        return downloadCode;
      }
    }
    return engineCode;
  }
  if (snapshot.modelDownload?.status === 'error') {
    return resolveReadinessErrorCode({
      downloadDetail: snapshot.modelDownload.detail,
    });
  }
  return null;
}

/**
 * Select the single active readiness failure by strict source priority:
 * speech-process error > current engine error > failed model download.
 * Terminal `pending` objects (`pending.status === 'error'`) are ignored so stale
 * switch details do not override a recovered or higher-priority failure.
 */
export function selectReadinessFailure(
  snapshot: ReadinessFailureSnapshot | null | undefined,
): ReadinessFailureSelection | null {
  if (!snapshot) return null;
  const code = selectFailureCode(snapshot);
  if (!code) return null;
  const model = snapshot.model ?? snapshot.modelDownload?.model;
  const message = getReadinessMessage(code, { model });
  return {
    code,
    message,
    formatted: formatReadinessMessage(message),
  };
}

/**
 * Translate setup diagnostic warnings into plain language while preserving the
 * PR #303 CPU fallback warning verbatim.
 */
export function formatDiagnosticWarning(warning: DiagnosticWarning): FormattedDiagnosticWarning {
  if (warning.message.startsWith(GPU_FALLBACK_WARNING_PREFIX)) {
    return {
      message: warning.message,
      action: warning.action,
      url: warning.url,
    };
  }
  const mapped = findReadinessMessage(warning.code);
  if (!mapped) {
    return {
      message: warning.message,
      action: warning.action,
      url: warning.url,
    };
  }
  return {
    message: mapped.title,
    action: mapped.nextStep || warning.action,
    url: warning.url,
  };
}
