import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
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
  const cacheKey = JSON.stringify({ cscPath, flags });

  if (!force && extraSources.length === 0 && !mainType && existsSync(outputPath)) {
    const outStat = statSync(outputPath);
    const srcStat = statSync(sourcePath);
    const cachedMeta = readCachedBuildMeta(metaPath);
    if (outStat.size > 0 && outStat.mtimeMs >= srcStat.mtimeMs && cachedMeta?.cacheKey === cacheKey) {
      return outputPath;
    }
  }

  const outputDir = dirname(outputPath);
  mkdirSync(outputDir, { recursive: true });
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
    renameSync(tempOutput, outputPath);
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
