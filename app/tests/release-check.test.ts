import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { compileModule } from 'svelte/compiler';
import ts from 'typescript';
import {
  compareSemver,
  findNewerRelease,
  GITHUB_LATEST_RELEASE_API_URL,
  GITHUB_RELEASES_API_URL,
  isSafeReleasePageUrl,
  normalizeSemverString,
  parseSemver,
  sanitizeReleaseCheckState,
  type ReleaseUpdateNotice,
} from '../src/shared/release-update.js';
import {
  createReleaseUpdateChecker,
  RELEASE_CHECK_INTERVAL_MS,
  RELEASE_CHECK_USER_AGENT,
} from '../src/main/services/release-check.js';
import type { ReleaseCheckStoreState } from '../src/main/services/settings.js';
import { handleMainWindowOpen } from '../src/main/windows/main-window-open.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/types.js';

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
    expect(compareSemver('0.9.0-beta.4', '0.9.0-beta.5')).toBe(-1);
    expect(compareSemver('0.9.0-beta.9', '0.9.0-beta.10')).toBe(-1);
    expect(compareSemver('0.9.0-beta.5', '0.9.0')).toBe(-1);
    expect(compareSemver('0.9.0-beta.5', '1.0.0')).toBe(-1);
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-beta.1')).toBe(-1);
    expect(compareSemver('1.0.0-beta.1', '1.0.0')).toBe(-1);
    expect(compareSemver('v0.9.0-beta.4+build.1', '0.9.0-beta.4')).toBe(0);
    expect(compareSemver('1.0.0', '0.9.0-beta.5')).toBe(1);
    expect(normalizeSemverString('v0.9.0-beta.5+sha.abc')).toBe('0.9.0-beta.5');
    expect(parseSemver('not-a-version')).toBeNull();
  });

  test('finds beta.5 from beta.4 and ignores equal, older, draft, or non-matching releases', () => {
    const notice = findNewerRelease(
      [
        releaseItem('v0.9.0-beta.6', { draft: true }),
        releaseItem('v0.9.0-beta.3'),
        releaseItem('v0.9.0-beta.4'),
        releaseItem('v0.9.0-beta.5'),
      ],
      '0.9.0-beta.4',
    );
    expect(notice).toEqual({
      version: '0.9.0-beta.5',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
    });

    expect(findNewerRelease([releaseItem('v0.9.0-beta.4')], '0.9.0-beta.4')).toBeNull();
    expect(findNewerRelease([releaseItem('v0.9.0-beta.3')], '0.9.0-beta.4')).toBeNull();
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
          releaseItem('v0.9.0-beta.5', {
            html_url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4',
          }),
          releaseItem('v0.9.0-beta.5', {
            html_url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases',
          }),
        ],
        '0.9.0-beta.4',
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
      currentVersion: '0.9.0-beta.4',
      isEnabled: () => enabled,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      fetch: async (input, init) => {
        requests.push({ input: String(input), init });
        return new Response(JSON.stringify([releaseItem('v0.9.0-beta.5')]), { status: 200 });
      },
    });

    const first = await checker.checkOnLaunch();
    expect(first).toEqual({
      version: '0.9.0-beta.5',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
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
    let availableTag = 'v0.9.0-beta.5';
    const events: Array<{ version: string; releaseUrl: string } | null> = [];

    const checker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.4',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => currentTime,
      fetch: async () => new Response(JSON.stringify([releaseItem(availableTag)]), { status: 200 }),
    });
    checker.onNoticeChange((notice) => events.push(notice));

    const found = await checker.checkOnLaunch();
    expect(found?.version).toBe('0.9.0-beta.5');

    checker.dismiss('0.9.0-beta.5');
    expect(checker.getCurrentNotice()).toBeNull();
    expect(events.at(-1)).toBeNull();

    // Same version stays hidden across throttled and unthrottled checks.
    expect(await checker.checkOnLaunch()).toBeNull();
    currentTime += RELEASE_CHECK_INTERVAL_MS;
    expect(await checker.checkOnLaunch()).toBeNull();

    // Newer version shows again.
    availableTag = 'v0.9.0-beta.6';
    currentTime += RELEASE_CHECK_INTERVAL_MS;
    const newer = await checker.checkOnLaunch();
    expect(newer).toEqual({
      version: '0.9.0-beta.6',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.6',
    });
  });

  test('never shows a notice for the version the user is already running', async () => {
    let persisted: ReleaseCheckStoreState = {
      lastCheckedAt: 1_700_000_000_000,
      cachedNotice: {
        version: '0.9.0-beta.5',
        releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
      },
    };
    const checker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.5',
      isEnabled: () => true,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      now: () => 1_700_000_010_000,
      fetch: async () => new Response(JSON.stringify([releaseItem('v0.9.0-beta.5')]), { status: 200 }),
    });

    expect(checker.getCurrentNotice()).toBeNull();
    expect(await checker.checkOnLaunch()).toBeNull();
  });

  test('throttles failed attempts, preserves cached notice, and cancels rejected response bodies', async () => {
    let persisted: ReleaseCheckStoreState = {};
    let currentTime = 1_700_000_000_000;
    let offlineCalls = 0;

    const offlineChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.4',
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
        version: '0.9.0-beta.5',
        releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
      },
    };
    const timeoutChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.4',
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
      version: '0.9.0-beta.5',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
    });
    expect(persisted.lastCheckedAt).toBe(currentTime);
    await expect(timeoutChecker.checkOnLaunch()).resolves.toEqual({
      version: '0.9.0-beta.5',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
    });
    expect(timeoutCalls).toBe(1);

    persisted = {};
    let stalledAttempts = 0;
    const stalledBodyChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.4',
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
        return new Response(JSON.stringify([releaseItem('v0.9.0-beta.5')]), { status: 200 });
      },
    });
    await expect(stalledBodyChecker.checkOnLaunch()).resolves.toBeNull();
    expect(persisted.lastCheckedAt).toBe(currentTime);
    await expect(stalledBodyChecker.checkOnLaunch()).resolves.toBeNull();
    expect(stalledAttempts).toBe(1);
    // After the throttle interval, subsequent check must not reuse a hung in-flight promise.
    currentTime += RELEASE_CHECK_INTERVAL_MS;
    const recovered = await stalledBodyChecker.checkOnLaunch();
    expect(recovered?.version).toBe('0.9.0-beta.5');
    expect(stalledAttempts).toBe(2);

    let rateLimitCalls = 0;
    let nonOkCancelled = false;
    persisted = {};
    const rateLimitedChecker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.4',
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
      currentVersion: '0.9.0-beta.4',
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
      currentVersion: '0.9.0-beta.4',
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
    resolveFetch(new Response(JSON.stringify([releaseItem('v0.9.0-beta.5')]), { status: 200 }));

    await expect(pending).resolves.toBeNull();
    expect(checker.getCurrentNotice()).toBeNull();
    expect(persisted).toEqual({});
    expect(events).toEqual([]);
  });

  test('keeps dismissal hidden in memory, notifies listeners, and throws when persistence fails', async () => {
    let persisted: ReleaseCheckStoreState = {
      lastCheckedAt: 1_700_000_000_000,
      cachedNotice: {
        version: '0.9.0-beta.5',
        releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
      },
    };
    let shouldFailWrite = true;
    const events: Array<ReleaseUpdateNotice | null> = [];
    const checker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.4',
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
    checker.onNoticeChange((notice) => events.push(notice));

    expect(() => checker.dismiss('0.9.0-beta.5')).toThrow('Failed to persist dismissed release version');
    expect(events).toEqual([null]);
    expect(persisted.dismissedVersion).toBeUndefined();
    expect(checker.getCurrentNotice()).toBeNull();
    await expect(checker.checkOnLaunch()).resolves.toBeNull();

    shouldFailWrite = false;
    expect(() => checker.dismiss('0.9.0-beta.5')).not.toThrow();
    expect(events).toEqual([null]);
    expect(persisted.dismissedVersion).toBe('0.9.0-beta.5');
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
        dismissedVersion: '0.9.0-beta.5',
        cachedNotice: { version: '0.9.0-beta.6', releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.6' },
      }),
    ).toEqual({
      lastCheckedAt: 1_700_000_000_000,
      dismissedVersion: '0.9.0-beta.5',
      cachedNotice: {
        version: '0.9.0-beta.6',
        releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.6',
      },
    });
  });

  test('fails silently on malformed API responses and rejects unsafe or download URLs', async () => {
    const payloads: string[] = [
      '<html>502 Bad Gateway</html>',
      JSON.stringify({ message: 'Unexpected object' }),
      JSON.stringify([
        { tag_name: 'v0.9.0-beta.5', html_url: 'javascript:alert(1)' },
        { tag_name: 'v0.9.0-beta.5', html_url: 'http://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5' },
        { tag_name: 'v0.9.0-beta.5', html_url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.5/Eve.Web.Setup.0.9.0-beta.5.exe' },
        { tag_name: 'v0.9.0-beta.5', html_url: 'https://evil.example/releases/tag/v0.9.0-beta.5' },
        { tag_name: 'invalid-tag', html_url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5' },
        { html_url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5' },
      ]),
    ];

    for (const body of payloads) {
      let persisted: ReleaseCheckStoreState = {};
      const checker = createReleaseUpdateChecker({
        currentVersion: '0.9.0-beta.4',
        isEnabled: () => true,
        getState: () => persisted,
        setState: (next) => { persisted = next; },
        fetch: async () => new Response(body, { status: 200 }),
      });
      await expect(checker.checkOnLaunch()).resolves.toBeNull();
      expect(checker.getCurrentNotice()).toBeNull();
    }

    expect(isSafeReleasePageUrl('https://github.com/burntcookiedough/eve-windows-dictation/releases')).toBeTrue();
    expect(isSafeReleasePageUrl('https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5')).toBeTrue();
    expect(isSafeReleasePageUrl('https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.5/Eve.Web.Setup.0.9.0-beta.5.exe')).toBeFalse();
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
        'https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.5/Eve.Web.Setup.0.9.0-beta.5.exe',
        openExternal,
      ),
    ).toEqual({ action: 'deny' });
    expect(
      handleMainWindowOpen(
        'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
        openExternal,
      ),
    ).toEqual({ action: 'deny' });

    expect(opened).toEqual([
      'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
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

describe('main wiring and Svelte rollback behavior', () => {
  interface AppNoticeProbe {
    getNotice(): ReleaseUpdateNotice | null;
    getRevision(): number;
    setNotice(next: ReleaseUpdateNotice | null): void;
    dismissReleaseNotice(version: string): void;
    dispose(): void;
  }

  interface SettingsRollbackProbe {
    getSettings(): Settings;
    setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void;
    updateSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void>;
    dispose(): void;
  }

  let probeDir = '';
  let createAppNoticeProbe: (env: {
    dismissReleaseUpdate: (version: string) => Promise<void>;
    toast: (message: string, type?: string) => void;
  }) => AppNoticeProbe;
  let createSettingsRollbackProbe: (env: {
    updateSetting: <K extends keyof Settings>(key: K, value: Settings[K]) => Promise<void>;
    toast: (message: string, type?: string) => void;
  }) => SettingsRollbackProbe;

  beforeAll(async () => {
    probeDir = mkdtempSync(join(tmpdir(), 'eve-release-check-probe-'));
    const svelteInternalClient = import.meta.resolve('svelte/internal/client');
    const sharedTypesUrl = new URL('../src/shared/types.ts', import.meta.url).href;

    const extractScriptDecls = (fileUrl: URL, wantedVars: Set<string>, wantedFns: Set<string>): string => {
      const svelteSource = readFileSync(fileUrl, 'utf8');
      const script = svelteSource.split('<script lang="ts">')[1]!.split('</script>')[0]!;
      const sourceFile = ts.createSourceFile(fileUrl.pathname, script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      return sourceFile.statements
        .filter((stmt) => {
          if (ts.isVariableStatement(stmt)) {
            return stmt.declarationList.declarations.some(
              (decl) => ts.isIdentifier(decl.name) && wantedVars.has(decl.name.text),
            );
          }
          return ts.isFunctionDeclaration(stmt) && wantedFns.has(stmt.name?.text ?? '');
        })
        .map((stmt) => stmt.getText(sourceFile))
        .join('\n');
    };

    const appDecls = extractScriptDecls(
      new URL('../src/renderer/app/App.svelte', import.meta.url),
      new Set(['releaseNotice', 'releaseNoticeRevision']),
      new Set(['dismissReleaseNotice']),
    );
    const appProbeSource = `
      export function createAppNoticeProbe(env) {
        const prevWindow = globalThis.window;
        const window = { murmurMain: { dismissReleaseUpdate: env.dismissReleaseUpdate } };
        const toast = env.toast;
        let controls;
        globalThis.window = window;
        try {
          const dispose = $effect.root(() => {
            ${appDecls}
            const runWithWindow = (fn) => (...args) => {
              const saved = globalThis.window;
              globalThis.window = window;
              try { return fn(...args); } finally { globalThis.window = saved; }
            };
            controls = {
              getNotice: () => releaseNotice,
              getRevision: () => releaseNoticeRevision,
              setNotice: (next) => { releaseNotice = next; },
              dismissReleaseNotice: runWithWindow(dismissReleaseNotice),
            };
          });
          return { ...controls, dispose };
        } finally {
          globalThis.window = prevWindow;
        }
      }
    `;

    const settingsDecls = extractScriptDecls(
      new URL('../src/renderer/app/views/SettingsView.svelte', import.meta.url),
      new Set(['settings']),
      new Set(['updateSetting']),
    );
    const settingsProbeSource = `
      import { DEFAULT_SETTINGS } from ${JSON.stringify(sharedTypesUrl)};
      export function createSettingsRollbackProbe(env) {
        const prevWindow = globalThis.window;
        const window = { murmurMain: { updateSetting: env.updateSetting } };
        const toast = env.toast;
        let controls;
        globalThis.window = window;
        try {
          const dispose = $effect.root(() => {
            ${settingsDecls}
            const runWithWindow = (fn) => (...args) => {
              const saved = globalThis.window;
              globalThis.window = window;
              try { return fn(...args); } finally { globalThis.window = saved; }
            };
            controls = {
              getSettings: () => ({ ...settings }),
              setSetting: (key, value) => { settings[key] = value; },
              updateSetting: runWithWindow(updateSetting),
            };
          });
          return { ...controls, dispose };
        } finally {
          globalThis.window = prevWindow;
        }
      }
    `;

    const compileProbe = (name: string, tsSource: string) => {
      const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(tsSource);
      const compiled = compileModule(js, { filename: `${name}.svelte.js`, generate: 'client', dev: false }).js.code
        .replaceAll('svelte/internal/client', svelteInternalClient);
      const outPath = join(probeDir, `${name}.mjs`);
      writeFileSync(outPath, compiled);
      return pathToFileURL(outPath).href;
    };

    ({ createAppNoticeProbe } = await import(compileProbe('app-notice-probe', appProbeSource)));
    ({ createSettingsRollbackProbe } = await import(compileProbe('settings-rollback-probe', settingsProbeSource)));
  });

  afterAll(() => {
    if (probeDir) rmSync(probeDir, { recursive: true, force: true });
  });

  test('index.ts startApplication wires releaseChecker.isEnabled to normalized getSettings().checkForUpdates', async () => {
    const source = ts.createSourceFile(
      'index.ts',
      readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const start = source.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'startApplication',
    );
    const script = ts.transpileModule(start!.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;

    let capturedDeps: {
      currentVersion: string;
      isEnabled: () => boolean;
      getState: () => ReleaseCheckStoreState;
      setState: (state: ReleaseCheckStoreState) => void;
    } | undefined;
    let checkOnLaunchCalls = 0;
    let normalizedCheckForUpdates = true;
    let rawSettingValue: unknown = undefined;

    const context = {
      log: { info: () => {}, debug: () => {} },
      autoPasteEnabled: false,
      getSettings: () => ({ checkForUpdates: normalizedCheckForUpdates }),
      getSetting: () => rawSettingValue,
      onAutoPasteChange: () => {},
      pasteHelper: { setAutoPaste: () => {}, readiness: () => 'off', onReadinessChange: () => {} },
      historyService: null, gpuPackManager: null, serverManager: null, mainWindow: null, overlayWindow: null,
      HistoryService: class { initialize() {} },
      createGpuPackManager: () => ({}), resolveGpuPackStorageRoot: () => '',
      PINNED_GPU_PACK_DESCRIPTOR: null, GPU_PACK_CTRANSLATE2_BUILD_ID: null,
      createReleaseUpdateChecker: (deps: typeof capturedDeps) => {
        capturedDeps = deps;
        return {
          checkOnLaunch: async () => {
            checkOnLaunchCalls += 1;
            return null;
          },
        };
      },
      getReleaseCheckState: () => ({}),
      setReleaseCheckState: () => {},
      ServerManager: class {
        setMainWindow() {}
        setPasteReadiness() {}
        async detectExisting() {}
        getState() { return { status: 'running' }; }
      },
      setupIpcHandlers: () => {}, setupAudioHandler: () => {}, setupMainWindowHandlers: () => {},
      setupDisplayChangeHandlers: () => {}, setupTray: () => {}, secondInstanceShowRequested: false,
      createMainWindow: async () => ({}), createOverlayWindow: async () => ({}),
      setupHotkeyService: () => {},
      app: { isPackaged: false, getVersion: () => '0.9.0-beta.4', on: () => {} },
      process: { platform: 'win32', arch: 'x64', argv: [], env: {} },
    };

    await runInNewContext(script + '\nstartApplication();', context);

    expect(capturedDeps).toBeDefined();
    expect(capturedDeps!.currentVersion).toBe('0.9.0-beta.4');
    expect(checkOnLaunchCalls).toBe(1);

    // Must read normalized getSettings().checkForUpdates rather than raw getSetting().
    normalizedCheckForUpdates = true;
    rawSettingValue = undefined;
    expect(capturedDeps!.isEnabled()).toBe(true);

    normalizedCheckForUpdates = false;
    rawSettingValue = true;
    expect(capturedDeps!.isEnabled()).toBe(false);
  });

  test('App.svelte dismissReleaseNotice keeps notice hidden and shows error toast when persistence fails', async () => {
    const toasts: Array<{ message: string; type?: string }> = [];
    const deferred = Promise.withResolvers<void>();
    const probe = createAppNoticeProbe({
      dismissReleaseUpdate: () => deferred.promise,
      toast: (message, type) => toasts.push({ message, type }),
    });

    try {
      const notice: ReleaseUpdateNotice = {
        version: '0.9.0-beta.5',
        releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5',
      };
      probe.setNotice(notice);
      expect(probe.getNotice()).toEqual(notice);

      probe.dismissReleaseNotice('0.9.0-beta.5');
      expect(probe.getNotice()).toBeNull();
      expect(probe.getRevision()).toBe(1);

      deferred.reject(new Error('Failed to persist dismissed release version'));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(probe.getNotice()).toBeNull();
      expect(toasts).toEqual([{ message: 'Eve could not dismiss the update notice', type: 'error' }]);
    } finally {
      probe.dispose();
    }
  });

  test('SettingsView.svelte updateSetting rolls back failed writes unless superseded concurrently', async () => {
    const toasts: Array<{ message: string; type?: string }> = [];
    const pendingWrites: Array<{ key: keyof Settings; value: unknown; deferred: PromiseWithResolvers<void> }> = [];
    const probe = createSettingsRollbackProbe({
      updateSetting: (key, value) => {
        const deferred = Promise.withResolvers<void>();
        pendingWrites.push({ key, value, deferred });
        return deferred.promise;
      },
      toast: (message, type) => toasts.push({ message, type }),
    });

    try {
      // 1. Rejection while value still matches rolls back to previous and shows toast.
      const firstWrite = probe.updateSetting('checkForUpdates', false);
      expect(probe.getSettings().checkForUpdates).toBe(false);
      pendingWrites[0]!.deferred.reject(new Error('EACCES'));
      await firstWrite;
      expect(probe.getSettings().checkForUpdates).toBe(true);
      expect(toasts).toEqual([{ message: 'Eve could not save that setting', type: 'error' }]);

      // 2. Rejection after a newer concurrent value arrived must NOT clobber the newer value.
      const secondWrite = probe.updateSetting('delivery', 'copy_only');
      expect(probe.getSettings().delivery).toBe('copy_only');
      probe.setSetting('delivery', 'history_only');
      pendingWrites[1]!.deferred.reject(new Error('EACCES'));
      await secondWrite;
      expect(probe.getSettings().delivery).toBe('history_only');
      expect(toasts).toHaveLength(2);
    } finally {
      probe.dispose();
    }
  });
});
