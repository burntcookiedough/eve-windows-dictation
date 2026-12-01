import * as esbuild from 'esbuild';
import { existsSync, statSync, watch } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { buildPasteHelper, PASTE_HELPER_SOURCE } from './paste-helper-build.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');

const isWatch = process.argv.includes('--watch');

const commonOptions = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  external: [
    'electron',
    'better-sqlite3',
    'ws',
    'uiohook-napi',
  ],
  sourcemap: true,
  logLevel: 'info',
};

// Build main process
const mainOptions = {
  ...commonOptions,
  entryPoints: [resolve(projectRoot, 'src/main/bootstrap.ts')],
  outfile: resolve(projectRoot, 'dist/main/index.js'),
};

// Build overlay preload script
const preloadOverlayOptions = {
  ...commonOptions,
  entryPoints: [resolve(projectRoot, 'src/main/preload/overlay.ts')],
  outfile: resolve(projectRoot, 'dist/main/preload/overlay.js'),
};

// Build main window preload script
const preloadMainOptions = {
  ...commonOptions,
  entryPoints: [resolve(projectRoot, 'src/main/preload/main.ts')],
  outfile: resolve(projectRoot, 'dist/main/preload/main.js'),
};

function assertBuiltFile(filePath) {
  if (!existsSync(filePath) || statSync(filePath).size === 0) {
    throw new Error(`Build produced no output at ${filePath}`);
  }
}

async function build() {
  const helperPath = buildPasteHelper();
  if (process.platform === 'win32') {
    if (!helperPath) throw new Error('Build produced no paste helper output');
    assertBuiltFile(helperPath);
  }
  if (isWatch) {
    const mainCtx = await esbuild.context(mainOptions);
    const preloadOverlayCtx = await esbuild.context(preloadOverlayOptions);
    const preloadMainCtx = await esbuild.context(preloadMainOptions);

    await mainCtx.watch();
    await preloadOverlayCtx.watch();
    await preloadMainCtx.watch();

    let helperRebuildTimer;
    watch(PASTE_HELPER_SOURCE, () => {
      clearTimeout(helperRebuildTimer);
      helperRebuildTimer = setTimeout(() => {
        try {
          buildPasteHelper({ force: true });
        } catch (err) {
          console.error(err);
        }
      }, 100);
    });

    console.log('Watching for changes...');
  } else {
    await esbuild.build(mainOptions);
    await esbuild.build(preloadOverlayOptions);
    await esbuild.build(preloadMainOptions);
    assertBuiltFile(mainOptions.outfile);
    assertBuiltFile(preloadOverlayOptions.outfile);
    assertBuiltFile(preloadMainOptions.outfile);
  }
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
