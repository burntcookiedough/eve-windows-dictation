import { expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { mainFunctions } from './support/main-source';

const script = mainFunctions('startApplication');

async function serverActionAtStartup(isPackaged: boolean, env: Record<string, string>): Promise<string[]> {
  const actions: string[] = [];
  const context = {
    log: { info: () => {}, debug: () => {} },
    autoPasteEnabled: false,
    // Every saved setting reads as off, as an upgraded profile with the old
    // "Auto-start server" switch turned off would.
    getSetting: () => false,
    onAutoPasteChange: () => {},
    pasteHelper: { setAutoPaste: () => {}, readiness: () => 'off', onReadinessChange: () => {} },
    historyService: null, gpuPackManager: null, serverManager: null, mainWindow: null, overlayWindow: null,
    HistoryService: class { initialize() {} },
    createAppGpuPackManager: () => ({}), gpuPackStorageRoot: () => '',
    createReleaseUpdateChecker: () => ({ checkOnLaunch: async () => null }),
    getReleaseCheckState: () => ({}),
    setReleaseCheckState: () => {},
    ServerManager: class {
      setMainWindow() {}
      setPasteReadiness() {}
      async start() { actions.push('start'); }
      async detectExisting() { actions.push('detect'); }
      getState() { return { status: 'running' }; }
    },
    setupIpcHandlers: () => {}, setupAudioHandler: () => {}, setupMainWindowHandlers: () => {},
    setupDisplayChangeHandlers: () => {}, setupTray: () => {}, secondInstanceShowRequested: false,
    createMainWindow: async () => ({}), createOverlayWindow: async () => ({}),
    setupHotkeyService: () => {},
    app: { isPackaged, getPath: () => '', getVersion: () => '0.9.0-beta.2', on: () => {} },
    process: { platform: 'win32', arch: 'x64', argv: [], env },
  };
  await runInNewContext(script + '\nstartApplication();', context);
  return actions;
}

test('packaged Eve starts its speech service even when every saved setting is off', async () => {
  expect(await serverActionAtStartup(true, {})).toEqual(['start']);
});

test('a test harness can keep the packaged speech service stopped', async () => {
  expect(await serverActionAtStartup(true, { MURMUR_SERVER_AUTOSTART: '0' })).toEqual(['detect']);
});

test('development builds still attach to a separately started server', async () => {
  expect(await serverActionAtStartup(false, {})).toEqual(['detect']);
});
