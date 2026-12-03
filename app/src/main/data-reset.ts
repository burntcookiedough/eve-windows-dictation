import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { EVE_USER_DATA_DIRECTORY_NAME } from './identity.js';

const RESET_SWITCH = '--eve-reset-data=';
const RESET_MARKER_PREFIX = '.delete-all-data-';
const GPU_PACK_DIRECTORY = 'gpu-packs';
const resetTokenPattern = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(-gpu)?(-login)?$/;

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
    const resolved = realpathIfPresent(absolute);
    return resolved ? [absolute, resolved] : [absolute];
  });
}

export async function clearGpuPackData(
  appData: string,
  env: NodeJS.ProcessEnv,
  removeOwnedPack: (root: string) => Promise<boolean>,
): Promise<boolean> {
  const localAppData = env.LOCALAPPDATA?.trim();
  const parents = localAppData ? [localAppData, appData] : [appData];
  const sharedPaths = sharedHuggingFacePaths(env);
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
  failures: { gpu: boolean; login: boolean },
): string {
  const profile = resolveOwnedDirectory(appData, EVE_USER_DATA_DIRECTORY_NAME);
  const token = randomUUID() + (failures.gpu ? '-gpu' : '') + (failures.login ? '-login' : '');
  // The launch switch alone cannot authorize deletion. Only the confirmed
  // shutdown creates this one-use marker in the verified Eve profile.
  fs.writeFileSync(path.join(profile, RESET_MARKER_PREFIX + token), '', { flag: 'wx' });
  return RESET_SWITCH + token;
}

export function isResetRelaunchArgument(argument: string): boolean {
  return argument.startsWith(RESET_SWITCH);
}

function clearProfile(
  profile: string,
  markerName: string,
  sharedPaths: string[],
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
export function applyDataReset(
  appData: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResetFailure[] | null {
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
  const parsed = resetTokenPattern.exec(token)!;
  const marker = path.join(profile, markerName);
  try {
    const entry = fs.lstatSync(marker);
    if (!entry.isFile() || entry.size !== 0 || entry.nlink !== 1) return ['authorization', 'profile'];
  } catch {
    return ['authorization', 'profile'];
  }

  const failures: ResetFailure[] = [];
  if (parsed[2]) failures.push('gpu');
  if (parsed[3]) failures.push('login');
  try {
    // Keep authorization durable until the profile is clear, including across a crash.
    if (clearProfile(profile, markerName, sharedHuggingFacePaths(env), platform)) fs.unlinkSync(marker);
    else failures.push('profile');
  } catch {
    failures.push('profile');
  }
  return failures;
}
