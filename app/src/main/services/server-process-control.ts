import { execFile } from 'child_process';
import fs from 'fs';
import { promisify } from 'util';
import type { ServerPidFile } from '../../shared/types.js';
import {
  isOwnedEveServerProcess,
  parseServerPidFile,
  type ServerProcessSnapshot,
} from './server-health.js';
import {
  FORCE_KILL_GRACE_MS,
  FORCE_STOP_TIMEOUT_MS,
  serverManagerLog,
  type ProcessProbe,
  type TerminationTarget,
} from './server-manager-contracts.js';

const execFileAsync = promisify(execFile);

/**
 * Read and parse the PID file.
 */
export function readServerPidFile(pidPath: string, strict = true): ServerPidFile | null {
  try {
    const content = fs.readFileSync(pidPath, 'utf-8');
    return parseServerPidFile(JSON.parse(content));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    serverManagerLog.warn('Failed to read PID file', { error: error as Error });
    if (strict) {
      throw new Error('Server PID state is invalid or inaccessible');
    }
    return null;
  }
}

/**
 * Clean up a stale PID file.
 */
export function removeStalePidFile(pidPath: string): void {
  try {
    if (fs.existsSync(pidPath)) {
      fs.unlinkSync(pidPath);
      serverManagerLog.info('Removed stale PID file');
    }
  } catch (error) {
    serverManagerLog.warn('Failed to remove stale PID file', { error: error as Error });
  }
}

/**
 * Check if a process is alive by attempting to send signal 0.
 */
export function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Verify stale server process ownership via Windows CIM metadata.
 */
export async function queryOwnedServerProcess(pid: number, recordedStartedAt: number): Promise<boolean> {
  if (process.platform !== 'win32') return false;

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p) { [pscustomobject]@{ ProcessId = $p.ProcessId; CreationTimeMs = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds(); ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine } | ConvertTo-Json -Compress }`,
      ],
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
    );
    const snapshot = JSON.parse(stdout.trim()) as {
      ProcessId?: unknown;
      CreationTimeMs?: unknown;
      ExecutablePath?: unknown;
      CommandLine?: unknown;
    };
    if (
      typeof snapshot.ProcessId !== 'number'
      || typeof snapshot.CreationTimeMs !== 'number'
      || typeof snapshot.ExecutablePath !== 'string'
      || typeof snapshot.CommandLine !== 'string'
    ) {
      return false;
    }
    return isOwnedEveServerProcess(
      {
        processId: snapshot.ProcessId,
        creationTimeMs: snapshot.CreationTimeMs,
        executablePath: snapshot.ExecutablePath,
        commandLine: snapshot.CommandLine,
      } satisfies ServerProcessSnapshot,
      pid,
      recordedStartedAt,
    );
  } catch (error) {
    serverManagerLog.warn('Could not verify stale server process ownership', {
      pid,
      error: error as Error,
    });
    return false;
  }
}

/**
 * Wait for a process to exit.
 */
export async function pollProcessExit(
  probe: Pick<ProcessProbe, 'isProcessAlive'>,
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    if (!probe.isProcessAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

/**
 * Send SIGTERM, wait up to graceMs, and escalate to SIGKILL if any tracked PID stays alive.
 */
export async function terminateProcesses(
  targets: TerminationTarget[],
  graceMs = FORCE_KILL_GRACE_MS,
  probe: Pick<ProcessProbe, 'isProcessAlive' | 'waitForProcessExit'>,
  options?: { abortIfCleaningUp?: boolean; shouldAbort?: () => boolean },
): Promise<{ exited: boolean; remainingPids: number[]; aborted?: boolean }> {
  for (const target of targets) {
    if (target.canSignal && !(await target.canSignal())) continue;
    try { target.signal('SIGTERM'); } catch {}
  }

  const tracked = targets.filter((target): target is TerminationTarget & { pid: number } => target.pid !== undefined);
  const waitRemaining = async (candidates: Array<TerminationTarget & { pid: number }>, timeoutMs: number) => {
    if (candidates.length === 0) return [];
    const exited = await Promise.all(candidates.map((target) => probe.waitForProcessExit(target.pid, timeoutMs)));
    return candidates.filter((_, index) => !exited[index]);
  };

  let remaining = await waitRemaining(tracked, graceMs);
  if (options?.abortIfCleaningUp && options.shouldAbort?.()) {
    return { exited: remaining.length === 0, remainingPids: remaining.map((t) => t.pid), aborted: true };
  }
  if (remaining.length === 0) {
    return { exited: true, remainingPids: [] };
  }

  for (const target of remaining) {
    if (!probe.isProcessAlive(target.pid)) continue;
    if (target.canSignal && !(await target.canSignal())) continue;
    try { target.signal('SIGKILL'); } catch {}
  }

  remaining = await waitRemaining(remaining, FORCE_STOP_TIMEOUT_MS);
  return { exited: remaining.length === 0, remainingPids: remaining.map((t) => t.pid) };
}
