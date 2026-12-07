// GPU pack installation: stage creation, asset download, verification, and atomic publication.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  finishPartialRemoval,
  pruneOldPackDirectories,
  recoverEmptyPackDirectory,
} from './gpu-pack-cleanup.js';
import {
  BOUNDED_TEMP_METADATA_BYTES,
  errorCode,
  GPU_PACK_MANIFEST_NAME,
  GpuPackError,
  SAFETY_MARGIN_BYTES,
  STAGE_MARKER_NAME,
  type GpuPackContext,
  type GpuPackState,
  type StageMarkerRecord,
} from './gpu-pack-contracts.js';
import {
  decompressAsset,
  downloadAssetRange,
  inspectExistingPartial,
} from './gpu-pack-download.js';
import { isPackLeased } from './gpu-pack-lease.js';
import { acquireMutationLock, type MutationLock } from './gpu-pack-lock.js';
import { manifestText } from './gpu-pack-records.js';
import {
  assertRegularDirectoryTarget,
  checkFreeDiskSpace,
  ensureRoot,
  hashFile,
  inspectManagerOwnedPackDirectory,
  inspectManagerOwnedStageDirectory,
  packDirectory,
  recoverAbandonedOwnedStages,
  removeOwnedPackDirectory,
  removeOwnedStageDirectory,
  verifyPackDirectory,
} from './gpu-pack-storage.js';

export async function performInstall(ctx: GpuPackContext): Promise<GpuPackState> {
  let stagePath: string | null = null;
  let lock: MutationLock | null = null;
  const controller = new AbortController();

  try {
    await ensureRoot(ctx);
    lock = await acquireMutationLock(ctx, 'install');
    await finishPartialRemoval(ctx);
    await recoverAbandonedOwnedStages(ctx.root);

    const existing = await verifyPackDirectory(ctx, packDirectory(ctx));
    if (existing === 'valid') {
      await pruneOldPackDirectories(ctx);
      return ctx.publish({ status: 'ready', packId: ctx.descriptor.packId, restartRequired: true });
    }

    const destination = packDirectory(ctx);
    if (existing === 'invalid') await recoverEmptyPackDirectory(ctx, destination, ctx.descriptor.packId);
    let destinationStats: fs.Stats | null = null;
    try {
      destinationStats = await fs.promises.lstat(destination);
    } catch {}

    if (destinationStats) {
      const ownedExisting = await inspectManagerOwnedPackDirectory(destination);
      if (!ownedExisting) {
        return ctx.publish({ status: 'failed', code: 'pack_invalid', retryable: true });
      }
      if (await isPackLeased(ctx, ctx.descriptor.packId)) {
        return ctx.publish({ status: 'failed', code: 'busy', retryable: true });
      }
    }

    stagePath = path.join(ctx.root, `.gpu-stage-${randomUUID()}`);
    await fs.promises.mkdir(stagePath, { mode: 0o700 });

    const marker: StageMarkerRecord = {
      schemaVersion: 1,
      stageId: path.basename(stagePath),
      packId: ctx.descriptor.packId,
      createdAt: Date.now(),
      manifest: JSON.parse(manifestText(ctx.descriptor)),
    };
    await fs.promises.writeFile(
      path.join(stagePath, STAGE_MARKER_NAME),
      `${JSON.stringify(marker)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );

    const partialDir = ctx.source ? stagePath : ctx.root;
    const partialInfos: { partPath: string; metaPath: string; verifiedBytes: number }[] = [];
    let remainingCompressedBytes = 0;

    for (const [index, asset] of ctx.descriptor.assets.entries()) {
      const info = await inspectExistingPartial(ctx, partialDir, asset, index);
      partialInfos.push(info);
      const remainingForAsset = Math.max(0, asset.compressedBytes - info.verifiedBytes);
      remainingCompressedBytes += remainingForAsset;
    }

    const stagedRaw = ctx.descriptor.assets.reduce((sum, a) => sum + a.bytes, 0);
    const totalSpaceRequired =
      remainingCompressedBytes + stagedRaw + BOUNDED_TEMP_METADATA_BYTES + SAFETY_MARGIN_BYTES;
    await checkFreeDiskSpace(ctx, totalSpaceRequired);

    let receivedBytes = 0;
    ctx.publish({
      status: 'downloading',
      packId: ctx.descriptor.packId,
      receivedBytes,
      totalBytes: ctx.descriptor.downloadBytes,
    });

    const compressedPaths: string[] = [];
    for (const [index, asset] of ctx.descriptor.assets.entries()) {
      const info = partialInfos[index]!;
      compressedPaths.push(info.partPath);

      if (info.verifiedBytes === asset.compressedBytes) {
        const full = await hashFile(info.partPath);
        if (full.bytes === asset.compressedBytes && full.sha256 === asset.compressedSha256) {
          receivedBytes += asset.compressedBytes;
          ctx.publish({
            status: 'downloading',
            packId: ctx.descriptor.packId,
            receivedBytes,
            totalBytes: ctx.descriptor.downloadBytes,
          });
          continue;
        }
      }

      const downloaded = await downloadAssetRange(
        ctx,
        asset,
        info.partPath,
        info.metaPath,
        index,
        info.verifiedBytes,
        controller,
        receivedBytes,
        (next) => {
          ctx.publish({
            status: 'downloading',
            packId: ctx.descriptor.packId,
            receivedBytes: next,
            totalBytes: ctx.descriptor.downloadBytes,
          });
        },
      );
      receivedBytes += downloaded;
    }

    ctx.publish({ status: 'validating', packId: ctx.descriptor.packId });

    for (const [index, asset] of ctx.descriptor.assets.entries()) {
      const compressedPath = compressedPaths[index];
      if (!compressedPath) throw new GpuPackError('storage_failed', 'Staged asset was not found');

      await checkFreeDiskSpace(ctx, asset.bytes + SAFETY_MARGIN_BYTES);

      await decompressAsset(
        compressedPath,
        path.join(stagePath, asset.fileName),
        asset,
      );

      if (partialDir === stagePath) {
        try {
          await fs.promises.unlink(compressedPath);
        } catch {}
        const metaPath = partialInfos[index]?.metaPath;
        if (metaPath) {
          try {
            await fs.promises.unlink(metaPath);
          } catch {}
        }
      }
    }

    await fs.promises.writeFile(
      path.join(stagePath, GPU_PACK_MANIFEST_NAME),
      manifestText(ctx.descriptor),
      {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      },
    );

    const staged = await verifyPackDirectory(ctx, stagePath, marker);
    if (staged !== 'valid') {
      throw new GpuPackError('integrity_failed', 'Staged GPU pack failed validation');
    }

    const existingAtPublish = await verifyPackDirectory(ctx, destination);
    if (existingAtPublish === 'valid') {
      await pruneOldPackDirectories(ctx);
      return ctx.publish({ status: 'ready', packId: ctx.descriptor.packId, restartRequired: true });
    }

    if (existingAtPublish === 'invalid') {
      const ownedAtPublish = await inspectManagerOwnedPackDirectory(destination);
      if (!ownedAtPublish) {
        throw new GpuPackError('pack_invalid', 'Existing directory at destination is not manager-owned', true);
      }
      if (await isPackLeased(ctx, ctx.descriptor.packId)) {
        throw new GpuPackError('busy', 'Pack is currently leased by active process', true);
      }
      await removeOwnedPackDirectory(destination, ownedAtPublish);
    }

    await fs.promises.unlink(path.join(stagePath, STAGE_MARKER_NAME));
    try {
      await fs.promises.rename(stagePath, destination);
    } catch (error) {
      // Restore this operation's ownership record without overwriting a
      // replacement marker. Unknown entries still block bounded cleanup.
      try {
        await ensureRoot(ctx);
        await assertRegularDirectoryTarget(stagePath);
        await fs.promises.writeFile(
          path.join(stagePath, STAGE_MARKER_NAME),
          `${JSON.stringify(marker)}\n`,
          { flag: 'wx', mode: 0o600 },
        );
      } catch {}
      const appeared = await verifyPackDirectory(ctx, destination);
      if (appeared === 'valid') {
        await pruneOldPackDirectories(ctx);
        return ctx.publish({ status: 'ready', packId: ctx.descriptor.packId, restartRequired: true });
      }
      throw error;
    }
    stagePath = null;

    const published = await verifyPackDirectory(ctx, destination);
    if (published !== 'valid') {
      throw new GpuPackError('integrity_failed', 'Published GPU pack failed validation');
    }

    // Cleanup compressed assets and metadata now that publication succeeded
    for (const info of partialInfos) {
      try {
        await fs.promises.unlink(info.partPath);
      } catch {}
      try {
        await fs.promises.unlink(info.metaPath);
      } catch {}
    }

    await pruneOldPackDirectories(ctx);
    return ctx.publish({ status: 'ready', packId: ctx.descriptor.packId, restartRequired: true });
  } catch (error) {
    const code = errorCode(error);
    const retryable = error instanceof GpuPackError ? error.retryable : true;
    return ctx.publish({ status: 'failed', code, retryable });
  } finally {
    controller.abort();
    if (stagePath) {
      try {
        const owned = await inspectManagerOwnedStageDirectory(stagePath);
        if (owned) {
          await removeOwnedStageDirectory(stagePath, owned);
        }
      } catch {}
    }
    if (lock) {
      await lock.release();
    }
  }
}
