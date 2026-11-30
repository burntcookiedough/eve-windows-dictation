import {
  compareSemver,
  findNewerRelease,
  GITHUB_RELEASES_API_URL,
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
  if (!dismissedVersion) return false;
  const cmp = compareSemver(candidateVersion, dismissedVersion);
  if (cmp !== null) return cmp <= 0;
  return candidateVersion === dismissedVersion;
}

function validateNoticeForCurrentState(
  candidate: ReleaseUpdateNotice | null | undefined,
  currentVersion: string,
  dismissedVersion?: string,
): ReleaseUpdateNotice | null {
  if (!candidate || typeof candidate !== 'object') return null;
  const normalized = normalizeSemverString(candidate.version);
  if (!normalized || !isSafeReleasePageUrl(candidate.releaseUrl)) return null;
  const current = parseSemver(currentVersion);
  const parsedCandidate = parseSemver(normalized);
  if (!current || !parsedCandidate) return null;
  if (current.prerelease.length === 0 && parsedCandidate.prerelease.length > 0) return null;
  const cmp = compareSemver(normalized, currentVersion);
  if (cmp === null || cmp <= 0) return null;
  if (isVersionSuppressed(normalized, dismissedVersion)) return null;
  return { version: normalized, releaseUrl: candidate.releaseUrl };
}

export function createReleaseUpdateChecker(
  deps: ReleaseUpdateCheckerDependencies,
): ReleaseUpdateChecker {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const apiUrl = deps.apiUrl ?? GITHUB_RELEASES_API_URL;
  const intervalMs = deps.intervalMs ?? RELEASE_CHECK_INTERVAL_MS;
  const timeoutMs = deps.timeoutMs ?? RELEASE_CHECK_TIMEOUT_MS;
  const listeners = new Set<(notice: ReleaseUpdateNotice | null) => void>();

  let currentNotice: ReleaseUpdateNotice | null = validateNoticeForCurrentState(
    deps.getState().cachedNotice,
    deps.currentVersion,
    deps.getState().dismissedVersion,
  );
  let inFlight: Promise<ReleaseUpdateNotice | null> | null = null;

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
    return validateNoticeForCurrentState(candidate, deps.currentVersion, state.dismissedVersion);
  };

  const clearNotice = (): void => {
    publish(null);
  };

  const dismiss = (version: string): void => {
    const normalized = normalizeSemverString(version) ?? version.trim();
    if (!normalized) return;
    const state = deps.getState();
    deps.setState({
      ...state,
      dismissedVersion: normalized,
      cachedNotice:
        state.cachedNotice && isVersionSuppressed(state.cachedNotice.version, normalized)
          ? null
          : state.cachedNotice,
    });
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
      );
      publish(cached);
      return cached;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(apiUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': RELEASE_CHECK_USER_AGENT,
        },
        credentials: 'omit',
        signal: controller.signal,
      });
    } catch {
      log.debug('Release check failed silently due to network or timeout error');
      return getCurrentNotice();
    } finally {
      clearTimeout(timer);
    }

    const checkedAt = now();
    if (!response.ok) {
      // Throttle after HTTP responses (such as rate limits) to avoid repeated calls.
      deps.setState({ ...deps.getState(), lastCheckedAt: checkedAt });
      log.debug('Release check received non-OK status', { status: response.status });
      return null;
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const parsedLength = /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : NaN;
      if (!Number.isSafeInteger(parsedLength) || parsedLength > MAX_RESPONSE_BYTES) {
        deps.setState({ ...deps.getState(), lastCheckedAt: checkedAt, cachedNotice: null });
        publish(null);
        return null;
      }
    }

    let payload: unknown;
    try {
      const body = await response.text();
      if (body.length > MAX_RESPONSE_BYTES) {
        deps.setState({ ...deps.getState(), lastCheckedAt: checkedAt, cachedNotice: null });
        publish(null);
        return null;
      }
      payload = JSON.parse(body);
    } catch {
      deps.setState({ ...deps.getState(), lastCheckedAt: checkedAt, cachedNotice: null });
      publish(null);
      return null;
    }

    const latest = findNewerRelease(payload, deps.currentVersion);
    const latestState = deps.getState();
    const visibleNotice = validateNoticeForCurrentState(
      latest,
      deps.currentVersion,
      latestState.dismissedVersion,
    );
    deps.setState({
      ...latestState,
      lastCheckedAt: checkedAt,
      cachedNotice: latest,
    });
    publish(visibleNotice);
    return visibleNotice;
  };

  const checkOnLaunch = (): Promise<ReleaseUpdateNotice | null> => {
    if (inFlight) return inFlight;
    const run = performCheck().finally(() => {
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
