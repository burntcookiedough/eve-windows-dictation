/**
 * Owns Eve's two windows. Read the bindings directly, so a read is never stale,
 * and write them only through the attach functions.
 */
import type { BrowserWindow } from 'electron';

export let mainWindow: BrowserWindow | null = null;
export let overlayWindow: BrowserWindow | null = null;

export function attachMainWindow(window: BrowserWindow): void {
  mainWindow = window;
}

export function attachOverlayWindow(window: BrowserWindow): void {
  overlayWindow = window;
}
