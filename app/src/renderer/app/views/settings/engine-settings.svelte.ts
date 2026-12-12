import { untrack } from 'svelte';
import { derived as derivedStore } from 'svelte/store';
import type { EngineStatus, ModelCatalogItem, ServerSetting, ServerSettingOption, ServerStatePayload } from '$shared/types';
import {
  formatReadinessMessage,
  getModelProgressPhase,
  getReadinessMessage,
  resolveReadinessErrorCode,
  selectReadinessFailure,
} from '$shared/readiness-messages';
import {
  clearAppliedEngineSettings,
  enginePreparationPhase,
  engineSettingsPatchMatches,
  mergeEngineSettingsPatch,
  shouldDisableEngineRevert,
  shouldRefreshCommittedSettings,
} from '../../engine-settings-transaction';
import { optionsForDraftWhisperDevice } from '../../server-setting-options';
import {
  recoverInterruptedManagedPreparation,
  serverSettingsStateKey,
  shouldClearServerSettings,
  shouldRetryServerSettings,
} from '../../server-settings-recovery';
import { getServerStatusPhase, selectGpuFallbackWarning, serverStatusState } from '../../server-status';
import { hasPendingCompatibilityChanges, presetPatch, speechModelPresetsFromCatalog, stagedPresetFromPending, type SpeechModelPreset } from '../../speech-model-presets';

/**
 * Speech server settings: the current engine snapshot, staged edits and the
 * apply/confirm/revert transaction. Create it during component initialisation,
 * start the first `load`, then call `watch`.
 */
export function createEngineSettings() {
  // Server/engine settings state
  let serverSettings = $state<Record<string, ServerSetting<unknown>> | null>(null);
  let modelCatalog = $state<ModelCatalogItem[]>([]);
  let engineStatus = $state<EngineStatus | null>(null);
  let settingsEngineRevision = $state<number | null>(null);
  let serverConnected = $state(false);
  let serverSettingsLoading = $state(false);
  let serverSettingsRead: Promise<boolean> | null = null;
  let serverReadGeneration = 0;
  let lastServerSettingsAttemptKey = $state<string | null>(null);
  let engineApplying = $state(false);
  let enginePreparationRequested = $state(false);
  let enginePreparationActive = $state(false);
  let enginePreparationObserved = $state(false);
  let enginePreparationPatch = $state<Record<string, unknown>>({});
  let refreshingCommittedSettings = $state(false);
  let engineApplyError = $state('');
  // Identifies the apply that may still write state; recovery retires it.
  let applyGeneration = 0;
  let preparationEpisodeId: string | undefined;
  let preparationChangesPublishedSettings = false;

  // Local engine settings (track pending changes before apply)
  let pendingEngine = $state<Record<string, unknown>>({});
  // Advance synchronously with health updates so an IPC response can capture
  // the current revision before the sync effect runs.
  let lastSharedServerState: ServerStatePayload | null | undefined;
  let sharedServerSequence = 0;
  const sharedServerSnapshot = derivedStore(serverStatusState, ({ state }, set) => {
    if (state === lastSharedServerState) return;
    lastSharedServerState = state;
    set({ state, revision: ++sharedServerSequence });
  }, { state: null as ServerStatePayload | null, revision: 0 });
  let serverSnapshot = $state.raw({ state: null as ServerStatePayload | null, revision: 0 });
  const unsubscribeServerSnapshot = sharedServerSnapshot.subscribe((next) => (serverSnapshot = next));
  let sharedServerState = $derived(serverSnapshot.state);
  let sharedServerRevision = $derived(serverSnapshot.revision);
  let lastSyncedServerRevision = 0;
  let settingsEngineIsNewer = $derived(
    settingsEngineRevision === sharedServerRevision,
  );
  let sharedEngineStatus = $derived(
    settingsEngineIsNewer
      ? engineStatus
      : (sharedServerState?.engineStatus ?? engineStatus ?? null),
  );
  let currentServerSnapshot = $derived.by((): ServerStatePayload | null => {
    const baseState = sharedServerState;
    const processFailed =
      baseState?.status === 'error' ||
      (typeof baseState?.error === 'string' && baseState.error.trim().length > 0);
    if (processFailed && baseState) {
      return {
        ...baseState,
        engineStatus: sharedEngineStatus ?? undefined,
      };
    }
    if (settingsEngineIsNewer) {
      if (!baseState && !engineStatus) return null;
      const includeHealthDownload =
        engineStatus?.status === 'error' &&
        baseState?.modelDownload?.status === 'error';
      return {
        ...(baseState ?? { status: serverConnected ? ('running' as const) : ('stopped' as const), managed: false }),
        engineStatus: engineStatus ?? undefined,
        modelDownload: includeHealthDownload ? baseState?.modelDownload : undefined,
      };
    }
    if (!baseState && !sharedEngineStatus) return null;
    return {
      ...(baseState ?? { status: serverConnected ? ('running' as const) : ('stopped' as const), managed: false }),
      engineStatus: sharedEngineStatus ?? undefined,
    };
  });
  let currentRuntimeSummary = $derived(
    sharedServerState?.status === 'running' && sharedServerState.runtime
      ? sharedServerState.runtime.effective_device === 'cuda'
        ? 'GPU active'
        : sharedServerState.runtime.effective_device === 'cpu'
          ? 'CPU active'
          : 'Active device not reported'
      : 'Available when the server is running'
  );
  let speechModelPresets = $derived(speechModelPresetsFromCatalog(modelCatalog));

  // Derive current values (server value overridden by pending)
  function getSettingValue<T>(key: string): T | undefined {
    if (key in pendingEngine) return pendingEngine[key] as T;
    const setting = serverSettings?.[key];
    return setting?.value as T | undefined;
  }

  let draftWhisperDevice = $derived(getSettingValue<string>('whisper_device') ?? 'auto');
  let selectedPreset = $derived(speechModelPresets.find((preset) =>
    getSettingValue<string>('whisper_model') === preset.model
  ) ?? null);
  let stagedPreset = $derived(stagedPresetFromPending(pendingEngine, speechModelPresets));
  let preparationFailed = $derived(
    enginePreparationPhase(sharedEngineStatus) === 'failed' ||
    (!enginePreparationActive && stagedPreset !== null && currentServerSnapshot?.modelDownload?.model === stagedPreset.model && currentServerSnapshot.modelDownload.status === 'error')
  );
  let engineRevertDisabled = $derived(shouldDisableEngineRevert(enginePreparationActive || refreshingCommittedSettings));
  let engineFailure = $derived(selectReadinessFailure(currentServerSnapshot));
  let engineFailureMessage = $derived(
    engineFailure?.formatted ??
      (engineApplyError ||
        (preparationFailed ? formatReadinessMessage(getReadinessMessage('preparation_failed')) : '')),
  );
  let enginePendingMessage = $derived.by(() => {
    const download = currentServerSnapshot?.modelDownload;
    const phase = getModelProgressPhase(download);
    if (stagedPreset) {
      if (enginePreparationActive || engineApplying) {
        if (phase === 'downloading') {
          return formatReadinessMessage(
            getReadinessMessage('downloading', {
              percent: download?.progress_percent,
              model: stagedPreset.label,
            }),
          );
        }
        return `Preparing ${stagedPreset.label}; your current model stays active.`;
      }
      return `${stagedPreset.label} is selected and waiting to be applied.`;
    }
    if (phase) {
      return formatReadinessMessage(
        getReadinessMessage(phase, {
          percent: download?.progress_percent,
          model: download?.model,
        }),
      );
    }
    if (enginePreparationActive || engineApplying || sharedEngineStatus?.status === 'loading' || (!!sharedEngineStatus?.pending && sharedEngineStatus.pending.status !== 'error')) {
      return formatReadinessMessage(getReadinessMessage('loading'));
    }
    return '';
  });
  let advancedSettingsNeedAttention = $derived(
    hasPendingCompatibilityChanges(pendingEngine, stagedPreset) ||
    (!!engineFailureMessage && Object.keys(pendingEngine).length > 0 && stagedPreset === null)
  );
  let serverDiagnosticsNeedAttention = $derived(sharedServerState?.status === 'error');
  // Open Troubleshooting for a server error or a pending Device or Precision change.
  let troubleshootingNeedsAttention = $derived(
    serverDiagnosticsNeedAttention ||
    (stagedPreset === null && ('whisper_device' in pendingEngine || 'whisper_compute_type' in pendingEngine))
  );
  let serverStatusLabel = $derived.by(() => {
    const phase = getServerStatusPhase(currentServerSnapshot);
    if (currentServerSnapshot?.status === 'running') {
      if (phase === 'error' || sharedEngineStatus?.status === 'error') {
        return 'running · needs attention';
      }
      if (
        phase === 'checking' ||
        phase === 'downloading' ||
        phase === 'loading' ||
        (!!sharedEngineStatus?.pending && sharedEngineStatus.pending.status !== 'error')
      ) {
        return 'running · preparing model';
      }
      if (phase === 'ready' || phase === 'preparing') {
        return 'running · model ready';
      }
      return 'running';
    }
    if (currentServerSnapshot?.status === 'starting') return 'starting';
    if (currentServerSnapshot?.status === 'stopping') return 'stopping';
    if (currentServerSnapshot?.status === 'error') return 'needs attention';
    return 'not connected';
  });
  let speechModelSummary = $derived(
    preparationFailed
      ? 'Needs attention'
      : stagedPreset
        ? `Pending · ${stagedPreset.label}`
        : selectedPreset?.label ?? String(
            getSettingValue<string>('whisper_model') ??
            sharedEngineStatus?.info?.model ??
            (serverConnected ? 'Preparing…' : 'Not connected')
          )
  );
  let advancedSettingsSummary = $derived(
    !serverConnected
      ? 'Waiting for speech setup'
      : !serverSettings
        ? 'Loading…'
        : `Language ${getSettingValue<string | null>('whisper_language') ?? 'auto detect'}`
  );
  let gpuFallbackWarning = $derived(selectGpuFallbackWarning(sharedServerState));
  let serverDiagnosticsSummary = $derived(
    currentServerSnapshot?.status === 'running'
      ? sharedEngineStatus?.status === 'ready'
        ? 'Running · speech ready'
        : sharedEngineStatus?.status === 'loading'
          ? 'Running · preparing speech'
          : 'Running'
      : currentServerSnapshot?.status === 'starting'
        ? 'Starting'
        : currentServerSnapshot?.status === 'stopping'
          ? 'Stopping'
          : currentServerSnapshot?.status === 'error'
            ? 'Needs attention'
            : 'Not connected'
  );
  let troubleshootingSummary = $derived(
    serverConnected && serverSettings
      ? `${serverDiagnosticsSummary} · Device ${getSettingValue<string>('whisper_device') ?? 'auto'} · Precision ${getSettingValue<string>('whisper_compute_type') ?? 'default'}`
      : serverDiagnosticsSummary
  );

  // Whether the current engine supports hotwords, as reported by the server.
  let hotwordsSupported = $derived(sharedEngineStatus?.info?.supports_hotwords ?? true);

  // Check visibility: should a setting be shown based on visible_when?
  function isVisible(setting: ServerSetting<unknown>): boolean {
    if (!setting.visible_when) return true;
    return Object.entries(setting.visible_when).every(
      ([k, v]) => getSettingValue(k) === v
    );
  }

  // Convenience: get options for a select setting
  function getOptions(key: string): Array<ServerSettingOption<unknown>> {
    return (serverSettings?.[key]?.options as Array<ServerSettingOption<unknown>>) ?? [];
  }

  function getWhisperComputeOptions(): Array<ServerSettingOption<unknown>> {
    return optionsForDraftWhisperDevice(
      getOptions('whisper_compute_type'),
      draftWhisperDevice,
    );
  }

  function loadServerSettings(): Promise<boolean> {
    const patch = enginePreparationPatch;
    const generation = serverReadGeneration;
    const sameTransaction = () => generation === serverReadGeneration && enginePreparationPatch === patch;
    const pendingRead = serverSettingsRead;
    if (pendingRead) {
      // A busy read is not a failed read. Wait for its completion event, then
      // obtain a fresh snapshot if this transaction has not been invalidated.
      return pendingRead.then(() => sameTransaction() ? loadServerSettings() : false);
    }
    serverSettingsLoading = true;
    const ownsRead = () => generation === serverReadGeneration && serverSettingsRead === read;
    const isCurrent = () => ownsRead() && sameTransaction();
    const request = (async () => window.murmurMain.getServerSettings())();
    const read: Promise<boolean> = (async () => {
      try {
        const serverData = await request;
        if (!isCurrent()) return false;
        serverSettings = serverData.settings;
        modelCatalog = serverData.model_catalog ?? [];
        engineStatus = serverData.engine_status;
        settingsEngineRevision = sharedServerRevision;
        serverConnected = true;
        return true;
      } catch {
        if (!isCurrent()) return false;
        serverSettings = null;
        modelCatalog = [];
        engineStatus = null;
        settingsEngineRevision = null;
        serverConnected = false;
        return false;
      } finally {
        if (ownsRead()) {
          serverSettingsRead = null;
          serverSettingsLoading = false;
        }
      }
    })();
    serverSettingsRead = read;
    return read;
  }

  function updateEngineSetting(key: string, value: unknown) {
    pendingEngine = { ...pendingEngine, [key]: value };
  }

  function selectPreset(preset: SpeechModelPreset): void {
    const patch = presetPatch(preset);
    pendingEngine = mergeEngineSettingsPatch(pendingEngine, patch);
    engineApplyError = '';
    void applyEngineSettings(patch);
  }

  function revertEngineSettings(): void {
    if (engineApplying || enginePreparationActive || refreshingCommittedSettings) return;
    pendingEngine = {};
    enginePreparationRequested = false;
    enginePreparationActive = false;
    enginePreparationObserved = false;
    enginePreparationPatch = {};
    engineApplyError = '';
    void loadServerSettings();
  }

  async function applyEngineSettings(requestedPatch: Record<string, unknown> = pendingEngine) {
    if (engineApplying || enginePreparationActive || refreshingCommittedSettings || Object.keys(requestedPatch).length === 0) return;
    enginePreparationRequested = false;
    enginePreparationObserved = false;
    enginePreparationPatch = {};
    engineApplying = true;
    engineApplyError = '';
    const generation = ++applyGeneration;
    const episodeId = sharedServerState?.gpuFallbackEpisodeId;
    const settingsBeforeApply = serverSettings;
    const isCurrent = () => generation === applyGeneration;

    try {
      // Svelte $state objects are Proxies; IPC requires plain cloneable values.
      const patch = Object.fromEntries(Object.entries(requestedPatch));
      const response = await window.murmurMain.updateServerSettings(patch);
      if (!isCurrent()) return;
      serverSettings = response.settings;
      modelCatalog = response.model_catalog ?? [];
      engineStatus = response.engine_status;
      settingsEngineRevision = sharedServerRevision;
      if (response.reload_started) {
        enginePreparationPatch = patch;
        preparationEpisodeId = episodeId;
        preparationChangesPublishedSettings = settingsBeforeApply !== null && !engineSettingsPatchMatches(patch, settingsBeforeApply);
        enginePreparationRequested = true;
        enginePreparationActive = true;
        enginePreparationObserved = response.engine_status.status === 'loading' || !!response.engine_status.pending;
        if (!enginePreparationObserved) {
          await confirmEnginePreparationStatus();
        }
      } else if (response.engine_status.status === 'ready' && !response.engine_status.pending) {
        if (engineSettingsPatchMatches(patch, serverSettings)) {
          pendingEngine = clearAppliedEngineSettings(pendingEngine, patch);
          retryGpuAfterConfirmedChange(patch, episodeId, generation);
        }
      }
    } catch (error) {
      if (!isCurrent()) return;
      // Keep pending changes on failure so user can retry
      const code = error instanceof Error
        ? resolveReadinessErrorCode({ engineMessage: error.message })
        : 'preparation_failed';
      if (engineStatus?.status === 'error') {
        engineStatus = null;
      }
      settingsEngineRevision = sharedServerRevision;
      engineApplyError = formatReadinessMessage(getReadinessMessage(code));
    } finally {
      if (isCurrent()) engineApplying = false;
    }
  }

  // The server saves an engine change only after its model is ready. Main
  // retries GPU from here, after confirmation, and only during a CPU fallback.
  // A failed retry never undoes the confirmed change.
  function retryGpuAfterConfirmedChange(
    patch: Record<string, unknown>, episodeId: string | undefined, generation: number,
  ): void {
    if (!episodeId || !['whisper_model', 'whisper_device', 'whisper_compute_type'].some((key) => Object.hasOwn(patch, key))) return;
    void Promise.resolve()
      .then(() => {
        if (generation === applyGeneration) return window.murmurMain.retryGpuAfterEngineChange({ episodeId });
      })
      .catch(() => {});
  }

  function finishEnginePreparation(message = ''): void {
    enginePreparationRequested = false;
    enginePreparationActive = false;
    enginePreparationObserved = false;
    enginePreparationPatch = {};
    preparationEpisodeId = undefined;
    preparationChangesPublishedSettings = false;
    engineApplyError = message;
  }

  async function confirmEnginePreparationStatus(): Promise<void> {
    if (refreshingCommittedSettings) return;
    refreshingCommittedSettings = true;
    // Consume the reactive trigger before the read. A new loading transition can
    // re-arm it, but a ready mismatch or failed read cannot retrigger it forever.
    enginePreparationRequested = false;
    const patch = enginePreparationPatch;
    const episodeId = preparationEpisodeId;
    const generation = applyGeneration;
    const isCurrent = () => generation === applyGeneration && enginePreparationPatch === patch;
    try {
      const loaded = await loadServerSettings();
      if (!isCurrent()) return;
      if (!loaded) {
        finishEnginePreparation('Could not confirm speech settings. Retry or revert your changes.');
        return;
      }
      const phase = enginePreparationPhase(engineStatus);
      if (phase === 'preparing') {
        enginePreparationRequested = true;
        enginePreparationObserved = true;
        return;
      }
      if (phase === 'failed') {
        const failure = selectReadinessFailure(currentServerSnapshot);
        finishEnginePreparation(
          failure?.formatted ?? formatReadinessMessage(getReadinessMessage('preparation_failed')),
        );
        return;
      }
      if (phase !== 'ready' || !engineSettingsPatchMatches(patch, serverSettings)) {
        finishEnginePreparation('Speech settings changed before confirmation. Retry or revert your changes.');
        return;
      }
      pendingEngine = clearAppliedEngineSettings(pendingEngine, patch);
      // A reload can return the old Ready snapshot before a same-config save
      // finishes. An unchanged snapshot alone cannot confirm that transaction.
      const confirmed = enginePreparationObserved || preparationChangesPublishedSettings;
      finishEnginePreparation();
      if (confirmed) retryGpuAfterConfirmedChange(patch, episodeId, generation);
    } finally {
      if (generation === applyGeneration) refreshingCommittedSettings = false;
    }
  }

  /** Reconcile with health updates and confirm finished preparations. */
  function watch(): void {
    $effect(() => () => unsubscribeServerSnapshot());

    $effect(() => {
      const state = sharedServerState;
      const revision = sharedServerRevision;
      const sharedStateChanged = revision !== lastSyncedServerRevision;
      lastSyncedServerRevision = revision;
      if (shouldClearServerSettings(state)) {
        serverReadGeneration += 1;
        serverSettingsRead = null;
        serverSettingsLoading = false;
        const recovery = recoverInterruptedManagedPreparation(state, {
          pending: pendingEngine,
          requested: enginePreparationRequested,
          active: enginePreparationActive,
          observed: enginePreparationObserved,
          applying: engineApplying,
        });
        serverSettings = null;
        modelCatalog = [];
        engineStatus = null;
        settingsEngineRevision = null;
        serverConnected = false;
        lastServerSettingsAttemptKey = null;
        if (recovery) {
          applyGeneration += 1;
          pendingEngine = recovery.pending;
          enginePreparationRequested = recovery.requested;
          enginePreparationActive = recovery.active;
          enginePreparationObserved = recovery.observed;
          enginePreparationPatch = {};
          preparationEpisodeId = undefined;
          preparationChangesPublishedSettings = false;
          engineApplying = recovery.applying;
          refreshingCommittedSettings = false;
          if (recovery.message) engineApplyError = recovery.message;
        }
        return;
      }

      if (sharedStateChanged && state?.engineStatus && !untrack(() => settingsEngineIsNewer)) {
        engineStatus = state.engineStatus;
        settingsEngineRevision = null;
      }

      if (shouldRetryServerSettings(state, serverConnected, serverSettingsLoading, lastServerSettingsAttemptKey)) {
        lastServerSettingsAttemptKey = serverSettingsStateKey(state);
        void loadServerSettings();
      }
    });

    $effect(() => {
      if (sharedServerState?.restartReason === 'gpu_retry' && shouldClearServerSettings(sharedServerState)) return;
      if (enginePreparationActive && (sharedEngineStatus?.status === 'loading' || !!sharedEngineStatus?.pending)) {
        enginePreparationObserved = true;
      }
      if (Object.keys(pendingEngine).length === 0) return;
      if (preparationFailed) {
        if (enginePreparationActive && !enginePreparationObserved) return;
        const failure = selectReadinessFailure(currentServerSnapshot);
        finishEnginePreparation(
          failure?.formatted ?? formatReadinessMessage(getReadinessMessage('preparation_failed')),
        );
        return;
      }
      if (!serverSettingsLoading && shouldRefreshCommittedSettings(
        pendingEngine,
        enginePreparationRequested,
        enginePreparationObserved,
        preparationFailed,
        sharedEngineStatus,
      )) {
        void confirmEnginePreparationStatus();
      }
    });
  }

  return {
    get serverSettings() { return serverSettings; },
    get serverConnected() { return serverConnected; },
    get modelCatalog() { return modelCatalog; },
    get pendingEngine() { return pendingEngine; },
    get sharedServerState() { return sharedServerState; },
    get sharedEngineStatus() { return sharedEngineStatus; },
    get currentServerSnapshot() { return currentServerSnapshot; },
    get currentRuntimeSummary() { return currentRuntimeSummary; },
    get speechModelPresets() { return speechModelPresets; },
    get selectedPreset() { return selectedPreset; },
    get stagedPreset() { return stagedPreset; },
    get preparationFailed() { return preparationFailed; },
    get enginePreparationActive() { return enginePreparationActive; },
    get engineApplying() { return engineApplying; },
    get refreshingCommittedSettings() { return refreshingCommittedSettings; },
    get engineRevertDisabled() { return engineRevertDisabled; },
    get engineApplyError() { return engineApplyError; },
    get engineFailure() { return engineFailure; },
    get engineFailureMessage() { return engineFailureMessage; },
    get enginePendingMessage() { return enginePendingMessage; },
    get advancedSettingsNeedAttention() { return advancedSettingsNeedAttention; },
    get troubleshootingNeedsAttention() { return troubleshootingNeedsAttention; },
    get serverStatusLabel() { return serverStatusLabel; },
    get speechModelSummary() { return speechModelSummary; },
    get advancedSettingsSummary() { return advancedSettingsSummary; },
    get troubleshootingSummary() { return troubleshootingSummary; },
    get gpuFallbackWarning() { return gpuFallbackWarning; },
    get hotwordsSupported() { return hotwordsSupported; },
    getSettingValue,
    isVisible,
    getOptions,
    getWhisperComputeOptions,
    loadServerSettings,
    updateEngineSetting,
    selectPreset,
    revertEngineSettings,
    applyEngineSettings,
    confirmEnginePreparationStatus,
    watch,
  };
}

export type EngineSettings = ReturnType<typeof createEngineSettings>;
