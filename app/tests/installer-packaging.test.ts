import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
