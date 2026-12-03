import { describe, expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { DEFAULT_SETTINGS } from '../../src/shared/types.js';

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

const MODIFIER_MASK = {
  Ctrl: 1 << 0,
  CtrlRight: 1 << 1,
  Alt: 1 << 2,
  AltRight: 1 << 3,
  Shift: 1 << 4,
  ShiftRight: 1 << 5,
  Meta: 1 << 6,
  MetaRight: 1 << 7,
} as const;

type ModifierSample = { mask: number; tick: number } | null;
let sampleModifiers: () => Promise<ModifierSample> = async () => ({
  mask: 0,
  tick: Math.round(os.uptime() * 1000) + 1,
});
mock.module('../../src/main/services/paste-helper.js', () => ({
  MODIFIER_MASK,
  pasteHelper: {
    modifierState: () => sampleModifiers(),
  },
}));

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const { cancelHotkeyCapture, resetKeyState, setupHotkeyService, startHotkeyCapture, unregisterHotkey } = await import('../../src/main/services/hotkey.js');

const keyEvent = (keycode: number): KeyboardEvent => ({
  keycode,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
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

test.each(['lock-screen', 'suspend', 'unlock-screen', 'resume'])('%s keeps a rejected Quick press suppressed until release', async event => {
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
  const down = (code: number) => listeners.forEach(listener => listener(keyEvent(code)));
  const up = (code: number) => keyUpListeners.forEach(listener => listener(keyEvent(code)));
  try {
    down(29);
    down(3675);
    down(100); // Rejected while delivery is still busy.
    finalizing = false;
    powerMonitor.emit(event);
    await flushMicrotasks();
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

function dispatchProbe(callbacks: HotkeyCallbacks, startTime = 1000) {
  resetKeyState();
  let now = startTime;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const uptime = spyOn(os, 'uptime').mockImplementation(() => now / 1000);
  let hookModifiers: Partial<Pick<KeyboardEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>> = {};
  const timers = new Map<number, { at: number; fire: () => void }>();
  let nextTimer = 0;
  const schedule = spyOn(globalThis, 'setTimeout').mockImplementation((fire, delay = 0) => {
    const id = ++nextTimer;
    timers.set(id, { at: now + delay, fire });
    return id as unknown as ReturnType<typeof setTimeout>;
  });
  const cancel = spyOn(globalThis, 'clearTimeout').mockImplementation(id => { timers.delete(Number(id)); });
  setupHotkeyService(callbacks);
  return {
    setHookModifiers: (value: Partial<Pick<KeyboardEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>>) => {
      hookModifiers = value;
    },
    down: (code: number, time = now >>> 0) => listeners.forEach(listener => listener({ ...keyEvent(code), ...hookModifiers, time })),
    up: (code: number, time = now >>> 0) => keyUpListeners.forEach(listener => listener({ ...keyEvent(code), ...hookModifiers, time })),
    advance: (ms: number) => {
      const end = now + ms;
      for (const [id, timer] of timers) {
        if (timer.at > end) continue;
        now = timer.at;
        timers.delete(id);
        timer.fire();
      }
      now = end;
    },
    close: () => {
      unregisterHotkey();
      resetKeyState();
      schedule.mockRestore();
      cancel.mockRestore();
      clock.mockRestore();
      uptime.mockRestore();
      listeners.clear();
      keyUpListeners.clear();
      hotkeys = { hotkey: DEFAULT_SETTINGS.hotkey, longHotkey: DEFAULT_SETTINGS.longHotkey };
      sampleModifiers = async () => ({ mask: 0, tick: Math.round(os.uptime() * 1000) + 1 });
    },
  };
}

function recordDispatches(startTime?: number) {
  const events: Array<[string, number, number?]> = [];
  const probe = dispatchProbe({
    onHoldStart: (_trace, tick) => { events.push(['quick', Date.now(), tick]); return true; },
    onHoldEnd: () => { events.push(['release', Date.now()]); },
    onDoubleTap: (_trace, tick) => { events.push(['double', Date.now(), tick]); return true; },
    onLongShortcut: (_trace, tick) => { events.push(['long', Date.now(), tick]); return true; },
  }, startTime);
  return { ...probe, events };
}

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

test.each(['unlock-screen', 'resume'])('%s ignores stale libuiohook shift flags after a missed desktop release', async event => {
  const p = recordDispatches();
  try {
    p.down(42); // Shift down before lock; release happens on another desktop.
    p.setHookModifiers({ shiftKey: true }); // libuiohook's cache stays poisoned.
    powerMonitor.emit(event);
    await flushMicrotasks();
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([['quick', 1015, 1001], ['release', 1015]]);
  } finally {
    p.close();
  }
});

test.each([1000, 2 ** 32 - 1])('a stale queued Shift keydown sharing recovery tick %i does not turn Quick into Long', async recoveryAt => {
  const p = recordDispatches(recoveryAt);
  try {
    sampleModifiers = async () => ({ mask: 0, tick: recoveryAt + 1 });
    powerMonitor.emit('unlock-screen');
    p.down(42, recoveryAt >>> 0); // Arrives while resample is in flight, sharing the recovery tick.
    await flushMicrotasks();
    p.down(42, recoveryAt >>> 0); // Arrives after resample resolves, still sharing the recovery tick.
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    p.up(3675);
    p.up(29);
    expect(p.events.map(([action]) => action)).toEqual(['quick', 'release']);
  } finally {
    p.close();
  }
});

test.each(['unlock-screen', 'resume'])('%s seeds Shift held across recovery and releases it cleanly', async event => {
  const p = recordDispatches(1000);
  try {
    sampleModifiers = async () => ({ mask: MODIFIER_MASK.Shift, tick: 1001 });
    p.down(42);
    p.setHookModifiers({ shiftKey: true });
    powerMonitor.emit(event);
    await flushMicrotasks();

    // While Shift is still physically held, Ctrl+Win triggers Long.
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    p.up(3675);
    p.up(29);
    expect(p.events.map(([action]) => action)).toEqual(['long']);
    p.events.length = 0;

    // Releasing Shift after recovery (with no post-recovery Shift keydown) clears it.
    p.up(42);
    p.down(29);
    p.down(3675);
    p.advance(14);
    p.up(3675);
    p.up(29);
    expect(p.events.map(([action]) => action)).toEqual(['quick', 'release']);
  } finally {
    p.close();
  }
});

test('releasing a modifier held across recovery flushes pending Quick instead of letting Shift select Long', async () => {
  const p = recordDispatches(1000);
  try {
    sampleModifiers = async () => ({ mask: MODIFIER_MASK.Ctrl, tick: 1001 });
    powerMonitor.emit('resume');
    await flushMicrotasks();
    p.advance(1);
    // Ctrl is still physically held across recovery; pressing Win starts pending Quick.
    p.down(3675);
    p.advance(5);
    // Releasing Ctrl (with no post-recovery Ctrl keydown) must flush Quick and clear Ctrl.
    p.up(29);
    p.advance(2);
    p.down(42); // Shift after Ctrl release must not turn Quick into Long.
    p.up(42);
    p.up(3675);
    expect(p.events).toEqual([['quick', 1006, 1001], ['release', 1008]]);
  } finally {
    p.close();
  }
});

test('releasing a modifier held across recovery while resample is in flight is not re-stuck by the reply', async () => {
  const p = recordDispatches(1000);
  try {
    let resolveSample!: (value: ModifierSample) => void;
    sampleModifiers = () => new Promise<ModifierSample>(resolve => { resolveSample = resolve; });
    powerMonitor.emit('unlock-screen');
    p.advance(1);
    // User releases Shift at tick 1001 after GetAsyncKeyState sampled at 1001, before the reply reaches Node.
    p.up(42, 1001);
    resolveSample({ mask: MODIFIER_MASK.Shift, tick: 1001 });
    await flushMicrotasks();
    p.down(29, 1001);
    p.down(3675, 1001);
    p.advance(14);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([['quick', 1015, 1001], ['release', 1015]]);
  } finally {
    p.close();
  }
});

test.each(['unlock-screen', 'resume'])('%s accepts a fresh F17 tap sharing the recovery tick', async event => {
  const p = recordDispatches(1000);
  try {
    hotkeys.hotkey = { keycode: 100, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };
    p.down(42);
    p.setHookModifiers({ shiftKey: true });
    powerMonitor.emit(event);
    await flushMicrotasks();
    p.down(100, 1000);
    p.up(100, 1000);
    expect(p.events).toEqual([['quick', 1000, 1000], ['release', 1000]]);
  } finally {
    p.close();
  }
});

test('a stale modifier key-up stamped before the resample tick does not prematurely flush pending Quick', async () => {
  const p = recordDispatches(1000);
  try {
    sampleModifiers = async () => ({ mask: 0, tick: 1001 });
    powerMonitor.emit('resume');
    await flushMicrotasks();
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.up(56, 1000); // Stale Alt key-up before resample tick 1001.
    p.advance(9);
    p.down(42);
    p.up(42);
    p.up(3675);
    p.up(29);
    p.advance(20);
    expect(p.events).toEqual([['long', 1010, 1010]]);
  } finally {
    p.close();
  }
});

test('holding both Left and Right Shift keeps Shift active until both release', () => {
  const p = recordDispatches(1000);
  try {
    p.down(42); // Left Shift
    p.down(54); // Right Shift
    p.up(42); // Release Left Shift; Right Shift is still down.
    p.down(29);
    p.down(3675);
    p.advance(14);
    p.up(3675);
    p.up(29);
    p.up(54);
    expect(p.events.map(([action]) => action)).toEqual(['long']);
  } finally {
    p.close();
  }
});

test('shortcut capture ignores stale libuiohook shift flags and stale recovery-tick modifiers', async () => {
  const p = recordDispatches(1000);
  try {
    sampleModifiers = async () => ({ mask: 0, tick: 1001 });
    p.setHookModifiers({ shiftKey: true });
    powerMonitor.emit('resume');
    await flushMicrotasks();
    p.advance(1);
    const capture = startHotkeyCapture();
    p.down(29);
    p.down(3675, 1000); // Stale Win keydown sharing recovery tick must not complete Ctrl+Win.
    p.down(100);
    await expect(capture).resolves.toMatchObject({
      hotkey: { keycode: 100, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
    });
  } finally {
    cancelHotkeyCapture();
    p.close();
  }
});

test.each(['unlock-screen', 'resume'])('%s keeps fresh Ctrl+Win on the recovery tick when resample is unavailable', async event => {
  const p = recordDispatches(1000);
  try {
    sampleModifiers = async () => null;
    powerMonitor.emit(event);
    p.down(29, 1000);
    p.down(3675, 1000);
    await flushMicrotasks();
    p.advance(14);
    p.up(3675, 1014);
    p.up(29, 1014);
    expect(p.events).toEqual([['quick', 1014, 1000], ['release', 1014]]);

    // Fresh Ctrl+Win on the same tick after null resample also works like PR base.
    p.events.length = 0;
    powerMonitor.emit(event);
    await flushMicrotasks();
    p.down(29, 1014);
    p.down(3675, 1014);
    p.advance(14);
    p.up(3675, 1028);
    p.up(29, 1028);
    expect(p.events).toEqual([['quick', 1028, 1014], ['release', 1028]]);
  } finally {
    p.close();
  }
});

test('a slow t+32 ms sample does not discard fresh Ctrl+Win at t+16 ms while Shift stays held', async () => {
  const p = recordDispatches(1000);
  try {
    let resolveSample!: (value: ModifierSample) => void;
    sampleModifiers = () => new Promise<ModifierSample>(resolve => { resolveSample = resolve; });
    p.down(42);
    p.setHookModifiers({ shiftKey: true });
    powerMonitor.emit('resume');
    p.advance(16);
    // Fresh Ctrl+Win at t+16 ms dispatches immediately as Long while Shift is held.
    p.down(29, 1016);
    p.down(3675, 1016);
    expect(p.events).toEqual([['long', 1016, 1016]]);
    p.advance(4);
    p.up(3675, 1020);
    p.up(29, 1020);
    p.advance(12);
    // Late sample at t+32 ms sees Shift still held, but must not re-stick already-released Ctrl/Win.
    resolveSample({ mask: MODIFIER_MASK.Shift | MODIFIER_MASK.Ctrl | MODIFIER_MASK.Meta, tick: 1032 });
    await flushMicrotasks();
    // Releasing Shift clears it; already-released Ctrl must not be re-stuck by the late sample.
    p.up(42, 1032);
    p.advance(1);
    p.events.length = 0;
    p.down(3675, 1033);
    p.advance(14);
    p.up(3675, 1047);
    expect(p.events).toEqual([]);
    p.down(29, 1047);
    p.down(3675, 1047);
    p.advance(14);
    p.up(3675, 1061);
    p.up(29, 1061);
    expect(p.events).toEqual([['quick', 1061, 1047], ['release', 1061]]);
  } finally {
    p.close();
  }
});

test('Ctrl+F17 with Ctrl released mid-sample dispatches Ctrl+F17 Long and never bare-F17 Quick', async () => {
  const p = recordDispatches(1000);
  try {
    hotkeys = {
      hotkey: { keycode: 100, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false },
      longHotkey: { keycode: 100, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
    };
    let resolveSample!: (value: ModifierSample) => void;
    sampleModifiers = () => new Promise<ModifierSample>(resolve => { resolveSample = resolve; });
    p.down(29);
    p.setHookModifiers({ ctrlKey: true });
    powerMonitor.emit('resume');
    p.advance(16);
    p.down(100, 1016);
    p.advance(4);
    p.setHookModifiers({ ctrlKey: false });
    p.up(29, 1020);
    p.up(100, 1020);
    p.advance(12);
    resolveSample({ mask: 0, tick: 1032 });
    await flushMicrotasks();
    expect(p.events).toEqual([['long', 1016, 1016]]);
  } finally {
    p.close();
  }
});

test('a null resample after a prior successful recovery keeps hook flags authoritative for Ctrl+F17', async () => {
  const p = recordDispatches(1000);
  try {
    hotkeys.hotkey = { keycode: 100, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false };
    // First recovery succeeds and disables stale hook flags.
    sampleModifiers = async () => ({ mask: 0, tick: 1001 });
    powerMonitor.emit('unlock-screen');
    await flushMicrotasks();

    // Second recovery returns null while Ctrl is physically held across resume.
    sampleModifiers = async () => null;
    p.advance(10);
    p.setHookModifiers({ ctrlKey: true });
    powerMonitor.emit('resume');
    await flushMicrotasks();
    p.down(100, 1010);
    p.advance(10);
    p.up(100, 1020);
    expect(p.events).toEqual([['quick', 1010, 1010], ['release', 1020]]);
  } finally {
    p.close();
  }
});

test('unlock during resume sampling preserves an F17 tap and reuses the in-flight sample', async () => {
  const p = recordDispatches(1000);
  try {
    hotkeys.hotkey = { keycode: 100, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };
    let sampleCalls = 0;
    let resolveSample!: (value: ModifierSample) => void;
    sampleModifiers = () => {
      sampleCalls += 1;
      return new Promise<ModifierSample>(resolve => { resolveSample = resolve; });
    };
    powerMonitor.emit('resume');
    p.advance(5);
    p.down(100, 1005);
    p.up(100, 1005);
    p.advance(5);
    powerMonitor.emit('unlock-screen');
    expect(sampleCalls).toBe(1);
    resolveSample({ mask: 0, tick: 1016 });
    await flushMicrotasks();
    expect(p.events).toEqual([['quick', 1005, 1005], ['release', 1005]]);
  } finally {
    p.close();
  }
});

test('a hung resample never blocks or buffers immediate hotkey dispatch', () => {
  const p = recordDispatches(1000);
  try {
    sampleModifiers = () => new Promise<ModifierSample>(() => {});
    powerMonitor.emit('resume');
    p.down(29, 1000);
    p.down(3675, 1000);
    p.advance(14);
    p.up(3675, 1014);
    p.up(29, 1014);
    expect(p.events).toEqual([['quick', 1014, 1000], ['release', 1014]]);
  } finally {
    p.close();
  }
});

test('Ctrl held at startup plus F17 matches the configured Ctrl+F17 chord via initial hook flags', () => {
  const p = recordDispatches(1000);
  try {
    hotkeys.hotkey = { keycode: 100, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false };
    p.setHookModifiers({ ctrlKey: true }); // Ctrl was already held before hook start; no Ctrl keydown arrived.
    p.down(100, 1000);
    p.advance(10);
    p.up(100, 1010);
    expect(p.events).toEqual([['quick', 1000, 1000], ['release', 1010]]);
  } finally {
    p.close();
  }
});

test.each(['lock-screen', 'suspend', 'unlock-screen', 'resume'])('%s discards pending Quick and ends an accepted hold once', async event => {
  const p = recordDispatches();
  try {
    p.down(29);
    p.down(3675);
    powerMonitor.emit(event);
    await flushMicrotasks();
    p.advance(20);
    expect(p.events).toEqual([]);

    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    powerMonitor.emit(event);
    powerMonitor.emit(event);
    await flushMicrotasks();
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([['quick', 1035, 1021], ['release', 1035]]);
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
    isRecording: false,
    isStopping: false,
    recordingSessionMode: 'quick',
    startLongAfterStop: null,
    setupHotkeyService: (value: HotkeyCallbacks) => { callbacks = value; },
    getSetting: () => holdToTalk,
    startRecording: (_source: string, mode: string) => {
      events.push(`start ${mode}`);
      state.isRecording = true;
      state.recordingSessionMode = mode;
    },
    stopRecording: () => {
      events.push(`stop ${state.recordingSessionMode}`);
      state.isRecording = false;
      state.isStopping = true;
    },
    queueLongRecordingAfterStop: () => { events.push('queue long'); },
    showRecordingBusy: () => { events.push('busy'); },
    log: { info: () => {} },
  };
  runInNewContext(script, state);
  return { ...dispatchProbe(callbacks), events, state };
}

test.each(['quick', 'long'])('power transitions keep an active %s toggle recording running', async mode => {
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
    await flushMicrotasks();
    p.advance(1);
    p.up(3675);
    if (mode === 'long') p.up(42);
    p.up(29);
    expect(p.state.isRecording).toBe(true);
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
    expect(p.state.startLongAfterStop).toBeNull();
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
    expect(p.state.startLongAfterStop).toBeNull();
  } finally {
    p.close();
  }
});

test('each hotkey callback receives the hook timestamp of its own keydown', () => {
  const ticks: Array<[callback: string, keydownTick: number]> = [];
  resetKeyState();
  setupHotkeyService({
    onHoldStart: (_hotkeyAt, keydownTick) => { ticks.push(['quick', keydownTick]); return true; },
    onHoldEnd: () => {},
    onDoubleTap: (_hotkeyAt, keydownTick) => { ticks.push(['double', keydownTick]); return true; },
    onLongShortcut: (_hotkeyAt, keydownTick) => { ticks.push(['long', keydownTick]); return true; },
  });
  // KBDLLHOOKSTRUCT.time is a 32-bit GetTickCount value, so it may sit near the wrap.
  const down = (code: number, time: number) => listeners.forEach(listener => listener({ ...keyEvent(code), time }));
  const up = (code: number) => keyUpListeners.forEach(listener => listener(keyEvent(code)));
  let nowMs = 1000;
  const clock = spyOn(Date, 'now').mockImplementation(() => nowMs);
  try {
    down(29, 4294967000);
    down(3675, 4294967001);
    nowMs += 30;
    up(3675);
    up(29);

    nowMs += 70;
    down(29, 4294967100);
    down(3675, 4294967101);
    nowMs += 30;
    up(3675);
    up(29);

    nowMs += 70;
    down(29, 4294967200);
    down(42, 4294967201);
    down(3675, 4294967202);
    expect(ticks).toEqual([
      ['quick', 4294967001],
      ['double', 4294967101],
      ['long', 4294967202],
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
    await expect(second).resolves.toMatchObject({
      hotkey: {
        keycode: 100,
      },
    });
    expect(listeners.size).toBe(0);
  });
});
