/** Keeps the overlay on a valid display while a recording captures audio. */
import { screen, type BrowserWindow } from 'electron';
import { positionOverlayOnActiveDisplay } from './overlay.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('App');

// Handle display configuration changes (monitors added/removed/changed)
export function trackOverlayDisplay({ overlay, capturing }: {
  overlay: () => BrowserWindow | null;
  capturing: () => boolean;
}): void {
  screen.on('display-removed', (_event, oldDisplay) => {
    log.info('Display removed', { displayId: oldDisplay.id, bounds: oldDisplay.bounds });
    const overlayWindow = overlay();
    if (capturing() && overlayWindow) {
      // Reposition overlay to ensure it's on a valid display
      positionOverlayOnActiveDisplay(overlayWindow);
      log.debug('Repositioned overlay after display removal');
    }
  });

  screen.on('display-metrics-changed', (_event, display, changedMetrics) => {
    log.info('Display metrics changed', { displayId: display.id, changedMetrics });
    const overlayWindow = overlay();
    if (capturing() && overlayWindow) {
      // Reposition overlay in case work area changed
      positionOverlayOnActiveDisplay(overlayWindow);
      log.debug('Repositioned overlay after display metrics change');
    }
  });
}
