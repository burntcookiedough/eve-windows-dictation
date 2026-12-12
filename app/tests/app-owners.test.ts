// The `vm` probes stub the owner modules, so this runs `startApplication` against
// the real ones and reads what the rest of the main process would see.
import { expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import * as services from '../src/main/app-services';
import { isCapturing } from '../src/main/services/recording-session';
import * as windows from '../src/main/windows/app-windows';
import { mainFunctions, startupGlobals } from './support/main-source';
import { sessionIn } from './support/recording-shell';

const script = mainFunctions('startApplication');

class History { initialize() {} }
class Server {
  setSessionIdleCheck() {}
  setMainWindow() {}
  setPasteReadiness() {}
  async detectExisting() {}
}

function startup(overrides: Record<string, unknown>) {
  return runInNewContext(`${script}\nstartApplication();`, {
    ...startupGlobals(),
    attachAppServices: services.attachAppServices,
    attachMainWindow: windows.attachMainWindow,
    attachOverlayWindow: windows.attachOverlayWindow,
    get overlayWindow() { return windows.overlayWindow; },
    isCapturing, session: sessionIn('recording'),
    log: { info: () => {} },
    autoPasteEnabled: false,
    getSetting: () => false,
    onAutoPasteChange: () => {},
    pasteHelper: { setAutoPaste: () => {}, readiness: () => 'off', onReadinessChange: () => {} },
    HistoryService: History, ServerManager: Server,
    createAppGpuPackManager: () => ({ gpuPack: true }), gpuPackStorageRoot: () => '',
    createReleaseUpdateChecker: () => ({ checkOnLaunch: async () => null }),
    getReleaseCheckState: () => ({}), setReleaseCheckState: () => {},
    setupIpcHandlers: () => {}, setupAudioHandler: () => {}, setupMainWindowHandlers: () => {},
    setupHotkeyService: () => {}, setupTray: () => {}, secondInstanceShowRequested: false,
    app: { isPackaged: false, getPath: () => '', getVersion: () => '0.0.0', on: () => {} },
    process: { argv: [], env: {} },
    ...overrides,
  });
}

test('startup hands each service and window to its owner as soon as it exists', async () => {
  // A later failure must leave History attached, so quit cleanup can close it.
  const failure = new Error('synthetic server failure');
  await expect(startup({ ServerManager: class { constructor() { throw failure; } } })).rejects.toBe(failure);
  expect(services.historyService).toBeInstanceOf(History);
  expect(services.gpuPackManager).toEqual({ gpuPack: true } as never);
  expect(services.serverManager).toBeNull();

  const main = { id: 'main' };
  const overlay = { id: 'overlay' };
  let duringCreate: unknown;
  let display: { overlay: () => unknown; capturing: () => boolean } | undefined;
  await startup({
    trackOverlayDisplay: (readers: typeof display) => { display = readers; },
    // The renderer calls IPC while the window is still loading.
    createMainWindow: async ({ onCreated }: { onCreated: (window: unknown) => void }) => {
      onCreated(main);
      duringCreate = windows.mainWindow;
      return main;
    },
    createOverlayWindow: async () => overlay,
  });
  expect(duringCreate).toBe(main);
  expect(windows.mainWindow).toBe(main as never);
  expect(windows.overlayWindow).toBe(overlay as never);
  expect(services.serverManager).toBeInstanceOf(Server);
  // Display changes are followed from before the overlay existed.
  expect(display?.overlay()).toBe(overlay);
  expect(display?.capturing()).toBeTrue();
});
