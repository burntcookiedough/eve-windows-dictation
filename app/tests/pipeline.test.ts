import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { TextFrameFinal } from '../src/shared/protocol.js';
import { finalDelivery, type DeliveryMode, type Settings, type TranscriptionEntry } from '../src/shared/types.js';
import type { ClipboardCopyOutcome, ClipboardPasteOutcome } from '../src/main/services/clipboard.js';

const pasteText = mock(async (): Promise<ClipboardPasteOutcome> => ({ kind: 'pasted' }));
const copyToClipboard = mock(async (): Promise<ClipboardCopyOutcome> => ({ kind: 'copied' }));

mock.module('../src/main/services/clipboard.js', () => ({
  pasteText,
  copyToClipboard,
}));

const { applyPostProcessing, buildEntry, processFinalTranscription } = await import('../src/main/services/pipeline.js');

const settings: Settings = {
  hotkey: { keycode: 3675, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
  longHotkey: { keycode: 3675, ctrlKey: true, altKey: false, shiftKey: true, metaKey: false },
  holdToTalk: true,
  delivery: 'paste_keep_clipboard',
  silenceTimeout: 15,
  appendPeriod: true,
  appendSpace: false,
  spokenLineBreaks: false,
  selectedDeviceId: 'default',
  launchOnBoot: false,
  startMinimized: false,
  hotwordsEnabled: false,
  hotwordsCsl: '',
};

const frame: TextFrameFinal = {
  frame: 'text',
  type: 'final',
  text: 'Hello from eve',
  confidence: 0.95,
  transcription_time: 1.2,
  audio_duration: 3,
};

describe('processFinalTranscription', () => {
  beforeEach(() => {
    pasteText.mockClear();
    copyToClipboard.mockClear();
  });

  test('pastes processed text and restores the clipboard by default', async () => {
    const saved: TranscriptionEntry[] = [];

    const result = await processFinalTranscription(
      frame,
      settings,
      { save: (entry: TranscriptionEntry) => saved.push(entry) },
      'quick',
      12345
    );

    expect(pasteText).toHaveBeenCalledTimes(1);
    expect(pasteText).toHaveBeenCalledWith('Hello from eve.', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
      snapshotFailure: undefined,
      signal: expect.any(AbortSignal),
      deadlineUnixMs: expect.any(Number),
      activation: { deadlineUnixMs: expect.any(Number), stopForegroundHandle: null },
      onDispatch: expect.any(Function),
    });
    expect(copyToClipboard).not.toHaveBeenCalled();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.text).toBe('Hello from eve.');
    expect(saved[0]?.wordCount).toBe(3);
    expect(result.entryWithGroup?.dateGroup).toBe('Today');
    expect(result.delivery).toEqual({ kind: 'pasted' });
  });

  test('copies without pasting in copy-only mode', async () => {
    const saved: TranscriptionEntry[] = [];
    const result = await processFinalTranscription(
      frame,
      { ...settings, delivery: 'copy_only' },
      { save: entry => saved.push(entry) },
      'quick'
    );

    expect(pasteText).not.toHaveBeenCalled();
    expect(copyToClipboard).toHaveBeenCalledWith('Hello from eve.', undefined, expect.any(AbortSignal), expect.any(Number));
    expect(result.delivery).toEqual({ kind: 'copied' });
    expect(saved).toHaveLength(1);
  });

  test('saves the final to History before a pending clipboard write resolves', async () => {
    let finishCopy: ((outcome: ClipboardCopyOutcome) => void) | undefined;
    copyToClipboard.mockImplementationOnce(() => new Promise((resolve) => {
      finishCopy = resolve;
    }));

    const save = mock(() => {});
    let completed = false;
    const dispatch = processFinalTranscription(
      frame,
      { ...settings, delivery: 'copy_only' },
      { save },
      'quick'
    ).then(() => { completed = true; });

    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ text: 'Hello from eve.' }));
    expect(completed).toBe(false);
    finishCopy?.({ kind: 'copied' });
    await dispatch;
    expect(completed).toBe(true);
  });

  test('preserves the paste failure without a second clipboard write', async () => {
    const failure = { kind: 'failed', clipboardWrite: 'written', dispatch: 'uncertain' } as const;
    pasteText.mockResolvedValueOnce(failure);

    const saved: TranscriptionEntry[] = [];
    const result = await processFinalTranscription(
      frame,
      { ...settings, delivery: 'paste_leave_text' },
      { save: entry => saved.push(entry) },
      'quick',
      12345
    );

    expect(pasteText).toHaveBeenCalledTimes(1);
    expect(copyToClipboard).not.toHaveBeenCalled();
    expect(result.delivery).toEqual(failure);
    expect(saved).toHaveLength(1);
  });

  test.each([
    ['paste_keep_clipboard', true],
    ['paste_leave_text', false],
  ] as const)('restores the clipboard after a paste only when keeping it (%s)', async (delivery, restoreClipboard) => {
    await processFinalTranscription(frame, { ...settings, delivery }, null, 'quick', 12345);

    expect(pasteText).toHaveBeenCalledWith('Hello from eve.', {
      restoreClipboard,
      targetWindowHandle: 12345,
      snapshotFailure: undefined,
      signal: expect.any(AbortSignal),
      deadlineUnixMs: expect.any(Number),
      activation: { deadlineUnixMs: expect.any(Number), stopForegroundHandle: null },
      onDispatch: expect.any(Function),
    });
  });

  test('retains dictated text in History when baseline protection aborts paste without auto-copy', async () => {
    const saved: TranscriptionEntry[] = [];
    const failure = { kind: 'failed', clipboardWrite: 'not_attempted', dispatch: 'not_attempted' } as const;
    pasteText.mockResolvedValueOnce(failure);
    const result = await processFinalTranscription(
      frame,
      settings,
      { save: (entry: TranscriptionEntry) => saved.push(entry) },
      'quick',
      12345,
    );
    expect(copyToClipboard).not.toHaveBeenCalled();
    expect(saved).toHaveLength(1);
    expect(saved[0].text).toBe('Hello from eve.');
    expect(result.entryWithGroup?.text).toBe(saved[0]?.text);
    expect(result.delivery).toEqual(failure);
  });

  test.each([
    ['paste_keep_clipboard', false],
    ['paste_leave_text', true],
  ] as const)('saves History after skipping a missing target (%s copies: %s)', async (delivery, copied) => {
    const save = mock(() => {});
    pasteText.mockResolvedValueOnce({ kind: 'skipped_unsafe', reason: 'no_target', copied: false });

    const result = await processFinalTranscription(frame, { ...settings, delivery }, { save }, 'quick', null);

    expect(result.delivery).toEqual({ kind: 'skipped_unsafe', reason: 'no_target', copied });
    expect(copyToClipboard).toHaveBeenCalledTimes(copied ? 1 : 0);
    expect(save).toHaveBeenCalledWith(result.entry);
  });

  test.each([
    { kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false },
    { kind: 'skipped_unsafe', reason: 'foreground_changed', copied: true },
    { kind: 'skipped_unsafe', reason: 'superseded', copied: false },
  ] as const)('saves History without rewriting the clipboard after %j', async (delivery) => {
    const save = mock(() => {});
    pasteText.mockResolvedValueOnce(delivery);

    const result = await processFinalTranscription(frame, settings, { save }, 'quick', 12345);

    expect(result.delivery).toEqual(delivery);
    expect(copyToClipboard).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith(result.entry);
  });

  test('reports a copy failure and still saves History', async () => {
    copyToClipboard.mockResolvedValueOnce({ kind: 'failed' });
    const save = mock(() => {});

    const result = await processFinalTranscription(frame, { ...settings, delivery: 'copy_only' }, { save });

    expect(result.delivery).toEqual({ kind: 'failed' });
    expect(save).toHaveBeenCalledWith(result.entry);
  });

  test('leaves the clipboard alone in History-only mode', async () => {
    const save = mock(() => {});
    const result = await processFinalTranscription(frame, { ...settings, delivery: 'history_only' }, { save }, 'quick', 12345);

    expect(result.delivery).toEqual({ kind: 'saved' });
    expect(save).toHaveBeenCalledWith(result.entry);
    expect(copyToClipboard).not.toHaveBeenCalled();
    expect(pasteText).not.toHaveBeenCalled();
  });

  test('reports History as the only output for an empty transcription', async () => {
    const save = mock(() => {});
    const result = await processFinalTranscription({ ...frame, text: '' }, settings, { save });

    expect(result.delivery).toEqual({ kind: 'saved' });
    expect(save).toHaveBeenCalledWith(result.entry);
    expect(result.entryWithGroup?.id).toBe(result.entry.id);
    expect(copyToClipboard).not.toHaveBeenCalled();
    expect(pasteText).not.toHaveBeenCalled();
  });

  test('reports a History failure separately from a paste that was sent', async () => {
    const result = await processFinalTranscription(frame, settings, { save: () => { throw new Error('Synthetic disk failure'); } }, 'quick', 12345);

    expect(result.delivery).toEqual({ kind: 'pasted' });
    expect(result.entryWithGroup).toBeNull();
    expect(result.historyFailed).toBe(true);
  });
});

describe('applyPostProcessing', () => {
  function processText(text: string, overrides: Partial<Settings>): string {
    const entry = buildEntry({ ...frame, text });
    return applyPostProcessing(entry, { ...settings, ...overrides }).text;
  }

  test('leaves the transcription unchanged when every text option is off', () => {
    expect(processText('hello  world, new line tab key', { appendPeriod: false, spokenLineBreaks: false }))
      .toBe('hello  world, new line tab key');
  });

  test('adds a final period only when the text lacks closing punctuation', () => {
    expect(processText('Send it', { appendPeriod: true })).toBe('Send it.');
    expect(processText('Send it?', { appendPeriod: true })).toBe('Send it?');
    expect(processText('', { appendPeriod: true })).toBe('');
  });

  test('turns both spoken line-break phrases into breaks together with the final period', () => {
    expect(processText('First point. New line. Second point, new paragraph third point', {
      appendPeriod: true,
      spokenLineBreaks: true,
    })).toBe('First point.\nSecond point,\n\nthird point.');
  });

  test('places the final period before trailing spoken breaks', () => {
    expect(processText('Closing thought new paragraph', { appendPeriod: true, spokenLineBreaks: true }))
      .toBe('Closing thought.\n\n');
  });

  test('keeps "tab key" as spoken text', () => {
    expect(processText('Press the tab key new line done', { appendPeriod: false, spokenLineBreaks: true }))
      .toBe('Press the tab key\ndone');
  });

  test('keeps casing from the transcription', () => {
    expect(processText('lowercase start. still lower', { appendPeriod: true })).toBe('lowercase start. still lower.');
  });

  test('stores the unprocessed transcription as originalText', () => {
    const entry = buildEntry({ ...frame, text: 'Draft new line text' });
    const processed = applyPostProcessing(entry, { ...settings, spokenLineBreaks: true, appendSpace: true });
    expect(processed.text).toBe('Draft\ntext. ');
    expect(processed.originalText).toBe('Draft new line text');
  });
});

describe('finalDelivery', () => {
  test.each([
    // Paste captured at keydown: restore unless both choices leave text on the clipboard.
    ['paste_leave_text', 'paste_leave_text', true, 'paste_leave_text'],
    ['paste_leave_text', 'copy_only', true, 'paste_leave_text'],
    ['paste_leave_text', 'paste_keep_clipboard', true, 'paste_keep_clipboard'],
    ['paste_leave_text', 'history_only', true, 'paste_keep_clipboard'],
    ['paste_keep_clipboard', 'paste_leave_text', true, 'paste_keep_clipboard'],
    // No paste: copy only when both choices leave text on the clipboard.
    ['history_only', 'paste_keep_clipboard', false, 'history_only'],
    ['history_only', 'paste_leave_text', false, 'history_only'],
    ['history_only', 'copy_only', false, 'history_only'],
    ['copy_only', 'paste_keep_clipboard', false, 'history_only'],
    ['copy_only', 'history_only', false, 'history_only'],
    ['copy_only', 'paste_leave_text', false, 'copy_only'],
    ['paste_keep_clipboard', 'copy_only', false, 'history_only'],
    ['paste_leave_text', 'copy_only', false, 'copy_only'],
  ] as const)('keydown %s, now %s, paste %p → %s', (atKeydown, current, paste, expected) => {
    expect(finalDelivery(atKeydown, current, paste)).toBe(expected);
  });

  test('never leaves the transcript on the clipboard when either choice keeps it off', () => {
    const modes: DeliveryMode[] = ['paste_keep_clipboard', 'paste_leave_text', 'copy_only', 'history_only'];
    const keepsClipboard = (mode: DeliveryMode) => mode === 'paste_keep_clipboard' || mode === 'history_only';
    for (const atKeydown of modes) for (const current of modes) for (const paste of [true, false]) {
      const result = finalDelivery(atKeydown, current, paste);
      if (keepsClipboard(atKeydown) || keepsClipboard(current)) {
        expect(result === 'paste_keep_clipboard' || result === 'history_only').toBe(true);
      }
    }
  });
});
