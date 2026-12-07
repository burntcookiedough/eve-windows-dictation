// GPU pack vocabulary: public and record types, limits, file names and errors.
// Every gpu-pack module may import this one; it imports none of them.

export const GPU_PACK_SCHEMA_VERSION = 1;
export const GPU_PACK_MANIFEST_NAME = 'gpu-pack.json';
export const STAGE_MARKER_NAME = '.stage-marker.json';
export const LOCK_FILE_NAME = 'gpu-pack.lock';
export const LOCK_RECLAIM_NAME = 'gpu-pack.lock.reclaim';
export const PARTIAL_REMOVAL_NAME = '.gpu-partial-removal';
export const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
export const MAX_COMPRESSED_ASSET_BYTES = 1024 * 1024 * 1024;
export const MAX_DECOMPRESSED_ASSET_BYTES = 1024 * 1024 * 1024;
export const MAX_PROGRESS_INTERVAL_MS = 100;
export const CHECKPOINT_INTERVAL_BYTES = 512 * 1024;
export const BOUNDED_TEMP_METADATA_BYTES = 10 * 1024 * 1024;
export const SAFETY_MARGIN_BYTES = 50 * 1024 * 1024;
export const MAX_METADATA_BYTES = 64 * 1024;
export const MAX_ABANDONED_STAGES_PER_OPERATION = 16;

export interface GpuPackAssetDescriptor {
  readonly url: string;
  readonly compressedBytes: number;
  readonly compressedSha256: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface GpuPackDescriptor {
  readonly schemaVersion: 1;
  readonly ctranslate2BuildId: string;
  readonly platform: 'win32-x64';
  readonly assets: readonly [GpuPackAssetDescriptor, GpuPackAssetDescriptor];
}

export interface GpuPackIdentity {
  readonly ctranslate2BuildId: string;
  readonly platform: string;
}

export type GpuPackFailureCode =
  | 'download_failed'
  | 'integrity_failed'
  | 'pack_invalid'
  | 'storage_failed'
  | 'insufficient_space'
  | 'space_unknown'
  | 'busy';

export type GpuPackUnavailableCode =
  | 'descriptor_missing'
  | 'invalid_descriptor'
  | 'incompatible_build';

/** Safe to return over IPC: this type deliberately has no URL or filesystem path. */
export type GpuPackState =
  | { readonly status: 'unavailable'; readonly code: GpuPackUnavailableCode }
  | { readonly status: 'missing'; readonly packId: string; readonly downloadBytes: number }
  | {
      readonly status: 'downloading';
      readonly packId: string;
      readonly receivedBytes: number;
      readonly totalBytes: number;
    }
  | { readonly status: 'validating'; readonly packId: string }
  | { readonly status: 'ready'; readonly packId: string; readonly restartRequired: true }
  | {
      readonly status: 'failed';
      readonly code: GpuPackFailureCode;
      readonly retryable: boolean;
    };

export type GpuPackAssetSource = (
  url: string,
  signal: AbortSignal,
) => Promise<AsyncIterable<Uint8Array>>;

export type GpuPackFetchSeam = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface GpuPackManagerOptions {
  /** A machine-local application data directory supplied by the Electron host. */
  readonly root: string;
  readonly descriptor: GpuPackDescriptor | null;
  readonly identity: GpuPackIdentity;
  /** Test seam for fixture streams; production defaults to bounded HTTPS fetch. */
  readonly source?: GpuPackAssetSource;
  /** Test seam for fetch routing; production defaults to globalThis.fetch. */
  readonly fetch?: GpuPackFetchSeam;
  /** Optional disk free space probe seam for deterministic testing. */
  readonly getFreeDiskSpace?: (targetPath: string) => Promise<number | null>;
  /** Optional process liveness check seam for test fixtures. */
  readonly isProcessAlive?: (pid: number) => boolean;
}

const validatedRuntimeBrand: unique symbol = Symbol('validatedGpuRuntime');

/** Main-process-only result. Never serialize this object to the renderer. */
export interface ValidatedGpuRuntime {
  readonly directory: string;
  readonly packId: string;
  readonly ctranslate2BuildId: string;
  readonly [validatedRuntimeBrand]: true;
}

/** The only place a runtime is branded. Call it only after the pack verifies. */
export function createValidatedRuntime(
  directory: string,
  packId: string,
  ctranslate2BuildId: string,
): ValidatedGpuRuntime {
  return Object.freeze({
    directory,
    packId,
    ctranslate2BuildId,
    [validatedRuntimeBrand]: true as const,
  });
}

export interface RuntimeLease {
  readonly runtime: ValidatedGpuRuntime;
  /** Binds the spawned or adopted server process PID to the durable lease record. */
  bindServerPid(pid: number, role?: 'wrapper' | 'server'): Promise<void>;
  /** Releases the runtime lease and removes the durable lease record. */
  release(): Promise<void> | void;
}

export interface GpuPackManager {
  getState(): Promise<GpuPackState>;
  onStateChange(listener: (state: GpuPackState) => void): () => void;
  /** Call only in response to an explicit user request. Repeated calls coalesce. */
  install(): Promise<GpuPackState>;
  /** Revalidates or repairs the exact managed pack. */
  repair(): Promise<GpuPackState>;
  /** Deletes identified owned component data when not in active use. */
  remove(): Promise<GpuPackState>;
  /** Re-hashes the immutable pack before exposing its directory to main. */
  getValidatedRuntime(): Promise<ValidatedGpuRuntime | null>;
  /** Preferred runtime acquisition with durable lease protection. */
  acquireRuntime(): Promise<RuntimeLease | null>;
}

export interface GpuPackContext {
  readonly root: string;
  readonly rootIsAbsolute: boolean;
  readonly partialRemovalMarker: string;
  readonly descriptor: NormalizedDescriptor;
  readonly source?: GpuPackAssetSource;
  readonly fetch: GpuPackFetchSeam;
  readonly getFreeDiskSpace?: (targetPath: string) => Promise<number | null>;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly publish: (next: GpuPackState) => GpuPackState;
}

export interface NormalizedDescriptor {
  readonly ctranslate2BuildId: string;
  readonly platform: 'win32-x64';
  readonly assets: readonly [GpuPackAssetDescriptor, GpuPackAssetDescriptor];
  readonly packId: string;
  readonly downloadBytes: number;
}

export interface PackManifest {
  readonly schemaVersion: 1;
  readonly packId: string;
  readonly appBuildId: string;
  readonly ctranslate2BuildId: string;
  readonly platform: 'win32-x64';
  readonly files: readonly {
    readonly fileName: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
}

export interface PartialMetadata {
  readonly schemaVersion: 1;
  readonly packId: string;
  readonly appBuildId: string;
  readonly ctranslate2BuildId: string;
  readonly url: string;
  readonly assetIndex: number;
  readonly fileName: string;
  readonly compressedBytes: number;
  readonly compressedSha256: string;
  readonly verifiedBytes: number;
  readonly prefixSha256: string;
}

export interface MutationLockRecord {
  readonly schemaVersion: 1;
  readonly lockId: string;
  readonly pid: number;
  readonly createdAt: number;
  readonly operation: string;
}

export interface RuntimeLeaseRecord {
  readonly schemaVersion: 1;
  readonly packId: string;
  readonly leaseId: string;
  readonly pid: number;
  serverPid: number | null;
  /** All bound wrapper/daemon PIDs, retained until the lease is released. */
  serverPids: number[];
  serverBound: boolean;
  readonly createdAt: number;
}

export interface StageMarkerRecord {
  readonly schemaVersion: 1;
  readonly stageId: string;
  readonly packId: string;
  readonly createdAt: number;
  readonly manifest: PackManifest;
}

export type ExistingPackResult = 'missing' | 'valid' | 'invalid';

export interface ManagerOwnedPackDirectory {
  readonly directory: string;
  readonly manifest: PackManifest;
  readonly modifiedAt: number;
}

export class GpuPackError extends Error {
  constructor(
    readonly code: GpuPackFailureCode,
    message: string,
    readonly retryable = true,
  ) {
    super(message);
    this.name = 'GpuPackError';
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function isMissing(error: unknown): Promise<boolean> {
  return isRecord(error) && error.code === 'ENOENT';
}

export function cloneState(state: GpuPackState): GpuPackState {
  return { ...state };
}

export function errorCode(error: unknown): GpuPackFailureCode {
  if (error instanceof GpuPackError) return error.code;
  if (isRecord(error) && error.code === 'ENOSPC') return 'insufficient_space';
  return 'storage_failed';
}
