import { IPC_CHANNELS } from '../../src/shared/constants.js';
import * as historyValidation from '../../src/shared/history-validation.js';
import * as historyExport from '../../src/main/services/history-export.js';
import type { HistoryService } from '../../src/main/services/history.js';
import { loadWithFakes } from './load-with-fakes';

type Api = Record<string, (...args: any[]) => Promise<any>>;
type SaveDialog = (options: Record<string, any>) => { canceled: boolean; filePath?: string };

const constants = { IPC_CHANNELS };
const logger = { createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) };

/**
 * The production preload API wired to the production History IPC handlers, with
 * only Electron replaced. Arguments and results are cloned as IPC would.
 */
export function connectHistory(
  service: HistoryService | undefined,
  saveDialog: SaveDialog = () => ({ canceled: true }),
) {
  const handlers = new Map<string, (event: object, ...args: unknown[]) => unknown>();
  const requests: string[] = [];
  const dialogs: Array<Record<string, any>> = [];

  const main = loadWithFakes<{ setupIpcHandlers: (history?: HistoryService) => void }>('src/main/ipc/handlers.ts', {
    electron: {
      app: { isPackaged: false },
      BrowserWindow: { getAllWindows: () => [] },
      dialog: {
        showSaveDialog: async (options: Record<string, any>) => {
          dialogs.push(options);
          return saveDialog(options);
        },
      },
      ipcMain: { handle: (channel: string, handler: never) => handlers.set(channel, handler), on: () => {} },
      shell: {},
    },
    'node:fs/promises': {},
    'node:os': {},
    '../../shared/constants.js': constants,
    '../../shared/history-validation.js': historyValidation,
    '../services/history-export.js': historyExport,
    '../services/history-retention.js': { createHistoryRetentionIpcHandlers: () => ({}) },
    '../login-item-policy.js': { applyLaunchOnBoot: () => {}, reconcileLegacyLoginItems: () => ({ ignoredLegacyCandidates: 0 }) },
    '../lib/logger.js': logger,
    '../../shared/release-update.js': {},
    '../../shared/types.js': {},
    '../../shared/hotwords.js': {},
    '../../shared/insights.js': {},
    '../services/clipboard.js': {},
    '../services/diagnostics-report.js': {},
    '../services/settings.js': {},
    '../windows/main.js': {},
    '../services/server-settings.js': {},
    '../services/hotkey.js': {},
    '../services/keycodes.js': {},
    '../services/server-api-url.js': {},
  });
  main.setupIpcHandlers(service);

  const exposed: Record<string, Api> = {};
  loadWithFakes('src/main/preload/main.ts', {
    electron: {
      contextBridge: { exposeInMainWorld: (name: string, value: Api) => { exposed[name] = value; } },
      ipcRenderer: {
        invoke: async (channel: string, ...args: unknown[]) => {
          requests.push(channel);
          const handler = handlers.get(channel);
          if (!handler) throw new Error(`No handler for ${channel}`);
          return structuredClone(await handler({}, ...structuredClone(args)));
        },
        on: () => {},
        send: () => {},
        removeListener: () => {},
        removeAllListeners: () => {},
      },
    },
    '../../shared/constants.js': constants,
  });

  const api = exposed.murmurMain;
  if (!api) throw new Error('The preload did not expose murmurMain');
  return { api, requests, dialogs };
}
