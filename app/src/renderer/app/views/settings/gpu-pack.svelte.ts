import type { GpuPackState } from '$shared/types';

export function formatGpuPackSize(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return `${bytes.toLocaleString()} bytes (${mib.toFixed(0)} MiB)`;
}

export function getGpuPackProgress(state: Extract<GpuPackState, { status: 'downloading' }>): number {
  if (state.totalBytes <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((state.receivedBytes / state.totalBytes) * 100)));
}

/** Optional GPU support: its state and the install, repair and remove actions. */
export function createGpuPack() {
  let gpuPackState = $state<GpuPackState | null>(null);
  let gpuPackOperating = $state(false);
  let gpuPackActionError = $state('');

  /** Follow state changes and read the current state. Returns the unsubscribe. */
  function connect(): () => void {
    let active = true;
    let gpuPackEventRevision = 0;
    const removeGpuPackListener = window.murmurMain.onGpuPackStateChange((state) => {
      if (!active) return;
      gpuPackEventRevision += 1;
      gpuPackState = state;
    });
    const initialGpuPackEventRevision = gpuPackEventRevision;
    void window.murmurMain.getGpuPackState()
      .then((state) => {
        if (active && gpuPackEventRevision === initialGpuPackEventRevision) {
          gpuPackState = state;
        }
      })
      .catch(() => {
        if (active && gpuPackEventRevision === initialGpuPackEventRevision) {
          gpuPackState = { status: 'failed', code: 'storage_failed', retryable: true };
        }
      });

    return () => {
      active = false;
      removeGpuPackListener();
    };
  }

  async function installGpuPack(): Promise<void> {
    if (gpuPackOperating) return;
    gpuPackOperating = true;
    gpuPackActionError = '';
    try {
      gpuPackState = await window.murmurMain.installGpuPack();
    } catch {
      gpuPackState = { status: 'failed', code: 'storage_failed', retryable: true };
      gpuPackActionError = 'GPU support could not be installed. Try again.';
    } finally {
      gpuPackOperating = false;
    }
  }

  async function repairGpuPack(): Promise<void> {
    if (gpuPackOperating) return;
    gpuPackOperating = true;
    gpuPackActionError = '';
    try {
      gpuPackState = await window.murmurMain.repairGpuPack();
    } catch {
      gpuPackActionError = 'GPU support could not be repaired. Try again.';
      try { gpuPackState = await window.murmurMain.getGpuPackState(); } catch {}
    } finally {
      gpuPackOperating = false;
    }
  }

  /** Whether removal may be offered for confirmation now. */
  function beginRemoval(): boolean {
    if (gpuPackOperating) return false;
    gpuPackActionError = '';
    return true;
  }

  async function confirmRemoveGpuPack(closeConfirmation: () => void): Promise<void> {
    if (gpuPackOperating) return;
    gpuPackOperating = true;
    gpuPackActionError = '';
    try {
      closeConfirmation();
      gpuPackState = await window.murmurMain.removeGpuPack();
      if (gpuPackState.status === 'failed' && gpuPackState.code === 'storage_failed') {
        gpuPackActionError = 'Some GPU support files could not be removed. Close any apps using them, then try Remove again.';
      }
    } catch {
      gpuPackActionError = 'GPU support could not be removed. Try again.';
      try { gpuPackState = await window.murmurMain.getGpuPackState(); } catch {}
    } finally {
      gpuPackOperating = false;
    }
  }

  return {
    get state() { return gpuPackState; },
    get operating() { return gpuPackOperating; },
    get actionError() { return gpuPackActionError; },
    connect,
    installGpuPack,
    repairGpuPack,
    beginRemoval,
    confirmRemoveGpuPack,
  };
}

export type GpuPack = ReturnType<typeof createGpuPack>;
