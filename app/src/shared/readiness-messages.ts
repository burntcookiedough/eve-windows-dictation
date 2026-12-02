import type { ServerStatePayload } from './types.js';

export interface ReadinessMessage {
  title: string;
  nextStep: string;
}

export interface ReadinessMessageOptions {
  percent?: number | null;
  model?: string | null;
  fallbackTitle?: string;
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
        title: 'Checking speech model files',
        nextStep: 'Keep Eve open until the check finishes.',
      };
    case 'downloading':
      return {
        title: percent !== null ? `Downloading model (${percent}%)` : 'Downloading model',
        nextStep: 'Keep Eve open until the download finishes.',
      };
    case 'loading':
      return {
        title: 'Preparing speech model',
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
  const found = findReadinessMessage(code, options);
  if (found) return found;
  if (options.fallbackTitle) {
    return { title: options.fallbackTitle, nextStep: '' };
  }
  return DEFAULT_ERROR_MESSAGE;
}

export function formatReadinessMessage(message: ReadinessMessage): string {
  const title = message.title.trim();
  const nextStep = message.nextStep.trim();
  const withPeriod = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
  if (!title) return nextStep ? withPeriod(nextStep) : '';
  if (!nextStep) return withPeriod(title);
  return `${withPeriod(title)} ${withPeriod(nextStep)}`;
}

/**
 * Resolve a stable readiness error code from server/model error payloads
 * without leaking raw exception or server terminology to the UI.
 */
export function resolveReadinessErrorCode(input: ReadinessErrorInput): string {
  if (typeof input.errorCode === 'string' && input.errorCode.trim().length > 0) {
    const trimmed = input.errorCode.trim();
    if (findReadinessMessage(trimmed)) return trimmed;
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
  return 'engine_failed';
}

export function resolveServerReadinessErrorCode(
  state: Pick<ServerStatePayload, 'error' | 'engineStatus' | 'modelDownload'> | null | undefined,
): string {
  return resolveReadinessErrorCode({
    engineMessage: state?.engineStatus?.pending?.message ?? state?.engineStatus?.message,
    downloadDetail: state?.modelDownload?.detail,
    serverError: state?.error,
  });
}
