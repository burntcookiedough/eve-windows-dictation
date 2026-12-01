import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';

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

test('installer presentation stays one-click and out of the uninstaller build', () => {
  const { readFileSync, readdirSync } = require('node:fs');
  const { join } = require('node:path');
  const appDir = join(import.meta.dir, '..');
  const config = require('../package.json').build;
  expect(config.nsisWeb.oneClick).toBe(true);
  expect(config.nsisWeb.guid).toBe('0204d005-75b3-5b31-b1f6-ef2831e2b204');
  expect(config.nsisWeb.include).toBe('build/installer.nsh');
  expect(config.nsisWeb.installerHeaderIcon).toBe('build/installerHeaderIcon.ico');

  // Every presentation hook is skipped in the uninstaller pass.
  const include = readFileSync(join(appDir, config.nsisWeb.include), 'utf8');
  const code = include.split('\n').filter((line: string) => !line.trim().startsWith(';')).join('\n').trim();
  expect(code.startsWith('!ifndef BUILD_UNINSTALLER')).toBe(true);
  expect(code.endsWith('!endif')).toBe(true);

  // electron-builder picks these names up from build/ by default. Any of them
  // would change the uninstaller, add a license page or alter one-click mode.
  const resources: string[] = readdirSync(join(appDir, 'build'));
  for (const name of resources) {
    expect(name).not.toMatch(/^(uninstaller|license|eula|installerIcon|installerSidebar|installerHeader\.bmp|icon\.)/i);
  }
  for (const scale of [100, 150, 200]) expect(resources).toContain(`installerHero-${scale}.bmp`);
});
