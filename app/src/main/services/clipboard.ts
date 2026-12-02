import { createHash } from 'node:crypto';
import { clipboard, ClipboardItem } from 'electron';
import { execFile } from 'child_process';
import { createLogger } from '../lib/logger.js';
import { isPerfTraceEnabled, perfTraceManager, type ForegroundSnapshotFailure, type PastePreDispatchReason } from './perf-trace.js';
import {
  isClipboardBaseline, isClipboardSequence, isPasteAbortCode, NativeClipboardWriteError, NativePasteAbortedError,
  NO_ACTIVATION, PasteAbortCode, PasteHelperUnavailableError, pasteHelper, resolvePasteHelperPath,
} from './paste-helper.js';
import type { AuthorizePaste, PasteActivation } from './paste-helper.js';

const log = createLogger('Clipboard');
const PASTE_FOCUS_SETTLE_DELAY_MS = 120;
const RESTORE_DELAY_MS = 750;
const COPY_READ_TIMEOUT_MS = 1000;
const RESTORE_READ_TIMEOUT_MS = 1000;
// A sequence read inside a copy or restore window gives up this long before the
// window closes, so a slow helper leaves time to verify by content instead.
const SEQUENCE_READ_MARGIN_MS = 200;
// A cold one-shot paste took up to 3.2 s under full CPU load, plus up to 0.8 s
// of native focus restoration.
const PASTE_PROCESS_TIMEOUT_MS = 8000;
// A paste helper that is still starting gets this long, leaving the rest of the
// delivery deadline for the guarded paste or the copy fallback. Under full CPU
// load a helper took up to 5.8 s from spawn to ready.
const PASTE_WARM_WAIT_MS = 6000;
const PASTE_DEADLINE_RESERVE_MS = 1500;
// Chromium tries to open a busy clipboard for about 25 ms. After that a read
// comes back empty and a write is dropped, both without an error. Eve tries
// again a few times, always inside the caller's own deadline.
const CLIPBOARD_BUSY_RETRY_DELAY_MS = 25;
const CLIPBOARD_BUSY_RETRIES = 4;
let pasteLifetime = new AbortController();

// Superseding a dispatch does not transfer ownership of a pending restore.
let latestPasteGeneration = 0;
let pasteCriticalSection: Promise<void> = Promise.resolve();

interface ClipboardSnapshot {
  text: string;
  items: Electron.ClipboardItem[];
  signature: string;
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
  // The dictation as read back after Eve's write.
  readonly ownedSignature: string;
  // Null when the post-write sequence read failed. The restore then relies on
  // the content signature, as the pre-paste ownership checks do.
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
  const expired = () => signal?.aborted || Date.now() >= deadlineUnixMs;
  if (expired()) return { kind: 'failed' };
  log.debug('Writing text', { length: text.length });
  const generation = ++latestPasteGeneration;
  return enqueuePasteCriticalSection(async () => {
    if (expired()) return { kind: 'failed' };
    try {
      const writeStart = perfTraceId && isPerfTraceEnabled() ? performance.now() : null;
      // Keep writes ordered with later Eve writes and ignore completion after expiry.
      if (expired()) return { kind: 'failed' };
      const writeOutcome = await pasteHelper.writeClipboardText(text, undefined, deadlineUnixMs);
      let writtenSequence: number | null = null;
      if (writeOutcome.kind === 'written') {
        writtenSequence = isClipboardSequence(writeOutcome.sequence) ? writeOutcome.sequence : null;
      } else if (writeOutcome.kind === 'unavailable') {
        // Fall back to Electron when the paste helper is off or warming (e.g. copy_only).
        await clipboard.writeText(text);
      } else {
        return { kind: 'failed' };
      }
      if (activePasteSequence) discardPasteSequence(activePasteSequence);
      if (expired()) return { kind: 'failed' };
      const writtenAt = writeStart !== null ? performance.now() : null;
      const readTimeout = AbortSignal.timeout(COPY_READ_TIMEOUT_MS);
      const readSignal = signal ? AbortSignal.any([signal, readTimeout]) : readTimeout;
      const sequenceBy = Date.now() + COPY_READ_TIMEOUT_MS - SEQUENCE_READ_MARGIN_MS;
      const verified = await readClipboardWhileActive(readSignal, async () => {
        // Native writes return the post-CloseClipboard sequence directly, closing
        // the window between writing and sampling ownership.
        const sequence = writtenSequence ?? await pasteHelper.clipboardSequence(sequenceBy).catch(() => null);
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
      if (writeStart !== null && writtenAt !== null) {
        perfTraceManager.output(perfTraceId, 'clipboard', writtenAt - writeStart, writtenAt);
      }
    } catch (error) {
      if (error instanceof NativeClipboardWriteError && error.emptied) {
        log.error('Clipboard write failed after clearing the clipboard; previous clipboard was cleared');
      } else {
        log.error('Failed to write or verify clipboard text');
      }
      return { kind: 'failed' };
    }
    return { kind: 'copied' };
  });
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
  const signatures: Array<Array<[string, string]>> = [];
  // Windows lists standard formats without opening the clipboard, but reading
  // their data needs it. A listed format with no data means the read was blocked.
  let busy = text === '' && rawItems.some(item => item.types.includes('text/plain'));
  for (const rawItem of rawItems) {
    const payloads: Record<string, Blob | Electron.ClipboardBookmark> = {};
    const hashes: Array<[string, string]> = [];
    for (const type of [...rawItem.types].sort()) {
      if (type === 'electron application/bookmark') {
        const bookmark = await rawItem.getType('electron application/bookmark');
        payloads[type] = { title: bookmark.title, url: bookmark.url };
        hashes.push([type, createHash('sha256').update(JSON.stringify(payloads[type])).digest('hex')]);
      } else {
        const payload = await rawItem.getType(type);
        if (!(payload instanceof Blob)) throw new Error('Unreadable clipboard format');
        const bytes = new Uint8Array(await payload.arrayBuffer());
        if (bytes.byteLength === 0) busy = true;
        // Detach from native clipboard ownership before replacing any content.
        payloads[type] = new Blob([bytes], { type });
        hashes.push([type, createHash('sha256').update(bytes).digest('hex')]);
      }
    }
    items.push(new ClipboardItem(payloads));
    signatures.push(hashes);
  }
  return { text, items, signature: JSON.stringify({ text, items: signatures }), busy };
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

const EMPTY_CLIPBOARD: ClipboardSnapshot = {
  text: '', items: [], signature: JSON.stringify({ text: '', items: [] }), busy: false,
};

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

// Eve writes plain text only, so any other format belongs to another app's copy.
function holdsOnlyPlainText(snapshot: ClipboardSnapshot): boolean {
  return snapshot.items.length === 1 && snapshot.items[0]!.types.length === 1 && snapshot.items[0]!.types[0] === 'text/plain';
}

// Another app can rewrite Eve's line breaks as CRLF without changing the text.
function sameText(a: string, b: string): boolean {
  return a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');
}

function readClipboardWhileActive<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void read().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

type PreparedClipboardRestore =
  | { kind: 'native'; text: string | null }
  | { kind: 'rich'; items: Electron.ClipboardItem[] };

async function prepareClipboardRestore(snapshot: ClipboardSnapshot): Promise<PreparedClipboardRestore> {
  const [firstItem] = snapshot.items;
  if (snapshot.items.length === 0) {
    return { kind: 'native', text: null };
  }
  if (snapshot.items.length === 1 && firstItem?.types.length === 1
    && firstItem.types[0] === 'text/plain') {
    const item = await firstItem.getType('text/plain');
    return { kind: 'native', text: await item.text() };
  }
  // Electron commits all items and formats in one atomic clipboard write.
  return { kind: 'rich', items: snapshot.items };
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
  ownedSignature: string,
  ownedSequence: number | null,
): PasteSequence {
  if (activePasteSequence) discardPasteSequence(activePasteSequence);
  const sequence: PasteSequence = {
    baselineSnapshot,
    ownedSignature,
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

async function restorePasteSequence(sequence: PasteSequence): Promise<void> {
  // Cancelled authorization can start a replacement helper. Its startup is
  // already bounded, and waiting here leaves the clipboard queue available.
  // A restore without a sequence never asks the helper, so it does not wait.
  const warming = sequence.ownedSequence === null ? undefined : pasteHelper.pasteWarmup;
  if (warming) await warming.catch(() => {});

  await enqueuePasteCriticalSection(async () => {
    if (activePasteSequence !== sequence) return;

    const signal = AbortSignal.timeout(RESTORE_READ_TIMEOUT_MS);
    const startedAt = Date.now();
    const sequenceBy = startedAt + RESTORE_READ_TIMEOUT_MS - SEQUENCE_READ_MARGIN_MS;
    const firstSequenceBy = startedAt + (RESTORE_READ_TIMEOUT_MS - SEQUENCE_READ_MARGIN_MS) / 2;
    const readSequence = (answerBy: number) =>
      readClipboardWhileActive(signal, () => pasteHelper.clipboardSequence(answerBy).catch(() => null));
    // The content read gets its own budget, so slow sequence reads cannot leave
    // it too little time for a large or multi-format clipboard.
    let contentSignal: AbortSignal | undefined;
    let restoreStarted = false;
    try {
      // Finish decoding the baseline before checking who owns the clipboard.
      const prepared = await readClipboardWhileActive(signal, () => prepareClipboardRestore(sequence.baselineSnapshot));
      const { ownedSequence } = sequence;
      let currentSequence: number | null = null;
      if (ownedSequence !== null) {
        currentSequence = await readSequence(firstSequenceBy);
        if (!isClipboardSequence(currentSequence)) currentSequence = await readSequence(sequenceBy);
      }
      if (isClipboardSequence(currentSequence) && currentSequence !== ownedSequence) return;
      // Read the content after any wait for the sequence, so a copy made during
      // that wait changes the signature and keeps the restore from running.
      signal.throwIfAborted();
      contentSignal = AbortSignal.timeout(RESTORE_READ_TIMEOUT_MS);
      const contentBy = Date.now() + RESTORE_READ_TIMEOUT_MS - SEQUENCE_READ_MARGIN_MS;
      // A clipboard that stays busy proves nothing, so the dictation stays.
      const currentSnapshot = await readSettledSnapshot(contentSignal, contentBy).catch(error => {
        if (!(error instanceof ClipboardBusyError)) throw error;
        log.warn('Clipboard restore skipped: the clipboard stayed busy');
        return null;
      });
      if (!currentSnapshot || activePasteSequence !== sequence) return;
      if (currentSnapshot.signature !== sequence.ownedSignature) return;

      if (prepared.kind === 'native') {
        const restoreBy = Date.now() + RESTORE_READ_TIMEOUT_MS - SEQUENCE_READ_MARGIN_MS;
        if (ownedSequence !== null) {
          // Compare-and-write under OpenClipboard closes the check/write gap.
          restoreStarted = true;
          const outcome = await pasteHelper.writeClipboardText(prepared.text, ownedSequence, restoreBy);
          if (outcome.kind === 'busy') log.warn('Clipboard restore skipped: the clipboard stayed busy');
          else if (outcome.kind === 'unavailable') {
            log.warn('Clipboard restore skipped: the clipboard helper was unavailable');
          }
          return;
        }
        // Tradeoff: with no readable sequence, the signature is the only guard. It
        // can replace a user copy only when that copy is identical to the dictation,
        // which History also holds. Refusing instead would leave the dictation over
        // the user's clipboard every time the helper is slow.
        restoreStarted = true;
        const outcome = await pasteHelper.writeClipboardText(prepared.text, undefined, restoreBy);
        if (outcome.kind === 'busy') log.warn('Clipboard restore skipped: the clipboard stayed busy');
        else if (outcome.kind === 'unavailable') {
          if (prepared.text === null) clipboard.clear();
          else await clipboard.writeText(prepared.text);
        }
        return;
      }

      // Rich/multi-format restore preserves non-text formats via Electron's atomic write.
      if (ownedSequence !== null) {
        const sequenceAfter = await pasteHelper.clipboardSequence(Date.now() + RESTORE_READ_TIMEOUT_MS - SEQUENCE_READ_MARGIN_MS)
          .catch(() => null);
        if (!isClipboardSequence(sequenceAfter)) {
          log.warn('Clipboard restore skipped: the clipboard sequence could not be read again');
          return;
        }
        if (sequenceAfter !== ownedSequence) return;
      }
      if (activePasteSequence !== sequence) return;
      restoreStarted = true;
      await clipboard.write(prepared.items);
    } catch (error) {
      if ((signal.aborted || contentSignal?.aborted) && !restoreStarted) log.warn('Clipboard restore read timed out');
      else if (error instanceof NativeClipboardWriteError && error.emptied) {
        log.error('Clipboard restore failed after clearing the clipboard; dictation remains in History');
      } else log.error('Failed to restore clipboard');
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
  let baselineSnapshot: ClipboardSnapshot | null = null;

  return enqueuePasteCriticalSection(async () => {
    let clipboardOwnershipSignature: string | null = null;
    let clipboardWrite: 'not_attempted' | 'uncertain' | 'written' = 'not_attempted';
    let failureReason: PastePreDispatchReason = 'clipboard_baseline_read_failed';
    const deadline = options.deadlineUnixMs ?? Infinity;
    // Sequence reads leave the rest of the deadline for the paste itself.
    const sequenceBy = deadline - PASTE_DEADLINE_RESERVE_MS;
    // Expected baseline sequence enforced atomically under OpenClipboard when restoring.
    let expectedWriteSequence: number | undefined;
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
      if (options.restoreClipboard) {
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
        expectedWriteSequence = baselineSequence;
        // A pending restore still owns the clipboard, so keep its baseline.
        const pending = activePasteSequence;
        baselineSnapshot = pending && (pending.ownedSequence ?? baselineSequence) === baselineSequence
          && pending.ownedSignature === snapshot.signature
          ? pending.baselineSnapshot : snapshot;
      }

      if (Date.now() >= deadline) return skip('expired', false, 'paste_expired');
      const writeStart = options.perfTraceId && isPerfTraceEnabled() ? performance.now() : null;
      failureReason = 'clipboard_write_failed';
      clipboardWrite = 'uncertain';
      const writeOutcome = await pasteHelper.writeClipboardText(text, expectedWriteSequence, deadline);
      if (writeOutcome.kind === 'changed') {
        clipboardWrite = 'not_attempted';
        if (isSuperseded()) return skip('superseded');
        return skip('clipboard_changed', false, 'clipboard_ownership_changed');
      }
      if (writeOutcome.kind === 'busy') {
        clipboardWrite = 'not_attempted';
        if (isSuperseded()) return skip('superseded');
        return skip('clipboard_changed', false, 'clipboard_write_failed');
      }
      if (writeOutcome.kind === 'unavailable') {
        clipboardWrite = 'not_attempted';
        if (isSuperseded()) return skip('superseded');
        if (Date.now() >= deadline) return skip('expired', false, 'paste_expired');
        return skip('paste_unavailable', false, 'paste_helper_not_ready');
      }
      const writtenSequence = writeOutcome.sequence;
      clipboardWrite = 'written';
      if (!options.restoreClipboard && activePasteSequence) discardPasteSequence(activePasteSequence);
      if (signal.aborted && !baselineSnapshot) return skip('superseded');
      if (writeStart !== null) {
        const completedAt = performance.now();
        perfTraceManager.output(options.perfTraceId, 'clipboard', completedAt - writeStart, completedAt);
      }
      failureReason = 'clipboard_written_read_failed';
      // Restoration owns this read after the write has landed, even if dispatch
      // is cancelled. A stalled read must still release the clipboard queue.
      const ownershipSignal = baselineSnapshot ? AbortSignal.timeout(RESTORE_READ_TIMEOUT_MS) : signal;
      // The written sequence came directly from the native write's CloseClipboard.
      // Sampling again after the read-back proves no other copy (even identical
      // text) replaced Eve's write before or during the read.
      const readWritten = async () => {
        try {
          const snapshot = await readSettledSnapshot(ownershipSignal, sequenceBy);
          const after = await pasteHelper.clipboardSequence(sequenceBy).catch(() => null);
          const changedAfterWrite = isClipboardSequence(writtenSequence)
            && isClipboardBaseline(after) && after !== writtenSequence;
          // Ownership needs exactly what Eve wrote: its text, alone, at Eve's sequence.
          const owned = !changedAfterWrite && sameText(snapshot.text, text) && holdsOnlyPlainText(snapshot);
          return { snapshot, owned, sequence: isClipboardSequence(writtenSequence) ? after : null };
        } catch (error) {
          if (baselineSnapshot) log.warn('Clipboard restore skipped: the dictation could not be read back');
          throw error;
        }
      };
      const written = await readWritten();
      if (!written.owned) {
        if (isSuperseded()) return skip('superseded');
        return skip('clipboard_changed', false, 'clipboard_written_text_changed');
      }

      clipboardOwnershipSignature = written.snapshot.signature;
      const clipboardSequence = written.sequence;
      const sequenceUnavailable = !isClipboardSequence(clipboardSequence);
      // Eve has replaced the user's clipboard, so restore it even when the
      // sequence is unknown and the paste must be skipped.
      if (baselineSnapshot) {
        sequence = activatePasteSequence(baselineSnapshot, clipboardOwnershipSignature, sequenceUnavailable ? null : clipboardSequence);
      }
      if (isSuperseded()) return skip('superseded');
      if (!sequenceUnavailable) {
        await delay(PASTE_FOCUS_SETTLE_DELAY_MS);
        if (options.perfTraceId) perfTraceManager.mark(options.perfTraceId, 'pasteSettleCompletedAt');
        if (isSuperseded()) return skip('superseded');
      }
      failureReason = 'clipboard_ownership_read_failed';
      const currentSnapshot = await readSettledSnapshot(signal, sequenceBy);
      if (isSuperseded()) return skip('superseded');
      const stillOwnsClipboard = currentSnapshot.signature === clipboardOwnershipSignature;
      if (options.perfTraceId) perfTraceManager.mark(options.perfTraceId, 'pasteOwnershipCheckedAt');
      if (!stillOwnsClipboard) {
        if (sequence && activePasteSequence === sequence) {
          discardPasteSequence(sequence);
        }
        return skip('clipboard_changed', false, 'clipboard_ownership_changed');
      }
      if (sequenceUnavailable) {
        const restorePending = Boolean(sequence) && activePasteSequence === sequence;
        return skip('clipboard_changed', !restorePending, 'clipboard_sequence_unavailable');
      }

      let authorizationFailure: PastePreDispatchReason = 'paste_not_authorized';
      const authorize: AuthorizePaste = async dispatch => {
        if (isSuperseded()) return;
        const snapshot = await readSettledSnapshot(signal, sequenceBy).catch(() => null);
        if (isSuperseded()) return;
        if (!snapshot) {
          authorizationFailure = 'clipboard_authorization_read_failed';
          return;
        }
        if (snapshot.signature !== clipboardOwnershipSignature) {
          if (sequence) discardPasteSequence(sequence);
          authorizationFailure = 'clipboard_authorization_changed';
          return;
        }
        return dispatch();
      };
      failureReason = 'paste_prepare_failed';
      const dispatched = await simulatePaste(target, clipboardSequence, options.perfTraceId, authorize, signal, options.deadlineUnixMs, () => {
        dispatchAttempted = true;
        options.onDispatch?.();
      }, options.activation);
      if (signal.aborted) return skip('superseded');
      if (dispatched) return { kind: 'pasted' };
      return isSuperseded() ? skip('superseded') : skip('clipboard_changed', false, authorizationFailure);
    } catch (error) {
      if (isSuperseded()) return skip('superseded');
      if (error instanceof NativePasteAbortedError) {
        if (error.code === PasteAbortCode.Expired) return skip('expired', false, 'paste_expired');
        if (error.code === PasteAbortCode.ClipboardChanged) {
          if (sequence) discardPasteSequence(sequence);
          return skip('clipboard_changed', false, 'native_clipboard_changed');
        }
        const currentSnapshot = await readSettledSnapshot(signal, deadline).catch(() => null);
        if (isSuperseded()) return skip('superseded');
        // With restore enabled, the finally block brings the previous clipboard
        // back, so the dictation does not stay on the clipboard. Report it as
        // saved (History only), not copied.
        const restorePending = Boolean(sequence) && activePasteSequence === sequence;
        const stillCopied = currentSnapshot?.signature === clipboardOwnershipSignature && !restorePending;
        if (error.code === PasteAbortCode.TargetElevated) return skip('target_elevated', stillCopied, 'native_target_elevated');
        if (error.code === PasteAbortCode.TargetUnverified) return skip('target_unverified', stillCopied, 'native_target_unverified');
        if (error.code === PasteAbortCode.InputBlocked) return skip('input_blocked', stillCopied, 'native_input_blocked');
        return skip('foreground_changed', stillCopied, 'native_foreground_changed');
      }
      if (!dispatchAttempted) report(failureReason);
      if (error instanceof NativeClipboardWriteError && error.emptied) {
        log.error('Clipboard write failed after clearing the clipboard; previous clipboard was cleared and dictation remains in History');
      } else {
        log.error('Could not complete clipboard paste');
      }
      return { kind: 'failed', clipboardWrite, dispatch: dispatchAttempted ? 'uncertain' : 'not_attempted' };
    } finally {
      if (sequence && activePasteSequence === sequence) {
        schedulePasteRestore(sequence);
      }
    }
  });
}
