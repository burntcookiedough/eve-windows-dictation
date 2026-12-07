import { describe, expect, test } from 'bun:test';
import {
  idleSession,
  isBusy,
  isCapturing,
  transition,
  type RecordingEffect,
  type RecordingEvent,
  type RecordingPhase,
  type RecordingSession,
} from '../src/main/services/recording-session';
import type { RecordingDelivery } from '../src/shared/types';

type Queued = { readonly label: string };
type Session = RecordingSession<Queued>;
type Event = RecordingEvent<Queued>;

const ID = 7;
const queued: Queued = { label: 'next Long' };
const start: Event = { type: 'START', sessionId: ID, source: 'normal', mode: 'quick' };
const ready: Event = { type: 'READY', sessionId: ID };
const stop: Event = { type: 'STOP', sessionId: ID };
const queueLong: Event = { type: 'QUEUE_LONG', sessionId: ID, queued };
const drained: Event = { type: 'DRAINED', sessionId: ID, ok: true };
const drainFailed: Event = { type: 'DRAINED', sessionId: ID, ok: false };
const final: Event = { type: 'FINAL', sessionId: ID, hasText: true };
const emptyFinal: Event = { type: 'FINAL', sessionId: ID, hasText: false };
const delivered = (delivery?: RecordingDelivery): Event => ({ type: 'DELIVERED', sessionId: ID, delivery });
const fail = (cause: 'connect' | 'audio' | 'server' = 'server'): Event => ({ type: 'FAIL', sessionId: ID, cause });
const closed: Event = { type: 'CLOSED', sessionId: ID };
const quit: Event = { type: 'QUIT' };

/** Applies events in order and returns the final session with every effect raised. */
function run(events: Event[], from: Session = idleSession<Queued>()) {
  let session = from;
  const effects: RecordingEffect<Queued>[] = [];
  for (const event of events) {
    const step = transition(session, event);
    session = step.session;
    effects.push(...step.effects);
  }
  return { session, effects, types: effects.map(effect => effect.type) };
}

const count = (types: string[], type: string) => types.filter(entry => entry === type).length;

const reach: Record<RecordingPhase, Event[]> = {
  idle: [],
  starting: [start],
  recording: [start, ready],
  draining: [start, ready, stop],
  finalizing: [start, ready, stop, drained],
  delivering: [start, ready, stop, drained, final],
  failed: [start, ready, fail()],
  quitting: [quit],
};
const at = (phase: RecordingPhase) => run(reach[phase]).session;

const stopCapture = { type: 'stopCapture' } as const;
const errorPill = { type: 'pill', state: 'error' } as const;
const processingPill = { type: 'pill', state: 'processing' } as const;
const abort = (cause: 'connect' | 'audio' | 'server') => ({ type: 'abort', cause }) as const;
const idleEffects = (terminal: 'success' | 'notice' | 'error' | null) =>
  [stopCapture, { type: 'publishIdle' }, { type: 'scheduleDismiss', terminal }] as const;
const closedEarly = [errorPill, ...idleEffects('error')];

const events = {
  START: start,
  READY: ready,
  STOP: stop,
  QUEUE_LONG: queueLong,
  'DRAINED ok': drained,
  'DRAINED failed': drainFailed,
  FINAL: final,
  'FINAL empty': emptyFinal,
  DELIVERED: delivered('pasted'),
  FAIL: fail(),
  CLOSED: closed,
  QUIT: quit,
} satisfies Record<string, Event>;

type Cell = [next: RecordingPhase, effects: readonly object[]];
const quits: Cell = ['quitting', []];
const deliver = (paste: boolean) => ({ type: 'deliver', paste }) as const;
const deliversFromRecording: Cell = ['delivering', [processingPill, stopCapture, deliver(true)]];
const deliversFromFinalizing: Cell = ['delivering', [stopCapture, deliver(true)]];
// Every (phase, event) pair that is not listed here must be ignored.
const table: Record<RecordingPhase, Partial<Record<keyof typeof events, Cell>>> = {
  idle: { START: ['starting', []], QUIT: quits },
  starting: {
    READY: ['recording', [{ type: 'startCapture' }]],
    STOP: ['failed', [{ type: 'cancelConnect' }]],
    QUEUE_LONG: ['failed', [{ type: 'cancelConnect' }]],
    FAIL: ['failed', [errorPill, abort('server')]],
    CLOSED: ['idle', closedEarly],
    QUIT: quits,
  },
  recording: {
    STOP: ['draining', [processingPill, { type: 'drainCapture' }]],
    QUEUE_LONG: ['draining', [processingPill, { type: 'drainCapture' }]],
    FINAL: deliversFromRecording,
    'FINAL empty': deliversFromRecording,
    FAIL: ['failed', [errorPill, stopCapture, abort('server')]],
    CLOSED: ['idle', closedEarly],
    QUIT: quits,
  },
  draining: {
    'DRAINED ok': ['finalizing', [{ type: 'sendStop' }]],
    'DRAINED failed': ['failed', [errorPill, stopCapture, abort('audio')]],
    FINAL: ['delivering', [stopCapture, deliver(false)]],
    'FINAL empty': ['failed', [errorPill, stopCapture, abort('server')]],
    FAIL: ['failed', [errorPill, stopCapture, abort('server')]],
    CLOSED: ['idle', closedEarly],
    QUIT: quits,
  },
  finalizing: {
    FINAL: deliversFromFinalizing,
    'FINAL empty': deliversFromFinalizing,
    FAIL: ['failed', [errorPill, abort('server')]],
    CLOSED: ['idle', closedEarly],
    QUIT: quits,
  },
  delivering: {
    DELIVERED: ['delivering', [{ type: 'pill', state: 'success', delivery: 'pasted' }]],
    CLOSED: ['delivering', []],
    QUIT: quits,
  },
  failed: { CLOSED: ['idle', idleEffects('error')], QUIT: quits },
  quitting: {},
};

describe('T1 transition table', () => {
  for (const phase of Object.keys(table) as RecordingPhase[]) {
    for (const name of Object.keys(events) as (keyof typeof events)[]) {
      const cell = table[phase][name];
      test(`${phase} + ${name} → ${cell?.[0] ?? 'ignored'}`, () => {
        const session = at(phase);
        const event = events[name];
        if (cell) {
          const step = transition(session, event, { strict: true });
          expect(step.session.phase).toBe(cell[0]);
          expect(step.effects).toEqual(cell[1] as RecordingEffect<Queued>[]);
        } else {
          const step = transition(session, event);
          expect(step.session).toBe(session);
          expect(step.effects).toEqual([{ type: 'ignored', event: event.type, phase }]);
          expect(() => transition(session, event, { strict: true })).toThrow(`${event.type} in ${phase}`);
        }
      });
    }
  }

  test('only starting and recording capture; every later phase is busy', () => {
    const phases = Object.keys(table) as RecordingPhase[];
    expect(phases.filter(phase => isCapturing(at(phase)))).toEqual(['starting', 'recording']);
    expect(phases.filter(phase => isBusy(at(phase)))).toEqual(['draining', 'finalizing', 'delivering', 'failed', 'quitting']);
  });

  test('START binds the source and mode and clears the last session', () => {
    const finished = run([start, ready, fail('audio'), closed]).session;
    const next = transition(finished, { type: 'START', sessionId: ID + 1, source: 'setup', mode: 'long' }).session;
    expect(next).toEqual({
      ...idleSession<Queued>(), phase: 'starting', sessionId: ID + 1, source: 'setup', mode: 'long',
    });
  });
});

test('T2 a stop during connect cancels quietly without capture or a stop frame', () => {
  const { session, types, effects } = run([start, stop, ready, closed]);
  expect(count(types, 'cancelConnect')).toBe(1);
  expect(types).not.toContain('startCapture');
  expect(types).not.toContain('sendStop');
  expect(types).not.toContain('pill');
  expect(session).toMatchObject({ phase: 'idle', outcome: 'cancelled', terminal: null });
  expect(effects).toContainEqual({ type: 'scheduleDismiss', terminal: null });
});

test('T3a quit while finalizing delivers nothing and drops the queued Long', () => {
  const { session, types } = run([start, ready, queueLong, drained, quit, final, closed]);
  expect(types).not.toContain('deliver');
  expect(types).not.toContain('startQueuedLong');
  expect(session).toMatchObject({ phase: 'quitting', queuedLong: null });

  // Quitting absorbs the close even if a Long were still queued.
  const absorbed = run([closed], { ...at('failed'), phase: 'quitting', queuedLong: queued });
  expect(absorbed.types).toEqual(['ignored']);
});

test('T3b a repeated stop while finalizing sends one stop frame', () => {
  expect(count(run([start, ready, stop, drained, stop, stop]).types, 'sendStop')).toBe(1);
});

test('T4 a double stop drains once and sends one stop frame', () => {
  const { types } = run([start, ready, stop, stop, drained]);
  expect(count(types, 'drainCapture')).toBe(1);
  expect(count(types, 'sendStop')).toBe(1);
});

test.each(['starting', 'recording'] as const)('T5 a disconnect while %s is an error with no delivery', phase => {
  const { session, types, effects } = run([closed], at(phase));
  expect(session).toMatchObject({ phase: 'idle', outcome: 'error', terminal: 'error' });
  expect(types).not.toContain('deliver');
  expect(effects).toContainEqual({ type: 'scheduleDismiss', terminal: 'error' });
});

test('T6 a final is delivered exactly once', () => {
  expect(count(run([start, ready, stop, drained, final, final, delivered(), closed, final]).types, 'deliver')).toBe(1);
});

describe('T7 a server final before the drain completes', () => {
  test('is saved once without a paste and ends with a notice', () => {
    const { session, effects } = run([start, ready, stop, final, drained, delivered('saved_not_pasted'), closed]);
    expect(effects.filter(effect => effect.type === 'deliver')).toEqual([deliver(false)]);
    expect(effects.map(effect => effect.type)).not.toContain('sendStop');
    expect(effects).not.toContainEqual(errorPill);
    expect(session).toMatchObject({ phase: 'idle', outcome: 'delivered', terminal: 'notice' });
  });

  test('with no text still fails the session', () => {
    const { session, effects, types } = run([emptyFinal], at('draining'));
    expect(session).toMatchObject({ phase: 'failed', outcome: 'error' });
    expect(effects).toContainEqual(errorPill);
    expect(types).toContain('abort');
    expect(types).not.toContain('deliver');
  });

  test('any final with text before the close or quit is delivered exactly once', () => {
    const alphabet = { STOP: stop, DRAINED: drained, FINAL: final, CLOSED: closed, QUIT: quit };
    const names = Object.keys(alphabet) as (keyof typeof alphabet)[];
    let orders: (keyof typeof alphabet)[][] = [[]];
    let checked = 0;
    for (let length = 1; length <= 5; length++) {
      orders = orders.flatMap(order => names.map(name => [...order, name]));
      for (const order of orders) {
        const { effects } = run([start, ready, ...order.map(name => alphabet[name])]);
        const ends = [order.indexOf('CLOSED'), order.indexOf('QUIT')].filter(index => index >= 0);
        const firstFinal = order.indexOf('FINAL');
        const expected = firstFinal >= 0 && ends.every(end => firstFinal < end) ? 1 : 0;
        const delivers = effects.filter(effect => effect.type === 'deliver');
        expect({ order, delivers: delivers.length }).toEqual({ order, delivers: expected });
        if (expected) {
          // Only a final that beat the drain is held back from pasting.
          const before = order.slice(0, firstFinal);
          const drainPending = before.includes('STOP') && before.lastIndexOf('DRAINED') < before.indexOf('STOP');
          expect({ order, paste: delivers[0]!.paste }).toEqual({ order, paste: !drainPending });
        }
        checked++;
      }
    }
    expect(checked).toBe(3905);
  });
});

test('T8 events from an earlier session are ignored', () => {
  for (const phase of ['starting', 'recording', 'draining', 'finalizing', 'delivering', 'failed'] as const) {
    const session = at(phase);
    for (const event of Object.values(events)) {
      if (event.type === 'START' || event.type === 'QUIT') continue;
      const step = transition(session, { ...event, sessionId: ID - 1 });
      expect(step.session).toBe(session);
      expect(step.effects).toEqual([{ type: 'ignored', event: event.type, phase }]);
    }
  }
});

describe('T9 queued Long', () => {
  test('starts once, after delivery', () => {
    const { types, effects } = run([start, ready, queueLong, drained, final, delivered(), closed, closed]);
    expect(count(types, 'startQueuedLong')).toBe(1);
    expect(types.indexOf('startQueuedLong')).toBeGreaterThan(types.indexOf('deliver'));
    expect(effects.at(-2)).toEqual({ type: 'startQueuedLong', queued });
  });

  test('still starts once when the drain fails', () => {
    expect(count(run([start, ready, queueLong, drainFailed, closed]).types, 'startQueuedLong')).toBe(1);
  });

  test('starts after a Long queued during connect', () => {
    expect(count(run([start, queueLong, closed]).types, 'startQueuedLong')).toBe(1);
  });

  test('is dropped by quit before the close', () => {
    expect(run([start, ready, queueLong, quit, closed]).types).not.toContain('startQueuedLong');
  });
});

test.each([
  ['failed', 'error', 'error'],
  ['history_failed', 'error', 'error'],
  ['copied_not_pasted', 'delivered', 'notice'],
  ['saved_not_pasted', 'delivered', 'notice'],
  ['paste_skipped', 'delivered', 'notice'],
  ['admin_copied', 'delivered', 'notice'],
  ['admin_saved', 'delivered', 'notice'],
  ['pasted', 'delivered', 'success'],
  [undefined, 'delivered', 'success'],
] as const)('T12 delivery %s ends as %s with a %s pill and dismiss', (delivery, outcome, terminal) => {
  const { session, effects } = run([delivered(delivery), closed], at('delivering'));
  expect(session).toMatchObject({ outcome, terminal, delivery: delivery ?? null });
  expect(effects[0]).toEqual(delivery ? { type: 'pill', state: terminal, delivery } : { type: 'pill', state: terminal });
  expect(effects).toContainEqual({ type: 'scheduleDismiss', terminal });
});

test('T13 a close before delivery settles keeps the session busy until it does', () => {
  const closing = run([queueLong], at('recording'));
  const waiting = run([drained, final, closed, { ...start, sessionId: ID + 1 }], closing.session);
  expect(waiting.session).toMatchObject({ phase: 'delivering', socketClosed: true });
  expect(isBusy(waiting.session)).toBeTrue();
  expect(waiting.types).not.toContain('startQueuedLong');
  expect(run([delivered()], waiting.session).types).toContain('startQueuedLong');

  const settled = run([drained, final, delivered(), { ...start, sessionId: ID + 1 }], closing.session);
  expect(settled.session.phase).toBe('delivering');
  expect(isBusy(settled.session)).toBeTrue();
  expect(settled.types).not.toContain('startQueuedLong');
  expect(run([closed], settled.session).types).toContain('startQueuedLong');
});

test('a second delivery report cannot change a settled outcome', () => {
  const { session, effects } = run([delivered('history_failed'), delivered('pasted')], at('delivering'));
  expect(session.terminal).toBe('error');
  expect(count(effects.map(effect => effect.type), 'pill')).toBe(1);
});

test('T14 late events cannot change a failed session', () => {
  const { session, types } = run([ready, final, delivered()], at('failed'));
  expect(session).toMatchObject({ phase: 'failed', outcome: 'error', terminal: 'error' });
  expect(types).not.toContain('startCapture');
  expect(types).not.toContain('deliver');
});

test.each(['recording', 'draining'] as const)('T15 an audio failure while %s stops capture and aborts', phase => {
  const { session, effects, types } = run([{ ...fail('audio'), message: 'Synthetic mic failure' } as Event], at(phase));
  expect(session.audioFailed).toBeTrue();
  expect(types).toContain('stopCapture');
  expect(effects).toContainEqual({ type: 'abort', cause: 'audio', message: 'Synthetic mic failure' });
});

test.each([
  ['stop during connect', [start, stop]],
  ['connect failure', [start, fail('connect')]],
  ['audio failure', [start, ready, fail('audio')]],
  ['failed drain', [start, ready, stop, drainFailed]],
  ['empty final before drain', [start, ready, stop, emptyFinal]],
] as const)('T21 failed after %s is busy until the socket closes', (_label, path) => {
  const { session } = run([...path]);
  expect(session.phase).toBe('failed');
  expect(isBusy(session)).toBeTrue();
  expect(isCapturing(session)).toBeFalse();
  const next: Event = { ...start, sessionId: ID + 1 };
  expect(transition(session, next).effects).toEqual([{ type: 'ignored', event: 'START', phase: 'failed' }]);
  expect(transition(run([closed], session).session, next).session.phase).toBe('starting');
});

describe('T22 the terminal pill survives both close orders', () => {
  const notice = { type: 'pill', state: 'notice', delivery: 'copied_not_pasted' } as const;

  test('close first', () => {
    const { effects } = run([closed, delivered('copied_not_pasted')], at('delivering'));
    expect(effects).toEqual([notice, ...idleEffects('notice')]);
  });

  test('delivery first', () => {
    const first = run([delivered('copied_not_pasted')], at('delivering'));
    expect(first.effects).toEqual([notice]);
    expect(run([closed], first.session).effects).toEqual([...idleEffects('notice')]);
  });
});
