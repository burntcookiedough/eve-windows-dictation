import type { ModifierState } from './hotkey-gesture.js';
import { isAltKeycode, isCtrlKeycode, isMetaKeycode, isShiftKeycode } from './keycodes.js';

/** A second unlock/resume this soon after the one that reset the keys changes nothing. */
export const COMPANION_WAKE_MS = 2000;
/** A hook event cannot stay queued this long, so an older recovery boundary filters nothing. */
export const BOUNDARY_MAX_AGE_MS = 60_000;

/**
 * Place a 32-bit hook timestamp on the 64-bit clock. The signed difference keeps an
 * event stamped slightly ahead of `now` next to `now`.
 */
function expandTick(time: number, now: number): number {
  return now - ((now - time) | 0);
}

/**
 * The keys the hook has seen go down and not yet come up, one entry per physical side.
 * libuiohook's modifier flags are never consulted: they stay set when a release
 * happens on the secure desktop. Ticks come from `hookTickNow()`.
 */
export class HookKeyState {
  private readonly active = new Set<number>();
  private boundaryTick: number | null = null;
  /** The wake that last reset the keys; null once a later boundary replaces it. */
  private wakeTick: number | null = null;

  /** True for a key-down queued by the hook at or before the recovery boundary. */
  isStaleDown(time: number | undefined, now: number): boolean {
    if (this.boundaryTick === null || now - this.boundaryTick >= BOUNDARY_MAX_AGE_MS) return false;
    return expandTick(time ?? now, now) <= this.boundaryTick;
  }

  keyDown(keycode: number, time: number | undefined, now: number): 'active' | 'stale' {
    if (this.isStaleDown(time, now)) return 'stale';
    this.active.add(keycode);
    return 'active';
  }

  /** Releases always apply, whatever their age. */
  keyUp(keycode: number): void {
    this.active.delete(keycode);
  }

  modifiers(): ModifierState {
    const keys = [...this.active];
    return {
      ctrl: keys.some(isCtrlKeycode),
      alt: keys.some(isAltKeycode),
      shift: keys.some(isShiftKeycode),
      meta: keys.some(isMetaKeycode),
    };
  }

  /** The hook is starting: everything stamped up to now predates it. */
  start(tick: number): void {
    this.setBoundary(tick);
  }

  /** Lock or suspend: releases may now happen where the hook cannot see them. */
  interrupt(tick: number): void {
    this.setBoundary(tick);
  }

  /**
   * Unlock or resume. Windows often sends both, and the second one must not drop
   * keys pressed since the first.
   */
  wake(tick: number): 'reset' | 'companion' {
    if (this.wakeTick !== null && tick >= this.wakeTick && tick - this.wakeTick <= COMPANION_WAKE_MS) return 'companion';
    this.setBoundary(tick);
    this.wakeTick = tick;
    return 'reset';
  }

  clear(): void {
    this.active.clear();
    this.boundaryTick = null;
    this.wakeTick = null;
  }

  private setBoundary(tick: number): void {
    this.clear();
    this.boundaryTick = tick;
  }
}
