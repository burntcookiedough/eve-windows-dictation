// GPU pack repair and explicit removal operations.
import fs from 'node:fs';
import path from 'node:path';
import {
  finishPartialRemoval,
  hasPendingPartialRemoval,
  recoverEmptyPackDirectory,
} from './gpu-pack-cleanup.js';
import {
  errorCode,
  GpuPackError,
  type GpuPackContext,
  type GpuPackState,
} from './gpu-pack-contracts.js';
import { performInstall } from './gpu-pack-install.js';
import { isPackLeased } from './gpu-pack-lease.js';
import { acquireMutationLock, type MutationLock } from './gpu-pack-lock.js';
import {
  ensureRoot,
  inspectManagerOwnedPackDirectory,
  inspectManagerOwnedStageDirectory,
  isStrictlyContainedInRoot,
  packDirectory,
  recoverAbandonedOwnedStages,
  removeOwnedPackDirectory,
  removeOwnedStageDirectory,
  verifyPackDirectory,
} from './gpu-pack-storage.js';

export async function performRepair(ctx: GpuPackContext): Promise<GpuPackState> {
  let lock: MutationLock | null = null;
  try {
    await ensureRoot(ctx);
    lock = await acquireMutationLock(ctx, 'repair');
    await finishPartialRemoval(ctx);
    await recoverAbandonedOwnedStages(ctx.root);

    const destination = packDirectory(ctx);
    const existing = await verifyPackDirectory(ctx, destination);
    if (existing === 'valid') {
      return ctx.publish({ status: 'ready', packId: ctx.descriptor.packId, restartRequired: true });
    }

    if (await isPackLeased(ctx, ctx.descriptor.packId)) {
      return ctx.publish({ status: 'failed', code: 'busy', retryable: true });
    }

    if (existing === 'invalid') await recoverEmptyPackDirectory(ctx, destination, ctx.descriptor.packId);
    let destStats: fs.Stats | null = null;
    try {
      destStats = await fs.promises.lstat(destination);
    } catch {}

    if (destStats) {
      const owned = await inspectManagerOwnedPackDirectory(destination);
      if (!owned) {
        return ctx.publish({ status: 'failed', code: 'pack_invalid', retryable: true });
      }
    }

    await lock.release();
    lock = null;

    return await performInstall(ctx);
  } catch (error) {
    const code = errorCode(error);
    const retryable = error instanceof GpuPackError ? error.retryable : true;
    return ctx.publish({ status: 'failed', code, retryable });
  } finally {
    if (lock) {
      await lock.release();
    }
  }
}

export async function performRemove(ctx: GpuPackContext): Promise<GpuPackState> {
  let lock: MutationLock | null = null;
  try {
    await ensureRoot(ctx);
    lock = await acquireMutationLock(ctx, 'remove');

    if (await isPackLeased(ctx, ctx.descriptor.packId)) {
      return ctx.publish({ status: 'failed', code: 'busy', retryable: true });
    }

    const entries = await fs.promises.readdir(ctx.root, { withFileTypes: true });
    // Removal is all-or-deferred when any identified component pack is in use.
    for (const entry of entries) {
      if (
        /^gpu-pack-[a-f0-9]{64}$/.test(entry.name) &&
        (await isPackLeased(ctx, entry.name.slice('gpu-pack-'.length)))
      ) {
        return ctx.publish({ status: 'failed', code: 'busy', retryable: true });
      }
    }
    if (!(await hasPendingPartialRemoval(ctx))) {
      await fs.promises.writeFile(ctx.partialRemovalMarker, '', { flag: 'wx', mode: 0o600 });
    }
    for (const entry of entries) {
      const fullPath = path.join(ctx.root, entry.name);
      if (!isStrictlyContainedInRoot(ctx.root, fullPath) || entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        // 1. Pack directories: gpu-pack-<sha256>
        if (/^gpu-pack-[a-f0-9]{64}$/.test(entry.name)) {
          const packId = entry.name.slice('gpu-pack-'.length);
          if (!(await isPackLeased(ctx, packId))) {
            const inspected = await inspectManagerOwnedPackDirectory(fullPath);
            if (inspected) {
              await removeOwnedPackDirectory(fullPath, inspected);
            } else {
              await recoverEmptyPackDirectory(ctx, fullPath, packId);
            }
          }
        }
        // 2. Stage directories: .gpu-stage-<uuid> (only if verified owned!)
        else if (/^\.gpu-stage-/.test(entry.name)) {
          const ownedStage = await inspectManagerOwnedStageDirectory(fullPath);
          if (ownedStage) {
            await removeOwnedStageDirectory(fullPath, ownedStage);
          }
        }
      } else if (entry.isFile()) {
        // 3. Stale leases use the same bounded identity/liveness validation.
        const leasedPackId = entry.name.match(/^\.gpu-lease-([a-f0-9]{64})-(.+)\.json$/)?.[1];
        if (leasedPackId) {
          await isPackLeased(ctx, leasedPackId);
        }
      }
    }
    await finishPartialRemoval(ctx);

    // Unowned data at the exact pack path is preserved, not successfully removed.
    if ((await verifyPackDirectory(ctx, packDirectory(ctx))) !== 'missing') {
      return ctx.publish({ status: 'failed', code: 'pack_invalid', retryable: false });
    }
    return ctx.publish({
      status: 'missing',
      packId: ctx.descriptor.packId,
      downloadBytes: ctx.descriptor.downloadBytes,
    });
  } catch (error) {
    const code = errorCode(error);
    const retryable = error instanceof GpuPackError ? error.retryable : true;
    return ctx.publish({ status: 'failed', code, retryable });
  } finally {
    if (lock) {
      await lock.release();
    }
  }
}
