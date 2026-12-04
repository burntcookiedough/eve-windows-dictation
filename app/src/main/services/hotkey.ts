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
let hookRetry: ReturnType<typeof setTimeout> | null = null;
let stopWatchingSession: (() => void) | null = null;
let nativeSessionReady = false;
type Interruption = 'lock' | 'sleep' | 'disconnect';
const interruptions = new Set<Interruption>();
const downKeys = new Map<number, 'active' | 'carried'>();
const bufferedEdges: { event: UiohookKeyboardEvent; down: boolean; nowMs: number }[] = [];
let edgesOnly = false;
let wakeTick: number | null = null;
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

function eventSnapshot(e: UiohookKeyboardEvent, nowMs: number, flags?: UiohookKeyboardEvent): KeyEventSnapshot {
  return {
    keycode: e.keycode,
    modifiers: heldModifiers(flags),
    nowMs,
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

function trackCarriedEdge(event: UiohookKeyboardEvent, down: boolean): void {
  if (down) downKeys.set(event.keycode, 'carried');
  else downKeys.delete(event.keycode);
}

function handleEdge(event: UiohookKeyboardEvent, down: boolean, nowMs = Date.now()): void {
  if (interruptions.size) {
    // Keep the recent input in order when the hook delivers it before JS sees
    // the wake notification. Older overflow still tracks releases and repeats.
    const oldest = bufferedEdges.length === MAX_BUFFERED_EDGES ? bufferedEdges.shift() : undefined;
    if (oldest) trackCarriedEdge(oldest.event, oldest.down);
    bufferedEdges.push({ event, down, nowMs });
    return;
  }

  if (wakeTick !== null) {
    // Expand the hook's 32-bit tick relative to current 64-bit uptime, so a
    // wrap or a long idle after wake cannot turn fresh input into old input.
    const nowTick = currentTick();
    const eventAge = ((nowTick >>> 0) - event.time) >>> 0;
    if (nowTick - eventAge <= wakeTick) {
      trackCarriedEdge(event, down);
      return;
    }
    // The addon queues each hook callback in order. The older edges drained.
    wakeTick = null;
  }

  const previous = downKeys.get(event.keycode);
  if (!down) {
    downKeys.delete(event.keycode);
    if (!edgesOnly || previous === 'active') dispatchKeyUp(event, nowMs);
    return;
  }
  if (previous) return;
  downKeys.set(event.keycode, 'active');
  const snapshot = eventSnapshot(event, nowMs, edgesOnly ? undefined : event);
  dispatchKeyDown(event, snapshot);
  captureKeyDown(snapshot);
}

function startHook(allowRetry = true): void {
  if (activeHook) return;
  if (hookRetry !== null) clearTimeout(hookRetry);
  hookRetry = null;
  const Hook = uIOhook.constructor as new () => typeof uIOhook;
  const hook = new Hook();
  hook.on('keydown', e => {
    if (activeHook === hook) handleEdge(e, true);
  });
  hook.on('keyup', e => {
    if (activeHook === hook) handleEdge(e, false);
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

// On Windows libuv's uptime uses GetTickCount64. This later observation is
// used only while the native Windows notification stream is unavailable.
const currentTick = () => Math.round(uptime() * 1000);
const onLock = () => { if (!nativeSessionReady) interrupt('lock'); };
const onSuspend = () => { if (!nativeSessionReady) interrupt('sleep'); };
const onUnlock = () => { if (!nativeSessionReady) recover('lock', currentTick()); };
const onResume = () => { if (!nativeSessionReady) recover('sleep', currentTick()); };

function onNativeSession(event: HotkeySessionEvent, tick: number): void {
  switch (event) {
    case 'lock': interrupt('lock'); break;
    case 'unlock': recover('lock', tick); break;
    case 'suspend': interrupt('sleep'); break;
    case 'resume': recover('sleep', tick); break;
    case 'disconnect': interrupt('disconnect'); break;
    case 'connect':
      if (interruptions.has('disconnect')) recover('disconnect', tick);
      break;
  }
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
    if (!ready && interruptions.has('disconnect')) recover('disconnect', currentTick());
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

function recover(reason: Interruption, tick: number): void {
  const wasInterrupted = interruptions.delete(reason);
  if (interruptions.size) return;
  startHook();
  if (!wasInterrupted && edgesOnly) return;
  edgesOnly = true;
  wakeTick = tick;
  discardInterruptedGestures();
  for (const { event, down, nowMs } of bufferedEdges.splice(0)) handleEdge(event, down, nowMs);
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
  if (hookRetry !== null) clearTimeout(hookRetry);
  hookRetry = null;
  cancelHotkeyCapture();
  resetKeyState();
  downKeys.clear();
  bufferedEdges.length = 0;
  interruptions.clear();
  edgesOnly = false;
  wakeTick = null;
  callbacks = null;
  if (activeHook) {
    const hook = activeHook;
    activeHook = null;
    hook.removeAllListeners();
    try {
      hook.stop();
    } catch (error) {
      log.error('Global keyboard hook could not stop during shutdown', { error });
    }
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
  if (!activeHook) return Promise.reject(new Error('Global keyboard hook is unavailable. Try again shortly or after the next wake.'));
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
