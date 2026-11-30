import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  compareSemver,
  findNewerRelease,
  GITHUB_LATEST_RELEASE_API_URL,
  GITHUB_RELEASES_API_URL,
  isSafeReleasePageUrl,
  normalizeSemverString,
  parseSemver,
  sanitizeReleaseCheckState,
} from '../src/shared/release-update.js';
import {
  createReleaseUpdateChecker,
  RELEASE_CHECK_INTERVAL_MS,
  RELEASE_CHECK_USER_AGENT,
} from '../src/main/services/release-check.js';
import type { ReleaseCheckStoreState } from '../src/main/services/settings.js';
import { handleMainWindowOpen } from '../src/main/windows/main-window-open.js';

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
    expect(findNewerRelease(releaseItem('v1.0.1'), '1.0.0')).toEqual({
      version: '1.0.1',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v1.0.1',
    });
    expect(
      findNewerRelease(
        [
          releaseItem('v0.9.0-beta.4', {
            html_url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.3',
          }),
          releaseItem('v0.9.0-beta.4', {
            html_url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases',
          }),
        ],
        '0.9.0-beta.3',
      ),
    ).toBeNull();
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

  test('throttles failed attempts, preserves cached notice, and cancels rejected response bodies', async () => {
    let persisted: ReleaseCheckStoreState = {};
    let currentTime = 1_700_000_000_000;
    let offlineCalls = 0;

    const offlineChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      fetch: async () => {
        offlineCalls += 1;
        throw new Error('getaddrinfo ENOTFOUND api.github.com');
      },
    });
    await expect(offlineChecker.checkOnLaunch()).resolves.toBeNull();
    expect(persisted.lastCheckedAt).toBe(currentTime);
    await expect(offlineChecker.checkOnLaunch()).resolves.toBeNull();
    expect(offlineCalls).toBe(1);

    let timeoutCalls = 0;
    persisted = {
      cachedNotice: {
        version: '0.9.0-beta.4',
        releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4',
      },
    };
    const timeoutChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      timeoutMs: 15,
      fetch: (_input, init) => {
        timeoutCalls += 1;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      },
    });
    await expect(timeoutChecker.checkOnLaunch()).resolves.toEqual({
      version: '0.9.0-beta.4',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4',
    });
    expect(persisted.lastCheckedAt).toBe(currentTime);
    await expect(timeoutChecker.checkOnLaunch()).resolves.toEqual({
      version: '0.9.0-beta.4',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4',
    });
    expect(timeoutCalls).toBe(1);

    persisted = {};
    let stalledAttempts = 0;
    const stalledBodyChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      timeoutMs: 25,
      fetch: async () => {
        stalledAttempts += 1;
        if (stalledAttempts === 1) {
          const neverEnds = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('['));
            },
          });
          return new Response(neverEnds, { status: 200 });
        }
        return new Response(JSON.stringify([releaseItem('v0.9.0-beta.4')]), { status: 200 });
      },
    });
    await expect(stalledBodyChecker.checkOnLaunch()).resolves.toBeNull();
    expect(persisted.lastCheckedAt).toBe(currentTime);
    await expect(stalledBodyChecker.checkOnLaunch()).resolves.toBeNull();
    expect(stalledAttempts).toBe(1);
    // After the throttle interval, subsequent check must not reuse a hung in-flight promise.
    currentTime += RELEASE_CHECK_INTERVAL_MS;
    const recovered = await stalledBodyChecker.checkOnLaunch();
    expect(recovered?.version).toBe('0.9.0-beta.4');
    expect(stalledAttempts).toBe(2);

    let rateLimitCalls = 0;
    let nonOkCancelled = false;
    persisted = {};
    const rateLimitedChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      fetch: async () => {
        rateLimitCalls += 1;
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            nonOkCancelled = true;
          },
        });
        return new Response(stream, { status: 403 });
      },
    });
    await expect(rateLimitedChecker.checkOnLaunch()).resolves.toBeNull();
    expect(nonOkCancelled).toBeTrue();
    await expect(rateLimitedChecker.checkOnLaunch()).resolves.toBeNull();
    expect(rateLimitCalls).toBe(1);

    let oversizedCancelled = false;
    persisted = {};
    const oversizedChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            oversizedCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-length': String(2 * 1024 * 1024) },
        });
      },
    });
    await expect(oversizedChecker.checkOnLaunch()).resolves.toBeNull();
    expect(oversizedCancelled).toBeTrue();
    expect(persisted.lastCheckedAt).toBe(currentTime);
  });

  test('uses latest stable endpoint for stable installs and ignores pre-release pages', async () => {
    let persisted: ReleaseCheckStoreState = {};
    const requests: string[] = [];
    const checker = createReleaseUpdateChecker({
      currentVersion: '1.0.0',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      fetch: async (input) => {
        requests.push(String(input));
        return new Response(JSON.stringify(releaseItem('v1.0.1')), { status: 200 });
      },
    });

    await expect(checker.checkOnLaunch()).resolves.toEqual({
      version: '1.0.1',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v1.0.1',
    });
    expect(requests).toEqual([GITHUB_LATEST_RELEASE_API_URL]);
  });

  test('does not publish or persist a notice if checks are disabled while a request is in flight', async () => {
    let persisted: ReleaseCheckStoreState = {};
    let enabled = true;
    let resolveFetch!: (response: Response) => void;
    const events: Array<{ version: string; releaseUrl: string } | null> = [];

    const checker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => enabled,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      fetch: () => new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    });
    checker.onNoticeChange((notice) => events.push(notice));

    const pending = checker.checkOnLaunch();
    enabled = false;
    checker.clearNotice();
    resolveFetch(new Response(JSON.stringify([releaseItem('v0.9.0-beta.4')]), { status: 200 }));

    await expect(pending).resolves.toBeNull();
    expect(checker.getCurrentNotice()).toBeNull();
    expect(persisted).toEqual({});
    expect(events).toEqual([]);
  });

  test('keeps dismissal hidden in memory and throws when persistence fails', async () => {
    let persisted: ReleaseCheckStoreState = {
      lastCheckedAt: 1_700_000_000_000,
      cachedNotice: {
        version: '0.9.0-beta.4',
        releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4',
      },
    };
    let shouldFailWrite = true;
    const checker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.3',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => {
        if (shouldFailWrite) {
          throw new Error('EACCES');
        }
        persisted = next;
      },
      now: () => 1_700_000_010_000,
    });

    expect(() => checker.dismiss('0.9.0-beta.4')).toThrow('Failed to persist dismissed release version');
    expect(persisted.dismissedVersion).toBeUndefined();
    expect(checker.getCurrentNotice()).toBeNull();
    await expect(checker.checkOnLaunch()).resolves.toBeNull();

    shouldFailWrite = false;
    expect(() => checker.dismiss('0.9.0-beta.4')).not.toThrow();
    expect(persisted.dismissedVersion).toBe('0.9.0-beta.4');
    expect(persisted.cachedNotice).toBeNull();
  });

  test('sanitizes malformed persisted release check state without crashing startup', () => {
    expect(sanitizeReleaseCheckState(null)).toEqual({});
    expect(sanitizeReleaseCheckState([])).toEqual({});
    expect(
      sanitizeReleaseCheckState({
        lastCheckedAt: 'not-a-number',
        dismissedVersion: 123,
        cachedNotice: { version: null, releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v1.0.0' },
      }),
    ).toEqual({});
    expect(
      sanitizeReleaseCheckState({
        lastCheckedAt: 1_700_000_000_000,
        dismissedVersion: '0.9.0-beta.4',
        cachedNotice: { version: '0.9.0-beta.5', releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5' },
      }),
    ).toEqual({
      lastCheckedAt: 1_700_000_000_000,
      dismissedVersion: '0.9.0-beta.4',
      cachedNotice: {
        version: '0.9.0-beta.5',
        releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
      },
    });
  });

  test('fails silently on malformed API responses and rejects unsafe or download URLs', async () => {
    const payloads: string[] = [
      '<html>502 Bad Gateway</html>',
      JSON.stringify({ message: 'Unexpected object' }),
      JSON.stringify([
        { tag_name: 'v0.9.0-beta.4', html_url: 'javascript:alert(1)' },
        { tag_name: 'v0.9.0-beta.4', html_url: 'http://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4' },
        { tag_name: 'v0.9.0-beta.4', html_url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.4/Eve.Web.Setup.0.9.0-beta.4.exe' },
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

    expect(isSafeReleasePageUrl('https://github.com/burntcookiedough/eve-windows-dictation/releases')).toBeTrue();
    expect(isSafeReleasePageUrl('https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4')).toBeTrue();
    expect(isSafeReleasePageUrl('https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.4/Eve.Web.Setup.0.9.0-beta.4.exe')).toBeFalse();
    expect(isSafeReleasePageUrl('https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/..')).toBeFalse();
    expect(isSafeReleasePageUrl('https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/%2e%2e')).toBeFalse();
    expect(isSafeReleasePageUrl('https://github.com/other/repo/releases/tag/v1.0.0')).toBeFalse();
    expect(isSafeReleasePageUrl('javascript:alert(1)')).toBeFalse();
  });
});

describe('window-open policy and IPC toggle behavior', () => {
  test('main window open handler denies popups and only opens validated release pages externally', () => {
    const opened: string[] = [];
    const openExternal = async (url: string) => {
      opened.push(url);
    };

    expect(handleMainWindowOpen('https://example.com', openExternal)).toEqual({ action: 'deny' });
    expect(
      handleMainWindowOpen(
        'https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.4/Eve.Web.Setup.0.9.0-beta.4.exe',
        openExternal,
      ),
    ).toEqual({ action: 'deny' });
    expect(
      handleMainWindowOpen(
        'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4',
        openExternal,
      ),
    ).toEqual({ action: 'deny' });

    expect(opened).toEqual([
      'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4',
    ]);
  });

  test('exercises IPC checkForUpdates toggle and release URL validation in an isolated process', async () => {
    const fixturePath = resolve(import.meta.dir, 'fixtures/release-check-ipc-fixture.ts');
    const childEnv = { ...process.env };
    delete childEnv.ELECTRON_RUN_AS_NODE;

    const proc = Bun.spawn([process.execPath, 'test', fixturePath], {
      cwd: resolve(import.meta.dir, '..'),
      env: childEnv,
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (exitCode !== 0) {
      console.error(stdout);
      console.error(stderr);
    }

    expect(exitCode).toBe(0);
  }, 30_000);
});
