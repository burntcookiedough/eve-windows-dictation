import { spawn } from 'child_process';
import type { ChildProcessByStdio } from 'child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../lib/logger.js';
import { foregroundRejections, perfTraceManager, type ForegroundRejection, type ForegroundSnapshotFailure } from './perf-trace.js';
import type { PasteReadiness } from '../../shared/types.js';

export const PasteAbortCode = {
  ClipboardChanged: 20,
  ForegroundChanged: 21,
  Expired: 22,
  // The keydown window runs at a higher integrity level than Eve, for example
  // an app run as administrator. Windows would drop the keys (UIPI).
  TargetElevated: 23,
  // No keys were inserted. A modifier stayed down or Windows blocked the send.
  InputBlocked: 24,
  // The keydown window's integrity level could not be read (SYSTEM, protected
  // or another user's process), so Eve cannot tell whether the keys would land.
  TargetUnverified: 25,
} as const;

export function resolvePasteHelperPath(): string {
  if (process.resourcesPath) {
    const packaged = join(process.resourcesPath, 'paste-helper.exe');
    if (existsSync(packaged)) return packaged;
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  // Unbundled tests run from <app>/src/main/services; bundled dev/prod main runs from <app>/dist/main.
  const appRoot = basename(moduleDir) === 'services'
    ? resolve(moduleDir, '..', '..', '..')
    : resolve(moduleDir, '..', '..');
  return join(appRoot, 'resources', 'generated', 'paste-helper.exe');
}

// Warm captures take about 2 ms and cold ones 44 ms at p99 under full CPU load.
// With the CPU oversubscribed 2x, one capture in 32 took 0.8 s. The capture is
// awaited only at paste time, and the helper still rejects any keydown older
// than its 2-second limit.
const FOREGROUND_TIMEOUT_MS = 1500;
// Warm reads take about 1.3 ms and cold ones 14 ms at p99 under full CPU load.
// Oversubscribed CPUs delayed single replies by up to 1.5 s.
const SEQUENCE_TIMEOUT_MS = 1500;
// A read-only request still unanswered this long after it expired means a hung helper.
const STALE_REPLY_LIMIT_MS = 5000;
// Leave time for the capture RPC inside the native tracker's 2-second keydown window.
const SNAPSHOT_WARM_WAIT_MS = 1500;
const PASTE_TIMEOUT_MS = 5000;
// After a clipboard write, the helper has this long to prove it owns it. Mirrors
// PROOF_BUDGET_MS in paste-helper.cs.
const PROOF_BUDGET_MS = 250;
// A write reply gets this long past both native budgets before the helper is
// taken for hung.
const WRITE_REPLY_GRACE_MS = 2000;
// A fresh hosted CI runner takes 1.7 to 11 s for the first helper start, against
// about 0.2 s locally (#323). The .NET Framework runtime and its native images
// are cold on the runner's OS disk, and Electron's own cold start reads at the
// same time. Defender is off there. After another .NET program warmed the
// framework, Eve's first start took 0.2 s. No hosted first paste was skipped.
// How long Ready waits for both helpers before reporting auto-paste degraded.
// Covers one failed start, its retry delay and a second start under load.
const PASTE_READY_WAIT_MS = 15_000;
// A slow process can still come online after the UI reports degraded readiness.
const HELPER_STARTUP_TIMEOUT_MS = 15_000;
const WARM_RETRY_DELAYS_MS = [500, 1000];
const MAX_REPLY_LENGTH = 4096;
const MAX_STDERR_LENGTH = 4096;
const log = createLogger('PasteHelper');

type RequestType = 'ready' | 'foreground' | 'current' | 'sequence' | 'formats' | 'write' | 'paste' | 'commit' | 'discard';
// Requests that only read state. A late reply to one changes nothing.
const readOnlyRequests: readonly string[] = ['foreground', 'current', 'sequence', 'formats'];
type HelperChannel = 'paste' | 'snapshot';
type NativePasteAbortCode = typeof PasteAbortCode[keyof typeof PasteAbortCode];

export type AuthorizePaste = (dispatch: (onHandoff?: () => void) => void | Promise<void>) => Promise<void>;
export type ForegroundSnapshot = { handle: number } | { reason: ForegroundSnapshotFailure };

/**
 * What must still hold, checked while the helper holds the clipboard open:
 * nothing, an unchanged sequence, or the helper's own last write still in place.
 */
export type ClipboardWriteCondition = 'none' | 'owned' | { sequence: number };

/** A sequence is null when the helper could not prove which write it names. */
export type ClipboardWriteResult =
  | { type: 'written'; sequence: number | null }
  | { type: 'changed' }
  | { type: 'busy' }
  | { type: 'failed'; emptied: boolean; sequence: number | null }
  // Never sent to the helper.
  | { type: 'expired' }
  | { type: 'unavailable' }
  // Sent, but no valid reply: the write may or may not have landed.
  | { type: 'lost' };

// Returns null for a malformed reply. The helper's error code is never kept.
function parseWriteReply(reply: Record<string, unknown>): ClipboardWriteResult | null {
  const { type, sequence, emptied, error } = reply;
  if (type === 'busy') return { type };
  if (type === 'changed') return isClipboardBaseline(sequence) ? { type } : null;
  if (sequence !== null && typeof sequence !== 'number') return null;
  const proven = isClipboardSequence(sequence) ? sequence : null;
  if (type === 'written') return { type, sequence: proven };
  if (type !== 'failed' || typeof emptied !== 'boolean' || typeof error !== 'string') return null;
  return { type, emptied, sequence: proven };
}

const warmingReasons: readonly ForegroundSnapshotFailure[] = ['helper_absent', 'helper_unready', 'tracker_unready'];

/** The capture failed only because the helpers were still starting. */
export function isPasteWarmingUp(snapshot: ForegroundSnapshot): boolean {
  return 'reason' in snapshot && warmingReasons.includes(snapshot.reason);
}

/** uiohook reports KBDLLHOOKSTRUCT.time, a 32-bit GetTickCount value. */
function isKeydownTick(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

class ForegroundRejectedError extends Error {
  constructor(readonly reason: ForegroundRejection) {
    super('Foreground capture rejected');
  }
}

interface PendingRequest {
  type: Exclude<RequestType, 'discard'> | 'authorizing';
  timeout: ReturnType<typeof setTimeout>;
  expiresAt: number;
  // The caller has its answer. A late reply only proves the helper is alive.
  abandoned?: boolean;
  perfTraceId?: string;
  authorize?: AuthorizePaste;
  // A number or null for reads, a ClipboardWriteResult for writes.
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

interface HelperConnection {
  channel: HelperChannel;
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  startedAt: number;
  requests: Map<number, PendingRequest>;
  output: string;
  ready: boolean;
  startupFailed?: boolean;
  warming?: Promise<number | null>;
}

/** When a paste may bring the keydown window back to the foreground. */
export interface PasteActivation {
  /** Activation is allowed only before this time, three seconds after the final. */
  deadlineUnixMs: number;
  /** The window that was foreground at stop, or null when unknown. */
  stopForegroundHandle: number | null;
}

/** Paste only into a keydown window that is still foreground. */
export const NO_ACTIVATION: PasteActivation = { deadlineUnixMs: 0, stopForegroundHandle: null };

interface PasteRequest {
  text?: string | null;
  condition?: 'none' | 'sequence' | 'owned';
  expectedSequence?: number;
  targetWindowHandle?: number;
  clipboardSequence?: number;
  deadlineUnixMs?: number;
  activationDeadlineUnixMs?: number;
  stopForegroundHandle?: number;
  keydownTick?: number;
  perfTraceId?: string;
  authorize?: AuthorizePaste;
}

/** A sequence that proves Eve's own write. Any write makes it nonzero. */
export function isClipboardSequence(value: unknown): value is number {
  return isClipboardBaseline(value) && value > 0;
}

/** A sequence sampled before Eve writes. Windows reports 0 until the session's first clipboard write. */
export function isClipboardBaseline(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

const pasteAbortCodes: readonly unknown[] = Object.values(PasteAbortCode);

export function isPasteAbortCode(value: unknown): value is NativePasteAbortCode {
  return pasteAbortCodes.includes(value);
}

export class NativePasteAbortedError extends Error {
  constructor(readonly code: NativePasteAbortCode) {
    super({
      [PasteAbortCode.ClipboardChanged]: 'Clipboard changed before paste',
      [PasteAbortCode.ForegroundChanged]: 'Foreground changed before paste',
      [PasteAbortCode.Expired]: 'Deadline expired before paste',
      [PasteAbortCode.TargetElevated]: 'Paste target runs at a higher integrity level',
      [PasteAbortCode.InputBlocked]: 'No paste keys were inserted',
      [PasteAbortCode.TargetUnverified]: 'Paste target integrity level could not be read',
    }[code]);
  }
}

export class PasteHelperUnavailableError extends Error {
  constructor(message: string, readonly allowFallback: boolean, readonly timedOut = false) {
    super(message);
  }
}

export class PersistentPasteHelper {
  private readonly connections: Partial<Record<HelperChannel, HelperConnection>> = {};
  private nextId = 0;
  private pasteGeneration = 0;
  private stopped = false;
  private autoPaste = true;
  private degraded = false;
  private degradeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly warmRetries: Partial<Record<HelperChannel, ReturnType<typeof setTimeout>>> = {};
  private readonly warmRetryCount: Partial<Record<HelperChannel, number>> = {};
  private reportedReadiness: PasteReadiness | undefined;
  private readonly readinessListeners = new Set<(readiness: PasteReadiness) => void>();

  constructor(private readonly readyWaitMs = PASTE_READY_WAIT_MS) {}

  /** Both helpers answer, so a hotkey now gets a keydown-bound target. */
  readiness(): PasteReadiness {
    if (!this.autoPaste || this.stopped) return 'off';
    if (this.connections.paste?.ready && this.connections.snapshot?.ready) return 'ready';
    return this.degraded ? 'degraded' : 'warming';
  }

  onReadinessChange(listener: (readiness: PasteReadiness) => void): () => void {
    this.readinessListeners.add(listener);
    return () => this.readinessListeners.delete(listener);
  }

  // Warming lasts at most readyWaitMs, including any startup retries.
  private refreshReadiness(): void {
    const readiness = this.readiness();
    if (readiness === 'off' || readiness === 'ready') {
      clearTimeout(this.degradeTimer);
      this.degradeTimer = undefined;
      this.degraded = false;
    } else if (readiness === 'warming' && !this.degradeTimer) {
      this.degradeTimer = setTimeout(() => {
        this.degradeTimer = undefined;
        this.degraded = true;
        this.refreshReadiness();
      }, this.readyWaitMs);
      this.degradeTimer.unref?.();
    }
    const current = this.readiness();
    if (current === this.reportedReadiness) return;
    this.reportedReadiness = current;
    for (const listener of this.readinessListeners) listener(current);
  }

  async warmUp(): Promise<void> {
    const results = await Promise.allSettled([this.warmChannel('paste', true), this.warmChannel('snapshot', true)]);
    if (results.some(result => result.status === 'rejected')) throw new Error('Could not warm paste helpers');
  }

  /**
   * Follows the auto-paste setting. Enabling warms both helpers in the
   * background. Disabling releases the snapshot helper once any accepted
   * capture has settled, cancels a cold paste helper, and stops replacements.
   */
  setAutoPaste(enabled: boolean): void {
    this.autoPaste = enabled;
    if (enabled) void this.warmUp().catch(() => {});
    else {
      this.clearWarmRetries();
      const paste = this.connections.paste;
      if (paste && !paste.ready) this.disconnect(paste, 'Auto-paste disabled during warm-up');
      this.releaseSnapshot();
    }
    this.refreshReadiness();
  }

  private releaseSnapshot(): void {
    const connection = this.connections.snapshot;
    if (this.autoPaste || !connection) return;
    for (const pending of connection.requests.values()) {
      if (pending.type === 'foreground' && !pending.abandoned) return;
    }
    this.disconnect(connection, 'Auto-paste disabled');
  }

  private async warmChannel(channel: HelperChannel, onDemand = false): Promise<void> {
    if (this.stopped || !this.autoPaste) return;
    if (onDemand && !this.warmRetries[channel] && !this.connections[channel]) {
      delete this.warmRetryCount[channel];
    }
    clearTimeout(this.warmRetries[channel]);
    delete this.warmRetries[channel];
    const connection = this.connections[channel] ?? this.start(channel);
    this.refreshReadiness();
    if (!connection.ready) {
      connection.warming ??= this.request(channel, 'ready', HELPER_STARTUP_TIMEOUT_MS);
      await connection.warming;
    }
  }

  private retryWarmChannel(channel: HelperChannel): void {
    const count = this.warmRetryCount[channel] ?? 0;
    const delay = WARM_RETRY_DELAYS_MS[count];
    if (delay === undefined) return;
    this.warmRetryCount[channel] = count + 1;
    this.warmRetries[channel] = setTimeout(() => void this.warmChannel(channel).catch(() => {}), delay);
    this.warmRetries[channel]?.unref();
  }

  private clearWarmRetries(): void {
    for (const channel of ['paste', 'snapshot'] as const) {
      clearTimeout(this.warmRetries[channel]);
      delete this.warmRetries[channel];
      delete this.warmRetryCount[channel];
    }
  }

  /**
   * Returns the window that was foreground at the hotkey keydown, or why that
   * cannot be proven. The helper rejects the capture when the foreground
   * changed at or after the keydown, so a later window is never returned.
   * During warm-up, wait briefly for its handshake. The native tracker still
   * requires that it was installed before the original keydown.
   */
  async foreground(keydownTick?: number): Promise<ForegroundSnapshot> {
    if (this.stopped || !this.autoPaste) return { reason: 'helper_absent' };
    if (!isKeydownTick(keydownTick)) return { reason: 'keydown_unverified' };
    let connection = this.connections.snapshot;
    if (!connection) {
      void this.warmUp().catch(() => {});
      connection = this.connections.snapshot;
    }
    if (!connection) return { reason: 'helper_absent' };
    if (!connection.ready) {
      if (!this.connections.paste) void this.warmChannel('paste', true).catch(() => {});
      const warming = connection.warming;
      if (!warming) return { reason: 'helper_unready' };
      const waitUntil = performance.now() + SNAPSHOT_WARM_WAIT_MS;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([warming, new Promise<void>(resolve => {
          timeout = setTimeout(resolve, SNAPSHOT_WARM_WAIT_MS);
        })]);
      } catch {
        return { reason: 'helper_absent' };
      } finally {
        clearTimeout(timeout);
      }
      if (this.connections.snapshot !== connection) return { reason: 'helper_absent' };
      if (!connection.ready || performance.now() >= waitUntil) return { reason: 'helper_unready' };
    }
    try {
      // The helper reads requests in order and verifies each original keydown.
      const response = this.request('snapshot', 'foreground', FOREGROUND_TIMEOUT_MS, { keydownTick });
      if (!this.connections.paste) void this.warmChannel('paste', true).catch(() => {});
      const handle = await response;
      return handle === null ? { reason: 'no_hwnd' } : { handle };
    } catch (error) {
      if (error instanceof ForegroundRejectedError) return { reason: error.reason };
      return { reason: error instanceof PasteHelperUnavailableError && error.timedOut ? 'rpc_timeout' : 'helper_absent' };
    }
  }

  /**
   * Undefined means ready, a promise means warming, and null means unavailable.
   * A missing helper, for example between startup retries, starts now so the
   * caller can wait for it instead of skipping the paste.
   */
  get pasteWarmup(): Promise<number | null> | null | undefined {
    const connection = this.connections.paste;
    if (connection?.ready) return undefined;
    if (!connection) void this.warmChannel('paste', true).catch(() => {});
    return this.autoPaste ? (this.connections.paste?.warming ?? null) : null;
  }

  get pasteConnectionGeneration(): number {
    return this.pasteGeneration;
  }

  /**
   * The window that is foreground now, or null when unknown. Eve samples it at
   * stop so a late paste can tell whether the user has moved on.
   */
  async currentForeground(): Promise<number | null> {
    if (this.stopped || !this.connections.snapshot?.ready) return null;
    try {
      const handle = await this.request('snapshot', 'current', FOREGROUND_TIMEOUT_MS);
      return handle !== null && handle > 0 ? handle : null;
    } catch {
      return null;
    }
  }

  /**
   * Reads the native clipboard sequence, giving up at answerByUnixMs at the
   * latest. 0 means nothing has written to the clipboard in this session.
   */
  async clipboardSequence(answerByUnixMs = Infinity): Promise<number | null> {
    if (!this.connections.paste?.ready) return null;
    const timeoutMs = Math.min(SEQUENCE_TIMEOUT_MS, answerByUnixMs - Date.now());
    if (!(timeoutMs > 0)) return null;
    return this.request('paste', 'sequence', timeoutMs);
  }

  /**
   * Counts the formats on the clipboard without opening it, giving up at
   * answerByUnixMs at the latest. 0 means the clipboard is empty; null means
   * unknown, including when Windows reports a failure.
   */
  async clipboardFormatCount(answerByUnixMs = Infinity): Promise<number | null> {
    if (!this.connections.paste?.ready) return null;
    const timeoutMs = Math.min(SEQUENCE_TIMEOUT_MS, answerByUnixMs - Date.now());
    if (!(timeoutMs > 0)) return null;
    return this.request('paste', 'formats', timeoutMs);
  }

  /**
   * Replaces the clipboard with text, or empties it for null, only while the
   * condition holds. The helper writes nothing after writeByUnixMs. A ready
   * helper still writes with auto-paste off, so a pending restore completes.
   */
  async writeClipboard(
    text: string | null,
    condition: ClipboardWriteCondition,
    writeByUnixMs: number,
  ): Promise<ClipboardWriteResult> {
    const now = Date.now();
    if (writeByUnixMs <= now) return { type: 'expired' };
    if (this.stopped || !this.connections.paste?.ready) return { type: 'unavailable' };
    const guard: PasteRequest = typeof condition === 'string'
      ? { condition }
      : { condition: 'sequence', expectedSequence: condition.sequence };
    const timeoutMs = writeByUnixMs - now + PROOF_BUDGET_MS + WRITE_REPLY_GRACE_MS;
    return this.request<ClipboardWriteResult>('paste', 'write', timeoutMs, { text, ...guard, deadlineUnixMs: writeByUnixMs })
      .catch(() => ({ type: 'lost' }));
  }

  async paste(
    targetWindowHandle: number,
    clipboardSequence: number,
    perfTraceId?: string,
    authorize?: AuthorizePaste,
    deadlineUnixMs = Date.now() + PASTE_TIMEOUT_MS,
    activation = NO_ACTIVATION,
  ): Promise<void> {
    if (!Number.isSafeInteger(targetWindowHandle) || targetWindowHandle <= 0) {
      throw new Error('Invalid paste target window handle');
    }
    if (!isClipboardSequence(clipboardSequence)) throw new Error('Invalid paste clipboard sequence');
    await this.request('paste', 'paste', PASTE_TIMEOUT_MS, {
      targetWindowHandle, clipboardSequence, deadlineUnixMs, perfTraceId, authorize,
      activationDeadlineUnixMs: activation.deadlineUnixMs, stopForegroundHandle: activation.stopForegroundHandle ?? 0,
    });
  }

  shutdown(): void {
    this.stopped = true;
    this.clearWarmRetries();
    for (const connection of Object.values(this.connections)) {
      this.disconnect(connection, 'Paste helper shut down');
    }
    this.refreshReadiness();
  }

  cancelPaste(): void {
    const connection = this.connections.paste;
    if (connection) this.disconnect(connection, 'Paste operation cancelled');
  }

  resume(): void {
    if (!this.stopped) return;
    this.stopped = false;
    if (this.autoPaste) void this.warmUp().catch(() => {});
    this.refreshReadiness();
  }

  private request<T = number | null>(
    channel: HelperChannel,
    type: 'ready' | 'foreground' | 'current' | 'sequence' | 'formats' | 'write' | 'paste',
    timeoutMs: number,
    fields?: PasteRequest
  ): Promise<T> {
    if (this.stopped) {
      return Promise.reject(new PasteHelperUnavailableError('Paste helper shut down', false));
    }
    if (!this.autoPaste && !this.connections[channel]) {
      return Promise.reject(new PasteHelperUnavailableError('Auto-paste disabled', true));
    }
    let connection: HelperConnection;
    try {
      connection = this.connections[channel] ?? this.start(channel);
    } catch {
      return Promise.reject(new PasteHelperUnavailableError('Could not start paste helper', true));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const expiresAt = performance.now() + timeoutMs;
      const timeout = setTimeout(() => this.expireAfterDrain(connection, id), timeoutMs);
      const { perfTraceId, authorize, deadlineUnixMs, ...payload } = fields ?? {};
      connection.requests.set(id, { type, timeout, expiresAt, perfTraceId, authorize, resolve: resolve as PendingRequest['resolve'], reject });
      if (perfTraceId) perfTraceManager.mark(perfTraceId, 'pasteHelperRequestSentAt');
      this.send(connection, {
        id, type, ...payload,
        deadlineUnixMs: type === 'foreground' ? Date.now() + timeoutMs : deadlineUnixMs,
      });
    });
  }

  // After the main thread was busy in an I/O callback, Node runs expired timers
  // before it reads pipes. A zero-delay timer runs only after the next pipe read,
  // so a reply that is already waiting settles the request first.
  private expireAfterDrain(connection: HelperConnection, id: number): void {
    setTimeout(() => this.timeoutRequest(connection, id), 0);
  }

  private timeoutRequest(connection: HelperConnection, id: number): void {
    const pending = connection.requests.get(id);
    if (!pending) return;
    if (pending.abandoned || !readOnlyRequests.includes(pending.type)) {
      this.disconnect(connection, pending.abandoned ? 'Paste helper stopped answering' : 'Paste helper request timed out', true);
      return;
    }
    // A late read-only reply changes nothing, so keep the helper and ignore that
    // reply by its id. The helper is replaced only if it never answers.
    pending.abandoned = true;
    clearTimeout(pending.timeout);
    pending.timeout = setTimeout(() => this.expireAfterDrain(connection, id), STALE_REPLY_LIMIT_MS);
    pending.reject(new PasteHelperUnavailableError(
      pending.type === 'foreground' || pending.type === 'current' ? 'Foreground snapshot expired' : 'Clipboard read timed out', false, true));
    if (connection.channel === 'snapshot') this.releaseSnapshot();
  }

  private start(channel: HelperChannel): HelperConnection {
    const startedAt = performance.now();
    const child = spawn(resolvePasteHelperPath(), [channel], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const connection: HelperConnection = { channel, child, startedAt, requests: new Map(), output: '', ready: false };
    let stderr = '';
    if (channel === 'paste') this.pasteGeneration++;
    this.connections[channel] = connection;
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EPERM') {
        log.error('Paste helper executable unavailable', { channel, code: error.code });
      }
      this.disconnect(connection, 'Paste helper process failed');
    });
    child.on('close', exitCode => {
      this.disconnect(connection, 'Paste helper exited');
      if (connection.startupFailed) {
        // Diagnostics can contain paths and arbitrary text. Log only known markers.
        const lines = stderr.split(/\r?\n/);
        const diagnostic = lines.includes('EVE_HELPER_TRACKER_START_TIMEOUT') ? 'tracker_start_timeout'
          : lines.includes('EVE_HELPER_TRACKER_START_FAILED') ? 'tracker_start_failed'
            : lines.includes('EVE_HELPER_CLIPBOARD_OWNER_START_FAILED') ? 'clipboard_owner_start_failed'
              : stderr ? 'other_stderr' : 'no_stderr';
        log.warn('Paste helper startup diagnostics', { channel, exitCode, diagnostic });
      }
    });
    child.stdin.on('error', () => this.disconnect(connection, 'Paste helper input closed'));
    child.stdout.on('error', () => this.disconnect(connection, 'Paste helper output failed'));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (!connection.ready) stderr += chunk.slice(0, MAX_STDERR_LENGTH - stderr.length);
    }).on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.connections[channel] !== connection) return;
      connection.output += chunk;
      let newline = connection.output.indexOf('\n');
      while (newline !== -1 && newline <= MAX_REPLY_LENGTH) {
        const line = connection.output.slice(0, newline);
        connection.output = connection.output.slice(newline + 1);
        if (!this.receive(connection, line)) {
          this.disconnect(connection, 'Malformed paste helper response');
          return;
        }
        if (this.connections[channel] !== connection) return;
        newline = connection.output.indexOf('\n');
      }
      if (connection.output.length > MAX_REPLY_LENGTH) {
        this.disconnect(connection, 'Oversized paste helper response');
      }
    });
    return connection;
  }

  private send(
    connection: HelperConnection,
    request: { id: number; type: RequestType } & Omit<PasteRequest, 'perfTraceId' | 'authorize'>
  ): void {
    try {
      connection.child.stdin.write(JSON.stringify(request) + '\n');
    } catch {
      this.disconnect(connection, 'Could not write paste helper request');
    }
  }

  private receive(connection: HelperConnection, line: string): boolean {
    let response: unknown;
    try {
      response = JSON.parse(line);
    } catch {
      return false;
    }
    if (!response || typeof response !== 'object') return false;
    const { id, type, handle, sequence, formats, code, error, reason } = response as Record<string, unknown>;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return false;
    const pending = connection.requests.get(id);
    if (!pending) return false;
    if (pending.abandoned) {
      // Only read-only requests are abandoned. A capture can also end rejected or expired.
      const expected = type === pending.type
        || (pending.type === 'foreground' && (type === 'rejected' || type === 'expired'));
      if (!expected) return false;
      connection.requests.delete(id);
      clearTimeout(pending.timeout);
      if (connection.channel === 'snapshot') this.releaseSnapshot();
      return true;
    }

    // Other replies are bounded by the helper itself: captures by their native
    // deadline and commits by the paste deadline. A prepared paste is not.
    if (pending.type === 'paste' && performance.now() >= pending.expiresAt) {
      this.timeoutRequest(connection, id);
      return true;
    }
    if (pending.type === 'paste' && type === 'prepared') {
      connection.ready = true;
      pending.type = 'authorizing';
      void this.authorizeCommit(connection, id, pending);
      return true;
    }

    let result: number | ClipboardWriteResult | null = null;
    let failure: Error | null = null;
    switch (pending.type) {
      case 'ready':
        if (type !== 'ready') return false;
        connection.ready = true;
        delete this.warmRetryCount[connection.channel];
        log.info('Paste helper ready', {
          channel: connection.channel,
          spawnToReadyMs: Math.round(performance.now() - connection.startedAt),
        });
        break;
      case 'foreground':
        if (type === 'expired') failure = new PasteHelperUnavailableError('Foreground snapshot expired', false, true);
        else if (type === 'rejected') {
          if (!(foregroundRejections as readonly unknown[]).includes(reason)) return false;
          failure = new ForegroundRejectedError(reason as ForegroundRejection);
        } else {
          if (type !== 'foreground' || typeof handle !== 'number' || !Number.isSafeInteger(handle)) return false;
          result = handle > 0 ? handle : null;
        }
        break;
      case 'current':
        if (type !== 'current' || typeof handle !== 'number' || !Number.isSafeInteger(handle)) return false;
        result = handle;
        break;
      case 'sequence':
        if (type !== 'sequence' || !isClipboardBaseline(sequence)) return false;
        result = sequence;
        break;
      case 'formats':
        // The helper reports -1 when Windows could not count the formats.
        if (type !== 'formats' || typeof formats !== 'number' || !Number.isSafeInteger(formats) || formats < -1) return false;
        result = formats < 0 ? null : formats;
        break;
      case 'write':
        result = parseWriteReply(response as Record<string, unknown>);
        if (!result) return false;
        break;
      case 'commit':
        if (type === 'failed' && typeof error === 'string') failure = new Error(error);
        else if (type === 'aborted' && isPasteAbortCode(code)) failure = new NativePasteAbortedError(code);
        else if (type !== 'pasted') return false;
        break;
      default:
        return false;
    }

    connection.requests.delete(id);
    clearTimeout(pending.timeout);
    if (pending.perfTraceId) perfTraceManager.mark(pending.perfTraceId, 'pasteHelperResponseAt');
    if (failure) pending.reject(failure);
    else pending.resolve(result);
    if (connection.channel === 'snapshot') this.releaseSnapshot();
    if (pending.type === 'ready') this.refreshReadiness();
    return true;
  }

  private async authorizeCommit(connection: HelperConnection, id: number, pending: PendingRequest): Promise<void> {
    const commit = (onHandoff?: () => void) => {
      if (this.connections.paste !== connection || connection.requests.get(id) !== pending
        || pending.type !== 'authorizing') return;
      if (performance.now() >= pending.expiresAt) {
        this.disconnect(connection, 'Paste helper request timed out', true);
        return;
      }
      // From the instant we hand off commit, a lost reply cannot tell us whether SendInput ran.
      pending.type = 'commit';
      onHandoff?.();
      this.send(connection, { id, type: 'commit' });
    };
    try {
      if (pending.authorize) await pending.authorize(commit);
      else commit();
    } catch {
      // Failed authorization provides no basis to send input.
    } finally {
      if (this.connections.paste === connection && pending.type === 'authorizing') {
        connection.requests.delete(id);
        clearTimeout(pending.timeout);
        this.send(connection, { id, type: 'discard' });
        pending.resolve(null);
      }
    }
  }

  private disconnect(connection: HelperConnection, reason: string, timedOut = false): void {
    const { channel } = connection;
    if (this.connections[channel] !== connection) return;
    delete this.connections[channel];
    connection.child.kill();
    for (const pending of connection.requests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new PasteHelperUnavailableError(reason, !this.stopped && pending.type !== 'commit', timedOut));
    }
    connection.requests.clear();
    if (this.autoPaste && !this.stopped) {
      if (connection.ready) void this.warmChannel(channel).catch(() => {});
      else {
        connection.startupFailed = true;
        log.warn('Paste helper failed during startup', { channel, reason });
        this.retryWarmChannel(channel);
      }
    }
    this.refreshReadiness();
  }
}

export const pasteHelper = new PersistentPasteHelper();
