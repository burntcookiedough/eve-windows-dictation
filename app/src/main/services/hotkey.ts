import { uIOhook } from 'uiohook-napi';
import type { UiohookKeyboardEvent } from 'uiohook-napi';
import { app, powerMonitor } from 'electron';
import { uptime } from 'node:os';
import type { Hotkey } from '../../shared/types.js';
import { getSetting } from './settings.js';
import {
  formatHotkey,
  isAltKeycode,
  isCtrlKeycode,
  isMetaKeycode,
  isModifierKey,
  isShiftKeycode,
} from './keycodes.js';
import {
  captureModifierChord,
  getRequiredModifiers,
  HotkeyGestureRecognizer,
  includesModifiers,
  isHotkeyPrefix,
} from './hotkey-gesture.js';
import type { KeyEventSnapshot, ModifierState } from './hotkey-gesture.js';
import { createLogger } from '../lib/logger.js';
import { isPerfTraceEnabled } from './perf-trace.js';

const log = createLogger('Hotkey');

// The Shift-last trace in #169 took 9.07 ms to complete Long. A 14 ms
// timer leaves nearly 5 ms of margin and fits into one Windows timer tick.
const CHORD_GRACE_MS = 14;

// keydownTick is KBDLLHOOKSTRUCT.time from the low-level hook: the GetTickCount
// value of the keydown itself, on the same clock as foreground-change events.
interface HotkeyCallbacks {
  onHoldStart: (hotkeyAt: number | undefined, keydownTick: number) => boolean;
  onHoldEnd: () => void;
  onDoubleTap: (hotkeyAt: number | undefined, keydownTick: number) => boolean;
  onLongShortcut: (hotkeyAt: number | undefined, keydownTick: number) => boolean;
}

let callbacks: HotkeyCallbacks | null = null;
let isStarted = false;
let hookRestartTick: number | null = null;
const keysDownSinceRestart = new Map<number, number>();
let heldCtrl = false;
let heldAlt = false;
let heldShift = false;
let heldMeta = false;
const quickRecognizer = new HotkeyGestureRecognizer();
const longRecognizer = new HotkeyGestureRecognizer();
let pendingQuick: { timer: ReturnType<typeof setTimeout>; dispatch: () => void } | null = null;

function cancelPendingQuick(): void {
  if (pendingQuick) clearTimeout(pendingQuick.timer);
  pendingQuick = null;
}

function dispatchPendingQuick(): void {
  const pending = pendingQuick;
  cancelPendingQuick();
  pending?.dispatch();
}

// Current hotkey configuration (read from settings on each key event)
function getCurrentHotkey(): Hotkey {
  return getSetting('hotkey');
}

function getCurrentLongHotkey(): Hotkey {
  return getSetting('longHotkey');
}

function updateHeldModifiers(e: UiohookKeyboardEvent, isDown: boolean): void {
  if (isCtrlKeycode(e.keycode)) heldCtrl = isDown;
  if (isAltKeycode(e.keycode)) heldAlt = isDown;
  if (isShiftKeycode(e.keycode)) heldShift = isDown;
  if (isMetaKeycode(e.keycode)) heldMeta = isDown;
}

function currentModifiers(e: UiohookKeyboardEvent): ModifierState {
  return {
    ctrl: heldCtrl || e.ctrlKey,
    alt: heldAlt || e.altKey,
    shift: heldShift || e.shiftKey,
    meta: heldMeta || e.metaKey,
  };
}

function heldModifiers(): ModifierState {
  return {
    ctrl: heldCtrl,
    alt: heldAlt,
    shift: heldShift,
    meta: heldMeta,
  };
}

function eventSnapshot(e: UiohookKeyboardEvent): KeyEventSnapshot {
  return {
    keycode: e.keycode,
    modifiers: currentModifiers(e),
    nowMs: Date.now(),
  };
}

function keyUpSnapshot(e: UiohookKeyboardEvent): KeyEventSnapshot {
  return {
    keycode: e.keycode,
    modifiers: heldModifiers(),
    nowMs: Date.now(),
  };
}

function currentTick(): number {
  return Math.round(uptime() * 1000);
}

function recoverEventTick(eventTick: number | undefined, now = currentTick()): number {
  if (typeof eventTick !== 'number' || !Number.isFinite(eventTick)) return now;
  // On Windows, Node's uptime uses GetTickCount64. Recover the event's full
  // tick using its 32-bit age so the comparison also works across wraparound.
  const age = (now - eventTick) >>> 0;
  return now - age;
}

function isStaleKeyDown(eventTick: number): boolean {
  return hookRestartTick !== null && eventTick < hookRestartTick;
}

function recordKeyDownSinceRestart(keycode: number, eventTick: number): void {
  if (hookRestartTick === null) return;
  const downTick = keysDownSinceRestart.get(keycode);
  if (downTick === undefined || eventTick > downTick) {
    keysDownSinceRestart.set(keycode, eventTick);
  }
}

function isStaleKeyUp(keycode: number, eventTick: number): boolean {
  if (hookRestartTick === null) return false;
  const downTick = keysDownSinceRestart.get(keycode);
  return downTick === undefined || eventTick < downTick;
}

export function setupHotkeyService(hotkeyCallbacks: HotkeyCallbacks): void {
  callbacks = hotkeyCallbacks;
  hookRestartTick = null;
  keysDownSinceRestart.clear();

  uIOhook.on('keydown', (e) => {
    if (!isStarted) return;
    const eventTick = recoverEventTick(e.time);
    if (isStaleKeyDown(eventTick)) return;
    recordKeyDownSinceRestart(e.keycode, eventTick);
    const hotkeyAt = isPerfTraceEnabled() ? performance.now() : undefined;
    const keydownTick = e.time;
    updateHeldModifiers(e, true);
    const snapshot = eventSnapshot(e);
    const longHotkey = getCurrentLongHotkey();
    const longAction = longRecognizer.keyDown(snapshot, longHotkey);
    if (longAction === 'hold-start' || longAction === 'double-tap') {
      if (pendingQuick) {
        cancelPendingQuick();
        quickRecognizer.rejectActivePress();
      } else {
        quickRecognizer.reset();
      }
      log.debug('Long hotkey', { keycode: e.keycode });
      if (callbacks?.onLongShortcut(hotkeyAt, keydownTick) === false) longRecognizer.rejectActivePress();
      return;
    }

    if (pendingQuick) {
      if (!isModifierKey(e.keycode) || !includesModifiers(getRequiredModifiers(longHotkey), snapshot.modifiers)) {
        dispatchPendingQuick();
      }
      return;
    }

    const quickHotkey = getCurrentHotkey();
    const action = quickRecognizer.keyDown(snapshot, quickHotkey);
    if (action !== 'hold-start' && action !== 'double-tap') return;

    // Keep the original input time for tap detection, tracing and foreground verification.
    const dispatch = () => {
      const isHold = action === 'hold-start';
      log.debug(isHold ? 'Hotkey hold start' : 'Hotkey double tap', { keycode: snapshot.keycode });
      const accepted = isHold ? callbacks?.onHoldStart(hotkeyAt, keydownTick) : callbacks?.onDoubleTap(hotkeyAt, keydownTick);
      if (accepted === false) quickRecognizer.rejectActivePress();
    };
    if (isHotkeyPrefix(quickHotkey, longHotkey)) {
      pendingQuick = { timer: setTimeout(dispatchPendingQuick, CHORD_GRACE_MS), dispatch };
    } else {
      dispatch();
    }
  });

  uIOhook.on('keyup', (e) => {
    if (!isStarted) return;
    const eventTick = recoverEventTick(e.time);
    if (isStaleKeyUp(e.keycode, eventTick)) return;
    keysDownSinceRestart.delete(e.keycode);
    updateHeldModifiers(e, false);
    const snapshot = keyUpSnapshot(e);
    dispatchPendingQuick();
    longRecognizer.keyUp(snapshot);
    const action = quickRecognizer.keyUp(snapshot);
    if (action === 'hold-end') {
      log.debug('Hotkey hold end', { keycode: e.keycode });
      callbacks?.onHoldEnd();
    }
  });

  // Start the hook
  uIOhook.start();
  isStarted = true;
  const hotkey = getCurrentHotkey();
  log.info('Global keyboard hook started', { keycode: hotkey.keycode });

  powerMonitor.on('lock-screen', resetSessionKeyState);
  powerMonitor.on('suspend', resetSessionKeyState);
  powerMonitor.on('unlock-screen', restoreSessionKeyState);
  powerMonitor.on('resume', restoreSessionKeyState);

  // Clean up on app quit
  app.on('will-quit', () => {
    unregisterHotkey();
  });
}

function resetSessionKeyState(): void {
  const endHold = !pendingQuick && quickRecognizer.isHolding;
  resetKeyState();
  if (endHold) callbacks?.onHoldEnd();
}

function restoreSessionKeyState(): void {
  resetSessionKeyState();
  // The native hook also caches modifier flags. Restarting makes libuiohook
  // sample Windows again even if it missed a key-up on the other desktop.
  try {
    if (isStarted) {
      uIOhook.stop();
      isStarted = false;
    }
    // Callbacks from the stopped hook can still arrive on the JS queue.
    hookRestartTick = currentTick();
    keysDownSinceRestart.clear();
    uIOhook.start();
    isStarted = true;
  } catch (error) {
    log.error('Could not restart the global keyboard hook', { error });
  }
}

export function unregisterHotkey(): void {
  powerMonitor.off('lock-screen', resetSessionKeyState);
  powerMonitor.off('suspend', resetSessionKeyState);
  powerMonitor.off('unlock-screen', restoreSessionKeyState);
  powerMonitor.off('resume', restoreSessionKeyState);
  hookRestartTick = null;
  keysDownSinceRestart.clear();
  resetKeyState();
  if (isStarted) {
    isStarted = false;
    uIOhook.stop();
    log.info('Global keyboard hook stopped');
  }
}

/**
 * Reset the key state (useful when hotkey changes while key is held)
 */
export function resetKeyState(): void {
  cancelPendingQuick();
  quickRecognizer.reset();
  longRecognizer.reset();
  heldCtrl = false;
  heldAlt = false;
  heldShift = false;
  heldMeta = false;
}

// --- Hotkey Capture ---

type HotkeyCaptureResult = { hotkey: Hotkey; displayName: string };

interface HotkeyCapture {
  listener: (e: UiohookKeyboardEvent) => void;
  resolve: (value: HotkeyCaptureResult) => void;
  reject: (reason?: unknown) => void;
  startedAtTick: number;
}

let activeCapture: HotkeyCapture | null = null;

/**
 * Start capturing a hotkey. The next non-modifier key press will be captured.
 * Returns a promise that resolves with the captured hotkey and its display name.
 */
export function startHotkeyCapture(): Promise<HotkeyCaptureResult> {
  if (activeCapture) {
    rejectCapturedHotkey(activeCapture, 'replaced');
  }

  return new Promise((resolve, reject) => {
    const capture: HotkeyCapture = {
      listener: () => undefined,
      resolve,
      reject,
      startedAtTick: currentTick(),
    };

    capture.listener = (e: UiohookKeyboardEvent) => {
      const eventTick = recoverEventTick(e.time);
      const minTick = hookRestartTick === null ? capture.startedAtTick : Math.max(capture.startedAtTick, hookRestartTick);
      // Queued events from an older capture or hook must not resolve this request.
      if (activeCapture !== capture || eventTick < minTick) {
        return;
      }

      if (isModifierKey(e.keycode)) {
        const modifierHotkey = captureModifierChord(eventSnapshot(e));
        if (!modifierHotkey) {
          return;
        }

        resolveCapturedHotkey(capture, modifierHotkey);
        return;
      }

      const hotkey: Hotkey = {
        keycode: e.keycode,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
      };

      resolveCapturedHotkey(capture, hotkey);
    };

    activeCapture = capture;
    uIOhook.on('keydown', capture.listener);
  });
}

function resolveCapturedHotkey(
  capture: HotkeyCapture,
  hotkey: Hotkey,
): void {
  if (activeCapture !== capture) {
    return;
  }

  const displayName = formatHotkey(hotkey);

  uIOhook.off('keydown', capture.listener);
  activeCapture = null;

  resetKeyState();
  capture.resolve({ hotkey, displayName });
}

function rejectCapturedHotkey(capture: HotkeyCapture, reason: 'cancelled' | 'replaced'): void {
  if (activeCapture !== capture) {
    return;
  }

  uIOhook.off('keydown', capture.listener);
  activeCapture = null;
  capture.reject(new Error(`Hotkey capture ${reason}`));
}

/**
 * Cancel an in-progress hotkey capture
 */
export function cancelHotkeyCapture(): void {
  if (activeCapture) {
    rejectCapturedHotkey(activeCapture, 'cancelled');
  }
}
