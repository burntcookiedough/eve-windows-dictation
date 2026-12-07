// Focused unit tests for the extracted GPU pack lifecycle modules (#217 PR 2).
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import {
  finishPartialRemoval,
  hasPendingPartialRemoval,
  pruneOldPackDirectories,
  recoverEmptyPackDirectory,
  recoverPartialRemoval,
} from '../src/main/services/gpu-pack-cleanup';
import {
  createValidatedRuntime,
  GpuPackError,
  LOCK_FILE_NAME,
  LOCK_RECLAIM_NAME,
  PARTIAL_REMOVAL_NAME,
  type GpuPackAssetDescriptor,
  type GpuPackContext,
  type GpuPackDescriptor,
  type GpuPackState,
} from '../src/main/services/gpu-pack-contracts';
import {
  decompressAsset,
  inspectExistingPartial,
  writePartialMeta,
} from '../src/main/services/gpu-pack-download';
import { isPackLeased, openRuntimeLease } from '../src/main/services/gpu-pack-lease';
import { acquireMutationLock } from '../src/main/services/gpu-pack-lock';
import { manifestText, normalizeDescriptor } from '../src/main/services/gpu-pack-records';
import { performRemove, performRepair } from '../src/main/services/gpu-pack-repair-remove';
import {
  checkFreeDiskSpace,
  ensureRoot,
  packDirectory,
  verifyPackDirectory,
} from '../src/main/services/gpu-pack-storage';

const scratchRoots: string[] = [];

afterEach(async () => {
  await Promise.all(scratchRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

async function makeTempRoot(): Promise<string> {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'eve-gpu-mod-')));
  scratchRoots.push(scratch);
  const root = path.join(scratch, 'gpu-packs');
  await mkdir(root, { recursive: true });
  return root;
}

function makeFixture(suffix = '') {
  const rawFiles = [
    { fileName: 'cudart64_mod.dll', contents: Buffer.from(`cuda-module-test-${suffix}`) },
    { fileName: 'cudnn64_mod.dll', contents: Buffer.from(`cudnn-module-test-${suffix}`) },
  ];
  const compressed = rawFiles.map((f) => brotliCompressSync(f.contents));
  const assets = rawFiles.map((f, index) => ({
    url: `https://fixture.invalid/${f.fileName}.br`,
    compressedBytes: compressed[index]!.byteLength,
    compressedSha256: sha256(compressed[index]!),
    fileName: f.fileName,
    bytes: f.contents.byteLength,
    sha256: sha256(f.contents),
  })) as [GpuPackAssetDescriptor, GpuPackAssetDescriptor];

  const descriptorInput: GpuPackDescriptor = {
    schemaVersion: 1,
    ctranslate2BuildId: 'ctranslate2-4.6.3-test-mod',
    platform: 'win32-x64',
    assets,
  };
  const descriptor = normalizeDescriptor(descriptorInput)!;
  return { rawFiles, compressed, assets, descriptor };
}

function makeContext(
  root: string,
  descriptor = makeFixture().descriptor,
  overrides: Partial<GpuPackContext> = {},
): GpuPackContext {
  return {
    root,
    rootIsAbsolute: path.isAbsolute(root),
    partialRemovalMarker: path.join(root, PARTIAL_REMOVAL_NAME),
    descriptor,
    fetch: async () => {
      throw new Error('Unexpected fetch');
    },
    isProcessAlive: (pid) => pid === process.pid,
    publish: (next: GpuPackState) => ({ ...next }),
    ...overrides,
  };
}

describe('gpu-pack extracted modules', () => {
  test('lock module acquires, blocks live owner, reclaims dead owner, and respects reclaim guard', async () => {
    const root = await makeTempRoot();
    const deadPid = 999_991;
    const ctx = makeContext(root, makeFixture().descriptor, {
      isProcessAlive: (pid) => pid !== deadPid,
    });

    const lock = await acquireMutationLock(ctx, 'install');
    await expect(acquireMutationLock(ctx, 'repair')).rejects.toThrow(GpuPackError);
    await lock.release();

    // Dead owner lock is reclaimed when reclaim guard is free.
    const lockPath = path.join(root, LOCK_FILE_NAME);
    await writeFile(
      lockPath,
      `${JSON.stringify({ schemaVersion: 1, lockId: 'dead-1', pid: deadPid, createdAt: 1, operation: 'install' })}\n`,
    );
    const reclaimed = await acquireMutationLock(ctx, 'repair');
    const lockData = JSON.parse(await readFile(lockPath, 'utf8'));
    expect(lockData.pid).toBe(process.pid);
    expect(lockData.operation).toBe('repair');
    await reclaimed.release();

    // Occupied reclaim guard fails closed with busy and leaves guard intact.
    await writeFile(
      lockPath,
      `${JSON.stringify({ schemaVersion: 1, lockId: 'dead-2', pid: deadPid, createdAt: 1, operation: 'install' })}\n`,
    );
    const guardPath = path.join(root, LOCK_RECLAIM_NAME);
    await writeFile(guardPath, JSON.stringify({ pid: process.pid, createdAt: 1 }));
    await expect(acquireMutationLock(ctx, 'remove')).rejects.toMatchObject({ code: 'busy' });
    expect(JSON.parse(await readFile(guardPath, 'utf8')).pid).toBe(process.pid);
  });

  test('lease module expires dead leases, protects unbound/live leases, and serializes binds', async () => {
    const root = await makeTempRoot();
    const fixture = makeFixture();
    const deadPid = 999_992;
    const ctx = makeContext(root, fixture.descriptor, {
      isProcessAlive: (pid) => pid === process.pid,
    });

    // Dead app + bound dead server -> expired and unlinked.
    const expiredPath = path.join(root, `.gpu-lease-${fixture.descriptor.packId}-dead.json`);
    await writeFile(
      expiredPath,
      `${JSON.stringify({
        schemaVersion: 1,
        packId: fixture.descriptor.packId,
        leaseId: 'dead',
        pid: deadPid,
        serverPid: deadPid,
        serverPids: [deadPid],
        serverBound: true,
        createdAt: 1,
      })}\n`,
    );
    expect(await isPackLeased(ctx, fixture.descriptor.packId)).toBe(false);

    // Dead app with unbound wrapper lease fails closed (remains leased).
    const unboundPath = path.join(root, `.gpu-lease-${fixture.descriptor.packId}-unbound.json`);
    await writeFile(
      unboundPath,
      `${JSON.stringify({
        schemaVersion: 1,
        packId: fixture.descriptor.packId,
        leaseId: 'unbound',
        pid: deadPid,
        serverPid: 12345,
        serverPids: [12345],
        serverBound: false,
        createdAt: 1,
      })}\n`,
    );
    expect(await isPackLeased(ctx, fixture.descriptor.packId)).toBe(true);
    await rm(unboundPath);

    const runtime = createValidatedRuntime(
      packDirectory(ctx),
      fixture.descriptor.packId,
      fixture.descriptor.ctranslate2BuildId,
    );
    const lease = await openRuntimeLease(ctx, runtime);
    await lease.bindServerPid(4242, 'wrapper');
    expect(await isPackLeased(ctx, fixture.descriptor.packId)).toBe(true);
    await lease.release();
    await expect(lease.bindServerPid(4243)).rejects.toThrow('released');
    expect(await isPackLeased(ctx, fixture.descriptor.packId)).toBe(false);
  });

  test('storage module checks root, disk space, and exact pack manifest/files', async () => {
    const root = await makeTempRoot();
    const fixture = makeFixture();

    await expect(ensureRoot(makeContext('relative/gpu-packs', fixture.descriptor))).rejects.toMatchObject({
      code: 'storage_failed',
    });

    await expect(
      checkFreeDiskSpace(
        makeContext(root, fixture.descriptor, { getFreeDiskSpace: async () => 100 }),
        200,
      ),
    ).rejects.toMatchObject({ code: 'insufficient_space' });

    await expect(
      checkFreeDiskSpace(
        makeContext(root, fixture.descriptor, { getFreeDiskSpace: async () => null }),
        200,
      ),
    ).rejects.toMatchObject({ code: 'space_unknown' });

    const ctx = makeContext(root, fixture.descriptor);
    const dir = packDirectory(ctx);
    expect(await verifyPackDirectory(ctx, dir)).toBe('missing');

    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'gpu-pack.json'), manifestText(fixture.descriptor));
    for (const raw of fixture.rawFiles) {
      await writeFile(path.join(dir, raw.fileName), raw.contents);
    }
    expect(await verifyPackDirectory(ctx, dir)).toBe('valid');

    await writeFile(path.join(dir, 'extra.txt'), 'stray');
    expect(await verifyPackDirectory(ctx, dir)).toBe('invalid');
  });

  test('cleanup module recovers empty unleased slots, sweeps marked partials, and prunes prior packs', async () => {
    const root = await makeTempRoot();
    const oldFix = makeFixture('old');
    const currentFix = makeFixture('cur');
    const ctx = makeContext(root, currentFix.descriptor);

    const emptySlot = packDirectory(ctx, oldFix.descriptor.packId);
    await mkdir(emptySlot, { recursive: true });
    await recoverEmptyPackDirectory(ctx, emptySlot, oldFix.descriptor.packId);
    expect(await verifyPackDirectory(ctx, emptySlot)).toBe('missing');

    const asset = currentFix.assets[0]!;
    const partPath = path.join(root, '.gpu-partial-0.part');
    const metaPath = path.join(root, '.gpu-partial-0.meta');
    const partialBytes = currentFix.compressed[0]!.subarray(0, 4);
    await writeFile(partPath, partialBytes);
    await writePartialMeta(metaPath, asset, 0, partialBytes.byteLength, sha256(partialBytes), currentFix.descriptor);
    await writeFile(ctx.partialRemovalMarker, '');
    expect(await hasPendingPartialRemoval(ctx)).toBe(true);
    await recoverPartialRemoval(ctx);
    expect(await hasPendingPartialRemoval(ctx)).toBe(false);
    await expect(finishPartialRemoval(ctx)).resolves.toBeUndefined();

    // Two prior packs: pruneOldPackDirectories keeps only the newest validated prior pack.
    const oldest = makeFixture('oldest');
    const newer = makeFixture('newer');
    for (const [offset, fix] of [oldest, newer].entries()) {
      const dir = packDirectory(ctx, fix.descriptor.packId);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'gpu-pack.json'), manifestText(fix.descriptor));
      for (const raw of fix.rawFiles) {
        await writeFile(path.join(dir, raw.fileName), raw.contents);
      }
      const mtime = new Date((offset + 1) * 1_000_000);
      await utimes(dir, mtime, mtime);
    }
    await pruneOldPackDirectories(ctx);
    const remainingOldest = await verifyPackDirectory(
      makeContext(root, oldest.descriptor),
      packDirectory(ctx, oldest.descriptor.packId),
    );
    const remainingNewer = await verifyPackDirectory(
      makeContext(root, newer.descriptor),
      packDirectory(ctx, newer.descriptor.packId),
    );
    expect(remainingOldest).toBe('missing');
    expect(remainingNewer).toBe('valid');
  });

  test('download module inspects/truncates valid partials, avoids mismatched ones, and validates Brotli output', async () => {
    const root = await makeTempRoot();
    const fixture = makeFixture();
    const ctx = makeContext(root, fixture.descriptor);
    const asset = fixture.assets[0]!;
    const compressed = fixture.compressed[0]!;

    // Mismatched prefix leaves standard .gpu-partial-0.* untouched and picks a fresh -<id>.
    await writeFile(path.join(root, '.gpu-partial-0.part'), Buffer.from('corrupt-bytes'));
    await writePartialMeta(
      path.join(root, '.gpu-partial-0.meta'),
      asset,
      0,
      4,
      sha256(Buffer.from('good')),
      fixture.descriptor,
    );
    const fresh = await inspectExistingPartial(ctx, root, asset, 0);
    expect(fresh.verifiedBytes).toBe(0);
    expect(path.basename(fresh.partPath)).toMatch(/^\.gpu-partial-0-[a-z0-9]+\.part$/);
    expect(await readFile(path.join(root, '.gpu-partial-0.part'), 'utf8')).toBe('corrupt-bytes');

    // Valid prefix with trailing crash bytes truncates safely to verifiedBytes.
    const prefix = compressed.subarray(0, 6);
    await writeFile(fresh.partPath, Buffer.concat([prefix, Buffer.from('trailing')]));
    await writePartialMeta(fresh.metaPath, asset, 0, prefix.byteLength, sha256(prefix), fixture.descriptor);
    const resumed = await inspectExistingPartial(ctx, root, asset, 0);
    expect(resumed.verifiedBytes).toBe(prefix.byteLength);
    expect((await readFile(fresh.partPath)).byteLength).toBe(prefix.byteLength);

    // Decompression checks exact pinned size and sha256.
    const fullBr = path.join(root, 'asset.br');
    const outDll = path.join(root, asset.fileName);
    await writeFile(fullBr, compressed);
    await decompressAsset(fullBr, outDll, asset);
    expect(await readFile(outDll)).toEqual(fixture.rawFiles[0]!.contents);

    const wrongSizeAsset: GpuPackAssetDescriptor = { ...asset, bytes: asset.bytes - 1 };
    await expect(decompressAsset(fullBr, path.join(root, 'overflow.dll'), wrongSizeAsset)).rejects.toMatchObject({
      code: 'integrity_failed',
    });
  });

  test('repair-remove module preserves unowned pack directory and removes owned one', async () => {
    const root = await makeTempRoot();
    const fixture = makeFixture();
    const states: GpuPackState[] = [];
    const ctx = makeContext(root, fixture.descriptor, {
      publish: (next) => {
        const cloned = { ...next };
        states.push(cloned);
        return cloned;
      },
    });

    const dest = packDirectory(ctx);
    await mkdir(dest, { recursive: true });
    await writeFile(path.join(dest, 'user-owned.txt'), 'keep me');

    expect(await performRepair(ctx)).toEqual({ status: 'failed', code: 'pack_invalid', retryable: true });
    expect(await performRemove(ctx)).toEqual({ status: 'failed', code: 'pack_invalid', retryable: false });
    expect(await readFile(path.join(dest, 'user-owned.txt'), 'utf8')).toBe('keep me');
    expect(states.length).toBe(2);
  });
});
