// Coordinator facade for the GPU pack service: pinned trust root, state store, operation gate, and runtime handouts.
import path from 'node:path';
import { GPU_PACK_CTRANSLATE2_BUILD_ID } from '../../shared/constants.js';
import { recoverPartialRemoval } from './gpu-pack-cleanup.js';
import {
  cloneState,
  createValidatedRuntime,
  PARTIAL_REMOVAL_NAME,
  type GpuPackContext,
  type GpuPackDescriptor,
  type GpuPackManager,
  type GpuPackManagerOptions,
  type GpuPackState,
  type GpuPackUnavailableCode,
} from './gpu-pack-contracts.js';
import { performInstall } from './gpu-pack-install.js';
import { openRuntimeLease } from './gpu-pack-lease.js';
import { acquireMutationLock, type MutationLock } from './gpu-pack-lock.js';
import { defaultIsProcessAlive, normalizeDescriptor } from './gpu-pack-records.js';
import { performRemove, performRepair } from './gpu-pack-repair-remove.js';
import { ensureRoot, packDirectory, verifyPackDirectory } from './gpu-pack-storage.js';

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

  const ctx: GpuPackContext | null = unavailableCode
    ? null
    : {
        root,
        rootIsAbsolute,
        partialRemovalMarker,
        descriptor: descriptor!,
        source: options.source,
        fetch: fetchImpl,
        getFreeDiskSpace: options.getFreeDiskSpace,
        isProcessAlive,
        publish: setState,
      };

  const setVerifiedState = async (recover = true): Promise<GpuPackState> => {
    if (!ctx) return setState({ status: 'unavailable', code: unavailableCode! });
    if (activeOperation !== null) return cloneState(state);

    try {
      await ensureRoot(ctx);
      if (recover) await recoverPartialRemoval(ctx);
      const result = await verifyPackDirectory(ctx, packDirectory(ctx));
      if (result === 'valid') {
        return setState({ status: 'ready', packId: ctx.descriptor.packId, restartRequired: true });
      }
      if (result === 'invalid') {
        return setState({ status: 'failed', code: 'pack_invalid', retryable: true });
      }
      return setState({
        status: 'missing',
        packId: ctx.descriptor.packId,
        downloadBytes: ctx.descriptor.downloadBytes,
      });
    } catch {
      return setState({ status: 'failed', code: 'storage_failed', retryable: true });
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
      if (!ctx) {
        return Promise.resolve(setState({ status: 'unavailable', code: unavailableCode! }));
      }
      activeOperation = 'install';
      const attempt = performInstall(ctx).finally(() => {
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
      if (!ctx) {
        return Promise.resolve(setState({ status: 'unavailable', code: unavailableCode! }));
      }
      activeOperation = 'repair';
      const attempt = performRepair(ctx).finally(() => {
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
      if (!ctx) {
        return Promise.resolve(setState({ status: 'unavailable', code: unavailableCode! }));
      }
      activeOperation = 'remove';
      const attempt = performRemove(ctx).finally(() => {
        activeOperation = null;
        inFlightPromise = null;
      });
      inFlightPromise = attempt;
      return attempt;
    },
    async getValidatedRuntime() {
      if (!ctx) {
        setState({ status: 'unavailable', code: unavailableCode! });
        return null;
      }
      if (activeOperation !== null) {
        return null;
      }
      try {
        await ensureRoot(ctx);
        await recoverPartialRemoval(ctx);
        if ((await verifyPackDirectory(ctx, packDirectory(ctx))) !== 'valid') {
          await setVerifiedState(false);
          return null;
        }
        setState({ status: 'ready', packId: ctx.descriptor.packId, restartRequired: true });
        return createValidatedRuntime(
          packDirectory(ctx),
          ctx.descriptor.packId,
          ctx.descriptor.ctranslate2BuildId,
        );
      } catch {
        setState({ status: 'failed', code: 'storage_failed', retryable: true });
        return null;
      }
    },
    async acquireRuntime() {
      if (!ctx) {
        setState({ status: 'unavailable', code: unavailableCode! });
        return null;
      }
      if (activeOperation !== null) {
        return null;
      }

      let lock: MutationLock | null = null;
      try {
        await ensureRoot(ctx);
        try {
          lock = await acquireMutationLock(ctx, 'lease');
        } catch {
          return null;
        }

        if ((await verifyPackDirectory(ctx, packDirectory(ctx))) !== 'valid') {
          await setVerifiedState(false);
          return null;
        }
        setState({ status: 'ready', packId: ctx.descriptor.packId, restartRequired: true });

        const runtime = createValidatedRuntime(
          packDirectory(ctx),
          ctx.descriptor.packId,
          ctx.descriptor.ctranslate2BuildId,
        );
        return await openRuntimeLease(ctx, runtime);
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
