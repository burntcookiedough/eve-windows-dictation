import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  compareSemver,
  findNewerRelease,
  GITHUB_RELEASES_API_URL,
  isSafeHttpsUrl,
  isSafeReleasePageUrl,
  normalizeSemverString,
  parseSemver,
} from '../src/shared/release-update.js';
import {
  createReleaseUpdateChecker,
  RELEASE_CHECK_INTERVAL_MS,
  RELEASE_CHECK_USER_AGENT,
} from '../src/main/services/release-check.js';
import type { ReleaseCheckStoreState } from '../src/main/services/settings.js';

function releaseItem(tag: string, overrides: Record<string, unknown> = {}) {
  return {
    tag_name: tag,
    html_url: `https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/${tag}`,
    prerelease: tag.includes('-'),
    draft: false,
    ...overrides,
  };
}

describe('release semver parsing and comparison', () => {
  test('orders pre-releases and stable versions according to semver', () => {
    expect(compareSemver('0.9.0-beta.3', '0.9.0-beta.4')).toBe(-1);
    expect(compareSemver('0.9.0-beta.9', '0.9.0-beta.10')).toBe(-1);
    expect(compareSemver('0.9.0-beta.4', '0.9.0')).toBe(-1);
    expect(compareSemver('0.9.0-beta.4', '1.0.0')).toBe(-1);
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-beta.1')).toBe(-1);
    expect(compareSemver('1.0.0-beta.1', '1.0.0')).toBe(-1);
    expect(compareSemver('v0.9.0-beta.3+build.1', '0.9.0-beta.3')).toBe(0);
    expect(compareSemver('1.0.0', '0.9.0-beta.4')).toBe(1);
    expect(normalizeSemverString('v0.9.0-beta.4+sha.abc')).toBe('0.9.0-beta.4');
    expect(parseSemver('not-a-version')).toBeNull();
  });

  test('finds beta.4 from beta.3 and ignores equal, older, draft, or non-matching releases', () => {
    const notice = findNewerRelease(
      [
        releaseItem('v0.9.0-beta.5', { draft: true }),
        releaseItem('v0.9.0-beta.2'),
        releaseItem('v0.9.0-beta.3'),
        releaseItem('v0.9.0-beta.4'),
      ],
      '0.9.0-beta.3',
    );
    expect(notice).toEqual({
      version: '0.9.0-beta.4',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4',
    });

    expect(findNewerRelease([releaseItem('v0.9.0-beta.3')], '0.9.0-beta.3')).toBeNull();
    expect(findNewerRelease([releaseItem('v0.9.0-beta.2')], '0.9.0-beta.3')).toBeNull();
    expect(findNewerRelease([releaseItem('v1.1.0-beta.1')], '1.0.0')).toBeNull();
    expect(findNewerRelease([releaseItem('v1.0.1')], '1.0.0')).toEqual({
      version: '1.0.1',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v1.0.1',
    });
  });
});

describe('release update checker', () => {
  test('throttles checks to at most once per day and makes zero requests when disabled', async () => {
    let persisted: ReleaseCheckStoreState = {};
    let currentTime = 1_700_000_000_000;
    let enabled = true;
    const requests: Array<{ input: string; init?: RequestInit }> = [];

    const checker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => enabled,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      fetch: async (input, init) => {
        requests.push({ input: String(input), init });
        return new Response(JSON.stringify([releaseItem('v0.9.0-beta.4')]), { status: 200 });
      },
    });

    const first = await checker.checkOnLaunch();
    expect(first).toEqual({
      version: '0.9.0-beta.4',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.input).toBe(GITHUB_RELEASES_API_URL);
    expect(requests[0]!.init?.method).toBe('GET');
    expect(requests[0]!.init?.credentials).toBe('omit');
    expect(requests[0]!.init?.headers).toEqual({
      Accept: 'application/vnd.github+json',
      'User-Agent': RELEASE_CHECK_USER_AGENT,
    });
    expect(requests[0]!.init?.body).toBeUndefined();

    // Within 24 hours: no new HTTP request, cached notice stays available.
    currentTime += RELEASE_CHECK_INTERVAL_MS - 1_000;
    const second = await checker.checkOnLaunch();
    expect(second).toEqual(first);
    expect(requests).toHaveLength(1);

    // At 24 hours: queries again.
    currentTime += 1_000;
    const third = await checker.checkOnLaunch();
    expect(third).toEqual(first);
    expect(requests).toHaveLength(2);

    // When disabled: makes no network requests even after interval elapses.
    enabled = false;
    currentTime += RELEASE_CHECK_INTERVAL_MS * 2;
    expect(await checker.checkOnLaunch()).toBeNull();
    expect(checker.getCurrentNotice()).toBeNull();
    expect(requests).toHaveLength(2);
  });

  test('suppresses dismissed versions while allowing newer releases later', async () => {
    let persisted: ReleaseCheckStoreState = {};
    let currentTime = 1_700_000_000_000;
    let availableTag = 'v0.9.0-beta.4';
    const events: Array<{ version: string; releaseUrl: string } | null> = [];

    const checker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      fetch: async () => new Response(JSON.stringify([releaseItem(availableTag)]), { status: 200 }),
    });
    checker.onNoticeChange((notice) => events.push(notice));

    const found = await checker.checkOnLaunch();
    expect(found?.version).toBe('0.9.0-beta.4');

    checker.dismiss('0.9.0-beta.4');
    expect(checker.getCurrentNotice()).toBeNull();
    expect(events.at(-1)).toBeNull();

    // Same version stays hidden across throttled and unthrottled checks.
    expect(await checker.checkOnLaunch()).toBeNull();
    currentTime += RELEASE_CHECK_INTERVAL_MS;
    expect(await checker.checkOnLaunch()).toBeNull();

    // Newer version shows again.
    availableTag = 'v0.9.0-beta.5';
    currentTime += RELEASE_CHECK_INTERVAL_MS;
    const newer = await checker.checkOnLaunch();
    expect(newer).toEqual({
      version: '0.9.0-beta.5',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
    });
  });

  test('never shows a notice for the version the user is already running', async () => {
    let persisted: ReleaseCheckStoreState = {
      lastCheckedAt: 1_700_000_000_000,
      cachedNotice: {
        version: '0.9.0-beta.4',
        releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4',
      },
    };
    const checker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.4',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => 1_700_000_010_000,
      fetch: async () => new Response(JSON.stringify([releaseItem('v0.9.0-beta.4')]), { status: 200 }),
    });

    expect(checker.getCurrentNotice()).toBeNull();
    expect(await checker.checkOnLaunch()).toBeNull();
  });

  test('fails silently on offline errors, timeouts, and rate limits', async () => {
    let persisted: ReleaseCheckStoreState = {};
    let currentTime = 1_700_000_000_000;

    const offlineChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      fetch: async () => { throw new Error('getaddrinfo ENOTFOUND api.github.com'); },
    });
    await expect(offlineChecker.checkOnLaunch()).resolves.toBeNull();
    expect(persisted.lastCheckedAt).toBeUndefined();

    const timeoutChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      timeoutMs: 15,
      fetch: (_input, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }),
    });
    await expect(timeoutChecker.checkOnLaunch()).resolves.toBeNull();

    let rateLimitCalls = 0;
    const rateLimitedChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      fetch: async () => {
        rateLimitCalls += 1;
        return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403 });
      },
    });
    await expect(rateLimitedChecker.checkOnLaunch()).resolves.toBeNull();
    await expect(rateLimitedChecker.checkOnLaunch()).resolves.toBeNull();
    expect(rateLimitCalls).toBe(1);
  });

  test('fails silently on malformed API responses and rejects unsafe release URLs', async () => {
    const payloads: string[] = [
      '<html>502 Bad Gateway</html>',
      JSON.stringify({ message: 'Unexpected object' }),
      JSON.stringify([
        { tag_name: 'v0.9.0-beta.4', html_url: 'javascript:alert(1)' },
        { tag_name: 'v0.9.0-beta.4', html_url: 'http://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4' },
        { tag_name: 'v0.9.0-beta.4', html_url: 'https://evil.example/releases/tag/v0.9.0-beta.4' },
        { tag_name: 'invalid-tag', html_url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4' },
        { html_url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4' },
      ]),
    ];

    for (const body of payloads) {
      let persisted: ReleaseCheckStoreState = {};
      const checker = createReleaseUpdateChecker({
        currentVersion: '0.9.0-beta.3',
        isEnabled: () => true,
        getState: () => persisted,
        setState: (next) => { persisted = next; },
        fetch: async () => new Response(body, { status: 200 }),
      });
      await expect(checker.checkOnLaunch()).resolves.toBeNull();
      expect(checker.getCurrentNotice()).toBeNull();
    }

    expect(isSafeReleasePageUrl('https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4')).toBeTrue();
    expect(isSafeReleasePageUrl('https://github.com/other/repo/releases/tag/v1.0.0')).toBeFalse();
    expect(isSafeReleasePageUrl('javascript:alert(1)')).toBeFalse();
    expect(isSafeHttpsUrl('https://github.com/burntcookiedough/eve-windows-dictation/releases')).toBeTrue();
    expect(isSafeHttpsUrl('http://github.com/burntcookiedough/eve-windows-dictation/releases')).toBeFalse();
  });
});

describe('release update notice UI and safe external link wiring', () => {
  const source = (relativePath: string) => readFileSync(new URL(relativePath, import.meta.url), 'utf8');

  test('routes release links through safe Electron external-link handling', () => {
    const mainWindow = source('../src/main/windows/main.ts');
    const ipcHandlers = source('../src/main/ipc/handlers.ts');
    const noticeComponent = source('../src/renderer/app/components/ReleaseUpdateNotice.svelte');
    const appView = source('../src/renderer/app/App.svelte');

    expect(mainWindow).toContain('setWindowOpenHandler');
    expect(mainWindow).toContain('shell.openExternal');
    expect(mainWindow).toContain("return { action: 'deny' };");
    expect(ipcHandlers).toContain('isSafeReleasePageUrl');
    expect(ipcHandlers).toContain('shell.openExternal(url)');
    expect(noticeComponent).toContain('data-release-update-notice');
    expect(noticeComponent).toContain('data-release-update-link');
    expect(noticeComponent).toContain('data-release-update-dismiss');
    expect(appView).toContain('<ReleaseUpdateNotice');
  });
});
