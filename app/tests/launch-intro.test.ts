import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  hasSeenLaunchIntro,
  LAUNCH_INTRO_FLY_MS,
  LAUNCH_INTRO_HOLD_MS,
  LAUNCH_INTRO_SEEN_KEY,
  markLaunchIntroSeen,
  prefersReducedMotion,
  shouldShowLaunchIntro,
  startLaunchIntroSequence,
  type StorageLike,
} from '../src/renderer/app/launch-intro';
import { DEFAULT_SETTINGS } from '../src/shared/types';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem(key: string) {
      return Object.hasOwn(data, key) ? data[key]! : null;
    },
    setItem(key: string, value: string) {
      data[key] = value;
    },
  };
}

function createMediaMatcher(reduced: boolean) {
  return (query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)' && reduced,
  });
}

describe('launch intro visibility and persistence', () => {
  test('shows once on unseen first launch when motion is allowed, then skips subsequent launches', () => {
    const storage = createMemoryStorage();
    const matchMedia = createMediaMatcher(false);

    expect(hasSeenLaunchIntro(storage)).toBeFalse();
    expect(shouldShowLaunchIntro({ storage, matchMedia })).toBeTrue();

    markLaunchIntroSeen(storage);

    expect(storage.data).toEqual({ [LAUNCH_INTRO_SEEN_KEY]: '1' });
    expect(hasSeenLaunchIntro(storage)).toBeTrue();
    expect(shouldShowLaunchIntro({ storage, matchMedia })).toBeFalse();
  });

  test('skips the launch intro on first launch when prefers-reduced-motion is reduce', () => {
    const storage = createMemoryStorage();
    const matchMedia = createMediaMatcher(true);

    expect(prefersReducedMotion(matchMedia)).toBeTrue();
    expect(shouldShowLaunchIntro({ storage, matchMedia })).toBeFalse();
  });

  test('handles throwing or missing storage and matchMedia safely', () => {
    const throwingStorage: StorageLike = {
      getItem() {
        throw new Error('Storage denied');
      },
      setItem() {
        throw new Error('Storage denied');
      },
    };
    const throwingMatchMedia = () => {
      throw new Error('matchMedia unavailable');
    };

    expect(hasSeenLaunchIntro(throwingStorage)).toBeFalse();
    expect(() => markLaunchIntroSeen(throwingStorage)).not.toThrow();
    expect(prefersReducedMotion(throwingMatchMedia)).toBeFalse();
    expect(shouldShowLaunchIntro({ storage: throwingStorage, matchMedia: throwingMatchMedia })).toBeTrue();
  });
});

describe('launch intro timer sequence', () => {
  test('bypasses all splash timers and completes immediately under reduced motion', () => {
    const events: string[] = [];
    let frameCalls = 0;
    let timeoutCalls = 0;

    const cleanup = startLaunchIntroSequence({
      reducedMotion: true,
      onRun: () => events.push('run'),
      onFly: () => events.push('fly'),
      onComplete: () => events.push('complete'),
      requestFrame: () => {
        frameCalls += 1;
        return 1;
      },
      setTimeoutFn: () => {
        timeoutCalls += 1;
        return 1;
      },
    });

    expect(events).toEqual(['complete']);
    expect(frameCalls).toBe(0);
    expect(timeoutCalls).toBe(0);
    expect(() => cleanup()).not.toThrow();
  });

  test('runs the 2300ms hold and 1000ms flight sequence under normal motion and cancels cleanly', () => {
    const events: string[] = [];
    const frames = new Map<number, FrameRequestCallback>();
    const timeouts = new Map<number, { fn: () => void; delayMs: number }>();
    let nextId = 1;

    const cleanup = startLaunchIntroSequence({
      reducedMotion: false,
      onRun: () => events.push('run'),
      onFly: () => events.push('fly'),
      onComplete: () => events.push('complete'),
      requestFrame: (cb) => {
        const id = nextId++;
        frames.set(id, cb);
        return id;
      },
      cancelFrame: (id) => {
        frames.delete(id);
      },
      setTimeoutFn: (fn, delayMs) => {
        const id = nextId++;
        timeouts.set(id, { fn, delayMs });
        return id;
      },
      clearTimeoutFn: (id) => {
        timeouts.delete(id);
      },
    });

    expect(frames.size).toBe(1);
    expect(timeouts.size).toBe(1);

    const [[frameId, frameCb]] = [...frames.entries()];
    frames.delete(frameId);
    frameCb(0);
    expect(events).toEqual(['run']);

    const [[holdId, holdEntry]] = [...timeouts.entries()];
    expect(holdEntry.delayMs).toBe(LAUNCH_INTRO_HOLD_MS);
    timeouts.delete(holdId);
    holdEntry.fn();
    expect(events).toEqual(['run', 'fly']);
    expect(timeouts.size).toBe(1);

    const [[flyId, flyEntry]] = [...timeouts.entries()];
    expect(flyEntry.delayMs).toBe(LAUNCH_INTRO_FLY_MS);
    timeouts.delete(flyId);
    flyEntry.fn();
    expect(events).toEqual(['run', 'fly', 'complete']);

    // Verify unmount cleanup cancels active timers before completion.
    const lateEvents: string[] = [];
    const lateFrames = new Map<number, FrameRequestCallback>();
    const lateTimeouts = new Map<number, () => void>();
    const stopEarly = startLaunchIntroSequence({
      reducedMotion: false,
      onRun: () => lateEvents.push('run'),
      onFly: () => lateEvents.push('fly'),
      onComplete: () => lateEvents.push('complete'),
      requestFrame: (cb) => {
        const id = nextId++;
        lateFrames.set(id, cb);
        return id;
      },
      cancelFrame: (id) => {
        lateFrames.delete(id);
      },
      setTimeoutFn: (fn) => {
        const id = nextId++;
        lateTimeouts.set(id, fn);
        return id;
      },
      clearTimeoutFn: (id) => {
        lateTimeouts.delete(id);
      },
    });

    stopEarly();
    expect(lateFrames.size).toBe(0);
    expect(lateTimeouts.size).toBe(0);
    expect(lateEvents).toEqual([]);
  });
});

describe('launch intro wiring contracts', () => {
  test('App.svelte gates initial splash visibility, persists seen state, and skips replay under reduced motion', () => {
    const appSource = readFileSync(new URL('../src/renderer/app/App.svelte', import.meta.url), 'utf8');
    const launchIntroSource = readFileSync(
      new URL('../src/renderer/app/components/LaunchIntro.svelte', import.meta.url),
      'utf8',
    );
    const appCss = readFileSync(new URL('../src/renderer/app/app.css', import.meta.url), 'utf8');

    expect(appSource).not.toContain('let introVisible = $state(true);');
    expect(appSource).toContain('shouldShowLaunchIntro()');
    expect(appSource).toContain('markLaunchIntroSeen()');
    expect(appSource).toContain('onComplete={completeIntro}');
    expect(launchIntroSource).toContain('startLaunchIntroSequence(');
    expect(launchIntroSource).not.toContain('window.setTimeout(');
    expect(appCss).toContain('animation-delay: 0s !important;');
    expect(appCss).toContain('transition-delay: 0s !important;');
    expect(Object.hasOwn(DEFAULT_SETTINGS, 'launchIntroSeen')).toBeFalse();
  });
});
