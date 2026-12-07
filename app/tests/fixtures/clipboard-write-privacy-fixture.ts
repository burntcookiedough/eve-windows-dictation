// Run with `bun test`, which applies the child_process mock. `bun run` does not.
import { expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { LogEntry } from '../../src/main/lib/logger.js';

const dictation = 'EVE_SYNTHETIC_DICTATION_7a1e';
const baseline = 'EVE_SYNTHETIC_BASELINE_3bd8';
const helperText = 'EVE_SYNTHETIC_HELPER_ERROR_55c0';

class FixtureClipboardItem {
  readonly types = ['text/plain'];
  constructor(private readonly payloads: Record<string, Blob>) {}
  async getType(type: string) { return this.payloads[type]!; }
}

mock.module('electron', () => ({
  ClipboardItem: FixtureClipboardItem,
  clipboard: {
    readText: async () => baseline,
    read: async () => [new FixtureClipboardItem({ 'text/plain': new Blob([baseline], { type: 'text/plain' }) })],
    writeText: async () => {},
  },
}));

type HelperRequest = { id: number; type: string; text?: string | null };

class HelperChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly kill = () => true;
  constructor() {
    super();
    this.stdin.on('data', chunk => {
      for (const line of String(chunk).trim().split('\n')) answerRequest(JSON.parse(line), this);
    });
  }
  reply(id: number, type: string, data: Record<string, unknown> = {}) {
    this.stdout.write(JSON.stringify({ id, type, ...data }) + '\n');
  }
}

let started = 0;
const spawn = mock(() => {
  started++;
  return new HelperChild();
});
mock.module('child_process', () => ({ execFile: mock(() => {}), spawn }));

// Every way the paste helper can answer a clipboard write.
const writeAnswers: Record<string, (id: number, child: HelperChild) => void> = {
  written: (id, child) => child.reply(id, 'written', { sequence: 7 }),
  unproven: (id, child) => child.reply(id, 'written', { sequence: null }),
  changed: (id, child) => child.reply(id, 'changed', { sequence: 7 }),
  busy: (id, child) => child.reply(id, 'busy'),
  refused: (id, child) => child.reply(id, 'failed', { emptied: false, sequence: null, error: helperText }),
  emptied: (id, child) => child.reply(id, 'failed', { emptied: true, sequence: 7, error: helperText }),
  malformed: (id, child) => child.reply(id, helperText, { text: dictation }),
  unreadable: (_id, child) => child.stdout.write(`${helperText} ${dictation}\n`),
  crashed: (_id, child) => {
    child.stderr.write(helperText);
    child.emit('error', Object.assign(new Error(helperText), { code: helperText }));
  },
};

const sent: Array<string | null | undefined> = [];
let answers: string[] = [];
function answerRequest(request: HelperRequest, child: HelperChild) {
  if (request.type === 'ready') child.reply(request.id, 'ready');
  if (request.type === 'sequence') child.reply(request.id, 'sequence', { sequence: 7 });
  if (request.type === 'paste') child.reply(request.id, 'prepared');
  if (request.type === 'commit') child.reply(request.id, 'pasted');
  if (request.type === 'write') {
    sent.push(request.text);
    writeAnswers[answers.shift() ?? 'written']!(request.id, child);
  }
}

const { addTransport } = await import('../../src/main/lib/logger.js');
const entries: LogEntry[] = [];
addTransport(entry => entries.push(entry));
const { copyToClipboard, pasteText } = await import('../../src/main/services/clipboard.js');
const { pasteHelper } = await import('../../src/main/services/paste-helper.js');

test('dictation and clipboard text reach the helper and nothing else', async () => {
  const output: string[] = [];
  const capture = (chunk: string | Uint8Array) => {
    output.push(String(chunk));
    return true;
  };
  const writes = [spyOn(process.stdout, 'write'), spyOn(process.stderr, 'write')];
  for (const write of writes) write.mockImplementation(capture as typeof process.stdout.write);
  const results: unknown[] = [];
  try {
    await pasteHelper.warmUp();
    // Stop before any write if the helper is real: it would write the real clipboard.
    expect(started).toBeGreaterThan(0);

    const paste = async (scripted: string[]) => {
      await pasteHelper.warmUp();
      answers = scripted;
      results.push(await pasteText(dictation, { targetWindowHandle: 12345, restoreClipboard: true }));
      await Bun.sleep(850);
    };
    for (const answer of Object.keys(writeAnswers)) {
      await paste([answer]);
      // The same answer to the restore of a pasted dictation.
      await paste(['written', answer, answer]);
      await pasteHelper.warmUp();
      answers = [answer];
      results.push(await copyToClipboard(dictation));
    }
  } finally {
    pasteHelper.shutdown();
    for (const write of writes) write.mockRestore();
  }

  expect(sent).toContain(dictation);
  expect(sent).toContain(baseline);
  expect(entries.map(entry => entry.level)).toContain('debug');
  expect(entries.map(entry => entry.message)).toContain('Clipboard restore did not complete');
  const surfaces = [JSON.stringify(entries), output.join(''), JSON.stringify(results)];
  for (const value of [dictation, baseline, helperText]) {
    for (const surface of surfaces) expect(surface).not.toContain(value);
  }
}, 40_000);
