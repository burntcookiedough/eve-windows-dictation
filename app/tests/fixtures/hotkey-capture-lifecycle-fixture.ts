import { describe, expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { DEFAULT_SETTINGS } from '../../src/shared/types.js';
import { isCapturing, transition } from '../../src/main/services/recording-session';
import { recordingGlobals, sessionIn } from '../support/recording-shell';

type KeyboardEvent = {
  keycode: number;
  time?: number;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
};

type KeyboardListener = (event: KeyboardEvent) => void;

const listeners = new Set<KeyboardListener>();
const keyUpListeners = new Set<KeyboardListener>();
const powerMonitor = new EventEmitter();
const uIOhook = {
  on: mock((event: string, listener: KeyboardListener) => {
    (event === 'keyup' ? keyUpListeners : listeners).add(listener);
  }),
  off: mock((_event: string, listener: KeyboardListener) => {
    listeners.delete(listener);
  }),
  start: mock(() => undefined),
  stop: mock(() => undefined),
};

mock.module('electron', () => ({
  powerMonitor,
  app: {
    on: mock(() => undefined),
  },
}));

mock.module('uiohook-napi', () => ({
  uIOhook,
  UiohookKey: {
    Ctrl: 29,
    CtrlRight: 3613,
    Alt: 56,
    AltRight: 3640,
    Shift: 42,
    ShiftRight: 54,
    Meta: 3675,
    MetaRight: 3676,
    F17: 100,
  },
}));

let hotkeys = { hotkey: DEFAULT_SETTINGS.hotkey, longHotkey: DEFAULT_SETTINGS.longHotkey };
mock.module('../../src/main/services/settings.js', () => ({
  getSetting: (key: keyof typeof hotkeys) => hotkeys[key],
}));

// The hook clock. Key events carry its low 32 bits, like KBDLLHOOKSTRUCT.time.
let tickNow = 0;
mock.module('../../src/main/services/hook-tick.js', () => ({
  hookTickNow: () => tickNow,
}));

const logged: Array<[level: string, message: string, data?: Record<string, unknown>]> = [];
const record = (level: string) => (message: string, data?: Record<string, unknown>) => { logged.push([level, message, data]); };
mock.module('../../src/main/lib/logger.js', () => ({
  createLogger: () => ({
    trace: record('trace'),
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  }),
}));

const { cancelHotkeyCapture, resetKeyState, setupHotkeyService, startHotkeyCapture, unregisterHotkey } = await import('../../src/main/services/hotkey.js');

const keyEvent = (keycode: number, overrides: Partial<KeyboardEvent> = {}): KeyboardEvent => ({
  keycode,
  time: tickNow >>> 0,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...overrides,
});

test('a tap rejected during delivery cannot seed Long or release Quick', () => {
  let finalizing = true;
  const events: string[] = [];
  setupHotkeyService({
    onHoldStart: () => {
      events.push(finalizing ? 'busy' : 'quick');
      return !finalizing;
    },
    onHoldEnd: () => { events.push('release'); },
    onDoubleTap: () => { events.push('long'); return true; },
    onLongShortcut: () => { events.push('long shortcut'); return true; },
  });
  tickNow += 1;
  const down = (code: number) => listeners.forEach(listener => listener(keyEvent(code)));
  const up = (code: number) => keyUpListeners.forEach(listener => listener(keyEvent(code)));
  try {
    down(29);
    down(3675);
    down(100); // A non-modifier resolves the prefix while delivery is still busy.
    finalizing = false;
    down(3675); // Auto-repeat while the rejected press is still held.
    up(3675);
    up(29);
    down(29);
    down(3675);
    down(100);
    expect(events).toEqual(['busy', 'quick']);
  } finally {
    up(3675);
    up(29);
    unregisterHotkey();
    listeners.clear();
    keyUpListeners.clear();
  }
});

test.each(['lock-screen', 'suspend', 'unlock-screen', 'resume'])('%s keeps a rejected Quick press suppressed until release', event => {
  let finalizing = true;
  const events: string[] = [];
  setupHotkeyService({
    onHoldStart: () => {
      events.push(finalizing ? 'busy' : 'quick');
      return !finalizing;
    },
    onHoldEnd: () => { events.push('release'); },
    onDoubleTap: () => { events.push('long'); return true; },
    onLongShortcut: () => { events.push('long shortcut'); return true; },
  });
  tickNow += 1;
  const down = (code: number) => listeners.forEach(listener => listener(keyEvent(code)));
  const up = (code: number) => keyUpListeners.forEach(listener => listener(keyEvent(code)));
  try {
    down(29);
    down(3675);
    down(100); // Rejected while delivery is still busy.
    finalizing = false;
    powerMonitor.emit(event);
    tickNow += 1;
    down(29); // Auto-repeat of the still-held rejected press after the session reset.
    down(3675);
    down(100);
    expect(events).toEqual(['busy']);
    up(3675);
    up(29);
    down(29); // A fresh press after release starts normally.
    down(3675);
    down(100);
    expect(events).toEqual(['busy', 'quick']);
  } finally {
    up(3675);
    up(29);
    unregisterHotkey();
    listeners.clear();
    keyUpListeners.clear();
  }
});

type HotkeyCallbacks = Parameters<typeof setupHotkeyService>[0];

function dispatchProbe(callbacks: HotkeyCallbacks) {
  resetKeyState();
  tickNow = 999; // The hook starts one tick before the first key event.
  const clock = spyOn(Date, 'now').mockImplementation(() => tickNow);
  const timers = new Map<number, { at: number; fire: () => void }>();
  let nextTimer = 0;
  const schedule = spyOn(globalThis, 'setTimeout').mockImplementation((fire, delay = 0) => {
    const id = ++nextTimer;
    timers.set(id, { at: tickNow + delay, fire });
    return id as unknown as ReturnType<typeof setTimeout>;
  });
  const cancel = spyOn(globalThis, 'clearTimeout').mockImplementation(id => { timers.delete(Number(id)); });
  setupHotkeyService(callbacks);
  tickNow = 1000;
  return {
    down: (code: number, overrides?: Partial<KeyboardEvent>) => listeners.forEach(listener => listener(keyEvent(code, overrides))),
    up: (code: number, overrides?: Partial<KeyboardEvent>) => keyUpListeners.forEach(listener => listener(keyEvent(code, overrides))),
    advance: (ms: number) => {
      const end = tickNow + ms;
      for (const [id, timer] of timers) {
        if (timer.at > end) continue;
        tickNow = timer.at;
        timers.delete(id);
        timer.fire();
      }
      tickNow = end;
    },
    close: () => {
      unregisterHotkey();
      resetKeyState();
      schedule.mockRestore();
      cancel.mockRestore();
      clock.mockRestore();
      listeners.clear();
      keyUpListeners.clear();
      hotkeys = { hotkey: DEFAULT_SETTINGS.hotkey, longHotkey: DEFAULT_SETTINGS.longHotkey };
    },
  };
}

function recordDispatches() {
  const events: Array<[string, number, number?]> = [];
  const probe = dispatchProbe({
    onHoldStart: (_trace, tick) => { events.push(['quick', Date.now(), tick]); return true; },
    onHoldEnd: () => { events.push(['release', Date.now()]); },
    onDoubleTap: (_trace, tick) => { events.push(['double', Date.now(), tick]); return true; },
    onLongShortcut: (_trace, tick) => { events.push(['long', Date.now(), tick]); return true; },
  });
  return { ...probe, events };
}

test('a Quick chord keeps its setup destination when focus changes during chord grace', () => {
  const setup = {};
  let destination: object | null = setup;
  const dispatched: unknown[] = [];
  const probe = dispatchProbe({
    captureContext: () => destination,
    onHoldStart: (_trace, _tick, context) => { dispatched.push(context); return true; },
    onHoldEnd: () => {},
    onDoubleTap: () => true,
    onLongShortcut: () => true,
  });
  try {
    probe.down(29);
    probe.down(3675);
    destination = null;
    expect(dispatched).toEqual([]);
    probe.advance(14);
    expect(dispatched).toEqual([setup]);
    probe.advance(300);
    probe.up(3675);
    probe.up(29);
    probe.down(29);
    probe.down(3675);
    destination = setup;
    probe.advance(14);
    expect(dispatched).toEqual([setup, null]);
  } finally {
    probe.close();
  }
});

test('Ctrl+Win then Shift 9 ms later dispatches only Long, even after a Quick tap', () => {
  const p = recordDispatches();
  try {
    p.down(29);
    p.down(3675);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([['quick', 1000, 1000], ['release', 1000]]);
    p.events.length = 0;

    p.advance(100);
    p.down(29);
    p.down(3675);
    p.advance(9);
    p.down(42);
    p.up(42);
    p.up(3675);
    p.up(29);
    p.advance(100);
    expect(p.events).toEqual([['long', 1109, 1109]]);
  } finally {
    p.close();
  }
});

test('Ctrl+Win alone dispatches Quick after 14 ms with the original keydown tick', () => {
  const p = recordDispatches();
  try {
    p.down(29);
    p.down(3675);
    p.advance(13);
    expect(p.events).toEqual([]);
    p.advance(1);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([['quick', 1014, 1000], ['release', 1014]]);
  } finally {
    p.close();
  }
});

test('non-modifier keydown or release resolves an incomplete prefix immediately', () => {
  const p = recordDispatches();
  try {
    p.down(29);
    p.down(3675);
    p.advance(5);
    p.down(100);
    expect(p.events).toEqual([['quick', 1005, 1000]]);
    p.up(3675);
    p.up(29);
    p.advance(500);
    p.down(29);
    p.down(3675);
    p.advance(6);
    p.up(29);
    expect(p.events.slice(1)).toEqual([['release', 1005], ['quick', 1511, 1505]]);
    p.up(3675);
    p.advance(20);
    expect(p.events.slice(3)).toEqual([['release', 1511]]);
  } finally {
    p.close();
  }
});

test('custom hotkeys defer a modifier prefix and dispatch a non-overlapping Quick immediately', () => {
  const p = recordDispatches();
  try {
    hotkeys = {
      hotkey: { ...DEFAULT_SETTINGS.hotkey, ctrlKey: false, altKey: true },
      longHotkey: { ...DEFAULT_SETTINGS.longHotkey, keycode: 100, ctrlKey: false, altKey: true, shiftKey: false, metaKey: true },
    };
    p.down(56);
    p.down(3676);
    p.advance(9);
    p.down(100);
    expect(p.events).toEqual([['long', 1009, 1009]]);
    p.up(100);
    p.up(3676);
    p.up(56);
    resetKeyState();
    hotkeys.longHotkey = DEFAULT_SETTINGS.longHotkey;
    p.down(56);
    p.down(3676);
    expect(p.events.at(-1)).toEqual(['quick', 1009, 1009]);
  } finally {
    p.close();
  }
});

test('reset and hook shutdown discard pending Quick callbacks', () => {
  const p = recordDispatches();
  const powerEvents = ['lock-screen', 'suspend', 'unlock-screen', 'resume'];
  try {
    expect(powerEvents.map(event => powerMonitor.listenerCount(event))).toEqual([1, 1, 1, 1]);
    p.down(29);
    p.down(3675);
    resetKeyState();
    p.advance(20);
    const startCalls = uIOhook.start.mock.calls.length;
    const stopCalls = uIOhook.stop.mock.calls.length;
    powerMonitor.emit('resume');
    powerMonitor.emit('unlock-screen');
    expect(uIOhook.start).toHaveBeenCalledTimes(startCalls);
    expect(uIOhook.stop).toHaveBeenCalledTimes(stopCalls);
    expect(powerEvents.map(event => powerMonitor.listenerCount(event))).toEqual([1, 1, 1, 1]);
    p.advance(1);
    p.down(29);
    p.down(3675);
    unregisterHotkey();
    expect(powerEvents.map(event => powerMonitor.listenerCount(event))).toEqual([0, 0, 0, 0]);
    p.advance(20);
    expect(p.events).toEqual([]);
  } finally {
    p.close();
  }
});

test.each(['unlock-screen', 'resume'])('%s clears a missed modifier release despite stale Shift flags', event => {
  const p = recordDispatches();
  const stuck = { shiftKey: true }; // libuiohook never saw the release, so its mask stays set.
  try {
    p.down(42); // Shift down, with no key-up before the session changes.
    powerMonitor.emit(event);
    p.advance(1);
    p.down(29, stuck);
    p.down(3675, stuck);
    p.advance(14);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([['quick', 1015, 1001], ['release', 1015]]);
  } finally {
    p.close();
  }
});

test.each(['lock-screen', 'suspend', 'unlock-screen', 'resume'])('%s discards pending Quick and ends an accepted hold once', event => {
  const p = recordDispatches();
  try {
    p.down(29);
    p.down(3675);
    powerMonitor.emit(event);
    p.advance(20);
    expect(p.events).toEqual([]);

    p.advance(2001);
    p.down(29);
    p.down(3675);
    p.advance(14);
    powerMonitor.emit(event);
    powerMonitor.emit(event);
    expect(p.events).toEqual([['quick', 3035, 3021], ['release', 3035]]);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([['quick', 3035, 3021], ['release', 3035]]);
  } finally {
    p.close();
  }
});

test('key-downs queued before an unlock cannot turn Quick into Long or resolve it early', () => {
  const p = recordDispatches();
  try {
    p.advance(100);
    const boundary = tickNow;
    powerMonitor.emit('unlock-screen');
    p.advance(5);
    p.down(42, { time: boundary }); // Same tick as the unlock.
    p.down(42, { time: boundary - 16 });
    p.advance(11);
    p.down(29);
    p.down(3675);
    expect(p.events).toEqual([]);
    p.advance(9);
    p.down(42); // A fresh Shift inside chord grace still selects Long.
    expect(p.events).toEqual([['long', boundary + 25, boundary + 25]]);

    p.up(42);
    p.up(3675);
    p.up(29);
    p.events.length = 0;
    p.advance(500);
    const pressed = tickNow;
    p.down(29);
    p.down(3675);
    p.down(100, { time: boundary }); // A queued key must not resolve the pending Quick.
    p.down(42, { time: boundary });
    expect(p.events).toEqual([]);
    p.advance(14);
    expect(p.events).toEqual([['quick', pressed + 14, pressed]]);
  } finally {
    p.close();
  }
});

test('the release of a modifier held across an unlock still applies', () => {
  const p = recordDispatches();
  try {
    p.down(42);
    p.advance(10);
    powerMonitor.emit('unlock-screen');
    p.advance(10);
    p.down(29);
    p.down(3675);
    expect(p.events).toEqual([]);
    p.up(42);
    expect(p.events).toEqual([['quick', 1020, 1020]]);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([['quick', 1020, 1020], ['release', 1020]]);
  } finally {
    p.close();
  }
});

test('a stuck libuiohook Shift flag changes neither the gesture nor a captured hotkey', async () => {
  const p = recordDispatches();
  const stuck = { shiftKey: true };
  try {
    powerMonitor.emit('unlock-screen');
    p.advance(1);
    p.down(29, stuck);
    p.down(3675, stuck);
    p.advance(14);
    p.up(3675, stuck);
    p.up(29, stuck);
    expect(p.events).toEqual([['quick', 1015, 1001], ['release', 1015]]);

    const capture = startHotkeyCapture();
    p.down(29, stuck);
    p.down(100, stuck);
    expect(listeners.size).toBe(1);
    await expect(capture).resolves.toEqual({
      hotkey: { keycode: 100, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
      displayName: 'Ctrl+F17',
    });
  } finally {
    p.close();
  }
});

test('a release lost on one side does not strand the other side', () => {
  const p = recordDispatches();
  try {
    p.down(29); // Left Ctrl; its release happens on the secure desktop.
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    p.advance(1);
    p.down(3613);
    p.down(3675);
    p.advance(14);
    p.up(3675);
    p.up(3613);
    expect(p.events).toEqual([['quick', 1015, 1001], ['release', 1015]]);
  } finally {
    p.close();
  }
});

test('releasing one Ctrl keeps the other Ctrl held', () => {
  const p = recordDispatches();
  try {
    p.down(29);
    p.down(3613);
    p.up(29);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1014, 1000]]);
  } finally {
    p.close();
  }
});

test('Win+L does not leave Win held after unlock', () => {
  const p = recordDispatches();
  try {
    p.down(3675); // The release never reaches the hook.
    powerMonitor.emit('lock-screen');
    p.advance(100);
    powerMonitor.emit('unlock-screen');
    p.advance(1);
    p.down(29);
    p.advance(20);
    expect(p.events).toEqual([]);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1135, 1121]]);
  } finally {
    p.close();
  }
});

test.each([['unlock-screen', 'resume'], ['resume', 'unlock-screen']])('a %s then %s pair keeps a pending Quick', (first, second) => {
  const p = recordDispatches();
  try {
    powerMonitor.emit(first);
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(5);
    powerMonitor.emit(second);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1015, 1001]]);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([['quick', 1015, 1001], ['release', 1020]]);
  } finally {
    p.close();
  }
});

test('an unlock long after resume resets keys again', () => {
  const p = recordDispatches();
  try {
    powerMonitor.emit('resume'); // To the lock screen, with no lock-screen event.
    p.advance(1);
    p.down(42);
    p.advance(60_000);
    const unlocked = tickNow;
    powerMonitor.emit('unlock-screen');
    p.down(42, { time: unlocked - 16 });
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', unlocked + 15, unlocked + 1]]);
  } finally {
    p.close();
  }
});

test('capture sees a held modifier when its listener runs before the service listener', async () => {
  const capture = startHotkeyCapture();
  const p = recordDispatches();
  try {
    p.down(29);
    p.down(100);
    expect(listeners.size).toBe(1);
    await expect(capture).resolves.toMatchObject({ displayName: 'Ctrl+F17' });
  } finally {
    cancelHotkeyCapture();
    p.close();
  }
});

test('a modifier held through capture still counts for the new binding', async () => {
  const p = recordDispatches();
  try {
    const capture = startHotkeyCapture();
    p.down(29);
    p.down(100);
    expect(listeners.size).toBe(1);
    hotkeys = { ...hotkeys, hotkey: (await capture).hotkey };
    p.up(100);
    p.down(100); // Ctrl was never released.
    expect(p.events).toEqual([['quick', 1000, 1000]]);
  } finally {
    p.close();
  }
});

test('capture ignores a key-down queued before an unlock', async () => {
  const p = recordDispatches();
  try {
    p.advance(100);
    powerMonitor.emit('unlock-screen');
    const capture = startHotkeyCapture();
    p.down(100, { time: tickNow });
    expect(listeners.size).toBe(2);
    p.advance(1);
    p.down(29);
    p.down(100);
    expect(listeners.size).toBe(1);
    await expect(capture).resolves.toMatchObject({ displayName: 'Ctrl+F17' });
  } finally {
    cancelHotkeyCapture();
    p.close();
  }
});

test('stopping the hook drops the recovery boundary for later captures', async () => {
  const p = recordDispatches();
  try {
    powerMonitor.emit('lock-screen');
    unregisterHotkey();
    const capture = startHotkeyCapture();
    p.down(100); // Same tick as the old boundary.
    expect(listeners.size).toBe(1);
    await expect(capture).resolves.toMatchObject({ displayName: 'F17' });
  } finally {
    cancelHotkeyCapture();
    p.close();
  }
});

test('recovery logs name the boundary and no typed keys', () => {
  const p = recordDispatches();
  const letters = [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 30, 31, 32, 33, 34, 35, 36, 37, 38, 44];
  const type = (codes: number[]) => codes.forEach(code => { p.down(code); p.up(code); });
  try {
    logged.length = 0;
    type(letters.slice(0, 10));
    powerMonitor.emit('lock-screen');
    p.advance(100);
    powerMonitor.emit('unlock-screen');
    powerMonitor.emit('resume');
    p.advance(1);
    type(letters.slice(10));
    p.down(29);
    p.down(3675);
    p.advance(14);
    p.up(3675);
    p.up(29);
    expect(logged).toEqual([
      ['info', 'Hotkey recovery', { boundary: 'interruption' }],
      ['info', 'Hotkey recovery', { boundary: 'wake' }],
      ['info', 'Hotkey recovery', { boundary: 'companion' }],
      ['debug', 'Hotkey hold start', { keycode: 3675 }],
      ['debug', 'Hotkey hold end', { keycode: 29 }],
    ]);
  } finally {
    p.close();
  }
});

function recordingProbe(holdToTalk: boolean) {
  const source = ts.createSourceFile('index.ts', readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const functions = source.statements.filter(ts.isFunctionDeclaration);
  const toggle = functions.find(node => node.name?.text === 'toggleLongRecording')!;
  const start = functions.find(node => node.name?.text === 'startApplication')!;
  const register = start.body!.statements.find(node => node.getText(source).startsWith('setupHotkeyService('))!;
  const script = ts.transpileModule([toggle, register].map(node => node.getText(source)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const events: string[] = [];
  let callbacks!: HotkeyCallbacks;
  const state = {
    ...recordingGlobals(),
    setupHotkeyService: (value: HotkeyCallbacks) => { callbacks = value; },
    setupDictationTarget: () => null,
    resolveDictationTarget: (practice: unknown) => (practice === false ? undefined : practice ?? null),
    getSetting: () => holdToTalk,
    startRecording: (_source: string, mode: 'quick' | 'long') => {
      events.push(`start ${mode}`);
      state.session = sessionIn('recording', { mode });
    },
    stopRecording: () => {
      events.push(`stop ${state.session.mode}`);
      state.session = transition(state.session, { type: 'STOP', sessionId: state.session.sessionId }).session;
    },
    queueLongRecordingAfterStop: () => { events.push('queue long'); },
    showRecordingBusy: () => { events.push('busy'); },
    log: { info: () => {} },
  };
  runInNewContext(script, state);
  return { ...dispatchProbe(callbacks), events, state };
}

test.each(['quick', 'long'])('power transitions keep an active %s toggle recording running', mode => {
  const p = recordingProbe(mode === 'long');
  const press = () => {
    p.down(29);
    if (mode === 'long') p.down(42);
    p.down(3675);
    p.advance(14);
  };
  try {
    press();
    expect(p.events).toEqual([`start ${mode}`]);
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('suspend');
    powerMonitor.emit('resume');
    powerMonitor.emit('unlock-screen');
    p.advance(1);
    p.up(3675);
    if (mode === 'long') p.up(42);
    p.up(29);
    expect(isCapturing(p.state.session)).toBe(true);
    expect(p.events).toEqual([`start ${mode}`]);

    press();
    expect(p.events).toEqual([`start ${mode}`, `stop ${mode}`]);
  } finally {
    p.close();
  }
});

test.each([true, false])('Shift-last Long starts and stops once with holdToTalk=%p', holdToTalk => {
  const p = recordingProbe(holdToTalk);
  const long = () => {
    p.down(29);
    p.down(3675);
    p.advance(9);
    p.down(42);
    p.up(42);
    p.up(3675);
    p.up(29);
    p.advance(20);
  };
  try {
    long();
    long();
    long(); // A gesture during finalization is rejected.
    expect(p.events).toEqual(['start long', 'stop long', 'busy']);
    expect(p.state.session.queuedLong).toBeNull();
  } finally {
    p.close();
  }
});

test('toggle-mode Quick keeps recording on release and stops on the next Quick gesture', () => {
  const p = recordingProbe(false);
  try {
    p.down(29);
    p.down(3675);
    p.advance(300);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual(['start quick']);
    p.down(29);
    p.down(3675);
    p.advance(14);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual(['start quick', 'stop quick']);
    expect(p.state.session.queuedLong).toBeNull();
  } finally {
    p.close();
  }
});

test('each hotkey callback receives the hook timestamp of its own keydown', () => {
  const ticks: Array<[callback: string, keydownTick: number]> = [];
  resetKeyState();
  const wrap = 2 ** 32;
  tickNow = wrap - 1296;
  setupHotkeyService({
    onHoldStart: (_hotkeyAt, keydownTick) => { ticks.push(['quick', keydownTick]); return true; },
    onHoldEnd: () => {},
    onDoubleTap: (_hotkeyAt, keydownTick) => { ticks.push(['double', keydownTick]); return true; },
    onLongShortcut: (_hotkeyAt, keydownTick) => { ticks.push(['long', keydownTick]); return true; },
  });
  // KBDLLHOOKSTRUCT.time is a 32-bit GetTickCount value, so it wraps while Eve runs.
  const down = (code: number, tick: number) => {
    tickNow = tick;
    listeners.forEach(listener => listener(keyEvent(code)));
  };
  const up = (code: number) => keyUpListeners.forEach(listener => listener(keyEvent(code)));
  let nowMs = 1000;
  const clock = spyOn(Date, 'now').mockImplementation(() => nowMs);
  try {
    down(29, wrap - 296);
    down(3675, wrap - 295);
    nowMs += 30;
    up(3675);
    up(29);

    nowMs += 70;
    down(29, wrap + 100);
    down(3675, wrap + 101);
    nowMs += 30;
    up(3675);
    up(29);

    nowMs += 70;
    down(29, wrap + 200);
    down(42, wrap + 201);
    down(3675, wrap + 202);
    expect(ticks).toEqual([
      ['quick', 4294967001],
      ['double', 101],
      ['long', 202],
    ]);
  } finally {
    up(3675);
    up(42);
    up(29);
    clock.mockRestore();
    resetKeyState();
    unregisterHotkey();
    listeners.clear();
    keyUpListeners.clear();
  }
});

describe('hotkey capture lifecycle', () => {  test('cancellation settles the pending invocation and detaches its listener', async () => {
    const pending = startHotkeyCapture();

    cancelHotkeyCapture();

    await expect(pending).rejects.toMatchObject({
      message: 'Hotkey capture cancelled',
    });
    expect(listeners.size).toBe(0);
  });

  test('replacement settles the old invocation and ignores its stale callback', async () => {
    const first = startHotkeyCapture();
    const staleListener = [...listeners][0];
    expect(staleListener).toBeDefined();

    const second = startHotkeyCapture();
    const currentListener = [...listeners][0];
    expect(currentListener).toBeDefined();
    expect(currentListener).not.toBe(staleListener);

    await expect(first).rejects.toMatchObject({
      message: 'Hotkey capture replaced',
    });

    staleListener?.(keyEvent(100));
    expect(listeners).toContain(currentListener);

    currentListener?.(keyEvent(100));
    expect(listeners.size).toBe(0); // Fail here rather than await a capture that never settles.
    await expect(second).resolves.toMatchObject({
      hotkey: {
        keycode: 100,
      },
    });
    expect(listeners.size).toBe(0);
  });
});
