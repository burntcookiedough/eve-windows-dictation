import { UiohookKey, uIOhook } from 'uiohook-napi';
import type { UiohookKeyboardEvent } from 'uiohook-napi';
import { app, powerMonitor } from 'electron';
import { uptime } from 'node:os';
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
import { watchHotkeySession, type HotkeySessionEvent } from './hotkey-session.js';

const log = createLogger('Hotkey');

// The Shift-last trace in #169 took 9.07 ms to complete Long. A 14 ms
// timer leaves nearly 5 ms of margin and fits into one Windows timer tick.
const CHORD_GRACE_MS = 14;
const MAX_BUFFERED_EDGES = 128;
const HOOK_RETRY_MS = 250;
const CAPTURE_TIMEOUT_MS = 15_000;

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
let hookToStop: typeof uIOhook | null = null;
let hookRetry: ReturnType<typeof setTimeout> | null = null;
let stopWatchingSession: (() => void) | null = null;
let nativeSessionReady = false;
type Interruption = 'lock' | 'sleep' | 'disconnect';
const interruptions = new Map<Interruption, number>();
let electronLocked = false;
let electronSuspended = false;
let electronUnlockTick: number | null = null;
let electronResumeTick: number | null = null;
const electronPauseTicks = new Map<Interruption, number>();
const nativeWakeTicks = new Map<Interruption, number>();
let pendingWakeTick: number | null = null;
let interruptionStartTick: number | null = null;
const downKeys = new Map<number, { state: 'active' | 'carried'; tick: number; releasedAt?: number }>();
const lastReleaseTicks = new Map<number, number>();
const bufferedEdges: {
  event: UiohookKeyboardEvent;
  down: boolean;
  nowMs: number;
  eventTick: number;
  capture: HotkeyCapture | null;
}[] = [];
let edgesOnly = false;
let wakeTick: number | null = null;
const releasedDuringWake = new Set<number>();
const quickRecognizer = new HotkeyGestureRecognizer();
const longRecognizer = new HotkeyGestureRecognizer();
let quickGestureTick: number | null = null;
let longGestureTick: number | null = null;
let pendingQuick: {
  timer: ReturnType<typeof setTimeout>;
  dispatch: () => void;
  deadlineMs: number;
} | null = null;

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
  const active = (keycode: number) => downKeys.get(keycode)?.state === 'active';
  return {
    ctrl: active(UiohookKey.Ctrl) || active(UiohookKey.CtrlRight) || flags?.ctrlKey === true,
    alt: active(UiohookKey.Alt) || active(UiohookKey.AltRight) || flags?.altKey === true,
    shift: active(UiohookKey.Shift) || active(UiohookKey.ShiftRight) || flags?.shiftKey === true,
    meta: active(UiohookKey.Meta) || active(UiohookKey.MetaRight) || flags?.metaKey === true,
  };
}

function modifierGroupTick(primary: number, secondary: number): number | null {
  const first = downKeys.get(primary);
  const second = downKeys.get(secondary);
  const firstTick = first?.state === 'active' ? first.tick : null;
  const secondTick = second?.state === 'active' ? second.tick : null;
  if (firstTick === null) return secondTick;
  if (secondTick === null) return firstTick;
  return Math.max(firstTick, secondTick);
}

function gestureStartTick(eventTick: number, hotkey: Hotkey): number {
  const required = getRequiredModifiers(hotkey);
  let oldest = eventTick;
  const check = (needed: boolean, primary: number, secondary: number) => {
    if (!needed) return;
    const tick = modifierGroupTick(primary, secondary);
    oldest = Math.min(oldest, tick ?? 0);
  };
  check(required.ctrl, UiohookKey.Ctrl, UiohookKey.CtrlRight);
  check(required.alt, UiohookKey.Alt, UiohookKey.AltRight);
  check(required.shift, UiohookKey.Shift, UiohookKey.ShiftRight);
  check(required.meta, UiohookKey.Meta, UiohookKey.MetaRight);
  return oldest;
}

function eventSnapshot(e: UiohookKeyboardEvent, nowMs: number, flags?: UiohookKeyboardEvent): KeyEventSnapshot {
  return {
    keycode: e.keycode,
    modifiers: heldModifiers(flags),
    nowMs,
  };
}

function dispatchKeyDown(e: UiohookKeyboardEvent, snapshot: KeyEventSnapshot, eventTick: number): void {
  const hotkeyAt = isPerfTraceEnabled() ? performance.now() : undefined;
  const keydownTick = e.time;
  const longHotkey = getCurrentLongHotkey();
  const longAction = longRecognizer.keyDown(snapshot, longHotkey);
  if (longAction === 'hold-start' || longAction === 'double-tap') {
    longGestureTick = gestureStartTick(eventTick, longHotkey);
    if (pendingQuick) {
      cancelPendingQuick();
      quickRecognizer.rejectActivePress();
    } else {
      quickRecognizer.reset();
    }
    quickGestureTick = null;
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
  quickGestureTick = gestureStartTick(eventTick, quickHotkey);

  // Keep the original input time for tap detection, tracing and foreground verification.
  const dispatch = () => {
    const isHold = action === 'hold-start';
    log.debug(isHold ? 'Hotkey hold start' : 'Hotkey double tap', { keycode: snapshot.keycode });
    const accepted = isHold ? callbacks?.onHoldStart(hotkeyAt, keydownTick) : callbacks?.onDoubleTap(hotkeyAt, keydownTick);
    if (accepted === false) quickRecognizer.rejectActivePress();
  };
  if (isHotkeyPrefix(quickHotkey, longHotkey)) {
    const deadlineMs = snapshot.nowMs + CHORD_GRACE_MS;
    pendingQuick = {
      timer: setTimeout(() => {
        if (!interruptions.size) dispatchPendingQuick();
      }, Math.max(0, deadlineMs - Date.now())),
      dispatch,
      deadlineMs,
    };
  } else {
    dispatch();
  }
}

function dispatchKeyUp(e: UiohookKeyboardEvent, nowMs: number): void {
  const snapshot = eventSnapshot(e, nowMs);
  dispatchPendingQuick();
  longRecognizer.keyUp(snapshot);
  const action = quickRecognizer.keyUp(snapshot);
  if (action === 'hold-end') {
    log.debug('Hotkey hold end', { keycode: e.keycode });
    callbacks?.onHoldEnd();
  }
}

function expandEventTick(eventTick: number | undefined, nowTick = currentTick()): number {
  if (typeof eventTick !== 'number' || !Number.isFinite(eventTick)) return nowTick;
  // Expand the hook's 32-bit tick relative to current 64-bit uptime, so a
  // wrap or a long idle after wake cannot turn fresh input into old input.
  const age = ((nowTick >>> 0) - (eventTick >>> 0)) >>> 0;
  return nowTick - age;
}

function trackCarriedEdge(event: UiohookKeyboardEvent, down: boolean, eventTick: number): void {
  if (down) {
    downKeys.set(event.keycode, { state: 'carried', tick: eventTick });
    lastReleaseTicks.delete(event.keycode);
  } else {
    downKeys.delete(event.keycode);
    lastReleaseTicks.set(event.keycode, eventTick);
  }
}

function handleEdge(
  event: UiohookKeyboardEvent,
  down: boolean,
  nowMs = Date.now(),
  capture: HotkeyCapture | null = activeCapture,
  eventTick = expandEventTick(event.time),
): void {
  if (interruptions.size) {
    // Keep the recent input in order when the hook delivers it before JS sees
    // the wake notification. Older overflow still tracks releases and repeats.
    const oldest = bufferedEdges.length === MAX_BUFFERED_EDGES ? bufferedEdges.shift() : undefined;
    if (oldest) trackCarriedEdge(oldest.event, oldest.down, oldest.eventTick);
    bufferedEdges.push({ event, down, nowMs, eventTick, capture });
    return;
  }

  if (pendingQuick && nowMs >= pendingQuick.deadlineMs) {
    dispatchPendingQuick();
  }

  if (wakeTick !== null) {
    if (eventTick < wakeTick) {
      trackCarriedEdge(event, down, eventTick);
      if (down) releasedDuringWake.delete(event.keycode);
      else releasedDuringWake.add(event.keycode);
      return;
    }
    if (eventTick === wakeTick) {
      if (!down) {
        releasedDuringWake.add(event.keycode);
        if (downKeys.get(event.keycode)?.state !== 'active') {
          trackCarriedEdge(event, false, eventTick);
          return;
        }
      } else if (!releasedDuringWake.has(event.keycode)) {
        // Unreleased same-tick modifier downs may be queued pre-wake events;
        // fail open only after an observed release for that keycode.
        if (!downKeys.has(event.keycode)) trackCarriedEdge(event, true, eventTick);
        return;
      }
    } else {
      // The addon queues each hook callback in order. The older edges drained.
      wakeTick = null;
      releasedDuringWake.clear();
    }
  }

  const previous = downKeys.get(event.keycode);
  if (!down) {
    downKeys.delete(event.keycode);
    lastReleaseTicks.set(event.keycode, eventTick);
    if (!edgesOnly || previous?.state === 'active') dispatchKeyUp(event, nowMs);
    return;
  }
  if (previous) return;
  downKeys.set(event.keycode, { state: 'active', tick: eventTick, releasedAt: lastReleaseTicks.get(event.keycode) });
  lastReleaseTicks.delete(event.keycode);
  const snapshot = eventSnapshot(event, nowMs, edgesOnly ? undefined : event);
  dispatchKeyDown(event, snapshot, eventTick);
  captureKeyDown(snapshot, capture);
}

function startHook(allowRetry = true): void {
  if (activeHook) return;
  if (hookToStop && !stopHook()) return;
  if (hookRetry !== null) clearTimeout(hookRetry);
  hookRetry = null;
  const Hook = uIOhook.constructor as new () => typeof uIOhook;
  const hook = new Hook();
  hook.on('keydown', e => {
    if (activeHook !== hook) return;
    if (activeCapture) activeCapture.sawInput = true;
    handleEdge(e, true);
  });
  hook.on('keyup', e => {
    if (activeHook !== hook) return;
    if (activeCapture) activeCapture.sawInput = true;
    handleEdge(e, false);
  });
  try {
    hook.start();
  } catch (error) {
    log.error(allowRetry ? 'Global keyboard hook could not start; retry scheduled'
      : 'Global keyboard hook could not start; will retry on the next wake', { error });
    if (allowRetry) hookRetry = setTimeout(() => startHook(false), HOOK_RETRY_MS);
    return;
  }
  activeHook = hook;
  log.info('Global keyboard hook started', { keycode: getCurrentHotkey().keycode });
}

function stopHook(): boolean {
  const hook = activeHook ?? hookToStop;
  if (!hook) return true;
  activeHook = null;
  hookToStop = hook;
  hook.removeAllListeners();
  try {
    hook.stop();
    hookToStop = null;
    return true;
  } catch (error) {
    log.error('Global keyboard hook could not stop', { error });
    return false;
  }
}

// On Windows libuv's uptime uses GetTickCount64. This later observation is
// used only while the native Windows notification stream is unavailable.
const currentTick = () => Math.round(uptime() * 1000);
const onLock = () => {
  const tick = currentTick();
  electronLocked = true;
  electronPauseTicks.set('lock', tick);
  if (!nativeSessionReady) interrupt('lock', tick);
};
const onSuspend = () => {
  const tick = currentTick();
  electronSuspended = true;
  electronPauseTicks.set('sleep', tick);
  if (!nativeSessionReady) interrupt('sleep', tick);
};
const onUnlock = () => {
  const tick = currentTick();
  electronLocked = false;
  electronUnlockTick = tick;
  if (!nativeSessionReady) recover('lock', tick);
};
const onResume = () => {
  const tick = currentTick();
  electronSuspended = false;
  electronResumeTick = tick;
  if (!nativeSessionReady) recover('sleep', tick);
};

function onNativeSession(event: HotkeySessionEvent, tick: number): void {
  switch (event) {
    case 'lock': interrupt('lock', tick); break;
    case 'unlock': nativeWake('lock', tick); break;
    case 'suspend': interrupt('sleep', tick); break;
    case 'resume': nativeWake('sleep', tick); break;
    case 'disconnect': interrupt('disconnect', tick); break;
    case 'connect':
      if (interruptions.has('disconnect')) nativeWake('disconnect', tick);
      break;
  }
}

function nativeWake(reason: Interruption, tick: number): void {
  if (tick < (interruptions.get(reason) ?? 0) || tick < (nativeWakeTicks.get(reason) ?? 0)) return;
  nativeWakeTicks.set(reason, tick);
  recover(reason, tick);
}

export function setupHotkeyService(hotkeyCallbacks: HotkeyCallbacks): void {
  callbacks = hotkeyCallbacks;
  startHook();

  powerMonitor.on('lock-screen', onLock);
  powerMonitor.on('suspend', onSuspend);
  powerMonitor.on('unlock-screen', onUnlock);
  powerMonitor.on('resume', onResume);
  stopWatchingSession = watchHotkeySession(onNativeSession, ready => {
    nativeSessionReady = ready;
    if (!ready) reconcileNativeWatcherExit();
  });
  app.once('will-quit', unregisterHotkey);
}

function discardInterruptedGestures(cutoffTick: number): void {
  for (const [key, entry] of downKeys) {
    const released = entry.releasedAt !== undefined && entry.releasedAt >= (interruptionStartTick ?? cutoffTick);
    if (entry.tick < cutoffTick || (entry.tick === cutoffTick && !released)) {
      downKeys.set(key, { ...entry, state: 'carried' });
    }
  }
  if (quickGestureTick === null || quickGestureTick <= cutoffTick) {
    const endHold = !pendingQuick && quickRecognizer.isHolding;
    cancelPendingQuick();
    quickRecognizer.reset();
    quickGestureTick = null;
    if (endHold) callbacks?.onHoldEnd();
  }
  if (longGestureTick === null || longGestureTick <= cutoffTick) {
    longRecognizer.reset();
    longGestureTick = null;
  }
}

function interrupt(reason: Interruption, tick: number): void {
  if (nativeSessionReady && tick <= (nativeWakeTicks.get(reason) ?? -1)) return;
  if (tick < (interruptions.get(reason) ?? 0)) return;
  interruptionStartTick = Math.min(interruptionStartTick ?? tick, tick);
  interruptions.set(reason, tick);
  discardInterruptedGestures(tick);
}

function completeRecovery(tick: number): void {
  pendingWakeTick = null;
  edgesOnly = true;
  wakeTick = tick;
  releasedDuringWake.clear();
  for (const [key, releasedAt] of lastReleaseTicks) {
    if (releasedAt >= (interruptionStartTick ?? tick)) releasedDuringWake.add(key);
  }
  discardInterruptedGestures(tick);
  interruptionStartTick = null;
  for (const { event, down, nowMs, eventTick, capture } of bufferedEdges.splice(0)) {
    handleEdge(event, down, nowMs, capture, eventTick);
  }
  if (pendingQuick && Date.now() >= pendingQuick.deadlineMs) dispatchPendingQuick();
}

function recover(reason: Interruption, tick: number): void {
  const wasInterrupted = interruptions.delete(reason);
  if (interruptions.size) {
    if (wasInterrupted) pendingWakeTick = pendingWakeTick === null ? tick : Math.max(pendingWakeTick, tick);
    return;
  }
  startHook();
  if (!wasInterrupted && edgesOnly) return;
  const effectiveTick = pendingWakeTick === null ? tick : Math.max(pendingWakeTick, tick);
  completeRecovery(effectiveTick);
}

function reconcileNativeWatcherExit(): void {
  const lockIsCurrent = electronLocked && (electronPauseTicks.get('lock') ?? 0) > (nativeWakeTicks.get('lock') ?? -1);
  const sleepIsCurrent = electronSuspended && (electronPauseTicks.get('sleep') ?? 0) > (nativeWakeTicks.get('sleep') ?? -1);
  if (lockIsCurrent && !interruptions.has('lock')) interrupt('lock', electronPauseTicks.get('lock') ?? currentTick());
  if (sleepIsCurrent && !interruptions.has('sleep')) interrupt('sleep', electronPauseTicks.get('sleep') ?? currentTick());
  const cleared: Array<{ reason: Interruption; tick: number }> = [];
  const disconnectTick = interruptions.get('disconnect');
  if (disconnectTick !== undefined) cleared.push({ reason: 'disconnect', tick: disconnectTick });
  const lockTick = interruptions.get('lock');
  if (lockTick !== undefined && !lockIsCurrent) {
    const tick = Math.max(lockTick, electronUnlockTick ?? 0);
    cleared.push({ reason: 'lock', tick });
  }
  const sleepTick = interruptions.get('sleep');
  if (sleepTick !== undefined && !sleepIsCurrent) {
    const tick = Math.max(sleepTick, electronResumeTick ?? 0);
    cleared.push({ reason: 'sleep', tick });
  }
  if (!cleared.length) return;
  let maxTick = pendingWakeTick;
  for (const { reason, tick } of cleared) {
    interruptions.delete(reason);
    maxTick = maxTick === null ? tick : Math.max(maxTick, tick);
  }
  if (interruptions.size) {
    pendingWakeTick = maxTick;
    return;
  }
  startHook();
  if (maxTick !== null) completeRecovery(maxTick);
}

export function unregisterHotkey(): void {
  app.off('will-quit', unregisterHotkey);
  powerMonitor.off('lock-screen', onLock);
  powerMonitor.off('suspend', onSuspend);
  powerMonitor.off('unlock-screen', onUnlock);
  powerMonitor.off('resume', onResume);
  stopWatchingSession?.();
  stopWatchingSession = null;
  nativeSessionReady = false;
  electronLocked = false;
  electronSuspended = false;
  electronUnlockTick = null;
  electronResumeTick = null;
  electronPauseTicks.clear();
  nativeWakeTicks.clear();
  pendingWakeTick = null;
  interruptionStartTick = null;
  if (hookRetry !== null) clearTimeout(hookRetry);
  hookRetry = null;
  cancelHotkeyCapture();
  resetKeyState();
  downKeys.clear();
  lastReleaseTicks.clear();
  bufferedEdges.length = 0;
  interruptions.clear();
  edgesOnly = false;
  wakeTick = null;
  releasedDuringWake.clear();
  callbacks = null;
  stopHook();
}

/**
 * Discard pending gestures while keeping the observed key transitions.
 */
export function resetKeyState(): void {
  cancelPendingQuick();
  quickRecognizer.reset();
  longRecognizer.reset();
  quickGestureTick = null;
  longGestureTick = null;
}

// --- Hotkey Capture ---

type HotkeyCaptureResult = { hotkey: Hotkey; displayName: string };

interface HotkeyCapture {
  resolve: (value: HotkeyCaptureResult) => void;
  reject: (reason?: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  sawInput: boolean;
}

let activeCapture: HotkeyCapture | null = null;

/**
 * Capture the next non-modifier press or supported modifier chord.
 * Returns a promise that resolves with the captured hotkey and its display name.
 */
export function startHotkeyCapture(): Promise<HotkeyCaptureResult> {
  if (!activeHook) return Promise.reject(new Error('Global keyboard hook is unavailable. Try again shortly or after the next wake.'));
  takeCapture()?.reject(new Error('Hotkey capture replaced'));

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const capture = takeCapture();
      if (!capture) return;
      capture.reject(new Error('Hotkey capture timed out. Try again.'));
      // Windows can silently remove the hook. A capture with no input gives us
      // a bounded recovery opportunity without interrupting keys at every wake.
      if (!capture.sawInput && !interruptions.size) {
        discardInterruptedGestures(currentTick());
        if (stopHook()) startHook();
      }
    }, CAPTURE_TIMEOUT_MS);
    activeCapture = { resolve, reject, timer, sawInput: false };
  });
}

function takeCapture(): HotkeyCapture | null {
  const capture = activeCapture;
  activeCapture = null;
  if (capture) clearTimeout(capture.timer);
  return capture;
}

function captureKeyDown(snapshot: KeyEventSnapshot, expectedCapture: HotkeyCapture | null): void {
  const capture = activeCapture;
  if (!capture || capture !== expectedCapture) return;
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
  takeCapture();
  // An already-dispatched hold still needs its corresponding release.
  if (pendingQuick || !quickRecognizer.isHolding) {
    quickRecognizer.reset();
    quickGestureTick = null;
  }
  cancelPendingQuick();
  longRecognizer.reset();
  longGestureTick = null;
  capture.resolve({ hotkey, displayName });
}

/**
 * Cancel an in-progress hotkey capture
 */
export function cancelHotkeyCapture(): void {
  takeCapture()?.reject(new Error('Hotkey capture cancelled'));
}
