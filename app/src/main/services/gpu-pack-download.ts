// GPU pack download: checkpoints, resume inspection, HTTP Range fetch, and Brotli verification.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress } from 'node:zlib';
import { GPU_PACK_V1_MANIFEST_APP_BUILD_ID } from '../../shared/constants.js';
import {
  BOUNDED_TEMP_METADATA_BYTES,
  CHECKPOINT_INTERVAL_BYTES,
  DOWNLOAD_TIMEOUT_MS,
  GpuPackError,
  isRecord,
  MAX_DECOMPRESSED_ASSET_BYTES,
  MAX_PROGRESS_INTERVAL_MS,
  SAFETY_MARGIN_BYTES,
  type GpuPackAssetDescriptor,
  type GpuPackContext,
  type NormalizedDescriptor,
  type PartialMetadata,
} from './gpu-pack-contracts.js';
import { parseCanonicalPartialMetadata, readBoundedUtf8File } from './gpu-pack-records.js';
import {
  checkFreeDiskSpace,
  ensureRoot,
  hashFilePrefix,
  toBuffer,
} from './gpu-pack-storage.js';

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

export async function inspectExistingPartial(
  ctx: Pick<GpuPackContext, 'descriptor'>,
  targetDir: string,
  _asset: GpuPackAssetDescriptor,
  index: number,
): Promise<{ partPath: string; metaPath: string; verifiedBytes: number }> {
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

      const meta = parseCanonicalPartialMetadata(metaContent, ctx.descriptor, index);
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
}

export async function downloadAssetRange(
  ctx: Pick<
    GpuPackContext,
    'root' | 'rootIsAbsolute' | 'descriptor' | 'source' | 'fetch' | 'getFreeDiskSpace'
  >,
  asset: GpuPackAssetDescriptor,
  partPath: string,
  metaPath: string,
  index: number,
  initialVerifiedBytes: number,
  controller: AbortController,
  receivedBefore: number,
  onProgress: (received: number, force?: boolean) => void,
): Promise<number> {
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
        ? parseCanonicalPartialMetadata(existingMetaText, ctx.descriptor, index)
        : null;
      if (!existingMeta || existingMeta.verifiedBytes !== 0) {
        const initialFile = await fs.promises.open(partPath, 'wx', 0o600);
        await initialFile.close();
      }
      await writePartialMeta(metaPath, asset, index, 0, createHash('sha256').digest('hex'), ctx.descriptor);
    }

    let stream: AsyncIterable<Uint8Array>;
    if (ctx.source) {
      stream = await ctx.source(asset.url, controller.signal);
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
        response = await ctx.fetch(asset.url, {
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
          try {
            await response.body.cancel();
          } catch {}
        }
        verifiedBytes = 0;
        writeOffset = 0;
        const handle = await fs.promises.open(partPath, 'w');
        await handle.close();

        try {
          response = await ctx.fetch(asset.url, {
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

    await checkFreeDiskSpace(
      ctx,
      asset.compressedBytes - verifiedBytes + BOUNDED_TEMP_METADATA_BYTES + SAFETY_MARGIN_BYTES,
    );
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
        await writePartialMeta(metaPath, asset, index, writeOffset, prefixSha256, ctx.descriptor);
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
      await writePartialMeta(metaPath, asset, index, writeOffset, currentHash, ctx.descriptor);
      throw new GpuPackError('download_failed', 'Download ended prematurely');
    }

    const finalHash = runningHash.digest('hex');
    if (finalHash !== asset.compressedSha256) {
      // This operation created/verified these owned paths. A corrupt complete
      // transfer is not a resumable checkpoint and must retry from zero.
      writeOffset = 0;
      await ensureRoot(ctx);
      await fs.promises.unlink(partPath);
      await fs.promises.unlink(metaPath);
      throw new GpuPackError('integrity_failed', 'Compressed GPU asset failed pinned integrity checks');
    }

    // Checkpoint complete metadata and retain it
    await writePartialMeta(metaPath, asset, index, asset.compressedBytes, finalHash, ctx.descriptor);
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
        await writePartialMeta(metaPath, asset, index, writeOffset, currentHash, ctx.descriptor);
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
}

export async function decompressAsset(
  sourcePath: string,
  outputPath: string,
  asset: GpuPackAssetDescriptor,
): Promise<void> {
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
}
