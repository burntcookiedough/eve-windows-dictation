import { describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { IPC_CHANNELS } from '../../src/shared/constants.js';
import { DEFAULT_SETTINGS } from '../../src/shared/types.js';
import type { ReleaseCheckStoreState } from '../../src/main/services/settings.js';
import { createReleaseUpdateChecker } from '../../src/main/services/release-check.js';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const openedUrls: string[] = [];
const sentMessages: Array<{ channel: string; payload: unknown }> = [];
const memorySettings = new Map<string, unknown>(Object.entries(DEFAULT_SETTINGS));

const fakeWindow = {
  isDestroyed: () => false,
  webContents: {
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => {
      sentMessages.push({ channel, payload });
    },
  },
};

const electronMock = {
  ClipboardItem: class {},
  clipboard: {
    writeText: () => {},
    readText: () => '',
  },
  app: {
    getPath: () => '.',
    getVersion: () => '0.9.0-beta.5',
    isPackaged: false,
    getLoginItemSettings: () => ({ openAtLogin: false, launchItems: [] }),
    setLoginItemSettings: () => {},
    on: () => {},
  },
  powerMonitor: new EventEmitter(),
  BrowserWindow: class {
    static fromWebContents() {
      return fakeWindow;
    }
    static getAllWindows() {
      return [fakeWindow];
    }
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true, filePath: undefined }),
  },
  shell: {
    openExternal: async (url: string) => {
      openedUrls.push(url);
    },
  },
  screen: {},
  nativeImage: { createFromPath: () => ({}) },
  Tray: class {},
  Menu: { buildFromTemplate: () => ({}) },
  nativeTheme: { shouldUseDarkColors: true },
  contextBridge: {},
  ipcRenderer: {},
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
    on: () => {},
    removeListener: () => {},
  },
};

mock.module('electron', () => ({
  ...electronMock,
  default: electronMock,
}));

mock.module('electron-store', () => ({
  default: class {
    readonly store: Record<string, unknown> = {};
    get(key: string) {
      return memorySettings.get(key);
    }
    set(key: string, value: unknown) {
      memorySettings.set(key, value);
    }
    onDidChange() {
      return () => {};
    }
  },
}));

const { setupIpcHandlers } = await import('../../src/main/ipc/handlers.js');
const { getReleaseCheckState, getSettings } = await import('../../src/main/services/settings.js');

describe('release update IPC toggle and external link behavior', () => {
  test('toggling checkForUpdates controls network requests and notice state, and open validates release URLs', async () => {
    let persisted: ReleaseCheckStoreState = {};
    let fetchCount = 0;
    const checker = createReleaseUpdateChecker({
      currentVersion: '0.9.0-beta.5',
      isEnabled: () => memorySettings.get('checkForUpdates') !== false,
      getState: () => persisted,
      setState: (next) => { persisted = next; },
      fetch: async () => {
        fetchCount += 1;
        return new Response(
          JSON.stringify([
            {
              tag_name: 'v0.9.0-beta.6',
              html_url: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.6',
              prerelease: true,
              draft: false,
            },
          ]),
          { status: 200 },
        );
      },
    });

    setupIpcHandlers(undefined, undefined, undefined, checker);

    const updateSetting = handlers.get(IPC_CHANNELS.UPDATE_SETTING)!;
    const getNotice = handlers.get(IPC_CHANNELS.RELEASE_UPDATE_GET)!;
    const dismissNotice = handlers.get(IPC_CHANNELS.RELEASE_UPDATE_DISMISS)!;
    const openRelease = handlers.get(IPC_CHANNELS.RELEASE_UPDATE_OPEN)!;
    const event = { sender: fakeWindow.webContents };

    // Disable before any check: toggle off clears notice and checkOnLaunch makes 0 requests.
    await updateSetting(event, 'checkForUpdates', false);
    expect(await checker.checkOnLaunch()).toBeNull();
    expect(fetchCount).toBe(0);
    expect(await getNotice(event)).toBeNull();

    // Enable: triggers check and broadcasts the found release.
    await updateSetting(event, 'checkForUpdates', true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchCount).toBe(1);
    expect(await getNotice(event)).toEqual({
      version: '0.9.0-beta.6',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.6',
    });
    expect(sentMessages.some((m) => m.channel === IPC_CHANNELS.RELEASE_UPDATE_CHANGED && m.payload !== null)).toBeTrue();

    // Disable again: clears active notice immediately without making requests.
    await updateSetting(event, 'checkForUpdates', false);
    expect(await getNotice(event)).toBeNull();
    expect(
      sentMessages.filter((m) => m.channel === IPC_CHANNELS.RELEASE_UPDATE_CHANGED).at(-1),
    ).toEqual({
      channel: IPC_CHANNELS.RELEASE_UPDATE_CHANGED,
      payload: null,
    });

    // Re-enable (within 24h throttle): restores valid cached notice with 0 extra requests.
    await updateSetting(event, 'checkForUpdates', true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchCount).toBe(1);
    expect(await getNotice(event)).toEqual({
      version: '0.9.0-beta.6',
      releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.6',
    });

    // Dismiss clears notice.
    await dismissNotice(event, '0.9.0-beta.6');
    expect(await getNotice(event)).toBeNull();

    // Open release accepts tag page and rejects download/external URLs.
    await openRelease(event, 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.6');
    expect(openedUrls).toEqual([
      'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.6',
    ]);
    await expect(
      openRelease(event, 'https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.6/Eve.Web.Setup.0.9.0-beta.6.exe'),
    ).rejects.toThrow('Invalid release URL');
    await expect(openRelease(event, 'https://example.com')).rejects.toThrow('Invalid release URL');
    expect(openedUrls).toHaveLength(1);

    // Normalized settings accessor treats null checkForUpdates as enabled (true), and
    // getReleaseCheckState ignores malformed persisted releaseCheck fields.
    memorySettings.set('checkForUpdates', null);
    expect(getSettings().checkForUpdates).toBe(true);
    memorySettings.set('releaseCheck', {
      lastCheckedAt: Number.NaN,
      dismissedVersion: 42,
      cachedNotice: { version: null, releaseUrl: 'https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v1.0.0' },
    });
    expect(getReleaseCheckState()).toEqual({});
  });
});
