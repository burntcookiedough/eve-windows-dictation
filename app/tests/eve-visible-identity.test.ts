import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import type { Component } from 'svelte';
import { render } from 'svelte/server';
import { formatDiagnosticsReport } from '../src/main/services/diagnostics-report.js';
import { IPC_CHANNELS } from '../src/shared/constants.js';
import { getModelProgressView } from '../src/shared/model-progress.js';
import { DEFAULT_SETTINGS, type GpuPackState } from '../src/shared/types.js';
import { loadSvelte } from './support/load-svelte.js';
import { MAIN_LIFECYCLE_SOURCES } from './support/main-source.js';
import { mainFunctions, recordingGlobals } from './support/recording-shell.js';
import { SETTINGS_SURFACE_FILES } from './support/settings-surface.js';

const APP_ROOT = path.resolve(import.meta.dir, '..');
const handlersModuleUrl = new URL('../src/main/ipc/handlers.ts', import.meta.url).href;
const bootstrapModuleUrl = new URL('../src/main/bootstrap.ts', import.meta.url).href;
const appIconModuleUrl = new URL('../src/main/services/app-icon.ts', import.meta.url).href;
const trayModuleUrl = new URL('../src/main/services/tray.ts', import.meta.url).href;

const VISIBLE_PRODUCT_FILES = [
  'src/main/bootstrap.ts',
  ...MAIN_LIFECYCLE_SOURCES,
  'src/main/services/diagnostics-report.ts',
  'src/main/services/tray.ts',
  'src/renderer/app/components/TitleBar.svelte',
  'src/renderer/app/index.html',
  ...SETTINGS_SURFACE_FILES,
  'src/renderer/overlay/index.html',
  'src/shared/model-progress.ts',
];

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runIsolatedElectronScript<T>(scriptBody: string): T {
  const proc = Bun.spawnSync([process.execPath, '-e', scriptBody], {
    cwd: APP_ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (proc.exitCode !== 0) {
    throw new Error(`Isolated script failed (${proc.exitCode}): ${proc.stderr.toString()}`);
  }
  const stdout = proc.stdout.toString().trim();
  return (stdout ? JSON.parse(stdout) : undefined) as T;
}

describe('Eve visible identity', () => {
  // Deliberate branding ban across active user-facing surfaces (covers error/fallback
  // branches not rendered individually so legacy "Murmur" copy cannot slip back in).
  test('keeps legacy branding out of active user-facing surfaces', () => {
    for (const relativePath of VISIBLE_PRODUCT_FILES) {
      const contents = readFileSync(path.join(APP_ROOT, relativePath), 'utf8');
      expect(contents).not.toContain('Murmur');
    }
  });

  // Static HTML entry documents have no executable module surface in Bun without launching Electron/Vite.
  test.each([
    ['src/renderer/app/index.html', '<title>Eve</title>'],
    ['src/renderer/overlay/index.html', '<title>Eve Overlay</title>'],
  ])('keeps Eve titles and no legacy branding in static HTML entry %s', (relativePath, expectedTitle) => {
    const html = readFileSync(path.join(APP_ROOT, relativePath), 'utf8');
    expect(html).toContain(expectedTitle);
    expect(html).not.toContain('Murmur');
  });

  test('renders Eve visible branding and zero legacy branding across TitleBar and Settings Svelte surfaces', async () => {
    const titleBar = await loadSvelte<{ default: Component<Record<string, never>> }>(
      new URL('../src/renderer/app/components/TitleBar.svelte', import.meta.url),
      { generate: 'server' },
    );
    const settingsView = await loadSvelte<{ default: Component<Record<string, unknown>> }>(
      new URL('../src/renderer/app/views/SettingsView.svelte', import.meta.url),
      {
        generate: 'server',
        transform: (source, file) =>
          file.endsWith('settings-store.svelte.ts')
            ? source.replace('let settingsLoaded = $state(false);', 'let settingsLoaded = $state(true);')
            : source,
      },
    );
    const gpuPackCard = await loadSvelte<{ default: Component<Record<string, unknown>> }>(
      new URL('../src/renderer/app/views/settings/GpuPackCard.svelte', import.meta.url),
      { generate: 'server' },
    );
    const removeGpuSheet = await loadSvelte<{ default: Component<Record<string, unknown>> }>(
      new URL('../src/renderer/app/views/settings/RemoveGpuPackSheet.svelte', import.meta.url),
      { generate: 'server' },
    );
    const removeModelsSheet = await loadSvelte<{ default: Component<Record<string, unknown>> }>(
      new URL('../src/renderer/app/views/settings/RemoveModelsSheet.svelte', import.meta.url),
      { generate: 'server' },
    );
    const vocabularySheet = await loadSvelte<{ default: Component<Record<string, unknown>> }>(
      new URL('../src/renderer/app/views/settings/VocabularySheet.svelte', import.meta.url),
      { generate: 'server' },
    );

    try {
      const titleHtml = render(titleBar.module.default).body;
      expect(titleHtml).toContain('aria-label="Eve"');
      expect(titleHtml).toContain('EVE');
      expect(titleHtml).toContain('<svg');
      expect(titleHtml).not.toContain('Murmur');

      const settingsHtml = render(settingsView.module.default, { props: { onRunSetup: () => {} } }).body;
      expect(settingsHtml).toContain('EVE · vunknown');
      expect(settingsHtml).toContain('Delete all Eve data');
      expect(settingsHtml).not.toContain('Murmur');

      const engineStub = { sharedServerState: null, gpuFallbackWarning: null };
      const gpuReadyHtml = render(gpuPackCard.module.default, {
        props: {
          gpuPack: {
            state: { status: 'ready', packId: 'pack-1', restartRequired: true } satisfies GpuPackState,
            operating: false,
            actionError: '',
            installGpuPack: () => {},
            repairGpuPack: () => {},
          },
          engine: engineStub,
          onRemove: () => {},
        },
      }).body;
      const gpuFailedHtml = render(gpuPackCard.module.default, {
        props: {
          gpuPack: {
            state: { status: 'failed', code: 'verification_failed', retryable: true } satisfies GpuPackState,
            operating: false,
            actionError: '',
            installGpuPack: () => {},
            repairGpuPack: () => {},
          },
          engine: engineStub,
          onRemove: () => {},
        },
      }).body;
      const gpuSheetHtml = render(removeGpuSheet.module.default, {
        props: {
          open: true,
          gpuPack: { operating: false, confirmRemoveGpuPack: () => {} },
          onClose: () => {},
        },
      }).body;
      const modelsSheetHtml = render(removeModelsSheet.module.default, {
        props: {
          open: true,
          downloadedModels: { operating: false, confirmRemoveModels: () => {} },
          onClose: () => {},
        },
      }).body;
      const vocabSheetHtml = render(vocabularySheet.module.default, {
        props: {
          open: true,
          draft: {
            text: 'Eve',
            termCount: 1,
            revision: 1,
            dirty: false,
            saving: false,
            error: '',
            updateHotwordsCsl: () => {},
            save: async () => true,
            discard: () => {},
          },
          hotwordsSupported: true,
          onClose: () => {},
        },
      }).body;

      expect(gpuReadyHtml).toContain('restart Eve to use GPU support');
      expect(gpuFailedHtml).toContain('Eve could not verify GPU support.');
      expect(gpuSheetHtml).toContain('Eve will use CPU');
      expect(modelsSheetHtml).toContain('Eve deletes only model folders it created itself.');
      expect(vocabSheetHtml).toContain('Names and terms Eve should recognize.');
      for (const fragment of [gpuReadyHtml, gpuFailedHtml, gpuSheetHtml, modelsSheetHtml, vocabSheetHtml]) {
        expect(fragment).not.toContain('Murmur');
      }
    } finally {
      titleBar.dispose();
      settingsView.dispose();
      gpuPackCard.dispose();
      removeGpuSheet.dispose();
      removeModelsSheet.dispose();
      vocabularySheet.dispose();
    }
  });

  test('produces Eve-branded diagnostics reports, model progress copy, and main-process dialogs', async () => {
    const report = formatDiagnosticsReport({
      appVersion: '0.9.0-beta.6',
      windowsRelease: '10.0.22631',
      architecture: 'x64',
      serverState: { status: 'running', managed: true },
    });
    expect(report).toStartWith('Eve diagnostics\n');
    expect(report).not.toContain('Murmur');

    for (const modelDownload of [
      { model: 'small', size_gb: 0.5, status: 'downloading', phase: 'checking' },
      { model: 'small', size_gb: 0.5, status: 'downloading', phase: 'downloading', progress_percent: 25 },
      { model: 'small', size_gb: 0.5, status: 'downloading', phase: 'loading' },
    ] as const) {
      const view = getModelProgressView(modelDownload);
      expect(view).not.toBeNull();
      const copy = `${view!.title}\n${view!.summary}\n${view!.metrics ?? ''}`;
      expect(copy).toContain('Eve');
      expect(copy).not.toContain('Murmur');
    }

    // Bootstrap error dialog branding
    const brokenAppData = createTempDir('eve-bootstrap-branding-');
    writeFileSync(path.join(brokenAppData, 'Eve'), 'not a directory');
    const bootstrapResult = runIsolatedElectronScript<{
      errorBoxes: Array<{ title: string; content: string }>;
      quitCount: number;
    }>(`
      import { mock } from 'bun:test';
      const errorBoxes = [];
      let quitCount = 0;
      const electronMock = {
        app: {
          isPackaged: true,
          getPath: () => ${JSON.stringify(brokenAppData)},
          setPath: () => {},
          requestSingleInstanceLock: () => true,
          setAppUserModelId: () => {},
          quit: () => { quitCount += 1; },
        },
        dialog: {
          showMessageBox: async () => ({ response: 0 }),
          showErrorBox: (title, content) => errorBoxes.push({ title, content }),
        },
      };
      mock.module('electron', () => ({ ...electronMock, default: electronMock }));
      await import(${JSON.stringify(bootstrapModuleUrl)});
      process.stdout.write(JSON.stringify({ errorBoxes, quitCount }));
    `);
    expect(bootstrapResult.quitCount).toBe(1);
    expect(bootstrapResult.errorBoxes).toHaveLength(1);
    expect(bootstrapResult.errorBoxes[0]!.title).toBe('Eve could not start');
    expect(bootstrapResult.errorBoxes[0]!.content).toContain('Eve');
    expect(bootstrapResult.errorBoxes[0]!.content).not.toContain('Murmur');

    // Main window data-reset confirmation dialog branding
    const mainFrame = {};
    const sender = { id: 1, mainFrame };
    const handlers = new Map<string, (event: { sender: typeof sender; senderFrame: object }) => Promise<boolean>>();
    const dialogs: Array<{ title?: string; message?: string; detail?: string; buttons?: string[] }> = [];
    const script = mainFunctions('setupMainWindowHandlers', 'requestDataReset');
    runInNewContext(`${script}\nsetupMainWindowHandlers();`, {
      IPC_CHANNELS,
      ...recordingGlobals(),
      app: { isPackaged: true, getPath: () => brokenAppData, on: () => {} },
      ipcMain: { handle: (channel: string, fn: (event: { sender: typeof sender; senderFrame: object }) => Promise<boolean>) => handlers.set(channel, fn) },
      mainWindow: { isDestroyed: () => false, webContents: sender },
      dataResetDialogOpen: false,
      dataResetRequested: null,
      quitCleanupStarted: false,
      dialog: {
        showMessageBox: async (_parent: unknown, options: (typeof dialogs)[number]) => {
          dialogs.push(options);
          return { response: 0 };
        },
        showErrorBox: () => {},
      },
      path,
      process: { argv: [], env: {}, platform: process.platform },
      prepareDataReset: () => ({ ok: true, sharedPaths: {} }),
      ensureDiagnosticLogDirectory: () => brokenAppData,
      shell: { openPath: async () => '' },
      cancelPendingClipboardCopies: () => {},
      quitForDataReset: () => {},
      serverManager: null,
      captureSession: null,
      transcriptionService: null,
      historyService: null,
      suspendClipboardPaste: () => {},
      log: { error: () => {} },
    });
    const deleteHandler = handlers.get(IPC_CHANNELS.DELETE_ALL_EVE_DATA)!;
    expect(await deleteHandler({ sender, senderFrame: mainFrame })).toBeFalse();
    expect(dialogs).toHaveLength(1);
    const dialogText = `${dialogs[0]!.title}\n${dialogs[0]!.message}\n${dialogs[0]!.detail}\n${dialogs[0]!.buttons?.join(' ')}`;
    expect(dialogText).toContain('Delete all Eve data');
    expect(dialogText).not.toContain('Murmur');
  });

  test('uses an Eve-branded default export name when exporting hotwords', () => {
    const userDataDir = createTempDir('eve-hotwords-export-');
    const exportPath = path.join(userDataDir, 'saved-hotwords.csv');
    const result = runIsolatedElectronScript<{
      canceledResult: unknown;
      savedResult: unknown;
      dialogCalls: Array<{ title?: string; defaultPath?: string }>;
      writtenContent: string;
    }>(`
      import { readFileSync } from 'node:fs';
      import { mock } from 'bun:test';
      const handlers = new Map();
      const dialogCalls = [];
      let callIndex = 0;
      const electronMock = {
        app: {
          getPath: () => ${JSON.stringify(userDataDir)},
          getVersion: () => '0.9.0-beta.6',
          isPackaged: true,
          getLoginItemSettings: () => ({ openAtLogin: false }),
          setLoginItemSettings: () => {},
          on: () => {},
        },
        BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
        ClipboardItem: class {},
        clipboard: {},
        dialog: {
          showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
          showSaveDialog: async (options) => {
            dialogCalls.push(options);
            return callIndex++ === 0
              ? { canceled: true }
              : { canceled: false, filePath: ${JSON.stringify(exportPath)} };
          },
        },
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
      setupIpcHandlers();
      const exportHandler = handlers.get(${JSON.stringify(IPC_CHANNELS.HOTWORDS_EXPORT)});
      const canceledResult = await exportHandler({}, 'Eve, dictation');
      const savedResult = await exportHandler({}, 'Eve, dictation');
      process.stdout.write(JSON.stringify({
        canceledResult,
        savedResult,
        dialogCalls,
        writtenContent: readFileSync(${JSON.stringify(exportPath)}, 'utf8'),
      }));
    `);

    expect(result.canceledResult).toBeFalse();
    expect(result.savedResult).toBeTrue();
    expect(result.dialogCalls).toHaveLength(2);
    expect(result.dialogCalls[0]!.defaultPath).toBe('eve-hotwords.csv');
    expect(result.dialogCalls[0]!.defaultPath).not.toContain('murmur');
    expect(result.writtenContent).toBe('Eve, dictation');
  });

  test('uses the cactus resource family and responds to nativeTheme changes across app and tray', () => {
    const result = runIsolatedElectronScript<{
      appIconPath: string;
      lightIconPath: string;
      darkIconPath: string;
      highContrastIconPath: string;
      initialImage: string;
      updatedImages: string[];
      toolTip: string;
      menuLabels: string[];
      showCalls: number;
      quitCalls: number;
    }>(`
      import { EventEmitter } from 'node:events';
      import { mock } from 'bun:test';

      process.resourcesPath = ${JSON.stringify(path.join(APP_ROOT, 'nonexistent-resources'))};

      const nativeTheme = Object.assign(new EventEmitter(), {
        inForcedColorsMode: false,
        shouldUseHighContrastColors: false,
        shouldUseDarkColorsForSystemIntegratedUI: true,
      });

      let initialImage = '';
      const updatedImages = [];
      let toolTip = '';
      let menuTemplate = [];
      let trayInstance;
      let quitCalls = 0;

      class MockTray extends EventEmitter {
        constructor(image) {
          super();
          initialImage = image.path;
          trayInstance = this;
        }
        setImage(image) { updatedImages.push(image.path); }
        setToolTip(text) { toolTip = text; }
        setContextMenu(menu) { menuTemplate = menu; }
      }

      const electronMock = {
        app: {
          getAppPath: () => ${JSON.stringify(APP_ROOT)},
          quit: () => { quitCalls += 1; },
        },
        nativeImage: {
          createFromPath: (filePath) => ({ path: filePath, isEmpty: () => false }),
        },
        nativeTheme,
        Tray: MockTray,
        Menu: { buildFromTemplate: (template) => template },
      };

      mock.module('electron', () => ({ ...electronMock, default: electronMock }));
      const { getEveIcon, getEveTrayIcon } = await import(${JSON.stringify(appIconModuleUrl)});
      const { setupTray } = await import(${JSON.stringify(trayModuleUrl)});

      const appIconPath = getEveIcon()?.path ?? '';
      const lightIconPath = getEveTrayIcon('light')?.path ?? '';
      const darkIconPath = getEveTrayIcon('dark')?.path ?? '';
      const highContrastIconPath = getEveTrayIcon('high-contrast')?.path ?? '';

      let showCalls = 0;
      setupTray(() => { showCalls += 1; });

      nativeTheme.shouldUseDarkColorsForSystemIntegratedUI = false;
      nativeTheme.emit('updated');

      nativeTheme.inForcedColorsMode = true;
      nativeTheme.emit('updated');

      nativeTheme.inForcedColorsMode = false;
      nativeTheme.shouldUseHighContrastColors = true;
      nativeTheme.emit('updated');

      trayInstance.emit('click');
      menuTemplate.find((item) => item.label === 'Show Window')?.click?.();
      menuTemplate.find((item) => item.label === 'Quit')?.click?.();

      process.stdout.write(JSON.stringify({
        appIconPath,
        lightIconPath,
        darkIconPath,
        highContrastIconPath,
        initialImage,
        updatedImages,
        toolTip,
        menuLabels: menuTemplate.map((item) => item.label).filter(Boolean),
        showCalls,
        quitCalls,
      }));
    `);

    expect(path.basename(result.appIconPath)).toBe('icon.ico');
    expect(path.basename(result.lightIconPath)).toBe('tray-light.ico');
    expect(path.basename(result.darkIconPath)).toBe('tray-dark.ico');
    expect(path.basename(result.highContrastIconPath)).toBe('tray-high-contrast.ico');
    expect(path.basename(result.initialImage)).toBe('tray-dark.ico');
    expect(result.updatedImages.map((filePath) => path.basename(filePath))).toEqual([
      'tray-light.ico',
      'tray-high-contrast.ico',
      'tray-high-contrast.ico',
    ]);
    expect(result.toolTip).toContain('Eve');
    expect(result.toolTip).not.toContain('Murmur');
    expect(result.menuLabels).toEqual(['Eve', 'Show Window', 'Quit']);
    expect(result.showCalls).toBe(2);
    expect(result.quitCalls).toBe(1);
  });
});
