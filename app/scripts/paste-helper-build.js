import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');

export const PASTE_HELPER_SOURCE = resolve(projectRoot, 'src/main/native/paste-helper.cs');
export const PASTE_HELPER_OUTPUT = resolve(projectRoot, 'resources/generated/paste-helper.exe');
export const CSC_COMPILE_FLAGS = [
  '/nologo',
  '/optimize+',
  '/platform:anycpu',
  '/target:exe',
  '/r:System.Web.Extensions.dll',
];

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

function readCachedBuildMeta(metaPath) {
  if (!existsSync(metaPath)) return null;
  try {
    return JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

function cleanStaleHelpers(outputDir) {
  for (const name of readdirSync(outputDir)) {
    if (!name.startsWith('paste-helper.stale-') || !name.endsWith('.exe')) continue;
    try {
      rmSync(resolve(outputDir, name), { force: true });
    } catch {
      // Still mapped by an older dev process; the next build cleans it up.
    }
  }
}

function replaceExe(tempOutput, outputPath) {
  const outputDir = dirname(outputPath);
  try {
    renameSync(tempOutput, outputPath);
    return;
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
  }
  // Windows locks mapped executables against overwrite, but allows moving them aside.
  const staleOutput = resolve(outputDir, `paste-helper.stale-${process.pid}-${Date.now()}.exe`);
  try {
    renameSync(outputPath, staleOutput);
  } catch (error) {
    throw new Error(`Cannot replace running paste helper at ${outputPath}; stop Eve and retry (${error?.code ?? error?.message})`);
  }
  try {
    renameSync(tempOutput, outputPath);
  } catch (error) {
    // Put the previous helper back so dev never ends up without one.
    renameSync(staleOutput, outputPath);
    throw new Error(`Cannot replace running paste helper at ${outputPath}; stop Eve and retry (${error?.code ?? error?.message})`);
  }
}

export function buildPasteHelper({
  sourcePath = PASTE_HELPER_SOURCE,
  outputPath = PASTE_HELPER_OUTPUT,
  extraSources = [],
  mainType,
  flags = CSC_COMPILE_FLAGS,
  force = false,
} = {}) {
  if (process.platform !== 'win32') return null;
  const cscPath = findCscPath();
  const metaPath = `${outputPath}.meta.json`;
  const sourceHash = createHash('sha256').update(readFileSync(sourcePath)).digest('hex');
  const cacheKey = JSON.stringify({ cscPath, flags, sourceHash });

  if (!force && extraSources.length === 0 && !mainType && existsSync(outputPath)) {
    const outStat = statSync(outputPath);
    const cachedMeta = readCachedBuildMeta(metaPath);
    if (outStat.size > 0 && cachedMeta?.cacheKey === cacheKey) {
      return outputPath;
    }
  }

  const outputDir = dirname(outputPath);
  mkdirSync(outputDir, { recursive: true });
  cleanStaleHelpers(outputDir);
  const tempOutput = resolve(outputDir, `paste-helper.tmp-${process.pid}-${Date.now()}.exe`);
  const args = [
    ...flags,
    ...(mainType ? [`/main:${mainType}`] : []),
    `/out:${tempOutput}`,
    sourcePath,
    ...extraSources,
  ];
  try {
    execFileSync(cscPath, args, { stdio: 'pipe', windowsHide: true });
    if (!existsSync(tempOutput) || statSync(tempOutput).size === 0) {
      throw new Error(`csc.exe produced no output at ${tempOutput}`);
    }
    replaceExe(tempOutput, outputPath);
    if (!existsSync(outputPath) || statSync(outputPath).size === 0) {
      throw new Error(`Paste helper output missing or empty at ${outputPath}`);
    }
    if (extraSources.length === 0 && !mainType) {
      writeFileSync(metaPath, JSON.stringify({ cacheKey }), 'utf8');
    }
    return outputPath;
  } catch (error) {
    const stderr = error?.stderr?.toString?.() ?? '';
    const stdout = error?.stdout?.toString?.() ?? '';
    throw new Error(`Failed to compile paste helper with csc.exe: ${stderr || stdout || error?.message || error}`);
  } finally {
    rmSync(tempOutput, { force: true });
  }
}
