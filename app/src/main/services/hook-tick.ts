import { uptime } from 'node:os';

/**
 * Milliseconds since Windows started, as a 64-bit count. This is the clock behind
 * KBDLLHOOKSTRUCT.time (uiohook's `e.time`), which holds only its low 32 bits.
 */
export function hookTickNow(): number {
  return Math.round(uptime() * 1000);
}
