import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { resolveConfig } from 'vite';
import {
  ELECTRON_LAUNCH_REFUSED_MESSAGE,
  ElectronLaunchRefusedError,
  appRoot,
  assertElectronLaunchAllowed,
  assertSafeUserDataPath,
  cleanupFixtureUserData,
  isElectronLaunchAllowed,
  runElectronFixture,
  runRenderedElectronFixture,
  spawnElectronSync,
  startViteFixture,
} from './support/launch-electron.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('shared Electron launcher guard', () => {
  test('refuses local launches unless CI=true or EVE_ALLOW_LOCAL_ELECTRON=1', () => {
    expect(isElectronLaunchAllowed({})).toBeFalse();
    expect(isElectronLaunchAllowed({ CI: 'false' })).toBeFalse();
    expect(isElectronLaunchAllowed({ CI: '1' })).toBeFalse();
    expect(isElectronLaunchAllowed({ EVE_ALLOW_LOCAL_ELECTRON: '0' })).toBeFalse();
    expect(isElectronLaunchAllowed({ EVE_ALLOW_LOCAL_ELECTRON: 'true' })).toBeFalse();

    expect(isElectronLaunchAllowed({ CI: 'true' })).toBeTrue();
    expect(isElectronLaunchAllowed({ EVE_ALLOW_LOCAL_ELECTRON: '1' })).toBeTrue();
    expect(isElectronLaunchAllowed({ CI: 'true', EVE_ALLOW_LOCAL_ELECTRON: '0' })).toBeTrue();

    expect(() => assertElectronLaunchAllowed({})).toThrow(ElectronLaunchRefusedError);
    expect(() => assertElectronLaunchAllowed({})).toThrow(/EVE_ALLOW_LOCAL_ELECTRON=1/);
    expect(() => assertElectronLaunchAllowed({})).toThrow(/CI=true/);
    expect(() => assertElectronLaunchAllowed({ CI: 'true' })).not.toThrow();
    expect(() => assertElectronLaunchAllowed({ EVE_ALLOW_LOCAL_ELECTRON: '1' })).not.toThrow();
  });

  test('spawnElectronSync refuses without launching any process when guard is not satisfied', () => {
    const dir = makeTempDir('eve-launcher-refused-');
    const sentinel = join(dir, 'should-not-exist.txt');
    const script = join(dir, 'touch.js');
    writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran');`);

    expect(() =>
      spawnElectronSync([script], {
        executablePath: process.execPath,
        guardEnv: {},
      }),
    ).toThrow(ELECTRON_LAUNCH_REFUSED_MESSAGE);

    expect(existsSync(sentinel)).toBeFalse();
  });

  test('spawnElectronSync allows launches with CI=true or EVE_ALLOW_LOCAL_ELECTRON=1 and manages ELECTRON_RUN_AS_NODE', () => {
    const dir = makeTempDir('eve-launcher-allowed-');
    const script = join(dir, 'probe.js');
    writeFileSync(
      script,
      `process.stdout.write(JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, marker: process.env.EVE_MARKER ?? null }));`,
    );

    const viaCi = spawnElectronSync([script], {
      executablePath: process.execPath,
      guardEnv: { CI: 'true' },
      env: { ELECTRON_RUN_AS_NODE: '1', EVE_MARKER: 'ci' },
    });
    expect(viaCi.success).toBeTrue();
    expect(viaCi.exitCode).toBe(0);
    expect(JSON.parse(viaCi.stdout)).toEqual({ runAsNode: null, marker: 'ci' });

    const viaLocalOptIn = spawnElectronSync([script], {
      executablePath: process.execPath,
      guardEnv: { EVE_ALLOW_LOCAL_ELECTRON: '1' },
      runAsNode: true,
      env: { EVE_MARKER: 'local' },
    });
    expect(viaLocalOptIn.success).toBeTrue();
    expect(JSON.parse(viaLocalOptIn.stdout)).toEqual({ runAsNode: '1', marker: 'local' });

    const replacedEnv = spawnElectronSync([script], {
      executablePath: process.execPath,
      guardEnv: { CI: 'true' },
      replaceEnv: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        EVE_MARKER: 'isolated',
      },
    });
    expect(replacedEnv.success).toBeTrue();
    expect(JSON.parse(replacedEnv.stdout)).toEqual({ runAsNode: null, marker: 'isolated' });
  });

  test('runElectronFixture refuses when disallowed, runs when allowed, and terminates on timeout', async () => {
    const dir = makeTempDir('eve-launcher-async-');
    const okScript = join(dir, 'ok.js');
    writeFileSync(okScript, `process.stdout.write(JSON.stringify({ ok: true, arg: process.argv[2] }));`);

    await expect(
      runElectronFixture({
        runnerPath: okScript,
        args: ['hello'],
        executablePath: process.execPath,
        guardEnv: {},
      }),
    ).rejects.toThrow(ElectronLaunchRefusedError);

    const allowed = await runElectronFixture({
      runnerPath: okScript,
      args: ['hello'],
      executablePath: process.execPath,
      guardEnv: { EVE_ALLOW_LOCAL_ELECTRON: '1' },
    });
    expect(allowed.exitCode).toBe(0);
    expect(JSON.parse(allowed.stdout)).toEqual({ ok: true, arg: 'hello' });

    const hangScript = join(dir, 'hang.js');
    writeFileSync(hangScript, `setInterval(() => {}, 1000);`);
    await expect(
      runElectronFixture({
        runnerPath: hangScript,
        executablePath: process.execPath,
        guardEnv: { CI: 'true' },
        timeoutMs: 200,
        label: 'Hang probe',
      }),
    ).rejects.toThrow(/Hang probe exceeded its 200ms timeout/);
  });

  test('runRenderedElectronFixture refuses before starting Vite when disallowed', async () => {
    await expect(
      runRenderedElectronFixture({
        fixturePath: '/tests/fixtures/ui/does-not-matter.html',
        runnerPath: resolve(appRoot, 'tests/fixtures/home-electron.cjs'),
        guardEnv: {},
      }),
    ).rejects.toThrow(ElectronLaunchRefusedError);
  });

  test('runRenderedElectronFixture reports the runner failure together with Vite output', async () => {
    const dir = makeTempDir('eve-launcher-vite-output-');
    const failingRunner = join(dir, 'fail.js');
    writeFileSync(failingRunner, `process.stderr.write('fixture is not mounted'); process.exit(1);`);

    await expect(
      runRenderedElectronFixture({
        fixturePath: '/tests/fixtures/ui/home-fixture.html',
        runnerPath: failingRunner,
        executablePath: process.execPath,
        guardEnv: { CI: 'true' },
        label: 'Failing probe',
        viteReadyTimeoutMs: 15_000,
      }),
    ).rejects.toThrow(/Failing probe exited 1: fixture is not mounted\nVite output:\n[\s\S]*VITE v/);
  }, 30_000);

  test('vite fixture config uses root-relative forward-slash optimizeDeps entries that match HTML files', async () => {
    const config = await resolveConfig(
      { configFile: join(appRoot, 'tests', 'support', 'vite-fixture.config.mjs') },
      'serve',
    );
    const entries = config.optimizeDeps.entries as string[];
    expect(entries.length).toBeGreaterThan(0);
    for (const pattern of entries) {
      // tinyglobby (used by Vite's dep scan) returns [] for absolute or backslash patterns on Windows.
      expect(isAbsolute(pattern)).toBeFalse();
      expect(pattern.includes('\\')).toBeFalse();
      const matches = Array.from(new Bun.Glob(pattern).scanSync({ cwd: appRoot }));
      expect(matches.length).toBeGreaterThan(0);
      expect(matches.every((match) => match.endsWith('.html'))).toBeTrue();
    }
  });

  test('startViteFixture serves moved UI fixtures without launching Electron', async () => {
    const { port, fixtureUrl, cacheDir, vite } = await startViteFixture('/tests/fixtures/ui/home-fixture.html', {
      readyTimeoutMs: 15_000,
    });
    try {
      expect(existsSync(cacheDir)).toBeTrue();
      const htmlResponse = await fetch(fixtureUrl);
      expect(htmlResponse.ok).toBeTrue();
      expect(await htmlResponse.text()).toContain('./home-fixture.ts');

      const scriptResponse = await fetch(`http://127.0.0.1:${port}/tests/fixtures/ui/home-fixture.ts`);
      expect(scriptResponse.ok).toBeTrue();
      expect(await scriptResponse.text()).toContain('HomeView.svelte');
      // The wrapped handle must forward the live exitCode getter, not a snapshot taken at wrap time.
      const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(vite), 'exitCode');
      expect(typeof descriptor?.get).toBe('function');
    } finally {
      await vite.stop();
    }
    expect(existsSync(cacheDir)).toBeFalse();
  }, 30_000);

  test('startViteFixture isolates cacheDir, warms settings-server fixture without HMR, and cleans up on stop', async () => {
    const sharedViteCache = join(appRoot, 'node_modules', '.vite');
    rmSync(sharedViteCache, { recursive: true, force: true });

    const { port, fixtureUrl, cacheDir, vite } = await startViteFixture('/tests/fixtures/ui/settings-server-fixture.html', {
      readyTimeoutMs: 15_000,
    });
    try {
      expect(existsSync(join(cacheDir, 'deps', '_metadata.json'))).toBeTrue();
      expect(existsSync(sharedViteCache)).toBeFalse();

      const htmlResponse = await fetch(`${fixtureUrl}?state=managed-ready`);
      expect(htmlResponse.ok).toBeTrue();

      const svelteResponse = await fetch(`http://127.0.0.1:${port}/tests/fixtures/ui/SettingsServerFixture.svelte`);
      expect(svelteResponse.ok).toBeTrue();
      expect(await svelteResponse.text()).not.toContain('import.meta.hot');
    } finally {
      await vite.stop();
    }
    expect(existsSync(cacheDir)).toBeFalse();
  }, 30_000);

  test('assertSafeUserDataPath and cleanupFixtureUserData reject unexpected paths and remove valid ones', async () => {
    const prefix = 'eve-launcher-cleanup-';
    const validTarget = makeTempDir(prefix);
    const nestedTarget = join(validTarget, `${prefix}nested`);
    mkdirSync(nestedTarget);

    expect(() => assertSafeUserDataPath(appRoot, prefix)).toThrow(/Refusing to remove/);
    expect(() => assertSafeUserDataPath(nestedTarget, prefix)).toThrow(/Refusing to remove/);
    expect(() => assertSafeUserDataPath(join(tmpdir(), 'other-prefix-123'), prefix)).toThrow(
      /Refusing to remove/,
    );

    const stillExists = await cleanupFixtureUserData(validTarget, prefix);
    expect(stillExists).toBeFalse();
    expect(existsSync(validTarget)).toBeFalse();
  });

  test('run-history-insights-check.mjs skips cleanly without spawning Electron when local guard refuses', () => {
    const env = { ...process.env };
    delete env.CI;
    delete env.EVE_ALLOW_LOCAL_ELECTRON;

    const result = Bun.spawnSync({
      cmd: ['node', resolve(appRoot, 'tests/run-history-insights-check.mjs')],
      cwd: appRoot,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    });
    expect(result.success).toBeTrue();
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString('utf8')).toContain('EVE_ALLOW_LOCAL_ELECTRON=1');
  });
});
