import { describe, expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { DEFAULT_SETTINGS } from '../../src/shared/types.js';
import type { ModifierState } from '../../src/main/services/hotkey-gesture.js';

type KeyboardEvent = {
  keycode: number;
  time?: number;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
};

type KeyboardListener = (event: KeyboardEvent) => void;

const KEY = {
  Ctrl: 29,
  CtrlRight: 3613,
  Alt: 56,
  AltRight: 3640,
  Shift: 42,
  ShiftRight: 54,
  Meta: 3675,
  MetaRight: 3676,
  A: 30,
  F17: 100,
} as const;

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
    Ctrl: KEY.Ctrl,
    CtrlRight: KEY.CtrlRight,
    Alt: KEY.Alt,
    AltRight: KEY.AltRight,
    Shift: KEY.Shift,
    ShiftRight: KEY.ShiftRight,
    Meta: KEY.Meta,
    MetaRight: KEY.MetaRight,
    A: KEY.A,
    F17: KEY.F17,
  },
}));

let hotkeys = { hotkey: DEFAULT_SETTINGS.hotkey, longHotkey: DEFAULT_SETTINGS.longHotkey };
mock.module('../../src/main/services/settings.js', () => ({
  getSetting: (key: keyof typeof hotkeys) => hotkeys[key],
}));

const {
  cancelHotkeyCapture,
  resetKeyState,
  setPhysicalModifierReaderForTests,
  setupHotkeyService,
  startHotkeyCapture,
  unregisterHotkey,
} = await import('../../src/main/services/hotkey.js');

const physicalKeys = new Set<number>();
let physicalReadCount = 0;
let forceNullPhysicalRead = false;

function readFakePhysicalModifiers(): ModifierState | null {
  physicalReadCount += 1;
  if (forceNullPhysicalRead) return null;
  return {
    ctrl: physicalKeys.has(KEY.Ctrl) || physicalKeys.has(KEY.CtrlRight),
    alt: physicalKeys.has(KEY.Alt) || physicalKeys.has(KEY.AltRight),
    shift: physicalKeys.has(KEY.Shift) || physicalKeys.has(KEY.ShiftRight),
    meta: physicalKeys.has(KEY.Meta) || physicalKeys.has(KEY.MetaRight),
  };
}

setPhysicalModifierReaderForTests(readFakePhysicalModifiers);

const keyEvent = (
  keycode: number,
  flags: Partial<Pick<KeyboardEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey' | 'time'>> = {},
): KeyboardEvent => ({
  keycode,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...flags,
});

function resetFakeHardware(): void {
  physicalKeys.clear();
  physicalReadCount = 0;
  forceNullPhysicalRead = false;
  setPhysicalModifierReaderForTests(readFakePhysicalModifiers);
}

test('a tap rejected during delivery cannot seed Long or release Quick', () => {
  resetFakeHardware();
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
  const down = (code: number) => {
    physicalKeys.add(code);
    listeners.forEach(listener => listener(keyEvent(code)));
  };
  const up = (code: number) => {
    physicalKeys.delete(code);
    keyUpListeners.forEach(listener => listener(keyEvent(code)));
  };
  try {
    down(KEY.Ctrl);
    down(KEY.Meta);
    down(KEY.F17); // A non-modifier resolves the prefix while delivery is still busy.
    finalizing = false;
    down(KEY.Meta); // Auto-repeat while the rejected press is still held.
    up(KEY.Meta);
    up(KEY.Ctrl);
    down(KEY.Ctrl);
    down(KEY.Meta);
    down(KEY.F17);
    expect(events).toEqual(['busy', 'quick']);
  } finally {
    up(KEY.Meta);
    up(KEY.Ctrl);
    unregisterHotkey();
    listeners.clear();
    keyUpListeners.clear();
    resetFakeHardware();
  }
});

test.each(['lock-screen', 'suspend', 'unlock-screen', 'resume'])('%s keeps a rejected Quick press suppressed until release', event => {
  resetFakeHardware();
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
  const down = (code: number) => {
    physicalKeys.add(code);
    listeners.forEach(listener => listener(keyEvent(code)));
  };
  const up = (code: number) => {
    physicalKeys.delete(code);
    keyUpListeners.forEach(listener => listener(keyEvent(code)));
  };
  try {
    down(KEY.Ctrl);
    down(KEY.Meta);
    down(KEY.F17); // Rejected while delivery is still busy.
    finalizing = false;
    powerMonitor.emit(event);
    down(KEY.Ctrl); // Auto-repeat of the still-held rejected press after the session reset.
    down(KEY.Meta);
    down(KEY.F17);
    expect(events).toEqual(['busy']);
    up(KEY.Meta);
    up(KEY.Ctrl);
    down(KEY.Ctrl); // A fresh press after release starts normally.
    down(KEY.Meta);
    down(KEY.F17);
    expect(events).toEqual(['busy', 'quick']);
  } finally {
    up(KEY.Meta);
    up(KEY.Ctrl);
    unregisterHotkey();
    listeners.clear();
    keyUpListeners.clear();
    resetFakeHardware();
  }
});

type HotkeyCallbacks = Parameters<typeof setupHotkeyService>[0];

function dispatchProbe(callbacks: HotkeyCallbacks, options: { initialPhysicalKeys?: number[] } = {}) {
  resetFakeHardware();
  for (const code of options.initialPhysicalKeys ?? []) physicalKeys.add(code);
  resetKeyState();
  let now = 1000;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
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
    down: (code: number, flags: Partial<KeyboardEvent> = {}) => {
      physicalKeys.add(code);
      listeners.forEach(listener => listener(keyEvent(code, { time: now, ...flags })));
    },
    up: (code: number, flags: Partial<KeyboardEvent> = {}) => {
      physicalKeys.delete(code);
      keyUpListeners.forEach(listener => listener(keyEvent(code, { time: now, ...flags })));
    },
    emitHookDown: (code: number, flags: Partial<KeyboardEvent> = {}) => {
      listeners.forEach(listener => listener(keyEvent(code, { time: now, ...flags })));
    },
    emitHookUp: (code: number, flags: Partial<KeyboardEvent> = {}) => {
      keyUpListeners.forEach(listener => listener(keyEvent(code, { time: now, ...flags })));
    },
    setPhysical: (code: number, isDown: boolean) => {
      if (isDown) physicalKeys.add(code);
      else physicalKeys.delete(code);
    },
    releaseAllPhysical: () => {
      physicalKeys.clear();
    },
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
      listeners.clear();
      keyUpListeners.clear();
      hotkeys = { hotkey: DEFAULT_SETTINGS.hotkey, longHotkey: DEFAULT_SETTINGS.longHotkey };
      resetFakeHardware();
    },
  };
}

function recordDispatches(options: { initialPhysicalKeys?: number[] } = {}) {
  const events: Array<[string, number, number?]> = [];
  const probe = dispatchProbe({
    onHoldStart: (_trace, tick) => { events.push(['quick', Date.now(), tick]); return true; },
    onHoldEnd: () => { events.push(['release', Date.now()]); },
    onDoubleTap: (_trace, tick) => { events.push(['double', Date.now(), tick]); return true; },
    onLongShortcut: (_trace, tick) => { events.push(['long', Date.now(), tick]); return true; },
  }, options);
  return { ...probe, events };
}

test('Ctrl+Win then Shift 9 ms later dispatches only Long, even after a Quick tap', () => {
  const p = recordDispatches();
  try {
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);
    expect(p.events).toEqual([['quick', 1000, 1000], ['release', 1000]]);
    p.events.length = 0;

    p.advance(100);
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(9);
    p.down(KEY.Shift);
    p.up(KEY.Shift);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);
    p.advance(100);
    expect(p.events).toEqual([['long', 1109, 1109]]);
  } finally {
    p.close();
  }
});

test('Ctrl+Win alone dispatches Quick after 14 ms with the original keydown tick', () => {
  const p = recordDispatches();
  try {
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(13);
    expect(p.events).toEqual([]);
    p.advance(1);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);
    expect(p.events).toEqual([['quick', 1014, 1000], ['release', 1014]]);
  } finally {
    p.close();
  }
});

test('non-modifier keydown or release resolves an incomplete prefix immediately', () => {
  const p = recordDispatches();
  try {
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(5);
    p.down(KEY.F17);
    expect(p.events).toEqual([['quick', 1005, 1000]]);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);
    p.advance(500);
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(6);
    p.up(KEY.Ctrl);
    expect(p.events.slice(1)).toEqual([['release', 1005], ['quick', 1511, 1505]]);
    p.up(KEY.Meta);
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
      longHotkey: { ...DEFAULT_SETTINGS.longHotkey, keycode: KEY.F17, ctrlKey: false, altKey: true, shiftKey: false, metaKey: true },
    };
    p.down(KEY.Alt);
    p.down(KEY.MetaRight);
    p.advance(9);
    p.down(KEY.F17);
    expect(p.events).toEqual([['long', 1009, 1009]]);
    p.up(KEY.F17);
    p.up(KEY.MetaRight);
    p.up(KEY.Alt);
    resetKeyState();
    hotkeys.longHotkey = DEFAULT_SETTINGS.longHotkey;
    p.down(KEY.Alt);
    p.down(KEY.MetaRight);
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
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    resetKeyState();
    p.releaseAllPhysical();
    p.advance(20);
    const startCalls = uIOhook.start.mock.calls.length;
    const stopCalls = uIOhook.stop.mock.calls.length;
    powerMonitor.emit('resume');
    powerMonitor.emit('unlock-screen');
    expect(uIOhook.start).toHaveBeenCalledTimes(startCalls);
    expect(uIOhook.stop).toHaveBeenCalledTimes(stopCalls);
    expect(powerEvents.map(event => powerMonitor.listenerCount(event))).toEqual([1, 1, 1, 1]);
    p.advance(1);
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    unregisterHotkey();
    expect(powerEvents.map(event => powerMonitor.listenerCount(event))).toEqual([0, 0, 0, 0]);
    p.advance(20);
    expect(p.events).toEqual([]);
  } finally {
    p.close();
  }
});

test.each(['unlock-screen', 'resume'])('%s clears a missed modifier release when physical Shift is up', event => {
  const p = recordDispatches();
  try {
    p.down(KEY.Shift);
    p.setPhysical(KEY.Shift, false); // Released on another desktop; no hook keyup arrives.
    powerMonitor.emit(event);
    p.advance(1);
    p.down(KEY.Ctrl, { shiftKey: true });
    p.down(KEY.Meta, { ctrlKey: true, shiftKey: true, metaKey: true });
    p.advance(14);
    p.up(KEY.Meta, { ctrlKey: true, shiftKey: true });
    p.up(KEY.Ctrl, { shiftKey: true });
    expect(p.events).toEqual([['quick', 1015, 1001], ['release', 1015]]);
  } finally {
    p.close();
  }
});

test.each(['lock-screen', 'suspend', 'unlock-screen', 'resume'])('%s discards pending Quick and ends an accepted hold once when keys released on lock screen', event => {
  const p = recordDispatches();
  try {
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.releaseAllPhysical();
    powerMonitor.emit(event);
    p.advance(20);
    expect(p.events).toEqual([]);

    p.advance(1);
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(14);
    p.releaseAllPhysical();
    powerMonitor.emit(event);
    powerMonitor.emit(event);
    p.emitHookUp(KEY.Meta);
    p.emitHookUp(KEY.Ctrl);
    expect(p.events).toEqual([['quick', 1035, 1021], ['release', 1035]]);
  } finally {
    p.close();
  }
});

// --- Regression suite for all 14 race cases from PR #300 R3 + PR #319 R1-R3 ---

test('300-R3-1: queued old-hook Shift keydown on the restart tick never turns fresh Ctrl+Win into Long', () => {
  const p = recordDispatches();
  try {
    p.down(KEY.Shift);
    p.setPhysical(KEY.Shift, false); // Released on another desktop before unlock.
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');

    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    // Late queued Shift keydown from before unlock arrives on the same tick.
    p.emitHookDown(KEY.Shift, { ctrlKey: true, shiftKey: true, metaKey: true });
    p.advance(14);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);

    expect(p.events).toEqual([['quick', 1014, 1000], ['release', 1014]]);
  } finally {
    p.close();
  }
});

test('R3-1: stale libuiohook Shift flag after Secure Desktop / UIPI release never turns fresh Ctrl+Win into Long', () => {
  const p = recordDispatches();
  try {
    p.down(KEY.Shift);
    p.setPhysical(KEY.Shift, false); // Released on lock screen / UAC / elevated window; hook missed keyup.
    powerMonitor.emit('resume');

    p.down(KEY.Ctrl, { ctrlKey: true, shiftKey: true });
    p.down(KEY.Meta, { ctrlKey: true, shiftKey: true, metaKey: true });
    p.advance(14);
    p.up(KEY.Meta, { ctrlKey: true, shiftKey: true });
    p.up(KEY.Ctrl, { shiftKey: true });

    expect(p.events).toEqual([['quick', 1014, 1000], ['release', 1014]]);
  } finally {
    p.close();
  }
});

test('300-R3-2: Shift held across lock/resume and released afterward clears Shift so Ctrl+Win stays Quick', () => {
  const p = recordDispatches();
  try {
    p.down(KEY.Shift);
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('resume');
    powerMonitor.emit('unlock-screen');
    p.up(KEY.Shift); // Physical release after recovery.

    p.down(KEY.Ctrl, { ctrlKey: true, shiftKey: true }); // Even if libuiohook flag lags.
    p.down(KEY.Meta, { ctrlKey: true, shiftKey: true, metaKey: true });
    p.advance(14);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);

    expect(p.events).toEqual([['quick', 1014, 1000], ['release', 1014]]);
  } finally {
    p.close();
  }
});

test('R1-1: fresh Ctrl+Win immediately on the recovery tick dispatches Quick without any tick cutoff', () => {
  const p = recordDispatches();
  try {
    powerMonitor.emit('resume');
    // Same tick (no advance) as recovery.
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(14);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);

    expect(p.events).toEqual([['quick', 1014, 1000], ['release', 1014]]);
  } finally {
    p.close();
  }
});

test('R1-2: holding Shift through resume and pressing Ctrl+Win selects Long immediately without queuing Quick', () => {
  const p = recordDispatches();
  try {
    p.down(KEY.Shift);
    powerMonitor.emit('resume');
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(20);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);
    p.up(KEY.Shift);

    expect(p.events).toEqual([['long', 1000, 1000]]);
  } finally {
    p.close();
  }
});

test('R1-3: Ctrl already physically held at startup plus F17 matches configured Ctrl+F17', () => {
  hotkeys = {
    hotkey: { keycode: KEY.F17, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
    longHotkey: DEFAULT_SETTINGS.longHotkey,
  };
  const p = recordDispatches({ initialPhysicalKeys: [KEY.Ctrl] });
  try {
    // Even if libuiohook reports ctrlKey=false, physical Ctrl is down.
    p.down(KEY.F17, { ctrlKey: false });
    p.up(KEY.F17);

    expect(p.events).toEqual([['quick', 1000, 1000], ['release', 1000]]);
  } finally {
    p.close();
  }
});

test('R1-4: Right Shift release never leaves Shift stuck, and L+R Ctrl hold ends only after both release', () => {
  const p = recordDispatches();
  try {
    p.down(KEY.ShiftRight);
    p.up(KEY.ShiftRight);

    p.down(KEY.Ctrl);
    p.down(KEY.CtrlRight);
    p.down(KEY.Meta);
    p.advance(14);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl); // Right Ctrl is still physically held -> stay holding.
    expect(p.events).toEqual([['quick', 1014, 1000]]);

    p.up(KEY.CtrlRight);
    expect(p.events).toEqual([['quick', 1014, 1000], ['release', 1014]]);
  } finally {
    p.close();
  }
});

test('R2-1: fresh Ctrl+Win at t+16 ms dispatches Quick and Ctrl+F17 with subsequent Ctrl release never fires bare F17', () => {
  const p = recordDispatches();
  try {
    powerMonitor.emit('resume');
    p.advance(16);
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(14);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);
    expect(p.events).toEqual([['quick', 1030, 1016], ['release', 1030]]);

    p.events.length = 0;
    hotkeys = {
      hotkey: { keycode: KEY.F17, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false },
      longHotkey: { keycode: KEY.F17, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
    };
    powerMonitor.emit('resume');
    p.down(KEY.Ctrl);
    p.down(KEY.F17);
    p.up(KEY.Ctrl);
    p.up(KEY.F17);
    expect(p.events).toEqual([['long', 1030, 1030]]);
  } finally {
    p.close();
  }
});

test('R2-2: a transient null physical read falls back per-event only and never disables later physical reads', () => {
  hotkeys = {
    hotkey: { keycode: KEY.F17, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
    longHotkey: DEFAULT_SETTINGS.longHotkey,
  };
  const p = recordDispatches();
  try {
    powerMonitor.emit('resume');
    forceNullPhysicalRead = true;
    p.down(KEY.F17, { ctrlKey: true });
    p.up(KEY.F17);
    expect(p.events).toEqual([['quick', 1000, 1000], ['release', 1000]]);

    forceNullPhysicalRead = false;
    p.setPhysical(KEY.Ctrl, true);
    powerMonitor.emit('resume');
    p.advance(500);
    // Physical Ctrl is held, hook ctrlKey is stale false -> physical read still wins.
    p.down(KEY.F17, { ctrlKey: false });
    p.up(KEY.F17);
    expect(p.events).toEqual([
      ['quick', 1000, 1000],
      ['release', 1000],
      ['quick', 1500, 1500],
      ['release', 1500],
    ]);
  } finally {
    p.close();
  }
});

test('R2-3: unlock-screen arriving right after resume never drops an F17 tap', () => {
  hotkeys = {
    hotkey: { keycode: KEY.F17, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false },
    longHotkey: DEFAULT_SETTINGS.longHotkey,
  };
  const p = recordDispatches();
  try {
    powerMonitor.emit('resume');
    p.down(KEY.F17);
    p.up(KEY.F17);
    powerMonitor.emit('unlock-screen');

    expect(p.events).toEqual([['quick', 1000, 1000], ['release', 1000]]);
  } finally {
    p.close();
  }
});

test('R2-4: rapid keystrokes after resume dispatch synchronously without buffering or wait timers', () => {
  hotkeys = {
    hotkey: { keycode: KEY.F17, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false },
    longHotkey: DEFAULT_SETTINGS.longHotkey,
  };
  const p = recordDispatches();
  try {
    powerMonitor.emit('resume');
    for (let i = 0; i < 5; i++) {
      p.down(KEY.F17);
      p.up(KEY.F17);
      p.advance(500);
    }
    expect(p.events).toHaveLength(10);
    expect(p.events.filter(([kind]) => kind === 'quick')).toHaveLength(5);
  } finally {
    p.close();
  }
});

test('R3-2: unlock-screen after resume never resurrects released Shift or Ctrl', () => {
  const p = recordDispatches();
  try {
    p.down(KEY.Ctrl);
    p.down(KEY.Shift);
    powerMonitor.emit('resume');
    p.up(KEY.Shift);
    p.up(KEY.Ctrl);
    powerMonitor.emit('unlock-screen');

    // With Ctrl and Shift released, bare Win must not start Quick or stick active.
    p.down(KEY.Meta, { ctrlKey: true, shiftKey: true, metaKey: true });
    p.advance(20);
    p.up(KEY.Meta, { ctrlKey: true, shiftKey: true });
    expect(p.events).toEqual([]);
  } finally {
    p.close();
  }
});

test('R3-3: unlock-screen arriving during Quick 14 ms grace window preserves physically held Ctrl+Win', () => {
  const p = recordDispatches();
  try {
    powerMonitor.emit('resume');
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(5);
    powerMonitor.emit('unlock-screen'); // Ctrl+Win is still physically down.
    p.advance(9);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);

    expect(p.events).toEqual([['quick', 1014, 1000], ['release', 1014]]);
  } finally {
    p.close();
  }
});

test('R3-4: capturing Ctrl+F17 with stale hook Shift keeps Ctrl usable on the very next F17 press', async () => {
  const p = recordDispatches();
  try {
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');

    const pending = startHotkeyCapture();
    p.setPhysical(KEY.Ctrl, true);
    // Simulate stale libuiohook shiftKey=true during capture; physical state has only Ctrl.
    p.emitHookDown(KEY.F17, { ctrlKey: true, shiftKey: true });
    const captured = await pending;
    expect(captured.hotkey).toEqual({
      keycode: KEY.F17,
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    });

    hotkeys = { hotkey: captured.hotkey, longHotkey: DEFAULT_SETTINGS.longHotkey };
    // Keep Ctrl physically held and press F17 again immediately.
    p.down(KEY.F17, { ctrlKey: false, shiftKey: true });
    p.up(KEY.F17);
    expect(p.events).toEqual([['quick', 1000, 1000], ['release', 1000]]);
  } finally {
    p.close();
  }
});

test('AltGr (Ctrl+AltRight) and normal non-trigger typing stay clean with zero idle physical reads', () => {
  const p = recordDispatches();
  try {
    physicalReadCount = 0;
    p.down(KEY.A);
    p.up(KEY.A);
    expect(physicalReadCount).toBe(0);

    // Windows AltGr holds LControl + RMenu simultaneously, then releases both.
    p.down(KEY.Ctrl);
    p.down(KEY.AltRight);
    p.down(KEY.A);
    p.up(KEY.A);
    p.up(KEY.AltRight);
    p.up(KEY.Ctrl);
    expect(p.events).toEqual([]);

    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(14);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);
    expect(p.events).toEqual([['quick', 1014, 1000], ['release', 1014]]);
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

test.each(['quick', 'long'])('power transitions keep an active %s toggle recording running', mode => {
  const p = recordingProbe(mode === 'long');
  const press = () => {
    p.down(KEY.Ctrl);
    if (mode === 'long') p.down(KEY.Shift);
    p.down(KEY.Meta);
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
    p.up(KEY.Meta);
    if (mode === 'long') p.up(KEY.Shift);
    p.up(KEY.Ctrl);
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
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(9);
    p.down(KEY.Shift);
    p.up(KEY.Shift);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);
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
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(300);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);
    expect(p.events).toEqual(['start quick']);
    p.down(KEY.Ctrl);
    p.down(KEY.Meta);
    p.advance(14);
    p.up(KEY.Meta);
    p.up(KEY.Ctrl);
    expect(p.events).toEqual(['start quick', 'stop quick']);
    expect(p.state.startLongAfterStop).toBeNull();
  } finally {
    p.close();
  }
});

test('each hotkey callback receives the hook timestamp of its own keydown', () => {
  resetFakeHardware();
  const ticks: Array<[callback: string, keydownTick: number]> = [];
  resetKeyState();
  setupHotkeyService({
    onHoldStart: (_hotkeyAt, keydownTick) => { ticks.push(['quick', keydownTick]); return true; },
    onHoldEnd: () => {},
    onDoubleTap: (_hotkeyAt, keydownTick) => { ticks.push(['double', keydownTick]); return true; },
    onLongShortcut: (_hotkeyAt, keydownTick) => { ticks.push(['long', keydownTick]); return true; },
  });
  // KBDLLHOOKSTRUCT.time is a 32-bit GetTickCount value, so it may sit near the wrap.
  const down = (code: number, time: number) => {
    physicalKeys.add(code);
    listeners.forEach(listener => listener(keyEvent(code, { time })));
  };
  const up = (code: number) => {
    physicalKeys.delete(code);
    keyUpListeners.forEach(listener => listener(keyEvent(code)));
  };
  let nowMs = 1000;
  const clock = spyOn(Date, 'now').mockImplementation(() => nowMs);
  try {
    down(KEY.Ctrl, 4294967000);
    down(KEY.Meta, 4294967001);
    nowMs += 30;
    up(KEY.Meta);
    up(KEY.Ctrl);

    nowMs += 70;
    down(KEY.Ctrl, 4294967100);
    down(KEY.Meta, 4294967101);
    nowMs += 30;
    up(KEY.Meta);
    up(KEY.Ctrl);

    nowMs += 70;
    down(KEY.Ctrl, 4294967200);
    down(KEY.Shift, 4294967201);
    down(KEY.Meta, 4294967202);
    expect(ticks).toEqual([
      ['quick', 4294967001],
      ['double', 4294967101],
      ['long', 4294967202],
    ]);
  } finally {
    up(KEY.Meta);
    up(KEY.Shift);
    up(KEY.Ctrl);
    clock.mockRestore();
    resetKeyState();
    unregisterHotkey();
    listeners.clear();
    keyUpListeners.clear();
    resetFakeHardware();
  }
});

describe('hotkey capture lifecycle', () => {
  test('cancellation settles the pending invocation and detaches its listener', async () => {
    resetFakeHardware();
    const pending = startHotkeyCapture();

    cancelHotkeyCapture();

    await expect(pending).rejects.toMatchObject({
      message: 'Hotkey capture cancelled',
    });
    expect(listeners.size).toBe(0);
  });

  test('replacement settles the old invocation and ignores its stale callback', async () => {
    resetFakeHardware();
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

    staleListener?.(keyEvent(KEY.F17));
    expect(listeners).toContain(currentListener);

    currentListener?.(keyEvent(KEY.F17));
    await expect(second).resolves.toMatchObject({
      hotkey: {
        keycode: KEY.F17,
      },
    });
    expect(listeners.size).toBe(0);
  });
});
