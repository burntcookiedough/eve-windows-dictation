/**
 * The lifecycle of one dictation session as a pure reducer. The main process
 * dispatches events and runs the returned effects; nothing here does I/O.
 * `Queued` is the main process's description of a Long dictation waiting for
 * this session to end, and is opaque to the reducer.
 */
import type { DictationSessionMode, RecordingDelivery } from '../../shared/types.js';

export type RecordingPhase =
  | 'idle' // No session; the overlay may still dwell on the last result.
  | 'starting' // Socket connecting, waiting for `ready`.
  | 'recording' // Capture is live.
  | 'draining' // Stop accepted, waiting for the capture drain.
  | 'finalizing' // `stop` sent, waiting for `final`.
  | 'delivering' // Final accepted; at most one delivery runs.
  | 'failed' // Cancelled or errored, with the old socket still closing.
  | 'quitting'; // Absorbing.

export type RecordingSource = 'normal' | 'lab' | 'setup';
export type RecordingTerminal = 'success' | 'notice' | 'error';
export type RecordingFailCause = 'connect' | 'audio' | 'server';

export interface RecordingSession<Queued = unknown> {
  readonly phase: RecordingPhase;
  /** Every event but START and QUIT must name this session. */
  readonly sessionId: number;
  readonly source: RecordingSource;
  readonly mode: DictationSessionMode;
  readonly outcome: 'cancelled' | 'error' | 'delivered' | null;
  readonly terminal: RecordingTerminal | null;
  readonly delivery: RecordingDelivery | null;
  readonly audioFailed: boolean;
  /** The socket closed while delivery was still running. */
  readonly socketClosed: boolean;
  readonly queuedLong: Queued | null;
}

export type RecordingEvent<Queued = unknown> =
  | { type: 'START'; sessionId: number; source: RecordingSource; mode: DictationSessionMode }
  | { type: 'READY' | 'STOP' | 'CLOSED'; sessionId: number }
  | { type: 'FINAL'; sessionId: number; hasText: boolean }
  | { type: 'QUEUE_LONG'; sessionId: number; queued: Queued }
  | { type: 'DRAINED'; sessionId: number; ok: boolean }
  | { type: 'DELIVERED'; sessionId: number; delivery?: RecordingDelivery }
  | { type: 'FAIL'; sessionId: number; cause: RecordingFailCause; message?: string }
  | { type: 'QUIT' };

export type RecordingEffect<Queued = unknown> =
  | { type: 'startCapture' | 'drainCapture' | 'cancelConnect' | 'sendStop' | 'stopCapture' | 'publishIdle' }
  /**
   * Permission for the caller to deliver this final; there is nothing to run.
   * `paste` is false when the final may be missing its end, so it is saved, not pasted.
   */
  | { type: 'deliver'; paste: boolean }
  | { type: 'abort'; cause: RecordingFailCause; message?: string }
  | { type: 'pill'; state: 'processing' | RecordingTerminal; delivery?: RecordingDelivery }
  | { type: 'scheduleDismiss'; terminal: RecordingTerminal | null }
  | { type: 'startQueuedLong'; queued: Queued }
  | { type: 'ignored'; event: RecordingEvent['type']; phase: RecordingPhase };

export interface RecordingTransition<Queued = unknown> {
  session: RecordingSession<Queued>;
  effects: RecordingEffect<Queued>[];
}

export function idleSession<Queued = unknown>(): RecordingSession<Queued> {
  return {
    phase: 'idle',
    sessionId: 0,
    source: 'normal',
    mode: 'quick',
    outcome: null,
    terminal: null,
    delivery: null,
    audioFailed: false,
    socketClosed: false,
    queuedLong: null,
  };
}

/** The user is dictating, so a stop gesture applies. */
export function isCapturing(session: RecordingSession<unknown>): boolean {
  return session.phase === 'starting' || session.phase === 'recording';
}

/** The last dictation is still ending, so a new one must wait. */
export function isBusy(session: RecordingSession<unknown>): boolean {
  return session.phase !== 'idle' && !isCapturing(session);
}

function terminalFor(delivery: RecordingDelivery | undefined): RecordingTerminal {
  switch (delivery) {
    case 'failed':
    case 'history_failed':
      return 'error';
    case 'copied_not_pasted':
    case 'saved_not_pasted':
    case 'paste_skipped':
    case 'admin_copied':
    case 'admin_saved':
      return 'notice';
    default:
      return 'success';
  }
}

/** Ends the session; a queued Long starts after any outcome but quit. */
function toIdle<Queued>(
  session: RecordingSession<Queued>,
  before: RecordingEffect<Queued>[] = [],
): RecordingTransition<Queued> {
  const queued = session.queuedLong;
  return {
    session: { ...session, phase: 'idle', queuedLong: null },
    effects: [
      ...before,
      { type: 'stopCapture' },
      { type: 'publishIdle' },
      { type: 'scheduleDismiss', terminal: session.terminal },
      ...(queued === null ? [] : [{ type: 'startQueuedLong', queued } as const]),
    ],
  };
}

function toFailed<Queued>(
  session: RecordingSession<Queued>,
  cause: RecordingFailCause,
  { stopCapture, message }: { stopCapture: boolean; message?: string },
): RecordingTransition<Queued> {
  return {
    session: {
      ...session,
      phase: 'failed',
      outcome: 'error',
      terminal: 'error',
      audioFailed: cause === 'audio',
    },
    effects: [
      { type: 'pill', state: 'error' },
      ...(stopCapture ? [{ type: 'stopCapture' } as const] : []),
      { type: 'abort', cause, ...(message === undefined ? {} : { message }) },
    ],
  };
}

/** Returns the transition, or null when the event does not apply in this phase. */
function apply<Queued>(
  session: RecordingSession<Queued>,
  event: RecordingEvent<Queued>,
): RecordingTransition<Queued> | null {
  const { phase } = session;
  if (phase === 'quitting') return null;
  if (event.type === 'QUIT') {
    return { session: { ...session, phase: 'quitting', queuedLong: null }, effects: [] };
  }
  if (event.type === 'START') {
    if (phase !== 'idle') return null;
    const { sessionId, source, mode } = event;
    return { session: { ...idleSession<Queued>(), phase: 'starting', sessionId, source, mode }, effects: [] };
  }
  if (event.sessionId !== session.sessionId || phase === 'idle') return null;

  switch (event.type) {
    case 'READY':
      if (phase !== 'starting') return null;
      return { session: { ...session, phase: 'recording' }, effects: [{ type: 'startCapture' }] };

    case 'STOP':
    case 'QUEUE_LONG': {
      const queuedLong = event.type === 'QUEUE_LONG' ? event.queued : session.queuedLong;
      if (phase === 'starting') {
        return {
          session: { ...session, phase: 'failed', outcome: 'cancelled', queuedLong },
          effects: [{ type: 'cancelConnect' }],
        };
      }
      if (phase !== 'recording') return null;
      return {
        session: { ...session, phase: 'draining', queuedLong },
        effects: [{ type: 'pill', state: 'processing' }, { type: 'drainCapture' }],
      };
    }

    case 'DRAINED':
      if (phase !== 'draining') return null;
      if (!event.ok) return toFailed(session, 'audio', { stopCapture: true });
      return { session: { ...session, phase: 'finalizing' }, effects: [{ type: 'sendStop' }] };

    case 'FINAL':
      if (phase === 'draining') {
        // The server finalized on its own (a timeout) before the drain, so the
        // end of the dictation may be missing: keep the text, but do not paste it.
        if (!event.hasText) return toFailed(session, 'server', { stopCapture: true });
        return {
          session: { ...session, phase: 'delivering' },
          effects: [{ type: 'stopCapture' }, { type: 'deliver', paste: false }],
        };
      }
      if (phase !== 'recording' && phase !== 'finalizing') return null;
      return {
        session: { ...session, phase: 'delivering' },
        effects: [
          // A server-side stop reaches here before any processing pill.
          ...(phase === 'recording' ? [{ type: 'pill', state: 'processing' } as const] : []),
          { type: 'stopCapture' },
          { type: 'deliver', paste: true },
        ],
      };

    case 'DELIVERED': {
      if (phase !== 'delivering' || session.outcome !== null) return null;
      const { delivery } = event;
      const terminal = terminalFor(delivery);
      const settled: RecordingSession<Queued> = {
        ...session,
        outcome: terminal === 'error' ? 'error' : 'delivered',
        terminal,
        delivery: delivery ?? null,
      };
      const pill: RecordingEffect<Queued> = { type: 'pill', state: terminal, ...(delivery ? { delivery } : {}) };
      return session.socketClosed ? toIdle(settled, [pill]) : { session: settled, effects: [pill] };
    }

    case 'FAIL':
      if (phase === 'delivering' || phase === 'failed') return null;
      return toFailed(session, event.cause, {
        stopCapture: phase === 'recording' || phase === 'draining',
        message: event.message,
      });

    case 'CLOSED':
      if (phase === 'failed') return toIdle(session);
      if (phase === 'delivering') {
        if (session.outcome !== null) return toIdle(session);
        return session.socketClosed ? null : { session: { ...session, socketClosed: true }, effects: [] };
      }
      // A close before any final means the dictation was lost.
      return toIdle({ ...session, outcome: 'error', terminal: 'error' }, [{ type: 'pill', state: 'error' }]);
  }
}

/** `strict` is for tests: it turns an ignored event into a thrown error. */
export function transition<Queued>(
  session: RecordingSession<Queued>,
  event: RecordingEvent<Queued>,
  { strict = false }: { strict?: boolean } = {},
): RecordingTransition<Queued> {
  const next = apply(session, event);
  if (next) return next;
  if (strict) throw new Error(`Recording event ignored: ${event.type} in ${session.phase}`);
  return { session, effects: [{ type: 'ignored', event: event.type, phase: session.phase }] };
}
