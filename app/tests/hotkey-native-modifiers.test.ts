import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodePhysicalModifierStates, readPhysicalModifiers } from '../src/main/services/physical-modifiers.js';

const appRoot = resolve(import.meta.dir, '..');
const repoRoot = resolve(appRoot, '..');
const require = createRequire(import.meta.url);

test('decodePhysicalModifierStates checks bit 15 (0x8000) only and ignores bit 0 (0x0001)', () => {
  expect(decodePhysicalModifierStates(0, 0, 0, 0, 0)).toEqual({
    ctrl: false,
    alt: false,
    shift: false,
    meta: false,
  });
  // Bit 0 (0x0001) only means "pressed since an earlier call", never currently held.
  expect(decodePhysicalModifierStates(1, 1, 1, 1, 1)).toEqual({
    ctrl: false,
    alt: false,
    shift: false,
    meta: false,
  });
  // Signed 16-bit -32768 (0x8000) and -32767 (0x8001) mean currently held.
  expect(decodePhysicalModifierStates(-32768, 0, -32767, 0, 0)).toEqual({
    ctrl: true,
    alt: false,
    shift: true,
    meta: false,
  });
  expect(decodePhysicalModifierStates(0, -32768, 0, -32768, 0)).toEqual({
    ctrl: false,
    alt: true,
    shift: false,
    meta: true,
  });
  expect(decodePhysicalModifierStates(0, 0, 0, 0, -32768)).toEqual({
    ctrl: false,
    alt: false,
    shift: false,
    meta: true,
  });
});

test.skipIf(process.platform !== 'win32')('readPhysicalModifiers queries Win32 GetAsyncKeyState synchronously via koffi', () => {
  // Warm binding once, then measure the steady-state read cost.
  const first = readPhysicalModifiers();
  expect(first).not.toBeNull();
  const startedAt = performance.now();
  const state = readPhysicalModifiers();
  const elapsedMs = performance.now() - startedAt;

  expect(state).toEqual({
    ctrl: expect.any(Boolean),
    alt: expect.any(Boolean),
    shift: expect.any(Boolean),
    meta: expect.any(Boolean),
  });
  expect(elapsedMs).toBeLessThan(10);
});

test.skipIf(process.platform !== 'win32')('built main bundle keeps koffi external and loads it from node_modules', async () => {
  const buildResult = Bun.spawnSync(['node', join(appRoot, 'scripts', 'build-main.js')], {
    cwd: appRoot,
    windowsHide: true,
  });
  expect(buildResult.exitCode, buildResult.stderr.toString()).toBe(0);

  const mainBundlePath = join(appRoot, 'dist', 'main', 'index.js');
  const mainBundle = readFileSync(mainBundlePath, 'utf8');
  expect(mainBundle).toMatch(/import\s+\w+\s+from\s+["']koffi["']/);
  expect(mainBundle).not.toContain('@koromix/koffi-win32-x64');
  const resolvedKoffi = createRequire(mainBundlePath).resolve('koffi');
  expect(resolvedKoffi).toContain(join('node_modules', 'koffi'));

  // Bundle physical-modifiers.ts with build-main's external koffi setting into dist/main
  // and execute it in Node to prove Node ESM resolves koffi from app/node_modules at runtime.
  const esbuild = await import('esbuild');
  const probeOut = join(appRoot, 'dist', 'main', '.koffi-external-probe.mjs');
  try {
    await esbuild.build({
      entryPoints: [join(appRoot, 'src', 'main', 'services', 'physical-modifiers.ts')],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'esm',
      external: ['koffi'],
      outfile: probeOut,
    });
    const probeCode = readFileSync(probeOut, 'utf8');
    expect(probeCode).toMatch(/import\s+\w+\s+from\s+["']koffi["']/);

    const run = Bun.spawnSync(
      ['node', '--input-type=module', '-e', `
        import { readPhysicalModifiers } from ${JSON.stringify(new URL(`file:///${probeOut.replace(/\\/g, '/')}`).href)};
        const state = readPhysicalModifiers();
        if (!state || typeof state.ctrl !== 'boolean' || typeof state.alt !== 'boolean' || typeof state.shift !== 'boolean' || typeof state.meta !== 'boolean') {
          throw new Error('Unexpected physical modifier state: ' + JSON.stringify(state));
        }
        console.log(JSON.stringify(state));
      `],
      { cwd: appRoot, windowsHide: true },
    );
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(JSON.parse(run.stdout.toString().trim())).toEqual({
      ctrl: expect.any(Boolean),
      alt: expect.any(Boolean),
      shift: expect.any(Boolean),
      meta: expect.any(Boolean),
    });
  } finally {
    rmSync(probeOut, { force: true });
  }
});

test.skipIf(process.platform !== 'win32')('electron-builder collects and unpacks koffi win32-x64 native addon', async () => {
  const pkg = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8')) as {
    build: { asarUnpack?: string[] };
  };
  expect(pkg.build.asarUnpack).toContain('**/node_modules/@koromix/koffi-win32-x64/**');

  const { getCollectorByPackageManager, PM } = require('app-builder-lib/out/node-module-collector/index.js');
  const { TmpDir } = require('temp-file');
  const collector = getCollectorByPackageManager(PM.BUN, appRoot, new TmpDir());
  const collected = await collector.getNodeModules({ packageName: 'murmur' });
  const names = new Set<string>();
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (typeof record.name === 'string') names.add(record.name);
    for (const value of Object.values(record)) walk(value);
  };
  walk(collected);
  expect(names.has('koffi')).toBe(true);
  expect(names.has('@koromix/koffi-win32-x64')).toBe(true);

  const koffiAddon = join(appRoot, 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node');
  expect(existsSync(koffiAddon)).toBe(true);

  const { detectUnpackedDirs } = require('app-builder-lib/out/asar/unpackDetector.js');
  const autoUnpackDirs = new Set<string>();
  const moduleRoot = join(appRoot, 'node_modules', '@koromix', 'koffi-win32-x64');
  const stat = Object.assign(statSync(koffiAddon), {
    moduleRootPath: moduleRoot,
    moduleName: '@koromix/koffi-win32-x64',
    moduleFullFilePath: koffiAddon,
  });
  detectUnpackedDirs({ files: [koffiAddon], metadata: new Map([[koffiAddon, stat]]) }, autoUnpackDirs);
  expect(autoUnpackDirs.has(moduleRoot)).toBe(true);
});

test.skipIf(process.platform !== 'win32')('third-party notice generator inventories koffi and @koromix/koffi-win32-x64 and skips uninstalled optional platforms', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'eve-notices-koffi-'));
  try {
    mkdirSync(join(scratch, 'app', 'resources', 'generated'), { recursive: true });
    mkdirSync(join(scratch, 'config'), { recursive: true });
    mkdirSync(join(scratch, 'server', '.venv', 'Lib', 'site-packages'), { recursive: true });
    for (const file of ['LICENSE', 'NOTICE.md', 'THIRD_PARTY_NOTICES.md']) {
      writeFileSync(join(scratch, file), readFileSync(join(repoRoot, file)));
    }
    writeFileSync(
      join(scratch, 'config', 'third-party-license-overrides.json'),
      readFileSync(join(repoRoot, 'config', 'third-party-license-overrides.json')),
    );
    writeFileSync(join(scratch, 'app', 'package.json'), readFileSync(join(appRoot, 'package.json')));
    symlinkSync(join(appRoot, 'node_modules'), join(scratch, 'app', 'node_modules'), 'junction');

    const run = Bun.spawnSync(
      ['pwsh', '-NoProfile', '-File', join(repoRoot, 'scripts', 'generate-third-party-notices.ps1'), '-RepositoryRoot', scratch],
      { windowsHide: true },
    );
    expect(run.exitCode, run.stderr.toString()).toBe(0);

    const inventory = JSON.parse(
      readFileSync(join(scratch, 'app', 'resources', 'generated', 'legal', 'THIRD_PARTY_INVENTORY.json'), 'utf8'),
    ) as Array<{ name: string; kind: string; license: string; source: string }>;
    const koffiEntry = inventory.find(item => item.kind === 'node' && item.name === 'koffi');
    const winPrebuiltEntry = inventory.find(item => item.kind === 'node' && item.name === '@koromix/koffi-win32-x64');
    expect(koffiEntry).toMatchObject({ name: 'koffi', kind: 'node', license: 'MIT' });
    expect(winPrebuiltEntry).toMatchObject({ name: '@koromix/koffi-win32-x64', kind: 'node', license: 'MIT' });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
