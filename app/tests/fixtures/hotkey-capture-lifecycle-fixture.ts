import { describe, expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import * as childProcess from 'node:child_process';
import * as os from 'node:os';
import { PassThrough } from 'node:stream';
import { readFileSync } from 'node:fs';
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

const powerMonitor = new EventEmitter();
let currentHook: MockKeyboardHook | undefined;
let startFailures = 0;
let failStop = false;
let silentHook: MockKeyboardHook | undefined;
class MockKeyboardHook extends EventEmitter {
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (this === silentHook && (event === 'keydown' || event === 'keyup')) return false;
    return super.emit(event, ...args);
  }

  start() {
    if (currentHook) return;
    if (startFailures > 0) {
      startFailures--;
      throw new Error('Synthetic native hook start failure');
    }
    currentHook = this;
  }
  stop() {
    if (failStop) throw new Error('Synthetic native hook stop failure');
    if (currentHook === this) currentHook = undefined;
  }
}

class MockSessionHelper extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();

  send(event: string, tick = Date.now()) {
    const line = event === 'ready' ? 'ready\n' : event + ' ' + tick + '\n';
    this.stdout.emit('data', Buffer.from(line));
  }
}
let session: MockSessionHelper;

mock.module('electron', () => ({
  powerMonitor,
  app: new EventEmitter(),
}));

mock.module('node:os', () => ({ ...os, uptime: () => Date.now() / 1000 }));

const { watchHotkeySession: realWatchHotkeySession } = await import('../../src/main/services/hotkey-session.js');

mock.module('../../src/main/services/hotkey-session.js', () => ({
  watchHotkeySession: (
    onEvent: Parameters<typeof realWatchHotkeySession>[0],
    onReady: Parameters<typeof realWatchHotkeySession>[1],
  ) => realWatchHotkeySession(onEvent, onReady, {
    platform: 'win32',
    spawn: ((_path: string, [mode]: string[]) => {
      if (mode !== 'hotkey-session') throw new Error('Unexpected helper invocation');
      session = new MockSessionHelper();
      return session;
    }) as unknown as typeof childProcess.spawn,
    resolveHelperPath: () => 'mock-helper.exe',
  }),
}));

mock.module('uiohook-napi', () => ({
  uIOhook: new MockKeyboardHook(),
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
  const down = (code: number) => currentHook?.emit('keydown', keyEvent(code));
  const up = (code: number) => currentHook?.emit('keyup', keyEvent(code));
  try {
    down(29);
    down(3675);
    down(100); // A non-modifier resolves the prefix while delivery is still busy.
    up(100);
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
  }
});

type HotkeyCallbacks = Parameters<typeof setupHotkeyService>[0];

function dispatchProbe(callbacks: HotkeyCallbacks, helperReady = true) {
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
  currentHook = undefined;
  setupHotkeyService(callbacks);
  if (helperReady) session.send('ready');
  return {
    down: (code: number, flags: Partial<KeyboardEvent> = {}) =>
      currentHook?.emit('keydown', { ...keyEvent(code), time: now >>> 0, ...flags }),
    up: (code: number) => currentHook?.emit('keyup', { ...keyEvent(code), time: now >>> 0 }),
    session: (event: string, tick = now) => session.send(event, tick),
    queueEdge: (code: number, direction: 'keydown' | 'keyup' = 'keydown', flags: Partial<KeyboardEvent> = {}) => {
      const hook = currentHook;
      const event = { ...keyEvent(code), time: now >>> 0, ...flags };
      return () => hook?.emit(direction, event);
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
      startFailures = 0;
      failStop = false;
      silentHook = undefined;
      resetKeyState();
      schedule.mockRestore();
      cancel.mockRestore();
      clock.mockRestore();
      hotkeys = { hotkey: DEFAULT_SETTINGS.hotkey, longHotkey: DEFAULT_SETTINGS.longHotkey };
    },
  };
}

function recordDispatches(helperReady = true) {
  const events: Array<[string, number, number?]> = [];
  const probe = dispatchProbe({
    onHoldStart: (_trace, tick) => { events.push(['quick', Date.now(), tick]); return true; },
    onHoldEnd: () => { events.push(['release', Date.now()]); },
    onDoubleTap: (_trace, tick) => { events.push(['double', Date.now(), tick]); return true; },
    onLongShortcut: (_trace, tick) => { events.push(['long', Date.now(), tick]); return true; },
  }, helperReady);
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
  try {
    p.down(29);
    p.down(3675);
    resetKeyState();
    p.advance(20);
    expect(p.events).toEqual([]);

    p.up(3675);
    p.up(29);
    p.down(29);
    p.down(3675);
    unregisterHotkey();
    powerMonitor.emit('suspend');
    powerMonitor.emit('resume');
    p.advance(20);
    p.down(100);
    expect(p.events).toEqual([]);
  } finally {
    p.close();
  }
});

test('same-tick queued Shift leaves Quick intact, and later fresh Shift selects Long', () => {
  const p = recordDispatches();
  try {
    const queuedShift = p.queueEdge(42);
    p.session('suspend');
    p.session('resume', 1000);
    queuedShift();
    p.advance(1);
    p.down(29, { shiftKey: true });
    p.down(3675, { shiftKey: true });
    p.advance(14);
    p.up(3675);
    p.up(29);
    p.up(42);
    expect(p.events).toEqual([['quick', 1015, 1001], ['release', 1015]]);

    p.advance(500);
    p.down(29);
    p.down(3675);
    p.down(42);
    p.advance(14);
    expect(p.events.at(-1)).toEqual(['long', 1515, 1515]);
  } finally {
    p.close();
  }
});

test('carried Ctrl and the carried trigger stay inactive until their own releases', () => {
  const p = recordDispatches();
  try {
    hotkeys.hotkey = { ...DEFAULT_SETTINGS.hotkey, keycode: 100 };
    p.down(29);
    p.down(100);
    p.session('lock');
    p.session('unlock');

    p.down(29);
    p.up(100);
    p.down(100, { ctrlKey: true });
    p.up(29);
    p.down(29);
    p.down(100);
    expect(p.events).toEqual([['quick', 1000, 1000], ['release', 1000]]);

    p.up(100);
    p.down(100);
    expect(p.events.slice(2)).toEqual([['quick', 1000, 1000]]);
  } finally {
    p.close();
  }
});

test('a delayed release for carried left Ctrl leaves a fresh right Ctrl+Win usable', () => {
  const p = recordDispatches();
  try {
    p.down(29);
    p.session('lock');
    p.session('unlock');
    p.advance(1);

    p.down(3613);
    p.up(29);
    p.down(3675);
    p.advance(14);
    p.up(3675);
    p.up(3613);
    expect(p.events).toEqual([['quick', 1015, 1001], ['release', 1015]]);
  } finally {
    p.close();
  }
});

test('fresh input survives a key timestamp wrap at wake', () => {
  const p = recordDispatches();
  try {
    p.advance(0xffffffff - 1000);
    p.session('suspend');
    p.session('resume', 0xffffffff);
    p.down(42);
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 0x10000000e, 0]]);
  } finally {
    p.close();
  }
});

test('a queued carried release clears the key for the first physical re-press', () => {
  const p = recordDispatches();
  try {
    p.down(29);
    p.session('lock');
    const carriedRelease = p.queueEdge(29, 'keyup');
    p.session('unlock', 1000);
    carriedRelease();
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1015, 1001]]);
  } finally {
    p.close();
  }
});

test('the first repeat of a trigger whose initial down was queued stays inactive', () => {
  const p = recordDispatches();
  try {
    hotkeys.hotkey = { ...DEFAULT_SETTINGS.hotkey, keycode: 100, ctrlKey: false };
    const carriedDown = p.queueEdge(100);
    p.session('lock');
    p.session('unlock', 1000);
    carriedDown();
    p.advance(1);
    p.down(100);
    expect(p.events).toEqual([]);

    p.up(100);
    p.down(100);
    expect(p.events).toEqual([['quick', 1001, 1001]]);
  } finally {
    p.close();
  }
});

test.each([true, false])('a fresh Ctrl pressed before the JS wake remains fresh when delivered early=%p', deliveredEarly => {
  const p = recordDispatches();
  try {
    p.session('suspend');
    p.advance(15);
    const ctrl = p.queueEdge(29);
    if (deliveredEarly) ctrl();
    p.advance(2);
    p.session('resume', 1000);
    if (!deliveredEarly) ctrl();
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1031, 1017]]);
  } finally {
    p.close();
  }
});

test('queued Ctrl+F17 uses event order for dispatch and capture, including after capture ends', async () => {
  const p = recordDispatches();
  try {
    hotkeys.hotkey = { ...DEFAULT_SETTINGS.hotkey, keycode: 100 };
    const capture = startHotkeyCapture();
    p.session('suspend');
    p.down(100, { altKey: true });
    p.up(100);
    p.advance(1);
    p.down(29);
    p.down(100, { shiftKey: true });
    p.session('resume', 1000);

    expect(p.events).toEqual([['quick', 1001, 1001]]);
    await expect(capture).resolves.toMatchObject({
      hotkey: { keycode: 100, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
    });

    p.up(100);
    p.advance(500);
    p.down(100);
    expect(p.events.slice(1)).toEqual([['release', 1001], ['quick', 1501, 1501]]);
  } finally {
    p.close();
  }
});

const interruptions = [
  { name: 'lock', pause: 'lock', wake: 'unlock', companion: 'resume' },
  { name: 'suspend', pause: 'suspend', wake: 'resume', companion: 'resume' },
  { name: 'disconnect', pause: 'disconnect', wake: 'connect', companion: 'unlock' },
];

test.each(interruptions)('$name discards pending Quick and ends accepted holds without resetting a fresh Quick', ({ pause, wake, companion }) => {
  const p = recordDispatches();
  try {
    p.down(29);
    p.down(3675);
    p.session(pause); // The press is still pending, so there is no hold to end.
    p.advance(20);
    p.up(29);
    p.up(3675);
    p.down(29);
    p.down(3675);
    p.advance(20);
    expect(p.events).toEqual([]);

    p.session(wake);
    p.up(29);
    p.up(3675);
    p.down(29);
    p.down(3675);
    p.advance(6);
    p.session(companion);
    p.advance(7);
    expect(p.events).toEqual([]);
    p.advance(1);
    expect(p.events).toEqual([['quick', 1054, 1040]]);

    p.session(pause);
    p.session(pause);
    p.session(wake);
    p.up(29);
    p.up(3675);
    expect(p.events).toEqual([['quick', 1054, 1040], ['release', 1054]]);
  } finally {
    p.close();
  }
});

test('wake waits for both observed sleep and lock to clear', () => {
  const p = recordDispatches();
  try {
    p.session('lock');
    p.session('suspend');
    p.session('resume');
    p.down(29);
    p.down(3675);
    p.advance(20);
    p.up(29);
    p.up(3675);
    expect(p.events).toEqual([]);

    p.session('unlock');
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1035, 1021]]);
  } finally {
    p.close();
  }
});

test('a wake keeps dispatch and capture working if stopping the native hook would fail', async () => {
  const p = recordDispatches();
  try {
    failStop = true;
    p.session('suspend');
    p.session('resume');
    p.session('unlock');
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([['quick', 1015, 1001], ['release', 1015]]);

    const capture = startHotkeyCapture();
    p.down(100);
    await expect(capture).resolves.toMatchObject({ hotkey: { keycode: 100 } });
  } finally {
    failStop = false;
    p.close();
  }
});

test('a failed native start retries once, then the next wake restores dispatch and capture', async () => {
  startFailures = 2;
  const p = recordDispatches();
  try {
    await expect(startHotkeyCapture()).rejects.toThrow('Global keyboard hook is unavailable');
    p.advance(1000);
    const attempt = startHotkeyCapture();
    p.down(99);
    await expect(attempt).rejects.toThrow('Global keyboard hook is unavailable');

    p.session('resume');
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([['quick', 2015, 2001], ['release', 2015]]);

    const capture = startHotkeyCapture();
    p.down(100);
    await expect(capture).resolves.toMatchObject({ hotkey: { keycode: 100 } });
  } finally {
    p.close();
  }
});

test('the scheduled retry restores hotkeys without waiting for a wake', () => {
  startFailures = 1;
  const p = recordDispatches();
  try {
    p.advance(1000);
    p.down(29);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 2014, 2000]]);
  } finally {
    p.close();
  }
});

test('Electron lock and wake still recover if the native session watcher exits', () => {
  const p = recordDispatches();
  try {
    session.emit('close');
    p.down(42);
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    p.advance(1);
    p.down(29, { shiftKey: true });
    p.down(3675, { shiftKey: true });
    p.advance(14);
    expect(p.events).toEqual([['quick', 1015, 1001]]);
  } finally {
    p.close();
  }
});

test('Ctrl delivered before delayed native lock and unlock still completes Quick', () => {
  const p = recordDispatches();
  try {
    p.advance(32);
    p.down(29);
    p.session('lock', 1000);
    p.session('unlock', 1016);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1046, 1032]]);
  } finally {
    p.close();
  }
});

test('a watcher exit honors an Electron unlock that already arrived', async () => {
  const p = recordDispatches();
  try {
    powerMonitor.emit('lock-screen');
    p.session('lock');
    p.advance(16);
    powerMonitor.emit('unlock-screen');
    session.emit('close');
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1031, 1017]]);
    p.up(29);
    p.up(3675);

    const capture = startHotkeyCapture();
    p.down(100);
    await expect(capture).resolves.toMatchObject({ hotkey: { keycode: 100 } });
  } finally {
    p.close();
  }
});

test.each([true, false])('watcher exit preserves an Electron lock until unlock, native lock seen=%p', nativeLockSeen => {
  const p = recordDispatches();
  try {
    powerMonitor.emit('lock-screen');
    if (nativeLockSeen) p.session('lock');
    session.emit('close');
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(20);
    p.up(3675);
    p.up(29);
    expect(p.events).toEqual([]);

    powerMonitor.emit('unlock-screen');
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1036, 1022]]);
  } finally {
    p.close();
  }
});

test('a watcher exit recovers a lock Electron never observed', async () => {
  const p = recordDispatches();
  try {
    p.session('lock');
    session.emit('close');
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1015, 1001]]);
    p.up(3675);
    p.up(29);

    const capture = startHotkeyCapture();
    p.down(100);
    await expect(capture).resolves.toMatchObject({ hotkey: { keycode: 100 } });
  } finally {
    p.close();
  }
});

test('a watcher that exits before ready keeps Electron lock and unlock fallback active', () => {
  const p = recordDispatches(false);
  try {
    p.session('lock'); // A line without the registration handshake cannot take over.
    p.down(42);
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    p.advance(1);
    p.down(29, { shiftKey: true });
    p.down(3675, { shiftKey: true });
    p.advance(14);
    expect(p.events).toEqual([['quick', 1015, 1001]]);
    session.emit('close');
  } finally {
    p.close();
  }
});

test('an older native lock cannot block hotkeys after a newer unlock', () => {
  const p = recordDispatches();
  try {
    p.session('lock', 1000);
    p.advance(16);
    p.session('unlock', 1016);
    p.session('lock', 1000);
    p.advance(1);
    p.down(29);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1031, 1017]]);
  } finally {
    p.close();
  }
});

test('pre-lock Ctrl followed by delayed lock and unlock stays carried while fresh Ctrl+Win survives', () => {
  const p = recordDispatches();
  try {
    p.down(29); // tick 1000 (before lock)
    p.advance(32); // now 1032
    p.down(3675); // tick 1032, starts pendingQuick with carried Ctrl from 1000
    p.session('lock', 1000);
    p.session('unlock', 1016);
    p.advance(20);
    expect(p.events).toEqual([]);

    // Release carried Ctrl and verify a fresh post-unlock chord delivered before delayed lock+unlock survives.
    p.up(3675);
    p.up(29);
    p.advance(32); // now 1084
    p.down(29); // tick 1084
    p.down(3675); // tick 1084
    p.session('lock', 1052);
    p.session('unlock', 1068);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1098, 1084]]);
  } finally {
    p.close();
  }
});

test('a carried key released and re-pressed in the wake tick is accepted immediately', () => {
  const p = recordDispatches();
  try {
    p.down(29);
    p.session('lock', 1000);
    const carriedRelease = p.queueEdge(29, 'keyup');
    p.session('unlock', 1000);
    carriedRelease();
    // Re-pressed in the same 1000 tick after the observed release.
    p.down(29);
    p.up(3675);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 1014, 1000]]);
  } finally {
    p.close();
  }
});

test('buffered keydowns do not resolve a capture started or replaced after they arrived', async () => {
  const p = recordDispatches();
  try {
    hotkeys.hotkey = { ...DEFAULT_SETTINGS.hotkey, keycode: 100 };
    const firstCapture = startHotkeyCapture();
    p.session('suspend', 1000);
    p.advance(1);
    p.down(29);
    p.down(100);
    const secondCapture = startHotkeyCapture();
    await expect(firstCapture).rejects.toThrow('Hotkey capture replaced');
    p.session('resume', 1000);

    // Normal hotkey dispatch still ran for the buffered Ctrl+F17.
    expect(p.events).toEqual([['quick', 1001, 1001]]);

    // The newer capture was not resolved by the buffered F17; it resolves on the next keydown.
    p.up(100);
    p.up(29);
    p.advance(10);
    p.down(100);
    await expect(secondCapture).resolves.toMatchObject({
      hotkey: { keycode: 100, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false },
    });
  } finally {
    p.close();
  }
});

test('replayed pending Quick honors its original grace deadline against later buffered Shift', () => {
  const p = recordDispatches();
  try {
    p.session('suspend', 1000);
    p.advance(10); // 1010
    p.down(29);
    p.down(3675);
    p.advance(20); // 1030 (>= 14ms after 1010)
    p.down(42);
    p.session('resume', 1000);
    // The live path can switch to Long after Quick has started. Replay must
    // produce the same order when Shift was outside the grace period.
    expect(p.events).toEqual([['quick', 1030, 1010], ['long', 1030, 1030]]);
    p.up(42);
    p.up(3675);
    p.up(29);
    p.events.length = 0;

    // When Shift arrives before the 14ms grace deadline during buffering, Long still wins.
    p.advance(100); // 1130
    p.session('suspend', 1130);
    p.advance(10); // 1140
    p.down(29);
    p.down(3675);
    p.advance(9); // 1149 (< 14ms after 1140)
    p.down(42);
    p.advance(10); // 1159
    p.session('resume', 1130);
    expect(p.events).toEqual([['long', 1159, 1149]]);
  } finally {
    p.close();
  }
});

test('watchHotkeySession skips spawn off Windows and parses lines when injected as win32', () => {
  let spawns = 0;
  const offWin = realWatchHotkeySession(() => {}, () => {}, {
    platform: 'linux',
    spawn: (() => {
      spawns++;
      return new MockSessionHelper();
    }) as unknown as typeof childProcess.spawn,
    resolveHelperPath: () => 'mock-helper.exe',
  });
  offWin();
  expect(spawns).toBe(0);

  let helper!: MockSessionHelper;
  const received: Array<[string, number]> = [];
  const readyStates: boolean[] = [];
  const stop = realWatchHotkeySession(
    (event, tick) => received.push([event, tick]),
    ready => readyStates.push(ready),
    {
      platform: 'win32',
      spawn: (() => {
        spawns++;
        helper = new MockSessionHelper();
        return helper;
      }) as unknown as typeof childProcess.spawn,
      resolveHelperPath: () => 'mock-helper.exe',
    },
  );
  try {
    expect(spawns).toBe(1);
    helper.send('lock', 1200);
    expect(readyStates).toEqual([]);
    expect(received).toEqual([]);
    helper.send('ready');
    helper.send('lock', 1234);
    helper.send('unlock', 1250);
    expect(readyStates).toEqual([true]);
    expect(received).toEqual([['lock', 1234], ['unlock', 1250]]);
  } finally {
    stop();
  }
});

test('an inputless capture times out and the next capture works after the hook goes silent', async () => {
  const p = recordDispatches();
  try {
    silentHook = currentHook;
    const timedOut = startHotkeyCapture().then(() => 'captured', (error: Error) => error.message);
    p.down(100);
    p.advance(15_000);
    await Promise.resolve();
    expect(await Promise.race([timedOut, Promise.resolve('pending')])).toBe('Hotkey capture timed out. Try again.');

    const capture = startHotkeyCapture();
    p.down(100);
    expect(await Promise.race([capture, Promise.resolve('pending')])).toMatchObject({ hotkey: { keycode: 100 } });
    p.up(100);
    p.down(29);
    p.down(3675);
    p.advance(14);
    expect(p.events).toEqual([['quick', 16014, 16000]]);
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
    p.down(29);
    if (mode === 'long') p.down(42);
    p.down(3675);
    p.advance(14);
  };
  try {
    press();
    expect(p.events).toEqual([`start ${mode}`]);
    for (const event of ['lock', 'suspend', 'resume', 'unlock']) p.session(event);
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
  const down = (code: number, time: number) => currentHook?.emit('keydown', { ...keyEvent(code), time });
  const up = (code: number) => currentHook?.emit('keyup', keyEvent(code));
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
  }
});

describe('hotkey capture lifecycle', () => {
  test('cancellation rejects the pending capture and permits another capture', async () => {
    const p = recordDispatches();
    try {
      const pending = startHotkeyCapture();
      cancelHotkeyCapture();
      await expect(pending).rejects.toThrow('Hotkey capture cancelled');
      p.down(100);

      const next = startHotkeyCapture();
      p.down(99);
      await expect(next).resolves.toMatchObject({ hotkey: { keycode: 99 } });
    } finally {
      p.close();
    }
  });

  test('replacement rejects the first capture and only resolves the second', async () => {
    const p = recordDispatches();
    try {
      const first = startHotkeyCapture();
      const second = startHotkeyCapture();
      await expect(first).rejects.toThrow('Hotkey capture replaced');

      p.down(100);
      await expect(second).resolves.toMatchObject({ hotkey: { keycode: 100 } });
    } finally {
      p.close();
    }
  });
});
