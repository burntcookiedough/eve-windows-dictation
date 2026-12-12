import type {
  EngineStatus,
  ModelDownloadState,
  PasteReadiness,
  ServerDiagnostics,
  ServerPidFile,
  ServerRuntimeFingerprint,
  ServerStatePayload,
  ServerStatus,
} from '../../shared/types.js';
import { diagnosticModelFailureCode } from './diagnostics-report.js';
import { withGpuFallbackDiagnostics } from './server-gpu-fallback.js';
import type { HealthState } from './server-health.js';
import { serverManagerLog as log, type GpuFallbackNotice } from './server-manager-contracts.js';

export interface ServerStateFacts {
  status: ServerStatus;
  currentError: string | null;
  pidFile: ServerPidFile | null;
  startedAt: number | null;
  managed: boolean;
  pasteReadiness: PasteReadiness | undefined;
  restartReason?: ServerStatePayload['restartReason'];
}

export class HealthSnapshot {
  version: string | null = null;
  diagnostics: ServerDiagnostics | null = null;
  modelDownload: ModelDownloadState | null = null;
  engineStatus: EngineStatus | null = null;
  runtime: ServerRuntimeFingerprint | null = null;

  setDiagnostics(next?: ServerDiagnostics): boolean {
    const nextValue = next ?? null;
    const currentSerialized = JSON.stringify(this.diagnostics);
    const nextSerialized = JSON.stringify(nextValue);
    if (currentSerialized === nextSerialized) {
      return false;
    }
    this.diagnostics = nextValue;
    return true;
  }

  setRuntime(next?: ServerRuntimeFingerprint): boolean {
    const value = next ?? null;
    if (JSON.stringify(this.runtime) === JSON.stringify(value)) return false;
    this.runtime = value;
    return true;
  }

  setModelDownload(next?: ModelDownloadState): boolean {
    const nextValue = next ?? null;
    const currentSerialized = JSON.stringify(this.modelDownload);
    const nextSerialized = JSON.stringify(nextValue);
    if (currentSerialized === nextSerialized) {
      return false;
    }
    this.modelDownload = nextValue;
    return true;
  }

  setEngineStatus(next?: EngineStatus): boolean {
    const nextValue = next ?? null;
    if (JSON.stringify(this.engineStatus) === JSON.stringify(nextValue)) {
      return false;
    }
    if (nextValue?.status === 'error') {
      const code = diagnosticModelFailureCode(nextValue.error_code);
      if (this.engineStatus?.status !== 'error' || diagnosticModelFailureCode(this.engineStatus.error_code) !== code) {
        log.warn('Speech model preparation failed', { code });
      }
    }
    this.engineStatus = nextValue;
    return true;
  }

  /** A polled reply. A reply without a version keeps the last one. */
  applyPolled(health: HealthState): boolean {
    const changed = this.apply(health);
    if (!health.version || health.version === this.version) return changed;
    this.version = health.version;
    return true;
  }

  /** Forgets the server entirely, version included. */
  reset(): void {
    this.version = null;
    this.clear();
  }

  /** Clears transient snapshot fields without resetting `version` (quirk a). */
  clear(): boolean {
    return this.apply({});
  }

  /** Evaluates all four setters eagerly before combining change flags (quirk e). */
  apply(health: Pick<HealthState, 'diagnostics' | 'modelDownload' | 'engineStatus' | 'runtime'>): boolean {
    const diagnosticsChanged = this.setDiagnostics(health.diagnostics);
    const downloadChanged = this.setModelDownload(health.modelDownload);
    const engineChanged = this.setEngineStatus(health.engineStatus);
    const runtimeChanged = this.setRuntime(health.runtime);
    return diagnosticsChanged || downloadChanged || engineChanged || runtimeChanged;
  }
}

export function serverStatePayload(
  facts: ServerStateFacts,
  snapshot: Pick<HealthSnapshot, 'version' | 'diagnostics' | 'modelDownload' | 'engineStatus' | 'runtime'>,
  notice: (GpuFallbackNotice & { episodeId: string }) | null,
  errorOverride?: string,
): ServerStatePayload {
  const uptime =
    facts.status === 'running' && facts.startedAt
      ? Date.now() - facts.startedAt
      : undefined;

  return {
    status: facts.status,
    pid: facts.pidFile?.pid,
    port: facts.pidFile?.port,
    version: snapshot.version ?? undefined,
    uptime,
    error: errorOverride ?? (facts.currentError ?? undefined),
    wsUrl: facts.pidFile?.port
      ? `ws://localhost:${facts.pidFile.port}/transcribe`
      : undefined,
    managed: facts.managed,
    engineStatus: snapshot.engineStatus ?? undefined,
    diagnostics: withGpuFallbackDiagnostics(snapshot.diagnostics, notice, {
      status: facts.status,
      engineStatus: snapshot.engineStatus,
      runtime: snapshot.runtime,
    }) ?? undefined,
    modelDownload: snapshot.modelDownload ?? undefined,
    runtime: snapshot.runtime ?? undefined,
    pasteReadiness: facts.pasteReadiness,
    gpuFallbackEpisodeId: notice?.episodeId,
    restartReason: facts.restartReason,
  };
}
