import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createLogger } from '../lib/logger.js';
import { resolvePasteHelperPath } from './paste-helper.js';

const log = createLogger('Hotkey');

export type HotkeySessionEvent = 'lock' | 'unlock' | 'suspend' | 'resume' | 'disconnect' | 'connect';

// The native helper stamps Windows session and power notifications before they
// reach JS, on the same clock as uiohook's key events.
export function watchHotkeySession(
  onEvent: (event: HotkeySessionEvent, tick: number) => void,
  onReady: (ready: boolean) => void,
): () => void {
  if (process.platform !== 'win32') return () => {};

  const helper = spawn(resolvePasteHelperPath(), ['hotkey-session'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const messages = createInterface({ input: helper.stdout });
  let stopping = false;
  messages.on('line', line => {
    if (stopping) return;
    if (line === 'ready') {
      onReady(true);
      return;
    }
    const match = /^(lock|unlock|suspend|resume|disconnect|connect) ([0-9]{1,16})$/.exec(line);
    if (!match) return;
    const tick = Number(match[2]);
    if (!Number.isSafeInteger(tick)) return;
    onReady(true);
    onEvent(match[1] as HotkeySessionEvent, tick);
  });
  helper.stdin.on('error', () => {});
  helper.on('error', () => {}); // The close event also follows a spawn failure.
  helper.on('close', () => {
    if (stopping) return;
    log.warn('Windows session connection monitor stopped');
    onReady(false);
  });

  return () => {
    stopping = true;
    messages.close();
    helper.stdin.end();
  };
}
