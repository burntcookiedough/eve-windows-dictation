import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createLogger } from '../lib/logger.js';
import { resolvePasteHelperPath } from './paste-helper.js';

const log = createLogger('Hotkey');

// Electron exposes WTS lock/unlock on Windows, while console and Remote Desktop
// connection changes come from the native helper's session notifications.
export function watchSessionConnection(onConnection: (connected: boolean) => void): () => void {
  if (process.platform !== 'win32') return () => {};

  const helper = spawn(resolvePasteHelperPath(), ['hotkey-session'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const messages = createInterface({ input: helper.stdout });
  let stopping = false;
  let connected = true;
  messages.on('line', line => {
    if (stopping || (line !== 'connected' && line !== 'disconnected')) return;
    const next = line === 'connected';
    if (connected === next) return;
    connected = next;
    onConnection(connected);
  });
  helper.stdin.on('error', () => {});
  helper.on('error', () => {}); // The close event also follows a spawn failure.
  helper.on('close', () => {
    if (stopping) return;
    log.warn('Windows session connection monitor stopped');
    if (!connected) onConnection(true);
  });

  return () => {
    stopping = true;
    messages.close();
    helper.stdin.end();
  };
}
