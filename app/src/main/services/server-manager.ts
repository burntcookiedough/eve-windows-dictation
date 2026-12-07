import { app, BrowserWindow } from 'electron';
import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import { IPC_CHANNELS } from '../../shared/constants.js';
import type {
  ServerStatus,
  ServerPidFile,
  PasteReadiness,
  ServerStatePayload,
  ServerLogEntry,
  ServerDiagnostics,
  ModelDownloadState,
  EngineStatus,
  ServerRuntimeFingerprint,
} from '../../shared/types.js';
import { diagnosticModelFailureCode } from './diagnostics-report.js';
import {
  matchesExpectedRuntime,
  type HealthState,
  type ExpectedRuntimeIdentity,
} from './server-health.js';
import {
  GPU_STARTUP_TIMEOUT_MS,
  START_HEALTH_TIMEOUT_MS,
  START_PID_TIMEOUT_MS,
  waitForPidFile,
} from './server-startup.js';
import type { GpuPackManager, RuntimeLease, ValidatedGpuRuntime } from './gpu-pack-manager.js';
import {
  FORCE_KILL_GRACE_MS,
  FORCE_STOP_TIMEOUT_MS,
  HEALTH_POLL_INTERVAL_MS,
  HEALTH_REQUEST_TIMEOUT_MS,
  QUIT_SERVER_GRACE_MS,
  STOP_TIMEOUT_MS,
  serverManagerLog as log,
  type GpuFallbackNotice,
  type LifecycleRequestKind,
  type ServerCommand,
  type ServerManagerDeps,
  type TerminationTarget,
} from './server-manager-contracts.js';
import {
  defaultIsProcessAlive,
  pollProcessExit,
  queryOwnedServerProcess,
  readServerPidFile,
  removeStalePidFile,
  terminateProcesses as terminateServerProcesses,
} from './server-process-control.js';
import {
  buildServerLaunchEnvironment,
  resolvePackagedServerCommand,
} from './server-launch-environment.js';
import {
  classifyGpuModelError,
  gpuStartupFinished,
  gpuStartupTimeoutNotice,
  withGpuFallbackDiagnostics,
} from './server-gpu-fallback.js';
import { fetchHealthState, waitForHealthy } from './server-health-probe.js';
import { ServerLogCapture } from './server-log-capture.js';

export type { ServerManagerDeps };

export class ServerManager {
  constructor(
    private readonly gpuPackManager?: GpuPackManager,
    private readonly deps?: ServerManagerDeps,
  ) {}

  private status: ServerStatus = 'idle';
  private currentError: string | null = null;
  private activeRuntimeLease: RuntimeLease | null = null;
  private activeRuntimeConsumers: { pids: number[]; identified: boolean } = { pids: [], identified: false };
  private retainedRuntimeLeases = new Map<RuntimeLease, { pids: number[]; identified: boolean }>();
  private runtimeLeaseReleases = new WeakMap<RuntimeLease, Promise<void>>();
  private processGeneration = 0;
  private startInFlight: Promise<void> | null = null;
  private lifecycleTail: Promise<void> = Promise.resolve();
  private lastLifecycleRequest: { kind: LifecycleRequestKind; promise: Promise<void> } | null = null;
  private cleaningUp = false;
  private unidentifiedLegacyLaunches = 0;
  private childProcess: ChildProcess | null = null;
  private pidFile: ServerPidFile | null = null;
  private readonly logCapture = new ServerLogCapture(() => this.mainWindow);
  private healthPollInterval: ReturnType<typeof setInterval> | null = null;
  private healthPollGeneration = 0;
  private mainWindow: BrowserWindow | null = null;
  private managed = false; // Whether we spawned the server (production) vs detected it (dev)
  private startedAt: number | null = null;
  private serverVersion: string | null = null;
  private diagnostics: ServerDiagnostics | null = null;
  private modelDownload: ModelDownloadState | null = null;
  private engineStatus: EngineStatus | null = null;
  private runtime: ServerRuntimeFingerprint | null = null;
  private runningRuntimeIdentity: ExpectedRuntimeIdentity | null = null;
  private pasteReadiness: PasteReadiness | undefined;
  private gpuFallbackNotice: GpuFallbackNotice | null = null;

  private async expectedRuntime(): Promise<{
    identity: ExpectedRuntimeIdentity;
    gpuRuntime: ValidatedGpuRuntime | null;
  }> {
    const gpuRuntime = this.gpuFallbackNotice
      ? null
      : (await this.gpuPackManager?.getValidatedRuntime() ?? null);
    const build = this.deps?.appVersion ?? app.getVersion();
    return {
      identity: { app_build: build, server_build: build, pack_id: gpuRuntime?.packId ?? null },
      gpuRuntime,
    };
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  /** Publishes auto-paste readiness with the server state the UI shows as Ready. */
  setPasteReadiness(readiness: PasteReadiness): void {
    if (this.pasteReadiness === readiness) return;
    this.pasteReadiness = readiness;
    this.broadcastState();
  }

  /**
   * Get Electron's PID path, supplied verbatim to Python via MURMUR_PID_FILE.
   */
  private getPidFilePath(): string {
    return path.join(app.getPath('userData'), 'server.pid');
  }

  /**
   * Read and parse the PID file.
   */
  private readPidFile(strict = true): ServerPidFile | null {
    if (this.deps?.readPidFile) return this.deps.readPidFile(strict);
    return readServerPidFile(this.getPidFilePath(), strict);
  }

  /**
   * Check if a process is alive by attempting to send signal 0.
   */
  private isProcessAlive(pid: number): boolean {
    if (this.deps?.isProcessAlive) return this.deps.isProcessAlive(pid);
    return defaultIsProcessAlive(pid);
  }

  private releaseRuntimeLease(lease: RuntimeLease): Promise<void> {
    const existingRelease = this.runtimeLeaseReleases.get(lease);
    if (existingRelease) return existingRelease;

    // Keep completed releases shared with an exit event that arrives after stop.
    const release = Promise.resolve().then(() => lease.release()).catch((error) => {
      this.runtimeLeaseReleases.delete(lease);
      throw error;
    });
    this.runtimeLeaseReleases.set(lease, release);
    return release;
  }

  private async replaceRuntimeLease(next: RuntimeLease | null, pids: number[], identified: boolean): Promise<void> {
    const previous = this.activeRuntimeLease;
    if (previous && previous !== next) this.retainedRuntimeLeases.set(previous, this.activeRuntimeConsumers);
    this.activeRuntimeLease = next;
    this.activeRuntimeConsumers = { pids, identified };
    for (const [lease, consumers] of this.retainedRuntimeLeases) {
      if (consumers.identified && consumers.pids.length > 0 && consumers.pids.every((pid) => !this.isProcessAlive(pid))) {
        try {
          await this.releaseRuntimeLease(lease);
          this.retainedRuntimeLeases.delete(lease);
        } catch (error) { log.warn('Failed to release prior runtime lease', { error }); }
      }
    }
  }

  /**
   * Check server health by hitting the /health endpoint.
   */
  private async getHealthState(
    port: number,
    timeoutMs = HEALTH_REQUEST_TIMEOUT_MS,
  ): Promise<HealthState> {
    if (this.deps?.getHealthState) return this.deps.getHealthState(port, timeoutMs);
    return fetchHealthState(port, timeoutMs);
  }

  /**
   * Start health polling for a running server.
   */
  private startHealthPolling(port: number, gpuDeadline?: number, initialDownload?: ModelDownloadState): void {
    this.stopHealthPolling();
    const generation = this.healthPollGeneration;
    const serverPid = this.pidFile?.pid;
    const childPid = this.childProcess?.pid;
    const pollIntervalMs = this.deps?.healthPollIntervalMs ?? HEALTH_POLL_INTERVAL_MS;
    let downloadPhase: 'checking' | 'downloading' | 'loading' = 'checking';
    let downloadedBytes: number | undefined;
    const observeDownload = (download: ModelDownloadState | undefined, now: number) => {
      if (downloadPhase === 'loading') return;
      if (download?.phase === 'downloading') {
        downloadPhase = 'downloading';
        const bytes = download.downloaded_bytes;
        if (bytes !== undefined) {
          // The first count can include cached bytes. Only subsequent growth
          // proves progress, and repeated/stale health snapshots buy no time.
          if (downloadedBytes !== undefined && bytes > downloadedBytes) {
            gpuDeadline = now + GPU_STARTUP_TIMEOUT_MS;
          }
          downloadedBytes = Math.max(downloadedBytes ?? 0, bytes);
        }
      } else if (downloadPhase === 'downloading' && download?.phase === 'loading') {
        downloadPhase = 'loading';
        gpuDeadline = now + GPU_STARTUP_TIMEOUT_MS;
      }
    };
    if (gpuDeadline !== undefined) observeDownload(initialDownload, this.monotonicNow());
    let pollInFlight = false;
    this.healthPollInterval = setInterval(async () => {
      if (pollInFlight || generation !== this.healthPollGeneration) return;
      pollInFlight = true;
      try {
        // Give the final probe its normal response window so we can distinguish
        // a completed load or a reported error from a server that is still stuck.
        const health = await this.getHealthState(port);
        if (generation !== this.healthPollGeneration) return;
        if (serverPid && !this.isProcessAlive(serverPid) && (!childPid || !this.isProcessAlive(childPid))) {
          log.warn('Server process no longer running');
          this.stopHealthPolling();
          this.childProcess = null;
          this.pidFile = null;
          this.setRuntime(undefined);
          this.setEngineStatus(undefined);
          this.setModelDownload(undefined);
          this.setDiagnostics(undefined);
          this.updateStatus('error', 'Server process exited unexpectedly');
          await this.replaceRuntimeLease(null, [], false);
          return;
        }
        const runtimeMatches = !(this.deps?.isPackaged ?? app.isPackaged) || !this.runningRuntimeIdentity
          || matchesExpectedRuntime(health.runtime, this.runningRuntimeIdentity);
        if (gpuDeadline !== undefined) {
          const verifiedHealth = health.healthy && runtimeMatches;
          let fallback = verifiedHealth ? classifyGpuModelError(health) : null;
          const now = this.monotonicNow();
          if (verifiedHealth && gpuStartupFinished(health)) {
            gpuDeadline = undefined;
          } else if (now >= gpuDeadline) {
            fallback = gpuStartupTimeoutNotice();
          } else if (verifiedHealth) {
            observeDownload(health.modelDownload, now);
          }
          if (fallback) {
            gpuDeadline = undefined;
            await this.enqueueLifecycle('gpu-fallback', async () => {
              if (generation === this.healthPollGeneration) await this.restartWithoutGpu(fallback);
            });
            return;
          }
        }

        if (!health.healthy) {
          if (this.status === 'running') {
            log.warn('Server health check failed');
            this.setDiagnostics(undefined);
            this.setModelDownload(undefined);
            this.setEngineStatus(undefined);
            this.setRuntime(undefined);
            this.updateStatus('error', 'Health check failed');
          }
          return;
        }

        if (!runtimeMatches) {
          log.warn('Server runtime identity changed during health polling');
          this.updateStatus('error', 'Server runtime identity changed');
          return;
        }

        const recovered = this.status === 'error';
        if (recovered) {
          this.status = 'running';
          this.currentError = null;
        }
        const diagnosticsChanged = this.setDiagnostics(health.diagnostics);
        const downloadChanged = this.setModelDownload(health.modelDownload);
        const engineChanged = this.setEngineStatus(health.engineStatus);
        const runtimeChanged = this.setRuntime(health.runtime);
        let shouldBroadcast = recovered || diagnosticsChanged || downloadChanged || engineChanged || runtimeChanged;

        if (health.version && health.version !== this.serverVersion) {
          this.serverVersion = health.version;
          shouldBroadcast = true;
        }

        if (shouldBroadcast) {
          this.broadcastState();
        }
      } finally {
        pollInFlight = false;
      }
    }, pollIntervalMs);
  }

  private monotonicNow(): number {
    return this.deps?.monotonicNow?.() ?? performance.now();
  }

  private async restartWithoutGpu(notice: GpuFallbackNotice): Promise<void> {
    if (this.cleaningUp || this.gpuFallbackNotice) return;

    log.warn('GPU model initialization failed; restarting once in CPU-only mode', {
      code: notice.code,
    });
    this.gpuFallbackNotice = notice;
    await this.stopOnce(STOP_TIMEOUT_MS, { skipGraceful: notice.code === 'cuda_load_timeout' });
    if (!this.cleaningUp && this.status === 'stopped') {
      await this.startOnce();
    }
  }

  private setDiagnostics(next?: ServerDiagnostics): boolean {
    const nextValue = next ?? null;
    const currentSerialized = JSON.stringify(this.diagnostics);
    const nextSerialized = JSON.stringify(nextValue);
    if (currentSerialized === nextSerialized) {
      return false;
    }
    this.diagnostics = nextValue;
    return true;
  }

  private setRuntime(next?: ServerRuntimeFingerprint): boolean {
    const value = next ?? null;
    if (JSON.stringify(this.runtime) === JSON.stringify(value)) return false;
    this.runtime = value;
    return true;
  }

  private setModelDownload(next?: ModelDownloadState): boolean {
    const nextValue = next ?? null;
    const currentSerialized = JSON.stringify(this.modelDownload);
    const nextSerialized = JSON.stringify(nextValue);
    if (currentSerialized === nextSerialized) {
      return false;
    }
    this.modelDownload = nextValue;
    return true;
  }

  private async isOwnedServerProcess(pid: number, recordedStartedAt: number): Promise<boolean> {
    if (this.childProcess?.pid === pid) return true;
    if (this.deps?.isOwnedServerProcess) return this.deps.isOwnedServerProcess(pid, recordedStartedAt);
    return queryOwnedServerProcess(pid, recordedStartedAt);
  }

  private setEngineStatus(next?: EngineStatus): boolean {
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

  /**
   * Stop health polling.
   */
  private stopHealthPolling(): void {
    this.healthPollGeneration += 1;
    if (this.healthPollInterval) {
      clearInterval(this.healthPollInterval);
      this.healthPollInterval = null;
    }
  }

  /**
   * Update status and broadcast to renderer.
   */
  private updateStatus(status: ServerStatus, error?: string): void {
    this.status = status;
    this.currentError = status === 'error' ? (error ?? null) : null;
    this.broadcastState(error);
  }

  /**
   * Broadcast current state to renderer.
   */
  private broadcastState(error?: string): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;

    const payload = this.getState(error);
    this.mainWindow.webContents.send(IPC_CHANNELS.SERVER_STATE_CHANGE, payload);
  }

  /**
   * Get current server state payload.
   */
  getState(errorOverride?: string): ServerStatePayload {
    const uptime =
      this.status === 'running' && this.startedAt
        ? Date.now() - this.startedAt
        : undefined;

    return {
      status: this.status,
      pid: this.pidFile?.pid,
      port: this.pidFile?.port,
      version: this.serverVersion ?? undefined,
      uptime,
      error: errorOverride ?? (this.currentError ?? undefined),
      wsUrl: this.pidFile?.port
        ? `ws://localhost:${this.pidFile.port}/transcribe`
        : undefined,
      managed: this.managed,
      engineStatus: this.engineStatus ?? undefined,
      diagnostics: withGpuFallbackDiagnostics(this.diagnostics, this.gpuFallbackNotice, {
        status: this.status,
        engineStatus: this.engineStatus,
        runtime: this.runtime,
      }) ?? undefined,
      modelDownload: this.modelDownload ?? undefined,
      runtime: this.runtime ?? undefined,
      pasteReadiness: this.pasteReadiness,
    };
  }

  /**
   * Get buffered logs.
   */
  getLogs(): ServerLogEntry[] {
    return this.logCapture.snapshot();
  }

  /**
   * Detect an existing server (for dev mode).
   * Returns true if a healthy server was found.
   */
  async detectExisting(): Promise<boolean> {
    log.info('Detecting existing server');

    const pidData = this.readPidFile();
    if (!pidData) {
      log.info('No PID file found');
      this.serverVersion = null;
      this.setDiagnostics(undefined);
      this.setModelDownload(undefined);
      this.setEngineStatus(undefined);
      this.setRuntime(undefined);
      this.updateStatus('stopped');
      return false;
    }

    // Check if process is alive
    if (!this.isProcessAlive(pidData.pid)) {
      log.info('PID file exists but process is dead, cleaning up');
      removeStalePidFile(this.getPidFilePath());
      this.serverVersion = null;
      this.setDiagnostics(undefined);
      this.setModelDownload(undefined);
      this.setEngineStatus(undefined);
      this.setRuntime(undefined);
      this.updateStatus('stopped');
      return false;
    }

    if (!(await this.isOwnedServerProcess(pidData.pid, pidData.startedAt))) {
      log.warn('PID file belongs to an unverified process; refusing adoption', {
        pid: pidData.pid,
      });
      this.updateStatus('error', 'Server process ownership could not be verified');
      return false;
    }

    // Check health only after process ownership is proven.
    const health = await this.getHealthState(pidData.port);
    if (!health.healthy) {
      log.warn('Server process alive but not responding to health checks');
      this.serverVersion = null;
      this.setDiagnostics(undefined);
      this.setModelDownload(undefined);
      this.setEngineStatus(undefined);
      this.setRuntime(undefined);
      this.updateStatus('error', 'Server not responding');
      return false;
    }

    const isPackaged = this.deps?.isPackaged ?? app.isPackaged;
    const expected = isPackaged ? (await this.expectedRuntime()).identity : null;
    if (expected && !matchesExpectedRuntime(health.runtime, expected)) {
      log.warn('Detected server runtime does not match this Eve build');
      this.updateStatus('error', 'Existing server uses a different runtime; start Eve server to replace it');
      return false;
    }

    let adoptedLease: RuntimeLease | null = null;
    if (health.runtime?.pack_id) {
      if (!this.gpuPackManager || typeof this.gpuPackManager.acquireRuntime !== 'function') {
        log.warn('Detected server requires GPU pack but GpuPackManager is unavailable; refusing adoption');
        this.updateStatus('error', 'GPU runtime lease unavailable for existing server');
        return false;
      }
      try {
        adoptedLease = await this.gpuPackManager.acquireRuntime();
      } catch (err) {
        log.warn('Failed to acquire runtime lease for detected server', { error: err });
        this.updateStatus('error', 'GPU runtime lease unavailable for existing server');
        return false;
      }
      if (!adoptedLease) {
        log.warn('Failed to acquire runtime lease for detected server; refusing adoption');
        this.updateStatus('error', 'GPU runtime lease unavailable for existing server');
        return false;
      }
      if (adoptedLease.runtime.packId !== health.runtime.pack_id) {
        log.warn('Acquired lease packId does not match detected server packId; releasing and refusing adoption');
        try { await this.releaseRuntimeLease(adoptedLease); } catch {}
        this.updateStatus('error', 'GPU runtime mismatch for existing server');
        return false;
      }
      try {
        await adoptedLease.bindServerPid(pidData.pid);
      } catch (bindErr) {
        log.warn('Failed to bind server PID to acquired lease; retaining protection and refusing adoption', { error: bindErr });
        await this.replaceRuntimeLease(adoptedLease, [pidData.pid], true);
        this.updateStatus('error', 'Failed to bind GPU lease to existing server');
        return false;
      }
    }

    // Found a healthy server
    await this.replaceRuntimeLease(adoptedLease, [pidData.pid], true);
    this.pidFile = pidData;
    this.startedAt = pidData.startedAt;
    this.serverVersion = health.version ?? null;
    this.setDiagnostics(health.diagnostics);
    this.setModelDownload(health.modelDownload);
    this.setEngineStatus(health.engineStatus);
    this.setRuntime(health.runtime);
    this.runningRuntimeIdentity = expected;
    this.managed = false; // The server was detected rather than spawned by Eve.
    this.processGeneration += 1;
    this.updateStatus('running');
    this.startHealthPolling(pidData.port);

    log.info('Detected running server', { pid: pidData.pid, port: pidData.port });
    return true;
  }

  /**
   * Get the command and arguments to spawn the server.
   * Returns null if server path cannot be determined.
   */
  private getServerCommand(gpuRuntime: ValidatedGpuRuntime | null): ServerCommand | null {
    if (this.deps?.getServerCommand) return this.deps.getServerCommand(gpuRuntime);
    return resolvePackagedServerCommand(gpuRuntime);
  }

  /**
   * Start the server (production mode only).
   */
  start(): Promise<void> {
    if (this.cleaningUp) return Promise.resolve();
    const attempt = this.enqueueLifecycle('start', async () => {
      if (!this.cleaningUp) await this.startOnce();
    });
    this.startInFlight = attempt;
    const clearStart = () => {
      if (this.startInFlight === attempt) this.startInFlight = null;
    };
    void attempt.then(clearStart, clearStart);
    return attempt;
  }

  private enqueueLifecycle(
    kind: LifecycleRequestKind,
    action: () => Promise<void>,
  ): Promise<void> {
    if (kind !== 'cleanup' && this.lastLifecycleRequest?.kind === kind) {
      return this.lastLifecycleRequest.promise;
    }
    const attempt = this.lifecycleTail.then(action);
    this.lastLifecycleRequest = { kind, promise: attempt };
    this.lifecycleTail = attempt.then(() => {}, () => {});
    const clearLast = () => {
      if (this.lastLifecycleRequest?.promise === attempt) this.lastLifecycleRequest = null;
    };
    void attempt.then(clearLast, clearLast);
    return attempt;
  }

  private async startOnce(): Promise<void> {
    if (this.status === 'running' || this.status === 'starting') {
      log.info('Server already running or starting');
      return;
    }

    const isPackaged = this.deps?.isPackaged ?? app.isPackaged;
    const expectedRuntime = isPackaged ? await this.expectedRuntime() : null;
    if (this.cleaningUp) return;

    // Check for existing server first
    const existingPid = this.readPidFile();
    if (existingPid && this.isProcessAlive(existingPid.pid)) {
      const owned = await this.isOwnedServerProcess(existingPid.pid, existingPid.startedAt);
      if (this.cleaningUp) return;
      if (!owned) {
        log.warn('PID file belongs to an unverified process; refusing replacement', {
          pid: existingPid.pid,
        });
        this.updateStatus('error', 'Server process ownership could not be verified');
        return;
      }

      let adoptedLease: RuntimeLease | null = null;
      let leaseOk = true;
      const health = await this.getHealthState(existingPid.port);
      if (this.cleaningUp) return;
      if (
        health.healthy
        && (!expectedRuntime || matchesExpectedRuntime(health.runtime, expectedRuntime.identity))
      ) {
        if (health.runtime?.pack_id) {
          if (this.gpuPackManager && typeof this.gpuPackManager.acquireRuntime === 'function') {
            try {
              adoptedLease = await this.gpuPackManager.acquireRuntime();
              if (adoptedLease) {
                if (adoptedLease.runtime.packId !== health.runtime.pack_id) {
                  leaseOk = false;
                } else {
                  try {
                    await adoptedLease.bindServerPid(existingPid.pid);
                  } catch {
                    leaseOk = false;
                  }
                }
              } else {
                leaseOk = false;
              }
            } catch {
              leaseOk = false;
            }
          } else {
            leaseOk = false;
          }
        }

        if (leaseOk) {
          log.info('Found existing healthy server, adopting');
          await this.replaceRuntimeLease(adoptedLease, [existingPid.pid], true);
          this.pidFile = existingPid;
          this.startedAt = existingPid.startedAt;
          this.serverVersion = health.version ?? null;
          this.setDiagnostics(health.diagnostics);
          this.setModelDownload(health.modelDownload);
          this.setEngineStatus(health.engineStatus);
          this.setRuntime(health.runtime);
          this.runningRuntimeIdentity = expectedRuntime?.identity ?? null;
          this.managed = false;
          this.processGeneration += 1;
          this.updateStatus('running');
          this.startHealthPolling(existingPid.port);
          return;
        }

        log.warn('Existing server GPU pack could not be leased; terminating it to avoid unleased GPU runtime');
      }

      log.warn('Existing owned Eve server is unhealthy or uses a different runtime; terminating it');
      if (adoptedLease) await this.replaceRuntimeLease(adoptedLease, [existingPid.pid], true);
      try {
        const result = await this.terminateProcesses(
          [{ pid: existingPid.pid, signal: (sig) => process.kill(existingPid.pid, sig) }],
          FORCE_KILL_GRACE_MS,
          { abortIfCleaningUp: true },
        );
        if (result.aborted) {
          return;
        }
        if (!result.exited) {
          this.updateStatus('error', 'Existing server did not stop');
          return;
        }
      } catch {
        this.updateStatus('error', 'Existing server could not be stopped');
        return;
      } finally {
        if (adoptedLease && !this.isProcessAlive(existingPid.pid)) {
          try { await this.releaseRuntimeLease(adoptedLease); } catch {}
          if (this.activeRuntimeLease === adoptedLease) this.activeRuntimeLease = null;
        }
      }
      removeStalePidFile(this.getPidFilePath());
    } else if (existingPid) {
      removeStalePidFile(this.getPidFilePath());
    }

    // Cleanup can begin while runtime validation or an existing-server probe awaits.
    // No asynchronous work remains between this check and spawn().
    if (this.cleaningUp) return;

    let processLease: RuntimeLease | null = null;
    let effectiveGpuRuntime: ValidatedGpuRuntime | null = null;
    if (!this.gpuFallbackNotice && this.gpuPackManager && typeof this.gpuPackManager.acquireRuntime === 'function') {
      try {
        processLease = await this.gpuPackManager.acquireRuntime();
        if (processLease) {
          effectiveGpuRuntime = processLease.runtime;
        } else {
          effectiveGpuRuntime = null;
        }
      } catch (err) {
        log.warn('Failed to acquire GPU runtime lease; falling back to CPU', { error: err });
        processLease = null;
        effectiveGpuRuntime = null;
      }
    }

    if (this.cleaningUp) {
      if (processLease) {
        try { await this.releaseRuntimeLease(processLease); } catch {}
      }
      return;
    }

    const serverCmd = this.getServerCommand(effectiveGpuRuntime);
    const effectiveExpectedIdentity: ExpectedRuntimeIdentity | null = isPackaged
      ? { app_build: this.deps?.appVersion ?? app.getVersion(), server_build: this.deps?.appVersion ?? app.getVersion(), pack_id: effectiveGpuRuntime?.packId ?? null }
      : null;
    if (!serverCmd) {
      log.error('Server executable unavailable');
      if (processLease) {
        try { await this.releaseRuntimeLease(processLease); } catch {}
      }
      this.updateStatus('error', 'Cannot find server executable');
      return;
    }

    log.info('Starting server', { command: serverCmd.command, cwd: serverCmd.cwd });
    this.updateStatus('starting');
    this.managed = true;
    this.serverVersion = null;
    this.setDiagnostics(undefined);
    this.setModelDownload(undefined);
    this.setEngineStatus(undefined);
    this.setRuntime(undefined);
    this.logCapture.reset();
    await this.replaceRuntimeLease(processLease, [], false);
    if (this.cleaningUp) {
      if (processLease) await this.releaseRuntimeLease(processLease);
      if (this.activeRuntimeLease === processLease) this.activeRuntimeLease = null;
      return;
    }

    let childPid: number | undefined;
    let boundServerPid: number | undefined;
    let verifiedServerKnown = false;
    // The bundled standalone interpreter runs main.py in this child. Legacy
    // venv launchers may leave an undiscovered interpreter alive after exit.
    const directRuntimeProcess = serverCmd.directRuntimeProcess === true;
    let releaseStartupLease: (() => Promise<void>) | undefined;
    let immediateGpuFallback: GpuFallbackNotice | null = null;
    const processGeneration = ++this.processGeneration;
    try {
      const spawnStartedAt = Date.now();
      const childEnv = buildServerLaunchEnvironment({
        cmdEnv: serverCmd.env,
        pidFilePath: this.getPidFilePath(),
        settingsFilePath: path.join(app.getPath('userData'), 'server-settings.json'),
        cpuFallback: Boolean(this.gpuFallbackNotice),
        gpuRuntime: effectiveGpuRuntime,
      });

      const spawnFn = this.deps?.spawn ?? spawn;
      const gpuDeadline = isPackaged && effectiveGpuRuntime
        ? this.monotonicNow() + GPU_STARTUP_TIMEOUT_MS : undefined;
      const startupWait = (defaultMs: number) => gpuDeadline === undefined
        ? defaultMs : Math.max(0, gpuDeadline - this.monotonicNow());
      this.childProcess = spawnFn(serverCmd.command, serverCmd.args, {
        cwd: serverCmd.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
        windowsHide: true,
        env: childEnv,
      });

      this.logCapture.attach(this.childProcess);

      const child = this.childProcess;
      childPid = child.pid;
      if (childPid && !directRuntimeProcess) this.unidentifiedLegacyLaunches += 1;
      this.activeRuntimeConsumers = { pids: childPid ? [childPid] : [], identified: directRuntimeProcess && childPid !== undefined };

      let leaseOpQueue: Promise<void> = Promise.resolve();

      const safeBindServerPid = async (pid: number, role: 'wrapper' | 'server' = 'server') => {
        const op = leaseOpQueue.then(async () => {
          if (!processLease) return;
          if (this.runtimeLeaseReleases.has(processLease)) {
            throw new Error('Runtime lease already released');
          }
          boundServerPid = pid;
          await processLease.bindServerPid(pid, role);
        });
        leaseOpQueue = op.catch(() => {});
        return op;
      };

      const releaseProcessLease = async (force = false) => {
        const op = leaseOpQueue.then(async () => {
          if (!processLease) return;
          // A launcher can exit before its daemon writes the PID file.
          // Until discovery completes, its exit cannot prove all consumers died.
          if (childPid && !verifiedServerKnown && !directRuntimeProcess) return;
          if (!force || directRuntimeProcess) {
            const isChildAlive = childPid ? this.isProcessAlive(childPid) : false;
            const serverPid = boundServerPid;
            const isServerAlive = serverPid ? this.isProcessAlive(serverPid) : false;
            if (isChildAlive || isServerAlive) {
              log.warn('Refusing to release runtime lease while process is still alive', {
                childPid,
                isChildAlive,
                serverPid,
                isServerAlive,
              });
              return;
            }
          }
          if (this.activeRuntimeLease === processLease) {
            this.activeRuntimeLease = null;
          }
          try {
            await this.releaseRuntimeLease(processLease);
          } catch (leaseErr) {
            log.warn('Failed to release runtime lease on process exit', { error: leaseErr });
          }
        });
        leaseOpQueue = op.catch(() => {});
        return op;
      };

      releaseStartupLease = () => releaseProcessLease();

      // Handle process exit - registered before any await so child death is never missed
      child.on('exit', (code, signal) => {
        log.info('Server process exited', { code, signal, childPid });

        if (processGeneration !== this.processGeneration) {
          log.info('Ignoring exit from stale child process', { childPid });
          void releaseProcessLease();
          return;
        }

        const actualServerPid = boundServerPid;
        const isWrapperExit = actualServerPid !== undefined && actualServerPid !== childPid;
        const isServerStillAlive = isWrapperExit && this.isProcessAlive(actualServerPid);

        if (isServerStillAlive) {
          log.info('Wrapper process exited but server process is still alive', { childPid, actualServerPid });
          if (this.childProcess === child) {
            this.childProcess = null;
          }
          return;
        }

        if (this.childProcess === child) {
          this.childProcess = null;
        }
        this.stopHealthPolling();
        this.pidFile = null;
        this.startedAt = null;
        this.serverVersion = null;
        this.setDiagnostics(undefined);
        this.setModelDownload(undefined);
        this.setEngineStatus(undefined);
        this.setRuntime(undefined);

        void releaseProcessLease();

        if (this.status !== 'stopping') {
          if (this.status !== 'error') {
            this.updateStatus('error', 'Server process exited unexpectedly');
          }
        } else {
          this.updateStatus('stopped');
        }
      });

      child.on('error', (error) => {
        log.error('Failed to start server process or child stream error', { error });

        if (processGeneration !== this.processGeneration) {
          log.info('Ignoring error from stale child process', { childPid });
          void releaseProcessLease();
          return;
        }

        const isChildAlive = childPid ? this.isProcessAlive(childPid) : false;
        const serverPid = boundServerPid;
        const isServerAlive = serverPid ? this.isProcessAlive(serverPid) : false;
        const isLiving = isChildAlive || isServerAlive;

        if (isLiving) {
          log.warn('Child process emitted error while process is still alive; retaining refs and lease', {
            childPid,
            serverPid,
          });
          this.updateStatus('error', 'Server process error');
          return;
        }

        if (this.childProcess === child) {
          this.childProcess = null;
        }
        this.stopHealthPolling();
        this.pidFile = null;
        this.startedAt = null;
        this.serverVersion = null;
        this.setDiagnostics(undefined);
        this.setModelDownload(undefined);
        this.setEngineStatus(undefined);
        this.setRuntime(undefined);

        void releaseProcessLease(true);

        this.updateStatus('error', 'Failed to start server');
      });

      if (childPid && processLease) {
        try {
          await safeBindServerPid(childPid, directRuntimeProcess ? 'server' : 'wrapper');
        } catch (bindErr) {
          log.error('Failed to bind child process PID to runtime lease; stopping child', { error: bindErr });
          await this.terminateProcesses([{ pid: childPid, signal: (sig) => child.kill(sig) }]);
          throw new Error('Failed to bind runtime lease to server PID');
        }
      }

      // Wait for PID file to appear (indicates server is ready)
      const waitPidFileFn = this.deps?.waitForPidFile ?? waitForPidFile;
      const pidData = await waitPidFileFn(
        () => this.readPidFile(false),
        startupWait(START_PID_TIMEOUT_MS),
        spawnStartedAt,
      );
      if (!pidData) {
        if (gpuDeadline !== undefined && directRuntimeProcess && childPid && this.isProcessAlive(childPid)) {
          return this.restartWithoutGpu(gpuStartupTimeoutNotice());
        }
        throw new Error('Server did not write PID file within timeout');
      }

      if (!(await this.isOwnedServerProcess(pidData.pid, pidData.startedAt))) {
        throw new Error('Server process ownership could not be verified');
      }
      this.pidFile = pidData;
      boundServerPid = pidData.pid;
      verifiedServerKnown = true;
      if (childPid && !directRuntimeProcess) this.unidentifiedLegacyLaunches -= 1;
      this.activeRuntimeConsumers = { pids: [...new Set([childPid, pidData.pid].filter((pid): pid is number => pid !== undefined))], identified: true };

      if (pidData.pid && processLease) {
        try {
          await safeBindServerPid(pidData.pid);
        } catch (bindErr) {
          log.error('Failed to bind PID file PID to runtime lease; stopping child', { error: bindErr });
          const targets: TerminationTarget[] = [{ pid: childPid, signal: (sig) => child.kill(sig) }];
          if (pidData.pid !== childPid) {
            targets.push({ pid: pidData.pid, signal: (sig) => process.kill(pidData.pid, sig) });
          }
          await this.terminateProcesses(targets);
          throw new Error('Failed to bind runtime lease to server PID');
        }
      }

      // Wait for health check to pass
      const health = await this.waitForHealth(pidData.port, startupWait(START_HEALTH_TIMEOUT_MS), gpuDeadline !== undefined);
      if (!health) {
        if (gpuDeadline !== undefined && this.isProcessAlive(pidData.pid)) {
          return this.restartWithoutGpu(gpuStartupTimeoutNotice());
        }
        throw new Error('Server health check did not pass within timeout');
      }
      if (effectiveExpectedIdentity && !matchesExpectedRuntime(health.runtime, effectiveExpectedIdentity)) {
        throw new Error('Server runtime identity did not match this Eve build');
      }

      const isStillAlive = this.isProcessAlive(pidData.pid);
      if (!isStillAlive) {
        throw new Error('Server process exited before startup completed');
      }

      if (effectiveGpuRuntime) {
        immediateGpuFallback = classifyGpuModelError(health);
      }

      if (!immediateGpuFallback) {
        this.pidFile = pidData;
        this.startedAt = pidData.startedAt;
        this.serverVersion = health.version ?? null;
        this.setDiagnostics(health.diagnostics);
        this.setModelDownload(health.modelDownload);
        this.setEngineStatus(health.engineStatus);
        this.setRuntime(health.runtime);
        this.runningRuntimeIdentity = effectiveExpectedIdentity;
        this.updateStatus('running');
        this.startHealthPolling(pidData.port, gpuStartupFinished(health) ? undefined : gpuDeadline,
          health.modelDownload);

        log.info('Server started successfully', { pid: pidData.pid, port: pidData.port });
      }
    } catch (error) {
      log.error('Failed to start server', { error: error as Error });
      const rawMsg = (error as Error)?.message ?? '';
      const safeMsg = rawMsg.includes('PID file')
        ? 'Server did not write PID file within timeout'
        : rawMsg.includes('health check')
        ? 'Server health check did not pass within timeout'
        : rawMsg.includes('ownership')
        ? 'Server process ownership could not be verified'
        : rawMsg.includes('identity')
        ? 'Server runtime identity did not match this Eve build'
        : rawMsg.includes('bind')
        ? 'Failed to bind runtime lease to server process'
        : 'Failed to start server';

      this.updateStatus('error', safeMsg);

      // Kill the process if it's still running
      if (this.childProcess) {
        const child = this.childProcess;
        await this.terminateProcesses([{ pid: childPid, signal: (sig) => child.kill(sig) }]);
        if (!childPid || !this.isProcessAlive(childPid)) this.childProcess = null;
      }

      const isChildAlive = childPid ? this.isProcessAlive(childPid) : false;
      const serverPid = boundServerPid;
      const isServerAlive = serverPid ? this.isProcessAlive(serverPid) : false;
      if (!isChildAlive && !isServerAlive && (verifiedServerKnown || directRuntimeProcess || !childPid) && this.activeRuntimeLease === processLease && processLease) {
        if (releaseStartupLease) {
          await releaseStartupLease();
        } else {
          // spawn() failed before process callbacks and their release queue exist.
          try { await this.releaseRuntimeLease(processLease); } catch {}
          if (this.activeRuntimeLease === processLease) this.activeRuntimeLease = null;
        }
      }
    }

    if (immediateGpuFallback) await this.restartWithoutGpu(immediateGpuFallback);
  }

  /**
   * Wait for health check to pass.
   */
  private async waitForHealth(port: number, timeoutMs: number, fullProbeWindow = false): Promise<HealthState | null> {
    if (this.deps?.waitForHealth) return this.deps.waitForHealth(port, timeoutMs);
    return waitForHealthy(
      (targetPort, probeTimeoutMs) => this.getHealthState(targetPort, probeTimeoutMs),
      port,
      timeoutMs,
      fullProbeWindow,
    );
  }

  /**
   * Wait for a process to exit.
   */
  private async waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
    if (this.deps?.waitForProcessExit) return this.deps.waitForProcessExit(pid, timeoutMs);
    return pollProcessExit({ isProcessAlive: (targetPid) => this.isProcessAlive(targetPid) }, pid, timeoutMs);
  }

  /**
   * Send SIGTERM, wait up to graceMs, and escalate to SIGKILL if any tracked PID stays alive.
   */
  private async terminateProcesses(
    targets: TerminationTarget[],
    graceMs = FORCE_KILL_GRACE_MS,
    options?: { abortIfCleaningUp?: boolean },
  ): Promise<{ exited: boolean; remainingPids: number[]; aborted?: boolean }> {
    return terminateServerProcesses(
      targets,
      graceMs,
      {
        isProcessAlive: (pid) => this.isProcessAlive(pid),
        waitForProcessExit: (pid, timeoutMs) => this.waitForProcessExit(pid, timeoutMs),
      },
      {
        abortIfCleaningUp: options?.abortIfCleaningUp,
        shouldAbort: () => this.cleaningUp,
      },
    );
  }

  /**
   * Stop the server.
   */
  stop(): Promise<void> {
    return this.enqueueLifecycle('stop', () => this.stopOnce());
  }

  private async stopOnce(
    graceMs = STOP_TIMEOUT_MS,
    { allowAdopted = false, skipGraceful = false }: { allowAdopted?: boolean; skipGraceful?: boolean } = {},
  ): Promise<void> {
    if (this.status === 'stopped' || this.status === 'idle' || this.status === 'stopping') {
      return;
    }

    const adopted = this.managed ? null : this.pidFile;
    if (!this.managed && (!allowAdopted || !adopted)) {
      log.info('Server is not managed, cannot stop a detected process');
      return;
    }

    log.info('Stopping server');
    this.updateStatus('stopping');
    this.stopHealthPolling();

    // Snapshot references before any await or kill
    const child = this.childProcess;
    const childPid = child?.pid;
    const daemonPid = this.pidFile?.pid;
    const daemonStartedAt = this.pidFile?.startedAt ?? 0;
    const lease = this.activeRuntimeLease;
    const runtimeConsumers = this.activeRuntimeConsumers;
    const pids = [...new Set([childPid, daemonPid])].filter((pid): pid is number => pid !== undefined);

    let stoppedGracefully = false;

    try {
      // A daemon without a child handle may have exited or reused its PID since adoption.
      const canRequestShutdown = !adopted || this.isProcessAlive(adopted.pid);
      if (adopted && canRequestShutdown && !(await this.isOwnedServerProcess(adopted.pid, adopted.startedAt))) {
        this.updateStatus('error', 'Server process ownership could not be verified');
        return;
      }
      // Try graceful shutdown via API first
      if (canRequestShutdown && !skipGraceful && this.pidFile?.port) {
        try {
          const response = await fetch(`http://localhost:${this.pidFile.port}/shutdown`, {
            method: 'POST',
            signal: AbortSignal.timeout(Math.min(graceMs, 5000)),
          });
          if (response.ok) {
            const exited = await Promise.all(pids.map((pid) => this.waitForProcessExit(pid, graceMs)));
            stoppedGracefully = exited.every(Boolean);
          }
        } catch (error) {
          log.warn('Graceful shutdown failed', { error: error as Error });
        }
      }

      if (!stoppedGracefully) {
        if (!skipGraceful) log.warn('Graceful server shutdown did not complete; force killing server process', { graceMs });

        const targets: TerminationTarget[] = [];
        if (child) {
          targets.push({ pid: childPid, signal: (sig) => child.kill(sig) });
        }
        if (daemonPid && daemonPid !== childPid) {
          targets.push({
            pid: daemonPid,
            signal: (sig) => process.kill(daemonPid, sig),
            // Re-verify before every signal: Windows can reuse the PID after SIGTERM.
            canSignal: async () => {
              if (!this.isProcessAlive(daemonPid)) return false;
              const owned = await this.isOwnedServerProcess(daemonPid, daemonStartedAt);
              if (!owned) log.warn('Refusing to stop unverified PID', { pid: daemonPid });
              return owned;
            },
          });
        }

        const result = await this.terminateProcesses(targets, FORCE_STOP_TIMEOUT_MS);
        if (!result.exited) {
          log.error('Failed to stop: process is still running', { pids: result.remainingPids });
          this.updateStatus('error', 'Failed to stop: server process is still running');
          return;
        }
      }

      if (lease && !daemonPid && !runtimeConsumers.identified) {
        this.updateStatus('error', 'Server identity could not be confirmed; GPU support remains protected');
        return;
      }
      this.childProcess = null;
      this.pidFile = null;
      this.startedAt = null;
      this.serverVersion = null;
      this.setDiagnostics(undefined);
      this.setModelDownload(undefined);
      this.setEngineStatus(undefined);
      this.setRuntime(undefined);
      this.activeRuntimeLease = null;

      if (lease) {
        try {
          await this.releaseRuntimeLease(lease);
        } catch (leaseErr) {
          // The shared release failed. Retry through normal lease cleanup and
          // keep tracking it if the file still cannot be removed.
          this.retainedRuntimeLeases.set(lease, runtimeConsumers);
          log.warn('Failed to release runtime lease on stop', { error: leaseErr });
        }
      }
      await this.replaceRuntimeLease(null, [], false);

      this.updateStatus('stopped');
    } catch (error) {
      log.error('Error stopping server', { error: error as Error });
      this.updateStatus('error', 'Failed to stop server');
    }
  }

  /**
   * Restart the server.
   */
  restart(): Promise<void> {
    if (!this.managed && !this.startInFlight) {
      log.info('Server is not managed, cannot restart a detected process');
      return Promise.resolve();
    }

    log.info('Restarting server');
    return this.enqueueLifecycle('restart', async () => {
      await this.stopOnce();
      if (!this.cleaningUp) await this.startOnce();
    });
  }

  /**
   * Cleanup on app quit. A reset also needs the profile's server to be gone.
   */
  async cleanup({ forDataReset = false }: { forDataReset?: boolean } = {}): Promise<boolean> {
    this.cleaningUp = true;
    this.stopHealthPolling();

    if (forDataReset || this.childProcess || (this.managed && this.pidFile) || this.startInFlight || this.lastLifecycleRequest) {
      log.info('Cleaning up server on app quit');
      const allowAdopted = forDataReset && (this.deps?.isPackaged ?? app.isPackaged);
      await this.enqueueLifecycle('cleanup', () => this.stopOnce(QUIT_SERVER_GRACE_MS, { allowAdopted }));
    }

    this.logCapture.clearPendingDelivery();
    const stopped = !this.childProcess && !(this.managed && this.pidFile) &&
      !this.activeRuntimeLease && this.retainedRuntimeLeases.size === 0;
    if (!stopped || !forDataReset) return stopped;
    // A wrapper's exit does not establish the fate of its undiscovered daemon.
    if (this.unidentifiedLegacyLaunches > 0) return false;

    // A startup interrupted by quit can leave a live PID before adoption completes.
    try {
      const recorded = this.readPidFile();
      return [this.pidFile, recorded].every((server) => !server || !this.isProcessAlive(server.pid));
    } catch {
      return false;
    }
  }
}
