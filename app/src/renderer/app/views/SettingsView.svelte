<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { derived as derivedStore } from 'svelte/store';
  import Toggle from '../components/Toggle.svelte';
  import SettingsRow from '../components/SettingsRow.svelte';
  import SettingsGroup from '../components/SettingsGroup.svelte';
  import SettingsSection from '../components/SettingsSection.svelte';
  import SettingsSkeleton from '../components/SettingsSkeleton.svelte';
  import PrimaryPage from '../components/PrimaryPage.svelte';
  import EveDropdown, { type EveDropdownOption } from '../components/EveDropdown.svelte';
  import HotkeyCaptureModal from '../components/HotkeyCaptureModal.svelte';
  import SettingsBottomSheet from '../components/SettingsBottomSheet.svelte';
  import SpeechModelSelectionSheet from '../components/SpeechModelSelectionSheet.svelte';
  import ServerView from './ServerView.svelte';
  import { hasPendingCompatibilityChanges, presetMatchesReadyEngine, presetPatch, speechModelPresetsFromCatalog, stagedPresetFromPending, type SpeechModelPreset } from '../speech-model-presets';
  import { getServerStatusPhase, selectGpuFallbackWarning, serverStatusState } from '../server-status';
  import { MODEL_REMOVAL_FAILED_MESSAGE, closeUnlessRemoving, describeModelRemoval } from '../model-removal';
  import {
    recoverInterruptedManagedPreparation,
    serverSettingsStateKey,
    shouldClearServerSettings,
    shouldRetryServerSettings,
  } from '../server-settings-recovery';
  import { optionsForDraftWhisperDevice } from '../server-setting-options';
  import {
    clearAppliedEngineSettings,
    enginePreparationPhase,
    engineSettingsPatchMatches,
    mergeEngineSettingsPatch,
    shouldDisableEngineRevert,
    shouldRefreshCommittedSettings,
  } from '../engine-settings-transaction';
  import { toast } from '$lib/toast.svelte';
  import { DEFAULT_SETTINGS, type DeliveryMode, type Settings, type Hotkey, type EngineStatus, type GpuPackState, type ModelCatalogItem, type ServerSetting, type ServerSettingOption, type ServerStatePayload } from '$shared/types';
  import { HOTWORDS_WARNING_THRESHOLD, formatHotwordsCsl, parseHotwordsCsl } from '$shared/hotwords';
  import {
    formatReadinessMessage,
    getModelProgressPhase,
    getReadinessMessage,
    resolveReadinessErrorCode,
    selectReadinessFailure,
  } from '$shared/readiness-messages';

  const TEXT_OPTIONS = [
    { key: 'appendPeriod', label: 'final period', ariaLabel: 'Add final period' },
    { key: 'spokenLineBreaks', label: 'line breaks', ariaLabel: 'Spoken line breaks' },
    { key: 'appendSpace', label: 'space', ariaLabel: 'Add trailing space' },
  ] satisfies readonly { key: 'appendPeriod' | 'spokenLineBreaks' | 'appendSpace'; label: string; ariaLabel: string }[];
  const DELIVERY_OPTIONS = [
    { value: 'paste_keep_clipboard', label: 'Paste and keep my clipboard' },
    { value: 'paste_leave_text', label: 'Paste and leave text on clipboard' },
    { value: 'copy_only', label: 'Copy only' },
    { value: 'history_only', label: "Don't copy (History only)" },
  ] satisfies { value: DeliveryMode; label: string }[];
  const WHISPER_LANGUAGE_AUTO_VALUE = '__whisper_language_auto__';
  const whisperLanguageNames = new Intl.DisplayNames(undefined, { type: 'language' });
  const ACTIVATION_OPTIONS = [
    { value: true, label: 'hold' },
    { value: false, label: 'toggle' },
  ] satisfies readonly { value: boolean; label: string }[];

  interface Props {
    onReplayIntro?: () => void;
    onRunSetup?: () => void;
    engineRequest?: number;
  }

  let { onReplayIntro = () => {}, onRunSetup, engineRequest = 0 }: Props = $props();

  // Local settings state - loaded from main process on mount
  let settings = $state<Settings>({
    ...DEFAULT_SETTINGS,
    hotkey: { ...DEFAULT_SETTINGS.hotkey },
    longHotkey: { ...DEFAULT_SETTINGS.longHotkey },
  });

  // Default hotkey (Ctrl+Win on Windows; stored as the libuiohook Meta keycode)
  const DEFAULT_HOTKEY: Hotkey = DEFAULT_SETTINGS.hotkey;

  // Default long dictation hotkey (Ctrl+Shift+Win on Windows)
  const DEFAULT_LONG_HOTKEY: Hotkey = DEFAULT_SETTINGS.longHotkey;

  // Hotkey display name (human-readable)
  let hotkeyDisplayName = $state('Ctrl+Win');
  let longHotkeyDisplayName = $state('Ctrl+Shift+Win');
  let isHotkeyModalOpen = $state(false);
  let hotkeyCaptureTarget = $state<'quick' | 'long'>('quick');

  // Check if hotkey differs from default
  let isHotkeyChanged = $derived(
    settings.hotkey.keycode !== DEFAULT_HOTKEY.keycode ||
    settings.hotkey.ctrlKey !== DEFAULT_HOTKEY.ctrlKey ||
    settings.hotkey.altKey !== DEFAULT_HOTKEY.altKey ||
    settings.hotkey.shiftKey !== DEFAULT_HOTKEY.shiftKey ||
    settings.hotkey.metaKey !== DEFAULT_HOTKEY.metaKey
  );
  let isLongHotkeyChanged = $derived(
    settings.longHotkey.keycode !== DEFAULT_LONG_HOTKEY.keycode ||
    settings.longHotkey.ctrlKey !== DEFAULT_LONG_HOTKEY.ctrlKey ||
    settings.longHotkey.altKey !== DEFAULT_LONG_HOTKEY.altKey ||
    settings.longHotkey.shiftKey !== DEFAULT_LONG_HOTKEY.shiftKey ||
    settings.longHotkey.metaKey !== DEFAULT_LONG_HOTKEY.metaKey
  );

  // Input devices from system enumeration
  let inputDevices = $state<Array<{ id: string; label: string }>>([
    { id: 'default', label: 'Default' },
  ]);
  let isLoadingDevices = $state(true);
  let audioDeviceError = $state('');
  let settingsLoaded = $state(false);
  let handledEngineRequest = 0;

  $effect(() => {
    if (!settingsLoaded || !engineRequest || engineRequest === handledEngineRequest) return;
    const heading = document.getElementById('settings-engine');
    if (!heading) return;
    handledEngineRequest = engineRequest;
    heading.tabIndex = -1;
    heading.scrollIntoView({ block: 'start' });
    heading.focus({ preventScroll: true });
  });
  let appVersion = $state('unknown');
  let dataResetPending = $state(false);
  let hotwordsFileMessage = $state('');
  let gpuPackState = $state<GpuPackState | null>(null);
  let gpuPackOperating = $state(false);
  let gpuPackActionError = $state('');

  let hotwordEntries = $derived(parseHotwordsCsl(settings.hotwordsCsl));
  let hotwordCount = $derived(hotwordEntries.length);
  let hasHotwordOverflowWarning = $derived(hotwordCount > HOTWORDS_WARNING_THRESHOLD);
  let activeSheet = $state<'model' | 'vocabulary' | 'removeGpuPack' | 'removeModels' | null>(null);
  let modelRemovalOperating = $state(false);
  let modelRemovalMessage = $state('');
  let modelRemovalOfferDownload = $state(false);
  let vocabularyDraft = $state('');
  let vocabularyEnabledDraft = $state(false);
  let vocabularyEntries = $derived(parseHotwordsCsl(vocabularyDraft));
  let vocabularyCount = $derived(vocabularyEntries.length);
  let vocabularyHasOverflowWarning = $derived(vocabularyCount > HOTWORDS_WARNING_THRESHOLD);
  let serverRestarting = $state(false);

  // Server/engine settings state
  let serverSettings = $state<Record<string, ServerSetting<unknown>> | null>(null);
  let modelCatalog = $state<ModelCatalogItem[]>([]);
  let engineStatus = $state<EngineStatus | null>(null);
  let settingsEngineRevision = $state<number | null>(null);
  let serverConnected = $state(false);
  let serverSettingsLoading = $state(false);
  let serverSettingsRead: Promise<boolean> | null = null;
  let lastServerSettingsAttemptKey = $state<string | null>(null);
  let engineApplying = $state(false);
  let enginePreparationRequested = $state(false);
  let enginePreparationActive = $state(false);
  let enginePreparationObserved = $state(false);
  let enginePreparationPatch = $state<Record<string, unknown>>({});
  let refreshingCommittedSettings = $state(false);
  let engineApplyError = $state('');

  // Local engine settings (track pending changes before apply)
  let pendingEngine = $state<Record<string, unknown>>({});
  // Advance synchronously with health updates so an IPC response can capture
  // the current revision before the component's sync effect runs.
  let lastSharedServerState: ServerStatePayload | null | undefined;
  let sharedServerSequence = 0;
  const sharedServerSnapshot = derivedStore(serverStatusState, ({ state }, set) => {
    if (state === lastSharedServerState) return;
    lastSharedServerState = state;
    set({ state, revision: ++sharedServerSequence });
  }, { state: null as ServerStatePayload | null, revision: 0 });
  let sharedServerState = $derived($sharedServerSnapshot.state);
  let sharedServerRevision = $derived($sharedServerSnapshot.revision);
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
  let reportedRuntimeSummary = $derived(
    sharedServerState?.status !== 'running'
      ? ''
      : sharedServerState.runtime?.effective_device === 'cuda'
        ? 'GPU inference active'
        : sharedServerState.runtime?.effective_device === 'cpu'
          ? 'CPU inference active'
          : ''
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
  let speechModelNeedsAttention = $derived(
    stagedPreset !== null || preparationFailed || (!!engineFailureMessage && Object.keys(pendingEngine).length === 0)
  );
  let advancedSettingsNeedAttention = $derived(
    hasPendingCompatibilityChanges(pendingEngine, stagedPreset) ||
    (!!engineFailureMessage && Object.keys(pendingEngine).length > 0 && stagedPreset === null)
  );
  let gpuPackNeedsAttention = $derived(gpuPackState?.status === 'failed' || !!gpuPackActionError);
  let serverDiagnosticsNeedAttention = $derived(sharedServerState?.status === 'error');
  // Open Troubleshooting for a server error or a pending Device or Precision change.
  let troubleshootingNeedsAttention = $derived(
    serverDiagnosticsNeedAttention ||
    (stagedPreset === null && ('whisper_device' in pendingEngine || 'whisper_compute_type' in pendingEngine))
  );
  let canRestartServer = $derived(
    !serverRestarting && sharedServerState?.managed === true && sharedServerState.status === 'running'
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
  let inputDeviceSummary = $derived(
    audioDeviceError
      ? 'Microphone unavailable'
      : inputDevices.find((device) => device.id === settings.selectedDeviceId)?.label ?? 'Default input'
  );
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
  let gpuPackSummary = $derived(
    gpuPackActionError
      ? 'GPU setup failed'
      : !gpuPackState
        ? 'Checking…'
        : gpuPackState.status === 'unavailable'
          ? 'Unavailable · CPU remains available'
          : gpuPackState.status === 'missing'
            ? 'Not installed · CPU remains available'
            : gpuPackState.status === 'downloading'
              ? `Downloading · ${getGpuPackProgress(gpuPackState)}%`
              : gpuPackState.status === 'validating'
                ? 'Verifying files…'
                : gpuPackState.status === 'ready'
                  ? sharedServerState?.runtime?.pack_id === gpuPackState.packId
                    ? sharedServerState.runtime?.effective_device === 'cuda'
                      ? 'Installed · GPU active'
                      : sharedServerState.runtime?.effective_device === 'cpu'
                        ? 'Installed · CPU fallback'
                        : 'Installed · device not reported'
                    : gpuFallbackWarning
                      ? 'GPU unavailable — running on CPU'
                      : 'Installed · restart Eve to use'
                  : gpuPackState.code === 'busy'
                    ? 'In use · cannot modify'
                    : gpuPackState.code === 'insufficient_space'
                      ? 'Insufficient space'
                      : gpuPackState.retryable
                        ? 'Setup failed · retry available'
                        : 'GPU setup failed'
  );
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
  let hotwordsSummary = $derived(
    !hotwordsSupported
      ? 'Unavailable for current model'
      : `${settings.hotwordsEnabled ? 'On' : 'Off'} · ${hotwordCount} ${hotwordCount === 1 ? 'term' : 'terms'}`
  );

  // Check visibility: should a setting be shown based on visible_when?
  function isVisible(setting: ServerSetting<unknown>): boolean {
    if (!setting.visible_when) return true;
    return Object.entries(setting.visible_when).every(
      ([k, v]) => getSettingValue(k) === v
    );
  }

  // Check if there are pending changes that require engine reload
  function hasPendingReloadChanges(): boolean {
    if (!serverSettings) return false;
    return Object.entries(pendingEngine).some(([key, value]) => {
      const setting = serverSettings![key];
      return setting?.requires_reload && setting.value !== value;
    });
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

  function whisperLanguageLabel(code: string): string {
    try {
      const label = whisperLanguageNames.of(code);
      return label ? `${label} (${code})` : code;
    } catch {
      return code;
    }
  }

  function toDropdownOptions(
    options: Array<ServerSettingOption<unknown>>,
    mapLabelAndValue?: (option: ServerSettingOption<unknown>) => Pick<EveDropdownOption, 'value' | 'label'>,
  ): EveDropdownOption[] {
    return options.map((option) => {
      const mapped = mapLabelAndValue?.(option);
      return {
        value: mapped?.value ?? String(option.value),
        label: mapped?.label ?? option.label,
        disabled: option.disabled,
        description: option.reason,
      };
    });
  }

  function toWhisperLanguageOptions(): EveDropdownOption[] {
    const options = [...getOptions('whisper_language')];
    const currentValue = getSettingValue<unknown>('whisper_language');
    if (options.length === 0) options.push({ value: null, label: 'Auto detect' });
    if (
      typeof currentValue === 'string'
      && currentValue.trim().length > 0
      && !options.some((option) => option.value === currentValue)
    ) {
      options.push({ value: currentValue, label: currentValue, disabled: true });
    }

    return toDropdownOptions(options, (option) => {
      if (option.value === null) {
        return { value: WHISPER_LANGUAGE_AUTO_VALUE, label: 'Auto detect' };
      }
      const code = String(option.value);
      return { value: code, label: whisperLanguageLabel(code) };
    });
  }

  function whisperLanguageDropdownValue(): string {
    const value = getSettingValue<unknown>('whisper_language');
    return value === null || value === undefined ? WHISPER_LANGUAGE_AUTO_VALUE : String(value);
  }

  function selectWhisperLanguage(value: string): void {
    updateEngineSetting(
      'whisper_language',
      value === WHISPER_LANGUAGE_AUTO_VALUE ? null : value,
    );
  }

  function formatEstimatedDuration(seconds: number): string {
    if (seconds < 60) {
      return `~${seconds}s`;
    }
    if (seconds < 120) {
      return `~${(seconds / 60).toFixed(1)} min`;
    }
    return `~${Math.round(seconds / 60)} min`;
  }

  function estimatedDurationTooltip(info: NonNullable<EngineStatus['info']>): string {
    const vram = info.gpu_vram_gb != null ? `${info.gpu_vram_gb.toFixed(1)} GB` : 'available';
    return [
      `${info.name} allocates GPU memory proportional to recording length.`,
      `The longer a recording runs, the more VRAM it needs.`,
      ``,
      `This estimate is derived from your GPU's ${vram} total VRAM`,
      `minus the model's base memory footprint, divided by its`,
      `per-second memory growth rate.`,
      ``,
      `Actual limits may vary depending on other GPU workloads.`,
    ].join('\n');
  }

  function formatGpuPackSize(bytes: number): string {
    const mib = bytes / (1024 * 1024);
    return `${bytes.toLocaleString()} bytes (${mib.toFixed(0)} MiB)`;
  }

  function getGpuPackProgress(state: Extract<GpuPackState, { status: 'downloading' }>): number {
    if (state.totalBytes <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((state.receivedBytes / state.totalBytes) * 100)));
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

  async function confirmRemoveModels(): Promise<void> {
    if (modelRemovalOperating) return;
    modelRemovalOperating = true;
    modelRemovalMessage = '';
    modelRemovalOfferDownload = false;
    try {
      const result = await window.murmurMain.removeDownloadedModels();
      modelRemovalMessage = describeModelRemoval(result, modelCatalog);
      modelRemovalOfferDownload = result.status === 'done' && result.removed.length > 0;
    } catch {
      modelRemovalMessage = MODEL_REMOVAL_FAILED_MESSAGE;
    } finally {
      modelRemovalOperating = false;
      if (activeSheet === 'removeModels') closeSettingsSheet();
    }
  }

  function promptRemoveGpuPack(): void {
    if (gpuPackOperating) return;
    gpuPackActionError = '';
    activeSheet = 'removeGpuPack';
  }

  async function confirmRemoveGpuPack(): Promise<void> {
    if (gpuPackOperating) return;
    gpuPackOperating = true;
    gpuPackActionError = '';
    try {
      closeSettingsSheet();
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

  async function loadCoreSettings() {
    try {
      const loadedSettings = await window.murmurMain.getSettings();
      settings = loadedSettings;
      settingsLoaded = true;

      const displayNames = await Promise.allSettled([
        window.murmurMain.getHotkeyDisplayName(loadedSettings.hotkey),
        window.murmurMain.getHotkeyDisplayName(loadedSettings.longHotkey),
      ]);
      if (displayNames[0].status === 'fulfilled') {
        hotkeyDisplayName = displayNames[0].value;
      }
      if (displayNames[1].status === 'fulfilled') {
        longHotkeyDisplayName = displayNames[1].value;
      }
    } catch (error) {
      console.error('Failed to load settings:', error);
      settingsLoaded = true;
      toast('Failed to load saved settings', 'error');
    }
  }

  function loadServerSettings(): Promise<boolean> {
    const patch = enginePreparationPatch;
    const isCurrent = () => enginePreparationPatch === patch;
    const pendingRead = serverSettingsRead;
    if (pendingRead) {
      // A busy read is not a failed read. Wait for its completion event, then
      // obtain a fresh snapshot if this transaction has not been invalidated.
      return pendingRead.then(() => isCurrent() ? loadServerSettings() : false);
    }
    serverSettingsLoading = true;
    const read = (async (): Promise<boolean> => {
      try {
        const serverData = await window.murmurMain.getServerSettings();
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
        serverSettingsLoading = false;
      }
    })();
    serverSettingsRead = read;
    const releaseRead = () => {
      if (serverSettingsRead === read) serverSettingsRead = null;
    };
    void read.then(releaseRead, releaseRead);
    return read;
  }

  async function loadAudioDevices() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(track => track.stop());
      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = devices.filter(d => d.kind === 'audioinput');

      inputDevices = [
        { id: 'default', label: 'Default' },
        ...audioInputs
          .filter(d => d.deviceId !== 'default') // Avoid duplicate default
          .map(d => ({
            id: d.deviceId,
            label: d.label || `Microphone ${d.deviceId.slice(0, 8)}`,
          })),
      ];
      audioDeviceError = '';
    } catch (err) {
      console.error('Failed to enumerate audio devices:', err);
      const code = err instanceof DOMException ? err.name : 'AudioCaptureError';
      audioDeviceError = formatReadinessMessage(getReadinessMessage(`audio_capture_${code}`));
    } finally {
      isLoadingDevices = false;
    }
  }

  onMount(() => {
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

    void loadCoreSettings();
    void loadServerSettings();
    void loadAudioDevices();
    void window.murmurMain.getAppVersion()
      .then((version) => (appVersion = version))
      .catch((error) => console.error('Failed to load app version:', error));

    return () => {
      active = false;
      removeGpuPackListener();
    };
  });

  $effect(() => {
    const state = sharedServerState;
    const revision = sharedServerRevision;
    const sharedStateChanged = revision !== lastSyncedServerRevision;
    lastSyncedServerRevision = revision;
    if (shouldClearServerSettings(state)) {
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
        pendingEngine = recovery.pending;
        enginePreparationRequested = recovery.requested;
        enginePreparationActive = recovery.active;
        enginePreparationObserved = recovery.observed;
        enginePreparationPatch = {};
        engineApplying = recovery.applying;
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

  async function updateSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
    const previous = settings[key];
    settings[key] = value;
    try {
      await window.murmurMain.updateSetting(key, value);
    } catch {
      if (settings[key] === value) {
        settings[key] = previous;
      }
      toast('Eve could not save that setting', 'error');
    }
  }

  async function updateLaunchOnBoot(enabled: boolean) {
    const previous = settings.launchOnBoot;
    settings.launchOnBoot = enabled;
    try {
      await window.murmurMain.updateSetting('launchOnBoot', enabled);
    } catch {
      settings.launchOnBoot = previous;
      toast('Eve could not update launch on boot', 'error');
    }
  }

  async function deleteAllEveData() {
    if (dataResetPending) return;
    dataResetPending = true;
    try {
      dataResetPending = await window.murmurMain.deleteAllEveData();
    } catch {
      dataResetPending = false;
      toast('Eve could not start the data reset', 'error');
    }
  }

  async function openDiagnosticLogFolder() {
    try {
      if (await window.murmurMain.openDiagnosticLogFolder()) return;
    } catch {
      // Use the same message when the folder or the IPC call is unavailable.
    }
    toast('Eve could not open the log folder', 'error');
  }

  function updateHotwordsCsl(value: string) {
    vocabularyDraft = value;
    hotwordsFileMessage = '';
  }

  function openModelSheet(): void {
    activeSheet = 'model';
  }

  function openVocabularySheet(): void {
    vocabularyDraft = settings.hotwordsCsl;
    vocabularyEnabledDraft = settings.hotwordsEnabled;
    hotwordsFileMessage = '';
    activeSheet = 'vocabulary';
  }

  function closeSettingsSheet(): void {
    activeSheet = null;
  }

  function saveVocabulary(): void {
    updateSetting('hotwordsCsl', formatHotwordsCsl(parseHotwordsCsl(vocabularyDraft)));
    updateSetting('hotwordsEnabled', vocabularyEnabledDraft);
    closeSettingsSheet();
  }

  async function restartServer(): Promise<void> {
    if (!canRestartServer) return;
    serverRestarting = true;
    try {
      await window.murmurMain.restartServer();
    } catch {
      toast('Eve could not restart the speech server', 'error');
    } finally {
      serverRestarting = false;
    }
  }

  function openHotkeyCapture(target: 'quick' | 'long') {
    hotkeyCaptureTarget = target;
    isHotkeyModalOpen = true;
  }

  function handleHotkeyCapture(hotkey: Hotkey, displayName: string) {
    isHotkeyModalOpen = false;
    if (hotkeyCaptureTarget === 'long') {
      settings.longHotkey = hotkey;
      longHotkeyDisplayName = displayName;
      window.murmurMain.updateSetting('longHotkey', hotkey);
    } else {
      settings.hotkey = hotkey;
      hotkeyDisplayName = displayName;
      window.murmurMain.updateSetting('hotkey', hotkey);
    }
  }

  function handleHotkeyCancel() {
    isHotkeyModalOpen = false;
  }

  async function resetHotkey() {
    settings.hotkey = { ...DEFAULT_HOTKEY };
    hotkeyDisplayName = await window.murmurMain.getHotkeyDisplayName(DEFAULT_HOTKEY);
    window.murmurMain.updateSetting('hotkey', DEFAULT_HOTKEY);
  }

  async function resetLongHotkey() {
    settings.longHotkey = { ...DEFAULT_LONG_HOTKEY };
    longHotkeyDisplayName = await window.murmurMain.getHotkeyDisplayName(DEFAULT_LONG_HOTKEY);
    window.murmurMain.updateSetting('longHotkey', DEFAULT_LONG_HOTKEY);
  }

  async function importHotwords() {
    const imported = await window.murmurMain.importHotwordsFromFile();
    if (imported === null) {
      return;
    }

    const normalized = formatHotwordsCsl(parseHotwordsCsl(imported));
    updateHotwordsCsl(normalized);
    hotwordsFileMessage = `Imported ${parseHotwordsCsl(normalized).length} terms`;
  }

  async function exportHotwords(value = vocabularyDraft) {
    const ok = await window.murmurMain.exportHotwordsToFile(value);
    hotwordsFileMessage = ok ? 'Exported hotwords list' : 'Export canceled';
  }

  async function copyVersionToClipboard() {
    const versionLabel = `v${appVersion}`;
    try {
      await window.murmurMain.copyToClipboard(versionLabel);
      toast(`Copied ${versionLabel}`);
    } catch {
      toast('Could not copy the version', 'error');
    }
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

    try {
      // Svelte $state objects are Proxies; IPC requires plain cloneable values.
      const patch = Object.fromEntries(Object.entries(requestedPatch));
      const response = await window.murmurMain.updateServerSettings(patch);
      serverSettings = response.settings;
      modelCatalog = response.model_catalog ?? [];
      engineStatus = response.engine_status;
      settingsEngineRevision = sharedServerRevision;
      if (response.reload_started) {
        enginePreparationPatch = patch;
        enginePreparationRequested = true;
        enginePreparationActive = true;
        enginePreparationObserved = response.engine_status.status === 'loading' || !!response.engine_status.pending;
        if (!enginePreparationObserved) {
          await confirmEnginePreparationStatus();
        }
      } else if (response.engine_status.status === 'ready' && !response.engine_status.pending) {
        if (engineSettingsPatchMatches(patch, serverSettings)) {
          pendingEngine = clearAppliedEngineSettings(pendingEngine, patch);
        }
      }
    } catch (error) {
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
      engineApplying = false;
    }
  }

  function finishEnginePreparation(message = ''): void {
    enginePreparationRequested = false;
    enginePreparationActive = false;
    enginePreparationObserved = false;
    enginePreparationPatch = {};
    engineApplyError = message;
  }

  async function confirmEnginePreparationStatus(): Promise<void> {
    if (refreshingCommittedSettings) return;
    refreshingCommittedSettings = true;
    // Consume the reactive trigger before the read. A new loading transition can
    // re-arm it, but a ready mismatch or failed read cannot retrigger it forever.
    enginePreparationRequested = false;
    const patch = enginePreparationPatch;
    const isCurrent = () => enginePreparationPatch === patch;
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
      finishEnginePreparation();
    } finally {
      refreshingCommittedSettings = false;
    }
  }

  $effect(() => {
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

</script>

<PrimaryPage page="settings" scrollOwner="settings-page" contentClass="pb-6">
  <div class="settings-view">
    {#if settingsLoaded}
      <header class="settings-page-header" data-r style="--r: 0">
        <h1>Settings</h1>
        <span class="settings-mono">saved as you go</span>
      </header>

      <SettingsSection title="Dictation" id="settings-dictation" revealOrder={1}>
        <SettingsRow label="Quick" description="Start or stop quick dictation. Click to record a new hotkey.">
          <button type="button" class="settings-link settings-hotkey" onclick={() => openHotkeyCapture('quick')}>
            {hotkeyDisplayName}
          </button>
          {#if isHotkeyChanged}
            <button type="button" class="settings-link settings-secondary-link" onclick={resetHotkey} aria-label="Reset quick hotkey to Ctrl+Win">reset</button>
          {/if}
        </SettingsRow>
        <SettingsRow label="Long" description="Start or stop long dictation. Click to record a new hotkey.">
          <button type="button" class="settings-link settings-hotkey" onclick={() => openHotkeyCapture('long')}>
            {longHotkeyDisplayName}
          </button>
          {#if isLongHotkeyChanged}
            <button type="button" class="settings-link settings-secondary-link" onclick={resetLongHotkey} aria-label="Reset long hotkey to Ctrl+Shift+Win">reset</button>
          {/if}
        </SettingsRow>
        <SettingsRow label="Shortcut" description="Choose hold-to-talk or toggle activation.">
          <div class="settings-segments" role="group" aria-label="Shortcut activation">
            {#each ACTIVATION_OPTIONS as option}
              <button
                type="button"
                class="settings-segment"
                class:selected={settings.holdToTalk === option.value}
                aria-pressed={settings.holdToTalk === option.value}
                onclick={() => updateSetting('holdToTalk', option.value)}
              >{option.label}</button>
            {/each}
          </div>
        </SettingsRow>
        <SettingsRow label="Microphone" description={audioDeviceError || 'Select the microphone used for recording.'}>
          <EveDropdown
            label="Input device"
            value={settings.selectedDeviceId}
            options={inputDevices.map((device) => ({ value: device.id, label: device.label }))}
            onchange={(value) => updateSetting('selectedDeviceId', value)}
            disabled={isLoadingDevices}
            class="settings-device-dropdown"
          />
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="Output" id="settings-output" revealOrder={2}>
        <SettingsRow label="Text" description="Add a final period or trailing space. Line breaks turn “new line” and “new paragraph” into breaks.">
          <div class="settings-segments" role="group" aria-label="Text options">
            {#each TEXT_OPTIONS as option}
              <button
                type="button"
                class="settings-segment"
                class:selected={settings[option.key]}
                aria-pressed={settings[option.key]}
                aria-label={option.ariaLabel}
                onclick={() => updateSetting(option.key, !settings[option.key])}
              >{option.label}</button>
            {/each}
          </div>
        </SettingsRow>
        <SettingsRow label="Delivery" description="Choose what happens to finished text and your clipboard.">
          <EveDropdown
            label="Delivery"
            value={settings.delivery}
            options={DELIVERY_OPTIONS}
            onchange={(value) => updateSetting('delivery', value as DeliveryMode)}
          />
        </SettingsRow>
        <SettingsRow label="Vocabulary" description="Edit custom recognition terms, or import and export them.">
          <button type="button" class="settings-link settings-value-link" onclick={openVocabularySheet}>
            {hotwordsSupported ? (settings.hotwordsEnabled ? hotwordCount + ' terms' : 'off') : 'unavailable'} <span class="settings-chevron" aria-hidden="true">›</span>
          </button>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="Engine" id="settings-engine" revealOrder={3}>
        <SettingsRow label="Speech model" description="Choose and prepare a speech model.">
          <button type="button" class="settings-link settings-model-link" onclick={openModelSheet}>
            <span>{speechModelSummary}</span><span class="settings-chevron" aria-hidden="true">›</span>
          </button>
        </SettingsRow>
        {#if engineFailureMessage}
          <p data-settings-readiness role="alert" class="settings-engine-message" data-state="error">{engineFailureMessage}</p>
        {:else if enginePendingMessage}
          <p data-settings-readiness class="settings-engine-message" data-state="pending">{enginePendingMessage}</p>
        {/if}

        <div data-gpu-pack-card class="settings-gpu-support">
          <div class="settings-gpu-heading">
            <span>Optional GPU support</span>
            {#if gpuPackState?.status === 'downloading'}
              <span>{getGpuPackProgress(gpuPackState)}%</span>
            {:else if gpuPackState?.status === 'missing'}
              <div class="settings-gpu-actions">
              <button
                type="button"
                data-gpu-pack-action
                class="settings-link settings-gpu-action"
                onclick={installGpuPack}
                disabled={gpuPackOperating}
                aria-busy={gpuPackOperating}
              >
                {gpuPackOperating ? 'starting…' : 'download GPU support'}
              </button>
                <button
                  type="button"
                  data-gpu-pack-remove
                  class="settings-link settings-gpu-action"
                  onclick={promptRemoveGpuPack}
                  disabled={gpuPackOperating}
                  aria-busy={gpuPackOperating}
                >
                  remove
                </button>
              </div>
            {:else if gpuPackState?.status === 'ready'}
              <div class="settings-gpu-actions">
                <button
                  type="button"
                  data-gpu-pack-repair
                  class="settings-link settings-gpu-action"
                  onclick={repairGpuPack}
                  disabled={gpuPackOperating}
                  aria-busy={gpuPackOperating}
                >
                  {gpuPackOperating ? 'working…' : 'repair'}
                </button>
                <button
                  type="button"
                  data-gpu-pack-remove
                  class="settings-link settings-gpu-action"
                  onclick={promptRemoveGpuPack}
                  disabled={gpuPackOperating}
                  aria-busy={gpuPackOperating}
                >
                  remove
                </button>
              </div>
            {:else if gpuPackState?.status === 'failed'}
              <div class="settings-gpu-actions">
                {#if gpuPackState.code === 'pack_invalid' || gpuPackState.code === 'integrity_failed'}
                  <button type="button" data-gpu-pack-repair class="settings-link settings-gpu-action"
                    onclick={repairGpuPack} disabled={gpuPackOperating} aria-busy={gpuPackOperating}>
                    {gpuPackOperating ? 'working…' : 'repair'}
                  </button>
                {:else if gpuPackState.retryable}
                <button
                  type="button"
                  data-gpu-pack-action
                  class="settings-link settings-gpu-action"
                  onclick={installGpuPack}
                  disabled={gpuPackOperating}
                  aria-busy={gpuPackOperating}
                >
                  {gpuPackOperating ? 'starting…' : 'try again'}
                </button>
                {/if}
                  <button
                    type="button"
                    data-gpu-pack-remove
                    class="settings-link settings-gpu-action"
                    onclick={promptRemoveGpuPack}
                    disabled={gpuPackOperating}
                    aria-busy={gpuPackOperating}
                  >
                    remove
                  </button>
              </div>
            {/if}
          </div>
          <p data-gpu-pack-status>
            {#if !gpuPackState}
              Checking GPU support…
            {:else if gpuPackState.status === 'unavailable'}
              GPU support is unavailable; CPU remains available.
            {:else if gpuPackState.status === 'missing'}
              CUDA support is not installed; CPU remains available.
            {:else if gpuPackState.status === 'downloading'}
              Downloading {formatGpuPackSize(gpuPackState.receivedBytes)} of {formatGpuPackSize(gpuPackState.totalBytes)}.
            {:else if gpuPackState.status === 'validating'}
              Verifying downloaded GPU files…
            {:else if gpuPackState.status === 'ready'}
              {sharedServerState?.runtime?.pack_id === gpuPackState.packId
                ? sharedServerState.runtime?.effective_device === 'cuda'
                  ? 'Installed · GPU active.'
                  : sharedServerState.runtime?.effective_device === 'cpu'
                    ? 'Installed · CPU fallback is active. Your device preference is unchanged.'
                    : 'Installed · the speech server has not reported its active device.'
                : gpuFallbackWarning
                  ? gpuFallbackWarning.message
                  : 'Installed · restart Eve to use GPU support.'}
            {:else if gpuPackState.code === 'busy'}
              Another operation or running speech server is using GPU support. Stop the server through its owner, then retry.
            {:else if gpuPackState.code === 'insufficient_space'}
              Not enough disk space to install GPU support. Free space on the application data drive, then retry.
            {:else if gpuPackState.code === 'space_unknown'}
              Could not verify available disk space. Check that application storage is available, then retry.
            {:else if gpuPackState.code === 'integrity_failed' || gpuPackState.code === 'pack_invalid'}
              GPU files did not pass integrity checks.
            {:else if gpuPackState.code === 'download_failed'}
              The GPU support download was interrupted.
            {:else}
              Eve could not verify GPU support.
            {/if}
          </p>
          {#if gpuPackState?.status === 'downloading'}
            <progress value={getGpuPackProgress(gpuPackState)} max="100" aria-label="GPU support download progress"></progress>
          {/if}
          {#if gpuPackActionError}<p role="alert">{gpuPackActionError}</p>{/if}
          <p class="settings-note">Runtime: {currentRuntimeSummary}. Installing support does not change the selected device.</p>
        </div>

        <SettingsGroup
          title="Advanced"
          id="advanced-settings-heading"
          variant="content"
          collapsible
          summary={advancedSettingsSummary}
          open={advancedSettingsNeedAttention}
        >
          <div data-advanced-settings class="settings-advanced">
            <SettingsRow label="Downloaded models" description="Free disk space used by speech models Eve downloaded.">
              <button type="button" data-model-remove class="settings-link" onclick={() => activeSheet = 'removeModels'} disabled={modelRemovalOperating}>
                {modelRemovalOperating ? 'removing…' : 'remove downloaded models'}
              </button>
            </SettingsRow>
            {#if modelRemovalMessage}
              <p data-model-removal-status role="status" class="settings-note">
                {modelRemovalMessage}
                {#if modelRemovalOfferDownload}
                  <button type="button" class="settings-link" onclick={openModelSheet}>choose model</button>
                {/if}
              </p>
            {/if}
            {#if !serverConnected}
              <p class="settings-note">Language settings are available once speech setup finishes.</p>
            {:else if !serverSettings}
              <p class="settings-note">Loading speech settings…</p>
            {:else}
              <div id="compatibility-controls" data-compatibility-controls>
                {#if serverSettings.whisper_language && isVisible(serverSettings.whisper_language)}
                  <SettingsRow label="Language" description={serverSettings.whisper_language.description ?? 'Language hint for transcription.'}>
                    <EveDropdown
                      label={serverSettings.whisper_language.label}
                      value={whisperLanguageDropdownValue()}
                      options={toWhisperLanguageOptions()}
                      onchange={selectWhisperLanguage}
                    />
                  </SettingsRow>
                {/if}
              </div>
            {/if}
          </div>
        </SettingsGroup>

        <SettingsGroup
          title="Troubleshooting"
          id="troubleshooting-heading"
          variant="content"
          collapsible
          summary={troubleshootingSummary}
          open={troubleshootingNeedsAttention}
        >
          <div data-settings-troubleshooting class="settings-troubleshooting">
            <SettingsRow label="Server" description={serverStatusLabel}>
              <div class="settings-server-inline" data-state={$serverStatusState.phase}>
                <span class="settings-state-mark" aria-hidden="true"></span>
                <span>{serverStatusLabel}</span>
                <button type="button" class="settings-link settings-secondary-link settings-server-restart" onclick={restartServer} disabled={!canRestartServer} aria-label="Restart managed speech server">
                  {serverRestarting ? 'restarting…' : 'restart'}
                </button>
              </div>
            </SettingsRow>
            {#if serverConnected && serverSettings}
              <div data-engine-internals>
                {#if serverSettings.whisper_device && isVisible(serverSettings.whisper_device)}
                  <SettingsRow label="Device" description="Hardware device used for speech inference.">
                    <EveDropdown
                      label="Whisper device"
                      value={String(getSettingValue('whisper_device') ?? serverSettings.whisper_device.value)}
                      options={toDropdownOptions(getOptions('whisper_device'))}
                      onchange={(value) => updateEngineSetting('whisper_device', value)}
                    />
                  </SettingsRow>
                {/if}
                {#if serverSettings.whisper_compute_type}
                  <SettingsRow label="Precision" description={serverSettings.whisper_compute_type.description ?? 'Numeric precision used by the speech engine.'}>
                    <EveDropdown
                      label={serverSettings.whisper_compute_type.label}
                      value={String(getSettingValue('whisper_compute_type') ?? serverSettings.whisper_compute_type.value)}
                      options={toDropdownOptions(getWhisperComputeOptions())}
                      onchange={(value) => updateEngineSetting('whisper_compute_type', value)}
                    />
                  </SettingsRow>
                {/if}
              </div>
              {#if sharedEngineStatus}
                <div data-engine-status class="settings-engine-details">
                  <div class="settings-engine-summary">
                    <span>Speech model: {getServerStatusPhase(currentServerSnapshot) === 'error' || sharedEngineStatus.status === 'error' ? 'needs attention' : sharedEngineStatus.status === 'ready' && (!sharedEngineStatus.pending || sharedEngineStatus.pending.status === 'error') ? 'ready' : 'preparing'}</span>
                    {#if sharedEngineStatus.info}
                      <span>~{sharedEngineStatus.info.model_size_gb} GB model</span>
                    {/if}
                  </div>
                  {#if engineFailure}
                    <span>{engineFailure.formatted}</span>
                  {:else if sharedEngineStatus.pending && sharedEngineStatus.pending.status !== 'error'}
                    {@const download = currentServerSnapshot?.modelDownload}
                    <span>{formatReadinessMessage(getReadinessMessage(getModelProgressPhase(download) ?? 'loading', { percent: download?.progress_percent }))}</span>
                  {/if}
                  {#if sharedEngineStatus.info}
                    {#if sharedEngineStatus.info.gpu_vram_gb != null}
                      <span title={sharedEngineStatus.info.gpu_name ?? 'GPU'}>{sharedEngineStatus.info.gpu_name ?? 'GPU'} · {sharedEngineStatus.info.gpu_vram_gb.toFixed(1)} GB VRAM</span>
                    {/if}
                    {#if sharedEngineStatus.info.estimated_max_duration_s != null}
                      <span title={estimatedDurationTooltip(sharedEngineStatus.info)}>Estimated max recording: {formatEstimatedDuration(sharedEngineStatus.info.estimated_max_duration_s)}</span>
                    {/if}
                  {/if}
                </div>
              {/if}
            {/if}
            <div data-server-diagnostics class="settings-diagnostics">
              <SettingsRow label="Save diagnostic logs">
                <Toggle
                  enabled={settings.diagnosticLogs}
                  onchange={(value) => updateSetting('diagnosticLogs', value)}
                  label="Save diagnostic logs"
                />
              </SettingsRow>
              <SettingsRow label="Diagnostic log folder">
                <button type="button" class="settings-link" onclick={openDiagnosticLogFolder}>Open log folder</button>
              </SettingsRow>
              <p class="settings-note">
                Keep up to three small log files on this device to help troubleshoot startup and speech setup.
                The files contain no dictation, audio, clipboard contents, or personal file paths.
                Turning this off stops new entries. Delete all Eve data removes the files.
              </p>
              <ServerView />
            </div>
          </div>
        </SettingsGroup>

        {#if serverConnected && serverSettings}
          {#if hasPendingCompatibilityChanges(pendingEngine, stagedPreset)}
            <div data-compatibility-footer class="settings-pending-actions">
              <p>These changes require reloading the speech model.</p>
              {#if !stagedPreset}
                <div class="settings-action-row">
                  <button type="button" class="settings-link" onclick={() => applyEngineSettings()} disabled={engineApplying || enginePreparationActive || refreshingCommittedSettings}>
                    {engineApplying || enginePreparationActive ? 'preparing…' : preparationFailed ? 'retry changes' : 'apply changes'}
                  </button>
                  <button type="button" class="settings-link settings-secondary-link" onclick={revertEngineSettings} disabled={engineApplying || engineRevertDisabled}>revert</button>
                </div>
              {/if}
              {#if engineApplyError}<p role="alert" data-state="error">{engineApplyError}</p>{/if}
            </div>
          {/if}
        {/if}
      </SettingsSection>

      <SettingsSection title="App" id="settings-app" revealOrder={4}>
        <SettingsRow label="Open at login" description="Start Eve when you sign in to Windows.">
          <Toggle enabled={settings.launchOnBoot} onchange={(value) => void updateLaunchOnBoot(value)} label="Open at login" />
        </SettingsRow>
        <SettingsRow label="Start in tray" description="Open Eve minimized to the system tray.">
          <Toggle enabled={settings.startMinimized} onchange={(value) => updateSetting('startMinimized', value)} label="Start in tray" />
        </SettingsRow>
        <SettingsRow label="Appearance" description="Choose a dark or light window theme.">
          <div class="settings-segments" role="group" aria-label="Appearance">
            <button type="button" class="settings-segment" class:selected={settings.appearance === 'dark'} aria-pressed={settings.appearance === 'dark'} onclick={() => updateSetting('appearance', 'dark')}>dark</button>
            <button type="button" class="settings-segment" class:selected={settings.appearance === 'light'} aria-pressed={settings.appearance === 'light'} onclick={() => updateSetting('appearance', 'light')}>light</button>
          </div>
        </SettingsRow>
        <SettingsGroup
          title="Advanced"
          id="app-advanced-heading"
          variant="content"
          collapsible
          summary={settings.checkForUpdates ? 'Daily update check on' : 'Daily update check off'}
        >
          <SettingsRow
            label="Check for updates"
            description="Check GitHub Releases once a day for new Eve versions. GitHub sees your IP address and that Eve is running; no other identifiers or telemetry are sent."
          >
            <Toggle
              enabled={settings.checkForUpdates}
              onchange={(value) => updateSetting('checkForUpdates', value)}
              label="Check for updates"
            />
          </SettingsRow>
          <SettingsRow
            label="Delete all Eve data"
            description="Erase your Eve profile and remove optional GPU support, then restart Eve."
          >
            <button type="button" class="settings-link" onclick={deleteAllEveData} disabled={dataResetPending}>
              Delete all Eve data
            </button>
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>

      <footer data-settings-about class="settings-footer" data-r style="--r: 5">
        <span class="settings-mono">EVE · v{appVersion}</span>
        <button type="button" class="settings-link" onclick={copyVersionToClipboard} aria-label={'Copy Eve version ' + appVersion}>copy version</button>
        <span class="settings-footer-spacer"></span>
        {#if onRunSetup}
          <button type="button" class="settings-link" onclick={onRunSetup}>Run setup again</button>
        {/if}
        <button type="button" class="settings-link" onclick={onReplayIntro}>replay intro</button>
      </footer>
    {:else}
      <SettingsSkeleton />
    {/if}
  </div>
</PrimaryPage>

<SpeechModelSelectionSheet
  open={activeSheet === 'model'}
  serverAvailable={serverConnected && serverSettings !== null}
  presets={speechModelPresets}
  selected={selectedPreset}
  selectedNeedsApply={stagedPreset !== null && !presetMatchesReadyEngine(stagedPreset, sharedEngineStatus)}
  engineStatus={sharedEngineStatus}
  modelDownload={currentServerSnapshot?.modelDownload}
  {preparationFailed}
  preparationActive={enginePreparationActive}
  applying={engineApplying || refreshingCommittedSettings}
  canRevert={stagedPreset !== null}
  revertDisabled={engineApplying || engineRevertDisabled}
  errorMessage={engineApplyError}
  onClose={closeSettingsSheet}
  onUse={selectPreset}
  onRevert={revertEngineSettings}
/>

<SettingsBottomSheet
  open={activeSheet === 'vocabulary'}
  title="Vocabulary"
  description="Names and terms Eve should recognize. Use one term per line."
  onClose={closeSettingsSheet}
>
  {#if activeSheet === 'vocabulary'}
    {#if !hotwordsSupported}
      <p class="settings-note" role="status">Vocabulary hints are unavailable for the current speech model.</p>
    {/if}
    <label for="settings-vocabulary" class="settings-sheet-label">Vocabulary terms</label>
    <textarea
      id="settings-vocabulary"
      data-sheet-initial-focus={hotwordsSupported ? '' : undefined}
      value={vocabularyDraft}
      oninput={(event) => updateHotwordsCsl(event.currentTarget.value)}
      rows="7"
      disabled={!hotwordsSupported}
      aria-describedby="settings-vocabulary-help settings-vocabulary-count"
      class="settings-vocabulary-editor"
      placeholder="One term per line"
    ></textarea>
    <p id="settings-vocabulary-help" class="settings-note">Add names, acronyms, and product terms that are often transcribed incorrectly. Large lists can reduce recognition quality.</p>
    <SettingsRow label="Use vocabulary" description="Bias recognition toward the terms above.">
      <Toggle enabled={vocabularyEnabledDraft && hotwordsSupported} onchange={(value) => vocabularyEnabledDraft = value} label="Use vocabulary" disabled={!hotwordsSupported} />
    </SettingsRow>
    <p id="settings-vocabulary-count" class="settings-vocabulary-count" role="status">
      {vocabularyCount} {vocabularyCount === 1 ? 'term' : 'terms'}
      {#if vocabularyHasOverflowWarning} · Recognition quality may degrade with a long list.{/if}
    </p>
    {#if hotwordsFileMessage}<p class="settings-note" role="status">{hotwordsFileMessage}</p>{/if}
    <div class="settings-action-row settings-vocabulary-actions">
      <button type="button" class="settings-link" onclick={importHotwords} disabled={!hotwordsSupported}>import</button>
      <button type="button" class="settings-link" onclick={() => void exportHotwords()} disabled={!hotwordsSupported}>export</button>
      <span class="settings-footer-spacer"></span>
      <button type="button" class="settings-link settings-secondary-link" onclick={closeSettingsSheet}>cancel</button>
      <button type="button" class="settings-primary-action" onclick={saveVocabulary}>done</button>
    </div>
  {/if}
</SettingsBottomSheet>

<SettingsBottomSheet
  open={activeSheet === 'removeGpuPack'}
  title="Remove GPU support?"
  description="Remove downloaded GPU support files. Eve will use CPU for speech recognition until GPU support is downloaded again."
  onClose={closeSettingsSheet}
>
  {#if activeSheet === 'removeGpuPack'}
    <p class="settings-note">
      This removes local CUDA components. Your settings and downloaded models are not changed.
    </p>
    <div class="settings-action-row settings-gpu-remove-actions">
      <span class="settings-footer-spacer"></span>
      <button
        type="button"
        class="settings-link settings-secondary-link"
        onclick={closeSettingsSheet}
        disabled={gpuPackOperating}
        data-sheet-initial-focus
      >
        cancel
      </button>
      <button
        type="button"
        data-gpu-pack-confirm-remove
        class="settings-primary-action"
        onclick={confirmRemoveGpuPack}
        disabled={gpuPackOperating}
        aria-busy={gpuPackOperating}
      >
        {gpuPackOperating ? 'removing…' : 'remove'}
      </button>
    </div>
  {/if}
</SettingsBottomSheet>

<SettingsBottomSheet
  open={activeSheet === 'removeModels'}
  title="Remove downloaded models?"
  description="Delete the speech models Eve downloaded to free disk space."
  onClose={closeUnlessRemoving(() => modelRemovalOperating, closeSettingsSheet)}
>
  {#if activeSheet === 'removeModels'}
    <p class="settings-note">
      Eve deletes only model folders it created itself. It keeps the model dictation is using and any model that was
      already in the shared Hugging Face cache. Other apps may also use a model Eve downloaded; they would download it again.
      A removed model downloads again when you choose it under Speech model.
    </p>
    <div class="settings-action-row">
      <span class="settings-footer-spacer"></span>
      <button type="button" class="settings-link settings-secondary-link" onclick={closeSettingsSheet} disabled={modelRemovalOperating} data-sheet-initial-focus>
        cancel
      </button>
      <button type="button" data-model-confirm-remove class="settings-primary-action" onclick={confirmRemoveModels} disabled={modelRemovalOperating} aria-busy={modelRemovalOperating}>
        {modelRemovalOperating ? 'removing…' : 'remove'}
      </button>
    </div>
  {/if}
</SettingsBottomSheet>

<HotkeyCaptureModal
  isOpen={isHotkeyModalOpen}
  onCapture={handleHotkeyCapture}
  onCancel={handleHotkeyCancel}
/>

<style>
  .settings-view {
    min-width: 0;
    color: var(--fg, #ececec);
    font-family: "Geist", "Segoe UI Variable", sans-serif;
  }

  .settings-page-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 16px 0 26px;
  }

  .settings-page-header h1 {
    margin: 0;
    color: var(--fg2, #9b9b9b);
    font-size: 12.5px;
    font-weight: 400;
    letter-spacing: 0.02em;
  }

  .settings-view :global(.settings-section):first-of-type {
    margin-top: 26px;
  }

  .settings-mono {
    color: var(--fg3, #565656);
    font-family: "Geist Mono", ui-monospace, monospace;
    font-size: 10.5px;
    letter-spacing: 0.04em;
    text-transform: none;
  }

  .settings-link,
  .settings-segment {
    appearance: none;
    border: 0;
    border-radius: 0;
    padding: 2px 0;
    background: transparent;
    color: var(--fg2, #9b9b9b);
    font: inherit;
    font-size: 11px;
    line-height: 1.5;
    text-decoration: underline;
    text-decoration-color: transparent;
    text-underline-offset: 3px;
    cursor: pointer;
    transition: color 180ms ease, text-decoration-color 180ms ease;
  }

  .settings-link:hover:not(:disabled),
  .settings-segment:hover:not(:disabled) {
    color: var(--fg, #ececec);
    text-decoration-color: currentColor;
  }

  .settings-link:focus-visible,
  .settings-segment:focus-visible {
    outline: 1px solid var(--fg, #ececec);
    outline-offset: 3px;
  }

  .settings-link:disabled,
  .settings-segment:disabled {
    color: var(--fg3, #565656);
    cursor: not-allowed;
  }

  .settings-hotkey {
    color: var(--fg2, #9b9b9b);
    font-family: "Geist Mono", ui-monospace, monospace;
    font-size: 11.5px;
    letter-spacing: 0.02em;
    text-decoration-color: var(--line2, rgba(255, 255, 255, 0.14));
  }

  .settings-secondary-link {
    color: var(--fg3, #565656);
  }

  .settings-segments {
    display: inline-flex;
    min-width: 0;
    align-items: center;
    justify-content: flex-end;
    gap: 16px;
    flex-wrap: wrap;
  }

  .settings-segment {
    position: relative;
    padding: 4px 0;
    color: var(--fg3, #565656);
    font-family: Geist, "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
    font-size: 12.5px;
    line-height: normal;
    letter-spacing: normal;
    text-decoration: none;
    text-transform: lowercase;
  }

  .settings-segment::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 1px;
    background: var(--fg);
    transform: scaleX(0);
    transition: transform .4s var(--ease);
  }

  .settings-segment.selected::after { transform: scaleX(1); }
  .settings-segment:not(.selected):hover:not(:disabled) { color: var(--fg2); }

  .settings-segment.selected,
  .settings-segment[aria-pressed="true"] {
    color: var(--fg, #ececec);
    text-decoration-color: var(--fg2, #9b9b9b);
  }

  /* The dot marks the selected choice by shape, not only by brightness or the underline. */
  .settings-segment::before {
    content: '';
    display: inline-block;
    box-sizing: border-box;
    width: 6px;
    height: 6px;
    margin-right: 6px;
    border: 1px solid currentColor;
    border-radius: 50%;
    vertical-align: 1px;
    opacity: 0.6;
    transition: background-color 180ms ease, opacity 180ms ease;
  }

  .settings-segment[aria-pressed="true"]::before {
    background: currentColor;
    opacity: 1;
  }

  @media (forced-colors: active) {
    .settings-segment::before {
      forced-color-adjust: none;
      border-color: ButtonText;
      opacity: 1;
    }

    .settings-segment[aria-pressed="true"]::before {
      border-color: Highlight;
      background: Highlight;
    }

    .settings-segment::after {
      forced-color-adjust: none;
      background: Highlight;
    }
  }

  .settings-chevron {
    display: inline-block;
    margin-left: 3px;
    font-family: "Geist", "Segoe UI Variable", sans-serif;
    font-size: 15px;
    line-height: 0.8;
    vertical-align: -1px;
  }

  .settings-model-link {
    font-size: 13px;
    max-width: 100%;
    overflow: hidden;
    text-align: right;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .settings-value-link { font-size: 13px; }

  .settings-server-inline {
    display: flex;
    min-width: 0;
    max-width: 100%;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 9px;
    color: var(--fg2, #9b9b9b);
    font-family: "Geist Mono", ui-monospace, monospace;
    font-size: 11px;
    text-align: right;
  }

  .settings-server-inline > span:nth-child(2) {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .settings-server-inline .settings-server-restart {
    flex-shrink: 0;
    white-space: nowrap;
  }

  .settings-state-mark {
    width: 6px;
    height: 6px;
    flex: none;
    border: 1px solid currentColor;
    border-radius: 50%;
  }

  .settings-server-inline[data-state="ready"] .settings-state-mark,
  .settings-server-inline[data-state="running"] .settings-state-mark {
    background: currentColor;
  }

  .settings-engine-message,
  .settings-note,
  .settings-vocabulary-count {
    margin: 7px 0;
    color: var(--fg2, #9b9b9b);
    font-size: 11px;
    line-height: 1.55;
    overflow-wrap: anywhere;
  }

  .settings-engine-message[data-state="error"] {
    color: var(--fg, #ececec);
    border-left: 1px solid var(--fg2, #9b9b9b);
    padding-left: 9px;
  }

  .settings-engine-message[data-state="pending"] {
    border-left: 1px solid var(--line2, rgba(255, 255, 255, 0.14));
    padding-left: 9px;
  }

  .settings-advanced {
    min-width: 0;
    padding-bottom: 9px;
  }

  .settings-troubleshooting {
    min-width: 0;
  }

  :global(.settings-view .settings-section .settings-disclosure-summary) {
    color: var(--fg, #ececec);
    font-family: "Geist", "Segoe UI Variable", sans-serif;
    font-size: 13.5px;
    letter-spacing: normal;
    text-transform: none;
  }

  :global(.settings-view .settings-section .settings-disclosure-action) {
    color: var(--fg3, #565656);
    font-family: Geist, "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
    font-size: 13px;
    letter-spacing: normal;
    text-transform: lowercase;
  }

  .settings-pending-actions,
  .settings-engine-details,
  .settings-gpu-support,
  .settings-diagnostics {
    min-width: 0;
    border-top: 1px solid var(--line, rgba(255, 255, 255, 0.07));
    padding: 10px 0;
  }

  .settings-pending-actions p,
  .settings-engine-details span,
  .settings-gpu-support p {
    color: var(--fg2, #9b9b9b);
    font-size: 10px;
    line-height: 1.55;
    overflow-wrap: anywhere;
  }

  .settings-engine-details {
    display: grid;
    gap: 3px;
  }

  .settings-engine-summary {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 3px 12px;
  }

  .settings-action-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
  }

  .settings-gpu-heading {
    display: flex;
    min-width: 0;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    color: var(--fg, #ececec);
    font-size: 11px;
  }

  .settings-gpu-heading span:last-child,
  .settings-gpu-support > p,
  .settings-gpu-support .settings-note {
    color: var(--fg2, #9b9b9b);
  }

  .settings-gpu-actions {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    flex: none;
    margin-left: auto;
  }

  .settings-gpu-remove-actions {
    margin-top: 16px;
  }

  .settings-gpu-action {
    flex: none;
    margin-left: auto;
    color: var(--fg, #ececec);
    font-size: 11px;
    text-decoration-color: currentColor;
    white-space: nowrap;
  }

  .settings-gpu-support progress {
    display: block;
    width: 100%;
    height: 1px;
    margin: 8px 0;
    appearance: none;
    border: 0;
    background: var(--line2, rgba(255, 255, 255, 0.14));
  }

  .settings-gpu-support progress::-webkit-progress-bar {
    background: var(--line2, rgba(255, 255, 255, 0.14));
  }

  .settings-gpu-support progress::-webkit-progress-value {
    background: var(--fg2, #9b9b9b);
  }

  .settings-gpu-support progress::-moz-progress-bar {
    background: var(--fg2, #9b9b9b);
  }

  .settings-vocabulary-editor {
    display: block;
    width: 100%;
    box-sizing: border-box;
    min-height: 132px;
    border: 1px solid var(--line2, rgba(255, 255, 255, 0.14));
    border-radius: 0;
    padding: 12px;
    background: transparent;
    color: var(--fg, #ececec);
    font-family: "Geist Mono", ui-monospace, monospace;
    font-size: 12px;
    line-height: 1.7;
    resize: vertical;
  }

  .settings-vocabulary-editor::placeholder {
    color: var(--fg3, #565656);
  }

  textarea.settings-vocabulary-editor:focus-visible {
    border-color: var(--fg2, #9b9b9b);
    outline: none;
  }

  .settings-sheet-label {
    display: block;
    margin-bottom: 7px;
    color: var(--fg3, #565656);
    font-family: "Geist Mono", ui-monospace, monospace;
    font-size: 9px;
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }

  .settings-primary-action {
    min-height: 34px;
    border: 1px solid var(--fg, #ececec);
    border-radius: 0;
    padding: 7px 12px;
    background: var(--fg, #ececec);
    color: var(--bg, #0b0b0b);
    font: inherit;
    font-size: 11px;
    cursor: pointer;
  }

  .settings-primary-action:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .settings-primary-action:focus-visible {
    outline: 1px solid var(--fg, #ececec);
    outline-offset: 3px;
  }

  .settings-footer {
    display: flex;
    min-width: 0;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    margin-top: 44px;
    padding: 0;
  }

  .settings-footer-spacer {
    flex: 1 1 auto;
  }

  @media (max-width: 480px) {
    .settings-server-inline {
      max-width: 182px;
    }

    .settings-action-row {
      gap: 9px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .settings-link,
    .settings-segment,
    .settings-segment::before {
      transition-duration: 1ms;
    }
  }
</style>
