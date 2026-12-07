import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const ELECTRON_LAUNCH_REFUSED_MESSAGE =
  'Refusing to launch local Electron in tests (avoids opening windows on a local desktop). ' +
  'Set EVE_ALLOW_LOCAL_ELECTRON=1 (or run with CI=true) to allow Electron launches.';

export class ElectronLaunchRefusedError extends Error {
  constructor(message = ELECTRON_LAUNCH_REFUSED_MESSAGE) {
    super(message);
    this.name = 'ElectronLaunchRefusedError';
  }
}

/**
 * Returns true only when Electron launches are explicitly permitted:
 * either in CI (`CI=true`) or via local opt-in (`EVE_ALLOW_LOCAL_ELECTRON=1`).
 */
export function isElectronLaunchAllowed(env = process.env) {
  return env?.CI === 'true' || env?.EVE_ALLOW_LOCAL_ELECTRON === '1';
}

export function assertElectronLaunchAllowed(env = process.env) {
  if (!isElectronLaunchAllowed(env)) {
    throw new ElectronLaunchRefusedError();
  }
}

export function getElectronExecutablePath(root = appRoot, platform = process.platform) {
  return resolve(
    root,
    'node_modules',
    'electron',
    'dist',
    platform === 'win32' ? 'electron.exe' : 'electron',
  );
}

function buildElectronEnv({ env, replaceEnv = false, runAsNode = false } = {}) {
  const childEnv = replaceEnv ? { ...(env ?? {}) } : { ...process.env, ...(env ?? {}) };
  if (runAsNode) {
    childEnv.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete childEnv.ELECTRON_RUN_AS_NODE;
  }
  return childEnv;
}

export function redactFixturePaths(text, root = appRoot) {
  let redacted = text;
  for (const dir of [tmpdir(), root]) {
    for (const spelling of [dir, dir.replaceAll('\\', '/'), JSON.stringify(dir).slice(1, -1)]) {
      redacted = redacted.replaceAll(spelling, '<fixture-root>');
    }
  }
  return redacted;
}

export function assertSafeUserDataPath(target, prefix, tempRoot = resolve(tmpdir())) {
  const resolvedTarget = resolve(target);
  const relativeTarget = relative(tempRoot, resolvedTarget);
  if (
    !prefix ||
    !relativeTarget ||
    relativeTarget.startsWith('..') ||
    isAbsolute(relativeTarget) ||
    dirname(resolvedTarget) !== tempRoot ||
    !basename(resolvedTarget).startsWith(prefix)
  ) {
    throw new Error(`Refusing to remove unexpected fixture path: ${resolvedTarget}`);
  }
  return resolvedTarget;
}

export async function cleanupFixtureUserData(target, prefix) {
  const resolvedTarget = assertSafeUserDataPath(target, prefix);
  await fs.rm(resolvedTarget, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  return existsSync(resolvedTarget);
}

async function readWebStream(stream, onChunk) {
  if (!stream || typeof stream === 'number') return '';
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream) {
    const part = decoder.decode(chunk, { stream: true });
    text += part;
    onChunk?.(part);
  }
  const final = decoder.decode();
  if (final) {
    text += final;
    onChunk?.(final);
  }
  return text;
}

/**
 * Spawns a child process using Bun.spawn when available (so module mocks of
 * `child_process` in other test files cannot intercept real fixture launches),
 * falling back to `node:child_process` when executed under Node.js.
 */
function spawnManagedProcess(command, args, options) {
  const { cwd, env, captureStdout = true, onStdoutChunk, onStderrChunk } = options;

  if (typeof globalThis.Bun !== 'undefined') {
    const child = globalThis.Bun.spawn([command, ...args], {
      cwd,
      env,
      stdin: 'ignore',
      stdout: captureStdout ? 'pipe' : 'ignore',
      stderr: 'pipe',
      windowsHide: true,
    });
    const stdoutPromise = captureStdout
      ? readWebStream(child.stdout, onStdoutChunk)
      : Promise.resolve('');
    const stderrPromise = readWebStream(child.stderr, onStderrChunk);
    const completed = Promise.all([stdoutPromise, stderrPromise, child.exited]).then(
      ([stdout, stderr, exitCode]) => ({
        stdout,
        stderr,
        exitCode,
        signal: child.signalCode ?? null,
      }),
    );

    return {
      pid: child.pid,
      get exitCode() {
        return child.exitCode;
      },
      completed,
      kill() {
        if (child.exitCode === null) child.kill();
      },
      async stop() {
        if (child.exitCode === null) child.kill();
        await Promise.race([
          completed.catch(() => {}),
          new Promise((resolveWait) => setTimeout(resolveWait, 5000)),
        ]);
      },
    };
  }

  const child = nodeSpawn(command, args, {
    cwd,
    env,
    stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  let spawnFailed = false;
  if (captureStdout && child.stdout) {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      onStdoutChunk?.(chunk);
    });
  }
  if (child.stderr) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      onStderrChunk?.(chunk);
    });
  }
  const completed = new Promise((resolveDone, rejectDone) => {
    child.once('error', (error) => {
      spawnFailed = true;
      rejectDone(error);
    });
    child.once('close', (exitCode, signal) => {
      resolveDone({ stdout, stderr, exitCode, signal });
    });
  });

  return {
    pid: child.pid,
    get exitCode() {
      return child.exitCode;
    },
    completed,
    kill() {
      if (!spawnFailed && child.pid != null && child.exitCode === null) child.kill();
    },
    async stop() {
      if (spawnFailed || child.pid == null) return;
      if (child.exitCode === null) child.kill();
      await Promise.race([
        completed.catch(() => {}),
        new Promise((resolveWait) => setTimeout(resolveWait, 5000)),
      ]);
    },
  };
}

/**
 * Synchronously spawns Electron with the local-launch guard enforced.
 */
export function spawnElectronSync(args, options = {}) {
  const {
    cwd = appRoot,
    env,
    replaceEnv = false,
    runAsNode = false,
    timeoutMs,
    stdio = 'pipe',
    executablePath = getElectronExecutablePath(),
    guardEnv = process.env,
  } = options;

  assertElectronLaunchAllowed(guardEnv);

  const childEnv = buildElectronEnv({ env, replaceEnv, runAsNode });

  if (typeof globalThis.Bun !== 'undefined') {
    const inherit = stdio === 'inherit';
    const result = globalThis.Bun.spawnSync({
      cmd: [executablePath, ...args],
      cwd,
      env: childEnv,
      timeout: timeoutMs,
      stdin: inherit ? 'inherit' : 'ignore',
      stdout: inherit ? 'inherit' : 'pipe',
      stderr: inherit ? 'inherit' : 'pipe',
      windowsHide: true,
    });
    return {
      exitCode: result.exitCode,
      signal: result.signalCode ?? null,
      stdout: result.stdout ? result.stdout.toString('utf8') : '',
      stderr: result.stderr ? result.stderr.toString('utf8') : '',
      success: result.success,
      error: null,
    };
  }

  const result = nodeSpawnSync(executablePath, args, {
    cwd,
    env: childEnv,
    timeout: timeoutMs,
    stdio,
    encoding: 'utf8',
    windowsHide: true,
  });

  return {
    exitCode: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    success: result.error == null && result.status === 0,
    error: result.error ?? null,
  };
}

/**
 * Spawns an Electron fixture script with timeout watchdog and optional userData cleanup.
 */
export async function runElectronFixture(options) {
  const {
    runnerPath,
    args = [],
    cwd = appRoot,
    env,
    replaceEnv = false,
    runAsNode = false,
    timeoutMs = 45_000,
    label = basename(runnerPath),
    userDataPrefix,
    executablePath = getElectronExecutablePath(),
    guardEnv = process.env,
  } = options;

  assertElectronLaunchAllowed(guardEnv);

  let stdoutTail = '';
  let stderrTail = '';
  let timedOut = false;
  let watchdog;

  const child = spawnManagedProcess(executablePath, [runnerPath, ...args], {
    cwd,
    env: buildElectronEnv({ env, replaceEnv, runAsNode }),
    captureStdout: true,
    onStdoutChunk: (part) => {
      stdoutTail = redactFixturePaths(stdoutTail + part, cwd).slice(-8192);
    },
    onStderrChunk: (part) => {
      stderrTail = redactFixturePaths(stderrTail + part, cwd).slice(-8192);
    },
  });

  const timeoutPromise = new Promise((resolveTimeout) => {
    watchdog = setTimeout(() => {
      timedOut = true;
      resolveTimeout({ timedOut: true });
    }, timeoutMs);
  });

  try {
    const outcome = await Promise.race([child.completed, timeoutPromise]);
    clearTimeout(watchdog);

    if ('timedOut' in outcome && outcome.timedOut) {
      await child.stop();
      if (userDataPrefix && child.pid) {
        await cleanupFixtureUserData(resolve(tmpdir(), `${userDataPrefix}${child.pid}`), userDataPrefix);
      }
      throw new Error(
        `${label} exceeded its ${timeoutMs}ms timeout and was terminated\n` +
        `stdout tail:\n${redactFixturePaths(stdoutTail, cwd)}\n` +
        `stderr tail:\n${redactFixturePaths(stderrTail, cwd)}`,
      );
    }

    return {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      pid: child.pid,
    };
  } finally {
    clearTimeout(watchdog);
    if (!timedOut) {
      await child.stop();
    }
  }
}

async function allocateLoopbackPort() {
  const probe = createServer();
  await new Promise((resolveListen, rejectListen) => {
    probe.once('error', rejectListen);
    probe.listen(0, '127.0.0.1', resolveListen);
  });
  const address = probe.address();
  await new Promise((resolveClose, rejectClose) => {
    probe.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
  if (!address || typeof address === 'string') {
    throw new Error('Expected an ephemeral loopback TCP port');
  }
  return address.port;
}

function isAddressInUseError(message) {
  return /EADDRINUSE|address already in use|address-in-use|port \d+ is already in use/i.test(message);
}

function extractModuleEntryUrls(html, baseUrl) {
  const entryUrls = [];
  for (const match of html.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = match[1];
    if (!/\btype\s*=\s*["']module["']/i.test(attrs)) continue;
    const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const src = srcMatch?.[1];
    if (!src || src.startsWith('/@vite/')) continue;
    entryUrls.push(new URL(src, baseUrl).href);
  }
  return entryUrls;
}

export async function startViteFixture(
  fixturePath,
  { cwd = appRoot, readyTimeoutMs = 30_000, maxAttempts = 5 } = {},
) {
  const viteBin = resolve(cwd, 'node_modules/vite/bin/vite.js');
  const viteConfig = resolve(cwd, 'tests/support/vite-fixture.config.mjs');
  const normalizedPath = fixturePath.startsWith('/') ? fixturePath : `/${fixturePath}`;
  let lastAddressError = '';

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const port = await allocateLoopbackPort();
    const fixtureUrl = `http://127.0.0.1:${port}${normalizedPath}`;
    const cacheDir = await fs.mkdtemp(resolve(tmpdir(), 'eve-vite-cache-'));
    let stderr = '';
    let outputTail = '';
    let spawnError = null;
    const appendOutput = (chunk) => {
      outputTail = (outputTail + chunk).slice(-8192);
    };
    const vite = spawnManagedProcess('node', [viteBin, '--config', viteConfig, '--host', '127.0.0.1'], {
      cwd,
      env: { ...process.env, MURMUR_DEV_PORT: String(port), EVE_VITE_CACHE_DIR: cacheDir, NO_COLOR: '1' },
      onStdoutChunk: appendOutput,
      onStderrChunk: (chunk) => {
        stderr += chunk;
        appendOutput(chunk);
      },
    });
    vite.completed.catch((error) => {
      spawnError = error;
    });
    const stopVite = async () => {
      await vite.stop();
      await cleanupFixtureUserData(cacheDir, 'eve-vite-cache-').catch(() => {});
    };

    const deadline = Date.now() + readyTimeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      if (spawnError || vite.exitCode !== null) break;
      try {
        const response = await fetch(fixtureUrl);
        if (response.ok) {
          const html = await response.text();
          // Warm the module entry and one pre-bundled dependency so Vite finishes optimizeDeps before returning.
          for (const entryUrl of extractModuleEntryUrls(html, fixtureUrl)) {
            const entryResponse = await fetch(entryUrl).catch(() => null);
            if (!entryResponse?.ok) continue;
            const entrySource = await entryResponse.text();
            const depMatch = /["']([^"']*\/deps\/[^"']+)["']/.exec(entrySource);
            if (depMatch?.[1]) {
              await fetch(new URL(depMatch[1], entryUrl).href).catch(() => {});
            }
          }
          ready = true;
          break;
        }
      } catch {
        // Vite is still starting.
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }

    if (ready) {
      return {
        port,
        fixtureUrl,
        cacheDir,
        vite: Object.create(vite, {
          stop: { value: stopVite, enumerable: true },
        }),
        viteOutput: () => redactFixturePaths(outputTail, cwd),
      };
    }

    const exited = vite.exitCode !== null;
    await stopVite();
    if (spawnError) throw spawnError;

    if (exited && isAddressInUseError(stderr)) {
      lastAddressError = stderr;
      continue;
    }

    throw new Error(`Vite fixture server for ${normalizedPath} did not start on port ${port}: ${stderr}`);
  }

  throw new Error(
    `Vite fixture server for ${normalizedPath} exhausted ${maxAttempts} port attempts: ${lastAddressError}`,
  );
}

/**
 * Starts Vite on an ephemeral loopback port, runs the Electron rendered fixture,
 * cleans up the disposable Electron userData directory when `userDataPrefix` is given,
 * and always stops Vite before returning.
 */
export async function runRenderedElectronFixture(options) {
  const {
    fixturePath,
    runnerPath,
    extraArgs = [],
    cwd = appRoot,
    env,
    timeoutMs = 45_000,
    viteReadyTimeoutMs = 30_000,
    label = basename(runnerPath),
    userDataPrefix,
    parseJson = true,
    executablePath = getElectronExecutablePath(),
    guardEnv = process.env,
  } = options;

  assertElectronLaunchAllowed(guardEnv);

  const { fixtureUrl, vite, viteOutput } = await startViteFixture(fixturePath, {
    cwd,
    readyTimeoutMs: viteReadyTimeoutMs,
  });

  try {
    const run = await runElectronFixture({
      runnerPath,
      args: [fixtureUrl, ...extraArgs],
      cwd,
      env,
      timeoutMs,
      label,
      userDataPrefix,
      executablePath,
      guardEnv,
    });

    if (!parseJson) {
      let userDataExists;
      if (userDataPrefix && run.pid) {
        userDataExists = await cleanupFixtureUserData(
          resolve(tmpdir(), `${userDataPrefix}${run.pid}`),
          userDataPrefix,
        );
      }
      if (run.exitCode !== 0) {
        throw new Error(`${label} exited ${run.exitCode}: ${run.stderr || run.stdout}`);
      }
      return { ...run, userDataExists };
    }

    let parsed = null;
    let parseError = null;
    try {
      parsed = JSON.parse(run.stdout);
    } catch (error) {
      parseError = error;
    }

    let userDataExists;
    if (userDataPrefix) {
      const target = parsed?.userDataPath ?? (run.pid ? resolve(tmpdir(), `${userDataPrefix}${run.pid}`) : null);
      if (target) {
        userDataExists = await cleanupFixtureUserData(target, userDataPrefix);
      }
    }

    if (run.exitCode !== 0) {
      throw new Error(`${label} exited ${run.exitCode}: ${run.stderr || run.stdout}`);
    }
    if (!parsed) {
      throw new Error(`${label} returned invalid JSON: ${parseError}\n${run.stderr}\n${run.stdout}`);
    }

    return userDataPrefix ? { ...parsed, userDataExists } : parsed;
  } catch (error) {
    error.message += `\nVite output:\n${viteOutput()}`;
    throw error;
  } finally {
    await vite.stop();
  }
}
