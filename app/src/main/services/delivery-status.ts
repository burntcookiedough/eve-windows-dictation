import type { RecordingDelivery } from '../../shared/types.js';
import type { DispatchResult } from './pipeline.js';

/**
 * What the pill reports for a finished dictation. `pasteWithheld` marks a final
 * Eve chose not to paste, so a plain save or copy still ends with a notice.
 */
export function recordingDelivery(
  { delivery, entryWithGroup, historyFailed }: Pick<DispatchResult, 'delivery' | 'entryWithGroup' | 'historyFailed'>,
  pasteWithheld = false,
): RecordingDelivery {
  if (delivery.kind === 'skipped_unsafe') {
    const elevated = delivery.reason === 'target_elevated';
    if (delivery.copied) return historyFailed ? 'history_failed' : elevated ? 'admin_copied' : 'copied_not_pasted';
    if (!entryWithGroup) return 'failed';
    if (elevated) return 'admin_saved';
    // The user moved on, Windows took no keys, or the window could not be
    // verified, so Eve kept the dictation in History only.
    return delivery.reason === 'foreground_changed' || delivery.reason === 'input_blocked'
      || delivery.reason === 'target_unverified' ? 'saved_not_pasted' : 'paste_skipped';
  }
  if (delivery.kind !== 'failed' && historyFailed) return 'history_failed';
  if (pasteWithheld && delivery.kind === 'copied') return 'copied_not_pasted';
  if (pasteWithheld && delivery.kind === 'saved') return 'saved_not_pasted';
  return delivery.kind;
}
