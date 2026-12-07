// Interrupted-operation recovery, partial removal sweeps, and old-pack retention pruning.
import fs from 'node:fs';
import path from 'node:path';
import {
  GpuPackError,
  isMissing,
  type GpuPackContext,
  type ManagerOwnedPackDirectory,
} from './gpu-pack-contracts.js';
import { isPackLeased } from './gpu-pack-lease.js';
import { acquireMutationLock, type MutationLock } from './gpu-pack-lock.js';
import { parseCanonicalPartialMetadata, readBoundedUtf8File } from './gpu-pack-records.js';
import {
  assertRegularDirectoryTarget,
  hashFilePrefix,
  inspectManagerOwnedPackDirectory,
  isStrictlyContainedInRoot,
  isValidatedRetainedPack,
  packDirectory,
  removeOwnedPackDirectory,
} from './gpu-pack-storage.js';

// A crash after manifest deletion can leave an empty slot. Never recurse
// into an unverified directory or remove a slot protected by a live lease.
export async function recoverEmptyPackDirectory(
  ctx: Pick<GpuPackContext, 'root' | 'rootIsAbsolute' | 'isProcessAlive'>,
  directory: string,
  packId: string,
): Promise<void> {
  try {
    const stats = await fs.promises.lstat(directory);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return;
    await assertRegularDirectoryTarget(directory);
    if ((await fs.promises.readdir(directory)).length !== 0) return;
    if (await isPackLeased(ctx, packId)) {
      throw new GpuPackError('busy', 'Pack is currently leased by active process', true);
    }
    await fs.promises.rmdir(directory);
  } catch (error) {
    if (!(await isMissing(error))) throw error;
  }
}

export async function hasPendingPartialRemoval(
  ctx: Pick<GpuPackContext, 'partialRemovalMarker'>,
): Promise<boolean> {
  try {
    const marker = await fs.promises.lstat(ctx.partialRemovalMarker);
    if (!marker.isFile() || marker.size !== 0 || marker.nlink !== 1) {
      throw new GpuPackError('storage_failed', 'Invalid GPU download removal marker', true);
    }
    return true;
  } catch (error) {
    if (await isMissing(error)) return false;
    throw error;
  }
}

// The mutation lock excludes concurrent downloads. Unmarked partials are
// resumable downloads, so only an explicit Remove can authorize this sweep.
export async function finishPartialRemoval(
  ctx: Pick<GpuPackContext, 'root' | 'partialRemovalMarker'>,
): Promise<void> {
  if (!(await hasPendingPartialRemoval(ctx))) return;
  const entries = await fs.promises.readdir(ctx.root, { withFileTypes: true });
  for (const entry of entries) {
    const match = /^(?:\.gpu-partial|asset)-([01])(?:-[a-zA-Z0-9_-]+)?\.meta$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const metaPath = path.join(ctx.root, entry.name);
    const raw = await readBoundedUtf8File(metaPath, { throwOnIoFailure: true });
    const meta = raw && parseCanonicalPartialMetadata(raw, undefined, Number(match[1]));
    if (!meta) continue;

    const partPath = metaPath.slice(0, -5) + '.part';
    const stats = await fs.promises.lstat(partPath).catch(async (error: unknown) => {
      if (!(await isMissing(error))) throw error;
      return null;
    });
    if (stats) {
      if (
        !stats.isFile() ||
        stats.isSymbolicLink() ||
        stats.size < meta.verifiedBytes ||
        stats.size > meta.compressedBytes ||
        (await hashFilePrefix(partPath, meta.verifiedBytes)) !== meta.prefixSha256
      ) {
        continue;
      }
      await fs.promises.unlink(partPath);
    }
    // A previous removal can delete the part before its metadata unlocks.
    await fs.promises.unlink(metaPath);
  }
  await fs.promises.unlink(ctx.partialRemovalMarker);
}

export async function recoverPartialRemoval(
  ctx: Pick<GpuPackContext, 'root' | 'partialRemovalMarker' | 'isProcessAlive'>,
): Promise<void> {
  if (!(await hasPendingPartialRemoval(ctx))) return;
  let lock: MutationLock | undefined;
  try {
    lock = await acquireMutationLock(ctx, 'remove');
    await finishPartialRemoval(ctx);
  } catch (error) {
    if (!(error instanceof GpuPackError) || error.code !== 'busy') throw error;
  } finally {
    await lock?.release();
  }
}

export async function pruneOldPackDirectories(
  ctx: Pick<GpuPackContext, 'root' | 'rootIsAbsolute' | 'descriptor' | 'isProcessAlive'>,
): Promise<void> {
  try {
    const currentDirectoryName = path.basename(packDirectory(ctx));
    const entries = await fs.promises.readdir(ctx.root, { withFileTypes: true });
    const managedPacks: ManagerOwnedPackDirectory[] = [];

    for (const entry of entries) {
      if (
        entry.name === currentDirectoryName ||
        !/^gpu-pack-[a-f0-9]{64}$/.test(entry.name) ||
        !entry.isDirectory() ||
        entry.isSymbolicLink()
      ) {
        continue;
      }

      const managed = await inspectManagerOwnedPackDirectory(path.join(ctx.root, entry.name));
      if (managed) managedPacks.push(managed);
    }

    managedPacks.sort(
      (left, right) =>
        right.modifiedAt - left.modifiedAt ||
        right.manifest.appBuildId.localeCompare(left.manifest.appBuildId) ||
        left.manifest.packId.localeCompare(right.manifest.packId),
    );

    let keptValidatedPrior = false;
    for (const candidate of managedPacks) {
      if (path.basename(candidate.directory) === currentDirectoryName) continue;

      if (await isPackLeased(ctx, candidate.manifest.packId)) {
        continue;
      }

      const latest = await inspectManagerOwnedPackDirectory(candidate.directory);
      if (!latest) continue;
      if (!keptValidatedPrior && (await isValidatedRetainedPack(latest))) {
        keptValidatedPrior = true;
        continue;
      }

      const beforeRemove = await inspectManagerOwnedPackDirectory(candidate.directory);
      if (!beforeRemove || path.basename(beforeRemove.directory) === currentDirectoryName) {
        continue;
      }
      if (!isStrictlyContainedInRoot(ctx.root, beforeRemove.directory)) {
        continue;
      }

      await removeOwnedPackDirectory(beforeRemove.directory, beforeRemove);
    }
  } catch {}
}
