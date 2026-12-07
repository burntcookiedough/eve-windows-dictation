import { describe, expect, test } from 'bun:test';
import { BOUNDARY_MAX_AGE_MS, COMPANION_WAKE_MS, HookKeyState } from '../src/main/services/hotkey-key-state.js';

const CTRL = 29;
const CTRL_RIGHT = 3613;
const SHIFT = 42;

function boundedAt(tick: number): HookKeyState {
  const keys = new HookKeyState();
  keys.interrupt(tick);
  return keys;
}

describe('stale key-downs', () => {
  test('a key-down at or before the boundary is stale and changes nothing', () => {
    const keys = boundedAt(5000);
    expect(keys.keyDown(SHIFT, 5000, 5010)).toBe('stale');
    expect(keys.keyDown(SHIFT, 4984, 5010)).toBe('stale');
    expect(keys.modifiers().shift).toBe(false);
    expect(keys.keyDown(SHIFT, 5001, 5010)).toBe('active');
    expect(keys.modifiers().shift).toBe(true);
  });

  test('32-bit hook timestamps compare correctly across their wrap', () => {
    const keys = boundedAt(2 ** 32 - 16);
    expect(keys.isStaleDown(5, 2 ** 32 + 10)).toBe(false);
    expect(keys.isStaleDown(0xffffffe0, 2 ** 32 + 10)).toBe(true);
  });

  test('the boundary retires, so long uptime never rejects a fresh press', () => {
    const boundary = 1000;
    const keys = boundedAt(boundary);
    const lastActive = boundary + BOUNDARY_MAX_AGE_MS - 1;
    expect(keys.isStaleDown(boundary >>> 0, lastActive)).toBe(true);
    expect(keys.isStaleDown(lastActive >>> 0, lastActive)).toBe(false);
    for (const now of [boundary + BOUNDARY_MAX_AGE_MS, boundary + 2 ** 31 + 10, boundary + 2 ** 32 + 10]) {
      expect(keys.isStaleDown(now >>> 0, now)).toBe(false);
      expect(keys.isStaleDown((now - 10) >>> 0, now)).toBe(false);
    }
    // 25 days on, a timestamp that matches the old boundary is no longer filtered.
    expect(keys.isStaleDown(boundary, boundary + BOUNDARY_MAX_AGE_MS)).toBe(false);
  });

  test('an event stamped slightly ahead of the clock is fresh', () => {
    const keys = boundedAt(5000);
    expect(keys.isStaleDown(5050, 5000)).toBe(false);
  });

  test('a key-down without a timestamp counts as delivered now', () => {
    const keys = boundedAt(5000);
    expect(keys.isStaleDown(undefined, 5001)).toBe(false);
    expect(keys.isStaleDown(undefined, 5000)).toBe(true);
  });

  test('clear drops the boundary and the held keys', () => {
    const keys = boundedAt(5000);
    keys.keyDown(CTRL, 5001, 5001);
    keys.clear();
    expect(keys.modifiers().ctrl).toBe(false);
    expect(keys.isStaleDown(4000, 5001)).toBe(false);
    expect(keys.isStaleDown(5000, 5001)).toBe(false);
  });
});

describe('held keys', () => {
  test('each side is tracked on its own', () => {
    const keys = new HookKeyState();
    keys.keyDown(CTRL, 1, 1);
    keys.keyDown(CTRL_RIGHT, 2, 2);
    keys.keyUp(CTRL);
    expect(keys.modifiers().ctrl).toBe(true);
    keys.keyUp(CTRL_RIGHT);
    expect(keys.modifiers().ctrl).toBe(false);
  });

  test('releasing a key never seen down is harmless', () => {
    const keys = new HookKeyState();
    keys.keyDown(CTRL, 1, 1);
    keys.keyUp(SHIFT);
    expect(keys.modifiers()).toEqual({ ctrl: true, alt: false, shift: false, meta: false });
  });
});

describe('recovery boundaries', () => {
  test('a companion wake keeps keys pressed since the first wake', () => {
    const keys = new HookKeyState();
    expect(keys.wake(1000)).toBe('reset');
    keys.keyDown(CTRL, 1001, 1001);
    expect(keys.wake(1005)).toBe('companion');
    expect(keys.modifiers().ctrl).toBe(true);
    expect(keys.isStaleDown(1002, 1006)).toBe(false);
  });

  test('companion wakes cannot hold their window open', () => {
    const keys = new HookKeyState();
    keys.wake(1000);
    expect(keys.wake(1000 + COMPANION_WAKE_MS)).toBe('companion');
    keys.keyDown(CTRL, 3001, 3001);
    expect(keys.wake(1001 + COMPANION_WAKE_MS)).toBe('reset');
    expect(keys.modifiers().ctrl).toBe(false);
  });

  test.each(['start', 'interrupt'] as const)('a wake after %s resets', boundary => {
    const keys = new HookKeyState();
    keys.wake(1000);
    keys[boundary](1001);
    keys.keyDown(CTRL, 1002, 1002);
    expect(keys.wake(1003)).toBe('reset');
    expect(keys.modifiers().ctrl).toBe(false);
  });
});
