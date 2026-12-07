// On-disk verification and ownership: hash files, and delete only what the manager owns.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  GPU_PACK_MANIFEST_NAME,
  GpuPackError,
  isMissing,
  isRecord,
  MAX_ABANDONED_STAGES_PER_OPERATION,
  MAX_METADATA_BYTES,
  STAGE_MARKER_NAME,
  type ExistingPackResult,
  type GpuPackContext,
  type ManagerOwnedPackDirectory,
  type StageMarkerRecord,
} from './gpu-pack-contracts.js';
import {
  manifestText,
  parseCanonicalPackManifest,
  parseCanonicalStageMarker,
  readBoundedUtf8File,
} from './gpu-pack-records.js';

export function toBuffer(chunk: Uint8Array): Buffer {
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

export function isStrictlyContainedInRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== '' &&
    !relative.startsWith('..') &&
    !path.isAbsolute(relative)
  );
}

export async function assertRegularDirectoryTarget(directory: string): Promise<void> {
  const requested = await fs.promises.lstat(directory, { bigint: true });
  if (!requested.isDirectory() || requested.isSymbolicLink()) {
    throw new GpuPackError('storage_failed', 'Unsafe directory target');
  }
  const resolvedPath = await fs.promises.realpath(directory);
  if (path.relative(resolvedPath, path.resolve(directory)) === '') return;
  // Windows short names may resolve to a different spelling of the same
  // directory. Compare full-width filesystem IDs, never just path text.
  const resolved = await fs.promises.lstat(resolvedPath, { bigint: true });
  if (!resolved.isDirectory() || resolved.isSymbolicLink() || requested.ino === 0n ||
      requested.dev !== resolved.dev || requested.ino !== resolved.ino) {
    throw new GpuPackError('storage_failed', 'Directory target identity changed');
  }
}

export async function inspectManagerOwnedPackDirectory(
  directory: string,
): Promise<ManagerOwnedPackDirectory | null> {
  try {
    const directoryStats = await fs.promises.lstat(directory);
    if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) return null;

    const manifestPath = path.join(directory, GPU_PACK_MANIFEST_NAME);
    const manifestContent = await readBoundedUtf8File(manifestPath);
    if (!manifestContent) return null;

    const manifest = parseCanonicalPackManifest(manifestContent);
    if (!manifest) return null;

    const expectedDirName = `gpu-pack-${manifest.packId}`;
    if (path.basename(directory) !== expectedDirName) return null;

    const entries = await fs.promises.readdir(directory);
    const expectedNames = [GPU_PACK_MANIFEST_NAME, ...manifest.files.map((file) => file.fileName)];
    if (
      entries.some((entry) => !expectedNames.includes(entry))
    ) {
      return null;
    }

    for (const entry of entries) {
      const fileStats = await fs.promises.lstat(path.join(directory, entry));
      if (!fileStats.isFile() || fileStats.isSymbolicLink()) return null;
    }

    return { directory, manifest, modifiedAt: directoryStats.mtimeMs };
  } catch {
    return null;
  }
}

export async function removeOwnedPackDirectory(
  packDir: string,
  owned: ManagerOwnedPackDirectory,
): Promise<void> {
    await assertRegularDirectoryTarget(packDir);
    const current = await inspectManagerOwnedPackDirectory(packDir);
    if (!current || current.manifest.packId !== owned.manifest.packId) throw new GpuPackError('storage_failed', 'Pack ownership changed');
    const files = [...owned.manifest.files.map((f) => f.fileName), GPU_PACK_MANIFEST_NAME];
    for (const file of files) {
      const fullPath = path.join(packDir, file);
      try {
        const stats = await fs.promises.lstat(fullPath);
        if (stats.isFile() && !stats.isSymbolicLink()) {
          await fs.promises.unlink(fullPath);
        }
      } catch (error) {
        if (!isRecord(error) || error.code !== 'ENOENT') throw error;
      }
    }
    await fs.promises.rmdir(packDir);
}

export async function inspectManagerOwnedStageDirectory(
  stageDir: string,
): Promise<{ directory: string; marker: StageMarkerRecord; entries: string[] } | null> {
  try {
    const dirStats = await fs.promises.lstat(stageDir);
    if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) return null;

    const markerPath = path.join(stageDir, STAGE_MARKER_NAME);
    const markerContent = await readBoundedUtf8File(markerPath);
    if (!markerContent) return null;

    const marker = parseCanonicalStageMarker(markerContent);
    if (!marker || marker.stageId !== path.basename(stageDir)) return null;

    const entries = await fs.promises.readdir(stageDir);
    for (const entry of entries) {
      const fullPath = path.join(stageDir, entry);
      const stats = await fs.promises.lstat(fullPath);
      if (!stats.isFile() || stats.isSymbolicLink()) return null;

      const allowedNames = [STAGE_MARKER_NAME, GPU_PACK_MANIFEST_NAME,
        ...marker.manifest.files.map((file) => file.fileName),
        ...[0, 1].flatMap((index) => [`.gpu-partial-${index}.part`, `.gpu-partial-${index}.meta`]),
      ];
      const isAllowed = allowedNames.includes(entry);

      if (!isAllowed) return null;
    }

    return { directory: stageDir, marker, entries };
  } catch {
    return null;
  }
}

export async function removeOwnedStageDirectory(
  stageDir: string,
  owned: { entries: string[] },
): Promise<void> {
    await assertRegularDirectoryTarget(stageDir);
    const current = await inspectManagerOwnedStageDirectory(stageDir);
    if (!current || JSON.stringify(current.entries) !== JSON.stringify(owned.entries)) throw new GpuPackError('storage_failed', 'Stage ownership changed');
    for (const entry of [...owned.entries.filter((entry) => entry !== STAGE_MARKER_NAME), STAGE_MARKER_NAME]) {
      const fullPath = path.join(stageDir, entry);
      try {
        const stats = await fs.promises.lstat(fullPath);
        if (stats.isFile() && !stats.isSymbolicLink()) {
          await fs.promises.unlink(fullPath);
        }
      } catch (error) {
        if (!isRecord(error) || error.code !== 'ENOENT') throw error;
      }
    }
    await fs.promises.rmdir(stageDir);
}

export async function recoverAbandonedOwnedStages(root: string, activeStagePath?: string): Promise<void> {
  try {
    let removed = 0;
    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !/^\.gpu-stage-/.test(entry.name)) {
        continue;
      }
      const stageDir = path.join(root, entry.name);
      if (activeStagePath && path.resolve(stageDir) === path.resolve(activeStagePath)) continue;
      if (!isStrictlyContainedInRoot(root, stageDir)) continue;

      const owned = await inspectManagerOwnedStageDirectory(stageDir);
      if (owned) {
        await removeOwnedStageDirectory(stageDir, owned);
        if (++removed >= MAX_ABANDONED_STAGES_PER_OPERATION) break;
      }
    }
  } catch {}
}

export async function isValidatedRetainedPack(pack: ManagerOwnedPackDirectory): Promise<boolean> {
  try {
    for (const file of pack.manifest.files) {
      const filePath = path.join(pack.directory, file.fileName);
      const stats = await fs.promises.lstat(filePath);
      if (!stats.isFile() || stats.isSymbolicLink() || stats.size !== file.bytes) return false;
      const actual = await hashFile(filePath);
      if (actual.bytes !== file.bytes || actual.sha256 !== file.sha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function hashFile(filePath: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    const buf = toBuffer(chunk);
    bytes += buf.byteLength;
    hash.update(buf);
  }
  return { bytes, sha256: hash.digest('hex') };
}

export async function hashFilePrefix(filePath: string, length: number): Promise<string> {
  const hash = createHash('sha256');
  if (length === 0) return hash.digest('hex');
  let read = 0;
  for await (const chunk of fs.createReadStream(filePath, { start: 0, end: length - 1 })) {
    const buf = toBuffer(chunk);
    const toTake = Math.min(buf.byteLength, length - read);
    if (toTake > 0) {
      hash.update(buf.subarray(0, toTake));
      read += toTake;
    }
    if (read >= length) break;
  }
  return hash.digest('hex');
}

export function packDirectory(
  ctx: Pick<GpuPackContext, 'root' | 'descriptor'>,
  id?: string,
): string {
  return path.join(ctx.root, `gpu-pack-${id ?? ctx.descriptor.packId}`);
}

export async function ensureRoot(
  ctx: Pick<GpuPackContext, 'root' | 'rootIsAbsolute'>,
): Promise<void> {
  if (!ctx.rootIsAbsolute) {
    throw new GpuPackError('storage_failed', 'GPU pack root must be absolute');
  }
  for (let ancestor = ctx.root; ; ancestor = path.dirname(ancestor)) {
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
  await fs.promises.mkdir(ctx.root, { recursive: true, mode: 0o700 });
  await assertRegularDirectoryTarget(ctx.root);
}

export async function checkFreeDiskSpace(
  ctx: Pick<GpuPackContext, 'root' | 'getFreeDiskSpace'>,
  neededBytes: number,
): Promise<void> {
  let freeBytes: number | null = null;
  if (ctx.getFreeDiskSpace) {
    try {
      freeBytes = await ctx.getFreeDiskSpace(ctx.root);
    } catch (error) {
      if (error instanceof GpuPackError) throw error;
      throw new GpuPackError('space_unknown', 'Could not determine available disk space', true);
    }
    if (freeBytes === null || !Number.isFinite(freeBytes) || freeBytes < 0) {
      throw new GpuPackError('space_unknown', 'Could not determine available disk space', true);
    }
  } else if (typeof fs.promises.statfs === 'function') {
    try {
      const stats = await fs.promises.statfs(ctx.root);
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
}

export async function verifyPackDirectory(
  ctx: Pick<GpuPackContext, 'descriptor'>,
  directory: string,
  stageMarker?: StageMarkerRecord,
): Promise<ExistingPackResult> {
  const targetDesc = ctx.descriptor;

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

    if (
      stageMarker &&
      (await readBoundedUtf8File(path.join(directory, STAGE_MARKER_NAME))) !== `${JSON.stringify(stageMarker)}\n`
    ) {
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
}
