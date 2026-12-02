import { uIOhook, UiohookKey } from 'uiohook-napi';
import type { UiohookKeyboardEvent } from 'uiohook-napi';
import { app, powerMonitor } from 'electron';
import { uptime } from 'node:os';
import type { Hotkey } from '../../shared/types.js';
import { getSetting } from './settings.js';
import {
  formatHotkey,
  isModifierKey,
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
import { MODIFIER_MASK, pasteHelper, type PhysicalModifierState } from './paste-helper.js';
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

const MODIFIER_KEY_MASKS: ReadonlyArray<readonly [keycode: number, bit: number]> = [
  [UiohookKey.Ctrl, MODIFIER_MASK.Ctrl],
  [UiohookKey.CtrlRight, MODIFIER_MASK.CtrlRight],
  [UiohookKey.Alt, MODIFIER_MASK.Alt],
  [UiohookKey.AltRight, MODIFIER_MASK.AltRight],
  [UiohookKey.Shift, MODIFIER_MASK.Shift],
  [UiohookKey.ShiftRight, MODIFIER_MASK.ShiftRight],
  [UiohookKey.Meta, MODIFIER_MASK.Meta],
  [UiohookKey.MetaRight, MODIFIER_MASK.MetaRight],
];

let callbacks: HotkeyCallbacks | null = null;
let isStarted = false;
const heldModifierKeys = new Set<number>();
let recoveryGeneration = 0;
let recoveryTick: number | null = null;
let resampleTick: number | null = null;
const modifierChangesSinceRecovery = new Map<number, { isDown: boolean; tick: number }>();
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
  if (!isModifierKey(e.keycode)) return;
  if (isDown) heldModifierKeys.add(e.keycode);
  else heldModifierKeys.delete(e.keycode);
}

// Track modifier state in Eve rather than reading libuiohook's e.*Key flags,
// because libuiohook keeps stale flags after a modifier releases on another desktop.
function heldModifiers(): ModifierState {
  return {
    ctrl: heldModifierKeys.has(UiohookKey.Ctrl) || heldModifierKeys.has(UiohookKey.CtrlRight),
    alt: heldModifierKeys.has(UiohookKey.Alt) || heldModifierKeys.has(UiohookKey.AltRight),
    shift: heldModifierKeys.has(UiohookKey.Shift) || heldModifierKeys.has(UiohookKey.ShiftRight),
    meta: heldModifierKeys.has(UiohookKey.Meta) || heldModifierKeys.has(UiohookKey.MetaRight),
  };
}

function eventSnapshot(e: UiohookKeyboardEvent): KeyEventSnapshot {
  return {
    keycode: e.keycode,
    modifiers: heldModifiers(),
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

function recoverEventTick(eventTick: number | undefined, now = currentTick()): number | null {
  if (typeof eventTick !== 'number' || !Number.isFinite(eventTick)) return null;
  // KBDLLHOOKSTRUCT.time is a 32-bit GetTickCount value. Signed 32-bit delta
  // recovers the 64-bit tick across 49.7-day wraparound and small clock skew.
  const delta = ((eventTick >>> 0) - (now >>> 0)) | 0;
  return now + delta;
}

function isStaleKeyDown(e: UiohookKeyboardEvent, eventTick = recoverEventTick(e.time)): boolean {
  if (recoveryTick === null || eventTick === null) return false;
  if (eventTick < recoveryTick) return true;
  if (!isModifierKey(e.keycode)) return false;
  const minModifierTick = resampleTick ?? (recoveryTick + 1);
  return eventTick < minModifierTick;
}

function isStaleKeyUp(e: UiohookKeyboardEvent, eventTick = recoverEventTick(e.time)): boolean {
  if (recoveryTick === null || eventTick === null) return false;
  if (eventTick < recoveryTick) return true;
  if (!isModifierKey(e.keycode)) return false;
  return resampleTick !== null && eventTick < resampleTick;
}

function recordRecoveryModifierChange(keycode: number, isDown: boolean, eventTick: number | null): void {
  if (recoveryTick === null || resampleTick !== null || eventTick === null || !isModifierKey(keycode)) return;
  const previous = modifierChangesSinceRecovery.get(keycode);
  if (!previous || eventTick >= previous.tick) {
    modifierChangesSinceRecovery.set(keycode, { isDown, tick: eventTick });
  }
}

function clearRecoveryState(): void {
  recoveryGeneration += 1;
  recoveryTick = null;
  resampleTick = null;
  modifierChangesSinceRecovery.clear();
}

function applyResampledModifiers(sample: PhysicalModifierState): void {
  resampleTick = recoveryTick === null ? sample.tick : Math.max(sample.tick, recoveryTick + 1);
  for (const [keycode, bit] of MODIFIER_KEY_MASKS) {
    const change = modifierChangesSinceRecovery.get(keycode);
    if (change && change.tick >= sample.tick) {
      if (change.isDown) heldModifierKeys.add(keycode);
      else heldModifierKeys.delete(keycode);
    } else if ((sample.mask & bit) !== 0) {
      heldModifierKeys.add(keycode);
    } else {
      heldModifierKeys.delete(keycode);
    }
  }
  modifierChangesSinceRecovery.clear();
}

export function setupHotkeyService(hotkeyCallbacks: HotkeyCallbacks): void {
  callbacks = hotkeyCallbacks;
  clearRecoveryState();

  uIOhook.on('keydown', (e) => {
    if (!isStarted) return;
    const eventTick = recoverEventTick(e.time);
    if (isStaleKeyDown(e, eventTick)) return;
    recordRecoveryModifierChange(e.keycode, true, eventTick);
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
    if (isStaleKeyUp(e, eventTick)) return;
    recordRecoveryModifierChange(e.keycode, false, eventTick);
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
  powerMonitor.on('unlock-screen', recoverSessionKeyState);
  powerMonitor.on('resume', recoverSessionKeyState);

  // Clean up on app quit
  app.on('will-quit', () => {
    unregisterHotkey();
  });
}

function resetSessionKeyState(): void {
  clearRecoveryState();
  const endHold = !pendingQuick && quickRecognizer.isHolding;
  resetKeyState({ keepRejectedPresses: true });
  if (endHold) callbacks?.onHoldEnd();
}

function recoverSessionKeyState(): void {
  resetSessionKeyState();
  const generation = recoveryGeneration;
  recoveryTick = currentTick();
  // Resample physical modifier state without restarting the hook, avoiding
  // stop/start callback races while seeding modifiers held across recovery.
  void pasteHelper.modifierState().then(sample => {
    if (!isStarted || generation !== recoveryGeneration) return;
    if (sample) {
      applyResampledModifiers(sample);
    } else {
      if (recoveryTick !== null) resampleTick = recoveryTick + 1;
      modifierChangesSinceRecovery.clear();
    }
  }).catch(() => {
    if (!isStarted || generation !== recoveryGeneration) return;
    if (recoveryTick !== null) resampleTick = recoveryTick + 1;
    modifierChangesSinceRecovery.clear();
  });
}

export function unregisterHotkey(): void {
  powerMonitor.off('lock-screen', resetSessionKeyState);
  powerMonitor.off('suspend', resetSessionKeyState);
  powerMonitor.off('unlock-screen', recoverSessionKeyState);
  powerMonitor.off('resume', recoverSessionKeyState);
  clearRecoveryState();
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
export function resetKeyState(options: { keepRejectedPresses?: boolean } = {}): void {
  cancelPendingQuick();
  if (options.keepRejectedPresses) {
    // Lock/resume: a rejected press must not restart on auto-repeat while still held.
    quickRecognizer.resetKeepingRejectedPress();
    longRecognizer.resetKeepingRejectedPress();
  } else {
    quickRecognizer.reset();
    longRecognizer.reset();
  }
  heldModifierKeys.clear();
}

// --- Hotkey Capture ---

type HotkeyCaptureResult = { hotkey: Hotkey; displayName: string };

interface HotkeyCapture {
  listener: (e: UiohookKeyboardEvent) => void;
  resolve: (value: HotkeyCaptureResult) => void;
  reject: (reason?: unknown) => void;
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
    };

    capture.listener = (e: UiohookKeyboardEvent) => {
      // A key event already queued for an older request or before recovery must not resolve this one.
      if (activeCapture !== capture || isStaleKeyDown(e)) {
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

      const modifiers = isStarted
        ? heldModifiers()
        : { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey };
      const hotkey: Hotkey = {
        keycode: e.keycode,
        ctrlKey: modifiers.ctrl,
        altKey: modifiers.alt,
        shiftKey: modifiers.shift,
        metaKey: modifiers.meta,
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
