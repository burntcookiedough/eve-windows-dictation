import { uIOhook, UiohookKey } from 'uiohook-napi';
import type { UiohookKeyboardEvent } from 'uiohook-napi';
import { app, powerMonitor } from 'electron';
import type { Hotkey } from '../../shared/types.js';
import { getSetting } from './settings.js';
import {
  formatHotkey,
  isMetaKeycode,
  isModifierKey,
} from './keycodes.js';
import {
  captureModifierChord,
  getRequiredModifiers,
  HotkeyGestureRecognizer,
  includesModifiers,
  isHotkeyPrefix,
  isHotkeyTriggerKey,
} from './hotkey-gesture.js';
import type { KeyEventSnapshot, ModifierState } from './hotkey-gesture.js';
import { readPhysicalKeyState, type PhysicalKeySnapshot } from './physical-modifiers.js';
import { createLogger } from '../lib/logger.js';
import { isPerfTraceEnabled } from './perf-trace.js';

const log = createLogger('Hotkey');

// The Shift-last trace in #169 took 9.07 ms to complete Long. A 14 ms
// timer leaves nearly 5 ms of margin and fits into one Windows timer tick.
const CHORD_GRACE_MS = 14;
// Native GetAsyncKeyState reads may only clear a modifier whose last hook
// keydown is older than this window (stale after lock/UAC/UIPI).
const STALE_MODIFIER_MS = 250;
// Companion unlock-screen/resume pair window so delayed unlock after resume
// never cancels a fresh post-resume Ctrl+Win sitting in its grace period.
const COMPANION_WAKE_MS = 2000;

type ModifierName = keyof ModifierState;
const MODIFIER_KEYS = {
  ctrl: [UiohookKey.Ctrl, UiohookKey.CtrlRight],
  alt: [UiohookKey.Alt, UiohookKey.AltRight],
  shift: [UiohookKey.Shift, UiohookKey.ShiftRight],
  meta: [UiohookKey.Meta, UiohookKey.MetaRight],
} satisfies Record<ModifierName, readonly number[]>;
const MODIFIER_FAMILIES = Object.keys(MODIFIER_KEYS) as ModifierName[];

// keydownTick is KBDLLHOOKSTRUCT.time from the low-level hook: the GetTickCount
// value of the keydown itself, on the same clock as foreground-change events.
interface HotkeyCallbacks {
  onHoldStart: (hotkeyAt: number | undefined, keydownTick: number) => boolean;
  onHoldEnd: () => void;
  onDoubleTap: (hotkeyAt: number | undefined, keydownTick: number) => boolean;
  onLongShortcut: (hotkeyAt: number | undefined, keydownTick: number) => boolean;
}

type PhysicalKeyStateReader = (triggerKeycode: number) => PhysicalKeySnapshot | null;

let callbacks: HotkeyCallbacks | null = null;
let isStarted = false;
let physicalKeyStateReader: PhysicalKeyStateReader = readPhysicalKeyState;
const modifierDownTicks = new Map<number, number>();
let lastWakeEvent: 'resume' | 'unlock-screen' | null = null;
let lastWakeAtMs = -Infinity;
const quickRecognizer = new HotkeyGestureRecognizer();
const longRecognizer = new HotkeyGestureRecognizer();
let pendingQuick: { timer: ReturnType<typeof setTimeout>; dispatch: () => void } | null = null;

export function setPhysicalKeyStateReaderForTests(reader: PhysicalKeyStateReader | null): void {
  physicalKeyStateReader = reader ?? readPhysicalKeyState;
}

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

function hookModifiers(e: UiohookKeyboardEvent): ModifierState {
  return { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey };
}

function resolveKeyDownModifiers(e: UiohookKeyboardEvent): ModifierState {
  const modifiers = hookModifiers(e);
  const stale = MODIFIER_FAMILIES.filter(family =>
    modifiers[family] && MODIFIER_KEYS[family].every(key => {
      const downTick = modifierDownTicks.get(key);
      // Compare event ticks so queue delays and wall-clock changes cannot age a fresh chord.
      return downTick === undefined || ((e.time - downTick) >>> 0) > STALE_MODIFIER_MS;
    }),
  );
  if (stale.length === 0) return modifiers;

  const snapshot = physicalKeyStateReader(e.keycode);
  if (snapshot?.triggerKeyDown === true) {
    for (const family of stale) {
      if (!snapshot.modifiers[family]) modifiers[family] = false;
    }
  }
  return modifiers;
}

function onResume(): void {
  handleWakeEvent('resume');
}

function onUnlockScreen(): void {
  handleWakeEvent('unlock-screen');
}

export function setupHotkeyService(hotkeyCallbacks: HotkeyCallbacks): void {
  callbacks = hotkeyCallbacks;

  uIOhook.on('keydown', (e) => {
    if (!isStarted) return;
    const nowMs = Date.now();
    if (isModifierKey(e.keycode)) modifierDownTicks.set(e.keycode, e.time);

    const longHotkey = getCurrentLongHotkey();
    const quickHotkey = getCurrentHotkey();
    if (
      !pendingQuick &&
      !isHotkeyTriggerKey(e.keycode, quickHotkey) &&
      !isHotkeyTriggerKey(e.keycode, longHotkey)
    ) {
      return;
    }

    const hotkeyAt = isPerfTraceEnabled() ? performance.now() : undefined;
    const keydownTick = e.time;
    const snapshot: KeyEventSnapshot = {
      keycode: e.keycode,
      modifiers: resolveKeyDownModifiers(e),
      nowMs,
    };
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
    const nowMs = Date.now();
    modifierDownTicks.delete(e.keycode);
    dispatchPendingQuick();
    if (!quickRecognizer.hasActivePress && !longRecognizer.hasActivePress) return;
    const snapshot: KeyEventSnapshot = {
      keycode: e.keycode,
      modifiers: hookModifiers(e),
      nowMs,
    };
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
  powerMonitor.on('unlock-screen', onUnlockScreen);
  powerMonitor.on('resume', onResume);

  // Clean up on app quit
  app.on('will-quit', () => {
    unregisterHotkey();
  });
}

function resetSessionKeyState(): void {
  const endHold = !pendingQuick && quickRecognizer.isHolding;
  resetKeyState({ keepRejectedPresses: true });
  if (endHold) callbacks?.onHoldEnd();
}

function handleWakeEvent(event: 'resume' | 'unlock-screen'): void {
  const nowMs = Date.now();
  const wakeAge = nowMs - lastWakeAtMs;
  const isCompanionWake =
    lastWakeEvent !== null &&
    lastWakeEvent !== event &&
    wakeAge >= 0 && wakeAge <= COMPANION_WAKE_MS;
  if (isCompanionWake) {
    // Companion unlock-screen arriving right after resume (or vice versa):
    // keep any post-wake keys, pendingQuick, or active hold intact without
    // consulting callback-time physical state.
    lastWakeEvent = null;
    lastWakeAtMs = -Infinity;
    return;
  }
  const endHold = !pendingQuick && quickRecognizer.isHolding;
  resetKeyState({ keepRejectedPresses: true });
  lastWakeEvent = event;
  lastWakeAtMs = nowMs;
  if (endHold) callbacks?.onHoldEnd();
}

export function unregisterHotkey(): void {
  powerMonitor.off('lock-screen', resetSessionKeyState);
  powerMonitor.off('suspend', resetSessionKeyState);
  powerMonitor.off('unlock-screen', onUnlockScreen);
  powerMonitor.off('resume', onResume);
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
export function resetKeyState(
  options: { keepRejectedPresses?: boolean; keepModifierHistory?: boolean } = {},
): void {
  cancelPendingQuick();
  if (options.keepRejectedPresses) {
    // Lock/resume: a rejected press must not restart on auto-repeat while still held.
    quickRecognizer.resetKeepingRejectedPress();
    longRecognizer.resetKeepingRejectedPress();
  } else {
    quickRecognizer.reset();
    longRecognizer.reset();
  }
  if (!options.keepModifierHistory) {
    modifierDownTicks.clear();
    lastWakeEvent = null;
    lastWakeAtMs = -Infinity;
  }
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
      // A key event already queued for an older request must not affect a newer one.
      if (activeCapture !== capture) {
        return;
      }

      const nowMs = Date.now();
      if (isModifierKey(e.keycode) && !isMetaKeycode(e.keycode)) return;
      const modifiers = resolveKeyDownModifiers(e);
      if (isModifierKey(e.keycode)) {
        const modifierHotkey = captureModifierChord({
          keycode: e.keycode,
          modifiers,
          nowMs,
        });
        if (!modifierHotkey) {
          return;
        }

        resolveCapturedHotkey(capture, modifierHotkey);
        return;
      }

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

  resetKeyState({ keepModifierHistory: true });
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
