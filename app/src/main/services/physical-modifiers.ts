import koffi from 'koffi';
import { createLogger } from '../lib/logger.js';
import type { ModifierState } from './hotkey-gesture.js';

const log = createLogger('PhysicalModifiers');

const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_LWIN = 0x5b;
const VK_RWIN = 0x5c;
const KEY_DOWN_BIT = 0x8000;

type GetAsyncKeyStateFn = (vKey: number) => number;

let getAsyncKeyState: GetAsyncKeyStateFn | null | undefined;

function loadGetAsyncKeyState(): GetAsyncKeyStateFn | null {
  if (getAsyncKeyState !== undefined) return getAsyncKeyState;
  if (process.platform !== 'win32') {
    getAsyncKeyState = null;
    return null;
  }
  try {
    const user32 = koffi.load('user32.dll');
    getAsyncKeyState = user32.func('short __stdcall GetAsyncKeyState(int vKey)') as GetAsyncKeyStateFn;
  } catch (error) {
    log.error('Failed to bind user32.dll GetAsyncKeyState via koffi', {
      error: error instanceof Error ? error.message : String(error),
    });
    getAsyncKeyState = null;
  }
  return getAsyncKeyState;
}

/**
 * Decodes raw GetAsyncKeyState return values into logical modifier booleans.
 * Only bit 15 (0x8000) indicates the key is currently physically pressed;
 * bit 0 (0x0001) only means the key was pressed since an earlier call.
 */
export function decodePhysicalModifierStates(
  ctrl: number,
  alt: number,
  shift: number,
  lWin: number,
  rWin: number,
): ModifierState {
  return {
    ctrl: (ctrl & KEY_DOWN_BIT) !== 0,
    alt: (alt & KEY_DOWN_BIT) !== 0,
    shift: (shift & KEY_DOWN_BIT) !== 0,
    meta: (lWin & KEY_DOWN_BIT) !== 0 || (rWin & KEY_DOWN_BIT) !== 0,
  };
}

/**
 * Reads the current physical modifier state synchronously from Windows via
 * GetAsyncKeyState. Returns null on non-Windows platforms or if binding fails.
 */
export function readPhysicalModifiers(): ModifierState | null {
  const fn = loadGetAsyncKeyState();
  if (!fn) return null;
  return decodePhysicalModifierStates(
    fn(VK_CONTROL),
    fn(VK_MENU),
    fn(VK_SHIFT),
    fn(VK_LWIN),
    fn(VK_RWIN),
  );
}
