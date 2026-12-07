// Lifecycle contract for the GPU pack, observed only through createGpuPackManager
// so it holds however the service is split into modules (#217).
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import {
  createGpuPackManager,
  PINNED_GPU_PACK_DESCRIPTOR,
  type GpuPackAssetDescriptor,
  type GpuPackDescriptor,
  type GpuPackManager,
  type GpuPackManagerOptions,
  type GpuPackState,
} from '../src/main/services/gpu-pack-manager';
import { GPU_PACK_CTRANSLATE2_BUILD_ID } from '../src/shared/constants';

const identity = { ctranslate2BuildId: 'ctranslate2-4.6.3-test-wheel-a1b2', platform: 'win32-x64' } as const;
const manifestAppBuildId = '0.8.2-alpha.9';
const chunkBytes = 7;
const deadPid = 999_999;

const scratchRoots: string[] = [];
const pausedInstalls: { resume: () => void; installing: Promise<GpuPackState> }[] = [];

afterEach(async () => {
  // Drain any install a failed assertion left paused before deleting its root.
  await Promise.all(pausedInstalls.splice(0).map(({ resume, installing }) => (resume(), installing)));
  await Promise.all(scratchRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

async function temporaryRoot(): Promise<string> {
  // Hosted Windows runners report TEMP as an 8.3 short path.
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'eve-gpu-contract-')));
  scratchRoots.push(scratch);
  return path.join(scratch, 'gpu-packs');
}

/** A two-DLL pack streamed in small chunks, optionally pausing after the first one. */
function fixture({ pause = false, release = '' } = {}) {
  const files = [
    { fileName: 'cudart64_fixture.dll', contents: Buffer.from(`fixture CUDA runtime bytes${release}`) },
    { fileName: 'cudnn_ops64_fixture.dll', contents: Buffer.from('fixture cuDNN bytes') },
  ];
  const compressed = files.map(({ contents }) => brotliCompressSync(contents));
  const assets = files.map(({ fileName, contents }, index) => ({
    url: `https://fixture.invalid/${fileName}.br`,
    compressedBytes: compressed[index]!.byteLength,
    compressedSha256: sha256(compressed[index]!),
    fileName,
    bytes: contents.byteLength,
    sha256: sha256(contents),
  })) as [GpuPackAssetDescriptor, GpuPackAssetDescriptor];
  const descriptor: GpuPackDescriptor = {
    schemaVersion: 1,
    ctranslate2BuildId: identity.ctranslate2BuildId,
    platform: identity.platform,
    assets,
  };
  const paused = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const source = async (url: string) => {
    const index = assets.findIndex((asset) => asset.url === url);
    const packed = compressed[index]!;
    return (async function* () {
      for (let offset = 0; offset < packed.byteLength; offset += chunkBytes) {
        yield packed.subarray(offset, offset + chunkBytes);
        if (pause && index === 0 && offset === 0) {
          paused.resolve();
          await resumed.promise;
        }
      }
    })();
  };
  return {
    assets,
    descriptor,
    source,
    downloadBytes: assets[0].compressedBytes + assets[1].compressedBytes,
    paused: paused.promise,
    resume: () => resumed.resolve(),
  };
}

function managerFor(root: string, data = fixture(), seams: Partial<GpuPackManagerOptions> = {}) {
  return createGpuPackManager({
    root,
    descriptor: data.descriptor,
    identity,
    source: data.source,
    ...seams,
  });
}

/** Starts an install and returns once its download is paused. */
async function pausedInstall(manager: GpuPackManager, data: ReturnType<typeof fixture>) {
  const installing = manager.install();
  pausedInstalls.push({ resume: data.resume, installing });
  const ended = await Promise.race([data.paused, installing]);
  if (ended) throw new Error(`Install ended before pausing: ${JSON.stringify(ended)}`);
  return { installing };
}

async function installedPack(root: string, data = fixture()) {
  const manager = managerFor(root, data);
  const ready = await manager.install();
  if (ready.status !== 'ready') throw new Error('Fixture did not install');
  return { manager, packId: ready.packId, directory: path.join(root, `gpu-pack-${ready.packId}`) };
}

async function entriesStartingWith(directory: string, prefix: string): Promise<string[]> {
  return (await readdir(directory)).filter((name) => name.startsWith(prefix));
}

function foreignLock(): string {
  return `${JSON.stringify({
    schemaVersion: 1,
    lockId: 'another-eve-process',
    pid: process.pid,
    createdAt: 1,
    operation: 'install',
  })}\n`;
}

describe('GPU pack lifecycle contract', () => {
  test('progress only moves forward and listeners cannot alter the manager state', async () => {
    const root = await temporaryRoot();
    const data = fixture({ pause: true });
    const manager = managerFor(root, data);
    const seen: GpuPackState[] = [];
    manager.onStateChange((state) => {
      Object.assign(state, { status: 'tampered', receivedBytes: -1 });
    });
    manager.onStateChange((state) => seen.push(state));

    const { installing } = await pausedInstall(manager, data);
    expect(await manager.getState()).toMatchObject({ status: 'downloading', receivedBytes: chunkBytes });
    data.resume();
    expect((await installing).status).toBe('ready');

    const received = seen.flatMap((state) => (state.status === 'downloading' ? [state.receivedBytes] : []));
    expect(received).toEqual([...received].sort((a, b) => a - b));
    // The first chunk of each asset is reported between the forced start and end updates.
    expect(received).toContain(chunkBytes);
    expect(received).toContain(data.assets[0].compressedBytes + chunkBytes);
    expect(received.at(-1)).toBe(data.downloadBytes);
    expect(seen.map((state) => state.status).slice(received.length)).toEqual(['validating', 'ready']);
  });

  test('a throwing listener cannot stop an install or starve later listeners', async () => {
    const root = await temporaryRoot();
    const manager = managerFor(root);
    const seen: string[] = [];
    manager.onStateChange(() => {
      throw new Error('Synthetic listener failure');
    });
    manager.onStateChange((state) => seen.push(state.status));

    expect((await manager.install()).status).toBe('ready');
    expect([...new Set(seen)]).toEqual(['downloading', 'validating', 'ready']);
  });

  test('one operation recovers at most 16 abandoned stages', async () => {
    const root = await temporaryRoot();
    const { manager, packId, directory } = await installedPack(root);
    const manifest = JSON.parse(await readFile(path.join(directory, 'gpu-pack.json'), 'utf8'));
    for (let index = 0; index < 17; index += 1) {
      const stageId = `.gpu-stage-abandoned-${index}`;
      await mkdir(path.join(root, stageId));
      await writeFile(
        path.join(root, stageId, '.stage-marker.json'),
        `${JSON.stringify({ schemaVersion: 1, stageId, packId, createdAt: 1, manifest })}\n`,
      );
    }

    expect((await manager.install()).status).toBe('ready');
    expect(await entriesStartingWith(root, '.gpu-stage-')).toHaveLength(1);
  });

  test('a runtime lease records at most 16 server PIDs and stays unbound for a wrapper', async () => {
    const root = await temporaryRoot();
    const { manager } = await installedPack(root);
    const lease = (await manager.acquireRuntime())!;
    const [leaseName] = await entriesStartingWith(root, '.gpu-lease-');
    const record = async () => JSON.parse(await readFile(path.join(root, leaseName!), 'utf8'));
    const pids = Array.from({ length: 16 }, (_, index) => 1000 + index);

    await lease.bindServerPid(pids[0]!, 'wrapper');
    expect((await record()).serverBound).toBe(false);
    for (const pid of pids.slice(1)) await lease.bindServerPid(pid);
    await lease.bindServerPid(pids[0]!);
    expect((await record()).serverPids).toEqual(pids);
    await expect(lease.bindServerPid(2000)).rejects.toThrow('PID bound');
    expect((await record()).serverPids).toEqual(pids);
    await lease.release();
  });

  test('durable records keep their exact bytes and key order', async () => {
    const root = await temporaryRoot();
    const data = fixture({ pause: true });
    const manager = managerFor(root, data);
    const { installing } = await pausedInstall(manager, data);

    const [stageId] = await entriesStartingWith(root, '.gpu-stage-');
    const stage = path.join(root, stageId!);
    const lockText = await readFile(path.join(root, 'gpu-pack.lock'), 'utf8');
    const markerText = await readFile(path.join(stage, '.stage-marker.json'), 'utf8');
    const checkpointText = await readFile(path.join(stage, '.gpu-partial-0.meta'), 'utf8');
    data.resume();
    const ready = await installing;
    if (ready.status !== 'ready') throw new Error('Fixture did not install');
    const { packId } = ready;

    const manifest = {
      schemaVersion: 1,
      packId,
      appBuildId: manifestAppBuildId,
      ctranslate2BuildId: identity.ctranslate2BuildId,
      platform: identity.platform,
      files: data.assets.map(({ fileName, bytes, sha256 }) => ({ fileName, bytes, sha256 })),
    };
    expect(await readFile(path.join(root, `gpu-pack-${packId}`, 'gpu-pack.json'), 'utf8'))
      .toBe(`${JSON.stringify(manifest)}\n`);

    const { lockId, createdAt: lockedAt } = JSON.parse(lockText);
    expect(lockText).toBe(`${JSON.stringify({
      schemaVersion: 1, lockId, pid: process.pid, createdAt: lockedAt, operation: 'install',
    })}\n`);

    const { createdAt: stagedAt } = JSON.parse(markerText);
    expect(markerText).toBe(`${JSON.stringify({
      schemaVersion: 1, stageId, packId, createdAt: stagedAt, manifest,
    })}\n`);

    const [asset] = data.assets;
    expect(checkpointText).toBe(`${JSON.stringify({
      schemaVersion: 1,
      packId,
      appBuildId: manifestAppBuildId,
      ctranslate2BuildId: identity.ctranslate2BuildId,
      url: asset.url,
      assetIndex: 0,
      fileName: asset.fileName,
      compressedBytes: asset.compressedBytes,
      compressedSha256: asset.compressedSha256,
      verifiedBytes: 0,
      prefixSha256: sha256(Buffer.alloc(0)),
    })}\n`);

    const lease = (await manager.acquireRuntime())!;
    const [leaseName] = await entriesStartingWith(root, '.gpu-lease-');
    const leaseText = await readFile(path.join(root, leaseName!), 'utf8');
    const { leaseId, createdAt: leasedAt } = JSON.parse(leaseText);
    expect(leaseName).toBe(`.gpu-lease-${packId}-${leaseId}.json`);
    expect(leaseText).toBe(`${JSON.stringify({
      schemaVersion: 1, packId, leaseId, pid: process.pid,
      serverPid: null, serverPids: [], serverBound: false, createdAt: leasedAt,
    })}\n`);
    await lease.release();
  });

  test('the production descriptor keeps the published pack ID', async () => {
    const manager = createGpuPackManager({
      root: await temporaryRoot(),
      descriptor: PINNED_GPU_PACK_DESCRIPTOR,
      identity: { ctranslate2BuildId: GPU_PACK_CTRANSLATE2_BUILD_ID, platform: 'win32-x64' },
    });

    // A different ID would orphan the pack already installed on upgraded machines.
    expect(await manager.getState()).toEqual({
      status: 'missing',
      packId: 'a5a401379c13bdcbb4988ab7035da837ee18fb0b77a917740994313cd21293c6',
      downloadBytes: 494950029,
    });
  });

  test('an operation in progress blocks runtime handouts and other operations', async () => {
    const donor = await installedPack(await temporaryRoot());
    const root = await temporaryRoot();
    const data = fixture({ pause: true });
    const manager = managerFor(root, data);
    const { installing } = await pausedInstall(manager, data);

    // Give the gate something to refuse: a valid pack and no lock file.
    const destination = path.join(root, `gpu-pack-${donor.packId}`);
    await mkdir(destination);
    for (const name of await readdir(donor.directory)) {
      await writeFile(path.join(destination, name), await readFile(path.join(donor.directory, name)));
    }
    await rm(path.join(root, 'gpu-pack.lock'));

    expect(await manager.getValidatedRuntime()).toBeNull();
    expect(await manager.acquireRuntime()).toBeNull();
    expect(await entriesStartingWith(root, '.gpu-lease-')).toEqual([]);
    expect((await manager.getState()).status).toBe('downloading');
    expect(await manager.repair()).toMatchObject({ status: 'failed', code: 'busy' });
    expect(await manager.remove()).toMatchObject({ status: 'failed', code: 'busy' });

    data.resume();
    expect((await installing).status).toBe('ready');
  });

  test.each(['fresh', 'reclaimed'])('releasing a %s lock leaves another owner\'s lock alone', async (kind) => {
    const root = await temporaryRoot();
    const lockPath = path.join(root, 'gpu-pack.lock');
    if (kind === 'reclaimed') {
      await mkdir(root, { recursive: true });
      await writeFile(lockPath, `${JSON.stringify({
        schemaVersion: 1, lockId: 'dead-eve-process', pid: deadPid, createdAt: 1, operation: 'install',
      })}\n`);
    }
    const data = fixture({ pause: true });
    const manager = managerFor(root, data, { isProcessAlive: (pid) => pid !== deadPid });
    const { installing } = await pausedInstall(manager, data);

    await writeFile(lockPath, foreignLock());
    data.resume();

    expect((await installing).status).toBe('ready');
    expect(await readFile(lockPath, 'utf8')).toBe(foreignLock());
  });

  test('a missing or corrupt pack hands out no runtime so the server uses the CPU', async () => {
    const root = await temporaryRoot();
    const empty = managerFor(root);
    expect(await empty.getValidatedRuntime()).toBeNull();
    expect(await empty.acquireRuntime()).toBeNull();

    const { manager, directory } = await installedPack(root);
    await writeFile(path.join(directory, 'cudart64_fixture.dll'), 'corrupt');
    expect(await manager.getValidatedRuntime()).toBeNull();
    expect(await manager.acquireRuntime()).toBeNull();
    expect(await manager.getState()).toEqual({ status: 'failed', code: 'pack_invalid', retryable: true });
  });

  test('another process holding the lock means no lease and no failure state', async () => {
    const root = await temporaryRoot();
    const { manager } = await installedPack(root);
    await writeFile(path.join(root, 'gpu-pack.lock'), foreignLock());
    const seen: string[] = [];
    manager.onStateChange((state) => seen.push(state.status));

    expect(await manager.acquireRuntime()).toBeNull();
    expect(seen).not.toContain('failed');
    expect((await manager.getState()).status).toBe('ready');
  });

  test('an oversized lease record protects the pack even when its JSON is valid', async () => {
    const root = await temporaryRoot();
    const { packId, directory } = await installedPack(root);
    const manager = managerFor(root, fixture(), { isProcessAlive: () => false });
    const record = JSON.stringify({
      schemaVersion: 1, packId, leaseId: 'padded', pid: deadPid,
      serverPid: deadPid, serverPids: [deadPid], serverBound: true, createdAt: 1,
    });
    await writeFile(path.join(root, `.gpu-lease-${packId}-padded.json`), record + ' '.repeat(64 * 1024));

    expect(await manager.remove()).toMatchObject({ status: 'failed', code: 'busy' });
    expect(await readdir(directory)).toHaveLength(3);
  });

  test('removal leaves every file in a pack that gained an unknown one', async () => {
    const root = await temporaryRoot();
    const { manager, directory } = await installedPack(root);
    await writeFile(path.join(directory, 'user-notes.txt'), 'not ours');

    expect(await manager.remove()).toEqual({ status: 'failed', code: 'pack_invalid', retryable: false });
    expect(await readdir(directory)).toHaveLength(4);
  });

  test('retention keeps an older intact pack over a newer corrupt one', async () => {
    const root = await temporaryRoot();
    const intact = await installedPack(root, fixture({ release: 'A' }));
    const corrupt = await installedPack(root, fixture({ release: 'B' }));
    // Same size, different bytes: only a re-hash can tell.
    await writeFile(
      path.join(corrupt.directory, 'cudart64_fixture.dll'),
      Buffer.alloc('fixture CUDA runtime bytesB'.length),
    );
    await utimes(intact.directory, new Date(1_000_000), new Date(1_000_000));
    await utimes(corrupt.directory, new Date(2_000_000), new Date(2_000_000));

    const current = await installedPack(root, fixture({ release: 'C' }));

    expect((await entriesStartingWith(root, 'gpu-pack-')).sort())
      .toEqual([intact.directory, current.directory].map((directory) => path.basename(directory)).sort());
  });

  test('a full disk while staging reports insufficient space', async () => {
    const manager = managerFor(await temporaryRoot());
    const writeFileOnDisk = fs.promises.writeFile;
    const fullDisk = spyOn(fs.promises, 'writeFile').mockImplementation(async (target, data, options) => {
      if (String(target).endsWith('.stage-marker.json')) {
        throw Object.assign(new Error('Synthetic full disk'), { code: 'ENOSPC' });
      }
      return writeFileOnDisk(target, data, options);
    });
    try {
      expect(await manager.install()).toEqual({ status: 'failed', code: 'insufficient_space', retryable: true });
    } finally {
      fullDisk.mockRestore();
    }
  });
});
