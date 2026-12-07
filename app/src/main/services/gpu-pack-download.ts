// GPU pack download checkpoints.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { GPU_PACK_V1_MANIFEST_APP_BUILD_ID } from '../../shared/constants.js';
import type {
  GpuPackAssetDescriptor,
  NormalizedDescriptor,
  PartialMetadata,
} from './gpu-pack-contracts.js';

export async function writePartialMeta(
  metaPath: string,
  asset: GpuPackAssetDescriptor,
  index: number,
  verifiedBytes: number,
  prefixSha256: string,
  descriptor: NormalizedDescriptor,
): Promise<void> {
  const meta: PartialMetadata = {
    schemaVersion: 1,
    packId: descriptor.packId,
    appBuildId: GPU_PACK_V1_MANIFEST_APP_BUILD_ID,
    ctranslate2BuildId: descriptor.ctranslate2BuildId,
    url: asset.url,
    assetIndex: index,
    fileName: asset.fileName,
    compressedBytes: asset.compressedBytes,
    compressedSha256: asset.compressedSha256,
    verifiedBytes,
    prefixSha256,
  };
  const tmpPath = `${metaPath}.tmp-${randomUUID()}`;
  const handle = await fs.promises.open(tmpPath, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(meta)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.rename(tmpPath, metaPath);
}
