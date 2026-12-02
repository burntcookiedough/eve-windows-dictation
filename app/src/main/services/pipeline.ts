import { isPerfTraceEnabled, perfTraceManager } from './perf-trace.js';
import { randomUUID } from 'crypto';
import {
  deliveryPastes,
  type DictationSessionMode,
  type HistoryEntryWithGroup,
  type Settings,
  type TranscriptionEntry,
} from '../../shared/types.js';
import type { TextFrameFinal } from '../../shared/protocol.js';
import { countWords } from '../../shared/insights.js';
import { copyToClipboard, pasteText, type ClipboardCopyOutcome, type ClipboardPasteOutcome } from './clipboard.js';
import type { HistoryService } from './history.js';
import type { ForegroundSnapshot } from './paste-helper.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('Pipeline');
// Starts when the final arrives. Covers a cold helper start (up to 5.8 s under
// full CPU load) or a cold one-shot paste (up to 3.2 s) plus the guarded paste.
const CLIPBOARD_FINALIZATION_TIMEOUT_MS = 10_000;
// A paste that is not ready by then still lands in a keydown window that stayed
// foreground, but never brings that window back.
const PASTE_ACTIVATION_WINDOW_MS = 3000;

function computeDateGroup(timestamp: number): string {
  const now = new Date();
  const date = new Date(timestamp);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86400000);
  const weekAgo = new Date(today.getTime() - 7 * 86400000);

  if (date >= today) return 'Today';
  if (date >= yesterday) return 'Yesterday';
  if (date >= weekAgo) return 'This Week';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// Each spoken phrase absorbs the spaces around it and one trailing punctuation mark.
// "tab key" is not a command; it stays as spoken.
const SPOKEN_LINE_BREAKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[ \t]*\bnew paragraph\b[,.;:!?]?[ \t]*/gi, '\n\n'],
  [/[ \t]*\bnew line\b[,.;:!?]?[ \t]*/gi, '\n'],
];

function applySpokenLineBreaks(text: string): string {
  return SPOKEN_LINE_BREAKS.reduce((result, [phrase, lineBreak]) => result.replace(phrase, lineBreak), text);
}

// Place the period after the last word, before any trailing whitespace or line breaks.
function addFinalPeriod(text: string): string {
  return text.replace(/([^\s.!?;:])(\s*)$/, '$1.$2');
}

/**
 * Build a TranscriptionEntry from a final text frame
 */
export function buildEntry(frame: TextFrameFinal, sessionMode: DictationSessionMode = 'quick'): TranscriptionEntry {
  return {
    id: randomUUID(),
    timestamp: Date.now(),
    text: frame.text,
    confidence: frame.confidence,
    audioDuration: frame.audio_duration,
    transcriptionTime: frame.transcription_time * 1000, // Server sends seconds, we store ms
    wordCount: countWords(frame.text),
    sessionMode,
  };
}

/**
 * Apply post-processing to the entry text based on settings.
 * Stores the raw transcribed text in originalText before modifications.
 */
export function applyPostProcessing(entry: TranscriptionEntry, settings: Settings): TranscriptionEntry {
  const rawText = entry.text;
  let text = rawText;

  log.debug('Post-processing', {
    appendPeriod: settings.appendPeriod,
    appendSpace: settings.appendSpace,
    spokenLineBreaks: settings.spokenLineBreaks,
    inputLength: rawText.length,
  });

  if (settings.spokenLineBreaks) text = applySpokenLineBreaks(text);
  if (settings.appendPeriod) text = addFinalPeriod(text);
  if (settings.appendSpace && text.length > 0) text += ' ';

  log.debug('Post-processing complete', { outputLength: text.length });

  return {
    ...entry,
    text,
    originalText: rawText, // Always store raw transcribed text
  };
}

export type DeliveryOutcome = ClipboardCopyOutcome | ClipboardPasteOutcome | { kind: 'saved' };

export interface DispatchResult {
  entry: TranscriptionEntry;
  entryWithGroup: HistoryEntryWithGroup | null;
  delivery: DeliveryOutcome;
  historyFailed: boolean;
}

interface DispatchOptions {
  clipboardTimeoutMs?: number;
  stopForeground?: StopForeground;
  /** When the final arrived. The activation window starts here. */
  finalReceivedAtUnixMs?: number;
  onHistorySaved?: (entry: HistoryEntryWithGroup) => void;
}

type PasteTargetValue = ForegroundSnapshot | number | null;
/** The window that was foreground at stop, or null when unknown. */
type StopForeground = number | null | Promise<number | null>;
type PasteTarget = PasteTargetValue | Promise<PasteTargetValue>;

async function deliverToClipboard(
  entry: TranscriptionEntry,
  settings: Settings,
  pasteTarget: PasteTarget | undefined,
  perfTraceId: string | undefined,
  signal: AbortSignal,
  deadlineUnixMs: number,
  onPasteDispatch: () => void,
  activationDeadlineUnixMs: number,
  stopForeground: StopForeground | undefined,
): Promise<ClipboardCopyOutcome | ClipboardPasteOutcome> {
  if (!deliveryPastes(settings.delivery)) return copyToClipboard(entry.text, perfTraceId, signal, deadlineUnixMs);

  const target = await pasteTarget ?? null;
  const snapshot = typeof target === 'object' ? target : null;
  const targetWindowHandle = typeof target === 'number' ? target : snapshot && 'handle' in snapshot ? snapshot.handle : null;
  // Without a target nothing can be activated, so do not wait for the stop sample.
  const stopForegroundHandle = targetWindowHandle === null ? null : await stopForeground ?? null;
  const delivery = await pasteText(entry.text, {
    restoreClipboard: settings.delivery === 'paste_keep_clipboard',
    targetWindowHandle,
    snapshotFailure: snapshot && 'reason' in snapshot ? snapshot.reason : undefined,
    signal,
    deadlineUnixMs,
    activation: { deadlineUnixMs: activationDeadlineUnixMs, stopForegroundHandle },
    onDispatch: onPasteDispatch,
    ...(perfTraceId ? { perfTraceId } : {}),
  });
  // Both preflight exits occur before any paste-side clipboard write. Only the
  // mode that leaves text on the clipboard falls back to copying it.
  if (settings.delivery === 'paste_leave_text' && delivery.kind === 'skipped_unsafe'
      && (delivery.reason === 'no_target' || delivery.reason === 'paste_unavailable')) {
    const copy = await copyToClipboard(entry.text, perfTraceId, signal, deadlineUnixMs);
    if (copy.kind === 'copy_skipped') return delivery;
    return copy.kind === 'copied' ? { ...delivery, copied: true } : copy;
  }
  return delivery;
}

/**
 * Dispatch the entry to all outputs (clipboard, paste, history)
 */
export async function dispatchToOutputs(
  entry: TranscriptionEntry,
  settings: Settings,
  historyService: Pick<HistoryService, 'save'> | null,
  pasteTargetWindowHandle?: PasteTarget,
  perfTraceId?: string,
  options: DispatchOptions = {},
): Promise<DispatchResult> {
  // Anchored to the final, before the History write can take any time.
  const activationDeadlineUnixMs = (options.finalReceivedAtUnixMs ?? Date.now()) + PASTE_ACTIVATION_WINDOW_MS;
  let entryWithGroup: HistoryEntryWithGroup | null = null;
  let historyFailed = false;
  if (historyService) {
    try {
      const histStart = perfTraceId && isPerfTraceEnabled() ? performance.now() : null;
      historyService.save(entry);
      entryWithGroup = { ...entry, dateGroup: computeDateGroup(entry.timestamp) };
      if (histStart !== null) {
        const completedAt = performance.now();
        perfTraceManager.output(perfTraceId, 'history', completedAt - histStart, completedAt);
      }
    } catch (err) {
      log.error('Failed to save to history', { error: err as Error });
      historyFailed = true;
    }
  }

  if (entryWithGroup) {
    try {
      options.onHistorySaved?.(entryWithGroup);
    } catch {
      log.error('Could not notify the renderer of a saved History entry');
    }
  }

  let delivery: DeliveryOutcome = entryWithGroup ? { kind: 'saved' } : { kind: 'failed' };
  if (entry.text && settings.delivery !== 'history_only') {
    const controller = new AbortController();
    const timeoutMs = options.clipboardTimeoutMs ?? CLIPBOARD_FINALIZATION_TIMEOUT_MS;
    const deadlineUnixMs = Date.now() + timeoutMs;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let pasteDispatchAttempted = false;
    const expiration = new Promise<DeliveryOutcome>(resolve => {
      timeout = setTimeout(() => {
        if (deliveryPastes(settings.delivery) && !pasteDispatchAttempted) {
          perfTraceManager.pastePreDispatch(perfTraceId, 'clipboard_finalization_timeout');
        }
        controller.abort();
        log.warn('Clipboard finalization timed out');
        resolve({ kind: 'failed' });
      }, timeoutMs);
    });
    try {
      delivery = await Promise.race([
        deliverToClipboard(entry, settings, pasteTargetWindowHandle, perfTraceId, controller.signal, deadlineUnixMs, () => {
          pasteDispatchAttempted = true;
        }, activationDeadlineUnixMs, options.stopForeground),
        expiration,
      ]);
    } catch {
      if (deliveryPastes(settings.delivery) && !pasteDispatchAttempted) perfTraceManager.pastePreDispatch(perfTraceId, 'clipboard_delivery_failed');
      log.error('Clipboard delivery did not complete');
      delivery = { kind: 'failed' };
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    entry,
    entryWithGroup,
    delivery,
    historyFailed,
  };
}

/**
 * Full pipeline: build entry, apply post-processing, dispatch to outputs
 */
export async function processFinalTranscription(
  frame: TextFrameFinal,
  settings: Settings,
  historyService: Pick<HistoryService, 'save'> | null,
  sessionMode: DictationSessionMode = 'quick',
  pasteTargetWindowHandle?: PasteTarget,
  perfTraceId?: string,
  options?: DispatchOptions,
): Promise<DispatchResult> {
  const rawEntry = buildEntry(frame, sessionMode);
  const processedEntry = applyPostProcessing(rawEntry, settings);
  return dispatchToOutputs(
    {
      ...processedEntry,
      wordCount: countWords(processedEntry.text),
    },
    settings,
    historyService,
    pasteTargetWindowHandle,
    perfTraceId,
    options,
  );
}
