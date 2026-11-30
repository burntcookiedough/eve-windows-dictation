import type { RecordingDelivery } from '../../shared/types.js';
import type { DispatchResult } from './pipeline.js';

/** What the pill reports for a finished dictation. */
export function recordingDelivery({ delivery, entryWithGroup, historyFailed }: Pick<DispatchResult, 'delivery' | 'entryWithGroup' | 'historyFailed'>): RecordingDelivery {
  if (delivery.kind === 'skipped_unsafe') {
    if (delivery.copied) return historyFailed ? 'history_failed' : 'copied_not_pasted';
    if (!entryWithGroup) return 'failed';
    // Only a deliberate focus change makes the History copy the expected result.
    return delivery.reason === 'foreground_changed' ? 'saved' : 'paste_skipped';
  }
  if (delivery.kind !== 'failed' && historyFailed) return 'history_failed';
  return delivery.kind;
}
