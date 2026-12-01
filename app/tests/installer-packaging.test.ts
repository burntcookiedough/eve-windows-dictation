import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const hook = require('../scripts/before-pack.cjs');
const { compute7zCompressArgs } = require('app-builder-lib/out/targets/archive.js');

test('configured hook selects an NSIS compatible filter in the pinned archive implementation', async () => {
  const previous = process.env.ELECTRON_BUILDER_7Z_FILTER;
  try {
    delete process.env.ELECTRON_BUILDER_7Z_FILTER;
    await hook({ electronPlatformName: 'linux' });
    expect(process.env.ELECTRON_BUILDER_7Z_FILTER).toBeUndefined();
    process.env.ELECTRON_BUILDER_7Z_FILTER = 'ARM64';
    const config = require('../package.json').build;
    expect(require(`../${config.beforePack}`)).toBe(hook);
    await hook({ electronPlatformName: 'win32' });
    expect(compute7zCompressArgs('7z', {})).toContain('-mf=BCJ');
  } finally {
    if (previous === undefined) delete process.env.ELECTRON_BUILDER_7Z_FILTER;
    else process.env.ELECTRON_BUILDER_7Z_FILTER = previous;
  }
});

const appDir = join(import.meta.dir, '..');
const templatesDir = join(appDir, 'node_modules/app-builder-lib/templates/nsis');
const readText = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

test('branded one-click installer keeps the frozen nsis-web identity', () => {
  const build = require('../package.json').build;
  expect(build.win.target).toBe('nsis-web');
  expect(build.nsisWeb).toEqual({
    guid: '0204d005-75b3-5b31-b1f6-ef2831e2b204',
    oneClick: true,
    deleteAppDataOnUninstall: false,
    artifactName: 'Eve.Web.Setup.${version}.${ext}',
    shortcutName: 'Eve',
    uninstallDisplayName: 'Eve ${version}',
    installerHeaderIcon: 'build/installerHeaderIcon.ico',
    include: 'build/installer.nsh',
  });
});

test('installer include is installer-only and keeps the default app-running check', () => {
  const script = readText(join(appDir, 'build/installer.nsh'));
  const directives = script.split('\n').filter((line) => line.startsWith('!'));
  expect(directives[0]).toBe('!ifndef BUILD_UNINSTALLER');
  expect(directives.at(-1)).toBe('!endif ; BUILD_UNINSTALLER');
  expect(script).toContain('!define MUI_PAGE_CUSTOMFUNCTION_SHOW eveInstFilesShow');
  expect(script).toMatch(
    /!macro customHeader\n {2}!include "getProcessInfo\.nsh"\n {2}Var pid\n!macroend/,
  );
  expect(script).toMatch(
    /!macro customCheckAppRunning\n {2}\$\{IfNot\} \$\{Silent\}\n {4}Call eveShowProgressBar\n {2}\$\{EndIf\}\n {2}!insertmacro IS_POWERSHELL_AVAILABLE\n {2}!insertmacro _CHECK_APP_RUNNING\n!macroend/,
  );
  for (const forbidden of ['WriteReg', 'DeleteReg', 'SetShellVarContext', 'InstallDir', 'RequestExecutionLevel', 'Exec ']) {
    expect(script).not.toContain(forbidden);
  }
});

test('pinned electron-builder templates still match the installer include assumptions', () => {
  const oneInstance = readText(join(templatesDir, 'include/allowOnlyOneInstallerInstance.nsh'));
  expect(oneInstance).toContain('!ifmacrondef customCheckAppRunning\n  !include "getProcessInfo.nsh"\n  Var pid\n!endif');
  expect(oneInstance).toContain(
    '  !ifmacrodef customCheckAppRunning\n    !insertmacro customCheckAppRunning\n  !else\n    !insertmacro IS_POWERSHELL_AVAILABLE\n    !insertmacro _CHECK_APP_RUNNING\n  !endif',
  );

  const oneClick = readText(join(templatesDir, 'oneClick.nsh'));
  expect(oneClick.indexOf('!insertmacro MUI_PAGE_INSTFILES')).toBeGreaterThan(-1);

  // The show callback must run before SpiderBanner reads the progress bar rect,
  // and the app-running hook must run after it but before the payload download.
  const section = readText(join(templatesDir, 'installSection.nsh'));
  const banner = section.indexOf('SpiderBanner::Show /MODERN');
  const check = section.indexOf('!insertmacro CHECK_APP_RUNNING');
  const files = section.indexOf('!insertmacro installApplicationFiles');
  expect(banner).toBeGreaterThan(-1);
  expect(check).toBeGreaterThan(banner);
  expect(files).toBeGreaterThan(check);
});

test('installer hero bitmaps are 24-bit at 100, 150 and 200 percent', () => {
  for (const [scale, width, height] of [
    [100, 240, 300],
    [150, 360, 450],
    [200, 480, 600],
  ] as const) {
    const bmp = readFileSync(join(appDir, `build/installerHero-${scale}.bmp`));
    expect(bmp.subarray(0, 2).toString('latin1')).toBe('BM');
    expect([bmp.readInt32LE(18), Math.abs(bmp.readInt32LE(22)), bmp.readUInt16LE(28)]).toEqual([width, height, 24]);
  }
  const icon = readFileSync(join(appDir, 'build/installerHeaderIcon.ico'));
  expect([icon.readUInt16LE(0), icon.readUInt16LE(2), icon.readUInt16LE(4)]).toEqual([0, 1, 9]);
});
