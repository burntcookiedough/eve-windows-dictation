import * as esbuild from 'esbuild';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, renameSync, rmSync, statSync, watch } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');

export const PASTE_HELPER_SOURCE = resolve(projectRoot, 'src/main/native/paste-helper.cs');
export const PASTE_HELPER_OUTPUT = resolve(projectRoot, 'resources/generated/paste-helper.exe');

export function findCscPath() {
  const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    resolve(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    resolve(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Could not find .NET Framework csc.exe in ${candidates.join(', ')}`);
}

export function buildPasteHelper({
  sourcePath = PASTE_HELPER_SOURCE,
  outputPath = PASTE_HELPER_OUTPUT,
  extraSources = [],
  mainType,
  force = false,
} = {}) {
  if (process.platform !== 'win32') return null;
  if (!force && extraSources.length === 0 && !mainType && existsSync(outputPath)) {
    const outStat = statSync(outputPath);
    const srcStat = statSync(sourcePath);
    if (outStat.size > 0 && outStat.mtimeMs >= srcStat.mtimeMs) {
      return outputPath;
    }
  }
  const cscPath = findCscPath();
  const outputDir = dirname(outputPath);
  mkdirSync(outputDir, { recursive: true });
  const tempOutput = resolve(outputDir, `paste-helper.tmp-${process.pid}-${Date.now()}.exe`);
  const args = [
    '/nologo',
    '/optimize+',
    '/platform:anycpu',
    '/target:exe',
    '/r:System.Web.Extensions.dll',
    ...(mainType ? [`/main:${mainType}`] : []),
    `/out:${tempOutput}`,
    sourcePath,
    ...extraSources,
  ];
  try {
    execFileSync(cscPath, args, { stdio: 'pipe', windowsHide: true });
    renameSync(tempOutput, outputPath);
    return outputPath;
  } catch (error) {
    const stderr = error?.stderr?.toString?.() ?? '';
    const stdout = error?.stdout?.toString?.() ?? '';
    throw new Error(`Failed to compile paste helper with csc.exe: ${stderr || stdout || error?.message || error}`);
  } finally {
    rmSync(tempOutput, { force: true });
  }
}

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

async function build() {
  buildPasteHelper();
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
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  build().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
