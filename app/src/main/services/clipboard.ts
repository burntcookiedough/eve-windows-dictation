import { clipboard, ClipboardItem } from 'electron';
import { execFile } from 'child_process';
import { createLogger } from '../lib/logger.js';
import { isPerfTraceEnabled, perfTraceManager, type ForegroundSnapshotFailure, type PastePreDispatchReason } from './perf-trace.js';
import {
  isClipboardBaseline, isClipboardSequence, isPasteAbortCode, NativePasteAbortedError, NO_ACTIVATION, PasteAbortCode,
  PasteHelperUnavailableError, pasteHelper, resolvePasteHelperPath,
} from './paste-helper.js';
import type { AuthorizePaste, ClipboardWriteCondition, PasteActivation } from './paste-helper.js';

const log = createLogger('Clipboard');
const PASTE_FOCUS_SETTLE_DELAY_MS = 120;
const RESTORE_DELAY_MS = 750;
const COPY_READ_TIMEOUT_MS = 1000;
// A sequence read inside the copy window gives up this long before the window
// closes, so a slow helper leaves time to verify by content instead.
const SEQUENCE_READ_MARGIN_MS = 200;
// How long the helper may keep trying to open a busy clipboard for one write.
const CLIPBOARD_WRITE_BUDGET_MS = 250;
// A cold one-shot paste took up to 3.2 s under full CPU load, plus up to 0.8 s
// of native focus restoration.
const PASTE_PROCESS_TIMEOUT_MS = 8000;
// A paste helper that is still starting gets this long, leaving the rest of the
// delivery deadline for the guarded paste or the copy fallback. Under full CPU
// load a helper took up to 5.8 s from spawn to ready.
const PASTE_WARM_WAIT_MS = 6000;
const PASTE_DEADLINE_RESERVE_MS = 1500;
// Chromium tries to open a busy clipboard for about 25 ms. After that a read
// comes back empty without an error. Eve reads again a few times, always inside
// the caller's own deadline.
const CLIPBOARD_BUSY_RETRY_DELAY_MS = 25;
const CLIPBOARD_BUSY_RETRIES = 4;
let pasteLifetime = new AbortController();
const copyLifetime = new AbortController();

// Superseding a dispatch does not transfer ownership of a pending restore.
let latestPasteGeneration = 0;
let pasteCriticalSection: Promise<void> = Promise.resolve();

interface ClipboardSnapshot {
  items: Electron.ClipboardItem[];
  // Another app held the clipboard, so a listed format read back empty.
  busy: boolean;
}

class ClipboardBusyError extends Error {
  constructor() {
    super('Clipboard stayed busy');
  }
}

interface PasteSequence {
  readonly baselineSnapshot: ClipboardSnapshot;
  // The sequence of Eve's write. Null when the helper could not prove it; the
  // restore then runs only while the helper still owns that write.
  readonly ownedSequence: number | null;
  restoreTimer: ReturnType<typeof setTimeout> | null;
}

let activePasteSequence: PasteSequence | null = null;

export type ClipboardCopyOutcome = { kind: 'copied' } | { kind: 'failed' };
export type PasteSkipReason = 'no_target' | 'paste_unavailable' | 'clipboard_changed' | 'clipboard_sequence_unavailable'
  | 'foreground_changed' | 'target_elevated' | 'target_unverified' | 'input_blocked' | 'superseded' | 'expired';
export type ClipboardPasteOutcome =
  | { kind: 'pasted' }
  | { kind: 'skipped_unsafe'; reason: PasteSkipReason; copied: boolean }
  | { kind: 'failed'; clipboardWrite: 'not_attempted' | 'uncertain' | 'written'; dispatch: 'not_attempted' | 'uncertain' };

export async function copyToClipboard(
  text: string,
  perfTraceId?: string,
  signal?: AbortSignal,
  deadlineUnixMs = Infinity,
): Promise<ClipboardCopyOutcome> {
  const copySignal = signal ? AbortSignal.any([signal, copyLifetime.signal]) : copyLifetime.signal;
  const expired = () => copySignal.aborted || Date.now() >= deadlineUnixMs;
  if (expired()) return { kind: 'failed' };
  log.debug('Writing text', { length: text.length });
  const generation = ++latestPasteGeneration;
  return enqueuePasteCriticalSection(async () => {
    if (expired()) return { kind: 'failed' };
    try {
      const writeStart = perfTraceId && isPerfTraceEnabled() ? performance.now() : null;
      const traceWrite = (writtenAt: number | null) => {
        if (writeStart !== null && writtenAt !== null) {
          perfTraceManager.output(perfTraceId, 'clipboard', writtenAt - writeStart, writtenAt);
        }
      };
      if (pasteHelper.pasteWarmup === undefined) {
        const writeBy = Math.min(deadlineUnixMs, Date.now() + CLIPBOARD_WRITE_BUDGET_MS);
        const result = await pasteHelper.writeClipboard(text, 'none', writeBy);
        // Electron may write instead only when nothing was sent to the helper.
        if (result.type !== 'unavailable') {
          if ((result.type === 'written' || (result.type === 'failed' && result.emptied)) && activePasteSequence) {
            discardPasteSequence(activePasteSequence);
          }
          if (result.type !== 'written' || result.sequence === null
            || expired() || generation !== latestPasteGeneration) return { kind: 'failed' };
          traceWrite(writeStart !== null ? performance.now() : null);
          return { kind: 'copied' };
        }
      }
      // Electron provides no cancellation for a submitted write. Keep it ordered
      // with later Eve writes and ignore its completion after the session expires.
      if (expired()) return { kind: 'failed' };
      await clipboard.writeText(text);
      if (activePasteSequence) discardPasteSequence(activePasteSequence);
      if (expired()) return { kind: 'failed' };
      const writtenAt = writeStart !== null ? performance.now() : null;
      const readTimeout = AbortSignal.timeout(COPY_READ_TIMEOUT_MS);
      const readSignal = AbortSignal.any([copySignal, readTimeout]);
      const sequenceBy = Date.now() + COPY_READ_TIMEOUT_MS - SEQUENCE_READ_MARGIN_MS;
      const verified = await readClipboardWhileActive(readSignal, async () => {
        // An unknown sequence leaves the text comparison as the proof.
        const sequence = await pasteHelper.clipboardSequence(sequenceBy).catch(() => null);
        readSignal.throwIfAborted();
        if (await clipboard.readText() !== text) return false;
        readSignal.throwIfAborted();
        if (!isClipboardSequence(sequence)) return true;
        const after = await pasteHelper.clipboardSequence(sequenceBy).catch(() => null);
        if (isClipboardSequence(after)) return after === sequence;
        // The text read above may be stale after waiting for the sequence.
        readSignal.throwIfAborted();
        return await clipboard.readText() === text;
      });
      if (!verified || expired() || generation !== latestPasteGeneration) return { kind: 'failed' };
      traceWrite(writtenAt);
    } catch {
      log.error('Failed to write or verify clipboard text');
      return { kind: 'failed' };
    }
    return { kind: 'copied' };
  });
}

export function cancelPendingClipboardCopies(): void {
  copyLifetime.abort();
}

export async function readFromClipboard(): Promise<string> {
  try {
    return await clipboard.readText();
  } catch {
    log.error('Failed to read text from clipboard');
    throw new Error('Could not read from clipboard.');
  }
}

async function readClipboardSnapshot(): Promise<ClipboardSnapshot> {
  const [text, rawItems] = await Promise.all([clipboard.readText(), clipboard.read()]);
  const items: Electron.ClipboardItem[] = [];
  // Windows lists standard formats without opening the clipboard, but reading
  // their data needs it. A listed format with no data means the read was blocked.
  let busy = text === '' && rawItems.some(item => item.types.includes('text/plain'));
  for (const rawItem of rawItems) {
    const payloads: Record<string, Blob | Electron.ClipboardBookmark> = {};
    for (const type of [...rawItem.types].sort()) {
      if (type === 'electron application/bookmark') {
        const bookmark = await rawItem.getType('electron application/bookmark');
        payloads[type] = { title: bookmark.title, url: bookmark.url };
      } else {
        const payload = await rawItem.getType(type);
        if (!(payload instanceof Blob)) throw new Error('Unreadable clipboard format');
        const bytes = new Uint8Array(await payload.arrayBuffer());
        if (bytes.byteLength === 0) busy = true;
        // Detach from native clipboard ownership before replacing any content.
        payloads[type] = new Blob([bytes], { type });
      }
    }
    items.push(new ClipboardItem(payloads));
  }
  return { items, busy };
}

function looksEmpty(snapshot: ClipboardSnapshot): boolean {
  return snapshot.items.every(item => item.types.length === 0);
}

// Reads again while another app holds the clipboard, until retryUntil at the
// latest. These retries only read. A read that stays blocked fails, including
// data that really is empty (an empty string, a zero-length format or a failed
// delayed render): it reads the same as a held clipboard, and Eve cannot tell
// them apart safely.
async function readSettledSnapshot(signal: AbortSignal, retryUntil: number): Promise<ClipboardSnapshot> {
  // Custom formats are listed only under the lock, so a held clipboard with only
  // custom formats reads as empty. Windows counts every format without the lock.
  const blocked = async (snapshot: ClipboardSnapshot) => snapshot.busy || (looksEmpty(snapshot)
    && await readClipboardWhileActive(signal, () => pasteHelper.clipboardFormatCount(retryUntil).catch(() => null)) !== 0);
  for (let retry = 0; ; retry++) {
    const snapshot = await readClipboardWhileActive(signal, readClipboardSnapshot);
    if (!(await blocked(snapshot))) return snapshot;
    if (retry >= CLIPBOARD_BUSY_RETRIES || Date.now() + CLIPBOARD_BUSY_RETRY_DELAY_MS >= retryUntil) {
      throw new ClipboardBusyError();
    }
    await readClipboardWhileActive(signal, () => delay(CLIPBOARD_BUSY_RETRY_DELAY_MS));
  }
}

const EMPTY_CLIPBOARD: ClipboardSnapshot = { items: [], busy: false };

// The read rejects when the clipboard holds no format at all, as in a fresh
// session where nothing was copied yet (seen on hosted Windows, #263). Only a
// lock-free format count of exactly 0 makes that an empty baseline, restored
// by clearing. Any other rejection still fails the paste.
async function readBaselineSnapshot(signal: AbortSignal, retryUntil: number): Promise<ClipboardSnapshot> {
  try {
    return await readSettledSnapshot(signal, retryUntil);
  } catch (error) {
    if (error instanceof ClipboardBusyError || signal.aborted) throw error;
    const formats = await pasteHelper.clipboardFormatCount(retryUntil).catch(() => null);
    if (formats !== 0) throw error;
    return EMPTY_CLIPBOARD;
  }
}

function readClipboardWhileActive<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void read().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

// Eve restores plain text and an empty clipboard through the helper's
// compare-and-write. Only Electron can write the other formats.
type ClipboardRestore = { native: string | null } | { electron: Electron.ClipboardItem[] };

async function prepareClipboardRestore(snapshot: ClipboardSnapshot): Promise<ClipboardRestore> {
  if (looksEmpty(snapshot)) return { native: null };
  const [firstItem] = snapshot.items;
  if (snapshot.items.length === 1 && firstItem?.types.length === 1
    && firstItem.types[0] === 'text/plain') {
    const item = await firstItem.getType('text/plain');
    return { native: await item.text() };
  }
  return { electron: snapshot.items };
}

export function suspendClipboardPaste(): void {
  pasteLifetime.abort();
  pasteHelper.shutdown();
}

export function resumeClipboardPaste(): void {
  if (!pasteLifetime.signal.aborted) return;
  pasteLifetime = new AbortController();
  pasteHelper.resume();
}

export async function simulatePaste(
  targetWindowHandle: number,
  clipboardSequence: number | null,
  perfTraceId?: string,
  authorize: AuthorizePaste = async dispatch => dispatch(),
  signal = pasteLifetime.signal,
  deadlineUnixMs = Date.now() + PASTE_PROCESS_TIMEOUT_MS,
  onDispatch?: () => void,
  activation: PasteActivation = NO_ACTIVATION,
): Promise<boolean> {
  if (signal.aborted) return false;
  if (!Number.isSafeInteger(targetWindowHandle) || targetWindowHandle <= 0) {
    throw new Error('Invalid paste target window handle');
  }
  if (Date.now() >= deadlineUnixMs) throw new NativePasteAbortedError(PasteAbortCode.Expired);
  let dispatched = false;
  let expired = false;
  const markDispatched = () => {
    dispatched = true;
    try {
      onDispatch?.();
    } catch {
      log.error('Could not report paste handoff');
    }
  };
  const dispatchIfAuthorized: AuthorizePaste = dispatch => authorize(() => {
    if (signal.aborted) return;
    if (Date.now() >= deadlineUnixMs) {
      expired = true;
      return;
    }
    return dispatch(markDispatched);
  });
  try {
    if (!isClipboardSequence(clipboardSequence)) return false;
    const cancelHelper = () => {
      if (pasteLifetime.signal.aborted) return;
      pasteHelper.cancelPaste();
    };
    signal.addEventListener('abort', cancelHelper, { once: true });
    try {
      try {
        await pasteHelper.paste(targetWindowHandle, clipboardSequence, perfTraceId, dispatchIfAuthorized, deadlineUnixMs, activation);
      } finally {
        signal.removeEventListener('abort', cancelHelper);
      }
    } catch (error) {
      if (!(error instanceof PasteHelperUnavailableError && error.allowFallback)) throw error;
      if (signal.aborted) return false;
      if (Date.now() >= deadlineUnixMs) throw new NativePasteAbortedError(PasteAbortCode.Expired);
      const args = ['send-input', String(targetWindowHandle), String(clipboardSequence),
        String(deadlineUnixMs), String(activation.deadlineUnixMs), String(activation.stopForegroundHandle ?? 0)];
      await dispatchIfAuthorized(onHandoff => runOneShotPaste(args, signal, perfTraceId, onHandoff));
    }
  } catch (error) {
    if (signal.aborted) return false;
    if (error instanceof NativePasteAbortedError) throw error;
    log.error('Paste dispatch failed', { error: error as Error });
    throw error;
  }
  if (expired && !dispatched) throw new NativePasteAbortedError(PasteAbortCode.Expired);
  return dispatched;
}

async function runOneShotPaste(args: string[], signal: AbortSignal, perfTraceId?: string, onHandoff?: () => void): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve, reject) => {
    if (perfTraceId) perfTraceManager.mark(perfTraceId, 'pasteHelperRequestSentAt');
    onHandoff?.();
    execFile(resolvePasteHelperPath(), args, {
      windowsHide: true,
      timeout: PASTE_PROCESS_TIMEOUT_MS,
      signal,
    }, (error) => {
      if (perfTraceId) perfTraceManager.mark(perfTraceId, 'pasteHelperResponseAt');
      if (isPasteAbortCode(error?.code)) reject(new NativePasteAbortedError(error.code));
      else if (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') {
          log.error('Paste helper executable unavailable for fallback paste', { code });
        }
        reject(error);
      } else resolve();
    });
  });
}

export interface PasteTextOptions {
  perfTraceId?: string;
  restoreClipboard: boolean;
  targetWindowHandle: number | null;
  snapshotFailure?: ForegroundSnapshotFailure;
  signal?: AbortSignal;
  deadlineUnixMs?: number;
  /** When the paste may bring the keydown window back. Defaults to never. */
  activation?: PasteActivation;
  onDispatch?: () => void;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function discardPasteSequence(sequence: PasteSequence): void {
  if (sequence.restoreTimer) {
    clearTimeout(sequence.restoreTimer);
    sequence.restoreTimer = null;
  }
  if (activePasteSequence === sequence) {
    activePasteSequence = null;
  }
}

function activatePasteSequence(
  baselineSnapshot: ClipboardSnapshot,
  ownedSequence: number | null,
): PasteSequence {
  if (activePasteSequence) discardPasteSequence(activePasteSequence);
  const sequence: PasteSequence = {
    baselineSnapshot,
    ownedSequence,
    restoreTimer: null,
  };
  activePasteSequence = sequence;
  return sequence;
}

function schedulePasteRestore(sequence: PasteSequence): void {
  if (activePasteSequence !== sequence || sequence.restoreTimer) return;

  const restoreTimer = setTimeout(() => {
    if (sequence.restoreTimer === restoreTimer) {
      sequence.restoreTimer = null;
    }

    if (activePasteSequence !== sequence) return;

    void restorePasteSequence(sequence).catch(() => {
      log.error('Failed to restore clipboard');
      discardPasteSequence(sequence);
    });
  }, RESTORE_DELAY_MS);
  sequence.restoreTimer = restoreTimer;
}

async function restoreThroughHelper(baseline: string | null, ownedSequence: number | null): Promise<void> {
  const write = (condition: ClipboardWriteCondition) =>
    pasteHelper.writeClipboard(baseline, condition, Date.now() + CLIPBOARD_WRITE_BUDGET_MS);
  let result = await write(ownedSequence === null ? 'owned' : { sequence: ownedSequence });
  // The helper emptied the clipboard but could not fill it. It may try once more
  // while the clipboard is still the one it emptied.
  if (result.type === 'failed' && result.emptied) result = await write('owned');
  // 'changed' means a newer copy, which wins.
  if (result.type !== 'written' && result.type !== 'changed') {
    log.warn('Clipboard restore did not complete', { result: result.type });
  }
}

// Electron has no compare-and-write, so a copy made between the sequence check
// and this write is replaced.
async function restoreThroughElectron(items: Electron.ClipboardItem[], ownedSequence: number | null): Promise<void> {
  const current = ownedSequence === null ? null : await pasteHelper.clipboardSequence().catch(() => null);
  if (current === null) {
    log.warn('Clipboard restore skipped: the clipboard sequence is unknown');
    return;
  }
  // Electron commits all items and formats in one atomic clipboard write.
  if (current === ownedSequence) await clipboard.write(items);
}

async function restorePasteSequence(sequence: PasteSequence): Promise<void> {
  // Cancelled authorization can start a replacement helper. Its startup is
  // already bounded, and waiting here leaves the clipboard queue available.
  const warming = pasteHelper.pasteWarmup;
  if (warming) await warming.catch(() => {});

  await enqueuePasteCriticalSection(async () => {
    if (activePasteSequence !== sequence) return;
    try {
      const restore = await prepareClipboardRestore(sequence.baselineSnapshot);
      if ('native' in restore) await restoreThroughHelper(restore.native, sequence.ownedSequence);
      else await restoreThroughElectron(restore.electron, sequence.ownedSequence);
    } catch {
      log.error('Failed to restore clipboard');
    } finally {
      discardPasteSequence(sequence);
    }
  });
}

function enqueuePasteCriticalSection<T>(operation: () => Promise<T>): Promise<T> {
  const queuedOperation = pasteCriticalSection.then(operation);
  pasteCriticalSection = queuedOperation.then(() => {}, () => {});
  return queuedOperation;
}

export async function pasteText(text: string, options: PasteTextOptions): Promise<ClipboardPasteOutcome> {
  const signal = options.signal ? AbortSignal.any([pasteLifetime.signal, options.signal]) : pasteLifetime.signal;
  let dispatchAttempted = false;
  const report = (reason: PastePreDispatchReason) => perfTraceManager.pastePreDispatch(options.perfTraceId, reason);
  const skip = (reason: PasteSkipReason, copied = false, detail?: PastePreDispatchReason): ClipboardPasteOutcome => {
    if (detail) report(detail);
    else if (reason === 'superseded' && !dispatchAttempted) report(reason);
    return { kind: 'skipped_unsafe', reason, copied };
  };
  if (signal.aborted) return skip('superseded');
  const target = options.targetWindowHandle;
  if (target === null || !Number.isSafeInteger(target) || target <= 0) {
    return skip('no_target', false, options.snapshotFailure ?? 'no_target');
  }

  const pasteGeneration = ++latestPasteGeneration;
  const isSuperseded = () => signal.aborted || pasteGeneration !== latestPasteGeneration;
  let sequence: PasteSequence | null = null;

  return enqueuePasteCriticalSection(async () => {
    let clipboardWrite: 'not_attempted' | 'written' = 'not_attempted';
    let failureReason: PastePreDispatchReason = 'clipboard_baseline_read_failed';
    const deadline = options.deadlineUnixMs ?? Infinity;
    // Clipboard reads and the write leave the rest of the deadline for the paste.
    const sequenceBy = deadline - PASTE_DEADLINE_RESERVE_MS;
    // The sequence of Eve's write, once the helper has proven it.
    let writtenSequence: number | null = null;
    const restorePending = () => sequence !== null && activePasteSequence === sequence;
    try {
      if (isSuperseded()) return skip('superseded');
      if (Date.now() >= deadline) return skip('expired', false, 'paste_expired');
      const warming = pasteHelper.pasteWarmup;
      if (warming === null) return skip('paste_unavailable', false, 'paste_helper_not_ready');
      if (warming) {
        const waitMs = Math.min(PASTE_WARM_WAIT_MS, deadline - Date.now() - PASTE_DEADLINE_RESERVE_MS);
        if (waitMs <= 0) return skip('paste_unavailable', false, 'paste_helper_not_ready');
        const waitUntil = performance.now() + waitMs;
        const waitSignal = AbortSignal.any([signal, AbortSignal.timeout(waitMs)]);
        const ready = await readClipboardWhileActive(waitSignal, () => warming.then(() => true)).catch(() => false);
        if (isSuperseded()) return skip('superseded');
        if (!ready || performance.now() >= waitUntil || pasteHelper.pasteWarmup !== undefined) {
          return skip('paste_unavailable', false, 'paste_helper_not_ready');
        }
      }
      if (Date.now() >= deadline) return skip('expired', false, 'paste_expired');
      // Leave-text mode replaces the clipboard whatever it holds.
      let condition: ClipboardWriteCondition = 'none';
      let baseline: ClipboardSnapshot | null = null;
      const pending = activePasteSequence;
      if (options.restoreClipboard) {
        if (Date.now() >= sequenceBy) return skip('expired', false, 'paste_expired');
        const helperGeneration = pasteHelper.pasteConnectionGeneration;
        const helperChanged = () => pasteHelper.pasteConnectionGeneration !== helperGeneration || pasteHelper.pasteWarmup !== undefined;
        const baselineSequence = await pasteHelper.clipboardSequence(sequenceBy).catch(() => null);
        if (isSuperseded()) return skip('superseded');
        if (!isClipboardBaseline(baselineSequence)) {
          return skip('clipboard_sequence_unavailable', false, 'clipboard_sequence_unavailable');
        }
        if (helperChanged()) return skip('paste_unavailable', false, 'paste_helper_not_ready');
        const snapshot = await readBaselineSnapshot(signal, sequenceBy);
        if (isSuperseded()) return skip('superseded');
        if (helperChanged()) return skip('paste_unavailable', false, 'paste_helper_not_ready');
        // A pending restore whose dictation is still on the clipboard keeps its
        // baseline. Without its sequence, only the helper can tell.
        const inherits = pending !== null && (pending.ownedSequence === null || pending.ownedSequence === baselineSequence);
        baseline = inherits ? pending.baselineSnapshot : snapshot;
        condition = inherits && pending.ownedSequence === null ? 'owned' : { sequence: baselineSequence };
      }

      if (Date.now() >= deadline) return skip('expired', false, 'paste_expired');
      const writeStart = options.perfTraceId && isPerfTraceEnabled() ? performance.now() : null;
      failureReason = 'clipboard_write_failed';
      const result = await pasteHelper.writeClipboard(text, condition,
        Math.min(sequenceBy, Date.now() + CLIPBOARD_WRITE_BUDGET_MS));
      // Settle who owns the restore before looking at cancellation, so a
      // replaced clipboard is never left without one.
      if (result.type === 'written' || (result.type === 'failed' && result.emptied)) {
        if (baseline) sequence = activatePasteSequence(baseline, result.sequence);
        else if (activePasteSequence) discardPasteSequence(activePasteSequence);
      } else if (result.type === 'changed' && condition === 'owned' && pending) {
        discardPasteSequence(pending);
      }
      if (isSuperseded()) return skip('superseded');
      if (result.type === 'unavailable') return skip('paste_unavailable', false, 'paste_helper_not_ready');
      if (result.type === 'expired') return skip('expired', false, 'paste_expired');
      if (result.type === 'changed') return skip('clipboard_changed', false, 'clipboard_ownership_changed');
      if (result.type === 'busy') return skip('clipboard_changed', false, 'clipboard_write_failed');
      if (result.type !== 'written') {
        report('clipboard_write_failed');
        log.error('Could not write the clipboard', { result: result.type });
        const untouched = result.type === 'failed' && !result.emptied;
        return { kind: 'failed', clipboardWrite: untouched ? 'not_attempted' : 'uncertain', dispatch: 'not_attempted' };
      }
      clipboardWrite = 'written';
      if (writeStart !== null) {
        const completedAt = performance.now();
        perfTraceManager.output(options.perfTraceId, 'clipboard', completedAt - writeStart, completedAt);
      }
      writtenSequence = result.sequence;
      if (writtenSequence === null) {
        return skip('clipboard_changed', !restorePending(), 'clipboard_sequence_unavailable');
      }

      failureReason = 'paste_prepare_failed';
      await delay(PASTE_FOCUS_SETTLE_DELAY_MS);
      if (options.perfTraceId) perfTraceManager.mark(options.perfTraceId, 'pasteSettleCompletedAt');
      if (isSuperseded()) return skip('superseded');
      // Skips early when a newer copy already landed. An unreadable sequence
      // proceeds: the native paste checks it again before sending any key.
      const currentSequence = await pasteHelper.clipboardSequence(sequenceBy).catch(() => null);
      if (isSuperseded()) return skip('superseded');
      if (options.perfTraceId) perfTraceManager.mark(options.perfTraceId, 'pasteOwnershipCheckedAt');
      if (currentSequence !== null && currentSequence !== writtenSequence) {
        if (sequence) discardPasteSequence(sequence);
        return skip('clipboard_changed', false, 'clipboard_ownership_changed');
      }

      const authorize: AuthorizePaste = async dispatch => {
        if (!isSuperseded()) await dispatch();
      };
      const dispatched = await simulatePaste(target, writtenSequence, options.perfTraceId, authorize, signal, options.deadlineUnixMs, () => {
        dispatchAttempted = true;
        options.onDispatch?.();
      }, options.activation);
      if (signal.aborted) return skip('superseded');
      if (dispatched) return { kind: 'pasted' };
      return isSuperseded() ? skip('superseded') : skip('clipboard_changed', false, 'paste_not_authorized');
    } catch (error) {
      if (isSuperseded()) return skip('superseded');
      if (error instanceof NativePasteAbortedError) {
        if (error.code === PasteAbortCode.Expired) return skip('expired', false, 'paste_expired');
        if (error.code === PasteAbortCode.ClipboardChanged) {
          if (sequence) discardPasteSequence(sequence);
          return skip('clipboard_changed', false, 'native_clipboard_changed');
        }
        // With restore enabled, the finally block brings the previous clipboard
        // back, so the dictation does not stay on the clipboard. Report it as
        // saved (History only), not copied.
        const stillCopied = !restorePending()
          && await pasteHelper.clipboardSequence(deadline).catch(() => null) === writtenSequence;
        if (isSuperseded()) return skip('superseded');
        if (error.code === PasteAbortCode.TargetElevated) return skip('target_elevated', stillCopied, 'native_target_elevated');
        if (error.code === PasteAbortCode.TargetUnverified) return skip('target_unverified', stillCopied, 'native_target_unverified');
        if (error.code === PasteAbortCode.InputBlocked) return skip('input_blocked', stillCopied, 'native_input_blocked');
        return skip('foreground_changed', stillCopied, 'native_foreground_changed');
      }
      if (!dispatchAttempted) report(failureReason);
      log.error('Could not complete clipboard paste');
      return { kind: 'failed', clipboardWrite, dispatch: dispatchAttempted ? 'uncertain' : 'not_attempted' };
    } finally {
      if (sequence && activePasteSequence === sequence) {
        schedulePasteRestore(sequence);
      }
    }
  });
}
