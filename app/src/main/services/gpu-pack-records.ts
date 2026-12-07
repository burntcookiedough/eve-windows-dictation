// Canonical GPU pack records: descriptor, manifest, checkpoint and stage marker.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { GPU_PACK_V1_MANIFEST_APP_BUILD_ID } from '../../shared/constants.js';
import {
  GPU_PACK_SCHEMA_VERSION,
  isMissing,
  isRecord,
  MAX_COMPRESSED_ASSET_BYTES,
  MAX_DECOMPRESSED_ASSET_BYTES,
  MAX_METADATA_BYTES,
  type GpuPackAssetDescriptor,
  type GpuPackDescriptor,
  type NormalizedDescriptor,
  type PackManifest,
  type PartialMetadata,
  type StageMarkerRecord,
} from './gpu-pack-contracts.js';

export function isSafeIdentity(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

export function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

export function isBoundedByteCount(value: unknown, maximum: number): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= maximum;
}

export function isSafeDllName(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.dll$/i.test(value)) {
    return false;
  }

  const stem = value.slice(0, -4).toLowerCase();
  return !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(stem);
}

export function calculatePackId(
  value: Pick<PackManifest, 'appBuildId' | 'ctranslate2BuildId' | 'platform' | 'files'>,
): string {
  const packIdentity = {
    schemaVersion: GPU_PACK_SCHEMA_VERSION,
    appBuildId: value.appBuildId,
    ctranslate2BuildId: value.ctranslate2BuildId,
    platform: value.platform,
    files: value.files.map(({ fileName, bytes, sha256 }) => ({ fileName, bytes, sha256 })),
  };
  return createHash('sha256').update(JSON.stringify(packIdentity)).digest('hex');
}

export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export async function readBoundedUtf8File(
  filePath: string,
  { maxBytes = MAX_METADATA_BYTES, throwOnIoFailure = false }: { maxBytes?: number; throwOnIoFailure?: boolean } = {},
): Promise<string | null> {
  try {
    const stats = await fs.promises.lstat(filePath);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > maxBytes) {
      return null;
    }
    return await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    if (throwOnIoFailure && !(await isMissing(error))) throw error;
    return null;
  }
}

export function parseCanonicalPackManifest(contents: string): PackManifest | null {
  try {
    const value: unknown = JSON.parse(contents);
    if (
      !isRecord(value) ||
      !hasExactKeys(value, [
        'schemaVersion',
        'packId',
        'appBuildId',
        'ctranslate2BuildId',
        'platform',
        'files',
      ]) ||
      value.schemaVersion !== GPU_PACK_SCHEMA_VERSION ||
      !isSha256(value.packId) ||
      value.packId !== (value.packId as string).toLowerCase() ||
      !isSafeIdentity(value.appBuildId) ||
      !isSafeIdentity(value.ctranslate2BuildId) ||
      value.platform !== 'win32-x64' ||
      !Array.isArray(value.files) ||
      value.files.length !== 2
    ) {
      return null;
    }

    const files: PackManifest['files'][number][] = [];
    for (const candidate of value.files) {
      if (
        !isRecord(candidate) ||
        !hasExactKeys(candidate, ['fileName', 'bytes', 'sha256']) ||
        !isSafeDllName(candidate.fileName) ||
        !isBoundedByteCount(candidate.bytes, MAX_DECOMPRESSED_ASSET_BYTES) ||
        !isSha256(candidate.sha256) ||
        candidate.sha256 !== (candidate.sha256 as string).toLowerCase()
      ) {
        return null;
      }
      files.push({
        fileName: candidate.fileName as string,
        bytes: candidate.bytes as number,
        sha256: candidate.sha256 as string,
      });
    }

    const [first, second] = files;
    if (!first || !second || first.fileName.toLowerCase() === second.fileName.toLowerCase()) {
      return null;
    }

    const manifest: PackManifest = {
      schemaVersion: GPU_PACK_SCHEMA_VERSION,
      packId: value.packId,
      appBuildId: value.appBuildId,
      ctranslate2BuildId: value.ctranslate2BuildId,
      platform: 'win32-x64',
      files,
    };
    if (
      contents.trimEnd() !== JSON.stringify(manifest) ||
      manifest.packId !== calculatePackId(manifest)
    ) {
      return null;
    }
    return manifest;
  } catch {
    return null;
  }
}

export function parseCanonicalPartialMetadata(
  contents: string,
  descriptor?: NormalizedDescriptor | null,
  expectedAssetIndex?: number,
): PartialMetadata | null {
  try {
    const value = JSON.parse(contents);
    if (
      !isRecord(value) ||
      !hasExactKeys(value, [
        'schemaVersion',
        'packId',
        'appBuildId',
        'ctranslate2BuildId',
        'url',
        'assetIndex',
        'fileName',
        'compressedBytes',
        'compressedSha256',
        'verifiedBytes',
        'prefixSha256',
      ]) ||
      value.schemaVersion !== 1 ||
      !isSha256(value.packId) ||
      !isSafeIdentity(value.appBuildId) ||
      !isSafeIdentity(value.ctranslate2BuildId) ||
      typeof value.url !== 'string' ||
      !isSafeHttpsUrl(value.url) ||
      !Number.isInteger(value.assetIndex) ||
      (value.assetIndex as number) < 0 ||
      (value.assetIndex as number) > 1 ||
      !isSafeDllName(value.fileName) ||
      !isBoundedByteCount(value.compressedBytes, MAX_COMPRESSED_ASSET_BYTES) ||
      !isSha256(value.compressedSha256) ||
      typeof value.verifiedBytes !== 'number' ||
      !Number.isSafeInteger(value.verifiedBytes) ||
      value.verifiedBytes < 0 ||
      value.verifiedBytes > (value.compressedBytes as number) ||
      !isSha256(value.prefixSha256)
    ) {
      return null;
    }

    if (expectedAssetIndex !== undefined && value.assetIndex !== expectedAssetIndex) {
      return null;
    }

    if (descriptor) {
      if (
        value.packId !== descriptor.packId ||
        value.ctranslate2BuildId !== descriptor.ctranslate2BuildId
      ) {
        return null;
      }
      const asset = descriptor.assets[value.assetIndex as number];
      if (
        !asset ||
        value.url !== asset.url ||
        value.fileName !== asset.fileName ||
        value.compressedBytes !== asset.compressedBytes ||
        value.compressedSha256 !== asset.compressedSha256
      ) {
        return null;
      }
    }

    return value as unknown as PartialMetadata;
  } catch {
    return null;
  }
}

export function parseCanonicalStageMarker(contents: string): StageMarkerRecord | null {
  try {
    const value = JSON.parse(contents);
    if (
      !isRecord(value) ||
      !hasExactKeys(value, ['schemaVersion', 'stageId', 'packId', 'createdAt', 'manifest']) ||
      value.schemaVersion !== 1 ||
      typeof value.stageId !== 'string' ||
      !/^\.gpu-stage-[A-Za-z0-9_-]+$/.test(value.stageId) ||
      !isSha256(value.packId) ||
      !Number.isSafeInteger(value.createdAt)
    ) {
      return null;
    }
    const manifest = parseCanonicalPackManifest(JSON.stringify(value.manifest));
    if (!manifest || manifest.packId !== value.packId) return null;
    return { ...value, manifest } as unknown as StageMarkerRecord;
  } catch {
    return null;
  }
}

export function normalizeDescriptor(value: GpuPackDescriptor | null): NormalizedDescriptor | null {
  if (!isRecord(value) || value.schemaVersion !== GPU_PACK_SCHEMA_VERSION) return null;
  if (
    !isSafeIdentity(value.ctranslate2BuildId) ||
    value.platform !== 'win32-x64' ||
    !Array.isArray(value.assets) ||
    value.assets.length !== 2
  ) {
    return null;
  }

  const normalizedAssets: GpuPackAssetDescriptor[] = [];
  for (const candidate of value.assets) {
    if (!isRecord(candidate)) return null;
    if (
      typeof candidate.url !== 'string' ||
      !isSafeHttpsUrl(candidate.url) ||
      !isBoundedByteCount(candidate.compressedBytes, MAX_COMPRESSED_ASSET_BYTES) ||
      !isSha256(candidate.compressedSha256) ||
      !isSafeDllName(candidate.fileName) ||
      !isBoundedByteCount(candidate.bytes, MAX_DECOMPRESSED_ASSET_BYTES) ||
      !isSha256(candidate.sha256)
    ) {
      return null;
    }

    normalizedAssets.push({
      url: candidate.url,
      compressedBytes: candidate.compressedBytes,
      compressedSha256: candidate.compressedSha256.toLowerCase(),
      fileName: candidate.fileName,
      bytes: candidate.bytes,
      sha256: candidate.sha256.toLowerCase(),
    });
  }

  const [first, second] = normalizedAssets;
  if (!first || !second || first.fileName.toLowerCase() === second.fileName.toLowerCase()) {
    return null;
  }

  const files = [first, second].map(({ fileName, bytes, sha256 }) => ({
    fileName,
    bytes,
    sha256,
  }));
  const packId = calculatePackId({
    appBuildId: GPU_PACK_V1_MANIFEST_APP_BUILD_ID,
    ctranslate2BuildId: value.ctranslate2BuildId,
    platform: value.platform,
    files,
  });

  return {
    ctranslate2BuildId: value.ctranslate2BuildId,
    platform: value.platform,
    assets: [first, second],
    packId,
    downloadBytes: first.compressedBytes + second.compressedBytes,
  };
}

export function isSafeHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === 'ESRCH') {
      return false;
    }
    return true;
  }
}

export function manifestText(descriptor: NormalizedDescriptor): string {
  const manifest: PackManifest = {
    schemaVersion: GPU_PACK_SCHEMA_VERSION,
    packId: descriptor.packId,
    appBuildId: GPU_PACK_V1_MANIFEST_APP_BUILD_ID,
    ctranslate2BuildId: descriptor.ctranslate2BuildId,
    platform: descriptor.platform,
    files: descriptor.assets.map(({ fileName, bytes, sha256 }) => ({
      fileName,
      bytes,
      sha256,
    })),
  };
  return `${JSON.stringify(manifest)}\n`;
}
