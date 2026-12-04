import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createLogger } from '../lib/logger.js';
import { resolvePasteHelperPath } from './paste-helper.js';

const log = createLogger('Hotkey');

export type HotkeySessionEvent = 'lock' | 'unlock' | 'suspend' | 'resume' | 'disconnect' | 'connect';

export interface WatchHotkeySessionDeps {
  platform?: NodeJS.Platform;
  spawn?: typeof spawn;
  resolveHelperPath?: typeof resolvePasteHelperPath;
}

// The native helper stamps Windows session and power notifications before they
// reach JS, on the same clock as uiohook's key events.
export function watchHotkeySession(
  onEvent: (event: HotkeySessionEvent, tick: number) => void,
  onReady: (ready: boolean) => void,
  deps: WatchHotkeySessionDeps = {},
): () => void {
  if ((deps.platform ?? process.platform) !== 'win32') return () => {};

  const spawnHelper = deps.spawn ?? spawn;
  const resolveHelper = deps.resolveHelperPath ?? resolvePasteHelperPath;
  const helper = spawnHelper(resolveHelper(), ['hotkey-session'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const messages = createInterface({ input: helper.stdout });
  let stopping = false;
  let ready = false;
  messages.on('line', line => {
    if (stopping) return;
    if (!ready && line === 'ready') {
      ready = true;
      onReady(true);
      return;
    }
    if (!ready) return;
    const match = /^(lock|unlock|suspend|resume|disconnect|connect) ([0-9]{1,16})$/.exec(line);
    if (!match) return;
    const tick = Number(match[2]);
    if (!Number.isSafeInteger(tick)) return;
    onEvent(match[1] as HotkeySessionEvent, tick);
  });
  helper.stdin.on('error', () => {});
  const unavailable = () => {
    if (stopping) return;
    stopping = true;
    messages.close();
    helper.stdin.end();
    log.warn('Windows session connection monitor stopped');
    onReady(false);
  };
  helper.on('error', unavailable);
  helper.on('exit', unavailable);
  helper.on('close', unavailable);
  messages.on('error', unavailable);
  messages.on('close', unavailable);

  return () => {
    stopping = true;
    messages.close();
    helper.stdin.end();
  };
}
