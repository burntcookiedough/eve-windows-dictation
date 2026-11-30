import {
  compareSemver,
  findNewerRelease,
  getReleaseCheckApiUrl,
  isSafeReleasePageUrl,
  normalizeSemverString,
  parseSemver,
  type ReleaseUpdateNotice,
} from '../../shared/release-update.js';
import type { ReleaseCheckStoreState } from './settings.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('ReleaseCheck');

export const RELEASE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const RELEASE_CHECK_TIMEOUT_MS = 8_000;
export const RELEASE_CHECK_USER_AGENT = 'Eve-Desktop';
const MAX_RESPONSE_BYTES = 1024 * 1024;

export type ReleaseCheckFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface ReleaseUpdateCheckerDependencies {
  readonly currentVersion: string;
  readonly isEnabled: () => boolean;
  readonly getState: () => ReleaseCheckStoreState;
  readonly setState: (state: ReleaseCheckStoreState) => void;
  readonly fetch?: ReleaseCheckFetch;
  readonly now?: () => number;
  readonly apiUrl?: string;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
}

export interface ReleaseUpdateChecker {
  checkOnLaunch(): Promise<ReleaseUpdateNotice | null>;
  getCurrentNotice(): ReleaseUpdateNotice | null;
  dismiss(version: string): void;
  clearNotice(): void;
  onNoticeChange(listener: (notice: ReleaseUpdateNotice | null) => void): () => void;
}

function isVersionSuppressed(candidateVersion: string, dismissedVersion?: string): boolean {
  if (typeof dismissedVersion !== 'string' || !dismissedVersion) return false;
  const cmp = compareSemver(candidateVersion, dismissedVersion);
  if (cmp !== null) return cmp <= 0;
  return candidateVersion === dismissedVersion;
}

function validateNoticeForCurrentState(
  candidate: ReleaseUpdateNotice | null | undefined,
  currentVersion: string,
  dismissedVersion?: string,
  sessionDismissedVersion?: string,
): ReleaseUpdateNotice | null {
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    typeof candidate.version !== 'string' ||
    typeof candidate.releaseUrl !== 'string'
  ) {
    return null;
  }
  const normalized = normalizeSemverString(candidate.version);
  if (!normalized || !isSafeReleasePageUrl(candidate.releaseUrl)) return null;
  const current = parseSemver(currentVersion);
  const parsedCandidate = parseSemver(normalized);
  if (!current || !parsedCandidate) return null;
  if (current.prerelease.length === 0 && parsedCandidate.prerelease.length > 0) return null;
  const cmp = compareSemver(normalized, currentVersion);
  if (cmp === null || cmp <= 0) return null;
  if (isVersionSuppressed(normalized, dismissedVersion)) return null;
  if (isVersionSuppressed(normalized, sessionDismissedVersion)) return null;
  return { version: normalized, releaseUrl: candidate.releaseUrl };
}

async function discardResponseBody(response: Response, controller: AbortController): Promise<void> {
  try {
    await response.body?.cancel?.();
  } catch {
    // Ignore stream cancellation errors when discarding unused responses.
  }
  controller.abort();
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) {
    const text = await raceWithAbort(response.text(), signal);
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('Release response exceeded size limit');
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await raceWithAbort(reader.read(), signal);
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          throw new Error('Release response exceeded size limit');
        }
        chunks.push(value);
      }
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }

  const decoder = new TextDecoder();
  let result = '';
  for (const chunk of chunks) {
    result += decoder.decode(chunk, { stream: true });
  }
  result += decoder.decode();
  return result;
}

export function createReleaseUpdateChecker(
  deps: ReleaseUpdateCheckerDependencies,
): ReleaseUpdateChecker {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const apiUrl = deps.apiUrl ?? getReleaseCheckApiUrl(deps.currentVersion);
  const intervalMs = deps.intervalMs ?? RELEASE_CHECK_INTERVAL_MS;
  const timeoutMs = deps.timeoutMs ?? RELEASE_CHECK_TIMEOUT_MS;
  const listeners = new Set<(notice: ReleaseUpdateNotice | null) => void>();

  let sessionDismissedVersion: string | undefined;
  let currentNotice: ReleaseUpdateNotice | null = validateNoticeForCurrentState(
    deps.getState().cachedNotice,
    deps.currentVersion,
    deps.getState().dismissedVersion,
    sessionDismissedVersion,
  );
  let inFlight: Promise<ReleaseUpdateNotice | null> | null = null;

  const trySetState = (next: ReleaseCheckStoreState): boolean => {
    try {
      deps.setState(next);
      return true;
    } catch (error) {
      log.debug('Failed to persist release check state', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  const publish = (next: ReleaseUpdateNotice | null): void => {
    const unchanged =
      currentNotice?.version === next?.version &&
      currentNotice?.releaseUrl === next?.releaseUrl;
    currentNotice = next;
    if (unchanged) return;
    for (const listener of listeners) {
      try {
        listener(next);
      } catch {
        // Keep listener errors isolated.
      }
    }
  };

  const getCurrentNotice = (): ReleaseUpdateNotice | null => {
    if (!deps.isEnabled()) return null;
    const state = deps.getState();
    const candidate = currentNotice ?? state.cachedNotice;
    return validateNoticeForCurrentState(
      candidate,
      deps.currentVersion,
      state.dismissedVersion,
      sessionDismissedVersion,
    );
  };

  const clearNotice = (): void => {
    publish(null);
  };

  const dismiss = (version: string): void => {
    const normalized = normalizeSemverString(version) ?? version.trim();
    if (!normalized) return;
    if (!sessionDismissedVersion || !isVersionSuppressed(normalized, sessionDismissedVersion)) {
      sessionDismissedVersion = normalized;
    }
    const state = deps.getState();
    const persisted = trySetState({
      ...state,
      dismissedVersion: normalized,
      cachedNotice:
        state.cachedNotice && isVersionSuppressed(state.cachedNotice.version, normalized)
          ? null
          : state.cachedNotice,
    });
    if (!persisted) {
      if (currentNotice && isVersionSuppressed(currentNotice.version, normalized)) {
        currentNotice = null;
      }
      throw new Error('Failed to persist dismissed release version');
    }
    if (currentNotice && isVersionSuppressed(currentNotice.version, normalized)) {
      publish(null);
    }
  };

  const performCheck = async (): Promise<ReleaseUpdateNotice | null> => {
    if (!deps.isEnabled()) {
      publish(null);
      return null;
    }

    const state = deps.getState();
    const timestamp = now();
    if (
      typeof state.lastCheckedAt === 'number' &&
      Number.isFinite(state.lastCheckedAt) &&
      timestamp >= state.lastCheckedAt &&
      timestamp - state.lastCheckedAt < intervalMs
    ) {
      const cached = validateNoticeForCurrentState(
        state.cachedNotice,
        deps.currentVersion,
        state.dismissedVersion,
        sessionDismissedVersion,
      );
      publish(cached);
      return cached;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let bodyText: string;
    let checkedAt: number;
    try {
      const response = await raceWithAbort(
        fetchImpl(apiUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': RELEASE_CHECK_USER_AGENT,
          },
          credentials: 'omit',
          signal: controller.signal,
        }),
        controller.signal,
      );

      checkedAt = now();
      if (!response.ok) {
        await discardResponseBody(response, controller);
        if (!deps.isEnabled()) {
          publish(null);
          return null;
        }
        // Throttle after HTTP responses (such as rate limits) to avoid repeated calls.
        trySetState({ ...deps.getState(), lastCheckedAt: checkedAt });
        log.debug('Release check received non-OK status', { status: response.status });
        return null;
      }

      const contentLengthHeader = response.headers?.get?.('content-length') ?? null;
      if (contentLengthHeader !== null) {
        const parsedLength = /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : NaN;
        if (!Number.isSafeInteger(parsedLength) || parsedLength > MAX_RESPONSE_BYTES) {
          await discardResponseBody(response, controller);
          if (!deps.isEnabled()) {
            publish(null);
            return null;
          }
          trySetState({ ...deps.getState(), lastCheckedAt: checkedAt, cachedNotice: null });
          publish(null);
          return null;
        }
      }

      try {
        bodyText = await readBoundedResponseText(response, MAX_RESPONSE_BYTES, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) {
          if (!deps.isEnabled()) {
            publish(null);
            return null;
          }
          trySetState({ ...deps.getState(), lastCheckedAt: checkedAt });
          log.debug('Release check aborted during response body read');
          return getCurrentNotice();
        }
        if (!deps.isEnabled()) {
          publish(null);
          return null;
        }
        trySetState({ ...deps.getState(), lastCheckedAt: checkedAt, cachedNotice: null });
        publish(null);
        log.debug('Release check failed reading response body', {
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    } catch {
      if (!deps.isEnabled()) {
        publish(null);
        return null;
      }
      trySetState({ ...deps.getState(), lastCheckedAt: now() });
      log.debug('Release check failed silently due to network or timeout error');
      return getCurrentNotice();
    } finally {
      clearTimeout(timer);
    }

    if (!deps.isEnabled()) {
      publish(null);
      return null;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      trySetState({ ...deps.getState(), lastCheckedAt: checkedAt, cachedNotice: null });
      publish(null);
      return null;
    }

    const latest = findNewerRelease(payload, deps.currentVersion);
    const latestState = deps.getState();
    const visibleNotice = validateNoticeForCurrentState(
      latest,
      deps.currentVersion,
      latestState.dismissedVersion,
      sessionDismissedVersion,
    );
    if (!deps.isEnabled()) {
      publish(null);
      return null;
    }
    trySetState({
      ...latestState,
      lastCheckedAt: checkedAt,
      cachedNotice: latest,
    });
    publish(visibleNotice);
    return visibleNotice;
  };

  const checkOnLaunch = (): Promise<ReleaseUpdateNotice | null> => {
    if (inFlight) return inFlight;
    const run = performCheck()
      .catch(() => null)
      .finally(() => {
        if (inFlight === run) inFlight = null;
      });
    inFlight = run;
    return run;
  };

  const onNoticeChange = (listener: (notice: ReleaseUpdateNotice | null) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return {
    checkOnLaunch,
    getCurrentNotice,
    dismiss,
    clearNotice,
    onNoticeChange,
  };
}
