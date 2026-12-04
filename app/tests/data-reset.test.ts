import { afterEach, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyDataReset, clearGpuPackData, createResetRelaunchArgument, gpuPackStorageRoot, prepareDataReset } from '../src/main/data-reset';

let sandbox: string;
let appData: string;
let profile: string;
let localAppData: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'eve-data-reset-')));
  appData = path.join(sandbox, 'Roaming');
  profile = path.join(appData, 'Eve');
  localAppData = path.join(sandbox, 'Local');
  env = { LOCALAPPDATA: localAppData, HF_HOME: path.join(sandbox, 'huggingface') };
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(localAppData);
});

afterEach(() => fs.rmSync(sandbox, { recursive: true, force: true }));

function put(target: string) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'synthetic');
  return target;
}

function authorize(cacheEnv = env) {
  return createResetRelaunchArgument(appData, prepareDataReset(appData, cacheEnv));
}

function reopen(argv: string[] = []) {
  return applyDataReset(appData, argv, async () => []);
}

test('an ordinary launch or an unverified relaunch argument preserves every profile file', async () => {
  const settings = put(path.join(profile, 'settings.json'));
  expect(await reopen()).toBeNull();
  expect(await reopen(['--eve-reset-data=2c73ddfa-4ff2-437d-b131-7f73e4393ceb'])).toEqual(['authorization']);
  expect(fs.existsSync(settings)).toBeTrue();
});

test('a confirmed reset clears the profile and cannot be replayed on new data', async () => {
  put(path.join(profile, 'settings.json'));
  put(path.join(profile, 'internal.json'));
  put(path.join(profile, 'history.db'));
  put(path.join(profile, 'history.db-wal'));
  put(path.join(profile, 'server-settings.json'));
  put(path.join(profile, 'Local Storage', 'leveldb', 'CURRENT'));
  put(path.join(profile, 'Cache', 'data'));
  const murmur = put(path.join(appData, 'murmur', 'history.db'));
  const shared = put(path.join(env.HF_HOME!, 'hub', 'model.bin'));
  const other = put(path.join(localAppData, 'Eve', 'standalone', 'server.pid'));
  const singletonName = process.platform === 'win32' ? 'lockfile' : 'SingletonLock';
  put(path.join(profile, singletonName));
  const argument = authorize();

  expect(await reopen([argument])).toEqual([]);
  expect(fs.readdirSync(profile)).toEqual([singletonName]);
  for (const file of [murmur, shared, other]) expect(fs.existsSync(file)).toBeTrue();
  const newSettings = put(path.join(profile, 'settings.json'));
  expect(await reopen([argument])).toEqual(['authorization']);
  expect(fs.existsSync(newSettings)).toBeTrue();
});

test('a normal reopen after a crash preserves the cache chosen before HF_HOME changed', async () => {
  const history = put(path.join(profile, 'history.db'));
  const settings = put(path.join(profile, 'settings.json'));
  const originalCache = path.join(profile, 'old-huggingface');
  const model = put(path.join(originalCache, 'hub', 'model.bin'));
  const argument = authorize({ ...env, HF_HOME: originalCache });
  const importReset = `import { applyDataReset } from ${JSON.stringify(new URL('../src/main/data-reset.ts', import.meta.url).href)};`;
  const child = Bun.spawnSync([process.execPath, '-e', `
    import fs from 'node:fs';
    import path from 'node:path';
    ${importReset}
    const unlink = fs.unlinkSync;
    fs.unlinkSync = (file) => {
      unlink(file);
      if (path.basename(file) === 'history.db') process.exit(86);
    };
    await applyDataReset(${JSON.stringify(appData)}, [${JSON.stringify(argument)}], async () => []);
  `]);
  expect(child.exitCode).toBe(86);
  expect(fs.existsSync(history)).toBeFalse();
  expect(fs.existsSync(settings)).toBeTrue();

  const restarted = Bun.spawnSync([process.execPath, '-e', `
    ${importReset}
    const result = await applyDataReset(${JSON.stringify(appData)}, [], async () => []);
    process.stdout.write(JSON.stringify(result));
  `], { env: { ...process.env, ...env } });
  expect(restarted.exitCode).toBe(0);
  expect(JSON.parse(restarted.stdout.toString())).toEqual([]);
  expect(fs.existsSync(settings)).toBeFalse();
  expect(fs.existsSync(model)).toBeTrue();
  expect(await reopen()).toBeNull();
});

test('a crash during GPU cleanup leaves the reset authorized for an ordinary reopen', async () => {
  const gpuRoot = gpuPackStorageRoot(appData, localAppData);
  const first = put(path.join(gpuRoot, 'first-component'));
  const second = put(path.join(gpuRoot, 'second-component'));
  const settings = put(path.join(profile, 'settings.json'));
  const argument = authorize();
  const child = Bun.spawnSync([process.execPath, '-e', `
    import fs from 'node:fs';
    import { applyDataReset } from ${JSON.stringify(new URL('../src/main/data-reset.ts', import.meta.url).href)};
    await applyDataReset(${JSON.stringify(appData)}, [${JSON.stringify(argument)}], async () => {
      fs.unlinkSync(${JSON.stringify(first)});
      process.exit(87);
    });
  `]);
  expect(child.exitCode).toBe(87);
  expect(fs.existsSync(first)).toBeFalse();
  expect(fs.existsSync(second)).toBeTrue();
  expect(await applyDataReset(appData, [], async paths => {
    const cleared = await clearGpuPackData(appData, env, async () => { fs.unlinkSync(second); return true; }, paths);
    return cleared ? [] : ['gpu'];
  })).toEqual([]);
  expect(fs.readdirSync(gpuRoot)).toEqual([]);
  expect(fs.existsSync(settings)).toBeFalse();
  expect(await reopen()).toBeNull();
});

test('profile reset unlinks nested directory links and refuses a redirected Eve root', async () => {
  const outside = path.join(sandbox, 'outside');
  const sentinel = put(path.join(outside, 'settings.json'));
  const nestedLink = path.join(profile, 'Cache', 'redirect');
  fs.mkdirSync(path.dirname(nestedLink));
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outside, nestedLink, type);
  expect(await reopen([authorize()])).toEqual([]);
  expect(fs.existsSync(nestedLink)).toBeFalse();
  expect(fs.existsSync(sentinel)).toBeTrue();

  const argument = authorize();
  for (const name of fs.readdirSync(profile)) fs.renameSync(path.join(profile, name), path.join(outside, name));
  fs.rmdirSync(profile);
  fs.symlinkSync(outside, profile, type);
  expect(await reopen([argument])).toEqual(['authorization']);
  expect(fs.existsSync(sentinel)).toBeTrue();
});

test('an in-profile Hugging Face override retains the cache and removes neighboring Eve files', async () => {
  const hub = path.join(profile, 'Cache', 'shared-hub');
  const model = put(path.join(hub, 'model.bin'));
  const appCache = put(path.join(profile, 'Cache', 'eve-cache'));
  expect(await reopen([authorize({ ...env, HF_HUB_CACHE: hub })])).toEqual([]);
  expect(fs.existsSync(model)).toBeTrue();
  expect(fs.existsSync(appCache)).toBeFalse();
});

test('a shared cache reached through a profile junction retains the junction and its files', async () => {
  const externalHome = path.join(sandbox, 'other-hf');
  const model = put(path.join(externalHome, 'hub', 'model.bin'));
  const link = path.join(profile, 'hf-link');
  fs.symlinkSync(externalHome, link, process.platform === 'win32' ? 'junction' : 'dir');
  expect(await reopen([authorize({ ...env, HF_HUB_CACHE: path.join(link, 'hub') })])).toEqual([]);
  expect(fs.existsSync(path.join(link, 'hub', 'model.bin'))).toBeTrue();
  expect(fs.existsSync(model)).toBeTrue();
});

test.skipIf(process.platform !== 'win32')('a Windows junction to a shared cache survives alternate path spelling', async () => {
  const externalHome = path.join(sandbox, 'other-hf');
  const model = put(path.join(externalHome, 'hub', 'model.bin'));
  const link = path.join(profile, 'Long name for shared cache junction');
  fs.symlinkSync(externalHome, link, 'junction');
  const shortPath = Bun.spawnSync([
    'powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::WriteLine((New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:EVE_FIXTURE_CACHE_LINK).ShortPath)',
  ], { env: { ...process.env, EVE_FIXTURE_CACHE_LINK: link } });
  expect(shortPath.exitCode).toBe(0);
  const alias = shortPath.stdout.toString().trim();
  expect(fs.realpathSync.native(alias)).toBe(fs.realpathSync.native(link));
  // On volumes with 8.3 names disabled, exercise the canonical target spelling instead.
  const cachePath = path.basename(alias) === path.basename(link) ? path.dirname(model) : path.join(alias, 'hub');
  const eveCache = put(path.join(profile, 'Cache', 'eve-cache'));

  expect(await reopen([authorize({ ...env, HF_HUB_CACHE: cachePath })])).toEqual([]);
  expect(fs.lstatSync(link).isSymbolicLink()).toBeTrue();
  expect(fs.readFileSync(path.join(link, 'hub', 'model.bin'), 'utf8')).toBe('synthetic');
  expect(fs.existsSync(eveCache)).toBeFalse();
});

test('an unresolved relative Hugging Face override cannot create a pending reset', async () => {
  const settings = put(path.join(profile, 'settings.json'));
  expect(() => authorize({ ...env, HF_HOME: 'shared-hub' })).toThrow('Cannot locate the shared Hugging Face cache');
  expect(await reopen()).toBeNull();
  expect(fs.readdirSync(profile)).toEqual(['settings.json']);
  expect(fs.existsSync(settings)).toBeTrue();
});

test('an invalid stored cache snapshot cannot authorize profile or GPU deletion', async () => {
  const settings = put(path.join(profile, 'settings.json'));
  const outside = put(path.join(sandbox, 'shared', 'model.bin'));
  const argument = authorize();
  const marker = fs.readdirSync(profile).find(name => name !== 'settings.json')!;
  fs.writeFileSync(path.join(profile, marker), '["relative"]');
  const auxiliary = async (): Promise<never> => { throw new Error('Unverified reset began auxiliary deletion'); };
  expect(await applyDataReset(appData, [argument], auxiliary)).toEqual(['authorization', 'profile']);
  expect(fs.existsSync(settings)).toBeTrue();
  expect(fs.existsSync(outside)).toBeTrue();
});

test('reset delegates existing GPU directories and reports retained GPU files', async () => {
  const activeRoot = gpuPackStorageRoot(appData, localAppData);
  const fallbackRoot = gpuPackStorageRoot(appData, undefined);
  const activePack = put(path.join(activeRoot, 'owned-pack'));
  const fallbackPack = put(path.join(fallbackRoot, 'owned-partial'));
  const unrelated = put(path.join(activeRoot, 'other-file'));
  const roots: string[] = [];
  const cleared = await clearGpuPackData(appData, env, async (root) => {
    roots.push(root);
    fs.unlinkSync(root === activeRoot ? activePack : fallbackPack);
    return true;
  });

  expect(roots).toEqual([activeRoot, fallbackRoot]);
  expect(cleared).toBeFalse();
  expect(fs.existsSync(unrelated)).toBeTrue();
  expect(fs.existsSync(activePack)).toBeFalse();
  expect(fs.existsSync(fallbackPack)).toBeFalse();
  expect(await applyDataReset(appData, [authorize()], async () => ['gpu', 'login'])).toEqual(['gpu', 'login']);
  expect(fs.existsSync(unrelated)).toBeTrue();
});

test('reset refuses GPU roots redirected by a parent junction or overlapping a shared cache', async () => {
  const outside = path.join(sandbox, 'outside');
  const externalPack = put(path.join(outside, 'gpu-packs', 'owned-pack'));
  fs.symlinkSync(outside, path.join(localAppData, 'Eve'), process.platform === 'win32' ? 'junction' : 'dir');
  const fallbackRoot = gpuPackStorageRoot(appData, undefined);
  const model = put(path.join(fallbackRoot, 'shared-hub', 'model.bin'));
  const roots: string[] = [];

  expect(await clearGpuPackData(appData, { ...env, HF_HUB_CACHE: path.dirname(model) }, async (root) => {
    roots.push(root);
    return true;
  })).toBeFalse();
  expect(roots).toEqual([]);
  expect(fs.existsSync(externalPack)).toBeTrue();
  expect(fs.existsSync(model)).toBeTrue();
});

test.skipIf(process.platform !== 'win32')('a locked Windows file is reported and unlocked siblings are deleted', async () => {
  const locked = put(path.join(profile, 'Cache', 'locked'));
  const sibling = put(path.join(profile, 'Cache', 'unlocked'));
  const settings = put(path.join(profile, 'settings.json'));
  const lock = Bun.spawn([
    'powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
    "$file = [IO.File]::Open($env:EVE_FIXTURE_LOCK_FILE, 'Open', 'ReadWrite', 'None'); " +
      "try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() } finally { $file.Dispose() }",
  ], { env: { ...process.env, EVE_FIXTURE_LOCK_FILE: locked }, stdin: 'pipe', stdout: 'pipe' });
  try {
    const stream = lock.stdout.getReader();
    try {
      const result = await stream.read();
      expect(new TextDecoder().decode(result.value).trim()).toBe('locked');
    } finally {
      stream.releaseLock();
    }
    expect(await reopen([authorize()])).toEqual(['profile']);
    expect(fs.existsSync(locked)).toBeTrue();
    expect(fs.existsSync(sibling)).toBeFalse();
    expect(fs.existsSync(settings)).toBeFalse();
  } finally {
    await lock.stdin.end();
    await lock.exited;
  }
  expect(await reopen()).toEqual([]);
  expect(fs.readdirSync(profile)).toEqual([]);
}, 15_000);
