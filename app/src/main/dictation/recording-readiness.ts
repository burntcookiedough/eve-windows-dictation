/** Decides whether the speech server's current state allows a recording to start. */
import {
  formatReadinessMessage,
  getModelProgressPhase,
  getReadinessMessage,
  selectReadinessFailure,
} from '../../shared/readiness-messages.js';
import type { ServerStatePayload } from '../../shared/types.js';

export interface RecordingStartRefusal {
  /** The overlay error. */
  code: string;
  message: string;
  /** What the caller logs. */
  level: 'warn' | 'error';
  logMessage: string;
  logFields: Record<string, unknown>;
}

/** Null when recording may start. Development builds never refuse. */
export function recordingStartRefusal(
  serverState: ServerStatePayload | undefined,
  isPackaged: boolean,
): RecordingStartRefusal | null {
  if (!isPackaged) return null;

  // A failed switch to another model leaves the current engine ready; only a
  // failed process or an engine that is not ready blocks recording.
  const processFailed =
    serverState?.status === 'error' || Boolean(serverState?.error?.trim());
  const readinessFailure =
    processFailed || serverState?.engineStatus?.status !== 'ready'
      ? selectReadinessFailure(serverState)
      : null;
  if (readinessFailure) {
    return {
      code: readinessFailure.code,
      message: readinessFailure.formatted,
      level: 'warn',
      logMessage: 'Cannot start recording: speech setup needs attention',
      logFields: {
        serverStatus: serverState?.status,
        engineStatus: serverState?.engineStatus?.status ?? 'unknown',
        code: readinessFailure.code,
      },
    };
  }

  if (serverState?.status !== 'running' || !serverState.wsUrl) {
    return {
      code: 'connecting',
      message: formatReadinessMessage(getReadinessMessage('connecting')),
      level: 'error',
      logMessage: 'Cannot start recording: managed server URL unavailable',
      logFields: {
        serverStatus: serverState?.status,
        managed: serverState?.managed,
      },
    };
  }

  if (serverState.engineStatus?.status !== 'ready') {
    const engineStatus = serverState.engineStatus;
    const modelDownload = serverState.modelDownload;
    const code = getModelProgressPhase(modelDownload) ?? 'engine_not_ready';
    const message = formatReadinessMessage(
      getReadinessMessage(code, {
        percent: code === 'downloading' ? modelDownload?.progress_percent : undefined,
        model: modelDownload?.model,
      }),
    );
    return {
      code,
      message,
      level: 'warn',
      logMessage: 'Cannot start recording: speech model is not ready',
      logFields: {
        engine: engineStatus?.current,
        engineStatus: engineStatus?.status ?? 'unknown',
        code,
        message: engineStatus?.message,
      },
    };
  }

  return null;
}
