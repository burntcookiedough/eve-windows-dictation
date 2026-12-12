import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { loadWithFakes } from './support/load-with-fakes';

test.each(['display-removed', 'display-metrics-changed'])('%s moves the overlay only while capturing', change => {
  const screen = new EventEmitter();
  const moved: unknown[] = [];
  const { trackOverlayDisplay } = loadWithFakes<typeof import('../src/main/windows/overlay-display-follow')>(
    'src/main/windows/overlay-display-follow.ts',
    {
      electron: { screen },
      './overlay.js': { positionOverlayOnActiveDisplay: (window: unknown) => moved.push(window) },
      '../lib/logger.js': { createLogger: () => ({ info: () => {}, debug: () => {} }) },
    },
  );
  let overlay: any = null;
  let capturing = false;
  trackOverlayDisplay({ overlay: () => overlay, capturing: () => capturing });
  const emit = () => screen.emit(change, {}, { id: 1, bounds: {} }, ['workArea']);

  capturing = true;
  emit(); // No overlay yet: it is read at each change, not at registration.
  overlay = { id: 'overlay' };
  capturing = false;
  emit();
  expect(moved).toEqual([]);

  capturing = true;
  emit();
  expect(moved).toEqual([overlay]);
});
