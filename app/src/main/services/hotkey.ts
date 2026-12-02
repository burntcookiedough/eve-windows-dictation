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
import { MODIFIER_MASK, MODIFIER_RESAMPLE_TIMEOUT_MS, pasteHelper, type PhysicalModifierState } from './paste-helper.js';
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

type PendingRecoveryEvent =
  | { kind: 'keydown'; event: UiohookKeyboardEvent; eventTick: number | null; hotkeyAt: number | undefined; nowMs: number }
  | { kind: 'keyup'; event: UiohookKeyboardEvent; eventTick: number | null; nowMs: number }
  | { kind: 'capture'; capture: HotkeyCapture; event: UiohookKeyboardEvent; eventTick: number | null; nowMs: number };

let callbacks: HotkeyCallbacks | null = null;
let isStarted = false;
let trustHookModifierFlags = true;
const heldModifierKeys = new Set<number>();
let recoveryGeneration = 0;
let recoveryPending = false;
let recoveryTick: number | null = null;
let resampleTick: number | null = null;
let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
let pendingRecoveryEvents: PendingRecoveryEvent[] = [];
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

// Before the first resampled recovery, libuiohook's initial e.*Key flags reflect
// modifiers held at startup. After a resampled recovery, ignore e.*Key because
// libuiohook can retain stale flags when a modifier releases on another desktop.
function heldModifiers(): ModifierState {
  return {
    ctrl: heldModifierKeys.has(UiohookKey.Ctrl) || heldModifierKeys.has(UiohookKey.CtrlRight),
    alt: heldModifierKeys.has(UiohookKey.Alt) || heldModifierKeys.has(UiohookKey.AltRight),
    shift: heldModifierKeys.has(UiohookKey.Shift) || heldModifierKeys.has(UiohookKey.ShiftRight),
    meta: heldModifierKeys.has(UiohookKey.Meta) || heldModifierKeys.has(UiohookKey.MetaRight),
  };
}

function currentModifiers(e: UiohookKeyboardEvent): ModifierState {
  const held = heldModifiers();
  if (!trustHookModifierFlags) return held;
  return {
    ctrl: held.ctrl || e.ctrlKey,
    alt: held.alt || e.altKey,
    shift: held.shift || e.shiftKey,
    meta: held.meta || e.metaKey,
  };
}

function eventSnapshot(e: UiohookKeyboardEvent, nowMs = Date.now()): KeyEventSnapshot {
  return {
    keycode: e.keycode,
    modifiers: currentModifiers(e),
    nowMs,
  };
}

function keyUpSnapshot(e: UiohookKeyboardEvent, nowMs = Date.now()): KeyEventSnapshot {
  return {
    keycode: e.keycode,
    modifiers: heldModifiers(),
    nowMs,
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

function isStaleRecoveryEvent(e: UiohookKeyboardEvent, eventTick = recoverEventTick(e.time)): boolean {
  if (recoveryTick === null || resampleTick === null || eventTick === null) return false;
  if (eventTick < recoveryTick) return true;
  return isModifierKey(e.keycode) && eventTick < resampleTick;
}

function clearRecoveryState(): void {
  recoveryGeneration += 1;
  recoveryPending = false;
  recoveryTick = null;
  resampleTick = null;
  if (recoveryTimer) {
    clearTimeout(recoveryTimer);
    recoveryTimer = null;
  }
  pendingRecoveryEvents = [];
}

function finishRecovery(generation: number, sample: PhysicalModifierState | null): void {
  if (!isStarted || !recoveryPending || generation !== recoveryGeneration) return;
  recoveryPending = false;
  if (recoveryTimer) {
    clearTimeout(recoveryTimer);
    recoveryTimer = null;
  }
  const queued = pendingRecoveryEvents;
  pendingRecoveryEvents = [];
  if (sample) {
    trustHookModifierFlags = false;
    resampleTick = recoveryTick === null ? sample.tick : Math.max(sample.tick, recoveryTick + 1);
    for (const [keycode, bit] of MODIFIER_KEY_MASKS) {
      if ((sample.mask & bit) !== 0) heldModifierKeys.add(keycode);
      else heldModifierKeys.delete(keycode);
    }
  } else {
    // No physical sample available: fail safe toward PR-base behavior with no tick drops.
    recoveryGeneration += 1;
    recoveryTick = null;
    resampleTick = null;
  }
  for (const item of queued) {
    if (!isStarted || recoveryPending) break;
    if (item.kind === 'keydown') handleKeyDown(item.event, item.eventTick, item.hotkeyAt, item.nowMs);
    else if (item.kind === 'keyup') handleKeyUp(item.event, item.eventTick, item.nowMs);
    else handleCaptureKeyDown(item.capture, item.event, item.eventTick, item.nowMs);
  }
}

function handleKeyDown(
  e: UiohookKeyboardEvent,
  eventTick: number | null,
  hotkeyAt: number | undefined,
  nowMs: number,
): void {
  if (isStaleRecoveryEvent(e, eventTick)) return;
  const keydownTick = e.time;
  updateHeldModifiers(e, true);
  const snapshot = eventSnapshot(e, nowMs);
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
}

function handleKeyUp(e: UiohookKeyboardEvent, eventTick: number | null, nowMs: number): void {
  if (isStaleRecoveryEvent(e, eventTick)) return;
  updateHeldModifiers(e, false);
  const snapshot = keyUpSnapshot(e, nowMs);
  dispatchPendingQuick();
  longRecognizer.keyUp(snapshot);
  const action = quickRecognizer.keyUp(snapshot);
  if (action === 'hold-end') {
    log.debug('Hotkey hold end', { keycode: e.keycode });
    callbacks?.onHoldEnd();
  }
}

export function setupHotkeyService(hotkeyCallbacks: HotkeyCallbacks): void {
  callbacks = hotkeyCallbacks;
  trustHookModifierFlags = true;
  clearRecoveryState();

  uIOhook.on('keydown', (e) => {
    if (!isStarted) return;
    const eventTick = recoverEventTick(e.time);
    const hotkeyAt = isPerfTraceEnabled() ? performance.now() : undefined;
    const nowMs = Date.now();
    if (recoveryPending) {
      pendingRecoveryEvents.push({ kind: 'keydown', event: e, eventTick, hotkeyAt, nowMs });
      return;
    }
    handleKeyDown(e, eventTick, hotkeyAt, nowMs);
  });

  uIOhook.on('keyup', (e) => {
    if (!isStarted) return;
    const eventTick = recoverEventTick(e.time);
    const nowMs = Date.now();
    if (recoveryPending) {
      pendingRecoveryEvents.push({ kind: 'keyup', event: e, eventTick, nowMs });
      return;
    }
    handleKeyUp(e, eventTick, nowMs);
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
  recoveryPending = true;
  recoveryTick = currentTick();
  recoveryTimer = setTimeout(() => {
    finishRecovery(generation, null);
  }, MODIFIER_RESAMPLE_TIMEOUT_MS);
  recoveryTimer.unref?.();
  // Resample physical modifier state without restarting the hook, holding key
  // events until the physical state is seeded so gesture selection sees it.
  void pasteHelper.modifierState().then(sample => {
    finishRecovery(generation, sample);
  }).catch(() => {
    finishRecovery(generation, null);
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

function handleCaptureKeyDown(
  capture: HotkeyCapture,
  e: UiohookKeyboardEvent,
  eventTick: number | null,
  nowMs: number,
): void {
  // A key event already queued for an older request or before recovery must not resolve this one.
  if (activeCapture !== capture || isStaleRecoveryEvent(e, eventTick)) {
    return;
  }

  if (isModifierKey(e.keycode)) {
    const modifierHotkey = captureModifierChord(eventSnapshot(e, nowMs));
    if (!modifierHotkey) {
      return;
    }

    resolveCapturedHotkey(capture, modifierHotkey);
    return;
  }

  const modifiers = isStarted
    ? currentModifiers(e)
    : { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey };
  const hotkey: Hotkey = {
    keycode: e.keycode,
    ctrlKey: modifiers.ctrl,
    altKey: modifiers.alt,
    shiftKey: modifiers.shift,
    metaKey: modifiers.meta,
  };

  resolveCapturedHotkey(capture, hotkey);
}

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
      const eventTick = recoverEventTick(e.time);
      const nowMs = Date.now();
      if (isStarted && recoveryPending) {
        pendingRecoveryEvents.push({ kind: 'capture', capture, event: e, eventTick, nowMs });
        return;
      }
      handleCaptureKeyDown(capture, e, eventTick, nowMs);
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
