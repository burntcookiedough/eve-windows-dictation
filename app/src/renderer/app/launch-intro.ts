export const LAUNCH_INTRO_SEEN_KEY = 'eve.launchIntroSeen';
export const LAUNCH_INTRO_HOLD_MS = 2300;
export const LAUNCH_INTRO_FLY_MS = 1000;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface MediaQueryChangeEventLike {
  matches: boolean;
}

export interface MediaQueryListLike {
  matches: boolean;
  addEventListener?: (type: 'change', listener: (event: MediaQueryChangeEventLike) => void) => void;
  removeEventListener?: (type: 'change', listener: (event: MediaQueryChangeEventLike) => void) => void;
  addListener?: (listener: (event: MediaQueryChangeEventLike) => void) => void;
  removeListener?: (listener: (event: MediaQueryChangeEventLike) => void) => void;
}

export type MatchMediaFn = (query: string) => MediaQueryListLike;

export interface LaunchIntroOptions {
  storage?: StorageLike | null;
  matchMedia?: MatchMediaFn;
}

export interface LaunchIntroSequenceOptions {
  reducedMotion?: boolean;
  staticOnReducedMotion?: boolean;
  matchMedia?: MatchMediaFn;
  onRun: () => void;
  onFly: () => void;
  onStatic?: () => void;
  onComplete: () => void;
  requestFrame?: (callback: FrameRequestCallback) => number;
  cancelFrame?: (handle: number) => void;
  setTimeoutFn?: (callback: () => void, delayMs: number) => number;
  clearTimeoutFn?: (handle: number) => void;
}

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function getReducedMotionMediaQuery(matchMediaFn?: MatchMediaFn): MediaQueryListLike | null {
  try {
    const queryFn =
      matchMediaFn ??
      (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? (query: string) => window.matchMedia(query)
        : undefined);
    return queryFn?.('(prefers-reduced-motion: reduce)') ?? null;
  } catch {
    return null;
  }
}

export function prefersReducedMotion(matchMediaFn?: MatchMediaFn): boolean {
  return getReducedMotionMediaQuery(matchMediaFn)?.matches === true;
}

export function hasSeenLaunchIntro(storage: StorageLike | null = getDefaultStorage()): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(LAUNCH_INTRO_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function markLaunchIntroSeen(storage: StorageLike | null = getDefaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(LAUNCH_INTRO_SEEN_KEY, '1');
  } catch {
    // Ignore restricted storage contexts; startup must remain usable.
  }
}

export function shouldShowLaunchIntro(options: LaunchIntroOptions = {}): boolean {
  if (hasSeenLaunchIntro(options.storage)) return false;
  if (prefersReducedMotion(options.matchMedia)) return false;
  return true;
}

export function startLaunchIntroSequence({
  reducedMotion,
  staticOnReducedMotion = false,
  matchMedia,
  onRun,
  onFly,
  onStatic,
  onComplete,
  requestFrame = (callback) => window.requestAnimationFrame(callback),
  cancelFrame = (handle) => window.cancelAnimationFrame(handle),
  setTimeoutFn = (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeoutFn = (handle) => window.clearTimeout(handle),
}: LaunchIntroSequenceOptions): () => void {
  const mediaQuery = getReducedMotionMediaQuery(matchMedia);
  const initialReduced = reducedMotion ?? (mediaQuery?.matches === true);

  if (initialReduced) {
    if (staticOnReducedMotion && onStatic) {
      onStatic();
    } else {
      onComplete();
    }
    return () => {};
  }

  let active = true;
  let finishTimer: number | null = null;
  const runFrame = requestFrame(() => {
    if (active) onRun();
  });
  const flightTimer = setTimeoutFn(() => {
    if (!active) return;
    onFly();
    finishTimer = setTimeoutFn(() => {
      if (active) {
        cleanup();
        onComplete();
      }
    }, LAUNCH_INTRO_FLY_MS);
  }, LAUNCH_INTRO_HOLD_MS);

  const handleReducedMotionChange = (event: MediaQueryChangeEventLike) => {
    if (!active || !event.matches) return;
    cleanup();
    if (staticOnReducedMotion && onStatic) {
      onStatic();
    } else {
      onComplete();
    }
  };

  if (mediaQuery?.addEventListener) {
    mediaQuery.addEventListener('change', handleReducedMotionChange);
  } else if (mediaQuery?.addListener) {
    mediaQuery.addListener(handleReducedMotionChange);
  }

  function cleanup(): void {
    if (!active) return;
    active = false;
    cancelFrame(runFrame);
    clearTimeoutFn(flightTimer);
    if (finishTimer !== null) clearTimeoutFn(finishTimer);
    if (mediaQuery?.removeEventListener) {
      mediaQuery.removeEventListener('change', handleReducedMotionChange);
    } else if (mediaQuery?.removeListener) {
      mediaQuery.removeListener(handleReducedMotionChange);
    }
  }

  return cleanup;
}
