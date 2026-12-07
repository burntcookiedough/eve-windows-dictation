import { expect, test } from 'bun:test';
import { hookTickNow } from '../src/main/services/hook-tick.js';

const TOLERANCE_MS = 100;

// The hotkey recovery boundary compares hookTickNow() with the hook's GetTickCount stamps.
test.skipIf(process.platform !== 'win32')('hookTickNow reads the same clock as Windows tick counts', () => {
  const before = hookTickNow();
  const child = Bun.spawnSync([
    'pwsh',
    '-NoProfile',
    '-Command',
    '"$([Environment]::TickCount64) $([Environment]::TickCount -band 0xFFFFFFFFL)"',
  ], { windowsHide: true });
  const after = hookTickNow();
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  const [tick64, tick32] = child.stdout.toString().trim().split(' ').map(Number);

  expect(tick64).toBeGreaterThanOrEqual(before - TOLERANCE_MS);
  expect(tick64).toBeLessThanOrEqual(after + TOLERANCE_MS);
  // Modular differences, because the 32-bit count wraps every 49.7 days.
  expect((tick32! - (before >>> 0)) | 0).toBeGreaterThanOrEqual(-TOLERANCE_MS);
  expect((tick32! - (after >>> 0)) | 0).toBeLessThanOrEqual(TOLERANCE_MS);
}, 30_000);
