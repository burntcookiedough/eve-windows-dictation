import type { ServerStatePayload } from '../../shared/types';
import { formatReadinessMessage, getReadinessMessage } from '../../shared/readiness-messages';

type SettingsRecoveryState = Pick<ServerStatePayload, 'status' | 'managed' | 'port' | 'wsUrl' | 'version' | 'engineStatus' | 'modelDownload' | 'restartReason'>;

export interface EnginePreparationLifecycle {
  pending: Record<string, unknown>;
  requested: boolean;
  active: boolean;
  observed: boolean;
  applying: boolean;
}

export interface ManagedServerPreparationRecovery extends EnginePreparationLifecycle {
  message: string;
}

/**
 * Identify a meaningful server transition without using uptime or byte-level
 * progress, so a failed settings request is retried once per readiness state.
 */
export function serverSettingsStateKey(state: SettingsRecoveryState | null | undefined): string {
  const engine = state?.engineStatus;
  const model = state?.modelDownload;
  return [
    state?.status ?? 'none',
    state?.port ?? '',
    state?.wsUrl ?? '',
    state?.version ?? '',
    engine?.current ?? '',
    engine?.status ?? '',
    engine?.pending?.engine ?? '',
    engine?.pending?.status ?? '',
    model?.model ?? '',
    model?.status ?? '',
    model?.phase ?? '',
  ].join('|');
}

export function shouldRetryServerSettings(
  state: SettingsRecoveryState | null | undefined,
  connected: boolean,
  loading: boolean,
  lastAttemptKey: string | null,
): boolean {
  if (!state || state.status !== 'running' || connected || loading) return false;
  return serverSettingsStateKey(state) !== lastAttemptKey;
}

export function shouldClearServerSettings(
  state: SettingsRecoveryState | null | undefined,
): boolean {
  return state !== null && state !== undefined && state.status !== 'running';
}

/**
 * Clear interrupted preparation flags when a managed server leaves running.
 * A GPU retry retains the draft so it can be reconciled with a fresh read.
 */
export function recoverInterruptedManagedPreparation(
  state: SettingsRecoveryState | null | undefined,
  lifecycle: EnginePreparationLifecycle,
): ManagedServerPreparationRecovery | null {
  if (!shouldClearServerSettings(state) || state?.managed !== true) return null;

  const preserveDraft = state.restartReason === 'gpu_retry';
  const interrupted = lifecycle.requested
    || lifecycle.active
    || lifecycle.observed
    || lifecycle.applying
    || (!preserveDraft && Object.keys(lifecycle.pending).length > 0);

  if (!interrupted) return null;

  return {
    pending: preserveDraft ? lifecycle.pending : {},
    requested: false,
    active: false,
    observed: false,
    applying: false,
    message: formatReadinessMessage(getReadinessMessage('preparation_interrupted')),
  };
}
