export const LAUNCH_INTRO_SEEN_KEY = 'eve.launchIntroSeen';
export const LAUNCH_INTRO_HOLD_MS = 2300;
export const LAUNCH_INTRO_FLY_MS = 1000;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface MediaQueryListLike {
  matches: boolean;
}

export type MatchMediaFn = (query: string) => MediaQueryListLike;

export interface LaunchIntroOptions {
  storage?: StorageLike | null;
  matchMedia?: MatchMediaFn;
}

export interface LaunchIntroSequenceOptions {
  reducedMotion?: boolean;
  onRun: () => void;
  onFly: () => void;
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

export function prefersReducedMotion(matchMediaFn?: MatchMediaFn): boolean {
  try {
    const queryFn =
      matchMediaFn ??
      (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? (query: string) => window.matchMedia(query)
        : undefined);
    return queryFn?.('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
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
  reducedMotion = prefersReducedMotion(),
  onRun,
  onFly,
  onComplete,
  requestFrame = (callback) => window.requestAnimationFrame(callback),
  cancelFrame = (handle) => window.cancelAnimationFrame(handle),
  setTimeoutFn = (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeoutFn = (handle) => window.clearTimeout(handle),
}: LaunchIntroSequenceOptions): () => void {
  if (reducedMotion) {
    onComplete();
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
      if (active) onComplete();
    }, LAUNCH_INTRO_FLY_MS);
  }, LAUNCH_INTRO_HOLD_MS);

  return () => {
    active = false;
    cancelFrame(runFrame);
    clearTimeoutFn(flightTimer);
    if (finishTimer !== null) clearTimeoutFn(finishTimer);
  };
}
