export const GITHUB_RELEASES_API_URL =
  'https://api.github.com/repos/burntcookiedough/eve-windows-dictation/releases?per_page=10';

export const GITHUB_LATEST_RELEASE_API_URL =
  'https://api.github.com/repos/burntcookiedough/eve-windows-dictation/releases/latest';

export const GITHUB_RELEASES_PAGE_PREFIX =
  'https://github.com/burntcookiedough/eve-windows-dictation/releases/';

export interface SemverVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

export interface ReleaseUpdateNotice {
  readonly version: string;
  readonly releaseUrl: string;
}

export interface ReleaseCheckStoreState {
  lastCheckedAt?: number;
  dismissedVersion?: string;
  cachedNotice?: ReleaseUpdateNotice | null;
}

export function getReleaseCheckApiUrl(currentVersion: string): string {
  const current = parseSemver(currentVersion);
  if (current && current.prerelease.length === 0) {
    return GITHUB_LATEST_RELEASE_API_URL;
  }
  return GITHUB_RELEASES_API_URL;
}

export function sanitizeReleaseCheckState(stored: unknown): ReleaseCheckStoreState {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return {};
  }
  const record = stored as Record<string, unknown>;
  const result: ReleaseCheckStoreState = {};

  if (typeof record.lastCheckedAt === 'number' && Number.isFinite(record.lastCheckedAt)) {
    result.lastCheckedAt = record.lastCheckedAt;
  }
  if (typeof record.dismissedVersion === 'string') {
    result.dismissedVersion = record.dismissedVersion;
  }
  if (
    record.cachedNotice &&
    typeof record.cachedNotice === 'object' &&
    !Array.isArray(record.cachedNotice)
  ) {
    const notice = record.cachedNotice as Record<string, unknown>;
    if (typeof notice.version === 'string' && typeof notice.releaseUrl === 'string') {
      result.cachedNotice = {
        version: notice.version,
        releaseUrl: notice.releaseUrl,
      };
    }
  }

  return result;
}

const CORE_PART_RE = /^(0|[1-9]\d*)$/;
const PRERELEASE_ID_RE = /^(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)$/;
const BUILD_METADATA_RE = /^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/;
const SAFE_RELEASE_TAG_PATH_RE =
  /^\/burntcookiedough\/eve-windows-dictation\/releases\/tag\/[^/]+$/;

function parseVersionParts(raw: string): { parsed: SemverVersion; normalized: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const withoutPrefix = trimmed.startsWith('v') || trimmed.startsWith('V')
    ? trimmed.slice(1)
    : trimmed;
  if (!withoutPrefix) return null;

  const plusIndex = withoutPrefix.indexOf('+');
  const withoutBuild = plusIndex === -1 ? withoutPrefix : withoutPrefix.slice(0, plusIndex);
  if (plusIndex !== -1) {
    const build = withoutPrefix.slice(plusIndex + 1);
    if (!BUILD_METADATA_RE.test(build)) return null;
  }

  const dashIndex = withoutBuild.indexOf('-');
  const corePart = dashIndex === -1 ? withoutBuild : withoutBuild.slice(0, dashIndex);
  const prereleasePart = dashIndex === -1 ? '' : withoutBuild.slice(dashIndex + 1);
  if (dashIndex !== -1 && prereleasePart.length === 0) return null;

  const coreSegments = corePart.split('.');
  if (coreSegments.length !== 3) return null;
  const [majorRaw, minorRaw, patchRaw] = coreSegments;
  if (!majorRaw || !minorRaw || !patchRaw) return null;
  if (!CORE_PART_RE.test(majorRaw) || !CORE_PART_RE.test(minorRaw) || !CORE_PART_RE.test(patchRaw)) {
    return null;
  }

  const major = Number(majorRaw);
  const minor = Number(minorRaw);
  const patch = Number(patchRaw);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  const prerelease: (number | string)[] = [];
  if (prereleasePart.length > 0) {
    for (const id of prereleasePart.split('.')) {
      if (!PRERELEASE_ID_RE.test(id)) return null;
      if (CORE_PART_RE.test(id)) {
        const numeric = Number(id);
        if (!Number.isSafeInteger(numeric)) return null;
        prerelease.push(numeric);
      } else {
        prerelease.push(id);
      }
    }
  }

  const normalized = prerelease.length > 0
    ? `${major}.${minor}.${patch}-${prerelease.join('.')}`
    : `${major}.${minor}.${patch}`;

  return {
    parsed: { major, minor, patch, prerelease },
    normalized,
  };
}

export function parseSemver(raw: string): SemverVersion | null {
  return parseVersionParts(raw)?.parsed ?? null;
}

export function normalizeSemverString(raw: string): string | null {
  return parseVersionParts(raw)?.normalized ?? null;
}

export function compareParsedSemver(a: SemverVersion, b: SemverVersion): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aHasPre = a.prerelease.length > 0;
  const bHasPre = b.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;

  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const left = a.prerelease[index];
    const right = b.prerelease[index];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;

    if (typeof left === 'number' && typeof right === 'number') {
      return left < right ? -1 : 1;
    }
    if (typeof left === 'number') return -1;
    if (typeof right === 'number') return 1;
    return left < right ? -1 : 1;
  }

  return 0;
}

export function compareSemver(a: string, b: string): number | null {
  const parsedA = parseSemver(a);
  const parsedB = parseSemver(b);
  if (!parsedA || !parsedB) return null;
  return compareParsedSemver(parsedA, parsedB);
}

export function isSafeReleasePageUrl(rawUrl: unknown, expectedTag?: string): rawUrl is string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname !== 'github.com' ||
      parsed.port !== '' ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return false;
    }
    if (parsed.pathname === '/burntcookiedough/eve-windows-dictation/releases') {
      return expectedTag === undefined;
    }
    if (!SAFE_RELEASE_TAG_PATH_RE.test(parsed.pathname)) {
      return false;
    }
    const tag = decodeURIComponent(
      parsed.pathname.slice('/burntcookiedough/eve-windows-dictation/releases/tag/'.length),
    );
    if (!(tag.length > 0 && tag !== '.' && tag !== '..' && !tag.includes('/') && !tag.includes('\\'))) {
      return false;
    }
    return expectedTag === undefined || tag === expectedTag;
  } catch {
    return false;
  }
}

export function findNewerRelease(payload: unknown, currentVersion: string): ReleaseUpdateNotice | null {
  const current = parseSemver(currentVersion);
  const items = Array.isArray(payload)
    ? payload.slice(0, 50)
    : typeof payload === 'object' && payload !== null
      ? [payload]
      : null;
  if (!current || !items) return null;

  const allowPrerelease = current.prerelease.length > 0;
  let best: { parsed: SemverVersion; notice: ReleaseUpdateNotice } | null = null;

  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.draft === true) continue;
    if (typeof record.tag_name !== 'string') continue;
    if (!isSafeReleasePageUrl(record.html_url, record.tag_name)) continue;

    const candidate = parseVersionParts(record.tag_name);
    if (!candidate) continue;

    const isPrerelease = record.prerelease === true || candidate.parsed.prerelease.length > 0;
    if (!allowPrerelease && isPrerelease) continue;
    if (compareParsedSemver(candidate.parsed, current) <= 0) continue;

    if (!best || compareParsedSemver(candidate.parsed, best.parsed) > 0) {
      best = {
        parsed: candidate.parsed,
        notice: {
          version: candidate.normalized,
          releaseUrl: record.html_url,
        },
      };
    }
  }

  return best?.notice ?? null;
}
