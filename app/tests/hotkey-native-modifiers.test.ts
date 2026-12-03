import { expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  decodePhysicalModifierStates,
  readPhysicalKeyState,
  uiohookKeycodeToWin32Vk,
} from '../src/main/services/physical-modifiers.js';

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
  expect(decodePhysicalModifierStates(1, 1, 1, 1, 1)).toEqual({
    ctrl: false,
    alt: false,
    shift: false,
    meta: false,
  });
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

test('uiohookKeycodeToWin32Vk maps standard trigger keys and returns null for unknown codes', () => {
  expect(uiohookKeycodeToWin32Vk(29)).toBe(0xa2); // Ctrl
  expect(uiohookKeycodeToWin32Vk(3675)).toBe(0x5b); // Meta
  expect(uiohookKeycodeToWin32Vk(100)).toBe(0x80); // F17
  expect(uiohookKeycodeToWin32Vk(999999)).toBeNull();
});

test.skipIf(process.platform !== 'win32')('readPhysicalKeyState queries Win32 GetAsyncKeyState lazily via koffi', () => {
  const first = readPhysicalKeyState(100);
  expect(first).not.toBeNull();
  const startedAt = performance.now();
  const state = readPhysicalKeyState(100);
  const elapsedMs = performance.now() - startedAt;

  expect(state).toEqual({
    modifiers: {
      ctrl: expect.any(Boolean),
      alt: expect.any(Boolean),
      shift: expect.any(Boolean),
      meta: expect.any(Boolean),
    },
    triggerKeyDown: expect.any(Boolean),
  });
  expect(readPhysicalKeyState(999999)).toBeNull();
  expect(elapsedMs).toBeLessThan(10);
});

test.skipIf(process.platform !== 'win32')('built main bundle keeps koffi lazy/external and loads it from node_modules', async () => {
  const buildResult = Bun.spawnSync(['node', join(appRoot, 'scripts', 'build-main.js')], {
    cwd: appRoot,
    windowsHide: true,
  });
  expect(buildResult.exitCode, buildResult.stderr.toString()).toBe(0);

  const mainBundlePath = join(appRoot, 'dist', 'main', 'index.js');
  const resolvedKoffi = createRequire(mainBundlePath).resolve('koffi');
  expect(resolvedKoffi).toContain(join('node_modules', 'koffi'));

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
    const run = Bun.spawnSync(
      ['node', '--input-type=module', '-e', `
        import { readPhysicalKeyState } from ${JSON.stringify(pathToFileURL(probeOut).href)};
        const snap = readPhysicalKeyState(100);
        if (!snap || typeof snap.triggerKeyDown !== 'boolean') {
          throw new Error('Unexpected physical key snapshot: ' + JSON.stringify(snap));
        }
        console.log(JSON.stringify(snap));
      `],
      { cwd: appRoot, windowsHide: true },
    );
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(JSON.parse(run.stdout.toString().trim())).toEqual({
      modifiers: {
        ctrl: expect.any(Boolean),
        alt: expect.any(Boolean),
        shift: expect.any(Boolean),
        meta: expect.any(Boolean),
      },
      triggerKeyDown: expect.any(Boolean),
    });
  } finally {
    rmSync(probeOut, { force: true });
  }
});

test.skipIf(process.platform !== 'win32')('native load and read failures return null without crashing the main-process reader', async () => {
  const esbuild = await import('esbuild');
  const scratch = mkdtempSync(join(tmpdir(), 'eve-koffi-fail-'));
  try {
    const bundledProbe = join(scratch, 'probe.mjs');
    await esbuild.build({
      entryPoints: [join(appRoot, 'src', 'main', 'services', 'physical-modifiers.ts')],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'esm',
      external: ['koffi'],
      outfile: bundledProbe,
    });
    for (const scenario of ['missing-koffi', 'missing-prebuilt', 'corrupt-node', 'access-denied', 'non-win32', 'read-failure'] as const) {
      const caseDir = join(scratch, scenario);
      mkdirSync(caseDir, { recursive: true });
      const probePath = join(caseDir, 'probe.mjs');
      cpSync(bundledProbe, probePath);

      if (scenario === 'missing-prebuilt' || scenario === 'corrupt-node') {
        cpSync(join(appRoot, 'node_modules', 'koffi'), join(caseDir, 'node_modules', 'koffi'), { recursive: true });
        if (scenario === 'corrupt-node') {
          const addonDir = join(caseDir, 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64');
          mkdirSync(addonDir, { recursive: true });
          writeFileSync(join(caseDir, 'node_modules', '@koromix', 'koffi-win32-x64', 'package.json'), '{"name":"@koromix/koffi-win32-x64","main":"./index.js"}');
          writeFileSync(join(caseDir, 'node_modules', '@koromix', 'koffi-win32-x64', 'index.js'), "module.exports = require('./win32_x64/koffi.node');");
          writeFileSync(join(addonDir, 'koffi.node'), 'not-a-valid-pe-binary');
        }
      } else if (scenario === 'access-denied' || scenario === 'read-failure') {
        const koffiDir = join(caseDir, 'node_modules', 'koffi');
        mkdirSync(koffiDir, { recursive: true });
        writeFileSync(join(koffiDir, 'package.json'), '{"name":"koffi","main":"./index.cjs"}');
        writeFileSync(
          join(koffiDir, 'index.cjs'),
          scenario === 'access-denied'
            ? "const err = new Error('EACCES: permission denied'); err.code = 'EACCES'; throw err;"
            : "let calls = 0; module.exports.load = () => ({ func: () => () => { if (++calls === 1) throw Error('read failed'); return 0; } });",
        );
      }

      const platformOverride = scenario === 'non-win32'
        ? "Object.defineProperty(process, 'platform', { value: 'linux' });"
        : '';
      const run = Bun.spawnSync(
        ['node', '--input-type=module', '-e', `
          ${platformOverride}
          const mod = await import(${JSON.stringify(pathToFileURL(probePath).href)});
          const first = mod.readPhysicalKeyState(100);
          const second = mod.readPhysicalKeyState(100);
          console.log(JSON.stringify({ first, second }));
        `],
        { cwd: caseDir, windowsHide: true },
      );
      expect(run.exitCode, `${scenario}: ${run.stderr.toString()}`).toBe(0);
      const expectedSecond = scenario === 'read-failure'
        ? { triggerKeyDown: false, modifiers: { ctrl: false, alt: false, shift: false, meta: false } }
        : null;
      expect(JSON.parse(run.stdout.toString().trim())).toEqual({ first: null, second: expectedSecond });
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== 'win32')('electron-builder collects and ASAR payload contains koffi MIT text and unpacked win32-x64 addon', async () => {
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

  // Pack a scratch ASAR with electron-builder's unpack pattern and assert both the
  // unpacked win32-x64 binary and Koffi's MIT license text in the resulting payload.
  const asar = require('@electron/asar');
  const scratch = mkdtempSync(join(tmpdir(), 'eve-koffi-asar-'));
  try {
    const src = join(scratch, 'src');
    cpSync(join(appRoot, 'node_modules', 'koffi', 'LICENSE.txt'), join(src, 'node_modules', 'koffi', 'LICENSE.txt'));
    cpSync(join(appRoot, 'node_modules', 'koffi', 'package.json'), join(src, 'node_modules', 'koffi', 'package.json'));
    cpSync(
      join(appRoot, 'node_modules', '@koromix', 'koffi-win32-x64'),
      join(src, 'node_modules', '@koromix', 'koffi-win32-x64'),
      { recursive: true },
    );
    const archivePath = join(scratch, 'app.asar');
    await asar.createPackageWithOptions(src, archivePath, {
      unpackDir: 'node_modules/@koromix/koffi-win32-x64',
    });
    const unpackedAddon = join(scratch, 'app.asar.unpacked', 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node');
    expect(existsSync(unpackedAddon)).toBe(true);
    expect(statSync(unpackedAddon).size).toBeGreaterThan(0);

    const licenseText = asar.extractFile(archivePath, join('node_modules', 'koffi', 'LICENSE.txt')).toString('utf8');
    expect(licenseText).toContain('MIT License');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== 'win32')('third-party notice generator inventories koffi MIT entries and fails if win32-x64 prebuilt is missing', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'eve-notices-koffi-'));
  try {
    const appDir = join(scratch, 'app');
    const modules = join(appDir, 'node_modules');
    const installedModules = join(appRoot, 'node_modules');
    const winPackage = '@koromix/koffi-win32-x64';
    mkdirSync(join(modules, '@koromix'), { recursive: true });
    mkdirSync(join(scratch, 'server', '.venv', 'Lib', 'site-packages'), { recursive: true });
    cpSync(join(repoRoot, 'config'), join(scratch, 'config'), { recursive: true });
    for (const file of ['LICENSE', 'NOTICE.md', 'THIRD_PARTY_NOTICES.md']) {
      cpSync(join(repoRoot, file), join(scratch, file));
    }
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({ dependencies: { koffi: '*' } }));
    for (const name of ['koffi', winPackage]) {
      cpSync(join(installedModules, name), join(modules, name), { recursive: true });
    }
    const generateNotices = () => Bun.spawnSync(
      ['pwsh', '-NoProfile', '-File', join(repoRoot, 'scripts', 'generate-third-party-notices.ps1'), '-RepositoryRoot', scratch],
      { windowsHide: true },
    );
    const run = generateNotices();
    expect(run.exitCode, run.stderr.toString()).toBe(0);

    const inventory = JSON.parse(
      readFileSync(join(appDir, 'resources', 'generated', 'legal', 'THIRD_PARTY_INVENTORY.json'), 'utf8'),
    ) as Array<{ name: string; kind: string; license: string; source: string }>;
    expect(inventory.find(item => item.kind === 'node' && item.name === 'koffi')).toMatchObject({
      name: 'koffi',
      kind: 'node',
      license: 'MIT',
    });
    expect(inventory.find(item => item.kind === 'node' && item.name === '@koromix/koffi-win32-x64')).toMatchObject({
      name: '@koromix/koffi-win32-x64',
      kind: 'node',
      license: 'MIT',
    });

    const generatedLicense = join(appDir, 'resources', 'generated', 'legal', 'KOFFI-LICENSE.txt');
    expect(readFileSync(generatedLicense, 'utf8')).toBe(
      readFileSync(join(appRoot, 'node_modules', 'koffi', 'LICENSE.txt'), 'utf8'),
    );

    unlinkSync(join(modules, winPackage, 'win32_x64', 'koffi.node'));
    const missingBinary = generateNotices();
    expect(missingBinary.exitCode).not.toBe(0);
    expect(missingBinary.stderr.toString()).toContain('Required Windows Koffi prebuilt addon is missing');

    unlinkSync(join(modules, winPackage, 'package.json'));
    const missingPackage = generateNotices();
    expect(missingPackage.exitCode).not.toBe(0);
    expect(missingPackage.stderr.toString()).toContain(winPackage);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
