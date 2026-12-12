import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveServerApiUrl } from '../src/main/services/server-api-url';
import { IPC_CHANNELS } from '../src/shared/constants';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const handlersModuleUrl = new URL('../src/main/ipc/handlers.ts', import.meta.url).href;
const episodeId = '12345678-1234-4123-8123-123456789abc';
const userDataDir = mkdtempSync(join(tmpdir(), 'eve-server-api-url-'));
afterAll(() => rmSync(userDataDir, { recursive: true, force: true }));

interface FetchedRequest {
  url: string;
  method: string;
  body: string | null;
}

interface IpcServerSettingsProbeResult {
  registeredChannels: string[];
  fetchedRequests: FetchedRequest[];
  gpuRetries: Array<{ episodeId: string; afterRequests: number }>;
  results: Record<string, { ok: boolean; error?: string }>;
}

let probeIndex = 0;

function runServerSettingsIpcProbe(
  isPackaged: boolean,
  serverState: { status: string; wsUrl?: string } | null,
): IpcServerSettingsProbeResult {
  const resultPath = join(userDataDir, `probe-result-${++probeIndex}.json`);
  const script = `
    import { mock } from 'bun:test';
    import { writeFileSync } from 'node:fs';
    const userDataDir = process.env.EVE_TEST_USER_DATA;
    const resultPath = process.env.EVE_TEST_RESULT_PATH;
    const isPackaged = process.env.EVE_TEST_PACKAGED === '1';
    const serverState = JSON.parse(process.env.EVE_TEST_SERVER_STATE);
    const handlers = new Map();
    const fetchedRequests = [];
    const gpuRetries = [];

    globalThis.fetch = async (url, init) => {
      fetchedRequests.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : null,
      });
      return new Response(JSON.stringify({
        settings: {},
        model_catalog: [],
        removed: [],
        kept_in_use: [],
        failed: [],
        freed_bytes: 0,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const electronMock = {
      app: {
        getPath: () => userDataDir,
        getVersion: () => '0.9.0-beta.6',
        isPackaged,
        getLoginItemSettings: () => ({ openAtLogin: false }),
        setLoginItemSettings: () => {},
        on: () => {},
      },
      BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
      ClipboardItem: class {},
      clipboard: {},
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) },
      ipcMain: {
        on: () => {},
        handle: (channel, handler) => handlers.set(channel, handler),
      },
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
      powerMonitor: { on: () => {}, removeListener: () => {} },
      screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
      shell: { openExternal: async () => {} },
    };
    mock.module('electron', () => ({ ...electronMock, default: electronMock }));

    const { setupIpcHandlers } = await import(${JSON.stringify(handlersModuleUrl)});
    setupIpcHandlers(undefined, serverState ? {
      getState: () => serverState,
      retryGpuAfterEngineChange: (episodeId) => {
        gpuRetries.push({ episodeId, afterRequests: fetchedRequests.length });
      },
    } : undefined);

    const targetChannels = [
      ${JSON.stringify(IPC_CHANNELS.GET_SERVER_SETTINGS)},
      ${JSON.stringify(IPC_CHANNELS.UPDATE_SERVER_SETTINGS)},
      ${JSON.stringify(IPC_CHANNELS.SERVER_RETRY_GPU)},
      ${JSON.stringify(IPC_CHANNELS.REMOVE_DOWNLOADED_MODELS)},
    ];
    for (const channel of targetChannels) {
      if (typeof handlers.get(channel) !== 'function') {
        throw new Error('Fake ipcMain did not receive registration for ' + channel);
      }
    }

    const invoke = async (channel, ...args) => {
      const handler = handlers.get(channel);
      try {
        await handler({}, ...args);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    };

    const retryChannel = ${JSON.stringify(IPC_CHANNELS.SERVER_RETRY_GPU)};
    const episodeId = ${JSON.stringify(episodeId)};
    const results = {
      get: await invoke(${JSON.stringify(IPC_CHANNELS.GET_SERVER_SETTINGS)}),
      update: await invoke(${JSON.stringify(IPC_CHANNELS.UPDATE_SERVER_SETTINGS)}, { whisper_model: 'small' }),
      retryGpu: await invoke(retryChannel, { episodeId }),
      retryArray: await invoke(retryChannel, [episodeId]),
      retryMissing: await invoke(retryChannel, {}),
      retryType: await invoke(retryChannel, { episodeId: 123 }),
      retryFormat: await invoke(retryChannel, { episodeId: 'invalid' }),
      retryExtra: await invoke(retryChannel, { episodeId, whisper_model: 'small' }),
      remove: await invoke(${JSON.stringify(IPC_CHANNELS.REMOVE_DOWNLOADED_MODELS)}, { confirmed: true }),
    };

    writeFileSync(resultPath, JSON.stringify({
      registeredChannels: targetChannels.filter((channel) => handlers.has(channel)),
      fetchedRequests,
      gpuRetries,
      results,
    }));
  `;

  const proc = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: appRoot,
    env: {
      ...process.env,
      EVE_TEST_USER_DATA: userDataDir,
      EVE_TEST_RESULT_PATH: resultPath,
      EVE_TEST_PACKAGED: isPackaged ? '1' : '0',
      EVE_TEST_SERVER_STATE: JSON.stringify(serverState),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (proc.exitCode !== 0) {
    throw new Error(`IPC probe failed (${proc.exitCode}): ${proc.stderr.toString()}`);
  }
  return JSON.parse(readFileSync(resultPath, 'utf8')) as IpcServerSettingsProbeResult;
}

describe('server API endpoint selection', () => {
  const configured = 'ws://localhost:51717/transcribe';
  const dynamic = 'ws://localhost:51490/transcribe';
  const retryResults = {
    retryGpu: { ok: true },
    ...Object.fromEntries(['retryArray', 'retryMissing', 'retryType', 'retryFormat', 'retryExtra']
      .map((key) => [key, { ok: false, error: 'Invalid GPU retry confirmation' }])),
  };
  const expectedChannels = [
    IPC_CHANNELS.GET_SERVER_SETTINGS,
    IPC_CHANNELS.UPDATE_SERVER_SETTINGS,
    IPC_CHANNELS.SERVER_RETRY_GPU,
    IPC_CHANNELS.REMOVE_DOWNLOADED_MODELS,
  ];

  test('uses the manager-reported dynamic endpoint for managed running servers', () => {
    expect(resolveServerApiUrl(configured, { status: 'running', wsUrl: dynamic })).toBe(dynamic);
    expect(resolveServerApiUrl(configured, { status: 'starting' })).toBe(configured);
  });

  test('requires a discovered endpoint in packaged mode while preserving the development fallback', () => {
    expect(resolveServerApiUrl(configured, null)).toBe(configured);
    expect(resolveServerApiUrl(undefined, null)).toBeUndefined();
    expect(resolveServerApiUrl(undefined, { status: 'stopped', wsUrl: dynamic })).toBeUndefined();
  });

  test('fails closed before packaged API settings calls can use localhost', () => {
    for (const state of [null, { status: 'stopped', wsUrl: dynamic }, { status: 'starting' }]) {
      const packaged = runServerSettingsIpcProbe(true, state);
      expect(packaged.registeredChannels).toEqual(expectedChannels);
      expect(packaged.fetchedRequests).toEqual([]);
      expect(packaged.results).toEqual({
        get: { ok: false, error: 'Managed server URL unavailable' },
        update: { ok: false, error: 'Managed server URL unavailable' },
        ...retryResults,
        remove: { ok: false, error: 'Managed server URL unavailable' },
      });
    }

    const packagedRunning = runServerSettingsIpcProbe(true, { status: 'running', wsUrl: dynamic });
    expect(packagedRunning.registeredChannels).toEqual(expectedChannels);
    expect(packagedRunning.fetchedRequests).toEqual([
      { url: 'http://localhost:51490/settings', method: 'GET', body: null },
      { url: 'http://localhost:51490/settings', method: 'PATCH', body: JSON.stringify({ whisper_model: 'small' }) },
      { url: 'http://localhost:51490/models/remove-downloaded', method: 'POST', body: null },
    ]);
    // The PATCH never restarts the server: the server saves an engine change
    // only after its model loads, so GPU is retried on its own request.
    expect(packagedRunning.gpuRetries).toEqual([{ episodeId, afterRequests: 2 }]);
    expect(packagedRunning.results).toEqual({
      get: { ok: true },
      update: { ok: true },
      ...retryResults,
      remove: { ok: true },
    });

    const devFallback = runServerSettingsIpcProbe(false, { status: 'stopped' });
    expect(devFallback.registeredChannels).toEqual(expectedChannels);
    expect(devFallback.fetchedRequests).toEqual([
      { url: 'http://localhost:51717/settings', method: 'GET', body: null },
      { url: 'http://localhost:51717/settings', method: 'PATCH', body: JSON.stringify({ whisper_model: 'small' }) },
      { url: 'http://localhost:51717/models/remove-downloaded', method: 'POST', body: null },
    ]);
    expect(devFallback.results).toEqual({
      get: { ok: true },
      update: { ok: true },
      ...retryResults,
      remove: { ok: true },
    });
  });
});
