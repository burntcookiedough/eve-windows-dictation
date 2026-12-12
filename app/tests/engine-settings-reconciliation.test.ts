import { afterAll, beforeAll, expect, test } from 'bun:test';
import { loadEngineSettings } from './support/engine-settings-probe';

// Run the production engine settings module and its effects, with synthetic
// IPC and state boundaries. This does not mount SettingsView or open a mic.
interface ProbeState {
  serverSettings: Record<string, { value: unknown }> | null;
  serverConnected: boolean;
  serverSettingsLoading: boolean;
  pendingEngine: Record<string, unknown>;
  enginePreparationActive: boolean;
  enginePreparationRequested: boolean;
  engineApplyError: string;
  engineFailureMessage: string;
  serverStatusLabel: string;
  engineStatus: { status: string };
  refreshingCommittedSettings: boolean;
}
interface Probe {
  read(): Promise<boolean>;
  apply(): Promise<void>;
  revert(): void;
  confirm(): Promise<void>;
  status(value: object): void;
  serverState(value: object): void;
  stage(value: object): void;
  snapshot(): ProbeState;
  dispose(): void;
}
let createProbe: (ipc: object, initial?: Record<string, unknown>) => Probe;
let engine: Awaited<ReturnType<typeof loadEngineSettings>>;
beforeAll(async () => {
  engine = await loadEngineSettings();
  createProbe = (ipc, initial = {}) => {
    const { controller, dispose } = engine.create(ipc, {
      serverState: initial.serverState ?? null,
      state: {
        pendingEngine: initial.pending ?? { whisper_model: 'submitted' },
        enginePreparationPatch: { whisper_model: 'submitted' },
        enginePreparationRequested: initial.requested ?? true,
        enginePreparationActive: initial.active ?? true,
        enginePreparationObserved: initial.observed ?? true,
        serverConnected: true,
        engineStatus: { current: 'whisper', status: 'ready' },
      },
      watch: true,
    });
    return {
      read: controller.loadServerSettings,
      apply: () => controller.applyEngineSettings(),
      revert: controller.revertEngineSettings,
      confirm: controller.confirmEnginePreparationStatus,
      status: value => engine.publish({ status: 'running', engineStatus: value }),
      serverState: engine.publish,
      stage: patch => {
        for (const [key, value] of Object.entries(patch)) controller.updateEngineSetting(key, value);
      },
      snapshot: () => controller.snapshot() as unknown as ProbeState,
      dispose,
    };
  };
});
afterAll(() => engine?.unload());

const ready = { current: 'whisper', status: 'ready' };
const loading = { current: 'whisper', status: 'loading' };
const response = (model = 'submitted') => ({ settings: { whisper_model: { value: model } }, engine_status: ready });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const fallbackState = {
  status: 'running', managed: true, engineStatus: ready,
  gpuFallbackEpisodeId: '12345678-1234-4123-8123-123456789abc',
};
const idlePreparation = { requested: false, active: false, observed: false, serverState: fallbackState };

test('a ready mismatch stops after one read and retains staged values for explicit retry', async () => {
  let reads = 0;
  let updates = 0;
  let matching = false;
  const probe = createProbe({
    getServerSettings: async () => {
      if (++reads > 4) return new Promise(() => {}); // Bound a broken reactive loop.
      return response(matching ? 'submitted' : 'other-client');
    },
    updateServerSettings: async () => { updates++; return { ...response(), reload_started: true, engine_status: loading }; },
  });
  try {
    await settle();
    expect(reads).toBe(1);
    expect(probe.snapshot().enginePreparationActive).toBeFalse();
    expect(probe.snapshot().engineApplyError).not.toBe('');
    expect(probe.snapshot().pendingEngine).toEqual({ whisper_model: 'submitted' });
    matching = true;
    await probe.apply();
    probe.status(ready);
    await settle();
    expect(updates).toBe(1);
    expect(reads).toBe(2);
    expect(probe.snapshot().pendingEngine).toEqual({});
    expect(probe.snapshot().engineApplyError).toBe('');
  } finally { probe.dispose(); }
});

test.each(['read-failure', 'ready-mismatch'])('missed-loading confirmation releases flags after %s', async mode => {
  const probe = createProbe({ getServerSettings: async () => {
    if (mode === 'read-failure') throw new Error('Synthetic read failure');
    return response('other-client');
  } }, { observed: false });
  try {
    await probe.confirm();
    expect(probe.snapshot().enginePreparationActive).toBeFalse();
    expect(probe.snapshot().enginePreparationRequested).toBeFalse();
    expect(probe.snapshot().engineApplyError).not.toBe('');
    expect(probe.snapshot().pendingEngine).toEqual({ whisper_model: 'submitted' });
  } finally { probe.dispose(); }
});

test('successful confirmation preserves edits staged while the read was in flight', async () => {
  let resolveRead!: (value: object) => void;
  const probe = createProbe({ getServerSettings: () => new Promise(resolve => { resolveRead = resolve; }) });
  try {
    await settle();
    probe.stage({ whisper_model: 'later-edit', whisper_language: 'fr' });
    resolveRead(response());
    await settle();
    expect(probe.snapshot().pendingEngine).toEqual({ whisper_model: 'later-edit', whisper_language: 'fr' });
    expect(probe.snapshot().enginePreparationActive).toBeFalse();
    expect(probe.snapshot().engineApplyError).toBe('');
  } finally { probe.dispose(); }
});

test.each(['success', 'failure'])('terminal failure invalidates a late %s and prevents overlapping Apply or Revert', async outcome => {
  let resolveRead!: (value: object) => void;
  let rejectRead!: (error: Error) => void;
  let updates = 0;
  const probe = createProbe({
    getServerSettings: () => new Promise((resolve, reject) => { resolveRead = resolve; rejectRead = reject; }),
    updateServerSettings: async () => { updates++; return { ...response(), reload_started: true, engine_status: loading }; },
  });
  try {
    await settle();
    probe.status({ current: 'whisper', status: 'error', message: 'Synthetic terminal failure' });
    await settle();
    await probe.apply();
    probe.revert();
    expect(updates).toBe(0);
    expect(probe.snapshot().pendingEngine).toEqual({ whisper_model: 'submitted' });
    if (outcome === 'success') resolveRead(response());
    else rejectRead(new Error('Synthetic late read failure'));
    await settle();
    expect(probe.snapshot().engineStatus.status).toBe('error');
    expect(probe.snapshot().engineApplyError).toBe('Speech setup needs attention. Try again in Settings, or restart Eve.');
    expect(probe.snapshot().refreshingCommittedSettings).toBeFalse();
  } finally { probe.dispose(); }
});

test('an automatic confirmation read failure stops and preserves the staged transaction', async () => {
  let reads = 0;
  const probe = createProbe({ getServerSettings: async () => { reads++; throw new Error('Synthetic offline'); } });
  try {
    await settle();
    await settle();
    expect(reads).toBe(1);
    expect(probe.snapshot().enginePreparationRequested).toBeFalse();
    expect(probe.snapshot().enginePreparationActive).toBeFalse();
    expect(probe.snapshot().pendingEngine).toEqual({ whisper_model: 'submitted' });
    expect(probe.snapshot().engineApplyError).not.toBe('');
  } finally { probe.dispose(); }
});

test('a loading confirmation waits for a new ready transition before reading again', async () => {
  let reads = 0;
  const probe = createProbe({ getServerSettings: async () => ({
    ...response(), engine_status: ++reads === 1 ? loading : ready,
  }) });
  try {
    await settle();
    await settle();
    expect(reads).toBe(1);
    expect(probe.snapshot().enginePreparationActive).toBeTrue();
    expect(probe.snapshot().pendingEngine).toEqual({ whisper_model: 'submitted' });
    probe.status(ready);
    await settle();
    expect(reads).toBe(2);
    expect(probe.snapshot().pendingEngine).toEqual({});
    expect(probe.snapshot().engineApplyError).toBe('');
  } finally { probe.dispose(); }
});

test('busy confirmation waits for the existing read before one fresh confirmation', async () => {
  let reads = 0;
  let resolveFirst!: (value: object) => void;
  const probe = createProbe({ getServerSettings: async () => {
    if (++reads === 1) return new Promise(resolve => { resolveFirst = resolve; });
    return response();
  } }, { observed: false });
  try {
    const first = probe.read();
    const confirmation = probe.confirm();
    await settle();
    await settle();
    expect(reads).toBe(1);
    expect(probe.snapshot().enginePreparationActive).toBeTrue();
    expect(probe.snapshot().engineApplyError).toBe('');
    resolveFirst(response());
    await first;
    await confirmation;
    await settle();
    expect(reads).toBe(2);
    expect(probe.snapshot().pendingEngine).toEqual({});
    expect(probe.snapshot().engineApplyError).toBe('');
  } finally { probe.dispose(); }
});

test('terminal failure invalidates the ordinary read that deferred confirmation', async () => {
  let reads = 0;
  let resolveFirst!: (value: object) => void;
  const probe = createProbe({ getServerSettings: () => {
    reads++;
    return new Promise(resolve => { resolveFirst = resolve; });
  } }, { observed: true });
  try {
    const first = probe.read();
    const confirmation = probe.confirm();
    probe.status({ current: 'whisper', status: 'error', message: 'Synthetic failure while busy' });
    await settle();
    resolveFirst(response());
    await first;
    await confirmation;
    await settle();
    expect(reads).toBe(1);
    expect(probe.snapshot().engineStatus.status).toBe('error');
    expect(probe.snapshot().engineApplyError).toBe('Speech setup needs attention. Try again in Settings, or restart Eve.');
    expect(probe.snapshot().pendingEngine).toEqual({ whisper_model: 'submitted' });
  } finally { probe.dispose(); }
});

test('a failed busy read is followed by one fresh confirmation with its own failure result', async () => {
  let reads = 0;
  let rejectFirst!: (error: Error) => void;
  const probe = createProbe({ getServerSettings: () => {
    if (++reads > 1) return Promise.reject(new Error('Synthetic confirmation failure'));
    return new Promise((_resolve, reject) => { rejectFirst = reject; });
  } }, { observed: false });
  try {
    const first = probe.read();
    const confirmation = probe.confirm();
    expect(probe.snapshot().engineApplyError).toBe('');
    rejectFirst(new Error('Synthetic ordinary read failure'));
    await first;
    await confirmation;
    await settle();
    expect(reads).toBe(2);
    expect(probe.snapshot().enginePreparationActive).toBeFalse();
    expect(probe.snapshot().enginePreparationRequested).toBeFalse();
    expect(probe.snapshot().engineApplyError).not.toBe('');
    expect(probe.snapshot().pendingEngine).toEqual({ whisper_model: 'submitted' });
  } finally { probe.dispose(); }
});

test('Revert during an ordinary read refreshes current settings after that read settles', async () => {
  let reads = 0;
  let resolveFirst!: (value: object) => void;
  const probe = createProbe({ getServerSettings: async () => {
    if (++reads === 1) return new Promise(resolve => { resolveFirst = resolve; });
    return response('current-after-revert');
  } }, { active: false, requested: false, observed: false });
  try {
    const first = probe.read();
    probe.revert();
    resolveFirst(response('stale-before-revert'));
    await first;
    await settle();
    expect(reads).toBe(2);
    expect(probe.snapshot().pendingEngine).toEqual({});
    expect(probe.snapshot().serverSettings?.whisper_model?.value).toBe('current-after-revert');
  } finally { probe.dispose(); }
});

test('new 401 engine_status error_code overrides an older disk-space download snapshot and live process exit overrides engineApplyError', async () => {
  const staleDiskSpaceSnapshot = {
    status: 'running',
    managed: true,
    modelDownload: {
      model: 'large-v3',
      size_gb: 2.9,
      status: 'error',
      detail: 'Not enough free space to prepare the selected model (needs about 3.1 GB free; 1.0 GB available).',
    },
  };
  const authFailedEngine = {
    current: 'whisper',
    status: 'error',
    error_code: 'authentication_failed',
    message: 'Hugging Face authentication failed while preparing this model.',
    pending: {
      engine: 'whisper',
      model: 'custom/private',
      status: 'error',
      error_code: 'authentication_failed',
      message: 'Hugging Face authentication failed while preparing this model.',
    },
  };
  const probe = createProbe(
    { getServerSettings: async () => ({ settings: { whisper_model: { value: 'large-v3-turbo' } }, engine_status: authFailedEngine }) },
    { observed: true, serverState: staleDiskSpaceSnapshot },
  );
  try {
    await probe.confirm();
    expect(probe.snapshot().engineApplyError).toBe(
      'Model access denied. Check your model access or choose another model in Settings.',
    );
    probe.serverState({
      ...staleDiskSpaceSnapshot,
      status: 'error',
      error: 'Server process exited unexpectedly',
    });
    await settle();
    expect(probe.snapshot().engineFailureMessage).toBe(
      'Speech setup stopped. Try again in Settings, or restart Eve.',
    );
  } finally { probe.dispose(); }
});

const olderHealthError = {
  status: 'running',
  managed: true,
  engineStatus: loading,
  modelDownload: {
    model: 'large-v3',
    size_gb: 2.9,
    status: 'error',
    detail: 'Not enough free space to prepare the selected model (needs about 3.1 GB free; 1.0 GB available).',
  },
};

test('an Apply failure outranks the previous health download error', async () => {
  const applyFailProbe = createProbe(
    { updateServerSettings: async () => { throw new Error('offline'); } },
    { observed: false, active: false, requested: false, serverState: olderHealthError },
  );
  try {
    await settle();
    await applyFailProbe.apply();
    await settle();
    expect(applyFailProbe.snapshot().engineFailureMessage).toBe(
      'Internet connection needed. Connect to the internet, then try again in Settings.',
    );
  } finally { applyFailProbe.dispose(); }
});

test('a failed Settings confirmation preserves Ready from health and reports the failed action', async () => {
  const confirmFailProbe = createProbe(
    { getServerSettings: async () => { throw new Error('IPC timeout'); } },
    { requested: false, serverState: { status: 'running', managed: true, engineStatus: ready } },
  );
  try {
    await settle();
    await confirmFailProbe.confirm();
    await settle();
    expect(confirmFailProbe.snapshot().engineApplyError).toBe(
      'Could not confirm speech settings. Retry or revert your changes.',
    );
    expect(confirmFailProbe.snapshot().serverStatusLabel).toBe('running · model ready');
  } finally { confirmFailProbe.dispose(); }
});

test('Ready disappears when health loses engine data after a failed Settings read', async () => {
  let failReads = true;
  const probe = createProbe(
    {
      getServerSettings: () => failReads
        ? Promise.reject(new Error('IPC timeout'))
        : new Promise(() => {}),
    },
    {
      active: false, requested: false, observed: false, pending: {},
      serverState: { status: 'running', managed: true, engineStatus: ready },
    },
  );
  try {
    await settle();
    expect(await probe.read()).toBeFalse();
    await settle();
    expect(probe.snapshot().serverStatusLabel).toBe('running · model ready');
    failReads = false;
    probe.serverState({ status: 'running', managed: true });
    await settle();
    expect(probe.snapshot().serverStatusLabel).toBe('running');
  } finally { probe.dispose(); }
});

test('Settings Ready survives sync reruns until a new health payload arrives', async () => {
  const readyFromSettingsProbe = createProbe(
    {
      getServerSettings: async () => ({
        settings: { whisper_model: { value: 'submitted' } },
        engine_status: { current: 'whisper', status: 'ready' },
      }),
    },
    { observed: true, serverState: olderHealthError },
  );
  try {
    await settle();
    expect(readyFromSettingsProbe.snapshot().serverStatusLabel).toBe('running · needs attention');
    await readyFromSettingsProbe.confirm();
    await settle();
    readyFromSettingsProbe.serverState(olderHealthError);
    await settle();
    const readySnap = readyFromSettingsProbe.snapshot();
    expect(readySnap.serverStatusLabel).toBe('running · model ready');
    expect(readySnap.engineFailureMessage).toBe('');

    readyFromSettingsProbe.serverState({ ...olderHealthError });
    await settle();
    expect(readyFromSettingsProbe.snapshot().serverStatusLabel).toBe('running · needs attention');

    readyFromSettingsProbe.serverState({
      ...olderHealthError,
      status: 'error',
      error: 'Server process exited unexpectedly',
    });
    await settle();
    const processCrashSnap = readyFromSettingsProbe.snapshot();
    expect(processCrashSnap.serverStatusLabel).toBe('needs attention');
    expect(processCrashSnap.engineFailureMessage).toBe(
      'Speech setup stopped. Try again in Settings, or restart Eve.',
    );
  } finally { readyFromSettingsProbe.dispose(); }
});

test('health received before Settings resolves cannot overwrite it in a later sync effect', async () => {
  let resolveRead!: (value: object) => void;
  const probe = createProbe(
    { getServerSettings: () => new Promise(resolve => { resolveRead = resolve; }) },
    { active: false, requested: false, observed: false, pending: {} },
  );
  try {
    await settle();
    const read = probe.read();
    await settle();
    resolveRead(response());
    probe.serverState(olderHealthError);
    expect(await read).toBeTrue();
    await settle();
    expect(probe.snapshot().serverStatusLabel).toBe('running · model ready');
    expect(probe.snapshot().engineFailureMessage).toBe('');
  } finally { probe.dispose(); }
});

test.each(['whisper_model', 'whisper_compute_type'])('signals the source episode only after confirming %s on the fallback server', async (key) => {
  // Like the real server, this one saves an engine change only once its
  // model has loaded. Until then reads return the previous model.
  let saved = 'previous';
  let loaded = false;
  const retries: Array<{ confirmation: unknown; savedAtRetry: string }> = [];
  const request = { [key]: 'submitted' };
  const settingsResponse = () => ({
    settings: { [key]: { value: saved }, whisper_device: { value: 'cpu' } },
    engine_status: loaded ? ready : loading,
  });
  const probe = createProbe({
    getServerSettings: async () => settingsResponse(),
    updateServerSettings: async (patch: unknown) => {
      expect(structuredClone(patch)).toEqual(request);
      return { ...settingsResponse(), reload_started: true };
    },
    retryGpuAfterEngineChange: async (value: unknown) => {
      retries.push({ confirmation: structuredClone(value), savedAtRetry: saved });
    },
  }, { ...idlePreparation, pending: request });
  try {
    await settle();
    await probe.apply();
    probe.status(loading);
    await settle();
    expect(probe.snapshot().enginePreparationActive).toBeTrue();
    expect(retries).toEqual([]);

    saved = 'submitted';
    loaded = true;
    probe.serverState({ ...fallbackState, gpuFallbackEpisodeId: 'later-episode' });
    await settle();
    await settle();
    expect(probe.snapshot().pendingEngine).toEqual({});
    expect(probe.snapshot().engineApplyError).toBe('');
    expect(retries).toEqual([{ confirmation: { episodeId: fallbackState.gpuFallbackEpisodeId }, savedAtRetry: 'submitted' }]);
  } finally { probe.dispose(); }
});

test('an engine change the server never confirmed does not retry GPU', async () => {
  const retries: unknown[] = [];
  const probe = createProbe({
    getServerSettings: async () => response('other-client'),
    retryGpuAfterEngineChange: async (patch: unknown) => { retries.push(patch); return null; },
  }, { observed: false, serverState: fallbackState });
  try {
    await probe.confirm();
    expect(probe.snapshot().engineApplyError).not.toBe('');
    expect(retries).toEqual([]);
  } finally { probe.dispose(); }
});

test.each([false, true])('ready without observed preparation confirms a reload only when published settings change (%p)', async (changed) => {
  const retries: unknown[] = [];
  let saved = changed ? 'previous' : 'submitted';
  const probe = createProbe({
    getServerSettings: async () => response(saved),
    updateServerSettings: async () => {
      // Same-config reloads can still be saving while the old settings look Ready.
      if (changed) saved = 'submitted';
      return { ...response(saved), reload_started: true };
    },
    retryGpuAfterEngineChange: async (confirmation: unknown) => { retries.push(structuredClone(confirmation)); },
  }, idlePreparation);
  try {
    expect(await probe.read()).toBeTrue();
    await probe.apply();
    await settle();
    expect(probe.snapshot().pendingEngine).toEqual({});
    expect(retries).toEqual(changed ? [{ episodeId: fallbackState.gpuFallbackEpisodeId }] : []);
  } finally { probe.dispose(); }
});

test.each([
  ['whisper_device', 'cpu', true, true],
  ['whisper_language', 'en', true, false],
  ['whisper_model', 'submitted', false, false],
] as const)('immediate %s=%s confirmation (episode known: %s) follows the retry policy', async (key, value, knowsEpisode, shouldSignal) => {
  const retries: unknown[] = [];
  let reply!: (result: object) => void;
  const probe = createProbe({
    updateServerSettings: (patch: unknown) => {
      expect(structuredClone(patch)).toEqual({ [key]: value });
      return new Promise((resolve) => { reply = resolve; });
    },
    retryGpuAfterEngineChange: async (confirmation: unknown) => { retries.push(structuredClone(confirmation)); },
  }, {
    ...idlePreparation, pending: { [key]: value },
    serverState: knowsEpisode ? fallbackState : { ...fallbackState, gpuFallbackEpisodeId: undefined },
  });
  try {
    await settle();
    const apply = probe.apply();
    probe.serverState(fallbackState);
    await settle();
    reply({ settings: { [key]: { value } }, engine_status: ready, reload_started: false });
    await apply;
    await settle();
    expect(probe.snapshot().pendingEngine).toEqual({});
    expect(retries).toEqual(shouldSignal ? [{ episodeId: fallbackState.gpuFallbackEpisodeId }] : []);
  } finally { probe.dispose(); }
});

test.each(['resolves during disconnect', 'rejects during reconnect', 'resolves after reconnect'])('retains the draft when a stale settings read %s', async (order) => {
  const reads: Array<{ resolve: (result: object) => void; reject: (reason: Error) => void }> = [];
  const draft = { whisper_device: 'cuda' };
  const probe = createProbe({
    getServerSettings: () => new Promise((resolve, reject) => { reads.push({ resolve, reject }); }),
  }, { ...idlePreparation, pending: draft });
  try {
    await settle();
    const stale = probe.read();
    await settle();
    probe.serverState({ status: 'stopping', managed: true, restartReason: 'gpu_retry' });
    await settle();
    expect(probe.snapshot()).toMatchObject({ pendingEngine: draft, serverConnected: false, serverSettingsLoading: false });
    if (order === 'resolves during disconnect') {
      reads[0]!.resolve(response('old server'));
      expect(await stale).toBeFalse();
      expect(probe.snapshot().serverConnected).toBeFalse();
    }
    probe.serverState({ status: 'starting', managed: true, restartReason: 'gpu_retry' });
    await settle();
    probe.serverState({ status: 'running', managed: true, engineStatus: ready, restartReason: 'gpu_retry' });
    await settle();
    expect(reads).toHaveLength(2);
    if (order === 'rejects during reconnect') {
      reads[0]!.reject(new Error('stale read'));
      expect(await stale).toBeFalse();
      expect(probe.snapshot()).toMatchObject({ serverConnected: false, serverSettingsLoading: true });
    }
    reads[1]!.resolve(response('fresh server'));
    await settle();
    if (order === 'resolves after reconnect') {
      reads[0]!.resolve(response('old server'));
      expect(await stale).toBeFalse();
    }
    expect(probe.snapshot()).toMatchObject({
      pendingEngine: draft, serverConnected: true, serverSettingsLoading: false, serverSettings: response('fresh server').settings,
    });
  } finally { probe.dispose(); }
});

test('a marked retry failure retains an interrupted apply and a later independent failure clears it', async () => {
  let reply!: (result: object) => void;
  const retries: unknown[] = [];
  const probe = createProbe({
    getServerSettings: async () => response('committed'),
    updateServerSettings: () => new Promise((resolve) => { reply = resolve; }),
    retryGpuAfterEngineChange: async (confirmation: unknown) => { retries.push(structuredClone(confirmation)); },
  }, idlePreparation);
  try {
    await settle();
    const applying = probe.apply();
    probe.stage({ whisper_compute_type: 'int8' });
    const draft = { whisper_model: 'submitted', whisper_compute_type: 'int8' };
    for (const status of ['stopping', 'stopped', 'starting', 'error', 'error']) {
      probe.serverState({ status, managed: true, restartReason: 'gpu_retry', error: status === 'error' ? 'Synthetic failure' : undefined });
      await settle();
      expect(probe.snapshot().pendingEngine).toEqual(draft);
      expect(probe.snapshot().engineApplyError).toContain('interrupted');
    }
    probe.serverState({ status: 'running', managed: true, engineStatus: ready, restartReason: 'gpu_retry' });
    await settle();
    reply({ ...response(), reload_started: false });
    await applying;
    await settle();
    expect(retries).toEqual([]);
    expect(probe.snapshot()).toMatchObject({ pendingEngine: draft, serverSettings: response('committed').settings });
    probe.serverState({ status: 'error', managed: true, error: 'Independent failure' });
    await settle();
    expect(probe.snapshot().pendingEngine).toEqual({});
  } finally { probe.dispose(); }
});
