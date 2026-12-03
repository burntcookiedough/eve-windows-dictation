import { createRequire } from 'node:module';
import { createLogger } from '../lib/logger.js';
import type { ModifierState } from './hotkey-gesture.js';

const log = createLogger('PhysicalModifiers');

const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_LWIN = 0x5b;
const VK_RWIN = 0x5c;
const KEY_DOWN_BIT = 0x8000;

// Map libuiohook UiohookKey codes to Win32 virtual-key codes so keydown
// snapshots can verify the triggering key itself reads as physically down.
const UIOHOOK_TO_WIN32_VK: Readonly<Record<number, number>> = {
  1: 0x1b, // Escape
  2: 0x31, 3: 0x32, 4: 0x33, 5: 0x34, 6: 0x35, 7: 0x36, 8: 0x37, 9: 0x38, 10: 0x39, 11: 0x30, // 1..9, 0
  12: 0xbd, // Minus
  13: 0xbb, // Equal
  14: 0x08, // Backspace
  15: 0x09, // Tab
  16: 0x51, 17: 0x57, 18: 0x45, 19: 0x52, 20: 0x54, 21: 0x59, 22: 0x55, 23: 0x49, 24: 0x4f, 25: 0x50, // Q..P
  26: 0xdb, // BracketLeft
  27: 0xdd, // BracketRight
  28: 0x0d, // Enter
  29: 0xa2, // Ctrl (VK_LCONTROL)
  30: 0x41, 31: 0x53, 32: 0x44, 33: 0x46, 34: 0x47, 35: 0x48, 36: 0x4a, 37: 0x4b, 38: 0x4c, // A..L
  39: 0xba, // Semicolon
  40: 0xde, // Quote
  41: 0xc0, // Backquote
  42: 0xa0, // Shift (VK_LSHIFT)
  43: 0xdc, // Backslash
  44: 0x5a, 45: 0x58, 46: 0x43, 47: 0x56, 48: 0x42, 49: 0x4e, 50: 0x4d, // Z..M
  51: 0xbc, // Comma
  52: 0xbe, // Period
  53: 0xbf, // Slash
  54: 0xa1, // ShiftRight (VK_RSHIFT)
  55: 0x6a, // NumpadMultiply
  56: 0xa4, // Alt (VK_LMENU)
  57: 0x20, // Space
  58: 0x14, // CapsLock
  59: 0x70, 60: 0x71, 61: 0x72, 62: 0x73, 63: 0x74, 64: 0x75, 65: 0x76, 66: 0x77, 67: 0x78, 68: 0x79, // F1..F10
  69: 0x90, // NumLock
  70: 0x91, // ScrollLock
  71: 0x67, 72: 0x68, 73: 0x69, 74: 0x6d, 75: 0x64, 76: 0x65, 77: 0x66, 78: 0x6b, // Numpad 7..6, -, +
  79: 0x61, 80: 0x62, 81: 0x63, 82: 0x60, 83: 0x6e, // Numpad 1..3, 0, .
  87: 0x7a, 88: 0x7b, // F11, F12
  91: 0x7c, 92: 0x7d, 93: 0x7e, 99: 0x7f, // F13..F16
  100: 0x80, 101: 0x81, 102: 0x82, 103: 0x83, 104: 0x84, 105: 0x85, 106: 0x86, 107: 0x87, // F17..F24
  3613: 0xa3, // CtrlRight (VK_RCONTROL)
  3637: 0x6f, // NumpadDivide
  3639: 0x2c, // PrintScreen
  3640: 0xa5, // AltRight (VK_RMENU)
  3655: 0x24, // Home
  3657: 0x21, // PageUp
  3663: 0x23, // End
  3665: 0x22, // PageDown
  3666: 0x2d, // Insert
  3667: 0x2e, // Delete
  3675: 0x5b, // Meta (VK_LWIN)
  3676: 0x5c, // MetaRight (VK_RWIN)
  57416: 0x26, // ArrowUp
  57419: 0x25, // ArrowLeft
  57421: 0x27, // ArrowRight
  57424: 0x28, // ArrowDown
};

type GetAsyncKeyStateFn = (vKey: number) => number;
type KoffiModule = {
  load: (path: string) => { func: (signature: string) => GetAsyncKeyStateFn };
};

export interface PhysicalKeySnapshot {
  modifiers: ModifierState;
  triggerKeyDown: boolean;
}

let getAsyncKeyState: GetAsyncKeyStateFn | null | undefined;

export function uiohookKeycodeToWin32Vk(keycode: number): number | null {
  return UIOHOOK_TO_WIN32_VK[keycode] ?? null;
}

function loadGetAsyncKeyState(): GetAsyncKeyStateFn | null {
  if (getAsyncKeyState !== undefined) return getAsyncKeyState;
  if (process.platform !== 'win32') {
    getAsyncKeyState = null;
    return null;
  }
  try {
    const require = createRequire(import.meta.url);
    const koffi = require('koffi') as KoffiModule;
    const user32 = koffi.load('user32.dll');
    getAsyncKeyState = user32.func('short __stdcall GetAsyncKeyState(int vKey)');
  } catch {
    log.warn('Physical modifier reader unavailable; using hook flags');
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
 * A trigger that still reads down lets the caller use the sample as evidence
 * of a missed modifier release. Unmapped keys and native failures use hook flags.
 */
export function readPhysicalKeyState(triggerKeycode: number): PhysicalKeySnapshot | null {
  const triggerVk = uiohookKeycodeToWin32Vk(triggerKeycode);
  if (triggerVk === null) return null;
  const fn = loadGetAsyncKeyState();
  if (!fn) return null;

  try {
    const modifiers = decodePhysicalModifierStates(
      fn(VK_CONTROL),
      fn(VK_MENU),
      fn(VK_SHIFT),
      fn(VK_LWIN),
      fn(VK_RWIN),
    );
    return { modifiers, triggerKeyDown: (fn(triggerVk) & KEY_DOWN_BIT) !== 0 };
  } catch {
    return null;
  }
}
