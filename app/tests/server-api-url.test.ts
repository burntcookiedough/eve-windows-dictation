import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveServerApiUrl } from '../src/main/services/server-api-url';
import { IPC_CHANNELS } from '../src/shared/constants';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const handlersModuleUrl = new URL('../src/main/ipc/handlers.ts', import.meta.url).href;
const userDataDir = mkdtempSync(join(tmpdir(), 'eve-server-api-url-'));
afterAll(() => rmSync(userDataDir, { recursive: true, force: true }));

interface IpcServerSettingsProbeResult {
  fetchedUrls: string[];
  results: Record<string, { ok: boolean; error?: string }>;
}

function runServerSettingsIpcProbe(
  isPackaged: boolean,
  serverState: { status: string; wsUrl?: string } | null,
): IpcServerSettingsProbeResult {
  const script = `
    import { mock } from 'bun:test';
    const userDataDir = process.env.EVE_TEST_USER_DATA;
    const isPackaged = process.env.EVE_TEST_PACKAGED === '1';
    const serverState = JSON.parse(process.env.EVE_TEST_SERVER_STATE);
    const handlers = new Map();
    const fetchedUrls = [];

    globalThis.fetch = async (url) => {
      fetchedUrls.push(String(url));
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
        getVersion: () => '0.9.0-beta.5',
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
    setupIpcHandlers(undefined, serverState ? { getState: () => serverState } : undefined);

    const invoke = async (channel, ...args) => {
      const handler = handlers.get(channel);
      try {
        await handler({}, ...args);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    };

    const results = {
      get: await invoke(${JSON.stringify(IPC_CHANNELS.GET_SERVER_SETTINGS)}),
      update: await invoke(${JSON.stringify(IPC_CHANNELS.UPDATE_SERVER_SETTINGS)}, { whisper_model: 'small' }),
      remove: await invoke(${JSON.stringify(IPC_CHANNELS.REMOVE_DOWNLOADED_MODELS)}, { confirmed: true }),
    };

    process.stdout.write(JSON.stringify({ fetchedUrls, results }));
  `;

  const proc = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: appRoot,
    env: {
      ...process.env,
      EVE_TEST_USER_DATA: userDataDir,
      EVE_TEST_PACKAGED: isPackaged ? '1' : '0',
      EVE_TEST_SERVER_STATE: JSON.stringify(serverState),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (proc.exitCode !== 0) {
    throw new Error(`IPC probe failed (${proc.exitCode}): ${proc.stderr.toString()}`);
  }
  return JSON.parse(proc.stdout.toString().trim()) as IpcServerSettingsProbeResult;
}

describe('server API endpoint selection', () => {
  const configured = 'ws://localhost:51717/transcribe';
  const dynamic = 'ws://localhost:51490/transcribe';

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
      expect(packaged.fetchedUrls).toEqual([]);
      expect(packaged.results).toEqual({
        get: { ok: false, error: 'Managed server URL unavailable' },
        update: { ok: false, error: 'Managed server URL unavailable' },
        remove: { ok: false, error: 'Managed server URL unavailable' },
      });
    }

    const packagedRunning = runServerSettingsIpcProbe(true, { status: 'running', wsUrl: dynamic });
    expect(packagedRunning.fetchedUrls).toEqual([
      'http://localhost:51490/settings',
      'http://localhost:51490/settings',
      'http://localhost:51490/models/remove-downloaded',
    ]);
    expect(packagedRunning.results).toEqual({
      get: { ok: true },
      update: { ok: true },
      remove: { ok: true },
    });

    const devFallback = runServerSettingsIpcProbe(false, { status: 'stopped' });
    expect(devFallback.fetchedUrls).toEqual([
      'http://localhost:51717/settings',
      'http://localhost:51717/settings',
      'http://localhost:51717/models/remove-downloaded',
    ]);
    expect(devFallback.results).toEqual({
      get: { ok: true },
      update: { ok: true },
      remove: { ok: true },
    });
  });
});
