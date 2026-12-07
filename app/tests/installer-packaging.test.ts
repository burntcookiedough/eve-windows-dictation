import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

const require = createRequire(import.meta.url);
const hook = require('../scripts/before-pack.cjs');
const { compute7zCompressArgs } = require('app-builder-lib/out/targets/archive.js');
const { validateConfiguration } = require('app-builder-lib/out/util/config/config.js');
const { DebugLogger } = require('builder-util');
const {
  getPublishConfigs,
  getPublishConfigsForUpdateInfo,
  computeDownloadUrl,
} = require('app-builder-lib/out/publish/PublishManager.js');
const { writeUpdateInfoFiles } = require('app-builder-lib/out/publish/updateInfoBuilder.js');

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

test('nsis-web computes the GitHub payload URL without writing latest.yml', async () => {
  const pkg = require('../package.json');
  expect(pkg.build.win.target).toBe('nsis-web');
  await validateConfiguration(pkg.build, new DebugLogger(false));

  const appInfo = {
    version: pkg.version,
    channel: 'latest',
    updaterCacheDirName: 'murmur-updater',
  };
  let emitted = 0;
  const mockPackager = {
    config: pkg.build,
    platformSpecificBuildOptions: pkg.build.win,
    info: {
      config: pkg.build,
      metadata: pkg,
      appInfo,
      repositoryInfo: Promise.resolve({
        type: 'github',
        user: 'burntcookiedough',
        project: 'eve-windows-dictation',
      }),
    },
    appInfo,
    expandMacro: (value: string) => value,
    emitArtifactCreated: async () => {
      emitted += 1;
    },
  };

  const configs = await getPublishConfigsForUpdateInfo(
    mockPackager,
    await getPublishConfigs(mockPackager, pkg.build.nsisWeb, null, false),
    null,
  );
  expect(configs).toHaveLength(1);
  expect(computeDownloadUrl(configs[0], null, mockPackager)).toBe(
    `https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v${pkg.version}`,
  );

  const outDir = mkdtempSync(path.join(tmpdir(), 'eve-nsis-web-yml-'));
  try {
    const ymlPath = path.join(outDir, 'latest.yml');
    await writeUpdateInfoFiles(
      [
        {
          file: ymlPath,
          info: {
            version: pkg.version,
            files: [{ url: `Eve.Web.Setup.${pkg.version}.exe`, sha512: 'abc' }],
            path: `Eve.Web.Setup.${pkg.version}.exe`,
            sha512: 'abc',
          },
          publishConfiguration: configs[0],
          packager: mockPackager,
          arch: null,
        },
      ],
      mockPackager,
    );
    expect(existsSync(ymlPath)).toBe(false);
    expect(emitted).toBe(0);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

const appDir = join(import.meta.dir, '..');
const templatesDir = join(appDir, 'node_modules/app-builder-lib/templates/nsis');
const readText = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

test('web packaging translates both interactive downloads and preserves the upstream silent calls', async () => {
  const stockTemplate = readFileSync(join(import.meta.dir, 'fixtures/electron-builder/webPackage.nsh'));
  expect(createHash('sha256').update(stockTemplate).digest('hex')).toBe(hook.WEB_PACKAGE_TEMPLATE_SHA256);

  const scratch = mkdtempSync(join(tmpdir(), 'eve-web-package-'));
  const previous = process.env.ELECTRON_BUILDER_7Z_FILTER;
  try {
    const dependency = join(scratch, 'node_modules/app-builder-lib');
    const templateDir = join(dependency, 'templates/nsis/include');
    const template = join(templateDir, 'webPackage.nsh');
    mkdirSync(templateDir, { recursive: true });
    writeFileSync(join(dependency, 'package.json'), '{}');
    writeFileSync(template, stockTemplate);
    copyFileSync(join(appDir, 'scripts/before-pack.cjs'), join(scratch, 'before-pack.cjs'));
    const beforePack = require(join(scratch, 'before-pack.cjs'));
    const stockCalls = [...readText(template).matchAll(/^\s*(inetc::get .+)$/gm)].map((match) => match[1]);
    const context = { electronPlatformName: 'win32', targets: [{ name: 'nsis-web' }] };

    await beforePack(context);

    const wrapped = readText(template);
    const downloads = [...wrapped.matchAll(/\$\{If\} \$\{Silent\}\n\s*(inetc::get .+)\n\s*\$\{Else\}\n\s*Call eveBeginDownload\n\s*(inetc::get .+)\n\s*Call eveEndDownload\n\s*\$\{EndIf\}/g)];
    expect(downloads).toHaveLength(2);
    expect(downloads.map((match) => match[1])).toEqual(stockCalls);
    for (const [, , interactive] of downloads) {
      expect(interactive).toContain('/TRANSLATE "Downloading Eve" "Connecting to download Eve…" second minute hour s "Downloading Eve · %d kB (%d%%)" " · about %d %s%s left"');
    }
    expect(wrapped).toMatch(/Messagebox MB_RETRYCANCEL\|MB_ICONEXCLAMATION "[^"\n]+" \/SD IDCANCEL IDRETRY download/);

    await beforePack(context);
    expect(readText(template)).toBe(wrapped);
  } finally {
    if (previous === undefined) delete process.env.ELECTRON_BUILDER_7Z_FILTER;
    else process.env.ELECTRON_BUILDER_7Z_FILTER = previous;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('installer include is installer-only and keeps the default app-running check', () => {
  const script = readText(join(appDir, 'build/installer.nsh'));
  const directives = script.split('\n').filter((line) => line.startsWith('!'));
  expect(directives[0]).toBe('!ifndef BUILD_UNINSTALLER');
  expect(directives.at(-1)).toBe('!endif ; BUILD_UNINSTALLER');
  expect(script).toContain('!define MUI_PAGE_CUSTOMFUNCTION_SHOW eveInstFilesShow');
  expect(script).toMatch(
    /!macro customHeader\n {2}!include "getProcessInfo\.nsh"\n {2}Var pid\n/,
  );
  expect(script).toMatch(
    /!macro customCheckAppRunning\n {2}\$\{IfNot\} \$\{Silent\}\n {4}Call eveShowProgressBar\n {2}\$\{EndIf\}\n {2}!insertmacro IS_POWERSHELL_AVAILABLE\n {2}!insertmacro _CHECK_APP_RUNNING\n!macroend/,
  );
  for (const forbidden of ['WriteReg', 'DeleteReg', 'SetShellVarContext', 'InstallDir', 'RequestExecutionLevel', 'Exec ']) {
    expect(script).not.toContain(forbidden);
  }
});

test('downloads and Retry reuse one nsDialogs timer host', () => {
  const script = readText(join(appDir, 'build/installer.nsh'));
  // Only the first download may create, replace or destroy the host.
  const once = script.match(/\n( *)\$\{If\} \$eveDownloadTimerHost == ""\n[\s\S]*?\n\1\$\{EndIf\}\n/);
  expect(once).not.toBeNull();
  const changes = /nsDialogs::Create|(Pop|StrCpy) \$eveDownloadTimerHost|DestroyWindow\(p \$eveDownloadTimerHost\)/g;
  const inside = once![0].match(changes) ?? [];
  expect(inside.length).toBeGreaterThan(0);
  expect(script.match(changes)).toEqual(inside);
});

test('pinned electron-builder templates still match the installer include assumptions', () => {
  const oneInstance = readText(join(templatesDir, 'include/allowOnlyOneInstallerInstance.nsh'));
  expect(oneInstance).toContain('!ifmacrondef customCheckAppRunning\n  !include "getProcessInfo.nsh"\n  Var pid\n!endif');
  expect(oneInstance).toContain(
    '  !ifmacrodef customCheckAppRunning\n    !insertmacro customCheckAppRunning\n  !else\n    !insertmacro IS_POWERSHELL_AVAILABLE\n    !insertmacro _CHECK_APP_RUNNING\n  !endif',
  );

  // MUI_PAGE_CUSTOMFUNCTION_SHOW attaches to the first MUI page. A license page
  // (nsisWeb.license, or a license.* default resource in app/build) would come first.
  const oneClick = readText(join(templatesDir, 'oneClick.nsh'));
  expect(oneClick.indexOf('!insertmacro licensePage')).toBeLessThan(oneClick.indexOf('!insertmacro MUI_PAGE_INSTFILES'));
  const build = require('../package.json').build;
  expect(build.license).toBeUndefined();
  expect(build.nsisWeb.license).toBeUndefined();
  expect(readdirSync(join(appDir, 'build')).filter((name) => /^(license|eula)/i.test(name))).toEqual([]);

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
});
