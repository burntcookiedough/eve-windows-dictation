import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { EVE_USER_DATA_DIRECTORY_NAME } from './identity.js';

const RESET_SWITCH = '--eve-reset-data=';
const RESET_MARKER_PREFIX = '.delete-all-data-';
const GPU_PACK_DIRECTORY = 'gpu-packs';
const resetTokenPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_RESET_MARKER_BYTES = 64 * 1024;

type ResetFailure = 'authorization' | 'profile' | 'gpu' | 'login';

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function contains(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function realpathIfPresent(target: string): string | undefined {
  try {
    return fs.realpathSync.native(target);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function resolveExistingPrefix(target: string): string {
  const resolved = realpathIfPresent(target);
  if (resolved) return resolved;
  const parent = path.dirname(target);
  return parent === target ? target : path.join(resolveExistingPrefix(parent), path.basename(target));
}

function assertRegularDirectory(directory: string): void {
  if (!fs.lstatSync(directory).isDirectory() || path.relative(directory, fs.realpathSync.native(directory))) {
    throw new Error('Unsafe Eve data directory');
  }
}

function resolveOwnedDirectory(base: string, ...parts: string[]): string {
  if (!path.isAbsolute(base)) throw new Error('Eve data parent must be absolute');
  let directory = fs.realpathSync.native(base);
  for (const part of parts) {
    directory = path.join(directory, part);
    assertRegularDirectory(directory);
  }
  return directory;
}

export function gpuPackStorageRoot(appData: string, localAppData: string | undefined): string {
  return path.join(localAppData?.trim() || appData, EVE_USER_DATA_DIRECTORY_NAME, GPU_PACK_DIRECTORY);
}

function sharedHuggingFacePaths(env: NodeJS.ProcessEnv): string[] {
  const hfHome = env.HF_HOME || path.join(env.XDG_CACHE_HOME || path.join(homedir(), '.cache'), 'huggingface');
  return [
    hfHome, env.HF_HUB_CACHE, env.HUGGINGFACE_HUB_CACHE,
    env.HF_ASSETS_CACHE, env.HUGGINGFACE_ASSETS_CACHE, env.HF_XET_CACHE,
  ].flatMap((value) => {
    if (!value) return [];
    const expanded = value.replace(/^~(?=[\\/]|$)/, homedir());
    // A relative override can resolve differently in the app and speech service.
    if (!path.isAbsolute(expanded)) throw new Error('Cannot locate the shared Hugging Face cache');
    const absolute = path.resolve(expanded);
    return [absolute, resolveExistingPrefix(absolute)];
  });
}

export function prepareDataReset(appData: string, env: NodeJS.ProcessEnv): readonly string[] {
  const profile = resolveOwnedDirectory(appData, EVE_USER_DATA_DIRECTORY_NAME);
  const sharedPaths = [...new Set(sharedHuggingFacePaths(env))];
  if (sharedPaths.some(shared => contains(shared, profile)) ||
      Buffer.byteLength(JSON.stringify(sharedPaths)) > MAX_RESET_MARKER_BYTES) {
    throw new Error('Cannot protect the shared Hugging Face cache during reset');
  }
  return sharedPaths;
}

export async function clearGpuPackData(
  appData: string,
  env: NodeJS.ProcessEnv,
  removeOwnedPack: (root: string) => Promise<boolean>,
  sharedPaths: readonly string[] = sharedHuggingFacePaths(env),
): Promise<boolean> {
  const localAppData = env.LOCALAPPDATA?.trim();
  const parents = localAppData ? [localAppData, appData] : [appData];
  const checkedRoots: string[] = [];
  let cleared = true;
  for (const base of parents) {
    let root: string;
    try {
      root = resolveOwnedDirectory(base, EVE_USER_DATA_DIRECTORY_NAME, GPU_PACK_DIRECTORY);
    } catch (error) {
      if (!isMissing(error)) cleared = false;
      continue;
    }
    if (checkedRoots.some((checked) => !path.relative(checked, root))) continue;
    checkedRoots.push(root);

    if (sharedPaths.some((shared) => contains(shared, root) || contains(root, shared))) {
      cleared = false;
      continue;
    }
    try {
      if (fs.readdirSync(root).length === 0) continue;
      const removed = await removeOwnedPack(gpuPackStorageRoot(base, undefined));
      if (!removed || fs.readdirSync(root).length > 0) {
        cleared = false;
      }
    } catch {
      cleared = false;
    }
  }
  return cleared;
}

export function createResetRelaunchArgument(
  appData: string,
  sharedPaths: readonly string[],
): string {
  const profile = resolveOwnedDirectory(appData, EVE_USER_DATA_DIRECTORY_NAME);
  const token = randomUUID();
  const marker = path.join(profile, RESET_MARKER_PREFIX + token);
  const temporary = marker + '.tmp';
  // The launch switch alone cannot authorize deletion. Only the confirmed
  // shutdown publishes the complete snapshot before any data is removed.
  fs.writeFileSync(temporary, JSON.stringify(sharedPaths), { flag: 'wx', flush: true, mode: 0o600 });
  fs.renameSync(temporary, marker);
  return RESET_SWITCH + token;
}

export function isResetRelaunchArgument(argument: string): boolean {
  return argument.startsWith(RESET_SWITCH);
}

function clearProfile(
  profile: string,
  markerName: string,
  sharedPaths: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  if (sharedPaths.some((shared) => contains(shared, profile))) return false;
  const singletonFiles = platform === 'win32' ? ['lockfile'] : ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
  let complete = true;

  // A retained subtree keeps its ancestors. Every removal is non-recursive.
  function removeContents(directory: string): boolean {
    assertRegularDirectory(directory);
    let empty = true;
    for (const name of fs.readdirSync(directory)) {
      const reservedName = platform === 'win32' ? name.toLowerCase() : name;
      if (directory === profile && (name === markerName || reservedName === GPU_PACK_DIRECTORY || singletonFiles.includes(reservedName))) {
        empty = false;
        continue;
      }
      const target = path.join(directory, name);
      if (!contains(profile, target) || target === directory) {
        complete = false;
        empty = false;
        continue;
      }
      if (sharedPaths.some((shared) => contains(shared, target))) {
        empty = false;
        continue;
      }
      try {
        assertRegularDirectory(directory);
        const entry = fs.lstatSync(target);
        if (entry.isDirectory()) {
          if (removeContents(target)) fs.rmdirSync(target);
          else empty = false;
        } else {
          if (entry.isSymbolicLink()) {
            // A configured cache can reach this link through a Windows 8.3 alias.
            const destination = realpathIfPresent(target);
            if (sharedPaths.some((shared) => contains(target, shared) ||
                (destination && (contains(destination, shared) || contains(shared, destination))))) {
              empty = false;
              continue;
            }
          } else if (path.relative(target, fs.realpathSync.native(target))) {
            throw new Error('Unsafe Eve data entry');
          }
          // Unlink the entry itself. A resolved link destination is used only for classification.
          fs.unlinkSync(target);
        }
      } catch (error) {
        if (!isMissing(error)) {
          complete = false;
          empty = false;
        }
      }
    }
    return empty;
  }

  removeContents(profile);
  return complete;
}

// Called only by the new process after taking the profile's single-instance lock.
export async function applyDataReset(
  appData: string,
  argv: readonly string[],
  clearAuxiliaryData: (sharedPaths: readonly string[]) => Promise<('gpu' | 'login')[]>,
  platform: NodeJS.Platform = process.platform,
): Promise<ResetFailure[] | null> {
  const switches = argv.filter(isResetRelaunchArgument);
  let profile: string;
  let markerNames: string[];
  try {
    profile = resolveOwnedDirectory(appData, EVE_USER_DATA_DIRECTORY_NAME);
    markerNames = fs.readdirSync(profile).filter((name) =>
      name.startsWith(RESET_MARKER_PREFIX) && resetTokenPattern.test(name.slice(RESET_MARKER_PREFIX.length)));
  } catch {
    return switches.length ? ['authorization'] : ['profile'];
  }
  if (markerNames.length === 0) return switches.length ? ['authorization'] : null;
  const markerName = markerNames[0]!;
  const token = markerName.slice(RESET_MARKER_PREFIX.length);
  if (markerNames.length !== 1 || switches.length > 1 || (switches[0] && switches[0] !== RESET_SWITCH + token)) {
    return ['authorization', 'profile'];
  }
  const marker = path.join(profile, markerName);
  let sharedPaths: string[];
  try {
    const entry = fs.lstatSync(marker);
    if (!entry.isFile() || entry.size === 0 || entry.size > MAX_RESET_MARKER_BYTES || entry.nlink !== 1) {
      return ['authorization', 'profile'];
    }
    const stored: unknown = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (!Array.isArray(stored) || stored.length === 0 || !stored.every(value =>
      typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value) && path.resolve(value) === value)) {
      return ['authorization', 'profile'];
    }
    sharedPaths = stored;
  } catch {
    return ['authorization', 'profile'];
  }

  try {
    // No recovery step uses the current Hugging Face environment. Keep the
    // same authorization through all cleanup, including across another crash.
    if (!clearProfile(profile, markerName, sharedPaths, platform)) return ['profile'];
    const failures = await clearAuxiliaryData(sharedPaths);
    fs.unlinkSync(marker);
    return failures;
  } catch {
    return ['profile'];
  }
}
