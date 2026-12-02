import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { perfTraceManager } from '../src/main/services/perf-trace.js';
import type { ClipboardCopyOutcome } from '../src/main/services/clipboard.js';
import { CaptureSession } from '../src/main/services/capture-session.js';
import { isPasteWarmingUp, PasteAbortCode, resolvePasteHelperPath } from '../src/main/services/paste-helper.js';
import { recordingDelivery } from '../src/main/services/delivery-status.js';
import { IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S } from '../src/shared/constants.js';
import type { TextFrameFinal } from '../src/shared/protocol.js';
import { DEFAULT_SETTINGS, finalDelivery } from '../src/shared/types.js';
import type { Settings, TranscriptionEntry } from '../src/shared/types.js';

class MockClipboardItem {
  readonly types: string[];
  private _items: Record<string, string | Blob | { title: string; url: string } | Promise<Blob | string>>;

  constructor(items: Record<string, string | Blob | { title: string; url: string } | Promise<Blob | string>>) {
    this._items = { ...items };
    this.types = Object.keys(items);
  }

  async getType(type: string): Promise<Blob | { title: string; url: string }> {
    if (!(type in this._items)) {
      throw new Error(`Failed to execute 'getType' on 'ClipboardItem': The type '${type}' was not found`);
    }
    const val = await this._items[type];
    if (typeof val === 'string') {
      return new Blob([val], { type });
    }
    return val as Blob | { title: string; url: string };
  }
}

let clipboardText = '';
let clipboardFormats: string[] = [];
let clipboardWrites: string[] = [];
let clipboardItems: MockClipboardItem[] = [];
let clipboardItemWrites: MockClipboardItem[][] = [];

const clipboardReadText = mock(async () => clipboardText);
const clipboardRead = mock(async () => {
  if (clipboardItems.length > 0) {
    const currentTypes = [...new Set(clipboardItems.flatMap((item) => item.types))].sort();
    const requestedTypes = [...clipboardFormats].sort();
    if (JSON.stringify(currentTypes) === JSON.stringify(requestedTypes)) {
      return clipboardItems;
    }
  }
  const record: Record<string, string> = {};
  for (const fmt of clipboardFormats) {
    record[fmt] = fmt === 'text/plain' ? clipboardText : `content for ${fmt}`;
  }
  return [new MockClipboardItem(record)];
});

const clipboardWriteText = mock(async (text: string) => {
  clipboardText = text;
  clipboardFormats = ['text/plain'];
  clipboardItems = [new MockClipboardItem({ 'text/plain': text })];
  clipboardWrites.push(text);
});

const clipboardWrite = mock(async (items: MockClipboardItem[]) => {
  clipboardItems = [...items];
  clipboardItemWrites.push([...items]);
  clipboardFormats = [...new Set(items.flatMap((item) => item.types))].sort();
  let foundText = false;
  for (const item of items) {
    if (item.types.includes('text/plain')) {
      const blob = await item.getType('text/plain');
      if (blob instanceof Blob) {
        clipboardText = await blob.text();
        foundText = true;
        break;
      }
    }
  }
  if (!foundText) {
    clipboardText = '';
  }
});

const clipboardClear = mock(() => {
  clipboardText = '';
  clipboardFormats = [];
  clipboardItems = [];
});

function execFileStub(
  command: string,
  args: string[],
  options: { windowsHide?: boolean; timeout?: number; signal?: AbortSignal } | ((error?: Error | null, stdout?: string) => void),
  callback?: (error?: Error | null, stdout?: string) => void
) {
  const done = typeof options === 'function' ? options : callback;
  done?.(null, '12345');
  return { kill: mock(() => {}) };
}
const execFile = mock(execFileStub);
const spawn = mock((_command?: string, _args?: string[], _options?: unknown): FakePasteHelper => {
  throw new Error('Simulated paste helper unavailable');
});

mock.module('electron', () => ({
  app: {
    getPath: () => process.env.TEMP ?? '.',
  },
  ClipboardItem: MockClipboardItem,
  clipboard: {
    readText: clipboardReadText,
    read: clipboardRead,
    writeText: clipboardWriteText,
    write: clipboardWrite,
    clear: clipboardClear,
  },
}));

mock.module('child_process', () => ({
  execFile,
  spawn,
}));

function setSyntheticClipboard(items: MockClipboardItem[], text?: string) {
  clipboardItems = [...items];
  clipboardFormats = [...new Set(items.flatMap((item) => item.types))].sort();
  if (typeof text === 'string') {
    clipboardText = text;
  }
}

const {
  copyToClipboard,
  pasteText,
  readFromClipboard,
  resumeClipboardPaste,
  simulatePaste,
  suspendClipboardPaste,
} = await import('../src/main/services/clipboard.js');
const { PersistentPasteHelper, pasteHelper } = await import('../src/main/services/paste-helper.js');
const { processFinalTranscription } = await import('../src/main/services/pipeline.js');
const clipboardSequence = 77;
const KEYDOWN_TICK = 4242;
let sequenceRead: ReturnType<typeof spyOn>;
let formatCount: ReturnType<typeof spyOn>;
let nativeWrite: ReturnType<typeof spyOn>;
beforeEach(() => {
  sequenceRead = spyOn(pasteHelper, 'clipboardSequence').mockResolvedValue(clipboardSequence);
  formatCount = spyOn(pasteHelper, 'clipboardFormatCount').mockImplementation(async () => clipboardFormats.length);
  nativeWrite = spyOn(pasteHelper, 'writeClipboardText').mockImplementation(async (text: string | null) => {
    if (text === null) {
      clipboardClear();
    } else {
      await clipboardWriteText(text);
    }
    return { kind: 'written', sequence: clipboardSequence };
  });
});
afterEach(() => {
  sequenceRead.mockRestore();
  formatCount.mockRestore();
  nativeWrite.mockRestore();
});

interface HelperRequest {
  id: number;
  type: 'ready' | 'foreground' | 'sequence' | 'write-clipboard' | 'paste' | 'commit' | 'discard';
  targetWindowHandle?: number;
  clipboardSequence?: number;
  deadlineUnixMs?: number;
  keydownTick?: number;
  text?: string | null;
  expectedSequence?: number;
}

class FakePasteHelper extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = mock(() => {});
  readonly requests: HelperRequest[] = [];

  constructor(handleRequest?: (request: HelperRequest, helper: FakePasteHelper) => void) {
    super();
    this.stdin.on('data', (data: Buffer) => {
      const request = JSON.parse(data.toString()) as HelperRequest;
      this.requests.push(request);
      if (handleRequest) handleRequest(request, this);
      else {
        if (request.type === 'discard') return;
        if (request.type === 'write-clipboard') {
          if (request.text === null) {
            clipboardClear();
          } else if (typeof request.text === 'string') {
            clipboardText = request.text;
            clipboardFormats = ['text/plain'];
            clipboardItems = [new MockClipboardItem({ 'text/plain': request.text })];
            clipboardWrites.push(request.text);
          }
          this.reply(request, 'written', { sequence: clipboardSequence });
          return;
        }
        const type = { ready: 'ready', foreground: 'foreground', sequence: 'sequence', paste: 'prepared', commit: 'pasted' }[request.type];
        const data = request.type === 'foreground' ? { handle: 12345 }
          : request.type === 'sequence' ? { sequence: clipboardSequence } : {};
        this.reply(request, type, data);
      }
    });
  }

  reply(request: HelperRequest, type: string, extra = {}) {
    const line = JSON.stringify({ id: request.id, type, ...extra });
    this.stdout.write(line.slice(0, 5));
    this.stdout.write(line.slice(5) + '\r\n');
  }

  crash() {
    this.emit('close', 1);
  }
}

// Abandoned read-only requests are replaced after 5 s. Tests shorten only that timer.
const STALE_LIMIT_IN_TESTS_MS = 60;
function shortenStaleReplyLimit() {
  const setRealTimeout = globalThis.setTimeout;
  return spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) =>
    setRealTimeout(callback, delay === 5000 ? STALE_LIMIT_IN_TESTS_MS : delay, ...args)) as typeof setTimeout);
}

describe('pasteText', () => {
  beforeEach(() => {
    // These tests isolate clipboard behavior after helper readiness is established.
    Object.defineProperty(pasteHelper, 'pasteWarmup', { configurable: true, value: undefined });
    clipboardText = 'previous';
    clipboardFormats = ['text/plain'];
    clipboardWrites = [];
    clipboardItemWrites = [];
    clipboardItems = [new MockClipboardItem({ 'text/plain': 'previous' })];
    clipboardReadText.mockClear();
    clipboardReadText.mockImplementation(async () => clipboardText);
    clipboardRead.mockClear();
    clipboardRead.mockImplementation(async () => {
      if (clipboardItems.length > 0) {
        const currentTypes = [...new Set(clipboardItems.flatMap((item) => item.types))].sort();
        const requestedTypes = [...clipboardFormats].sort();
        if (JSON.stringify(currentTypes) === JSON.stringify(requestedTypes)) {
          return clipboardItems;
        }
      }
      const record: Record<string, string> = {};
      for (const fmt of clipboardFormats) {
        record[fmt] = fmt === 'text/plain' ? clipboardText : `content for ${fmt}`;
      }
      return [new MockClipboardItem(record)];
    });
    clipboardWriteText.mockClear();
    clipboardWriteText.mockImplementation(async (text: string) => {
      clipboardText = text;
      clipboardFormats = ['text/plain'];
      clipboardItems = [new MockClipboardItem({ 'text/plain': text })];
      clipboardWrites.push(text);
    });
    clipboardWrite.mockClear();
    clipboardWrite.mockImplementation(async (items: MockClipboardItem[]) => {
      clipboardItems = [...items];
      clipboardItemWrites.push([...items]);
      clipboardFormats = [...new Set(items.flatMap((item) => item.types))].sort();
      let foundText = false;
      for (const item of items) {
        if (item.types.includes('text/plain')) {
          const blob = await item.getType('text/plain');
          if (blob instanceof Blob) {
            clipboardText = await blob.text();
            foundText = true;
            break;
          }
        }
      }
      if (!foundText) {
        clipboardText = '';
      }
    });
    clipboardClear.mockClear();
    execFile.mockClear();
  });

  afterEach(() => { Reflect.deleteProperty(pasteHelper, 'pasteWarmup'); });

  test('waits for Electron to finish a clipboard write before resolving copy', async () => {
    let finishWrite: (() => void) | undefined;
    clipboardWriteText.mockImplementationOnce((text: string) => new Promise((resolve) => {
      finishWrite = () => {
        clipboardText = text;
        clipboardFormats = ['text/plain'];
        clipboardWrites.push(text);
        resolve();
      };
    }));

    let copied = false;
    const copy = copyToClipboard('copied text').then(() => { copied = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(copied).toBe(false);
    expect(clipboardWrites).toEqual([]);
    finishWrite?.();
    await copy;

    expect(copied).toBe(true);
    expect(clipboardWrites).toEqual(['copied text']);
  });

  test('reports copy failure when Electron rejects the clipboard write', async () => {
    clipboardWriteText.mockImplementationOnce(async () => {
      throw new Error('synthetic write failure');
    });

    await expect(copyToClipboard('copied text')).resolves.toEqual({ kind: 'failed' });
    expect(clipboardWrites).toEqual([]);
  });

  test('reports copy failure when a resolved Electron write leaves the old clipboard intact', async () => {
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Previous copy' })], 'Previous copy');
    clipboardWriteText.mockResolvedValueOnce(undefined);

    await expect(copyToClipboard('Synthetic dictation')).resolves.toEqual({ kind: 'failed' });
    expect(clipboardText).toBe('Previous copy');
  });

  test('does not report copied when the native clipboard owner changes during read-back', async () => {
    sequenceRead.mockResolvedValueOnce(clipboardSequence).mockResolvedValueOnce(clipboardSequence + 1);

    await expect(copyToClipboard('Synthetic dictation')).resolves.toEqual({ kind: 'failed' });
  });

  test('releases the copy queue when verification cannot read the clipboard', async () => {
    const stalledRead = Promise.withResolvers<string>();
    clipboardReadText.mockImplementationOnce(() => stalledRead.promise);

    try {
      await expect(copyToClipboard('Synthetic dictation')).resolves.toEqual({ kind: 'failed' });
      await expect(copyToClipboard('Next copy')).resolves.toEqual({ kind: 'copied' });
    } finally {
      stalledRead.resolve('Synthetic dictation');
    }
  });

  for (const stalled of ['read', 'write'] as const) {
    test(`saves History before a stalled clipboard ${stalled} and ignores its late completion`, async () => {
      const began = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const historyEntries: TranscriptionEntry[] = [];
      const announced: string[] = [];
      const fixture = {
        frame: 'text', type: 'final', text: 'Synthetic dictation',
        confidence: 1, audio_duration: 1, transcription_time: 0.5,
      } as const;
      const settings = { ...DEFAULT_SETTINGS, delivery: 'paste_keep_clipboard', appendPeriod: false } as const;
      if (stalled === 'read') {
        clipboardReadText.mockImplementationOnce(async () => {
          began.resolve();
          await release.promise;
          return clipboardText;
        });
      } else {
        clipboardWriteText.mockImplementationOnce(async () => {
          began.resolve();
          await release.promise;
        });
      }
      const history = { save: (entry: TranscriptionEntry) => historyEntries.push(entry) };
      const dispatch = processFinalTranscription(fixture, settings, history, 'quick', 12345, undefined, {
        clipboardTimeoutMs: 50,
        onHistorySaved: entry => { announced.push(entry.id); },
      });
      try {
        await began.promise;
        const entriesAtClipboardStart = historyEntries.map(entry => entry.text);
        const announcedAtClipboardStart = [...announced];
        const result = await Promise.race([
          dispatch,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Clipboard finalization did not return')), 250)),
        ]);
        expect(entriesAtClipboardStart).toEqual(['Synthetic dictation']);
        expect(announcedAtClipboardStart).toEqual([result.entry.id]);
        expect(result.entryWithGroup?.text).toBe('Synthetic dictation');
        expect(result.delivery.kind).toBe('failed');

        const next = copyToClipboard('Next dictation');
        if (stalled === 'write') release.resolve();
        expect(await next).toEqual({ kind: 'copied' });
        release.resolve();
        await new Promise(resolve => setTimeout(resolve, 140));
        expect(clipboardWrites).toEqual(['Next dictation']);
        expect(execFile).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await dispatch;
      }
    });
  }

  test('never submits an expired dictation write waiting behind a pending Electron write', async () => {
    const writeStarted = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    clipboardWriteText.mockImplementationOnce(async () => {
      writeStarted.resolve();
      await finishWrite.promise;
    });
    const pending = copyToClipboard('Previous write');
    try {
      await writeStarted.promise;
      const { delivery } = await processFinalTranscription({
        frame: 'text', type: 'final', text: 'Expired dictation',
        confidence: 1, audio_duration: 1, transcription_time: 0.5,
      }, { ...DEFAULT_SETTINGS, delivery: 'copy_only' }, null, 'quick', null, undefined, { clipboardTimeoutMs: 25 });
      expect(delivery.kind).toBe('failed');
    } finally {
      finishWrite.resolve();
      await pending;
    }
    expect(await copyToClipboard('Next write')).toEqual({ kind: 'copied' });
    expect(clipboardWrites).toEqual(['Next write']);
  });

  test('a copy whose second sequence read fails is not reported as copied', async () => {
    sequenceRead.mockResolvedValueOnce(clipboardSequence).mockRejectedValueOnce(new Error('Synthetic sequence timeout'));
    expect(await copyToClipboard('Synthetic copy')).toEqual({ kind: 'failed' });
    expect(clipboardText).toBe('Synthetic copy');
  });

  test.each([false, true])('checks the queued copy deadline before the timeout callback runs (auto-paste: %s)', async (autoPaste) => {
    const writeStarted = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    clipboardWriteText.mockImplementationOnce(async () => {
      writeStarted.resolve();
      await finishWrite.promise;
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Previous copy' })], 'Previous copy');
    });
    const previous = copyToClipboard('Previous copy');
    const clock = spyOn(Date, 'now').mockReturnValue(100_000);
    try {
      await writeStarted.promise;
      const expired = processFinalTranscription({
        frame: 'text', type: 'final', text: 'Expired dictation',
        confidence: 1, audio_duration: 1, transcription_time: 0.5,
      }, { ...DEFAULT_SETTINGS, delivery: autoPaste ? 'paste_leave_text' : 'copy_only' }, null, 'quick', null, undefined, { clipboardTimeoutMs: 2000 });
      clock.mockReturnValue(102_001);
      finishWrite.resolve();
      expect((await expired).delivery).toEqual({ kind: 'failed' });
      expect(clipboardWrites).toEqual([]);
      expect(clipboardText).toBe('Previous copy');
    } finally {
      finishWrite.resolve();
      await previous;
      clock.mockRestore();
    }
  });

  test('returns Electron clipboard text asynchronously', async () => {
    clipboardText = 'synthetic clipboard text';

    await expect(readFromClipboard()).resolves.toBe('synthetic clipboard text');
  });

  test('handles a rejected delayed restore write without exposing its error', async () => {
    await pasteText('new text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });
    clipboardWriteText.mockImplementationOnce(async () => {
      throw new Error('synthetic restore failure');
    });

    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(clipboardWrites).toEqual(['new text']);
    expect(clipboardText).toBe('new text');
  });

  test('does not write or simulate paste when a clipboard read fails', async () => {
    clipboardReadText.mockImplementationOnce(async () => {
      throw new Error('synthetic read failure');
    });

    await expect(pasteText('new text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    })).resolves.toEqual({ kind: 'failed', clipboardWrite: 'not_attempted', dispatch: 'not_attempted' });

    expect(clipboardWrites).toEqual([]);
    expect(execFile).not.toHaveBeenCalled();
  });

  test('finishes a pending restore before a newer paste can write', async () => {
    await pasteText('first text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });

    let finishRead: ((text: string) => void) | undefined;
    clipboardReadText.mockImplementationOnce(() => new Promise((resolve) => {
      finishRead = resolve;
    }));
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(finishRead).toBeDefined();

    const secondPaste = pasteText('second text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });
    finishRead?.('first text');
    await secondPaste;

    expect(clipboardWrites).toEqual(['first text', 'previous', 'second text']);
    expect(clipboardText).toBe('second text');
  });

  test('releases the write queue when the restore snapshot never completes', async () => {
    await pasteText('Dictation', {
      restoreClipboard: true, targetWindowHandle: 12345,
    });
    const readStarted = Promise.withResolvers<void>();
    const finishRead = Promise.withResolvers<string>();
    clipboardReadText.mockImplementationOnce(() => {
      readStarted.resolve();
      return finishRead.promise;
    });
    await readStarted.promise;
    const nextCopy = copyToClipboard('New copy');
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([
        nextCopy,
        new Promise(resolve => { watchdog = setTimeout(() => resolve('queue blocked'), 1500); }),
      ])).resolves.toEqual({ kind: 'copied' });
    } finally {
      clearTimeout(watchdog);
      finishRead.resolve('Dictation');
      await nextCopy;
    }
    expect(clipboardWrites).toEqual(['Dictation', 'New copy']);
  });

  test('checks the current owner after preparing the baseline text for restoration', async () => {
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Baseline' })], 'Baseline');
    await pasteText('Dictation', {
      restoreClipboard: true, targetWindowHandle: 12345,
    });
    const getType = MockClipboardItem.prototype.getType;
    const clipboardReplaced = Promise.withResolvers<void>();
    const replaceDuringPreparation = spyOn(MockClipboardItem.prototype, 'getType').mockImplementation(async function (this: MockClipboardItem, type) {
      const data = await getType.call(this, type);
      if (data instanceof Blob && await data.text() === 'Baseline') {
        setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'New copy' })], 'New copy');
        clipboardReplaced.resolve();
      }
      return data;
    });
    try {
      await clipboardReplaced.promise;
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(clipboardWrites).toEqual(['Dictation']);
      expect(clipboardText).toBe('New copy');
    } finally {
      replaceDuringPreparation.mockRestore();
    }
  });

  test.each([false, true])('retains the original restore after a failed successor snapshot (old timer fired: %s)', async (oldTimerFired) => {
    setSyntheticClipboard([
      new MockClipboardItem({ 'text/plain': 'baseline', 'text/html': '<b>baseline</b>' }),
    ], 'baseline');
    await pasteText('first text', {
      restoreClipboard: true,      targetWindowHandle: 12345,
    });

    let rejectRead: ((error: Error) => void) | undefined;
    clipboardRead.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
    const failure = pasteText('second text', {
      restoreClipboard: true,      targetWindowHandle: 12345,
    });
    await new Promise((resolve) => setTimeout(resolve, oldTimerFired ? 800 : 0));
    expect(rejectRead).toBeDefined();
    rejectRead?.(new Error('Synthetic successor snapshot failure'));
    expect(await failure).toEqual({ kind: 'failed', clipboardWrite: 'not_attempted', dispatch: 'not_attempted' });
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(clipboardWrites).toEqual(['first text']);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(clipboardText).toBe('baseline');
    expect(clipboardWrite).toHaveBeenCalledTimes(1);
    const html = await clipboardItems[0].getType('text/html') as Blob;
    expect(await html.text()).toBe('<b>baseline</b>');
  });

  test('does not restore over a manual clipboard change observed by an async read', async () => {
    await pasteText('new text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });

    let finishRead: ((text: string) => void) | undefined;
    clipboardReadText.mockImplementationOnce(() => new Promise((resolve) => {
      finishRead = resolve;
    }));
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(finishRead).toBeDefined();

    clipboardText = 'user text';
    clipboardFormats = ['text/plain', 'text/html'];
    finishRead?.(clipboardText);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(clipboardWrites).toEqual(['new text']);
    expect(clipboardText).toBe('user text');
  });

  test('keeps pasted text on the clipboard long enough before restoring', async () => {
    const startedAt = Date.now();

    await pasteText('new text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0]?.[0]).toBe(resolvePasteHelperPath());
    expect(execFile.mock.calls[0]?.[1]).toContain('send-input');
    expect(execFile.mock.calls[0]?.[1]).toContain('12345');
    expect(execFile.mock.calls[0]?.[2]).toEqual({
      windowsHide: true, timeout: 8000, signal: expect.any(AbortSignal),
    });
    expect(clipboardText).toBe('new text');

    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(clipboardText).toBe('previous');
  });

  test('a dictation after one whose sequence was lost restores only its verified baseline', async () => {
    sequenceRead.mockResolvedValueOnce(clipboardSequence).mockResolvedValueOnce(null);
    expect(await pasteText('first dictation', { restoreClipboard: true, targetWindowHandle: 12345 }))
      .toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_sequence_unavailable', copied: false });
    sequenceRead.mockResolvedValue(clipboardSequence + 1);
    nativeWrite.mockImplementation(async (text: string | null) => {
      if (text === null) clipboardClear();
      else await clipboardWriteText(text);
      return { kind: 'written', sequence: clipboardSequence + 1 };
    });
    expect(await pasteText('second dictation', { restoreClipboard: true, targetWindowHandle: 12345 })).toEqual({ kind: 'pasted' });
    await new Promise((resolve) => setTimeout(resolve, 850));
    expect(clipboardWrites).toEqual(['first dictation', 'second dictation', 'first dictation']);
    expect(clipboardText).toBe('first dictation');
  });

  test('does not restore over a user clipboard change', async () => {
    await pasteText('new text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });

    clipboardText = 'user text';
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(clipboardText).toBe('user text');
  });

  test('does not restore over rich clipboard content with the same text', async () => {
    await pasteText('new text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });

    clipboardFormats = ['text/plain', 'text/html'];
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(clipboardText).toBe('new text');
    expect(clipboardFormats).toEqual(['text/plain', 'text/html']);
  });

  test('does not let an older paste restore over a newer paste', async () => {
    const firstPaste = pasteText('new text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const secondPaste = pasteText('new text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });

    await Promise.all([firstPaste, secondPaste]);
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(clipboardText).toBe('previous');
    expect(clipboardWrites).toContain('previous');
  });

  test('does not paste a superseded operation', async () => {
    const firstPaste = pasteText('first text', {
      restoreClipboard: false,
      targetWindowHandle: 11111,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const secondPaste = pasteText('second text', {
      restoreClipboard: false,
      targetWindowHandle: 22222,
    });

    await Promise.all([firstPaste, secondPaste]);

    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0]?.[1]).toContain('22222');
    expect(execFile.mock.calls[0]?.[1]).not.toContain('11111');
    expect(clipboardWrites).toEqual(['first text', 'second text']);
  });

  test('serializes an in-flight paste and restores the original sequence baseline', async () => {
    let finishFirstSimulation: ((error?: Error | null, stdout?: string) => void) | undefined;
    execFile.mockImplementationOnce((_command, _args, options, callback) => {
      finishFirstSimulation = typeof options === 'function' ? options : callback;
      return { kill: mock(() => {}) };
    });

    const firstPaste = pasteText('first text', {
      restoreClipboard: true,
      targetWindowHandle: 11111,
    });
    await new Promise((resolve) => setTimeout(resolve, 140));

    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0]?.[1]).toContain('11111');
    const secondPaste = pasteText('second text', {
      restoreClipboard: true,
      targetWindowHandle: 22222,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(clipboardText).toBe('first text');
    expect(execFile).toHaveBeenCalledTimes(1);

    finishFirstSimulation?.(null, '');
    await Promise.all([firstPaste, secondPaste]);

    expect(execFile).toHaveBeenCalledTimes(2);
    expect(execFile.mock.calls[1]?.[1]).toContain('22222');
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(clipboardText).toBe('previous');
  });

  test('keeps the original baseline when a newer paste starts during settling', async () => {
    const firstPaste = pasteText('first text', {
      restoreClipboard: true,
      targetWindowHandle: 11111,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const secondPaste = pasteText('second text', {
      restoreClipboard: true,
      targetWindowHandle: 22222,
    });

    await Promise.all([firstPaste, secondPaste]);

    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0]?.[1]).toContain('22222');
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(clipboardText).toBe('previous');
  });

  test('does not fall back to untargeted VBScript when targeted SendInput fails', async () => {
    execFile.mockImplementationOnce((_command: string, _args: string[], _options: unknown, callback: (error?: Error | null) => void) => {
      callback(new Error('target activation failed'));
      return { kill: mock(() => {}) };
    });

    await expect(simulatePaste(12345, clipboardSequence)).rejects.toThrow('target activation failed');
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  test('does not fall back to VBScript when the SendInput process fails', async () => {
    execFile.mockImplementationOnce((_command: string, _args: string[], _options: unknown, callback: (error?: Error | null) => void) => {
      callback(new Error('sendinput failed'));
      return { kill: mock(() => {}) };
    });

    await expect(simulatePaste(12345, clipboardSequence)).rejects.toThrow('sendinput failed');
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  test('keeps transcript on clipboard when restoreClipboard is disabled', async () => {
    await pasteText('final transcript', {
      restoreClipboard: false,
      targetWindowHandle: 12345,
    });

    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(clipboardText).toBe('final transcript');
  });

  test('restores rich clipboard content (text/html and text/plain) faithfully after paste', async () => {
    const htmlPayload = '<b>rich baseline</b>';
    const plainPayload = 'plain baseline';
    const initialItem = new MockClipboardItem({
      'text/plain': plainPayload,
      'text/html': htmlPayload,
    });
    setSyntheticClipboard([initialItem], plainPayload);

    await pasteText('transcription text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });

    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(clipboardItemWrites.length).toBeGreaterThanOrEqual(1);
    const lastWritten = clipboardItemWrites[clipboardItemWrites.length - 1];
    expect(lastWritten).toBeDefined();
    expect(lastWritten[0].types).toContain('text/html');
    expect(lastWritten[0].types).toContain('text/plain');
    const restoredHtmlBlob = (await lastWritten[0].getType('text/html')) as Blob;
    expect(await restoredHtmlBlob.text()).toBe(htmlPayload);
    const restoredTextBlob = (await lastWritten[0].getType('text/plain')) as Blob;
    expect(await restoredTextBlob.text()).toBe(plainPayload);
  });

  test('restores image/png binary payload faithfully after paste', async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const initialItem = new MockClipboardItem({
      'image/png': new Blob([pngBytes], { type: 'image/png' }),
    });
    setSyntheticClipboard([initialItem], '');

    await pasteText('transcription text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });

    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(clipboardItemWrites.length).toBeGreaterThanOrEqual(1);
    const lastWritten = clipboardItemWrites[clipboardItemWrites.length - 1];
    expect(lastWritten).toBeDefined();
    expect(lastWritten[0].types).toEqual(['image/png']);
    const restoredBlob = (await lastWritten[0].getType('image/png')) as Blob;
    const restoredBytes = new Uint8Array(await restoredBlob.arrayBuffer());
    expect(restoredBytes).toEqual(pngBytes);
  });

  test('restores custom raw OS file-list format faithfully after paste', async () => {
    const fileListPayload = 'file:///C:/path/to/file1.txt\r\nfile:///C:/path/to/file2.txt';
    const names = 'C:\\synthetic\\first.txt\0C:\\synthetic\\second.txt\0\0';
    const fileListBytes = new Uint8Array(20 + names.length * 2);
    const header = new DataView(fileListBytes.buffer);
    header.setUint32(0, 20, true); // DROPFILES.pFiles
    header.setUint32(16, 1, true); // DROPFILES.fWide
    for (let index = 0; index < names.length; index += 1) {
      header.setUint16(20 + index * 2, names.charCodeAt(index), true);
    }
    const osClipboardFormat = 'electron application/osclipboard;format="CF_HDROP"';
    const initialItem = new MockClipboardItem({
      'text/uri-list': fileListPayload,
      [osClipboardFormat]: new Blob([fileListBytes], { type: osClipboardFormat }),
    });
    setSyntheticClipboard([initialItem], fileListPayload);

    await pasteText('transcription text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });

    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(clipboardItemWrites.length).toBeGreaterThanOrEqual(1);
    const lastWritten = clipboardItemWrites[clipboardItemWrites.length - 1];
    expect(lastWritten).toBeDefined();
    expect(lastWritten[0].types).toContain('text/uri-list');
    expect(lastWritten[0].types).toContain(osClipboardFormat);
    const restoredFiles = await lastWritten[0].getType(osClipboardFormat) as Blob;
    expect(new Uint8Array(await restoredFiles.arrayBuffer())).toEqual(fileListBytes);
    const restoredUris = await lastWritten[0].getType('text/uri-list') as Blob;
    expect(await restoredUris.text()).toBe(fileListPayload);
  });

  test('restores bookmark (electron application/bookmark) faithfully after paste', async () => {
    const bookmarkPayload = { title: 'Eve Voice', url: 'https://eve.local' };
    const initialItem = new MockClipboardItem({
      'electron application/bookmark': bookmarkPayload,
    });
    setSyntheticClipboard([initialItem], '');

    await pasteText('transcription text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });

    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(clipboardItemWrites.length).toBeGreaterThanOrEqual(1);
    const lastWritten = clipboardItemWrites[clipboardItemWrites.length - 1];
    expect(lastWritten).toBeDefined();
    expect(lastWritten[0].types).toEqual(['electron application/bookmark']);
    const restoredBookmark = await lastWritten[0].getType('electron application/bookmark');
    expect(restoredBookmark).toEqual(bookmarkPayload);
  });

  test('preserves a newer payload when owned format names and plain text are unchanged', async () => {
    const pngA = new Uint8Array([137, 80, 78, 71, 1, 1, 1, 1]);
    const pngB = new Uint8Array([137, 80, 78, 71, 2, 2, 2, 2]);

    setSyntheticClipboard([
      new MockClipboardItem({
        'text/plain': 'shared text',
        'image/png': new Blob([pngA], { type: 'image/png' }),
      }),
    ], 'shared text');

    // Model an additional native format exposed alongside our plain-text write.
    // The user's subsequent update changes bytes without adding a format.
    clipboardWriteText.mockImplementationOnce(async (text: string) => {
      clipboardText = text;
      clipboardItems = [new MockClipboardItem({
        'text/plain': text,
        'image/png': new Blob([pngA], { type: 'image/png' }),
      })];
      clipboardFormats = ['text/plain', 'image/png'];
      clipboardWrites.push(text);
    });

    await pasteText('transcription text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    });

    // While waiting for restore, user copies new image B with identical format names and text
    setSyntheticClipboard([
      new MockClipboardItem({
        'text/plain': 'transcription text',
        'image/png': new Blob([pngB], { type: 'image/png' }),
      }),
    ], 'transcription text');

    await new Promise((resolve) => setTimeout(resolve, 800));

    // Must NOT restore over user's new image B
    expect(clipboardItemWrites).toEqual([]);
    const currentItem = clipboardItems[0];
    const currentBlob = (await currentItem.getType('image/png')) as Blob;
    const currentBytes = new Uint8Array(await currentBlob.arrayBuffer());
    expect(currentBytes).toEqual(pngB);
  });

  test('does not inspect unreadable old payloads when clipboard restoration is disabled', async () => {
    const readUnknownPayload = mock(async () => { throw new Error('Unreadable baseline'); });
    clipboardItems = [{ types: ['custom/unreadable'], getType: readUnknownPayload } as unknown as MockClipboardItem];
    clipboardFormats = ['custom/unreadable'];

    await pasteText('explicitly replace clipboard', {
      restoreClipboard: false,      targetWindowHandle: 12345,
    });

    expect(readUnknownPayload).not.toHaveBeenCalled();
    expect(clipboardText).toBe('explicitly replace clipboard');
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  test('restores an empty clipboard without inventing a text format', async () => {
    clipboardRead.mockImplementationOnce(async () => []);
    clipboardText = '';
    clipboardFormats = [];
    clipboardItems = [];
    await pasteText('temporary text', {
      restoreClipboard: true,      targetWindowHandle: 12345,
    });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(clipboardClear).toHaveBeenCalledTimes(1);
    expect(clipboardFormats).toEqual([]);
  });

  test('restores multiple items together in one native write', async () => {
    setSyntheticClipboard([
      new MockClipboardItem({ 'text/plain': 'first', 'text/html': '<b>first</b>' }),
      new MockClipboardItem({ 'image/png': new Blob([new Uint8Array([1, 2, 3])]) }),
    ], 'first');
    await pasteText('temporary text', {
      restoreClipboard: true,      targetWindowHandle: 12345,
    });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(clipboardWrite).toHaveBeenCalledTimes(1);
    expect(clipboardItemWrites[0].length).toBe(2);
    const first = await clipboardItemWrites[0][0].getType('text/html') as Blob;
    const second = await clipboardItemWrites[0][1].getType('image/png') as Blob;
    expect(await first.text()).toBe('<b>first</b>');
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  test('does not fall back to destructive text restore if atomic rich restore fails', async () => {
    setSyntheticClipboard([
      new MockClipboardItem({ 'text/plain': 'baseline', 'text/html': '<b>baseline</b>' }),
    ], 'baseline');
    clipboardWrite.mockImplementationOnce(async () => { throw new Error('Synthetic atomic write failure'); });
    await pasteText('temporary text', {
      restoreClipboard: true,      targetWindowHandle: 12345,
    });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(clipboardWrite).toHaveBeenCalledTimes(1);
    expect(clipboardWrites).toEqual(['temporary text']);
    expect(clipboardText).toBe('temporary text');
    expect(clipboardClear).not.toHaveBeenCalled();
  });

  test('aborts paste and preserves unknown clipboard when async snapshot getType fails for an unreadable format', async () => {
    const unreadableItem = {
      types: ['custom/unreadable'],
      getType: mock(async () => {
        throw new Error('OS format cannot be read');
      }),
    };
    clipboardItems = [unreadableItem as unknown as MockClipboardItem];
    clipboardFormats = ['custom/unreadable'];

    await expect(pasteText('new text', {
      restoreClipboard: true,
      targetWindowHandle: 12345,
    })).resolves.toEqual({ kind: 'failed', clipboardWrite: 'not_attempted', dispatch: 'not_attempted' });

    expect(clipboardWrites).toEqual([]);
    expect(clipboardItemWrites).toEqual([]);
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe('persistent paste helper', () => {
  let children: FakePasteHelper[];
  let nextChild: number;

  function nextHelper(handleRequest?: ConstructorParameters<typeof FakePasteHelper>[0]) {
    const child = new FakePasteHelper(handleRequest);
    children.push(child);
    return child;
  }

  async function readyPasteHelper(handleRequest?: ConstructorParameters<typeof FakePasteHelper>[0]) {
    const paste = nextHelper(handleRequest && ((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
      else handleRequest(request, helper);
    }));
    nextHelper();
    await pasteHelper.warmUp();
    return paste;
  }

  beforeEach(() => {
    children = [];
    nextChild = 0;
    spawn.mockClear();
    spawn.mockImplementation(() => {
      const child = children[nextChild++];
      if (!child) throw new Error('Simulated paste helper unavailable');
      return child;
    });
    execFile.mockClear();
  });

  afterEach(() => {
    suspendClipboardPaste();
    spawn.mockImplementation(() => { throw new Error('Simulated paste helper unavailable'); });
    resumeClipboardPaste();
    execFile.mockImplementation(execFileStub);
  });

  for (const moved of [false, true]) {
    test(`routes a legacy VBScript profile through the guarded helper (focus moved: ${moved})`, async () => {
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'previous' })], 'previous');
      let foreground = 12345;
      const child = nextHelper((request, helper) => {
        if (request.type === 'ready') helper.reply(request, 'ready');
        if (request.type === 'paste') {
          expect(request.targetWindowHandle).toBe(12345);
          expect(request.clipboardSequence).toBe(clipboardSequence);
          if (moved) foreground = 23456;
          helper.reply(request, 'prepared');
        }
        if (request.type === 'commit') {
          if (foreground === 12345) helper.reply(request, 'pasted');
          else helper.reply(request, 'aborted', { code: PasteAbortCode.ForegroundChanged });
        }
      });
      const snapshot = nextHelper();
      await pasteHelper.warmUp();
      const target = await pasteHelper.foreground(KEYDOWN_TICK);
      const { delivery } = await processFinalTranscription({
        frame: 'text', type: 'final', text: 'Synthetic dictation',
        confidence: 1, audio_duration: 1, transcription_time: 0.5,
      }, { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false }, null, 'quick', target);
      expect(delivery).toEqual(moved
        ? { kind: 'skipped_unsafe', reason: 'foreground_changed', copied: true }
        : { kind: 'pasted' });
      expect(child.requests.map(({ type }) => type)).toEqual(['ready', 'paste', 'commit']);
      expect(snapshot.requests.map(({ type }) => type)).toEqual(['ready', 'foreground']);
      expect(execFile).not.toHaveBeenCalled();
      expect(clipboardText).toBe('Synthetic dictation');
    });
  }

  test('reuses separate hidden helper processes for foreground and several pastes', async () => {
    const child = nextHelper();
    const snapshot = nextHelper();
    await pasteHelper.warmUp();
    expect(await pasteHelper.foreground(KEYDOWN_TICK)).toEqual({ handle: 12345 });
    for (const target of [12345, 23456, 34567]) await simulatePaste(target, clipboardSequence);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenNthCalledWith(1, resolvePasteHelperPath(), ['paste'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    expect(spawn).toHaveBeenNthCalledWith(2, resolvePasteHelperPath(), ['snapshot'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    expect(child.requests.map(({ type }) => type)).toEqual([
      'ready', 'paste', 'commit', 'paste', 'commit', 'paste', 'commit',
    ]);
    expect(snapshot.requests.map(({ type }) => type)).toEqual(['ready', 'foreground']);
    const preparations = child.requests.filter(({ type }) => type === 'paste');
    expect(preparations.map(({ targetWindowHandle }) => targetWindowHandle)).toEqual([12345, 23456, 34567]);
    expect(preparations.map(request => request.clipboardSequence)).toEqual([clipboardSequence, clipboardSequence, clipboardSequence]);
    expect(child.requests.filter(({ type }) => type === 'commit').map(({ id }) => id))
      .toEqual(preparations.map(({ id }) => id));
    expect(new Set(preparations.map(({ id }) => id)).size).toBe(3);
    expect(execFile).not.toHaveBeenCalled();
  });

  test('preserves a newer copy when a dispatched paste loses its reply', async () => {
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'baseline' })], 'baseline');
    const child = await readyPasteHelper((request, helper) => {
      if (request.type === 'paste') helper.reply(request, 'prepared');
      if (request.type === 'commit') {
        setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'new copy' })], 'new copy');
        helper.crash();
      }
    });
    const { delivery } = await processFinalTranscription({
      frame: 'text', type: 'final', text: 'Synthetic dictation',
      confidence: 1, audio_duration: 1, transcription_time: 0.5,
    }, { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false }, null, 'quick', 12345);

    expect(child.requests.map(({ type }) => type)).toEqual(['ready', 'paste', 'commit']);
    expect(clipboardText).toBe('new copy');
    expect(delivery).toEqual({ kind: 'failed', clipboardWrite: 'written', dispatch: 'uncertain' });
  });

  test('checks whether the dictation is still copied when a foreground abort arrives', async () => {
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'baseline' })], 'baseline');
    await readyPasteHelper((request, helper) => {
      if (request.type === 'paste') helper.reply(request, 'prepared');
      if (request.type === 'commit') {
        setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'new copy' })], 'new copy');
        helper.reply(request, 'aborted', { code: PasteAbortCode.ForegroundChanged });
      }
    });

    const delivery = await pasteText('Synthetic dictation', {
      restoreClipboard: true, targetWindowHandle: 12345,
    });

    expect(clipboardText).toBe('new copy');
    expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: 'foreground_changed', copied: false });
  });

  test('prewarms without capturing a window or sending keys', async () => {
    const child = nextHelper();
    const snapshot = nextHelper();
    const helper = new PersistentPasteHelper();
    expect(spawn).not.toHaveBeenCalled();
    try {
      await helper.warmUp();
      expect(child.requests.map(({ type }) => type)).toEqual(['ready']);
      expect(snapshot.requests.map(({ type }) => type)).toEqual(['ready']);
      expect(await helper.foreground(KEYDOWN_TICK)).toEqual({ handle: 12345 });
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      helper.shutdown();
    }
  });

  for (const expectedSequence of [clipboardSequence, 0]) {
    test(`samples the native clipboard sequence immediately after the write (${expectedSequence})`, async () => {
      sequenceRead.mockRestore();
      nativeWrite.mockRestore();
      let clipboardAtSample = '';
      const child = nextHelper((request, helper) => {
        switch (request.type) {
          case 'ready': helper.reply(request, 'ready'); break;
          case 'write-clipboard':
            if (typeof request.text === 'string') {
              setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
            }
            helper.reply(request, 'written', { sequence: expectedSequence });
            break;
          case 'sequence':
            clipboardAtSample = clipboardText;
            helper.reply(request, 'sequence', { sequence: expectedSequence });
            break;
          case 'paste': helper.reply(request, 'prepared'); break;
          case 'commit': helper.reply(request, 'pasted'); break;
        }
      });
      nextHelper();
      await pasteHelper.warmUp();
      const onDispatch = mock(() => {});
      const outcome = await pasteText('Synthetic dictation', {
        targetWindowHandle: 12345,
        restoreClipboard: false, onDispatch,
      });
      if (expectedSequence) expect(clipboardAtSample).toBe('Synthetic dictation');
      expect(outcome).toEqual(expectedSequence
        ? { kind: 'pasted' }
        : { kind: 'skipped_unsafe', reason: 'clipboard_sequence_unavailable', copied: false });
      expect(clipboardText).toBe('Synthetic dictation');
      expect(child.requests.map(({ type }) => type)).toEqual(
        expectedSequence ? ['ready', 'sequence', 'write-clipboard', 'sequence', 'paste', 'commit'] : ['ready', 'sequence', 'write-clipboard']
      );
      if (expectedSequence) expect(child.requests[4]?.clipboardSequence).toBe(expectedSequence);
      expect(onDispatch).toHaveBeenCalledTimes(expectedSequence ? 1 : 0);
      expect(execFile).not.toHaveBeenCalled();
    });
  }

  for (const code of Object.values(PasteAbortCode)) {
    test(`persistent native abort ${code} never retries the paste`, async () => {
      const child = nextHelper((request, helper) => {
        if (request.type === 'paste') helper.reply(request, 'prepared');
        else if (request.type === 'commit') helper.reply(request, 'aborted', { code });
      });
      await expect(simulatePaste(12345, clipboardSequence)).rejects.toMatchObject({ code });
      expect(child.requests.map(({ type }) => type)).toEqual(['paste', 'commit']);
      expect(child.kill).not.toHaveBeenCalled();
      expect(execFile).not.toHaveBeenCalled();
    });

    test(`one-shot native abort ${code} is returned with the same meaning`, async () => {
      nextHelper((_request, child) => child.crash());
      execFile.mockImplementationOnce((_command, _args, _options, callback) => {
        callback?.(Object.assign(new Error('Native paste aborted'), { code }));
        return { kill: mock(() => {}) };
      });
      await expect(simulatePaste(12345, clipboardSequence)).rejects.toMatchObject({ code });
      expect(execFile).toHaveBeenCalledTimes(1);
      // Without an activation policy the one-shot never brings the window back.
      expect(execFile.mock.calls[0]?.[0]).toBe(resolvePasteHelperPath());
      expect(execFile.mock.calls[0]?.[1]).toEqual([
        'send-input', '12345', String(clipboardSequence), expect.stringMatching(/^\d+$/), '0', '0',
      ]);
    });
  }

  test('the one-shot fallback forwards the activation window and the stop-time window', async () => {
    nextHelper((_request, child) => child.crash());
    const deadlineUnixMs = Date.now() + 5000;
    expect(await simulatePaste(12345, clipboardSequence, undefined, undefined, undefined, deadlineUnixMs, undefined, {
      deadlineUnixMs: deadlineUnixMs - 2000, stopForegroundHandle: 23456,
    })).toBe(true);
    expect(execFile.mock.calls[0]?.[0]).toBe(resolvePasteHelperPath());
    expect(execFile.mock.calls[0]?.[1].slice(-2)).toEqual([
      String(deadlineUnixMs - 2000), '23456',
    ]);
  });

  test('passes the pipeline deadline through preparation and reports native expiry without retrying', async () => {
    const clock = spyOn(Date, 'now').mockReturnValue(100_000);
    try {
      const child = await readyPasteHelper((request, helper) => {
        if (request.type === 'paste') helper.reply(request, 'prepared');
        if (request.type === 'commit') {
          clock.mockReturnValue(104_001); // Focus restoration finished after the deadline.
          helper.reply(request, 'aborted', { code: 22 });
        }
      });
      const { delivery } = await processFinalTranscription({
        frame: 'text', type: 'final', text: 'Synthetic dictation',
        confidence: 1, audio_duration: 1, transcription_time: 0.5,
      }, { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text' }, null, 'quick', 12345, undefined, {
        clipboardTimeoutMs: 4000,
      });
      expect(child.requests).toMatchObject([
        { type: 'ready' },
        { type: 'paste', deadlineUnixMs: 104_000 },
        { type: 'commit' },
      ]);
      expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: 'expired', copied: false });
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  test('a sequence mismatch preserves a new clipboard owner even when its text matches', async () => {
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'previous' })], 'previous');
    await readyPasteHelper((request, helper) => {
      if (request.type === 'paste') helper.reply(request, 'prepared');
      else if (request.type === 'commit') helper.reply(request, 'aborted', { code: PasteAbortCode.ClipboardChanged });
    });
    const outcome = await pasteText('Synthetic dictation', {
      targetWindowHandle: 12345, restoreClipboard: true,    });
    await new Promise(resolve => setTimeout(resolve, 800));
    expect(outcome).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    expect(clipboardText).toBe('Synthetic dictation');
    expect(execFile).not.toHaveBeenCalled();
  });

  test('an invalid target never becomes an untargeted paste', async () => {
    await expect(simulatePaste(NaN, clipboardSequence)).rejects.toThrow('Invalid paste target');
    await expect(simulatePaste(0, clipboardSequence)).rejects.toThrow('Invalid paste target');
    expect(spawn).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  test('falls back exactly once if the helper crashes during preparation and restarts on demand', async () => {
    const crashed = nextHelper((_request, child) => child.crash());
    await simulatePaste(12345, clipboardSequence);
    expect(crashed.requests.map(({ type }) => type)).toEqual(['paste']);
    expect(crashed.kill).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0]?.[1]).toContain('12345');
    expect(spawn).toHaveBeenCalledTimes(1);

    const restarted = nextHelper();
    await simulatePaste(23456, clipboardSequence);
    expect(restarted.requests.map(({ type }) => type)).toEqual(['paste', 'commit']);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  test('kills a helper that replies with the wrong id and falls back before commit', async () => {
    const child = nextHelper((request, helper) => helper.reply({ ...request, id: request.id + 1 }, 'prepared'));
    await simulatePaste(12345, clipboardSequence);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  test('the first hotkey after startup captures a target and commits once', async () => {
    const paste = nextHelper();
    const snapshot = nextHelper();
    await pasteHelper.warmUp();
    const result = await processFinalTranscription({
      frame: 'text', type: 'final', text: 'First synthetic dictation',
      confidence: 1, audio_duration: 1, transcription_time: 0.5,
    }, { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text' }, null, 'quick', pasteHelper.foreground(KEYDOWN_TICK));
    expect(result.delivery).toEqual({ kind: 'pasted' });
    expect(snapshot.requests.map(({ type }) => type)).toEqual(['ready', 'foreground']);
    expect(paste.requests.map(({ type }) => type)).toEqual(['ready', 'paste', 'commit']);
    expect(execFile).not.toHaveBeenCalled();
  });

  test('the first hotkey waits for a warming helper and pastes into its keydown target once', async () => {
    const paste = nextHelper();
    const readyRequest = Promise.withResolvers<HelperRequest>();
    const snapshot = nextHelper((request, helper) => {
      if (request.type === 'ready') readyRequest.resolve(request);
      if (request.type === 'foreground') helper.reply(request, 'foreground', { handle: 23456 });
    });

    const warming = pasteHelper.warmUp();
    const target = pasteHelper.foreground(KEYDOWN_TICK);
    snapshot.reply(await readyRequest.promise, 'ready');
    await warming;
    const result = await processFinalTranscription({
      frame: 'text', type: 'final', text: 'First synthetic dictation',
      confidence: 1, audio_duration: 1, transcription_time: 0.5,
    }, { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text' }, null, 'quick', target);

    expect(result.delivery).toEqual({ kind: 'pasted' });
    expect(snapshot.requests.at(-1)).toMatchObject({ type: 'foreground', keydownTick: KEYDOWN_TICK });
    expect(paste.requests.map(({ type }) => type)).toEqual(['ready', 'paste', 'commit']);
    expect(paste.requests[1]?.targetWindowHandle).toBe(23456);
    expect(execFile).not.toHaveBeenCalled();
  });

  test('recovers a failed startup snapshot helper before the first hotkey', async () => {
    nextHelper();
    const failed = nextHelper(() => {});
    const replacement = nextHelper();
    const helper = new PersistentPasteHelper();
    const ready = Promise.withResolvers<void>();
    helper.onReadinessChange(readiness => {
      if (readiness === 'ready') ready.resolve();
    });
    try {
      const startup = helper.warmUp();
      failed.crash();
      await expect(startup).rejects.toThrow();
      await Promise.race([ready.promise, Bun.sleep(1500)]);
      expect(helper.readiness()).toBe('ready');
      expect(await helper.foreground(KEYDOWN_TICK)).toEqual({ handle: 12345 });
      expect(replacement.requests.map(({ type }) => type)).toEqual(['ready', 'foreground']);
    } finally {
      helper.shutdown();
    }
  });

  test('stops after three startup attempts and gives the next hotkey a fresh retry budget', async () => {
    nextHelper();
    const lastFailure = Promise.withResolvers<void>();
    for (let attempt = 1; attempt <= 3; attempt++) {
      nextHelper((_request, child) => queueMicrotask(() => {
        child.crash();
        if (attempt === 3) lastFailure.resolve();
      }));
    }
    const hotkeyAttempt = nextHelper((_request, child) => queueMicrotask(() => child.crash()));
    const hotkeyRetry = nextHelper((_request, child) => queueMicrotask(() => child.crash()));
    const recovered = Promise.withResolvers<void>();
    const restarted = nextHelper((request, child) => {
      child.reply(request, 'ready');
      recovered.resolve();
    });
    const helper = new PersistentPasteHelper(50);
    try {
      await expect(helper.warmUp()).rejects.toThrow();
      await lastFailure.promise;
      await Bun.sleep(2100);
      expect(helper.readiness()).toBe('degraded');
      expect(spawn).toHaveBeenCalledTimes(4); // One paste helper and three snapshot attempts.

      expect(await helper.foreground(KEYDOWN_TICK)).toEqual({ reason: 'helper_absent' });
      await Promise.race([recovered.promise, Bun.sleep(2500)]);
      expect(types(hotkeyAttempt)).toEqual(['ready']);
      expect(types(hotkeyRetry)).toEqual(['ready']);
      expect(types(restarted)).toEqual(['ready']);
      expect(helper.readiness()).toBe('ready');
    } finally {
      helper.shutdown();
    }
  }, 8000);

  test('reaching ready restores the retry budget for the next replacement', async () => {
    nextHelper();
    const failStartup = (_request: HelperRequest, child: FakePasteHelper) => queueMicrotask(() => child.crash());
    nextHelper(failStartup);
    nextHelper(failStartup);
    const firstReady = Promise.withResolvers<void>();
    const snapshot = nextHelper((request, child) => {
      child.reply(request, 'ready');
      firstReady.resolve();
    });
    const failedReplacement = nextHelper(failStartup);
    const recovered = Promise.withResolvers<void>();
    const replacement = nextHelper((request, child) => {
      child.reply(request, 'ready');
      recovered.resolve();
    });
    const helper = new PersistentPasteHelper();
    try {
      await expect(helper.warmUp()).rejects.toThrow();
      await Promise.race([firstReady.promise, Bun.sleep(2500)]);
      expect(helper.readiness()).toBe('ready');

      snapshot.crash();
      await Promise.race([recovered.promise, Bun.sleep(1500)]);
      expect(types(failedReplacement)).toEqual(['ready']);
      expect(types(replacement)).toEqual(['ready']);
      expect(helper.readiness()).toBe('ready');
    } finally {
      helper.shutdown();
    }
  }, 7000);

  test('accepts a startup ready reply after five seconds', async () => {
    nextHelper();
    const snapshot = nextHelper(() => {});
    const helper = new PersistentPasteHelper();
    try {
      const warming = helper.warmUp().then(() => true, () => false);
      await Bun.sleep(5250);
      snapshot.reply(snapshot.requests[0]!, 'ready');
      expect(await warming).toBe(true);
      expect(snapshot.kill).not.toHaveBeenCalled();
      expect(helper.readiness()).toBe('ready');
    } finally {
      helper.shutdown();
    }
  }, 10_000);

  test('recovers when the original helper answers after the ten-second readiness deadline', async () => {
    nextHelper();
    const snapshot = nextHelper(() => {});
    const helper = new PersistentPasteHelper(10_000);
    const reported: string[] = [];
    helper.onReadinessChange(readiness => reported.push(readiness));
    try {
      const warming = helper.warmUp().then(() => true, () => false);
      await Bun.sleep(11_000);
      expect(helper.readiness()).toBe('degraded');
      expect(snapshot.kill).not.toHaveBeenCalled();

      snapshot.reply(snapshot.requests[0]!, 'ready');
      expect(await warming).toBe(true);
      expect(helper.readiness()).toBe('ready');
      expect(reported).toEqual(['warming', 'degraded', 'ready']);
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      helper.shutdown();
    }
  }, 15_000);

  test('logs only allowlisted startup stderr diagnostics from a bounded buffer', async () => {
    nextHelper();
    const snapshot = nextHelper(() => {});
    const helper = new PersistentPasteHelper();
    const writes = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const warming = helper.warmUp();
      snapshot.stderr.write('synthetic untrusted text\r\nEVE_HELPER_TRACKER_START_TIMEOUT\r\n');
      snapshot.stderr.write('x'.repeat(5000) + '\r\nEVE_HELPER_TRACKER_START_FAILED\r\n');
      snapshot.crash();
      await expect(warming).rejects.toThrow();
      const log = writes.mock.calls.map(([line]) => String(line)).join('');
      expect(log).toContain('exitCode=1 diagnostic="tracker_start_timeout"');
      expect(log).not.toContain('tracker_start_failed');
      expect(log).not.toContain('synthetic untrusted text');
    } finally {
      helper.shutdown();
      writes.mockRestore();
    }
  });

  for (const operation of ['commit', 'sequence'] as const) {
    test(`captures the hotkey window while the paste helper waits for ${operation}`, async () => {
      const pending = Promise.withResolvers<HelperRequest>();
      const paste = nextHelper((request, helper) => {
        if (request.type === 'ready') helper.reply(request, 'ready');
        if (request.type === 'paste') helper.reply(request, 'prepared');
        if (request.type === operation) pending.resolve(request);
      });
      const snapshot = nextHelper();
      const helper = new PersistentPasteHelper();
      try {
        await helper.warmUp();
        const inFlight = operation === 'commit' ? helper.paste(67890, clipboardSequence) : helper.clipboardSequence();
        const request = await pending.promise;
        const target = await helper.foreground(KEYDOWN_TICK);
        paste.reply(request, operation === 'commit' ? 'pasted' : 'sequence', { sequence: clipboardSequence });
        await inFlight;
        expect(target).toEqual({ handle: 12345 });
        expect(snapshot.requests.map(({ type }) => type)).toEqual(['ready', 'foreground']);
      } finally {
        helper.shutdown();
      }
    });
  }

  for (const channel of ['snapshot', 'paste'] as const) {
    test(`a ready ${channel} helper crash rewarms before the next hotkey`, async () => {
      const paste = nextHelper();
      const snapshot = nextHelper();
      const restarted = nextHelper();
      const helper = new PersistentPasteHelper();
      try {
        await helper.warmUp();
        (channel === 'snapshot' ? snapshot : paste).crash();
        expect(restarted.requests.map(({ type }) => type)).toEqual(['ready']);
        expect(await helper.foreground(KEYDOWN_TICK)).toEqual({ handle: 12345 });
        expect(await helper.clipboardSequence()).toBe(clipboardSequence);
        expect(spawn).toHaveBeenCalledTimes(3);
      } finally {
        helper.shutdown();
      }
    });
  }

  test('starts missing helpers but rejects the original keydown if its tracker was installed later', async () => {
    nextHelper();
    const snapshot = nextHelper((request, helper) => {
      if (request.type === 'ready') return;
      helper.reply(request, 'rejected', { reason: 'tracker_unready' });
    });
    const helper = new PersistentPasteHelper();
    try {
      const target = helper.foreground(KEYDOWN_TICK);
      expect(types(snapshot)).toEqual(['ready']);
      snapshot.reply(snapshot.requests[0]!, 'ready');
      expect(await target).toEqual({ reason: 'tracker_unready' });
      expect(snapshot.requests[1]).toMatchObject({ type: 'foreground', keydownTick: KEYDOWN_TICK });
    } finally {
      helper.shutdown();
    }
  });

  test('overlapping snapshots each use their own keydown and reply', async () => {
    nextHelper();
    const snapshot = nextHelper(() => {});
    const helper = new PersistentPasteHelper();
    try {
      const warming = helper.warmUp();
      snapshot.reply(snapshot.requests[0]!, 'ready');
      await warming;
      const first = helper.foreground(KEYDOWN_TICK);
      const second = helper.foreground(KEYDOWN_TICK + 1);
      expect(snapshot.requests.slice(1).map(({ keydownTick }) => keydownTick)).toEqual([KEYDOWN_TICK, KEYDOWN_TICK + 1]);
      snapshot.reply(snapshot.requests[1]!, 'foreground', { handle: 0 });
      snapshot.reply(snapshot.requests[2]!, 'foreground', { handle: 23456 });
      expect(await first).toEqual({ reason: 'no_hwnd' });
      expect(await second).toEqual({ handle: 23456 });
    } finally {
      helper.shutdown();
    }
  });

  test.each([false, true])('an overdue foreground reply cannot time out a newer snapshot (timer fired: %s)', async (timerFired) => {
    nextHelper();
    const snapshot = nextHelper((request, child) => {
      if (request.type === 'ready') child.reply(request, 'ready');
    });
    const helper = new PersistentPasteHelper();
    try {
      await helper.warmUp();
      const now = performance.now();
      const clock = spyOn(performance, 'now').mockReturnValue(now);
      const setRealTimeout = globalThis.setTimeout;
      let expireFirst!: () => void;
      const timer = spyOn(globalThis, 'setTimeout').mockImplementationOnce((callback, delay, ...args) => {
        expireFirst = () => callback(...args);
        return setRealTimeout(callback, delay, ...args);
      });
      try {
        const first = helper.foreground(KEYDOWN_TICK);
        clock.mockReturnValue(now + 1000);
        const second = helper.foreground(KEYDOWN_TICK + 1);
        expect(types(snapshot)).toEqual(['ready', 'foreground', 'foreground']);
        if (timerFired) {
          expireFirst();
          await Bun.sleep(5);
        }
        snapshot.reply(snapshot.requests[1]!, 'foreground', { handle: 12345 });
        snapshot.reply(snapshot.requests[2]!, 'foreground', { handle: 23456 });
        // A reply read before the timeout runs is used; the native deadline bounds it.
        expect(await first).toEqual(timerFired ? { reason: 'rpc_timeout' } : { handle: 12345 });
        expect(await second).toEqual({ handle: 23456 });
        expect(snapshot.kill).not.toHaveBeenCalled();
      } finally {
        timer.mockRestore();
        clock.mockRestore();
      }
    } finally {
      helper.shutdown();
    }
  });

  test('a Quick start just before a Long keydown lets Long paste once into its own window', async () => {
    const source = ts.createSourceFile('index.ts',
      readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
    const names = ['startRecording', 'stopRecording', 'queueLongRecordingAfterStop', 'toggleLongRecording', 'showRecordingBusy'];
    const functions = source.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ''));
    const script = ts.transpileModule(functions.map(node => node.getText(source)).join('\n'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const previousTick = KEYDOWN_TICK;
    const queuedTick = previousTick + 1;
    const nextTick = queuedTick + 1;
    const previousWindow = 12345;
    const nextWindow = 34567;
    const paste = nextHelper();
    const snapshot = nextHelper((request, child) => {
      if (request.type === 'ready') child.reply(request, 'ready');
      else if (request.keydownTick === previousTick) child.reply(request, 'foreground', { handle: previousWindow });
    });
    await pasteHelper.warmUp();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic baseline' })], 'Synthetic baseline');
    const settings = { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false } as const;

    const services: Service[] = [];
    const captureCommands: number[] = [];
    const saved: TranscriptionEntry[] = [];
    const events: string[] = [];
    const queuedConnection = Promise.withResolvers<void>();
    class Service {
      final!: (frame: TextFrameFinal) => Promise<string | undefined>;
      close!: () => void;
      constructor() { services.push(this); }
      onFinal(callback: Service['final']) { this.final = callback; }
      onClose(callback: Service['close']) { this.close = callback; }
      onRecordingState() {}
      onConnectionState() {}
      onTranscription() {}
      connect() { return services.length === 2 ? queuedConnection.promise : Promise.resolve(); }
      stop() { events.push('stop'); }
    }
    let generation = 0;
    const context = {
      IPC_CHANNELS, LONG_SILENCE_TIMEOUT_S, DEFAULT_SETTINGS,
      app: { isPackaged: false }, serverManager: null, mainWindow: null,
      overlayWindow: {
        isDestroyed: () => false,
        webContents: { send: (channel: string, _device: string, _trace: unknown, session: number) => {
          if (channel === IPC_CHANNELS.COMMAND_START_RECORDING) captureCommands.push(session);
        } },
      },
      isRecording: false, isStopping: false, quitCleanupStarted: false, startLongAfterStop: null, recordingPerfTraceId: undefined,
      currentRecordingState: { state: 'processing' },
      recordingTerminalOverride: null, recordingSource: null, recordingSessionMode: 'quick',
      transcriptionService: null, captureSession: null, latestTranscription: null,
      historyService: { save: (entry: TranscriptionEntry) => saved.push(entry) }, LOCAL_SERVER_URL: 'ws://localhost',
      beginOverlaySession: () => ++generation, isPerfTraceEnabled: () => false,
      perfTraceManager: { startTrace: () => null, mark: () => {}, server: () => {}, completeTrace: () => {} },
      autoPasteEnabled: true, deliveryMode: settings.delivery, finalDelivery, getSettings: () => settings, getSetting: () => false,
      pasteHelper, stopForegrounds: new WeakMap(), isPasteWarmingUp, processFinalTranscription, recordingDelivery, CaptureSession, TranscriptionService: Service,
      updateConnectionState: () => {}, sendOverlayRecordingState: () => {},
      updateRecordingState: () => {}, scheduleOverlayDismiss: () => {},
      positionOverlayOnActiveDisplay: () => {}, showOverlay: () => {}, log: { info: () => {} },
    };
    await runInNewContext(script + `\nstartRecording('normal', 'long', 1, ${previousTick});`, context);
    const previous = services[0]!;
    const previousFinal = previous.final({ ...syntheticFinal, text: '' });
    const toggleLong = (at: number, tick: number) => runInNewContext(`toggleLongRecording(${at}, ${tick});`, context);
    expect(context.isStopping).toBe(true);
    expect(services).toHaveLength(1);
    await previousFinal;
    previous.close();
    void runInNewContext(`startRecording('normal', 'quick', 2, ${queuedTick});`, context);
    expect(services).toHaveLength(2);
    expect(context.startLongAfterStop).toBeNull();
    expect(captureCommands).toEqual([1]);

    expect(toggleLong(3, nextTick)).toBe(true);
    expect(events).toEqual(['stop']);
    expect(services).toHaveLength(2);
    expect(snapshot.requests.slice(1).map(({ keydownTick }) => keydownTick)).toEqual([previousTick, queuedTick, nextTick]);
    snapshot.reply(snapshot.requests[2]!, 'rejected', { reason: 'focus_changed' });
    snapshot.reply(snapshot.requests[3]!, 'foreground', { handle: nextWindow });
    services[1]!.close();
    queuedConnection.resolve();
    await settle();
    expect(services).toHaveLength(3);
    expect(context.startLongAfterStop).toBeNull();
    expect(captureCommands).toEqual([1, 3]);

    const next = services[2]!;
    expect(await next.final(syntheticFinal)).toBe('pasted');
    next.close();
    expect(context.isRecording).toBe(false);
    expect(context.isStopping).toBe(false);
    expect(saved.map(({ text, sessionMode }) => ({ text, sessionMode }))).toEqual([
      { text: syntheticFinal.text, sessionMode: 'long' },
    ]);
    expect(paste.requests.filter(request => request.type === 'paste').map(request => request.targetWindowHandle)).toEqual([nextWindow]);
    expect(paste.requests.filter(request => request.type === 'commit')).toHaveLength(1);
  });

  test('carries the original snapshot failure through a completed History-and-copy trace', async () => {
    const saved = process.env.MURMUR_PERF_TRACE;
    process.env.MURMUR_PERF_TRACE = '1';
    try {
      const traceId = perfTraceManager.startTrace('synthetic-missing-foreground')!.correlationId;
      const target = pasteHelper.foreground(KEYDOWN_TICK);
      const { delivery } = await processFinalTranscription({
        frame: 'text', type: 'final', text: 'Synthetic dictation',
        confidence: 1, audio_duration: 1, transcription_time: 0.5,
      }, { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text' }, { save: () => {} }, 'quick', target, traceId);
      perfTraceManager.completeTrace(traceId);
      const trace = perfTraceManager.getRecentTraces().find(trace => trace.correlationId === traceId)!;
      expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: 'no_target', copied: true });
      expect(trace.pastePreDispatchReason).toBe('helper_absent');
      expect(trace.main.historyCompletedAt).not.toBeNull();
      expect(trace.main.pasteHelperRequestSentAt).toBeNull();
    } finally {
      perfTraceManager.clear();
      if (saved === undefined) delete process.env.MURMUR_PERF_TRACE;
      else process.env.MURMUR_PERF_TRACE = saved;
    }
  });

  test('identifies an unavailable sequence as a clipboard preflight exit', async () => {
    await readyPasteHelper();
    sequenceRead.mockResolvedValue(null);
    const saved = process.env.MURMUR_PERF_TRACE;
    process.env.MURMUR_PERF_TRACE = '1';
    try {
      const traceId = perfTraceManager.startTrace('synthetic-missing-sequence')!.correlationId;
      await pasteText('Synthetic dictation', {
        targetWindowHandle: 12345, restoreClipboard: false, perfTraceId: traceId,
      });
      perfTraceManager.completeTrace(traceId);
      const trace = perfTraceManager.getRecentTraces().find(trace => trace.correlationId === traceId)!;
      expect(trace.pastePreDispatchReason).toBe('clipboard_sequence_unavailable');
      expect(trace.main.pasteOwnershipCheckedAt).toBeNull();
      expect(trace.main.pasteHelperRequestSentAt).toBeNull();
    } finally {
      perfTraceManager.clear();
      if (saved === undefined) delete process.env.MURMUR_PERF_TRACE;
      else process.env.MURMUR_PERF_TRACE = saved;
    }
  });

  for (const outcome of ['focus changed during timeout', 'capture tools unavailable'] as const) {
    test(`forgoes paste when the start window is unavailable: ${outcome}`, async () => {
      let foreground = 12345; // Editor A is active at recording start.
      const paste = nextHelper();
      const child = nextHelper((request, helper) => {
        if (request.type === 'ready') helper.reply(request, 'ready');
        else if (outcome === 'capture tools unavailable') helper.crash();
      });
      execFile.mockImplementation((_command, _args, _options, callback) => {
        if (outcome === 'capture tools unavailable') callback?.(new Error('One-shot also unavailable'));
        else callback?.(null, String(foreground));
        return { kill: mock(() => {}) };
      });
      await pasteHelper.warmUp();
      const capture = pasteHelper.foreground(KEYDOWN_TICK);
      foreground = 23456; // A later sample would see chat B.
      const target = await capture;
      const foregroundRequest = child.requests.at(-1)!;
      child.reply(foregroundRequest, 'foreground', { handle: foreground });
      expect(target).toEqual({ reason: outcome === 'focus changed during timeout' ? 'rpc_timeout' : 'helper_absent' });
      expect(child.requests.map(({ type }) => type)).toEqual(['ready', 'foreground']);
      // The late reply is ignored by id, and a crash still replaces the helper.
      expect(child.kill).toHaveBeenCalledTimes(outcome === 'focus changed during timeout' ? 0 : 1);

      const saved: TranscriptionEntry[] = [];
      const autoCopy = outcome === 'focus changed during timeout';
      const settings: Settings = { ...DEFAULT_SETTINGS, delivery: autoCopy ? 'paste_leave_text' : 'paste_keep_clipboard', appendPeriod: false };
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'previous' })], 'previous');
      await processFinalTranscription({
        frame: 'text', type: 'final', text: 'Synthetic dictation',
        confidence: 1, audio_duration: 1, transcription_time: 0.5,
      }, settings, { save: entry => saved.push(entry) }, 'quick', target);
      expect(clipboardText).toBe(autoCopy ? 'Synthetic dictation' : 'previous');
      expect(saved.map(entry => entry.text)).toEqual(['Synthetic dictation']);
      expect(execFile).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(outcome === 'focus changed during timeout' ? 2 : 3);
      expect(paste.requests.map(({ type }) => type)).toEqual(['ready']);
    });
  }

  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const types = (child: FakePasteHelper) => child.requests.map(({ type }) => type);
  const syntheticFinal = {
    frame: 'text', type: 'final', text: 'Synthetic dictation',
    confidence: 1, audio_duration: 1, transcription_time: 0.5,
  } as const;

  test('keeps History and preserves the clipboard if baseline sequence or compare-and-write helper is unavailable', async () => {
    const paste = await readyPasteHelper();
    const baseline = 'Synthetic baseline';
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': baseline })], baseline);
    clipboardWriteText.mockClear();
    sequenceRead.mockResolvedValueOnce(null).mockResolvedValueOnce(clipboardSequence);
    nativeWrite.mockResolvedValueOnce({ kind: 'unavailable' });
    const saved = process.env.MURMUR_PERF_TRACE;
    process.env.MURMUR_PERF_TRACE = '1';
    try {
      const expected = [
        ['before baseline read', 'clipboard_sequence_unavailable', 'clipboard_sequence_unavailable'],
        ['after baseline read', 'clipboard_sequence_unavailable', 'clipboard_sequence_unavailable'],
      ] as const;
      for (const [stage, skipReason, traceReason] of expected) {
        const traceId = perfTraceManager.startTrace(stage)!.correlationId;
        const save = mock(() => {});
        const { delivery } = await processFinalTranscription(syntheticFinal, {
          ...DEFAULT_SETTINGS, delivery: 'paste_keep_clipboard', appendPeriod: false,
        }, { save }, 'quick', 12345, traceId);

        expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: skipReason, copied: false });
        expect(save).toHaveBeenCalledTimes(1);
        perfTraceManager.completeTrace(traceId);
        const trace = perfTraceManager.getRecentTraces().find(trace => trace.correlationId === traceId);
        expect(trace?.pastePreDispatchReason).toBe(traceReason);
      }
      expect(types(paste)).toEqual(['ready']);
      expect(clipboardWriteText).not.toHaveBeenCalled();
      expect(clipboardText).toBe(baseline);
    } finally {
      perfTraceManager.clear();
      if (saved === undefined) delete process.env.MURMUR_PERF_TRACE;
      else process.env.MURMUR_PERF_TRACE = saved;
    }
  });

  test('keeps History and skips restore when the sequence becomes unavailable after a write', async () => {
    const paste = await readyPasteHelper();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic baseline' })], 'Synthetic baseline');
    clipboardWriteText.mockClear();
    sequenceRead.mockResolvedValueOnce(clipboardSequence).mockResolvedValueOnce(null);
    const save = mock(() => {});
    const { delivery } = await processFinalTranscription(syntheticFinal, {
      ...DEFAULT_SETTINGS, delivery: 'paste_keep_clipboard',
      appendPeriod: false,
    }, { save }, 'quick', 12345);

    expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_sequence_unavailable', copied: false });
    expect(save).toHaveBeenCalledTimes(1);
    expect(types(paste)).toEqual(['ready']);
    await Bun.sleep(850);
    expect(clipboardWriteText.mock.calls).toEqual([[syntheticFinal.text]]);
    expect(clipboardText).toBe(syntheticFinal.text);
  });

  test('keeps a user copy made after a restore-enabled write whose sequence was unavailable', async () => {
    await readyPasteHelper();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic baseline' })], 'Synthetic baseline');
    clipboardWriteText.mockClear();
    sequenceRead.mockResolvedValueOnce(clipboardSequence).mockResolvedValueOnce(null);
    const { delivery } = await processFinalTranscription(syntheticFinal, {
      ...DEFAULT_SETTINGS, delivery: 'paste_keep_clipboard', appendPeriod: false,
    }, { save: () => {} }, 'quick', 12345);
    expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_sequence_unavailable', copied: false });
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'New synthetic copy' })], 'New synthetic copy');
    await Bun.sleep(850);
    expect(clipboardWriteText.mock.calls).toEqual([[syntheticFinal.text]]);
    expect(clipboardText).toBe('New synthetic copy');
  });

  test('keeps History and the copy when the captured target disappears before commit', async () => {
    const paste = await readyPasteHelper((request, helper) => {
      if (request.type === 'paste') helper.reply(request, 'prepared');
      if (request.type === 'commit') helper.reply(request, 'aborted', { code: PasteAbortCode.ForegroundChanged });
    });
    const save = mock(() => {});
    const result = await processFinalTranscription(syntheticFinal, {
      ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false,
    }, { save }, 'quick', 12345);

    expect(result.delivery).toEqual({ kind: 'skipped_unsafe', reason: 'foreground_changed', copied: true });
    expect(save).toHaveBeenCalledTimes(1);
    expect(clipboardText).toBe(syntheticFinal.text);
    expect(types(paste)).toEqual(['ready', 'paste', 'commit']);
    expect(execFile).not.toHaveBeenCalled();
  });

  for (const stage of ['written read', 'authorization read', 'foreground refusal'] as const) {
    test(`restores the baseline after ${stage} interrupts dispatch`, async () => {
      const baseline = 'Synthetic baseline';
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': baseline })], baseline);
      clipboardWriteText.mockClear();
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<string>();
      const holdRead = () => clipboardReadText.mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      });
      if (stage === 'written read') {
        clipboardReadText.mockImplementationOnce(async () => {
          holdRead();
          return baseline;
        });
      }
      const paste = await readyPasteHelper((request, helper) => {
        if (request.type === 'paste') {
          if (stage === 'authorization read') holdRead();
          helper.reply(request, 'prepared');
        }
        if (request.type === 'commit') helper.reply(request, 'aborted', { code: PasteAbortCode.ForegroundChanged });
      });
      const delivery = pasteText(syntheticFinal.text, {
        targetWindowHandle: 12345, restoreClipboard: true, signal: controller.signal,
      });
      if (stage !== 'foreground refusal') {
        await Promise.race([started.promise, delivery.then(() => { throw new Error('Clipboard read did not start'); })]);
        controller.abort();
        pending.resolve(syntheticFinal.text);
      }
      expect(await delivery).toEqual(stage === 'foreground refusal'
        // The restore brings the baseline back, so the dictation is not left copied.
        ? { kind: 'skipped_unsafe', reason: 'foreground_changed', copied: false }
        : { kind: 'skipped_unsafe', reason: 'superseded', copied: false });
      expect(paste.requests.filter(request => request.type === 'commit')).toHaveLength(stage === 'foreground refusal' ? 1 : 0);
      expect(execFile).not.toHaveBeenCalled();
      await Bun.sleep(850);
      expect(clipboardWriteText.mock.calls).toEqual([[syntheticFinal.text], [baseline]]);
    });
  }

  test('restores after cancellation even when the replacement helper misses the restore timer', async () => {
    const baseline = 'Synthetic baseline';
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': baseline })], baseline);
    clipboardWriteText.mockClear();
    const controller = new AbortController();
    const authorizationStarted = Promise.withResolvers<void>();
    const authorizationRead = Promise.withResolvers<string>();
    const restored = Promise.withResolvers<void>();
    const nativeWrites: Array<string | null> = [];
    const original = await readyPasteHelper((request, helper) => {
      if (request.type === 'sequence') helper.reply(request, 'sequence', { sequence: clipboardSequence });
      if (request.type === 'write-clipboard') {
        nativeWrites.push(request.text ?? null);
        if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
        helper.reply(request, 'written', { sequence: clipboardSequence });
      }
      if (request.type !== 'paste') return;
      clipboardReadText.mockImplementationOnce(() => {
        authorizationStarted.resolve();
        return authorizationRead.promise;
      });
      helper.reply(request, 'prepared');
    });
    const replacement = nextHelper((request, helper) => {
      if (request.type === 'sequence') helper.reply(request, 'sequence', { sequence: clipboardSequence });
      if (request.type === 'write-clipboard') {
        nativeWrites.push(request.text ?? null);
        if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
        helper.reply(request, 'written', { sequence: clipboardSequence + 1 });
        restored.resolve();
      }
    });
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    const delivery = pasteText(syntheticFinal.text, {
      targetWindowHandle: 12345, restoreClipboard: true, signal: controller.signal,
    });
    await Promise.race([authorizationStarted.promise, delivery.then(() => { throw new Error('Authorization did not start'); })]);
    controller.abort();
    authorizationRead.resolve(syntheticFinal.text);
    await expect(delivery).resolves.toMatchObject({ kind: 'skipped_unsafe', reason: 'superseded' });
    await Bun.sleep(850);
    expect(nativeWrites).toEqual([syntheticFinal.text]);
    expect(types(original)).toEqual(['ready', 'sequence', 'write-clipboard', 'sequence', 'paste']);
    expect(types(replacement)).toEqual(['ready']);

    replacement.reply(replacement.requests[0]!, 'ready');
    await restored.promise;
    expect(nativeWrites).toEqual([syntheticFinal.text, baseline]);
    expect(clipboardWriteText).not.toHaveBeenCalled();
    // The restore's pre-check sequence read, then atomic compare-and-write.
    expect(types(replacement)).toEqual(['ready', 'sequence', 'write-clipboard']);
    expect(execFile).not.toHaveBeenCalled();
  });

  test('keeps a user copy made during a stalled baseline read while the helper stays ready', async () => {
    let currentSeq = clipboardSequence;
    const paste = await readyPasteHelper((request, helper) => {
      if (request.type === 'sequence') helper.reply(request, 'sequence', { sequence: currentSeq });
      else if (request.type === 'write-clipboard') {
        if (request.expectedSequence !== undefined && request.expectedSequence !== currentSeq) {
          helper.reply(request, 'changed');
        } else {
          currentSeq++;
          if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
          helper.reply(request, 'written', { sequence: currentSeq });
        }
      }
    });
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    const baseline = 'Synthetic baseline';
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': baseline })], baseline);
    clipboardWriteText.mockClear();
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<string>();
    clipboardReadText.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const save = mock(() => {});
    const delivery = processFinalTranscription(syntheticFinal, {
      ...DEFAULT_SETTINGS, delivery: 'paste_keep_clipboard', appendPeriod: false,
    }, { save }, 'quick', 12345);
    await Promise.race([started.promise, delivery.then(() => { throw new Error('Baseline read did not start'); })]);
    currentSeq = clipboardSequence + 1;
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'New synthetic copy' })], 'New synthetic copy');
    pending.resolve(baseline);

    expect((await delivery).delivery).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(clipboardText).toBe('New synthetic copy');
    expect(types(paste)).toEqual(['ready', 'sequence', 'write-clipboard']);
    expect(save).toHaveBeenCalledTimes(1);
  });

  test('does not restore over an identical user copy with a newer sequence', async () => {
    await readyPasteHelper();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic baseline' })], 'Synthetic baseline');
    clipboardWriteText.mockClear();
    await expect(pasteText(syntheticFinal.text, {
      targetWindowHandle: 12345, restoreClipboard: true,    })).resolves.toEqual({ kind: 'pasted' });

    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': syntheticFinal.text })], syntheticFinal.text);
    sequenceRead.mockResolvedValue(clipboardSequence + 1);
    await Bun.sleep(850);
    expect(clipboardText).toBe(syntheticFinal.text);
    expect(clipboardWriteText.mock.calls).toEqual([[syntheticFinal.text]]);
  });

  for (const duringBaselineRead of [false, true]) {
    test(`helper and replacement exit after target capture (baseline pending: ${duringBaselineRead})`, async () => {
      const paste = await readyPasteHelper();
      const replacement = nextHelper((_request, helper) => helper.crash());
      const target = await pasteHelper.foreground(KEYDOWN_TICK);
      expect(target).toEqual({ handle: 12345 });
      sequenceRead.mockRestore();
      clipboardWriteText.mockClear();
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Previous synthetic text' })], 'Previous synthetic text');
      const baselineStarted = Promise.withResolvers<void>();
      const baselineRead = Promise.withResolvers<string>();
      if (duringBaselineRead) {
        clipboardReadText.mockImplementationOnce(() => {
          baselineStarted.resolve();
          return baselineRead.promise;
        });
      } else {
        paste.crash();
      }
      const save = mock(() => {});
      const result = processFinalTranscription(syntheticFinal, {
        ...DEFAULT_SETTINGS, delivery: duringBaselineRead ? 'paste_keep_clipboard' : 'paste_leave_text',
        appendPeriod: false,
      }, { save }, 'quick', target);
      try {
        if (duringBaselineRead) {
          await Promise.race([baselineStarted.promise, result.then(() => { throw new Error('Baseline read did not start'); })]);
          paste.crash();
          baselineRead.resolve('Previous synthetic text');
        }
        expect((await result).delivery).toEqual({ kind: 'skipped_unsafe', reason: 'paste_unavailable', copied: false });
        expect(save).toHaveBeenCalledTimes(1);
        expect(clipboardWriteText).not.toHaveBeenCalled();
        expect(clipboardText).toBe('Previous synthetic text');
        expect(types(paste)).toEqual(duringBaselineRead ? ['ready', 'sequence'] : ['ready']);
        expect(types(replacement)).toEqual(['ready']);
        expect(execFile).not.toHaveBeenCalled();
      } finally {
        baselineRead.resolve('Previous synthetic text');
      }
    });
  }

  for (const scenario of ['stalled second read', 'user copy during baseline', 'ready past deadline'] as const) {
    test(`preserves the pending restore on helper replacement with ${scenario}`, async () => {
      const paste = await readyPasteHelper();
      const replacement = nextHelper();
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Original clipboard' })], 'Original clipboard');
      await expect(pasteText('First dictation', {
        targetWindowHandle: 12345, restoreClipboard: true,      })).resolves.toEqual({ kind: 'pasted' });
      const baselineStarted = Promise.withResolvers<void>();
      const baselineRead = Promise.withResolvers<string>();
      const unexpectedRead = Promise.withResolvers<string>();
      clipboardWriteText.mockClear();
      clipboardReadText.mockClear();
      clipboardReadText.mockImplementation(() => {
        if (clipboardReadText.mock.calls.length === 1) {
          baselineStarted.resolve();
          return baselineRead.promise;
        }
        return unexpectedRead.promise;
      });
      const clock = spyOn(Date, 'now').mockReturnValue(100_000);
      const delivery = pasteText('Second dictation', {
        targetWindowHandle: 12345, restoreClipboard: true,        deadlineUnixMs: 101_000, signal: AbortSignal.timeout(450),
      });
      try {
        await Promise.race([baselineStarted.promise, delivery.then(() => { throw new Error('Baseline read did not start'); })]);
        if (scenario === 'ready past deadline') clock.mockReturnValue(101_001);
        paste.crash();
        expect(pasteHelper.pasteWarmup).toBeUndefined();
        if (scenario === 'user copy during baseline') {
          setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'User copy' })], 'User copy');
        }
        baselineRead.resolve('First dictation');
        expect(await delivery).toEqual({ kind: 'skipped_unsafe', reason: 'paste_unavailable', copied: false });
        expect(clipboardReadText).toHaveBeenCalledTimes(1);
        expect(clipboardWriteText).not.toHaveBeenCalled();
        expect(types(replacement)).toEqual(['ready']);
        expect(types(paste)).toEqual(['ready', 'paste', 'commit']);
        expect(execFile).not.toHaveBeenCalled();
      } finally {
        baselineRead.resolve('First dictation');
        unexpectedRead.resolve(clipboardText);
        clipboardReadText.mockImplementation(async () => clipboardText);
        clock.mockRestore();
      }
      await Bun.sleep(850);
      expect(clipboardReadText).toHaveBeenCalledTimes(2);
      if (scenario === 'user copy during baseline') {
        expect(clipboardText).toBe('User copy');
        expect(clipboardWriteText).not.toHaveBeenCalled();
      } else {
        expect(clipboardText).toBe('Original clipboard');
        expect(clipboardWriteText.mock.calls).toEqual([['Original clipboard']]);
      }
    });
  }

  test('a stale authorization read preserves the pre-dispatch fallback timeout trace', async () => {
    const originalRead = Promise.withResolvers<string>();
    const fallbackRead = Promise.withResolvers<string>();
    const originalStarted = Promise.withResolvers<void>();
    const fallbackStarted = Promise.withResolvers<void>();
    const child = await readyPasteHelper((request, helper) => {
      if (request.type !== 'paste') return;
      clipboardReadText
        .mockImplementationOnce(() => {
          originalStarted.resolve();
          return originalRead.promise;
        })
        .mockImplementationOnce(() => {
          fallbackStarted.resolve();
          return fallbackRead.promise;
        });
      helper.reply(request, 'prepared');
    });
    nextHelper();
    const saved = process.env.MURMUR_PERF_TRACE;
    process.env.MURMUR_PERF_TRACE = '1';
    try {
      const traceId = perfTraceManager.startTrace('synthetic-stale-authorization')!.correlationId;
      const result = processFinalTranscription(syntheticFinal,
        { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false },
        null, 'quick', 12345, traceId, { clipboardTimeoutMs: 1500 });
      const completedEarly = result.then(() => { throw new Error('Delivery settled before authorization'); });
      await Promise.race([originalStarted.promise, completedEarly]);
      child.crash();
      await Promise.race([fallbackStarted.promise, completedEarly]);
      originalRead.resolve('Synthetic dictation');
      expect((await result).delivery).toEqual({ kind: 'failed' });
      const trace = perfTraceManager.getRecentTraces().find(trace => trace.correlationId === traceId)!;
      expect(trace.pastePreDispatchReason).toBe('clipboard_finalization_timeout');
      expect(types(child)).toEqual(['ready', 'paste']);
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      originalRead.resolve('Synthetic dictation');
      fallbackRead.resolve('Synthetic dictation');
      perfTraceManager.clear();
      if (saved === undefined) delete process.env.MURMUR_PERF_TRACE;
      else process.env.MURMUR_PERF_TRACE = saved;
    }
  });

  test('binds the capture to its keydown and never pastes after focus moved before the sample', async () => {
    const paste = nextHelper();
    const snapshot = nextHelper((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
      // Editor A had focus at the keydown; chat B took it before the helper sampled.
      else helper.reply(request, 'rejected', { reason: 'focus_changed' });
    });
    await pasteHelper.warmUp();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'previous' })], 'previous');
    const saved: TranscriptionEntry[] = [];
    const target = pasteHelper.foreground(KEYDOWN_TICK);
    const { delivery } = await processFinalTranscription(syntheticFinal,
      { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false },
      { save: entry => saved.push(entry) }, 'quick', target);
    expect(await target).toEqual({ reason: 'focus_changed' });
    expect(snapshot.requests).toMatchObject([{ type: 'ready' }, { type: 'foreground', keydownTick: KEYDOWN_TICK }]);
    expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: 'no_target', copied: true });
    expect(saved.map(entry => entry.text)).toEqual(['Synthetic dictation']);
    expect(clipboardText).toBe('Synthetic dictation');
    expect(types(paste)).toEqual(['ready']);
    expect(execFile).not.toHaveBeenCalled();
  });

  test('refuses a capture that cannot name its keydown without sampling the current window', async () => {
    nextHelper();
    const snapshot = nextHelper();
    await pasteHelper.warmUp();
    for (const tick of [undefined, -1, 1.5, 2 ** 32, Number.NaN]) {
      expect(await pasteHelper.foreground(tick)).toEqual({ reason: 'keydown_unverified' });
    }
    expect(types(snapshot)).toEqual(['ready']);
  });

  test('treats an unknown rejection reason as a broken helper, not a target', async () => {
    nextHelper();
    const snapshot = nextHelper((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
      else helper.reply(request, 'rejected', { reason: 'C:\\private\\path' });
    });
    nextHelper();
    await pasteHelper.warmUp();
    expect(await pasteHelper.foreground(KEYDOWN_TICK)).toEqual({ reason: 'helper_absent' });
    expect(snapshot.kill).toHaveBeenCalledTimes(1);
  });

  test('a replacement snapshot helper still verifies the original keydown before returning a target', async () => {
    nextHelper();
    const snapshot = nextHelper();
    let readyRequest: HelperRequest | undefined;
    const replacement = nextHelper((request, helper) => {
      if (request.type === 'ready') readyRequest = request;
      else if (request.keydownTick === KEYDOWN_TICK) helper.reply(request, 'rejected', { reason: 'tracker_unready' });
      else helper.reply(request, 'foreground', { handle: 23456 });
    });
    const helper = new PersistentPasteHelper();
    try {
      await helper.warmUp();
      snapshot.crash();
      expect(types(replacement)).toEqual(['ready']);
      const target = helper.foreground(KEYDOWN_TICK);
      expect(types(replacement)).toEqual(['ready']);
      replacement.reply(readyRequest!, 'ready');
      expect(await target).toEqual({ reason: 'tracker_unready' });
      expect(await helper.foreground(KEYDOWN_TICK + 1)).toEqual({ handle: 23456 });
      expect(replacement.requests.at(-1)).toMatchObject({ type: 'foreground', keydownTick: KEYDOWN_TICK + 1 });
    } finally {
      helper.shutdown();
    }
  });

  test('a snapshot helper that never answers times out, then is replaced once it stays silent', async () => {
    nextHelper();
    const silent = nextHelper((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
    });
    const replacement = nextHelper();
    const helper = new PersistentPasteHelper();
    const stale = shortenStaleReplyLimit();
    try {
      await helper.warmUp();
      const sentAt = performance.now();
      expect(await helper.foreground(KEYDOWN_TICK)).toEqual({ reason: 'rpc_timeout' });
      expect(performance.now() - sentAt).toBeGreaterThanOrEqual(1490);
      expect(types(silent)).toEqual(['ready', 'foreground']);
      expect(silent.kill).not.toHaveBeenCalled();
      expect(types(replacement)).toEqual([]);
      await Bun.sleep(STALE_LIMIT_IN_TESTS_MS + 20);
      expect(silent.kill).toHaveBeenCalledTimes(1);
      expect(types(replacement)).toEqual(['ready']);
      await settle();
      expect(await helper.foreground(KEYDOWN_TICK)).toEqual({ handle: 12345 });
    } finally {
      stale.mockRestore();
      helper.shutdown();
    }
  });

  for (const restoreClipboard of [false, true]) {
    test(`a 300 ms sequence reply still pastes once and keeps the helper (restore: ${restoreClipboard})`, async () => {
      sequenceRead.mockRestore();
      nativeWrite.mockRestore();
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic baseline' })], 'Synthetic baseline');
      const paste = await readyPasteHelper((request, helper) => {
        if (request.type === 'sequence') setTimeout(() => helper.reply(request, 'sequence', { sequence: clipboardSequence }), 300);
        else if (request.type === 'write-clipboard') {
          if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
          helper.reply(request, 'written', { sequence: clipboardSequence });
        } else if (request.type === 'paste') helper.reply(request, 'prepared');
        else if (request.type === 'commit') helper.reply(request, 'pasted');
      });
      const outcome = await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard });
      expect(outcome).toEqual({ kind: 'pasted' });
      expect(types(paste)).toEqual(['ready', 'sequence', 'write-clipboard', 'sequence', 'paste', 'commit']);
      expect(paste.kill).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(2);
      if (restoreClipboard) {
        await Bun.sleep(1500);
        expect(clipboardText).toBe('Synthetic baseline');
      }
      expect(execFile).not.toHaveBeenCalled();
    }, 10_000);
  }

  test('a 300 ms foreground reply still returns the keydown window and keeps the helper', async () => {
    nextHelper();
    const snapshot = nextHelper((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
      else setTimeout(() => helper.reply(request, 'foreground', { handle: 23456 }), 300);
    });
    await pasteHelper.warmUp();
    expect(await pasteHelper.foreground(KEYDOWN_TICK)).toEqual({ handle: 23456 });
    expect(snapshot.kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  // A busy main thread lets Node run the expired timer before it reads the pipe.
  // Pausing stdout holds the reply in the pipe while the timer callback runs.
  function captureTimer(delayMs: number) {
    const setRealTimeout = globalThis.setTimeout;
    const captured: { fire?: () => void } = {};
    const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      if (delay === delayMs) captured.fire = () => callback(...args);
      return setRealTimeout(callback, delay, ...args);
    }) as typeof setTimeout);
    return { captured, spy };
  }

  test('a sequence reply waiting in the pipe when its timer fires still pastes without replacing the helper', async () => {
    sequenceRead.mockRestore();
    const { captured, spy } = captureTimer(1500);
    try {
      const paste = await readyPasteHelper((request, helper) => {
        if (request.type === 'sequence') {
          helper.stdout.pause();
          helper.reply(request, 'sequence', { sequence: clipboardSequence });
          expect(captured.fire).toBeDefined();
          captured.fire?.();
          helper.stdout.resume();
        } else if (request.type === 'paste') helper.reply(request, 'prepared');
        else if (request.type === 'commit') helper.reply(request, 'pasted');
      });
      const outcome = await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: false });
      expect(outcome).toEqual({ kind: 'pasted' });
      expect(types(paste)).toEqual(['ready', 'sequence', 'sequence', 'paste', 'commit']);
      expect(paste.kill).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  test('a foreground reply waiting in the pipe when its timer fires is used without replacing the helper', async () => {
    const { captured, spy } = captureTimer(1500);
    try {
      nextHelper();
      const snapshot = nextHelper((request, helper) => {
        if (request.type === 'ready') return helper.reply(request, 'ready');
        helper.stdout.pause();
        helper.reply(request, 'foreground', { handle: 23456 });
        expect(captured.fire).toBeDefined();
        captured.fire?.();
        helper.stdout.resume();
      });
      await pasteHelper.warmUp();
      expect(await pasteHelper.foreground(KEYDOWN_TICK)).toEqual({ handle: 23456 });
      expect(snapshot.kill).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  test('a cold replacement paste helper pastes on its first request', async () => {
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    const original = await readyPasteHelper();
    const replacement = nextHelper((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
      else if (request.type === 'write-clipboard') {
        if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
        helper.reply(request, 'written', { sequence: clipboardSequence });
      }
      // The first reply from a new process is the slowest one.
      else if (request.type === 'sequence') setTimeout(() => helper.reply(request, 'sequence', { sequence: clipboardSequence }), 300);
      else if (request.type === 'paste') helper.reply(request, 'prepared');
      else if (request.type === 'commit') helper.reply(request, 'pasted');
    });
    original.crash();
    await pasteHelper.warmUp();
    const outcome = await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: false });
    expect(outcome).toEqual({ kind: 'pasted' });
    expect(types(replacement)).toEqual(['ready', 'sequence', 'write-clipboard', 'sequence', 'paste', 'commit']);
    expect(replacement.kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  test('a paste helper that never answers a sequence skips the paste safely, then is replaced', async () => {
    sequenceRead.mockRestore();
    const paste = await readyPasteHelper(() => {});
    const replacement = nextHelper();
    const stale = shortenStaleReplyLimit();
    try {
      const startedAt = performance.now();
      // The read gives up 1.5 s before the delivery deadline.
      const outcome = await pasteText('Synthetic dictation', {
        targetWindowHandle: 12345, restoreClipboard: false, deadlineUnixMs: Date.now() + 1700,
      });
      expect(performance.now() - startedAt).toBeLessThan(1000);
      expect(outcome).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_sequence_unavailable', copied: false });
      expect(types(paste)).toEqual(['ready', 'sequence']);
      expect(nativeWrite).not.toHaveBeenCalled();
      expect(paste.kill).not.toHaveBeenCalled();
      await Bun.sleep(STALE_LIMIT_IN_TESTS_MS + 20);
      expect(paste.kill).toHaveBeenCalledTimes(1);
      expect(types(replacement)).toEqual(['ready']);
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      stale.mockRestore();
    }
  });

  test('a late sequence reply is ignored by id and the same helper answers the next read', async () => {
    const paste = nextHelper((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
    });
    nextHelper();
    const helper = new PersistentPasteHelper();
    try {
      await helper.warmUp();
      expect(await helper.clipboardSequence(Date.now() - 1)).toBeNull();
      expect(types(paste)).toEqual(['ready']);
      const startedAt = performance.now();
      await expect(helper.clipboardSequence(Date.now() + 50)).rejects.toMatchObject({ timedOut: true });
      expect(performance.now() - startedAt).toBeLessThan(400);
      paste.reply(paste.requests.at(-1)!, 'sequence', { sequence: clipboardSequence - 1 });
      await settle();
      const next = helper.clipboardSequence();
      await settle();
      paste.reply(paste.requests.at(-1)!, 'sequence', { sequence: clipboardSequence });
      expect(await next).toBe(clipboardSequence);
      expect(types(paste)).toEqual(['ready', 'sequence', 'sequence']);
      expect(paste.kill).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      helper.shutdown();
    }
  });

  test('a paste during a startup retry gap starts the helper now and pastes', async () => {
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    nextHelper((request, helper) => {
      if (request.type === 'ready') helper.crash();
    });
    nextHelper();
    const restarted = nextHelper();
    await pasteHelper.warmUp().catch(() => {});
    expect(spawn).toHaveBeenCalledTimes(2);
    const startedAt = performance.now();
    const outcome = await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: false });
    expect(outcome).toEqual({ kind: 'pasted' });
    // It did not wait for the 500 ms retry timer.
    expect(performance.now() - startedAt).toBeLessThan(450);
    expect(types(restarted)).toEqual(['ready', 'sequence', 'write-clipboard', 'sequence', 'paste', 'commit']);
    await Bun.sleep(600);
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  test('a paste helper that needs 4 s to start still pastes within the delivery deadline', async () => {
    const paste = nextHelper((request, helper) => {
      if (request.type === 'ready') setTimeout(() => helper.reply(request, 'ready'), 4000);
      else if (request.type === 'paste') helper.reply(request, 'prepared');
      else if (request.type === 'commit') helper.reply(request, 'pasted');
    });
    nextHelper();
    const warming = pasteHelper.warmUp();
    const { delivery } = await processFinalTranscription(syntheticFinal, {
      ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false,
    }, null, 'quick', 12345);
    await warming;
    expect(delivery).toEqual({ kind: 'pasted' });
    expect(types(paste)).toEqual(['ready', 'paste', 'commit']);
    expect(execFile).not.toHaveBeenCalled();
  }, 15_000);

  test('Ready reports degraded only after one failed start, its retry and a second start could finish', async () => {
    nextHelper(() => {});
    nextHelper(() => {});
    jest.useFakeTimers();
    const helper = new PersistentPasteHelper();
    try {
      void helper.warmUp().catch(() => {});
      jest.advanceTimersByTime(14_900);
      expect(helper.readiness()).toBe('warming');
      jest.advanceTimersByTime(200);
      expect(helper.readiness()).toBe('degraded');
    } finally {
      jest.useRealTimers();
      helper.shutdown();
    }
  });

  test('a copy with a slow post-write sequence check fails inside the verification budget', async () => {
    sequenceRead.mockRestore();
    let reads = 0;
    const paste = await readyPasteHelper((request, helper) => {
      if (request.type === 'sequence') {
        setTimeout(() => helper.reply(request, 'sequence', { sequence: clipboardSequence }), ++reads === 1 ? 0 : 1200);
      }
    });
    const startedAt = performance.now();
    expect(await copyToClipboard('Synthetic copy')).toEqual({ kind: 'failed' });
    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect(clipboardText).toBe('Synthetic copy');
    expect(paste.kill).not.toHaveBeenCalled();
  });

  test('a restore whose first sequence replies take 1.2 s still restores once its atomic write matches', async () => {
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic baseline' })], 'Synthetic baseline');
    let reads = 0;
    let writes = 0;
    await readyPasteHelper((request, helper) => {
      if (request.type === 'sequence') {
        // Baseline and post-read-back are fast; the restore's first pre-check read
        // and its retry are slow.
        const delayMs = ++reads > 2 && reads < 5 ? 1200 : 0;
        setTimeout(() => helper.reply(request, 'sequence', { sequence: clipboardSequence }), delayMs);
      } else if (request.type === 'write-clipboard') {
        writes++;
        if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
        helper.reply(request, 'written', { sequence: clipboardSequence });
      } else if (request.type === 'paste') helper.reply(request, 'prepared');
      else if (request.type === 'commit') helper.reply(request, 'pasted');
    });
    expect(await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: true })).toEqual({ kind: 'pasted' });
    await Bun.sleep(2100);
    expect(reads).toBe(4); // Baseline, post-read-back, and the restore's slow pre-check + retry.
    expect(writes).toBe(2); // Dictation write + atomic compare-and-write restore.
    expect(clipboardText).toBe('Synthetic baseline');
  });

  test('a lost post-write sequence skips paste and preserves a newer identical copy', async () => {
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic baseline' })], 'Synthetic baseline');
    let reads = 0;
    await readyPasteHelper((request, helper) => {
      if (request.type === 'write-clipboard') {
        if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
        helper.reply(request, 'written', { sequence: clipboardSequence });
        return;
      }
      if (request.type !== 'sequence') return;
      if (++reads <= 1) helper.reply(request, 'sequence', { sequence: clipboardSequence });
      else {
        // A different application copies the same text, just as the helper stops answering.
        setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic dictation' })], 'Synthetic dictation');
        helper.crash();
      }
    });
    const replacement = nextHelper();
    expect(await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: true }))
      .toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_sequence_unavailable', copied: false });
    await Bun.sleep(900);
    expect(types(replacement)).toEqual(['ready']);
    expect(clipboardText).toBe('Synthetic dictation');
  });

  test('a fresh session whose clipboard sequence is still 0 pastes exactly once', async () => {
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic baseline' })], 'Synthetic baseline');
    let reads = 0;
    const paste = await readyPasteHelper((request, helper) => {
      // Windows reports 0 until the session's first clipboard write.
      if (request.type === 'sequence') helper.reply(request, 'sequence', { sequence: ++reads <= 1 ? 0 : clipboardSequence });
      else if (request.type === 'write-clipboard') {
        expect(request.expectedSequence).toBe(0);
        if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
        helper.reply(request, 'written', { sequence: clipboardSequence });
      } else if (request.type === 'paste') helper.reply(request, 'prepared');
      else if (request.type === 'commit') helper.reply(request, 'pasted');
    });
    expect(await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: true })).toEqual({ kind: 'pasted' });
    expect(types(paste)).toEqual(['ready', 'sequence', 'write-clipboard', 'sequence', 'paste', 'commit']);
    expect(paste.requests.find(request => request.type === 'paste')?.clipboardSequence).toBe(clipboardSequence);
    expect(execFile).not.toHaveBeenCalled();
  });

  for (const stopForeground of [23456, null] as const) {
    test(`the paste may bring the window back only within 3 s of the final (stop window: ${stopForeground})`, async () => {
      const paste = await readyPasteHelper((request, helper) => {
        if (request.type === 'paste') helper.reply(request, 'prepared');
        else if (request.type === 'commit') helper.reply(request, 'pasted');
      });
      const before = Date.now();
      const { delivery } = await processFinalTranscription(syntheticFinal, {
        ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false,
      }, null, 'quick', 12345, undefined, { stopForeground: Promise.resolve(stopForeground) });
      const after = Date.now();
      expect(delivery).toEqual({ kind: 'pasted' });
      const request = paste.requests.find(({ type }) => type === 'paste') as HelperRequest & {
        activationDeadlineUnixMs: number; stopForegroundHandle: number;
      };
      expect(request.activationDeadlineUnixMs).toBeGreaterThanOrEqual(before + 3000);
      expect(request.activationDeadlineUnixMs).toBeLessThanOrEqual(after + 3000);
      expect(request.stopForegroundHandle).toBe(stopForeground ?? 0);
    });
  }

  test('reports the window foreground at stop, and nothing when the helper does not answer', async () => {
    nextHelper();
    let answer = true;
    const snapshot = nextHelper((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
      else if (request.type === 'current' && answer) helper.reply(request, 'current', { handle: 23456 });
    });
    await pasteHelper.warmUp();
    expect(await pasteHelper.currentForeground()).toBe(23456);
    answer = false;
    const startedAt = performance.now();
    expect(await pasteHelper.currentForeground()).toBeNull();
    expect(performance.now() - startedAt).toBeLessThan(1900);
    expect(types(snapshot)).toEqual(['ready', 'current', 'current']);
    expect(snapshot.kill).not.toHaveBeenCalled();
  });

  test('a copy replaced while its post-read sequence check waits is not reported as copied', async () => {
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    let reads = 0;
    await readyPasteHelper((request, helper) => {
      if (request.type === 'write-clipboard') {
        if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
        helper.reply(request, 'written', { sequence: clipboardSequence });
      } else if (request.type === 'sequence') {
        if (++reads === 1) {
          helper.reply(request, 'sequence', { sequence: clipboardSequence });
          return;
        }
        // The user copies other text, and the post-read sequence check never answers.
        setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'New synthetic copy' })], 'New synthetic copy');
      }
    });
    expect(await copyToClipboard('Synthetic copy')).toEqual({ kind: 'failed' });
    expect(clipboardText).toBe('New synthetic copy');
  });

  test('a restore keeps a different copy made while its sequence reads wait', async () => {
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic baseline' })], 'Synthetic baseline');
    let reads = 0;
    await readyPasteHelper((request, helper) => {
      if (request.type === 'sequence') {
        if (++reads <= 2) helper.reply(request, 'sequence', { sequence: clipboardSequence });
        // The restore's sequence reads never answer, and the user copies meanwhile.
        else setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'New synthetic copy' })], 'New synthetic copy');
      } else if (request.type === 'write-clipboard') {
        if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
        helper.reply(request, 'written', { sequence: clipboardSequence });
      } else if (request.type === 'paste') helper.reply(request, 'prepared');
      else if (request.type === 'commit') helper.reply(request, 'pasted');
    });
    expect(await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: true })).toEqual({ kind: 'pasted' });
    await Bun.sleep(1800);
    expect(reads).toBe(4);
    expect(clipboardText).toBe('New synthetic copy');
  });

  test('a restore retries its sequence read once and keeps a newer write it reveals', async () => {
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic baseline' })], 'Synthetic baseline');
    let reads = 0;
    await readyPasteHelper((request, helper) => {
      if (request.type === 'sequence') {
        reads++;
        if (reads <= 2) helper.reply(request, 'sequence', { sequence: clipboardSequence });
        // The first restore read is lost; the retry shows that something wrote since.
        else if (reads === 4) helper.reply(request, 'sequence', { sequence: clipboardSequence + 1 });
      } else if (request.type === 'write-clipboard') {
        if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
        helper.reply(request, 'written', { sequence: clipboardSequence });
      } else if (request.type === 'paste') helper.reply(request, 'prepared');
      else if (request.type === 'commit') helper.reply(request, 'pasted');
    });
    expect(await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: true })).toEqual({ kind: 'pasted' });
    await Bun.sleep(1500);
    expect(reads).toBe(4);
    expect(clipboardText).toBe('Synthetic dictation');
  });

  test('the activation window starts when the final arrives, not after the History write', async () => {
    const paste = await readyPasteHelper((request, helper) => {
      if (request.type === 'paste') helper.reply(request, 'prepared');
      else if (request.type === 'commit') helper.reply(request, 'pasted');
    });
    const settings = { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false } as const;
    const finalReceivedAtUnixMs = Date.now() - 1000;
    await processFinalTranscription(syntheticFinal, settings, null, 'quick', 12345, undefined, { finalReceivedAtUnixMs });
    const before = Date.now();
    // A slow History write must not extend the window.
    const slowSave = () => { const until = Date.now() + 300; while (Date.now() < until) { /* synthetic slow write */ } };
    await processFinalTranscription(syntheticFinal, settings, { save: slowSave }, 'quick', 12345);
    const [anchored, unanchored] = paste.requests.filter(({ type }) => type === 'paste') as Array<HelperRequest & { activationDeadlineUnixMs: number }>;
    expect(anchored?.activationDeadlineUnixMs).toBe(finalReceivedAtUnixMs + 3000);
    expect(unanchored!.activationDeadlineUnixMs - before).toBeLessThan(3150);
  });

  test('without a keydown target the copy fallback does not wait for the stop sample', async () => {
    const { delivery } = await Promise.race([
      processFinalTranscription(syntheticFinal, { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false },
        null, 'quick', { reason: 'helper_absent' }, undefined, { stopForeground: new Promise<number | null>(() => {}) }),
      Bun.sleep(1000).then(() => ({ delivery: 'stalled' })),
    ]);
    expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: 'no_target', copied: true });
    expect(clipboardText).toBe(syntheticFinal.text);
  });

  test('a slow content read is not restored when the atomic compare-and-write does not answer', async () => {
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic baseline' })], 'Synthetic baseline');
    let reads = 0;
    let writes = 0;
    await readyPasteHelper((request, helper) => {
      if (request.type === 'sequence') {
        if (++reads <= 2) helper.reply(request, 'sequence', { sequence: clipboardSequence });
        else if (reads === 3) {
          // Both restore sequence reads run to their limits, then the content
          // read takes 500 ms: more than the 200 ms a shared budget would leave.
          clipboardRead.mockImplementationOnce(async () => {
            await Bun.sleep(500);
            return clipboardItems;
          });
        }
      } else if (request.type === 'write-clipboard') {
        if (++writes === 1) {
          if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
          helper.reply(request, 'written', { sequence: clipboardSequence });
        }
        // The restore write never answers, so it times out without overwriting.
      } else if (request.type === 'paste') helper.reply(request, 'prepared');
      else if (request.type === 'commit') helper.reply(request, 'pasted');
    });
    expect(await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: true })).toEqual({ kind: 'pasted' });
    await Bun.sleep(3200);
    expect(reads).toBe(4);
    expect(writes).toBe(2);
    expect(clipboardText).toBe('Synthetic dictation');
  });

  for (const frame of ['late handle', 'expired'] as const) {
    test(`a ${frame} frame read after the deadline but before the timer fires settles at once`, async () => {
      nextHelper();
      let clock: ReturnType<typeof spyOn> | undefined;
      const snapshot = nextHelper((request, helper) => {
        if (request.type === 'ready') {
          helper.reply(request, 'ready');
        } else if (frame === 'expired') {
          helper.reply(request, 'expired');
        } else {
          // The reply is read after its deadline, before the 100 ms JS timer runs.
          const now = performance.now();
          clock = spyOn(performance, 'now').mockReturnValue(now + 1000);
          helper.reply(request, 'foreground', { handle: 23456 });
        }
      });
      nextHelper();
      const helper = new PersistentPasteHelper();
      try {
        await helper.warmUp();
        const sentAt = Date.now();
        const result = await helper.foreground(KEYDOWN_TICK);
        const settledAfterMs = Date.now() - sentAt;
        clock?.mockRestore();
        // The helper only returns a handle it proved within its own deadline.
        expect(result).toEqual(frame === 'expired' ? { reason: 'rpc_timeout' } : { handle: 23456 });
        expect(settledAfterMs).toBeLessThan(90);
        expect(snapshot.kill).not.toHaveBeenCalled();
      } finally {
        clock?.mockRestore();
        helper.shutdown();
      }
    });
  }

  test('a quick stop while the paste helper warms waits for it instead of skipping', async () => {
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    let readyRequest: HelperRequest | undefined;
    const paste = nextHelper((request, helper) => {
      if (request.type === 'ready') readyRequest = request;
      else if (request.type === 'write-clipboard') {
        if (typeof request.text === 'string') setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
        helper.reply(request, 'written', { sequence: clipboardSequence });
      } else if (request.type === 'sequence') helper.reply(request, 'sequence', { sequence: clipboardSequence });
      else if (request.type === 'paste') helper.reply(request, 'prepared');
      else if (request.type === 'commit') helper.reply(request, 'pasted');
    });
    nextHelper();
    const warming = pasteHelper.warmUp();
    setSyntheticClipboard([], 'Synthetic baseline');
    void warming.catch(() => {});
    const delivery = pasteText('Synthetic dictation', {
      targetWindowHandle: 12345, restoreClipboard: false,      deadlineUnixMs: Date.now() + 5000,
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(clipboardText).toBe('Synthetic baseline');
    expect(types(paste)).toEqual(['ready']);
    paste.reply(readyRequest!, 'ready');
    await warming;
    expect(await delivery).toEqual({ kind: 'pasted' });
    expect(types(paste)).toEqual(['ready', 'sequence', 'write-clipboard', 'sequence', 'paste', 'commit']);
    expect(paste.requests[4]).toMatchObject({ targetWindowHandle: 12345, clipboardSequence });
  });

  test('a paste helper that stays cold skips delivery inside the clipboard deadline', async () => {
    sequenceRead.mockRestore();
    const paste = nextHelper(() => {});
    nextHelper();
    void pasteHelper.warmUp().catch(() => {});
    const startedAt = Date.now();
    const { delivery } = await processFinalTranscription({
      frame: 'text', type: 'final', text: 'Synthetic dictation',
      confidence: 1, audio_duration: 1, transcription_time: 0.5,
    }, { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false },
    null, 'quick', 12345, undefined, { clipboardTimeoutMs: 1700 });
    expect(delivery).toEqual({ kind: 'failed' });
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(types(paste)).toEqual(['ready']);
    expect(nativeWrite).not.toHaveBeenCalled();
  });

  for (const duringDelivery of [false, true]) {
    test(`disabling auto-paste cancels a cold helper (delivery waiting: ${duringDelivery})`, async () => {
      sequenceRead.mockRestore();
      let readyRequest: HelperRequest | undefined;
      const paste = nextHelper((request, helper) => {
        if (request.type === 'ready') readyRequest = request;
        else if (request.type === 'sequence') helper.reply(request, 'sequence', { sequence: clipboardSequence });
        else if (request.type === 'paste') helper.reply(request, 'prepared');
        else if (request.type === 'commit') helper.reply(request, 'pasted');
      });
      nextHelper();
      void pasteHelper.warmUp().catch(() => {});
      setSyntheticClipboard([], 'Synthetic baseline');
      try {
        if (!duringDelivery) pasteHelper.setAutoPaste(false);
        const result = processFinalTranscription({
          frame: 'text', type: 'final', text: 'Synthetic dictation',
          confidence: 1, audio_duration: 1, transcription_time: 0.5,
        }, { ...DEFAULT_SETTINGS, delivery: 'paste_leave_text', appendPeriod: false },
        null, 'quick', 12345, undefined, { clipboardTimeoutMs: 1700 });
        if (duringDelivery) {
          await settle();
          expect(clipboardText).toBe('Synthetic baseline');
          pasteHelper.setAutoPaste(false);
        }
        paste.reply(readyRequest!, 'ready');
        expect((await result).delivery).toEqual({ kind: 'skipped_unsafe', reason: 'paste_unavailable', copied: false });
        expect(paste.kill).toHaveBeenCalledTimes(1);
        expect(types(paste)).toEqual(['ready']);
        expect(clipboardText).toBe('Synthetic baseline');
      } finally {
        suspendClipboardPaste();
        pasteHelper.setAutoPaste(true);
      }
    });
  }

  test('disabling auto-paste releases the snapshot helper after an accepted capture settles', async () => {
    nextHelper();
    let pending: HelperRequest | undefined;
    const snapshot = nextHelper((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
      else pending = request;
    });
    const helper = new PersistentPasteHelper();
    try {
      await helper.warmUp();
      const capture = helper.foreground(KEYDOWN_TICK);
      helper.setAutoPaste(false);
      expect(snapshot.kill).not.toHaveBeenCalled();
      snapshot.reply(pending!, 'foreground', { handle: 23456 });
      expect(await capture).toEqual({ handle: 23456 });
      expect(snapshot.kill).toHaveBeenCalledTimes(1);
      snapshot.crash();
      await helper.warmUp();
      expect(await helper.foreground(KEYDOWN_TICK)).toEqual({ reason: 'helper_absent' });
      expect(spawn).toHaveBeenCalledTimes(2);

      const reenabled = nextHelper();
      helper.setAutoPaste(true);
      await settle();
      expect(types(reenabled)).toEqual(['ready']);
      expect(await helper.foreground(KEYDOWN_TICK)).toEqual({ handle: 12345 });
    } finally {
      helper.shutdown();
    }
  });

  test('auto-paste off lets accepted work use a ready paste helper without starting a replacement', async () => {
    const paste = nextHelper();
    nextHelper();
    const helper = new PersistentPasteHelper();
    try {
      await helper.warmUp();
      helper.setAutoPaste(false);
      const sequence = await helper.clipboardSequence();
      expect(sequence).toBe(clipboardSequence);

      paste.crash();
      expect(await helper.clipboardSequence()).toBeNull();
      await helper.warmUp();
      expect(await helper.foreground(KEYDOWN_TICK)).toEqual({ reason: 'helper_absent' });
      await expect(helper.paste(12345, sequence!)).rejects.toThrow('Auto-paste disabled');
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      helper.shutdown();
    }
  });

  test('reports warming until both helpers answer, then ready, and off when disabled', async () => {
    let pasteReady: HelperRequest | undefined;
    const paste = nextHelper((request, helper) => {
      if (request.type === 'ready') pasteReady = request;
      else helper.reply(request, 'sequence', { sequence: clipboardSequence });
    });
    nextHelper();
    const helper = new PersistentPasteHelper(10_000);
    const reported: string[] = [];
    helper.onReadinessChange(readiness => reported.push(readiness));
    try {
      const warming = helper.warmUp();
      expect(helper.readiness()).toBe('warming');
      await settle();
      expect(helper.readiness()).toBe('warming');
      paste.reply(pasteReady!, 'ready');
      await warming;
      expect(helper.readiness()).toBe('ready');
      helper.setAutoPaste(false);
      expect(helper.readiness()).toBe('off');
      expect(reported).toEqual(['warming', 'ready', 'off']);
    } finally {
      helper.shutdown();
    }
  });

  test('resuming after a failed quit warms both helpers before the next hotkey', async () => {
    const helper = new PersistentPasteHelper();
    try {
      nextHelper();
      nextHelper();
      await helper.warmUp();
      helper.shutdown();
      expect(helper.readiness()).toBe('off');

      const paste = nextHelper();
      const snapshot = nextHelper();
      helper.resume();
      await settle();
      expect(types(paste)).toEqual(['ready']);
      expect(types(snapshot)).toEqual(['ready']);
      expect(helper.readiness()).toBe('ready');
      expect(await helper.foreground(KEYDOWN_TICK)).toEqual({ handle: 12345 });
    } finally {
      helper.shutdown();
    }
  });

  test('reports degraded after the bounded wait, keeps hotkeys on the fallback, and recovers', async () => {
    let snapshotReady: HelperRequest | undefined;
    nextHelper();
    const snapshot = nextHelper(request => {
      if (request.type === 'ready') snapshotReady = request;
    });
    const helper = new PersistentPasteHelper(50);
    const reported: string[] = [];
    helper.onReadinessChange(readiness => reported.push(readiness));
    try {
      void helper.warmUp().catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(helper.readiness()).toBe('degraded');
      expect(await helper.foreground(KEYDOWN_TICK)).toEqual({ reason: 'helper_unready' });
      expect(types(snapshot)).toEqual(['ready']);
      expect(snapshot.kill).not.toHaveBeenCalled();
      snapshot.reply(snapshotReady!, 'ready');
      await settle();
      expect(helper.readiness()).toBe('ready');
      expect(reported).toEqual(['warming', 'degraded', 'ready']);
    } finally {
      helper.shutdown();
    }
  });

  test('a helper that exits before ready can retry during the readiness window', async () => {
    nextHelper();
    const snapshot = nextHelper(() => {});
    const helper = new PersistentPasteHelper(50);
    try {
      const warming = helper.warmUp();
      snapshot.crash();
      await expect(warming).rejects.toThrow();
      expect(helper.readiness()).toBe('warming');
      await Bun.sleep(100);
      expect(helper.readiness()).toBe('degraded');
    } finally {
      helper.shutdown();
    }
  });

  test('a crashed ready helper reports warming while its replacement starts', async () => {
    nextHelper();
    const snapshot = nextHelper();
    let replacementReady: HelperRequest | undefined;
    nextHelper(request => {
      if (request.type === 'ready') replacementReady = request;
    });
    const helper = new PersistentPasteHelper(10_000);
    try {
      await helper.warmUp();
      expect(helper.readiness()).toBe('ready');
      snapshot.crash();
      expect(helper.readiness()).toBe('warming');
      expect(replacementReady).toBeDefined();
    } finally {
      helper.shutdown();
    }
  });
  test('switching auto-paste off during warm-up stops the snapshot helper without stranding callers', async () => {
    nextHelper();
    const snapshot = nextHelper(() => {});
    const helper = new PersistentPasteHelper();
    try {
      const warming = helper.warmUp();
      helper.setAutoPaste(false);
      await expect(warming).rejects.toThrow();
      expect(snapshot.kill).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      helper.shutdown();
    }
  });

  for (const outcome of ['late prepare', 'prepare timeout', 'newer operation'] as const) {
    test(`skips keyboard dispatch if ownership expires during preparation: ${outcome}`, async () => {
      const prepared = Promise.withResolvers<HelperRequest>();
      const child = await readyPasteHelper(request => {
        if (request.type === 'paste') prepared.resolve(request);
      });
      const paste = pasteText('Synthetic dictation', {
        targetWindowHandle: 12345,
        restoreClipboard: false,      });
      const request = await Promise.race([prepared.promise, paste.then(() => {
        throw new Error('Paste finished before preparation');
      })]);

      let newerOperation: Promise<ClipboardCopyOutcome> | undefined;
      if (outcome === 'newer operation') newerOperation = copyToClipboard('New synthetic copy');
      else setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'New synthetic copy' })], 'New synthetic copy');
      if (outcome !== 'prepare timeout') child.reply(request, 'prepared');
      const delivery = await paste;
      if (outcome === 'newer operation') {
        expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: 'superseded', copied: false });
      }
      await newerOperation;
      if (outcome === 'prepare timeout') child.reply(request, 'prepared');

      expect(child.requests.map(({ type }) => type)).toEqual(
        outcome === 'prepare timeout' ? ['ready', 'paste'] : ['ready', 'paste', 'discard']
      );
      expect(execFile).not.toHaveBeenCalled();
      expect(clipboardText).toBe('New synthetic copy');
    }, 10_000);
  }

  for (const when of ['prepared reply', 'authorization completion'] as const) {
    test(`cannot commit after the deadline even before the timer fires: ${when}`, async () => {
      const child = nextHelper(() => {});
      const helper = new PersistentPasteHelper();
      const authorization = Promise.withResolvers<void>();
      const clock = spyOn(performance, 'now').mockReturnValue(100);
      try {
        const paste = helper.paste(12345, clipboardSequence, undefined, async dispatch => {
          await authorization.promise;
          dispatch();
        });
        const request = child.requests[0]!;
        if (when === 'authorization completion') child.reply(request, 'prepared');
        clock.mockReturnValue(5101);
        if (when === 'prepared reply') child.reply(request, 'prepared');
        authorization.resolve();

        await expect(paste).rejects.toMatchObject({ allowFallback: true, message: 'Paste helper request timed out' });
        expect(child.requests.map(({ type }) => type)).toEqual(['paste']);
        expect(child.kill).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
        helper.shutdown();
      }
    });
  }

  for (const replaced of [false, true]) {
    test(`a failed authorization read keeps restoration guarded (clipboard replaced: ${replaced})`, async () => {
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Previous synthetic copy' })], 'Previous synthetic copy');
      const child = await readyPasteHelper((request, helper) => {
        if (request.type !== 'paste') return;
        clipboardReadText.mockImplementationOnce(async () => { throw new Error('Synthetic authorization read failure'); });
        helper.reply(request, 'prepared');
      });
      await pasteText('Synthetic dictation', {
        targetWindowHandle: 12345, restoreClipboard: true,      });
      expect(child.requests.map(({ type }) => type)).toEqual(['ready', 'paste', 'discard']);
      expect(execFile).not.toHaveBeenCalled();
      if (replaced) {
        setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'New synthetic copy' })], 'New synthetic copy');
      }
      await new Promise(resolve => setTimeout(resolve, 800));
      expect(clipboardText).toBe(replaced ? 'New synthetic copy' : 'Previous synthetic copy');
    });
  }

  for (const failure of ['exit', 'malformed JSON', 'timeout'] as const) {
    test(`does not retry after commit on ${failure}`, async () => {
      const child = nextHelper((request, helper) => {
        if (request.type === 'paste') helper.reply(request, 'prepared');
        else if (failure === 'exit') helper.crash();
        else if (failure === 'malformed JSON') helper.stdout.write('broken\n');
      });
      const error = { exit: 'exited', 'malformed JSON': 'Malformed', timeout: 'timed out' }[failure];
      await expect(simulatePaste(12345, clipboardSequence)).rejects.toThrow(error);
      expect(child.requests.map(({ type }) => type)).toEqual(['paste', 'commit']);
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(execFile).not.toHaveBeenCalled();
    }, 10_000);
  }

  test('preserves native input failure without retrying or restarting a healthy helper', async () => {
    const child = nextHelper((request, helper) => {
      if (request.type === 'paste') helper.reply(request, 'prepared');
      else helper.reply(request, 'failed', { error: 'SendInput failed' });
    });
    await expect(simulatePaste(12345, clipboardSequence)).rejects.toThrow('SendInput failed');
    await expect(simulatePaste(23456, clipboardSequence)).rejects.toThrow('SendInput failed');
    expect(child.kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(execFile).not.toHaveBeenCalled();
  });

  test.each([PasteAbortCode.TargetElevated, PasteAbortCode.InputBlocked])('a native abort %i is a refusal, not a broken helper', async (code) => {
    const child = nextHelper((request, helper) => {
      if (request.type === 'paste') helper.reply(request, 'prepared');
      else helper.reply(request, 'aborted', { code });
    });
    await expect(simulatePaste(12345, clipboardSequence)).rejects.toMatchObject({ code });
    expect(child.kill).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  test('counts clipboard formats through the ready paste helper', async () => {
    const replies = [{ formats: 0 }, { formats: -1 }];
    const child = nextHelper((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
      else helper.reply(request, request.type, replies.shift());
    });
    const helper = new PersistentPasteHelper();
    try {
      expect(await helper.clipboardFormatCount()).toBeNull();
      await helper.warmUp().catch(() => {});
      expect(await helper.clipboardFormatCount()).toBe(0);
      // Windows failed to count, which is not an empty clipboard.
      expect(await helper.clipboardFormatCount()).toBeNull();
      expect(child.requests.map(({ type }) => type)).toEqual(['ready', 'formats', 'formats']);
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      helper.shutdown();
    }
  });

  test('shutdown kills the helper, disallows fallback, and prevents a restart', async () => {
    const child = nextHelper(() => {});
    const helper = new PersistentPasteHelper();
    const pending = helper.paste(12345, clipboardSequence);
    helper.shutdown();
    await expect(pending).rejects.toMatchObject({ allowFallback: false });
    await expect(helper.foreground(KEYDOWN_TICK)).resolves.toEqual({ reason: 'helper_absent' });
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('records clipboard, settle, ownership and helper timings in order', async () => {
    const saved = process.env.MURMUR_PERF_TRACE;
    process.env.MURMUR_PERF_TRACE = '1';
    try {
      await readyPasteHelper();
      const traceId = perfTraceManager.startTrace()!.correlationId;
      perfTraceManager.mark(traceId, 'finalReceivedAt');
      await pasteText('Synthetic timing sample', {
        targetWindowHandle: 12345,
        restoreClipboard: false, perfTraceId: traceId,
      });
      const { main } = perfTraceManager.getRecentTraces().find(trace => trace.correlationId === traceId)!;
      const times = [
        main.finalReceivedAt, main.clipboardCompletedAt, main.pasteSettleCompletedAt,
        main.pasteOwnershipCheckedAt, main.pasteHelperRequestSentAt, main.pasteHelperResponseAt,
      ];
      const finiteTimes = times.filter((time): time is number => typeof time === 'number' && Number.isFinite(time));
      expect(finiteTimes).toHaveLength(times.length);
      expect(finiteTimes).toEqual(finiteTimes.toSorted((a, b) => a - b));
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      perfTraceManager.clear();
      if (saved === undefined) delete process.env.MURMUR_PERF_TRACE;
      else process.env.MURMUR_PERF_TRACE = saved;
    }
  });

  test('before-quit cancels a running fallback and blocks another during the History flush', async () => {
    const source = ts.createSourceFile('main.ts', readFileSync(new URL('../src/main/windows/main.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
    const listener = source.statements.find(node => node.getText(source).startsWith("app.on('before-quit'"))!;
    const script = ts.transpileModule(listener.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const flush = Promise.withResolvers<void>();
    const quit = Promise.withResolvers<void>();
    let beforeQuit!: (event: { preventDefault: () => void }) => void;
    const preventDefault = mock(() => {});
    runInNewContext(script, {
      app: { on: (_: string, handler: typeof beforeQuit) => { beforeQuit = handler; }, quit: quit.resolve },
      suspendClipboardPaste, resumeClipboardPaste,
      mainWindowForQuit: {
        isDestroyed: () => false, webContents: { isDestroyed: () => false, executeJavaScript: () => flush.promise },
      },
      isQuitting: false, quitFlushPending: false, QUIT_FLUSH_TIMEOUT_MS: 10_000,
      setTimeout, clearTimeout,
    });
    nextHelper((_request, child) => child.crash());
    const started = Promise.withResolvers<void>();
    const kill = mock(() => {});
    execFile.mockImplementationOnce((_command, _args, options, callback) => {
      const signal = typeof options === 'object' ? options.signal : undefined;
      if (!signal) throw new Error('Missing fallback shutdown signal');
      signal.addEventListener('abort', () => {
        kill();
        callback?.(new Error('Fallback aborted'));
      }, { once: true });
      started.resolve();
      return { kill };
    });

    try {
      const paste = simulatePaste(12345, clipboardSequence);
      await Promise.race([started.promise, paste.then(() => { throw new Error('Fallback did not start'); })]);
      beforeQuit({ preventDefault });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledTimes(1);
      await paste;
      await simulatePaste(12345, clipboardSequence);
      expect(execFile).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledTimes(1);
      flush.resolve();
      await quit.promise;
    } finally {
      flush.resolve();
      resumeClipboardPaste();
    }
  });
});

describe('resolvePasteHelperPath', () => {
  test('prefers packaged resourcesPath when paste-helper.exe exists there and falls back to dev build path', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, resolve } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'eve-resources-'));
    const descriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    try {
      const packagedExe = join(dir, 'paste-helper.exe');
      writeFileSync(packagedExe, '');
      Object.defineProperty(process, 'resourcesPath', { configurable: true, value: dir });
      expect(resolvePasteHelperPath()).toBe(packagedExe);

      rmSync(packagedExe);
      expect(resolvePasteHelperPath()).toBe(resolve(import.meta.dir, '../resources/generated/paste-helper.exe'));
    } finally {
      if (descriptor) Object.defineProperty(process, 'resourcesPath', descriptor);
      else Reflect.deleteProperty(process, 'resourcesPath');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('logs loudly when paste-helper.exe is missing (ENOENT) on persistent or one-shot launch', async () => {
    const writes = spyOn(process.stderr, 'write').mockImplementation(() => true);
    const helper = new PersistentPasteHelper();
    try {
      spawn.mockImplementation(() => {
        const child = new FakePasteHelper(() => {});
        queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
        return child;
      });
      await expect(helper.warmUp()).rejects.toThrow();

      execFile.mockImplementationOnce((_command, _args, _options, callback) => {
        callback?.(Object.assign(new Error('execFile ENOENT'), { code: 'ENOENT' }));
        return { kill: mock(() => {}) };
      });
      await expect(simulatePaste(12345, clipboardSequence)).rejects.toMatchObject({ code: 'ENOENT' });

      const logOutput = writes.mock.calls.map(([line]) => String(line)).join('');
      expect(logOutput).toContain('Paste helper executable unavailable');
      expect(logOutput).toContain('code="ENOENT"');
      expect(logOutput).toContain('Paste helper executable unavailable for fallback paste');
    } finally {
      helper.shutdown();
      spawn.mockImplementation(() => { throw new Error('Simulated paste helper unavailable'); });
      execFile.mockImplementation(execFileStub);
      writes.mockRestore();
    }
  });
});

describe('busy, empty and admin clipboards (#258, #263)', () => {
  beforeEach(() => {
    Object.defineProperty(pasteHelper, 'pasteWarmup', { configurable: true, value: undefined });
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'previous' })], 'previous');
    clipboardWrites = [];
    clipboardReadText.mockReset();
    clipboardReadText.mockImplementation(async () => clipboardText);
    clipboardRead.mockReset();
    clipboardRead.mockImplementation(async () => {
      if (clipboardItems.length > 0) return clipboardItems;
      return [new MockClipboardItem(Object.fromEntries(clipboardFormats.map(format => [format, clipboardText])))];
    });
    clipboardWriteText.mockReset();
    clipboardWriteText.mockImplementation(async (text: string) => {
      clipboardText = text;
      clipboardFormats = ['text/plain'];
      clipboardItems = [new MockClipboardItem({ 'text/plain': text })];
      clipboardWrites.push(text);
    });
    clipboardClear.mockClear();
    clipboardWrite.mockClear();
    execFile.mockClear();
    execFile.mockImplementation(execFileStub);
  });

  afterEach(() => {
    Reflect.deleteProperty(pasteHelper, 'pasteWarmup');
  });

  // Another app holds the clipboard during these read calls (1-based). Chromium
  // then lists the standard formats but reads their data as empty.
  function busyClipboardReads(...calls: number[]) {
    busyClipboardReadsOf(calls, calls);
  }

  // The lock can also cover only the text read or only the format reads.
  function busyClipboardReadsOf(formatCalls: readonly number[], textCalls: readonly number[]) {
    let reads = 0;
    let textReads = 0;
    const read = clipboardRead.getMockImplementation()!;
    const readText = clipboardReadText.getMockImplementation()!;
    clipboardRead.mockImplementation(async () => formatCalls.includes(++reads)
      ? [new MockClipboardItem(Object.fromEntries(clipboardFormats.map(format => [format, ''])))] : read());
    clipboardReadText.mockImplementation(async () => textCalls.includes(++textReads) ? '' : readText());
  }

  // The restore starts 750 ms after the paste; blocked reads add up to 100 ms of retries.
  const settleRestore = () => Bun.sleep(1200);
  const keep = { restoreClipboard: true, targetWindowHandle: 12345 } as const;
  const leave = { restoreClipboard: false, targetWindowHandle: 12345 } as const;

  test('a never-used clipboard whose read rejects pastes once and restores to empty (#263)', async () => {
    setSyntheticClipboard([], '');
    clipboardFormats = [];
    clipboardRead.mockRejectedValueOnce(new Error('Synthetic read of a clipboard with no formats'));
    formatCount.mockResolvedValue(0);
    sequenceRead.mockResolvedValueOnce(0).mockResolvedValue(clipboardSequence);

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'pasted' });
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
    await settleRestore();
    expect(clipboardClear).toHaveBeenCalledTimes(1);
    expect(clipboardText).toBe('');
    expect(clipboardFormats).toEqual([]);
  });

  test.each([1, null])('a clipboard whose read rejects while it reports %p formats still fails closed', async (formats) => {
    clipboardRead.mockRejectedValueOnce(new Error('Synthetic unreadable clipboard'));
    formatCount.mockResolvedValue(formats);

    expect(await pasteText('Synthetic dictation', keep))
      .toEqual({ kind: 'failed', clipboardWrite: 'not_attempted', dispatch: 'not_attempted' });
    expect(clipboardWrites).toEqual([]);
    expect(execFile).not.toHaveBeenCalled();
  });

  test('a baseline read blocked once by another app is read again, so the restore brings back the real copy', async () => {
    busyClipboardReads(1);

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'pasted' });
    await settleRestore();
    expect(clipboardWrites).toEqual(['Synthetic dictation', 'previous']);
    expect(clipboardText).toBe('previous');
  });

  test('a blocked baseline read of an image is read again, so the restore brings back the image', async () => {
    const image = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    setSyntheticClipboard([new MockClipboardItem({ 'image/png': image })], '');
    busyClipboardReadsOf([1], []);

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'pasted' });
    await settleRestore();
    const restored = await clipboardItems[0]?.getType('image/png');
    expect(restored instanceof Blob ? [...new Uint8Array(await restored.arrayBuffer())] : null).toEqual([137, 80, 78, 71]);
  });

  test('a read-back whose text read alone is blocked is read again and pastes once', async () => {
    busyClipboardReadsOf([], [1]);

    expect(await pasteText('Synthetic dictation', leave)).toEqual({ kind: 'pasted' });
    expect(nativeWrite).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  test('a baseline read that stays blocked skips the paste without touching the clipboard', async () => {
    busyClipboardReads(1, 2, 3, 4, 5);
    const pastePreDispatch = spyOn(perfTraceManager, 'pastePreDispatch');
    try {
      expect(await pasteText('Synthetic dictation', { ...keep, perfTraceId: 'synthetic-busy-baseline' }))
        .toEqual({ kind: 'failed', clipboardWrite: 'not_attempted', dispatch: 'not_attempted' });
      expect(pastePreDispatch).toHaveBeenCalledWith('synthetic-busy-baseline', 'clipboard_baseline_read_failed');
    } finally {
      pastePreDispatch.mockRestore();
    }
    expect(clipboardWrites).toEqual([]);
    expect(clipboardText).toBe('previous');
  });

  test.each([
    ['keep-clipboard', keep],
    ['leave-text', leave],
  ] as const)('a clipboard that stays locked during native write in %s mode skips safely without writing', async (_case, options) => {
    nativeWrite.mockResolvedValueOnce({ kind: 'busy' });

    expect(await pasteText('Synthetic dictation', options)).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    expect(nativeWrite).toHaveBeenCalledTimes(1);
    expect(clipboardWrites).toEqual([]);
    expect(execFile).not.toHaveBeenCalled();
    await settleRestore();
    expect(clipboardText).toBe('previous');
  });

  // Really empty data reads the same as a held clipboard, so it fails closed.
  // This is rare and loses nothing: the dictation is in History.
  test.each([
    ['an empty string', { 'text/plain': '' }],
    ['a zero-length marker format', { 'text/plain': 'previous', 'application/x-synthetic-marker': '' }],
    ['a failed delayed render', { 'text/plain': 'previous', 'image/png': '' }],
  ] as const)('a clipboard that reads as %s is never pasted over or cleared', async (_case, record) => {
    setSyntheticClipboard([new MockClipboardItem(record)], record['text/plain']);

    expect(await pasteText('Synthetic dictation', keep))
      .toEqual({ kind: 'failed', clipboardWrite: 'not_attempted', dispatch: 'not_attempted' });
    expect(clipboardWrites).toEqual([]);
    expect(clipboardClear).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
    expect(clipboardFormats).toEqual(Object.keys(record).sort());
  });

  // Review P3: a held clipboard with only custom formats reads as empty.
  test('a held clipboard with only custom formats is never taken for an empty one', async () => {
    setSyntheticClipboard([new MockClipboardItem({ 'application/x-synthetic-custom': 'payload' })], '');
    clipboardRead.mockImplementation(async () => [new MockClipboardItem({})]);

    expect(await pasteText('Synthetic dictation', keep))
      .toEqual({ kind: 'failed', clipboardWrite: 'not_attempted', dispatch: 'not_attempted' });
    expect(clipboardWrites).toEqual([]);
    expect(clipboardClear).not.toHaveBeenCalled();
  });

  test('a held custom-only clipboard read again after the lock ends is restored with its format', async () => {
    setSyntheticClipboard([new MockClipboardItem({ 'application/x-synthetic-custom': 'payload' })], '');
    const read = clipboardRead.getMockImplementation()!;
    clipboardRead.mockImplementationOnce(async () => [new MockClipboardItem({})]);
    clipboardRead.mockImplementation(read);

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'pasted' });
    await settleRestore();
    expect(clipboardFormats).toEqual(['application/x-synthetic-custom']);
    expect(clipboardClear).not.toHaveBeenCalled();
  });

  test('a native compare-and-write that sees a newer sequence skips the paste and leaves the clipboard alone', async () => {
    nativeWrite.mockResolvedValueOnce({ kind: 'changed' });

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    expect(nativeWrite).toHaveBeenCalledTimes(1);
    expect(execFile).not.toHaveBeenCalled();
    expect(clipboardText).toBe('previous');
  });

  test('a different copy after the write is never overwritten by a retry', async () => {
    nativeWrite.mockImplementationOnce(async () => {
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Newer synthetic copy' })], 'Newer synthetic copy');
      return { kind: 'written', sequence: 78 };
    });
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValue(79);

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    expect(nativeWrite).toHaveBeenCalledTimes(1);
    expect(sequenceRead).toHaveBeenCalledTimes(2);
    await settleRestore();
    expect(clipboardText).toBe('Newer synthetic copy');
  });

  test.each([
    ['keep-clipboard read-back', keep, 2],
    ['leave-text read-back', leave, 1],
    ['ownership check', keep, 3],
    ['authorization', keep, 4],
  ] as const)('a %s blocked once by another app is read again and pastes once', async (_case, options, call) => {
    busyClipboardReads(call);

    expect(await pasteText('Synthetic dictation', options)).toEqual({ kind: 'pasted' });
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
    await settleRestore();
    expect(clipboardText).toBe(options.restoreClipboard ? 'previous' : 'Synthetic dictation');
  });

  // Without a read-back there is no proof the clipboard holds Eve's write.
  test('a read-back that stays blocked means no restore, so the dictation stays', async () => {
    busyClipboardReads(2, 3, 4, 5, 6);
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValueOnce(77).mockResolvedValue(78);

    expect(await pasteText('Synthetic dictation', keep))
      .toEqual({ kind: 'failed', clipboardWrite: 'written', dispatch: 'not_attempted' });
    expect(execFile).not.toHaveBeenCalled();
    await settleRestore();
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
    expect(clipboardText).toBe('Synthetic dictation');
  });

  test('a dropped write whose read-back stays blocked restores nothing', async () => {
    clipboardWriteText.mockImplementationOnce(async () => {});
    busyClipboardReads(2, 3, 4, 5, 6);

    expect(await pasteText('Synthetic dictation', keep))
      .toEqual({ kind: 'failed', clipboardWrite: 'written', dispatch: 'not_attempted' });
    await settleRestore();
    expect(clipboardWriteText).toHaveBeenCalledTimes(1);
    expect(clipboardWrite).not.toHaveBeenCalled();
    // Nothing landed, so no restore was armed to read the clipboard again.
    expect(clipboardRead).toHaveBeenCalledTimes(6);
  });

  // Review P1 (both reviewers): a blocked read-back while another app's copy
  // moves the sequence must not let the restore replace that copy.
  test.each([
    ['dropped Eve\'s write', true],
    ['landed after Eve\'s write', false],
  ] as const)('a copy that %s during a blocked read-back is never replaced by the restore', async (_case, dropWrite) => {
    clipboardWriteText.mockImplementationOnce(async (text: string) => {
      if (!dropWrite) clipboardWrites.push(text);
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'App copy during busy read' })], 'App copy during busy read');
    });
    busyClipboardReads(2, 3, 4, 5, 6);
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValueOnce(77).mockResolvedValue(79);

    expect(await pasteText('Synthetic dictation', keep))
      .toEqual({ kind: 'failed', clipboardWrite: 'written', dispatch: 'not_attempted' });
    await settleRestore();
    expect(clipboardText).toBe('App copy during busy read');
    expect(clipboardWriteText).toHaveBeenCalledTimes(1);
  });

  test('a rich copy with the dictation\'s text, made during a blocked read-back, is never replaced', async () => {
    clipboardWriteText.mockImplementationOnce(async (text: string) => {
      clipboardWrites.push(text);
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': text, 'text/html': `<b>${text}</b>` })], text);
    });
    busyClipboardReads(2, 3, 4, 5, 6);
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValueOnce(77).mockResolvedValue(79);

    await pasteText('Synthetic dictation', keep);
    await settleRestore();
    expect(clipboardFormats).toEqual(['text/html', 'text/plain']);
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
  });

  // CodeRabbit: a copy that lands while the read-back retries is never taken for Eve's.
  test.each([
    ['a rich copy with the same text', { 'text/plain': 'Synthetic dictation', 'text/html': '<b>Synthetic dictation</b>' }],
    ['an identical plain copy', { 'text/plain': 'Synthetic dictation' }],
  ] as const)('%s made while the read-back retries is never taken for Eve\'s write and survives', async (_case, record) => {
    const read = clipboardRead.getMockImplementation()!;
    let reads = 0;
    clipboardRead.mockImplementation(async () => {
      if (++reads !== 2) return read();
      // The read-back is blocked once; the other app copies before the retry.
      sequenceRead.mockResolvedValue(79);
      setSyntheticClipboard([new MockClipboardItem(record)], record['text/plain']);
      return [new MockClipboardItem({ 'text/plain': '' })];
    });
    nativeWrite.mockImplementationOnce(async (text: string | null) => {
      if (text !== null) await clipboardWriteText(text);
      return { kind: 'written', sequence: 78 };
    });
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValue(78);

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    expect(execFile).not.toHaveBeenCalled();
    await settleRestore();
    expect(clipboardFormats).toEqual(Object.keys(record).sort());
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
  });

  test('a rich copy that landed before the read-back began is never taken for Eve\'s write', async () => {
    clipboardWriteText.mockImplementationOnce(async (text: string) => {
      clipboardWrites.push(text);
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': text, 'text/html': `<b>${text}</b>` })], text);
    });
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValue(79);

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    await settleRestore();
    expect(clipboardFormats).toEqual(['text/html', 'text/plain']);
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
  });

  test('the next dictation after a blocked read-back keeps the other app\'s copy as its baseline', async () => {
    let writeCall = 0;
    nativeWrite.mockImplementation(async (text: string | null) => {
      if (++writeCall === 1) {
        if (text !== null) clipboardWrites.push(text);
        setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'App copy during busy read' })], 'App copy during busy read');
        return { kind: 'written', sequence: 78 };
      }
      if (text === null) clipboardClear();
      else await clipboardWriteText(text);
      return { kind: 'written', sequence: 80 };
    });
    busyClipboardReads(2, 3, 4, 5, 6);
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValueOnce(79).mockResolvedValue(80);

    await pasteText('First dictation', keep);
    expect(await pasteText('Second dictation', keep)).toEqual({ kind: 'pasted' });
    await settleRestore();
    expect(clipboardText).toBe('App copy during busy read');
  });

  test('an empty-looking read is never taken for an empty clipboard while the format count is unknown', async () => {
    setSyntheticClipboard([new MockClipboardItem({ 'application/x-synthetic-custom': 'payload' })], '');
    clipboardRead.mockImplementation(async () => [new MockClipboardItem({})]);
    formatCount.mockResolvedValue(null);

    expect(await pasteText('Synthetic dictation', keep))
      .toEqual({ kind: 'failed', clipboardWrite: 'not_attempted', dispatch: 'not_attempted' });
    expect(clipboardWrites).toEqual([]);
  });

  test('an unread dictation stays on the clipboard when the restore cannot read it either', async () => {
    busyClipboardReads(2, 3, 4, 5, 6, 7, 8, 9, 10, 11);
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValueOnce(77).mockResolvedValue(78);

    await pasteText('Synthetic dictation', keep);
    await settleRestore();
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
    expect(clipboardText).toBe('Synthetic dictation');
  });

  test('a read-back that fails for a reason other than a busy clipboard arms no restore', async () => {
    const read = clipboardRead.getMockImplementation()!;
    let reads = 0;
    clipboardRead.mockImplementation(async () => ++reads === 2 ? [{
      types: ['text/plain'], getType: async () => { throw new Error('Synthetic unreadable format'); },
    } as unknown as MockClipboardItem] : read());
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValueOnce(77).mockResolvedValue(78);

    expect(await pasteText('Synthetic dictation', keep))
      .toEqual({ kind: 'failed', clipboardWrite: 'written', dispatch: 'not_attempted' });
    await settleRestore();
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
  });

  test('a copy made before native compare-and-write acquires the lock is never overwritten', async () => {
    let currentSequence = 77;
    sequenceRead.mockImplementation(async () => currentSequence);
    nativeWrite.mockImplementationOnce(async (text: string | null, expectedSequence?: number) => {
      currentSequence = 79;
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'User copy' })], 'User copy');
      if (expectedSequence !== undefined && expectedSequence !== currentSequence) {
        return { kind: 'changed' };
      }
      if (text !== null) await clipboardWriteText(text);
      return { kind: 'written', sequence: 80 };
    });

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    expect(nativeWrite).toHaveBeenCalledTimes(1);
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
    await settleRestore();
    expect(clipboardText).toBe('User copy');
  });

  test('a dictation after an unread one starts from the clipboard it finds, never an unverified baseline', async () => {
    busyClipboardReads(2, 3, 4, 5, 6);
    let writeCall = 0;
    nativeWrite.mockImplementation(async (text: string | null) => {
      if (text === null) clipboardClear();
      else await clipboardWriteText(text);
      return { kind: 'written', sequence: ++writeCall === 1 ? 78 : 80 };
    });
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValueOnce(78).mockResolvedValue(80);

    await pasteText('First dictation', keep);
    expect(await pasteText('Second dictation', keep)).toEqual({ kind: 'pasted' });
    await settleRestore();
    expect(clipboardWrites).toEqual(['First dictation', 'Second dictation', 'First dictation']);
  });

  test('after an unknown post-write sequence the next dictation restores the user’s new copy', async () => {
    let writeCall = 0;
    nativeWrite.mockImplementation(async (text: string | null) => {
      if (text === null) clipboardClear();
      else await clipboardWriteText(text);
      return { kind: 'written', sequence: ++writeCall === 1 ? 78 : 79 };
    });
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValueOnce(null).mockResolvedValueOnce(78).mockResolvedValue(79);
    expect(await pasteText('First dictation', keep)).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_sequence_unavailable', copied: false });
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'User copy' })], 'User copy');

    expect(await pasteText('Second dictation', keep)).toEqual({ kind: 'pasted' });
    await settleRestore();
    expect(clipboardText).toBe('User copy');
    expect(clipboardWrites).toEqual(['First dictation', 'Second dictation', 'User copy']);
  });

  test('a read-back that stays blocked restores nothing once another copy moves the sequence', async () => {
    busyClipboardReads(2, 3, 4, 5, 6);
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValueOnce(77).mockResolvedValueOnce(78).mockResolvedValue(79);

    await pasteText('Synthetic dictation', keep);
    await settleRestore();
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
  });

  test('a restore whose content read is blocked once still restores', async () => {
    busyClipboardReads(5);

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'pasted' });
    await settleRestore();
    expect(clipboardWrites).toEqual(['Synthetic dictation', 'previous']);
  });

  // CodeRabbit: an identical copy that lands while the restore's content read
  // retries matches the signature, but it moves the sequence.
  test('an identical copy made while the restore retries its content read is never replaced', async () => {
    const read = clipboardRead.getMockImplementation()!;
    let reads = 0;
    clipboardRead.mockImplementation(async () => {
      if (++reads !== 5) return read();
      sequenceRead.mockResolvedValue(79);
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic dictation' })], 'Synthetic dictation');
      return [new MockClipboardItem({ 'text/plain': '' })];
    });
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValueOnce(77).mockResolvedValue(78);

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'pasted' });
    await settleRestore();
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
  });

  // CodeRabbit: with a known sequence, if the native helper is unavailable for
  // the final compare-and-write, restore skips so any copy made after read-back survives.
  test('a different copy made after the restore\'s content read survives when the compare-and-write helper is unavailable', async () => {
    const read = clipboardRead.getMockImplementation()!;
    let reads = 0;
    clipboardRead.mockImplementation(async () => {
      const result = await read();
      if (++reads === 5) {
        setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Other synthetic copy' })], 'Other synthetic copy');
        nativeWrite.mockResolvedValueOnce({ kind: 'unavailable' });
      }
      return result;
    });
    nativeWrite.mockImplementationOnce(async (text: string | null) => {
      if (text !== null) await clipboardWriteText(text);
      return { kind: 'written', sequence: 78 };
    });
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValue(78);

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'pasted' });
    await settleRestore();
    expect(clipboardText).toBe('Other synthetic copy');
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
  });

  test('a clipboard held through the whole restore is never written, even with a matching sequence', async () => {
    busyClipboardReads(5, 6, 7, 8, 9);

    expect(await pasteText('Synthetic dictation', keep)).toEqual({ kind: 'pasted' });
    await settleRestore();
    expect(clipboardWrites).toEqual(['Synthetic dictation']);
    expect(clipboardWrite).not.toHaveBeenCalled();
    expect(clipboardClear).not.toHaveBeenCalled();
  });

  test('another app rewriting spoken line breaks as CRLF still pastes once and restores', async () => {
    nativeWrite.mockImplementationOnce(async (text: string | null) => {
      const rewritten = (text ?? '').replace(/\n/g, '\r\n');
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': rewritten })], rewritten);
      clipboardWrites.push(rewritten);
      return { kind: 'written', sequence: 78 };
    });
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValue(78);

    expect(await pasteText('First line\nSecond line', keep)).toEqual({ kind: 'pasted' });
    expect(nativeWrite).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledTimes(1);
    await settleRestore();
    expect(clipboardText).toBe('previous');
  });

  test('a changed line of text is still a different copy', async () => {
    clipboardWriteText.mockImplementationOnce(async () => {
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'First line\r\nOther line' })], 'First line\r\nOther line');
    });
    sequenceRead.mockResolvedValueOnce(77).mockResolvedValueOnce(77).mockResolvedValue(78);

    expect(await pasteText('First line\nSecond line', keep)).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    expect(execFile).not.toHaveBeenCalled();
  });

  const nativeExit = (code: number) => execFile.mockImplementationOnce(((_command: string, _args: string[], options: unknown, callback?: (error?: Error | null) => void) => {
    const done = typeof options === 'function' ? options as (error?: Error | null) => void : callback;
    done?.(Object.assign(new Error('Synthetic native abort'), { code }));
    return { kill: mock(() => {}) };
  }) as typeof execFileStub);

  test.each([
    ['keep-clipboard', keep, false, 'previous', 'admin_saved'],
    ['leave-text', leave, true, 'Synthetic dictation', 'admin_copied'],
  ] as const)('an admin window in %s mode is never typed into and says so', async (_case, options, copied, clipboardAfter, status) => {
    nativeExit(PasteAbortCode.TargetElevated);

    const delivery = await pasteText('Synthetic dictation', options);
    expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: 'target_elevated', copied });
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(recordingDelivery({ delivery, entryWithGroup: { id: 'synthetic', dateGroup: 'Today' } as never, historyFailed: false })).toBe(status);
    await settleRestore();
    expect(clipboardText).toBe(clipboardAfter);
  });

  test.each([
    ['keep-clipboard', keep, false, 'saved_not_pasted'],
    ['leave-text', leave, true, 'copied_not_pasted'],
  ] as const)('a window whose integrity cannot be read in %s mode is refused under its own reason', async (_case, options, copied, status) => {
    nativeExit(PasteAbortCode.TargetUnverified);

    const delivery = await pasteText('Synthetic dictation', options);
    expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: 'target_unverified', copied });
    expect(recordingDelivery({ delivery, entryWithGroup: { id: 'synthetic', dateGroup: 'Today' } as never, historyFailed: false })).toBe(status);
  });

  test('a send that Windows inserted no keys for reports not pasted, never Paste sent', async () => {
    nativeExit(PasteAbortCode.InputBlocked);

    const delivery = await pasteText('Synthetic dictation', keep);
    expect(delivery).toEqual({ kind: 'skipped_unsafe', reason: 'input_blocked', copied: false });
    expect(recordingDelivery({ delivery, entryWithGroup: { id: 'synthetic', dateGroup: 'Today' } as never, historyFailed: false })).toBe('saved_not_pasted');
    await settleRestore();
    expect(clipboardText).toBe('previous');
  });
});

describe('native compare-and-write closes sequence-check/write windows (#179)', () => {
  let children: FakePasteHelper[];
  let nextChild: number;
  let nativeSeq: number;

  function makeAtomicHelper(hooks?: {
    beforeWrite?: (request: HelperRequest) => void;
    afterWrite?: (request: HelperRequest) => void;
    failWrite?: (request: HelperRequest, helper: FakePasteHelper) => boolean;
    forceBusy?: boolean;
  }) {
    let preparedSeq = 0;
    const paste = new FakePasteHelper((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
      else if (request.type === 'sequence') helper.reply(request, 'sequence', { sequence: nativeSeq });
      else if (request.type === 'write-clipboard') {
        hooks?.beforeWrite?.(request);
        if (hooks?.forceBusy) {
          helper.reply(request, 'busy');
          return;
        }
        if (request.expectedSequence !== undefined && request.expectedSequence !== nativeSeq) {
          helper.reply(request, 'changed');
          return;
        }
        if (hooks?.failWrite?.(request, helper)) return;
        nativeSeq += 5;
        if (request.text === null) {
          setSyntheticClipboard([], '');
        } else if (typeof request.text === 'string') {
          setSyntheticClipboard([new MockClipboardItem({ 'text/plain': request.text })], request.text);
        }
        const writtenSeq = nativeSeq;
        hooks?.afterWrite?.(request);
        helper.reply(request, 'written', { sequence: writtenSeq });
      } else if (request.type === 'paste') {
        preparedSeq = request.clipboardSequence ?? 0;
        helper.reply(request, 'prepared');
      } else if (request.type === 'commit') {
        if (preparedSeq === nativeSeq) helper.reply(request, 'pasted');
        else helper.reply(request, 'aborted', { code: PasteAbortCode.ClipboardChanged });
      }
    });
    const snapshot = new FakePasteHelper();
    children.push(paste, snapshot);
    return paste;
  }

  beforeEach(() => {
    children = [];
    nextChild = 0;
    nativeSeq = 77;
    sequenceRead.mockRestore();
    nativeWrite.mockRestore();
    setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Baseline' })], 'Baseline');
    clipboardWrites = [];
    clipboardReadText.mockReset();
    clipboardReadText.mockImplementation(async () => clipboardText);
    clipboardRead.mockReset();
    clipboardRead.mockImplementation(async () => clipboardItems);
    clipboardWriteText.mockReset();
    clipboardWriteText.mockImplementation(async (text: string) => {
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': text })], text);
      clipboardWrites.push(text);
    });
    clipboardClear.mockClear();
    execFile.mockClear();
    spawn.mockClear();
    spawn.mockImplementation(() => {
      const child = children[nextChild++];
      if (!child) throw new Error('Simulated paste helper unavailable');
      return child;
    });
  });

  afterEach(() => {
    suspendClipboardPaste();
    pasteHelper.setAutoPaste(true);
    spawn.mockImplementation(() => { throw new Error('Simulated paste helper unavailable'); });
    resumeClipboardPaste();
    execFile.mockImplementation(execFileStub);
  });

  test('the hosted CommonJS fixture copies through the helper without Electron', async () => {
    const helper = makeAtomicHelper();
    const { build } = await import('esbuild');
    const fixture = join(import.meta.dir, 'fixtures', 'clipboard-native-hosted.cjs');
    const requireModule = createRequire(fixture);
    const done = Promise.withResolvers<number>();
    const output = mock((_message: string) => {});
    const bundleModule = { exports: {} };
    let bundlePath: string | undefined;
    const fakeProcess = {
      platform: 'win32',
      env: {
        GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted',
        EVE_HOSTED_CLIPBOARD_ROOT: join(tmpdir(), 'eve-hosted-clipboard-mocked'),
      },
      stdout: { write: output, on: () => {} }, stderr: { write: output, on: () => {} },
    };
    const electron = {
      app: { setPath: () => {}, whenReady: async () => {}, quit: () => done.resolve(0), exit: done.resolve },
      clipboard: { readText: clipboardReadText, read: clipboardRead }, ClipboardItem: MockClipboardItem,
    };
    const requireMock = (id: string) => {
      if (id === 'electron') return electron;
      if (id === 'child_process') return { spawn, execFile };
      if (id === 'node:fs') return { ...requireModule(id), mkdirSync: () => {} };
      if (id === bundlePath) return bundleModule.exports;
      if (id === 'esbuild') return { build: async (options: Parameters<typeof build>[0]) => {
        bundlePath = options.outfile;
        const bundled = await build({ ...options, write: false, logLevel: 'silent' });
        runInNewContext(bundled.outputFiles![0]!.text, {
          require: requireMock, module: bundleModule, process: fakeProcess,
          AbortController, AbortSignal, Buffer, performance, setTimeout, clearTimeout,
        });
      } };
      return requireModule(id);
    };
    runInNewContext(readFileSync(fixture, 'utf8'), {
      require: requireMock, process: fakeProcess, __dirname: join(import.meta.dir, 'fixtures'),
    });

    expect(await done.promise, output.mock.calls.flat().join('')).toBe(0);
    expect(output).toHaveBeenCalledWith('HOSTED_CLIPBOARD_PROOF=passed\n');
    expect(spawn.mock.calls[0]?.slice(0, 2)).toEqual([
      resolve(import.meta.dir, '../resources/generated/paste-helper.exe'), ['paste'],
    ]);
    expect(helper.requests.filter(request => request.type === 'write-clipboard')).toHaveLength(2);
  });

  test('baseline window: user copy landing between baseline read and dictation write is preserved without Electron writeText', async () => {
    const paste = makeAtomicHelper({
      beforeWrite: () => {
        // User copies right after baseline read finishes, just before OpenClipboard acquires the lock.
        nativeSeq += 5;
        setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'User copy in baseline window' })], 'User copy in baseline window');
      },
    });
    await pasteHelper.warmUp();

    const outcome = await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: true });
    expect(outcome).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    expect(clipboardText).toBe('User copy in baseline window');
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(paste.requests.find(r => r.type === 'write-clipboard')).toMatchObject({
      text: 'Synthetic dictation',
      expectedSequence: 77,
    });
    expect(paste.requests.filter(r => r.type === 'commit')).toHaveLength(0);
    expect(execFile).not.toHaveBeenCalled();
  });

  test.each(['rollback restored text', 'rollback left empty', 'newer clear', 'unverified owner'] as const)(
    'restores a pending baseline only while Eve owns the failed write (%s)', async (scenario) => {
      const emptied = scenario !== 'rollback restored text';
      const helper = makeAtomicHelper({
        beforeWrite: request => {
          // A clear by another app looks identical, but moves the sequence.
          if (request.text === 'Baseline' && scenario === 'newer clear') nativeSeq++;
        },
        failWrite: (request, paste) => {
          if (request.text !== 'Second dictation') return false;
          nativeSeq += emptied ? 1 : 5;
          if (emptied) setSyntheticClipboard([], '');
          paste.reply(request, 'failed', {
            error: 'Synthetic SetClipboardData failure',
            emptied,
            sequence: scenario === 'unverified owner' ? undefined : nativeSeq,
          });
          return true;
        },
      });
      await pasteHelper.warmUp();
      const options = { targetWindowHandle: 12345, restoreClipboard: true };
      expect(await pasteText('First dictation', options)).toEqual({ kind: 'pasted' });
      if (emptied) {
        clipboardRead.mockImplementation(async () => {
          if (!clipboardFormats.length) throw new Error('Windows reports an empty clipboard');
          return clipboardItems;
        });
      }
      const save = mock(() => {});
      const result = await processFinalTranscription({
        frame: 'text', type: 'final', text: 'Second dictation',
        confidence: 1, audio_duration: 1, transcription_time: 0.5,
      }, { ...DEFAULT_SETTINGS, delivery: 'paste_keep_clipboard', appendPeriod: false }, { save }, 'quick', 12345);
      expect(result.delivery).toEqual({ kind: 'failed', clipboardWrite: 'uncertain', dispatch: 'not_attempted' });
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ text: 'Second dictation' }));
      await Bun.sleep(900);

      const shouldRestore = scenario === 'rollback restored text' || scenario === 'rollback left empty';
      expect(clipboardText).toBe(shouldRestore ? 'Baseline' : '');
      const restoreRequest = helper.requests.find(request => request.type === 'write-clipboard' && request.text === 'Baseline');
      if (scenario === 'unverified owner') expect(restoreRequest).toBeUndefined();
      else expect(restoreRequest?.expectedSequence).toBe(emptied ? 83 : 87);
      expect(helper.requests.filter(request => request.type === 'commit')).toHaveLength(1);
      expect(execFile).not.toHaveBeenCalled();
    },
  );

  test('post-write ownership window: identical-text user copy landing right after CloseClipboard is never treated as owned or restored over', async () => {
    const paste = makeAtomicHelper({
      afterWrite: (request) => {
        if (request.text === 'Synthetic dictation') {
          // Immediately after CloseClipboard, user copies the exact same plain text.
          nativeSeq += 5;
          setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic dictation' })], 'Synthetic dictation');
        }
      },
    });
    await pasteHelper.warmUp();

    const outcome = await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: true });
    expect(outcome).toEqual({ kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(paste.requests.filter(r => r.type === 'commit')).toHaveLength(0);
    await Bun.sleep(900);
    // User's identical-text copy must NOT be overwritten with 'Baseline'.
    expect(clipboardText).toBe('Synthetic dictation');
  });

  test.each([
    ['plain text', [new MockClipboardItem({ 'text/plain': 'Baseline' })], 'Baseline', 'Baseline'],
    ['empty clipboard', [], '', null],
  ] as const)('restore window (%s): user copy landing after restore read-back is preserved by atomic compare-and-write', async (_kind, initialItems, initialText, expectedRestoreText) => {
    setSyntheticClipboard([...initialItems], initialText);
    if (initialItems.length === 0) clipboardFormats = [];
    let writeCount = 0;
    const paste = makeAtomicHelper({
      beforeWrite: () => {
        if (++writeCount === 2) {
          // User copies right after restore's readSettledSnapshot, just before OpenClipboard.
          nativeSeq += 5;
          setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'User copy in restore window' })], 'User copy in restore window');
        }
      },
    });
    await pasteHelper.warmUp();

    expect(await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: true })).toEqual({ kind: 'pasted' });
    await Bun.sleep(900);
    expect(clipboardText).toBe('User copy in restore window');
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(clipboardClear).not.toHaveBeenCalled();
    const restoreReq = paste.requests.filter(r => r.type === 'write-clipboard')[1];
    expect(restoreReq).toMatchObject({ text: expectedRestoreText, expectedSequence: 82 });
  });

  test('copyToClipboard window: uses native write when helper is ready and detects identical-text copy right after CloseClipboard', async () => {
    const paste = makeAtomicHelper({
      afterWrite: () => {
        nativeSeq += 5;
        setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'Synthetic copy' })], 'Synthetic copy');
      },
    });
    await pasteHelper.warmUp();

    expect(await copyToClipboard('Synthetic copy')).toEqual({ kind: 'failed' });
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(paste.requests.map(r => r.type)).toEqual(['ready', 'sequence', 'write-clipboard', 'sequence']);
  });

  test.each(['copy_only', 'paste_leave_text'] as const)('%s preserves a user copy made before the helper acquires the lock', async (delivery) => {
    const paste = makeAtomicHelper({
      beforeWrite: () => {
        nativeSeq += 5;
        setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'New user copy' })], 'New user copy');
      },
    });
    if (delivery === 'copy_only') pasteHelper.setAutoPaste(false);
    else await pasteHelper.warmUp();

    const save = mock(() => {});
    const result = await processFinalTranscription({
      frame: 'text', type: 'final', text: 'Synthetic dictation',
      confidence: 1, audio_duration: 1, transcription_time: 0.5,
    }, { ...DEFAULT_SETTINGS, delivery, appendPeriod: false }, { save }, 'quick', 12345);
    expect(result.delivery).toEqual(delivery === 'copy_only'
      ? { kind: 'copy_skipped' }
      : { kind: 'skipped_unsafe', reason: 'clipboard_changed', copied: false });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ text: 'Synthetic dictation' }));
    expect(clipboardText).toBe('New user copy');
    expect(paste.requests.map(r => r.type)).toEqual(['ready', 'sequence', 'write-clipboard']);
    expect(paste.requests.at(-1)?.expectedSequence).toBe(77);
    if (delivery === 'copy_only') {
      expect(pasteHelper.readiness()).toBe('off');
      expect(spawn).toHaveBeenCalledTimes(1);
    }
  });

  test('copy-only still copies using the native helper when auto-paste is off', async () => {
    const paste = makeAtomicHelper();
    pasteHelper.setAutoPaste(false);

    expect(await copyToClipboard('Copy-only dictation')).toEqual({ kind: 'copied' });
    expect(clipboardText).toBe('Copy-only dictation');
    expect(paste.requests.map(r => r.type)).toEqual(['ready', 'sequence', 'write-clipboard', 'sequence']);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('copyToClipboard reports failure when native clipboard stays locked', async () => {
    makeAtomicHelper({ forceBusy: true });
    await pasteHelper.warmUp();

    expect(await copyToClipboard('Locked copy')).toEqual({ kind: 'failed' });
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(clipboardText).toBe('Baseline');
  });

  test('copy-only skips the write if its helper is lost after sampling and a newer copy lands', async () => {
    makeAtomicHelper();
    pasteHelper.setAutoPaste(false);
    const write = spyOn(pasteHelper, 'writeClipboardText').mockImplementationOnce(async () => {
      nativeSeq += 5;
      setSyntheticClipboard([new MockClipboardItem({ 'text/plain': 'New user copy' })], 'New user copy');
      return { kind: 'unavailable' };
    });
    try {
      expect(await copyToClipboard('Synthetic dictation')).toEqual({ kind: 'copy_skipped' });
      expect(write).toHaveBeenCalledWith('Synthetic dictation', 77, Infinity);
      expect(clipboardWriteText).not.toHaveBeenCalled();
      expect(clipboardText).toBe('New user copy');
    } finally {
      write.mockRestore();
    }
  });

  test('SetClipboardData failure after EmptyClipboard reports an honest uncertain write failure', async () => {
    const paste = new FakePasteHelper((request, helper) => {
      if (request.type === 'ready') helper.reply(request, 'ready');
      else if (request.type === 'sequence') helper.reply(request, 'sequence', { sequence: nativeSeq });
      else if (request.type === 'write-clipboard') {
        setSyntheticClipboard([], '');
        helper.reply(request, 'failed', { error: 'SetClipboardData failed after EmptyClipboard.', emptied: true });
      }
    });
    children.push(paste, new FakePasteHelper());
    await pasteHelper.warmUp();

    const outcome = await pasteText('Synthetic dictation', { targetWindowHandle: 12345, restoreClipboard: true });
    expect(outcome).toEqual({ kind: 'failed', clipboardWrite: 'uncertain', dispatch: 'not_attempted' });
    expect(execFile).not.toHaveBeenCalled();
  });
});
