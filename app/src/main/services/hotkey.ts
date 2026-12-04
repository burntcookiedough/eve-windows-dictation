import { UiohookKey, uIOhook } from 'uiohook-napi';
import type { UiohookKeyboardEvent } from 'uiohook-napi';
import { app, powerMonitor } from 'electron';
import type { Hotkey } from '../../shared/types.js';
import { getSetting } from './settings.js';
import { formatHotkey, isModifierKey } from './keycodes.js';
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
import { watchSessionConnection } from './hotkey-session.js';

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
let activeHook: typeof uIOhook | null = null;
let stopWatchingSession: (() => void) | null = null;
type Interruption = 'lock' | 'sleep' | 'disconnect';
const interruptions = new Set<Interruption>();
const downKeys = new Map<number, 'active' | 'carried'>();
let edgesOnly = false;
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

function heldModifiers(flags?: UiohookKeyboardEvent): ModifierState {
  const active = (keycode: number) => downKeys.get(keycode) === 'active';
  return {
    ctrl: active(UiohookKey.Ctrl) || active(UiohookKey.CtrlRight) || flags?.ctrlKey === true,
    alt: active(UiohookKey.Alt) || active(UiohookKey.AltRight) || flags?.altKey === true,
    shift: active(UiohookKey.Shift) || active(UiohookKey.ShiftRight) || flags?.shiftKey === true,
    meta: active(UiohookKey.Meta) || active(UiohookKey.MetaRight) || flags?.metaKey === true,
  };
}

function eventSnapshot(e: UiohookKeyboardEvent, flags?: UiohookKeyboardEvent): KeyEventSnapshot {
  return {
    keycode: e.keycode,
    modifiers: heldModifiers(flags),
    nowMs: Date.now(),
  };
}

function dispatchKeyDown(e: UiohookKeyboardEvent, snapshot: KeyEventSnapshot): void {
  const hotkeyAt = isPerfTraceEnabled() ? performance.now() : undefined;
  const keydownTick = e.time;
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

function onKeyUp(e: UiohookKeyboardEvent): void {
  const previous = downKeys.get(e.keycode);
  downKeys.delete(e.keycode);
  if (interruptions.size || (edgesOnly && previous !== 'active')) return;
  const snapshot = eventSnapshot(e);
  dispatchPendingQuick();
  longRecognizer.keyUp(snapshot);
  const action = quickRecognizer.keyUp(snapshot);
  if (action === 'hold-end') {
    log.debug('Hotkey hold end', { keycode: e.keycode });
    callbacks?.onHoldEnd();
  }
}

function onKeyDown(e: UiohookKeyboardEvent): void {
  if (interruptions.size) {
    downKeys.set(e.keycode, 'carried');
    return;
  }
  if (edgesOnly && downKeys.has(e.keycode)) return;
  downKeys.set(e.keycode, 'active');
  const snapshot = eventSnapshot(e, edgesOnly ? undefined : e);
  dispatchKeyDown(e, snapshot);
  captureKeyDown(snapshot);
}

function startHook(): void {
  // uiohook-napi binds each native start to this instance's emitter. A callback
  // already queued by an earlier start still targets its original instance.
  const Hook = uIOhook.constructor as new () => typeof uIOhook;
  const hook = new Hook();
  hook.on('keydown', e => {
    if (activeHook === hook) onKeyDown(e);
  });
  hook.on('keyup', e => {
    if (activeHook === hook) onKeyUp(e);
  });
  hook.start();
  activeHook = hook;
}

const onLock = () => interrupt('lock');
const onSuspend = () => interrupt('sleep');
const onUnlock = () => recover('lock');
const onResume = () => recover('sleep');

export function setupHotkeyService(hotkeyCallbacks: HotkeyCallbacks): void {
  callbacks = hotkeyCallbacks;
  startHook();
  const hotkey = getCurrentHotkey();
  log.info('Global keyboard hook started', { keycode: hotkey.keycode });

  powerMonitor.on('lock-screen', onLock);
  powerMonitor.on('suspend', onSuspend);
  powerMonitor.on('unlock-screen', onUnlock);
  powerMonitor.on('resume', onResume);
  stopWatchingSession = watchSessionConnection(connected => {
    if (connected) recover('disconnect');
    else interrupt('disconnect');
  });
  app.once('will-quit', unregisterHotkey);
}

function discardInterruptedGestures(): void {
  const endHold = !pendingQuick && quickRecognizer.isHolding;
  for (const key of downKeys.keys()) downKeys.set(key, 'carried');
  resetKeyState();
  if (endHold) callbacks?.onHoldEnd();
}

function interrupt(reason: Interruption): void {
  interruptions.add(reason);
  discardInterruptedGestures();
}

function recover(reason: Interruption): void {
  const wasInterrupted = interruptions.delete(reason);
  if (interruptions.size || (!wasInterrupted && edgesOnly && activeHook)) return;
  edgesOnly = true;
  discardInterruptedGestures();

  // Install a new queue synchronously at the first observed wake. Comparing
  // hook timestamps cannot separate pre-wake and fresh events in one tick.
  try {
    activeHook?.removeAllListeners();
    activeHook?.stop();
    activeHook = null;
    startHook();
  } catch {
    log.error('Could not restart the keyboard hook after session recovery');
  }
}

export function unregisterHotkey(): void {
  app.off('will-quit', unregisterHotkey);
  powerMonitor.off('lock-screen', onLock);
  powerMonitor.off('suspend', onSuspend);
  powerMonitor.off('unlock-screen', onUnlock);
  powerMonitor.off('resume', onResume);
  stopWatchingSession?.();
  stopWatchingSession = null;
  cancelHotkeyCapture();
  resetKeyState();
  downKeys.clear();
  interruptions.clear();
  edgesOnly = false;
  callbacks = null;
  if (activeHook) {
    const hook = activeHook;
    activeHook = null;
    hook.stop();
    log.info('Global keyboard hook stopped');
  }
}

/**
 * Discard pending gestures while keeping the observed key transitions.
 */
export function resetKeyState(): void {
  cancelPendingQuick();
  quickRecognizer.reset();
  longRecognizer.reset();
}

// --- Hotkey Capture ---

type HotkeyCaptureResult = { hotkey: Hotkey; displayName: string };

interface HotkeyCapture {
  resolve: (value: HotkeyCaptureResult) => void;
  reject: (reason?: unknown) => void;
}

let activeCapture: HotkeyCapture | null = null;

/**
 * Capture the next non-modifier press or supported modifier chord.
 * Returns a promise that resolves with the captured hotkey and its display name.
 */
export function startHotkeyCapture(): Promise<HotkeyCaptureResult> {
  activeCapture?.reject(new Error('Hotkey capture replaced'));

  return new Promise((resolve, reject) => {
    activeCapture = { resolve, reject };
  });
}

function captureKeyDown(snapshot: KeyEventSnapshot): void {
  const capture = activeCapture;
  if (!capture) return;
  const { keycode, modifiers } = snapshot;
  const hotkey = isModifierKey(keycode) ? captureModifierChord(snapshot) : {
    keycode,
    ctrlKey: modifiers.ctrl,
    altKey: modifiers.alt,
    shiftKey: modifiers.shift,
    metaKey: modifiers.meta,
  };
  if (!hotkey) return;
  const displayName = formatHotkey(hotkey);
  activeCapture = null;
  // An already-dispatched hold still needs its corresponding release.
  if (pendingQuick || !quickRecognizer.isHolding) quickRecognizer.reset();
  cancelPendingQuick();
  longRecognizer.reset();
  capture.resolve({ hotkey, displayName });
}

/**
 * Cancel an in-progress hotkey capture
 */
export function cancelHotkeyCapture(): void {
  activeCapture?.reject(new Error('Hotkey capture cancelled'));
  activeCapture = null;
}
