import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress } from 'node:zlib';
import { GPU_PACK_CTRANSLATE2_BUILD_ID } from '../../shared/constants.js';
import {
  BOUNDED_TEMP_METADATA_BYTES,
  CHECKPOINT_INTERVAL_BYTES,
  cloneState,
  createValidatedRuntime,
  DOWNLOAD_TIMEOUT_MS,
  errorCode,
  GPU_PACK_MANIFEST_NAME,
  GpuPackError,
  isMissing,
  isRecord,
  LOCK_FILE_NAME,
  LOCK_RECLAIM_NAME,
  MAX_DECOMPRESSED_ASSET_BYTES,
  MAX_METADATA_BYTES,
  MAX_PROGRESS_INTERVAL_MS,
  PARTIAL_REMOVAL_NAME,
  SAFETY_MARGIN_BYTES,
  STAGE_MARKER_NAME,
  type ExistingPackResult,
  type GpuPackAssetDescriptor,
  type GpuPackDescriptor,
  type GpuPackManager,
  type GpuPackManagerOptions,
  type GpuPackState,
  type GpuPackUnavailableCode,
  type ManagerOwnedPackDirectory,
  type MutationLockRecord,
  type RuntimeLeaseRecord,
  type StageMarkerRecord,
  type ValidatedGpuRuntime,
} from './gpu-pack-contracts.js';
import { writePartialMeta } from './gpu-pack-download.js';
import {
  defaultIsProcessAlive,
  manifestText,
  normalizeDescriptor,
  parseCanonicalPartialMetadata,
  readBoundedUtf8File,
} from './gpu-pack-records.js';
import {
  assertRegularDirectoryTarget,
  hashFile,
  hashFilePrefix,
  inspectManagerOwnedPackDirectory,
  inspectManagerOwnedStageDirectory,
  isStrictlyContainedInRoot,
  isValidatedRetainedPack,
  recoverAbandonedOwnedStages,
  removeOwnedPackDirectory,
  removeOwnedStageDirectory,
  toBuffer,
} from './gpu-pack-storage.js';

export type {
  GpuPackAssetDescriptor,
  GpuPackAssetSource,
  GpuPackDescriptor,
  GpuPackFailureCode,
  GpuPackFetchSeam,
  GpuPackIdentity,
  GpuPackManager,
  GpuPackManagerOptions,
  GpuPackState,
  GpuPackUnavailableCode,
  RuntimeLease,
  ValidatedGpuRuntime,
} from './gpu-pack-contracts.js';

/** The production trust root for the optional Windows x64 GPU pack. */
export const PINNED_GPU_PACK_DESCRIPTOR: GpuPackDescriptor = {
  schemaVersion: 1,
  ctranslate2BuildId:
    'ctranslate2-4.6.3-cp311-cp311-win_amd64-sha256:fa2f3dcda893a3f4dedeb32b5059e4085738934d93ea8dccdce4bbef2be5d3dc',
  platform: 'win32-x64',
  assets: [
    {
      url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/download/gpu-pack-v0.8.2-alpha.6-c19a9ccabb3051651e77d1fe2f3432bfdbf0bc679dadad51ed012e36a14fd6bf/cublas64_12.dll.br',
      compressedBytes: 68190827,
      compressedSha256: 'bf44b669968ee3e660579fb0a8e436b809e075f07d3b296b017f4ca559752528',
      fileName: 'cublas64_12.dll',
      bytes: 102518272,
      sha256: '90052a83efd1b57a8e3616a6590b335855f81b814a4f16eecb7b5bf6d1b1d4eb',
    },
    {
      url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/download/gpu-pack-v0.8.2-alpha.6-c19a9ccabb3051651e77d1fe2f3432bfdbf0bc679dadad51ed012e36a14fd6bf/cublasLt64_12.dll.br',
      compressedBytes: 426759202,
      compressedSha256: '6b73b5a5125812b4b0be61ce2dfa183baac6451097ebd07466c9d264e01a446d',
      fileName: 'cublasLt64_12.dll',
      bytes: 668669952,
      sha256: 'c3a05ea244c937314afec09f87b91f814c7e27977681f6c67eb51bb06ced3a4a',
    },
  ],
};

export function createAppGpuPackManager(root: string): GpuPackManager {
  return createGpuPackManager({
    descriptor: PINNED_GPU_PACK_DESCRIPTOR,
    root,
    identity: {
      ctranslate2BuildId: GPU_PACK_CTRANSLATE2_BUILD_ID,
      platform: `${process.platform}-${process.arch}`,
    },
  });
}

export function createGpuPackManager(options: GpuPackManagerOptions): GpuPackManager {
  const rootIsAbsolute = typeof options.root === 'string' && path.isAbsolute(options.root);
  const root = path.resolve(options.root);
  const partialRemovalMarker = path.join(root, PARTIAL_REMOVAL_NAME);
  const descriptor = normalizeDescriptor(options.descriptor);
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const listeners = new Set<(state: GpuPackState) => void>();

  let activeOperation: 'install' | 'repair' | 'remove' | null = null;
  let inFlightPromise: Promise<GpuPackState> | null = null;

  let unavailableCode: GpuPackUnavailableCode | null = null;
  if (options.descriptor === null) {
    unavailableCode = 'descriptor_missing';
  } else if (!descriptor) {
    unavailableCode = 'invalid_descriptor';
  } else if (
    options.identity.platform !== descriptor.platform ||
    options.identity.ctranslate2BuildId !== descriptor.ctranslate2BuildId
  ) {
    unavailableCode = 'incompatible_build';
  }

  const initialState: GpuPackState = unavailableCode
    ? { status: 'unavailable', code: unavailableCode }
    : {
        status: 'missing',
        packId: descriptor!.packId,
        downloadBytes: descriptor!.downloadBytes,
      };
  let state: GpuPackState = initialState;

  const setState = (next: GpuPackState): GpuPackState => {
    state = next;
    for (const listener of listeners) {
      try {
        listener(cloneState(next));
      } catch {
        // Observers cannot stop manager transitions
      }
    }
    return cloneState(next);
  };

  const packDirectory = (id?: string): string =>
    path.join(root, `gpu-pack-${id ?? descriptor!.packId}`);

  const ensureRoot = async (): Promise<void> => {
    if (!rootIsAbsolute) {
      throw new GpuPackError('storage_failed', 'GPU pack root must be absolute');
    }
    for (let ancestor = root; ; ancestor = path.dirname(ancestor)) {
      try {
        const ancestorStats = await fs.promises.lstat(ancestor);
        if (!ancestorStats.isDirectory() || ancestorStats.isSymbolicLink()) {
          throw new GpuPackError('storage_failed', 'GPU pack storage ancestry is unsafe');
        }
      } catch (error) {
        if (!isRecord(error) || error.code !== 'ENOENT') throw error;
      }
      if (path.dirname(ancestor) === ancestor) break;
    }
    await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
    await assertRegularDirectoryTarget(root);
  };

  const checkFreeDiskSpace = async (neededBytes: number): Promise<void> => {
    let freeBytes: number | null = null;
    if (options.getFreeDiskSpace) {
      try {
        freeBytes = await options.getFreeDiskSpace(root);
      } catch (error) {
        if (error instanceof GpuPackError) throw error;
        throw new GpuPackError('space_unknown', 'Could not determine available disk space', true);
      }
      if (freeBytes === null || !Number.isFinite(freeBytes) || freeBytes < 0) {
        throw new GpuPackError('space_unknown', 'Could not determine available disk space', true);
      }
    } else if (typeof fs.promises.statfs === 'function') {
      try {
        const stats = await fs.promises.statfs(root);
        const bavail = stats.bavail ?? stats.bfree;
        const bsize = stats.bsize;
        freeBytes = Number(bavail) * Number(bsize);
      } catch (error) {
        if (error instanceof GpuPackError) throw error;
        throw new GpuPackError('space_unknown', 'Could not determine available disk space', true);
      }
      if (freeBytes === null || !Number.isFinite(freeBytes) || freeBytes < 0) {
        throw new GpuPackError('space_unknown', 'Could not determine available disk space', true);
      }
    } else {
      throw new GpuPackError('space_unknown', 'Disk space probe is unavailable', true);
    }

    if (freeBytes < neededBytes) {
      throw new GpuPackError('insufficient_space', 'Insufficient disk space for GPU pack installation', true);
    }
  };

  const isPackLeased = async (targetPackId: string): Promise<boolean> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(root, { withFileTypes: true });
    } catch {
      // Fail closed: if root cannot be read, assume pack is leased to protect files
      return true;
    }

    for (const entry of entries) {
      const match = entry.name.match(/^\.gpu-lease-([a-f0-9]{64})-(.+)\.json$/);
      if (!match) continue;
      const entryPackId = match[1];
      if (entryPackId !== targetPackId) continue;
      if (!entry.isFile() || entry.isSymbolicLink()) return true;

      const leasePath = path.join(root, entry.name);
      try {
        const raw = await readBoundedUtf8File(leasePath);
        if (!raw) {
          // Fail closed on unreadable or oversized matching lease file
          return true;
        }
        const parsed = JSON.parse(raw);
        if (
          !isRecord(parsed) ||
          parsed.schemaVersion !== 1 ||
          Object.keys(parsed).some((key) => !['schemaVersion', 'packId', 'leaseId', 'pid', 'serverPid', 'serverPids', 'serverBound', 'createdAt'].includes(key)) ||
          (parsed.serverBound !== undefined && typeof parsed.serverBound !== 'boolean') ||
          parsed.packId !== entryPackId ||
          !Number.isSafeInteger(parsed.createdAt) || (parsed.createdAt as number) <= 0 ||
          !Number.isSafeInteger(parsed.pid) || (parsed.pid as number) <= 0 ||
          parsed.leaseId !== match[2] ||
          (parsed.serverPid !== null && (!Number.isSafeInteger(parsed.serverPid) || (parsed.serverPid as number) <= 0)) ||
          (parsed.serverPids !== undefined && (!Array.isArray(parsed.serverPids) ||
            parsed.serverPids.length > 16 || parsed.serverPids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)))
        ) {
          // Fail closed on malformed matching lease JSON
          return true;
        }

        const appAlive = isProcessAlive(parsed.pid as number);
        const serverPid = typeof parsed.serverPid === 'number' ? parsed.serverPid : null;
        const serverPids = Array.isArray(parsed.serverPids) ? parsed.serverPids as number[] : [];
        const serverAlive = (serverPid !== null && isProcessAlive(serverPid)) || serverPids.some(isProcessAlive);

        // An app can die between spawn and the first durable bind. Without a
        // recorded child identity, absence of a live server cannot be proven.
        if (appAlive || serverAlive || parsed.serverBound === false || (serverPid === null && serverPids.length === 0)) {
          return true;
        } else {
          // Both app and server confirmed dead -> expired lease
          try {
            await ensureRoot();
            if (await readBoundedUtf8File(leasePath) !== raw) return true;
            await fs.promises.unlink(leasePath);
          } catch {}
        }
      } catch {
        // Fail closed on any parse / file read error for matching lease
        return true;
      }
    }
    return false;
  };

  // A crash after manifest deletion can leave an empty slot. Never recurse
  // into an unverified directory or remove a slot protected by a live lease.
  const recoverEmptyPackDirectory = async (directory: string, packId: string): Promise<void> => {
    try {
      const stats = await fs.promises.lstat(directory);
      if (!stats.isDirectory() || stats.isSymbolicLink()) return;
      await assertRegularDirectoryTarget(directory);
      if ((await fs.promises.readdir(directory)).length !== 0) return;
      if (await isPackLeased(packId)) {
        throw new GpuPackError('busy', 'Pack is currently leased by active process', true);
      }
      await fs.promises.rmdir(directory);
    } catch (error) {
      if (!(await isMissing(error))) throw error;
    }
  };

  const acquireMutationLock = async (
    operation: 'install' | 'repair' | 'remove' | 'lease',
  ): Promise<{ release: () => Promise<void> }> => {
    const lockPath = path.join(root, LOCK_FILE_NAME);
    const reclaimLockPath = path.join(root, LOCK_RECLAIM_NAME);
    const lockId = randomUUID();
    const content: MutationLockRecord = {
      schemaVersion: 1,
      lockId,
      pid: process.pid,
      createdAt: Date.now(),
      operation,
    };
    const serialized = `${JSON.stringify(content)}\n`;

    const tryCreate = async (): Promise<boolean> => {
      try {
        await fs.promises.writeFile(lockPath, serialized, {
          encoding: 'utf8',
          flag: 'wx',
          mode: 0o600,
        });
        return true;
      } catch (error) {
        if (isRecord(error) && error.code === 'EEXIST') {
          return false;
        }
        throw error;
      }
    };

    if (await tryCreate()) {
      return {
        release: async () => {
          try {
            const currentRaw = await readBoundedUtf8File(lockPath);
            if (currentRaw) {
              const currentParsed = JSON.parse(currentRaw);
              if (isRecord(currentParsed) && currentParsed.lockId === lockId) {
                await fs.promises.unlink(lockPath);
              }
            }
          } catch {}
        },
      };
    }

    // Lock file exists: inspect for stale lock
    try {
      const raw = await readBoundedUtf8File(lockPath);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          isRecord(parsed) &&
          parsed.schemaVersion === 1 &&
          Number.isSafeInteger(parsed.pid) && (parsed.pid as number) > 0 &&
          typeof parsed.lockId === 'string'
        ) {
          if (!isProcessAlive(parsed.pid as number)) {
            // Reclaim lock serialization prevents races where one process unlinks another process's new lock
            let reclaimAcquired = false;
            try {
              await fs.promises.writeFile(
                reclaimLockPath,
                JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
                { encoding: 'utf8', flag: 'wx', mode: 0o600 },
              );
              reclaimAcquired = true;
            } catch (reclaimErr) {
              // Never unlink a competing recovery guard: two stale readers could
              // otherwise remove a newly acquired guard and both reclaim the lock.
              throw new GpuPackError('busy', 'GPU pack mutation lock reclamation in progress', true);
            }

            try {
              // Under reclaim lock: re-verify lockPath still contains the exact stale lockId
              const checkRaw = await readBoundedUtf8File(lockPath);
              if (checkRaw) {
                const checkParsed = JSON.parse(checkRaw);
                if (
                  isRecord(checkParsed) &&
                  checkParsed.lockId === parsed.lockId &&
                  !isProcessAlive(checkParsed.pid as number)
                ) {
                  await fs.promises.unlink(lockPath);
                  if (await tryCreate()) {
                    return {
                      release: async () => {
                        try {
                          const currentRaw = await readBoundedUtf8File(lockPath);
                          if (currentRaw) {
                            const currentParsed = JSON.parse(currentRaw);
                            if (isRecord(currentParsed) && currentParsed.lockId === lockId) {
                              await fs.promises.unlink(lockPath);
                            }
                          }
                        } catch {}
                      },
                    };
                  }
                }
              }
            } finally {
              if (reclaimAcquired) {
                try {
                  await fs.promises.unlink(reclaimLockPath);
                } catch {}
              }
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof GpuPackError) throw err;
    }

    throw new GpuPackError('busy', 'GPU pack mutation is in progress', true);
  };

  const hasPendingPartialRemoval = async (): Promise<boolean> => {
    try {
      const marker = await fs.promises.lstat(partialRemovalMarker);
      if (!marker.isFile() || marker.size !== 0 || marker.nlink !== 1) {
        throw new GpuPackError('storage_failed', 'Invalid GPU download removal marker', true);
      }
      return true;
    } catch (error) {
      if (await isMissing(error)) return false;
      throw error;
    }
  };

  // The mutation lock excludes concurrent downloads. Unmarked partials are
  // resumable downloads, so only an explicit Remove can authorize this sweep.
  const finishPartialRemoval = async (): Promise<void> => {
    if (!(await hasPendingPartialRemoval())) return;
    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      const match = /^(?:\.gpu-partial|asset)-([01])(?:-[a-zA-Z0-9_-]+)?\.meta$/.exec(entry.name);
      if (!entry.isFile() || !match) continue;
      const metaPath = path.join(root, entry.name);
      const raw = await readBoundedUtf8File(metaPath, { throwOnIoFailure: true });
      const meta = raw && parseCanonicalPartialMetadata(raw, undefined, Number(match[1]));
      if (!meta) continue;

      const partPath = metaPath.slice(0, -5) + '.part';
      const stats = await fs.promises.lstat(partPath).catch(async (error: unknown) => {
        if (!(await isMissing(error))) throw error;
        return null;
      });
      if (stats) {
        if (!stats.isFile() || stats.isSymbolicLink() || stats.size < meta.verifiedBytes ||
            stats.size > meta.compressedBytes || await hashFilePrefix(partPath, meta.verifiedBytes) !== meta.prefixSha256) continue;
        await fs.promises.unlink(partPath);
      }
      // A previous removal can delete the part before its metadata unlocks.
      await fs.promises.unlink(metaPath);
    }
    await fs.promises.unlink(partialRemovalMarker);
  };

  const recoverPartialRemoval = async (): Promise<void> => {
    if (!(await hasPendingPartialRemoval())) return;
    let lock: { release: () => Promise<void> } | undefined;
    try {
      lock = await acquireMutationLock('remove');
      await finishPartialRemoval();
    } catch (error) {
      if (!(error instanceof GpuPackError) || error.code !== 'busy') throw error;
    } finally {
      await lock?.release();
    }
  };

  const verifyPackDirectory = async (
    directory: string,
    stageMarker?: StageMarkerRecord,
  ): Promise<ExistingPackResult> => {
    const targetDesc = descriptor;
    if (!targetDesc) return 'invalid';

    let directoryStats: fs.Stats;
    try {
      directoryStats = await fs.promises.lstat(directory);
    } catch (error) {
      return (await isMissing(error)) ? 'missing' : 'invalid';
    }
    if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) return 'invalid';

    try {
      const entries = await fs.promises.readdir(directory);
      const expectedNames = [
        GPU_PACK_MANIFEST_NAME,
        ...targetDesc.assets.map((asset) => asset.fileName),
        ...(stageMarker ? [STAGE_MARKER_NAME] : []),
      ];
      if (
        entries.length !== expectedNames.length ||
        entries.some((entry) => !expectedNames.includes(entry))
      ) {
        return 'invalid';
      }

      if (stageMarker && await readBoundedUtf8File(path.join(directory, STAGE_MARKER_NAME)) !== `${JSON.stringify(stageMarker)}\n`) {
        return 'invalid';
      }

      const manifestPath = path.join(directory, GPU_PACK_MANIFEST_NAME);
      const manifestStats = await fs.promises.lstat(manifestPath);
      if (!manifestStats.isFile() || manifestStats.isSymbolicLink() || manifestStats.size > MAX_METADATA_BYTES) {
        return 'invalid';
      }
      const manifestContent = await fs.promises.readFile(manifestPath, 'utf8');
      if (manifestContent !== manifestText(targetDesc)) {
        return 'invalid';
      }

      for (const asset of targetDesc.assets) {
        const filePath = path.join(directory, asset.fileName);
        const stats = await fs.promises.lstat(filePath);
        if (!stats.isFile() || stats.isSymbolicLink() || stats.size !== asset.bytes) {
          return 'invalid';
        }
        const actual = await hashFile(filePath);
        if (actual.bytes !== asset.bytes || actual.sha256 !== asset.sha256) return 'invalid';
      }

      return 'valid';
    } catch {
      return 'invalid';
    }
  };

  const pruneOldPackDirectories = async (): Promise<void> => {
    try {
      const currentDirectoryName = path.basename(packDirectory());
      const entries = await fs.promises.readdir(root, { withFileTypes: true });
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

        const managed = await inspectManagerOwnedPackDirectory(path.join(root, entry.name));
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

        if (await isPackLeased(candidate.manifest.packId)) {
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
        if (!isStrictlyContainedInRoot(root, beforeRemove.directory)) {
          continue;
        }

        await removeOwnedPackDirectory(beforeRemove.directory, beforeRemove);
      }
    } catch {}
  };

  const setVerifiedState = async (recover = true): Promise<GpuPackState> => {
    if (unavailableCode) return setState({ status: 'unavailable', code: unavailableCode });
    if (activeOperation !== null) return cloneState(state);

    try {
      await ensureRoot();
      if (recover) await recoverPartialRemoval();
      const result = await verifyPackDirectory(packDirectory());
      if (result === 'valid') {
        return setState({ status: 'ready', packId: descriptor!.packId, restartRequired: true });
      }
      if (result === 'invalid') {
        return setState({ status: 'failed', code: 'pack_invalid', retryable: true });
      }
      return setState({
        status: 'missing',
        packId: descriptor!.packId,
        downloadBytes: descriptor!.downloadBytes,
      });
    } catch {
      return setState({ status: 'failed', code: 'storage_failed', retryable: true });
    }
  };

  const inspectExistingPartial = async (
    targetDir: string,
    asset: GpuPackAssetDescriptor,
    index: number,
  ): Promise<{ partPath: string; metaPath: string; verifiedBytes: number }> => {
    try {
      const entries = await fs.promises.readdir(targetDir);
      const candidateMetas: string[] = [];

      for (const entry of entries) {
        if (
          new RegExp(`^\\.gpu-partial-${index}(-[a-zA-Z0-9_-]+)?\\.meta$`).test(entry) ||
          new RegExp(`^asset-${index}(-[a-zA-Z0-9_-]+)?\\.meta$`).test(entry)
        ) {
          candidateMetas.push(entry);
        }
      }

      interface ValidCandidate {
        partPath: string;
        metaPath: string;
        verifiedBytes: number;
      }

      const validCandidates: ValidCandidate[] = [];

      for (const metaFileName of candidateMetas) {
        const metaPath = path.join(targetDir, metaFileName);
        const metaContent = await readBoundedUtf8File(metaPath);
        if (!metaContent) continue;

        const meta = parseCanonicalPartialMetadata(metaContent, descriptor, index);
        if (!meta) continue;

        const partFileName = metaFileName.slice(0, -5) + '.part';
        const partPath = path.join(targetDir, partFileName);

        try {
          const partStats = await fs.promises.lstat(partPath);
          if (!partStats.isFile() || partStats.isSymbolicLink() || partStats.size < meta.verifiedBytes) {
            continue;
          }

          const prefixHash = await hashFilePrefix(partPath, meta.verifiedBytes);
          if (prefixHash !== meta.prefixSha256) {
            // DO NOT truncate if prefix hash does not match! Leave untouched!
            continue;
          }

          validCandidates.push({
            partPath,
            metaPath,
            verifiedBytes: meta.verifiedBytes,
          });
        } catch {}
      }

      if (validCandidates.length > 0) {
        // Pick candidate with highest verifiedBytes
        validCandidates.sort((a, b) => b.verifiedBytes - a.verifiedBytes);
        const best = validCandidates[0]!;

        // Now that prefix is cryptographically verified to match, truncate part file if size > verifiedBytes
        const partStats = await fs.promises.lstat(best.partPath);
        if (partStats.size > best.verifiedBytes) {
          const handle = await fs.promises.open(best.partPath, 'r+');
          try {
            await handle.truncate(best.verifiedBytes);
            await handle.sync();
          } finally {
            await handle.close();
          }
        }

        return best;
      }
    } catch {}

    // No valid candidate found. Choose default canonical filenames.
    const standardPartName = `.gpu-partial-${index}.part`;
    const standardMetaName = `.gpu-partial-${index}.meta`;
    const standardPartPath = path.join(targetDir, standardPartName);
    const standardMetaPath = path.join(targetDir, standardMetaName);

    let standardPartExists = false;
    let standardMetaExists = false;
    try {
      await fs.promises.lstat(standardPartPath);
      standardPartExists = true;
    } catch {}
    try {
      await fs.promises.lstat(standardMetaPath);
      standardMetaExists = true;
    } catch {}

    if (!standardPartExists && !standardMetaExists) {
      return {
        partPath: standardPartPath,
        metaPath: standardMetaPath,
        verifiedBytes: 0,
      };
    }

    // Standard path occupied by unowned or malformed file. Pick fresh alternative.
    const freshId = randomUUID().slice(0, 8);
    return {
      partPath: path.join(targetDir, `.gpu-partial-${index}-${freshId}.part`),
      metaPath: path.join(targetDir, `.gpu-partial-${index}-${freshId}.meta`),
      verifiedBytes: 0,
    };
  };

  const downloadAssetRange = async (
    asset: GpuPackAssetDescriptor,
    partPath: string,
    metaPath: string,
    index: number,
    initialVerifiedBytes: number,
    controller: AbortController,
    receivedBefore: number,
    onProgress: (received: number, force?: boolean) => void,
  ): Promise<number> => {
    let verifiedBytes = initialVerifiedBytes;
    let idleTimeout: ReturnType<typeof setTimeout> | null = null;
    let fileHandle: fs.promises.FileHandle | null = null;
    let response: Response | null = null;
    let writeOffset = verifiedBytes;
    let lastProgressAt = 0;
    let lastCheckpointOffset = verifiedBytes;
    let isResumed = false;
    const overallTimer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);

    const resetIdleTimeout = () => {
      if (idleTimeout) clearTimeout(idleTimeout);
      idleTimeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    };

    try {
      resetIdleTimeout();

      if (initialVerifiedBytes === 0) {
        const existingMetaText = await readBoundedUtf8File(metaPath);
        const existingMeta = existingMetaText
          ? parseCanonicalPartialMetadata(existingMetaText, descriptor, index) : null;
        if (!existingMeta || existingMeta.verifiedBytes !== 0) {
          const initialFile = await fs.promises.open(partPath, 'wx', 0o600);
          await initialFile.close();
        }
        await writePartialMeta(metaPath, asset, index, 0, createHash('sha256').digest('hex'), descriptor!);
      }

      let stream: AsyncIterable<Uint8Array>;
      if (options.source) {
        stream = await options.source(asset.url, controller.signal);
        if (verifiedBytes > 0) {
          verifiedBytes = 0;
          writeOffset = 0;
        }
      } else {
        const headers: Record<string, string> = {
          'accept-encoding': 'identity',
        };
        if (verifiedBytes > 0) {
          headers['Range'] = `bytes=${verifiedBytes}-${asset.compressedBytes - 1}`;
        }

        try {
          response = await fetchImpl(asset.url, {
            signal: controller.signal,
            headers,
          });
        } catch (err) {
          if (err instanceof GpuPackError) throw err;
          throw new GpuPackError('download_failed', 'Network request failed: ' + String(err));
        }

        resetIdleTimeout();

        const encoding = response.headers.get('content-encoding');
        if (encoding && encoding.toLowerCase() !== 'identity') {
          throw new GpuPackError('download_failed', `Unexpected content-encoding: ${encoding}`);
        }

        const contentLengthHeader = response.headers.get('content-length');
        let contentLength: number | null = null;
        if (contentLengthHeader !== null) {
          const parsed = /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : NaN;
          if (!Number.isSafeInteger(parsed) || parsed < 0) {
            throw new GpuPackError('download_failed', 'Malformed Content-Length header');
          }
          contentLength = parsed;
        }

        if (verifiedBytes > 0 && response.status === 416) {
          // Safe 416 retry: request full file from 0
          if (response.body && !response.body.locked) {
            try { await response.body.cancel(); } catch {}
          }
          verifiedBytes = 0;
          writeOffset = 0;
          const handle = await fs.promises.open(partPath, 'w');
          await handle.close();

          try {
            response = await fetchImpl(asset.url, {
              signal: controller.signal,
              headers: { 'accept-encoding': 'identity' },
            });
          } catch (err) {
            if (err instanceof GpuPackError) throw err;
            throw new GpuPackError('download_failed', 'Network request failed: ' + String(err));
          }

          resetIdleTimeout();
          if (response.status !== 200) {
            throw new GpuPackError('download_failed', `Download retry failed with HTTP ${response.status}`);
          }
          const retryEncoding = response.headers.get('content-encoding');
          if (retryEncoding && retryEncoding.toLowerCase() !== 'identity') {
            throw new GpuPackError('download_failed', `Unexpected content-encoding: ${retryEncoding}`);
          }
          const retryLengthHeader = response.headers.get('content-length');
          if (retryLengthHeader !== null) {
            const parsed = /^\d+$/.test(retryLengthHeader) ? Number(retryLengthHeader) : NaN;
            if (parsed !== asset.compressedBytes) {
              throw new GpuPackError('download_failed', 'Content-Length does not match compressed asset size');
            }
          }
          isResumed = false;
        } else if (verifiedBytes > 0 && response.status === 200) {
          // Safe restart from 0
          if (contentLength !== null && contentLength !== asset.compressedBytes) {
            throw new GpuPackError('download_failed', 'Content-Length does not match compressed asset size');
          }
          verifiedBytes = 0;
          writeOffset = 0;
          const handle = await fs.promises.open(partPath, 'w');
          await handle.close();
          isResumed = false;
        } else if (verifiedBytes > 0 && response.status === 206) {
          const contentRange = response.headers.get('content-range') ?? '';
          const match = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
          if (!match) {
            throw new GpuPackError('download_failed', 'Malformed Content-Range header from server');
          }
          const rangeStart = parseInt(match[1]!, 10);
          const rangeEnd = parseInt(match[2]!, 10);
          const rangeTotal = parseInt(match[3]!, 10);
          if (
            rangeStart !== verifiedBytes ||
            rangeEnd !== asset.compressedBytes - 1 ||
            rangeTotal !== asset.compressedBytes
          ) {
            throw new GpuPackError('download_failed', 'Strict Content-Range bounds mismatch');
          }
          if (contentLength !== null && contentLength !== asset.compressedBytes - verifiedBytes) {
            throw new GpuPackError('download_failed', 'Content-Length does not match remaining asset size');
          }
          isResumed = true;
        } else if (verifiedBytes === 0) {
          if (response.status === 200) {
            if (contentLength !== null && contentLength !== asset.compressedBytes) {
              throw new GpuPackError('download_failed', 'Content-Length does not match compressed asset size');
            }
            isResumed = false;
          } else if (response.status === 206) {
            const contentRange = response.headers.get('content-range') ?? '';
            const match = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
            if (!match) {
              throw new GpuPackError('download_failed', 'Malformed Content-Range header from server');
            }
            const rangeStart = parseInt(match[1]!, 10);
            const rangeEnd = parseInt(match[2]!, 10);
            const rangeTotal = parseInt(match[3]!, 10);
            if (
              rangeStart !== 0 ||
              rangeEnd !== asset.compressedBytes - 1 ||
              rangeTotal !== asset.compressedBytes
            ) {
              throw new GpuPackError('download_failed', 'Strict Content-Range bounds mismatch');
            }
            if (contentLength !== null && contentLength !== asset.compressedBytes) {
              throw new GpuPackError('download_failed', 'Content-Length does not match compressed asset size');
            }
            isResumed = false;
          } else {
            throw new GpuPackError('download_failed', `Download failed with HTTP ${response.status}`);
          }
        } else {
          throw new GpuPackError('download_failed', `Download failed with HTTP ${response.status}`);
        }

        if (!response.body) {
          throw new GpuPackError('download_failed', 'Response body was empty');
        }

        stream = Readable.fromWeb(response.body as any) as Readable & AsyncIterable<Uint8Array>;
      }

      await checkFreeDiskSpace(asset.compressedBytes - verifiedBytes + BOUNDED_TEMP_METADATA_BYTES + SAFETY_MARGIN_BYTES);
      fileHandle = await fs.promises.open(
        partPath,
        verifiedBytes > 0 && isResumed ? 'a' : 'r+',
        0o600,
      );
      if (verifiedBytes === 0) await fileHandle.truncate(0);
      onProgress(receivedBefore + writeOffset, true);

      // Running prefix hash from offset 0
      const runningHash = createHash('sha256');
      if (verifiedBytes > 0 && isResumed) {
        for await (const chunk of fs.createReadStream(partPath, { start: 0, end: verifiedBytes - 1 })) {
          runningHash.update(toBuffer(chunk));
        }
      }

      for await (const chunk of stream) {
        const buf = toBuffer(chunk);
        if (writeOffset + buf.byteLength > asset.compressedBytes) {
          throw new GpuPackError('integrity_failed', 'Compressed GPU asset exceeded its pinned size');
        }

        let written = 0;
        while (written < buf.byteLength) {
          try {
            const res = await fileHandle.write(buf, written, buf.byteLength - written);
            if (res.bytesWritten <= 0) throw new GpuPackError('storage_failed', 'Download write made no progress');
            written += res.bytesWritten;
          } catch (err) {
            if (isRecord(err) && err.code === 'ENOSPC') {
              throw new GpuPackError('insufficient_space', 'Disk space exhausted during download', true);
            }
            throw err;
          }
        }

        runningHash.update(buf);
        writeOffset += buf.byteLength;
        resetIdleTimeout();

        if (writeOffset - lastCheckpointOffset >= CHECKPOINT_INTERVAL_BYTES) {
          await fileHandle.sync();
          const prefixSha256 = runningHash.copy().digest('hex');
          await writePartialMeta(metaPath, asset, index, writeOffset, prefixSha256, descriptor!);
          lastCheckpointOffset = writeOffset;
        }

        const now = Date.now();
        if (now - lastProgressAt >= MAX_PROGRESS_INTERVAL_MS) {
          lastProgressAt = now;
          onProgress(receivedBefore + writeOffset);
        }
      }

      await fileHandle.sync();
      await fileHandle.close();
      fileHandle = null;

      if (writeOffset !== asset.compressedBytes) {
        const currentHash = runningHash.copy().digest('hex');
        await writePartialMeta(metaPath, asset, index, writeOffset, currentHash, descriptor!);
        throw new GpuPackError('download_failed', 'Download ended prematurely');
      }

      const finalHash = runningHash.digest('hex');
      if (finalHash !== asset.compressedSha256) {
        // This operation created/verified these owned paths. A corrupt complete
        // transfer is not a resumable checkpoint and must retry from zero.
        writeOffset = 0;
        await ensureRoot();
        await fs.promises.unlink(partPath);
        await fs.promises.unlink(metaPath);
        throw new GpuPackError('integrity_failed', 'Compressed GPU asset failed pinned integrity checks');
      }

      // Checkpoint complete metadata and retain it
      await writePartialMeta(metaPath, asset, index, asset.compressedBytes, finalHash, descriptor!);
      onProgress(receivedBefore + writeOffset, true);
      return writeOffset;
    } catch (error) {
      if (fileHandle) {
        try {
          await fileHandle.sync();
          await fileHandle.close();
        } catch {}
        fileHandle = null;
      }

      if (writeOffset > 0 && writeOffset < asset.compressedBytes) {
        try {
          const currentHash = await hashFilePrefix(partPath, writeOffset);
          await writePartialMeta(metaPath, asset, index, writeOffset, currentHash, descriptor!);
        } catch {}
      }

      if (error instanceof GpuPackError) throw error;
      if (isRecord(error) && error.code === 'ENOSPC') {
        throw new GpuPackError('insufficient_space', 'Disk space exhausted during download', true);
      }
      throw new GpuPackError('download_failed', 'GPU asset download failed: ' + String(error));
    } finally {
      clearTimeout(overallTimer);
      if (idleTimeout) {
        clearTimeout(idleTimeout);
        idleTimeout = null;
      }
      if (response?.body && !response.body.locked) {
        try {
          await response.body.cancel();
        } catch {}
      }
      if (fileHandle) {
        try {
          await fileHandle.sync();
          await fileHandle.close();
        } catch {}
        fileHandle = null;
      }
    }
  };

  const decompressAsset = async (sourcePath: string, outputPath: string, asset: GpuPackAssetDescriptor) => {
    let bytes = 0;
    const hash = createHash('sha256');
    const verifier = new Transform({
      transform(chunk: Buffer | Uint8Array, _encoding, callback) {
        const data = toBuffer(chunk);
        const next = bytes + data.byteLength;
        if (next > asset.bytes || next > MAX_DECOMPRESSED_ASSET_BYTES) {
          callback(new GpuPackError('integrity_failed', 'Decompressed GPU asset exceeded its pinned size'));
          return;
        }
        bytes = next;
        hash.update(data);
        callback(null, data);
      },
    });

    try {
      await pipeline(
        fs.createReadStream(sourcePath),
        createBrotliDecompress(),
        verifier,
        fs.createWriteStream(outputPath, { flags: 'wx', mode: 0o600 }),
      );
    } catch (error) {
      if (error instanceof GpuPackError) throw error;
      if (isRecord(error) && error.code === 'ENOSPC') {
        throw new GpuPackError('insufficient_space', 'Disk space exhausted during decompression', true);
      }
      throw new GpuPackError('integrity_failed', 'Brotli GPU asset could not be validated');
    }

    if (bytes !== asset.bytes || hash.digest('hex') !== asset.sha256) {
      throw new GpuPackError('integrity_failed', 'Decompressed GPU asset failed pinned integrity checks');
    }
  };

  const performInstall = async (): Promise<GpuPackState> => {
    if (unavailableCode) return setState({ status: 'unavailable', code: unavailableCode });

    let stagePath: string | null = null;
    let lock: { release: () => Promise<void> } | null = null;
    const controller = new AbortController();

    try {
      await ensureRoot();
      lock = await acquireMutationLock('install');
      await finishPartialRemoval();
      await recoverAbandonedOwnedStages(root);

      const existing = await verifyPackDirectory(packDirectory());
      if (existing === 'valid') {
        await pruneOldPackDirectories();
        return setState({ status: 'ready', packId: descriptor!.packId, restartRequired: true });
      }

      const destination = packDirectory();
      if (existing === 'invalid') await recoverEmptyPackDirectory(destination, descriptor!.packId);
      let destinationStats: fs.Stats | null = null;
      try {
        destinationStats = await fs.promises.lstat(destination);
      } catch {}

      if (destinationStats) {
        const ownedExisting = await inspectManagerOwnedPackDirectory(destination);
        if (!ownedExisting) {
          return setState({ status: 'failed', code: 'pack_invalid', retryable: true });
        }
        if (await isPackLeased(descriptor!.packId)) {
          return setState({ status: 'failed', code: 'busy', retryable: true });
        }
      }

      stagePath = path.join(root, `.gpu-stage-${randomUUID()}`);
      await fs.promises.mkdir(stagePath, { mode: 0o700 });

      const marker: StageMarkerRecord = {
        schemaVersion: 1,
        stageId: path.basename(stagePath),
        packId: descriptor!.packId,
        createdAt: Date.now(),
        manifest: JSON.parse(manifestText(descriptor!)),
      };
      await fs.promises.writeFile(
        path.join(stagePath, STAGE_MARKER_NAME),
        `${JSON.stringify(marker)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );

      const partialDir = options.source ? stagePath : root;
      const partialInfos: { partPath: string; metaPath: string; verifiedBytes: number }[] = [];
      let remainingCompressedBytes = 0;

      for (const [index, asset] of descriptor!.assets.entries()) {
        const info = await inspectExistingPartial(partialDir, asset, index);
        partialInfos.push(info);
        const remainingForAsset = Math.max(0, asset.compressedBytes - info.verifiedBytes);
        remainingCompressedBytes += remainingForAsset;
      }

      const stagedRaw = descriptor!.assets.reduce((sum, a) => sum + a.bytes, 0);
      const totalSpaceRequired =
        remainingCompressedBytes + stagedRaw + BOUNDED_TEMP_METADATA_BYTES + SAFETY_MARGIN_BYTES;
      await checkFreeDiskSpace(totalSpaceRequired);

      let receivedBytes = 0;
      setState({
        status: 'downloading',
        packId: descriptor!.packId,
        receivedBytes,
        totalBytes: descriptor!.downloadBytes,
      });

      const compressedPaths: string[] = [];
      for (const [index, asset] of descriptor!.assets.entries()) {
        const info = partialInfos[index]!;
        compressedPaths.push(info.partPath);

        if (info.verifiedBytes === asset.compressedBytes) {
          const full = await hashFile(info.partPath);
          if (full.bytes === asset.compressedBytes && full.sha256 === asset.compressedSha256) {
            receivedBytes += asset.compressedBytes;
            setState({
              status: 'downloading',
              packId: descriptor!.packId,
              receivedBytes,
              totalBytes: descriptor!.downloadBytes,
            });
            continue;
          }
        }

        const downloaded = await downloadAssetRange(
          asset,
          info.partPath,
          info.metaPath,
          index,
          info.verifiedBytes,
          controller,
          receivedBytes,
          (next, force = false) => {
            if (force || next === 0) {
              setState({
                status: 'downloading',
                packId: descriptor!.packId,
                receivedBytes: next,
                totalBytes: descriptor!.downloadBytes,
              });
            } else {
              state = {
                status: 'downloading',
                packId: descriptor!.packId,
                receivedBytes: next,
                totalBytes: descriptor!.downloadBytes,
              };
              for (const listener of listeners) {
                try {
                  listener(cloneState(state));
                } catch {}
              }
            }
          },
        );
        receivedBytes += downloaded; }

      setState({ status: 'validating', packId: descriptor!.packId });

      for (const [index, asset] of descriptor!.assets.entries()) {
        const compressedPath = compressedPaths[index];
        if (!compressedPath) throw new GpuPackError('storage_failed', 'Staged asset was not found');

        await checkFreeDiskSpace(asset.bytes + SAFETY_MARGIN_BYTES);

        await decompressAsset(
          compressedPath,
          path.join(stagePath, asset.fileName),
          asset,
        );

        if (partialDir === stagePath) {
          try { await fs.promises.unlink(compressedPath); } catch {}
          const metaPath = partialInfos[index]?.metaPath;
          if (metaPath) {
            try { await fs.promises.unlink(metaPath); } catch {}
          }
        }
      }

      await fs.promises.writeFile(
        path.join(stagePath, GPU_PACK_MANIFEST_NAME),
        manifestText(descriptor!),
        {
          encoding: 'utf8',
          flag: 'wx',
          mode: 0o600,
        },
      );

      const staged = await verifyPackDirectory(stagePath, marker);
      if (staged !== 'valid') {
        throw new GpuPackError('integrity_failed', 'Staged GPU pack failed validation');
      }

      const existingAtPublish = await verifyPackDirectory(destination);
      if (existingAtPublish === 'valid') {
        await pruneOldPackDirectories();
        return setState({ status: 'ready', packId: descriptor!.packId, restartRequired: true });
      }

      if (existingAtPublish === 'invalid') {
        const ownedAtPublish = await inspectManagerOwnedPackDirectory(destination);
        if (!ownedAtPublish) {
          throw new GpuPackError('pack_invalid', 'Existing directory at destination is not manager-owned', true);
        }
        if (await isPackLeased(descriptor!.packId)) {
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
          await ensureRoot();
          await assertRegularDirectoryTarget(stagePath);
          await fs.promises.writeFile(path.join(stagePath, STAGE_MARKER_NAME), `${JSON.stringify(marker)}\n`,
            { flag: 'wx', mode: 0o600 });
        } catch {}
        const appeared = await verifyPackDirectory(destination);
        if (appeared === 'valid') {
          await pruneOldPackDirectories();
          return setState({ status: 'ready', packId: descriptor!.packId, restartRequired: true });
        }
        throw error;
      }
      stagePath = null;

      const published = await verifyPackDirectory(destination);
      if (published !== 'valid') {
        throw new GpuPackError('integrity_failed', 'Published GPU pack failed validation');
      }

      // Cleanup compressed assets and metadata now that publication succeeded
      for (const info of partialInfos) {
        try { await fs.promises.unlink(info.partPath); } catch {}
        try { await fs.promises.unlink(info.metaPath); } catch {}
      }

      await pruneOldPackDirectories();
      return setState({ status: 'ready', packId: descriptor!.packId, restartRequired: true });
    } catch (error) {
      const code = errorCode(error);
      const retryable = error instanceof GpuPackError ? error.retryable : true;
      return setState({ status: 'failed', code, retryable });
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
  };

  const performRepair = async (): Promise<GpuPackState> => {
    if (unavailableCode) return setState({ status: 'unavailable', code: unavailableCode });

    let lock: { release: () => Promise<void> } | null = null;
    try {
      await ensureRoot();
      lock = await acquireMutationLock('repair');
      await finishPartialRemoval();
      await recoverAbandonedOwnedStages(root);

      const destination = packDirectory();
      const existing = await verifyPackDirectory(destination);
      if (existing === 'valid') {
        return setState({ status: 'ready', packId: descriptor!.packId, restartRequired: true });
      }

      if (await isPackLeased(descriptor!.packId)) {
        return setState({ status: 'failed', code: 'busy', retryable: true });
      }

      if (existing === 'invalid') await recoverEmptyPackDirectory(destination, descriptor!.packId);
      let destStats: fs.Stats | null = null;
      try {
        destStats = await fs.promises.lstat(destination);
      } catch {}

      if (destStats) {
        const owned = await inspectManagerOwnedPackDirectory(destination);
        if (!owned) {
          return setState({ status: 'failed', code: 'pack_invalid', retryable: true });
        }
      }

      await lock.release();
      lock = null;

      return await performInstall();
    } catch (error) {
      const code = errorCode(error);
      const retryable = error instanceof GpuPackError ? error.retryable : true;
      return setState({ status: 'failed', code, retryable });
    } finally {
      if (lock) {
        await lock.release();
      }
    }
  };

  const performRemove = async (): Promise<GpuPackState> => {
    if (unavailableCode) return setState({ status: 'unavailable', code: unavailableCode });

    let lock: { release: () => Promise<void> } | null = null;
    try {
      await ensureRoot();
      lock = await acquireMutationLock('remove');

      if (await isPackLeased(descriptor!.packId)) {
        return setState({ status: 'failed', code: 'busy', retryable: true });
      }

      const entries = await fs.promises.readdir(root, { withFileTypes: true });
      // Removal is all-or-deferred when any identified component pack is in use.
      for (const entry of entries) {
        if (/^gpu-pack-[a-f0-9]{64}$/.test(entry.name) &&
            await isPackLeased(entry.name.slice('gpu-pack-'.length))) {
          return setState({ status: 'failed', code: 'busy', retryable: true });
        }
      }
      if (!(await hasPendingPartialRemoval())) {
        await fs.promises.writeFile(partialRemovalMarker, '', { flag: 'wx', mode: 0o600 });
      }
      for (const entry of entries) {
        const fullPath = path.join(root, entry.name);
        if (!isStrictlyContainedInRoot(root, fullPath) || entry.isSymbolicLink()) continue;

        if (entry.isDirectory()) {
          // 1. Pack directories: gpu-pack-<sha256>
          if (/^gpu-pack-[a-f0-9]{64}$/.test(entry.name)) {
            const packId = entry.name.slice('gpu-pack-'.length);
            if (!(await isPackLeased(packId))) {
              const inspected = await inspectManagerOwnedPackDirectory(fullPath);
              if (inspected) {
                await removeOwnedPackDirectory(fullPath, inspected);
              } else {
                await recoverEmptyPackDirectory(fullPath, packId);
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
            await isPackLeased(leasedPackId);
          }
        }
      }
      await finishPartialRemoval();

      // Unowned data at the exact pack path is preserved, not successfully removed.
      if (await verifyPackDirectory(packDirectory()) !== 'missing') {
        return setState({ status: 'failed', code: 'pack_invalid', retryable: false });
      }
      return setState({
        status: 'missing',
        packId: descriptor!.packId,
        downloadBytes: descriptor!.downloadBytes,
      });
    } catch (error) {
      const code = errorCode(error);
      const retryable = error instanceof GpuPackError ? error.retryable : true;
      return setState({ status: 'failed', code, retryable });
    } finally {
      if (lock) {
        await lock.release();
      }
    }
  };

  return {
    getState: () => setVerifiedState(),
    onStateChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    install() {
      if (inFlightPromise) {
        if (activeOperation === 'install') return inFlightPromise;
        return Promise.resolve({ status: 'failed', code: 'busy', retryable: true });
      }
      activeOperation = 'install';
      const attempt = performInstall().finally(() => {
        activeOperation = null;
        inFlightPromise = null;
      });
      inFlightPromise = attempt;
      return attempt;
    },
    repair() {
      if (inFlightPromise) {
        return Promise.resolve({ status: 'failed', code: 'busy', retryable: true });
      }
      activeOperation = 'repair';
      const attempt = performRepair().finally(() => {
        activeOperation = null;
        inFlightPromise = null;
      });
      inFlightPromise = attempt;
      return attempt;
    },
    remove() {
      if (inFlightPromise) {
        return Promise.resolve({ status: 'failed', code: 'busy', retryable: true });
      }
      activeOperation = 'remove';
      const attempt = performRemove().finally(() => {
        activeOperation = null;
        inFlightPromise = null;
      });
      inFlightPromise = attempt;
      return attempt;
    },
    async getValidatedRuntime() {
      if (unavailableCode) {
        setState({ status: 'unavailable', code: unavailableCode });
        return null;
      }
      if (activeOperation !== null) {
        return null;
      }
      try {
        await ensureRoot();
        await recoverPartialRemoval();
        if ((await verifyPackDirectory(packDirectory())) !== 'valid') {
          await setVerifiedState(false);
          return null;
        }
        setState({ status: 'ready', packId: descriptor!.packId, restartRequired: true });
        return createValidatedRuntime(packDirectory(), descriptor!.packId, descriptor!.ctranslate2BuildId);
      } catch {
        setState({ status: 'failed', code: 'storage_failed', retryable: true });
        return null;
      }
    },
    async acquireRuntime() {
      if (unavailableCode) {
        setState({ status: 'unavailable', code: unavailableCode });
        return null;
      }
      if (activeOperation !== null) {
        return null;
      }

      let lock: { release: () => Promise<void> } | null = null;
      try {
        await ensureRoot();
        try {
          lock = await acquireMutationLock('lease');
        } catch {
          return null;
        }

        if ((await verifyPackDirectory(packDirectory())) !== 'valid') {
          await setVerifiedState(false);
          return null;
        }
        setState({ status: 'ready', packId: descriptor!.packId, restartRequired: true });

        const leaseId = randomUUID();
        const leaseFileName = `.gpu-lease-${descriptor!.packId}-${leaseId}.json`;
        const leasePath = path.join(root, leaseFileName);
        const leaseData: RuntimeLeaseRecord = {
          schemaVersion: 1,
          packId: descriptor!.packId,
          leaseId,
          pid: process.pid,
          serverPid: null,
          serverPids: [],
          serverBound: false,
          createdAt: Date.now(),
        };

        await fs.promises.writeFile(leasePath, `${JSON.stringify(leaseData)}\n`, {
          encoding: 'utf8',
          flag: 'wx',
          mode: 0o600,
        });

        const runtime: ValidatedGpuRuntime =
          createValidatedRuntime(packDirectory(), descriptor!.packId, descriptor!.ctranslate2BuildId);

        let released = false;
        let leaseWrites: Promise<void> = Promise.resolve();

        return {
          runtime,
          async bindServerPid(serverPid: number, role: 'wrapper' | 'server' = 'server'): Promise<void> {
            if (released) throw new Error('Runtime lease has been released');
            if (!Number.isSafeInteger(serverPid) || serverPid <= 0) {
              throw new Error('Invalid server PID');
            }
            const write = leaseWrites.then(async () => {
              await ensureRoot();
              if (!leaseData.serverPids.includes(serverPid)) {
                if (leaseData.serverPids.length >= 16) throw new Error('Runtime lease PID bound exceeded');
                leaseData.serverPids.push(serverPid);
              }
              leaseData.serverPid = serverPid;
              if (role === 'server') leaseData.serverBound = true;
              const tmpPath = path.join(root, `${leaseFileName}.tmp-${randomUUID()}`);
              await fs.promises.writeFile(tmpPath, `${JSON.stringify(leaseData)}\n`, {
                encoding: 'utf8', flag: 'wx', mode: 0o600,
              });
              await fs.promises.rename(tmpPath, leasePath);
            });
            leaseWrites = write.catch(() => {});
            await write;
          },
          async release(): Promise<void> {
            released = true;
            await leaseWrites;
            try {
              await ensureRoot();
              const raw = await readBoundedUtf8File(leasePath, { throwOnIoFailure: true });
              if (!raw) return;
              const record = JSON.parse(raw);
              if (!isRecord(record) || record.packId !== leaseData.packId ||
                  record.leaseId !== leaseData.leaseId || record.pid !== leaseData.pid) return;
              await fs.promises.unlink(leasePath);
            } catch (error) {
              // An absent or replaced record cannot be released by this owner.
              if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
          },
        };
      } catch {
        setState({ status: 'failed', code: 'storage_failed', retryable: true });
        return null;
      } finally {
        if (lock) {
          await lock.release();
        }
      }
    },
  };
}
