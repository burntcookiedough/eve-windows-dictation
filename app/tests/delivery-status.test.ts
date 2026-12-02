import { describe, expect, test } from 'bun:test';
import { recordingDelivery } from '../src/main/services/delivery-status.js';
import type { DeliveryOutcome } from '../src/main/services/pipeline.js';
import type { HistoryEntryWithGroup } from '../src/shared/types.js';

const saved = { id: 'synthetic', dateGroup: 'Today' } as unknown as HistoryEntryWithGroup;

describe('recordingDelivery', () => {
  test.each([
    [{ kind: 'skipped_unsafe', reason: 'clipboard_sequence_unavailable', copied: false }, 'paste_skipped'],
    [{ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false }, 'paste_skipped'],
    [{ kind: 'skipped_unsafe', reason: 'paste_unavailable', copied: false }, 'paste_skipped'],
    [{ kind: 'skipped_unsafe', reason: 'foreground_changed', copied: false }, 'saved_not_pasted'],
    [{ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: true }, 'copied_not_pasted'],
    [{ kind: 'skipped_unsafe', reason: 'target_elevated', copied: true }, 'admin_copied'],
    [{ kind: 'skipped_unsafe', reason: 'target_elevated', copied: false }, 'admin_saved'],
    [{ kind: 'skipped_unsafe', reason: 'input_blocked', copied: false }, 'saved_not_pasted'],
    [{ kind: 'skipped_unsafe', reason: 'input_blocked', copied: true }, 'copied_not_pasted'],
    [{ kind: 'skipped_unsafe', reason: 'target_unverified', copied: false }, 'saved_not_pasted'],
    [{ kind: 'skipped_unsafe', reason: 'target_unverified', copied: true }, 'copied_not_pasted'],
    [{ kind: 'copy_skipped' }, 'copy_skipped'],
    [{ kind: 'pasted' }, 'pasted'],
  ] as Array<[DeliveryOutcome, string]>)('%o shows %s', (delivery, expected) => {
    expect(recordingDelivery({ delivery, entryWithGroup: saved, historyFailed: false })).toBe(expected);
  });

  test('a skipped paste without a History copy is a failure', () => {
    expect(recordingDelivery({
      delivery: { kind: 'skipped_unsafe', reason: 'clipboard_sequence_unavailable', copied: false },
      entryWithGroup: null, historyFailed: true,
    })).toBe('failed');
  });
});
