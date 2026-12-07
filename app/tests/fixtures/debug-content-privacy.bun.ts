import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock } from 'bun:test';
import type { TextFrameFinal } from '../../src/shared/protocol.js';
import type { Settings } from '../../src/shared/types.js';
import type { LogEntry } from '../../src/main/lib/logger.js';
import type { ServerManagerDeps } from '../../src/main/services/server-manager.js';

const clipboardWrites: string[] = [];

mock.module('electron', () => ({
  ClipboardItem: class {
    constructor() { throw new Error('Clipboard payload access is not expected in the log privacy fixture'); }
  },
  BrowserWindow: class {},
  app: { getPath: () => process.env.TEMP ?? '.' },
  clipboard: {
    readText: async () => '',
    read: async () => [{ types: ['text/plain'] }],
    writeText: async (text: string) => { clipboardWrites.push(text); },
  },
}));

mock.module('ws', () => ({
  WebSocket: class {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    readyState = 0;
    on() {}
    send() {}
    close() {}
  },
}));

process.env.MURMUR_DEBUG = '1';
const { addTransport } = await import('../../src/main/lib/logger.js');
const logEntries: LogEntry[] = [];
addTransport((entry) => logEntries.push(entry));
const { processFinalTranscription } = await import('../../src/main/services/pipeline.js');
const { TranscriptionService } = await import('../../src/main/services/transcription.js');
const { copyToClipboard } = await import('../../src/main/services/clipboard.js');
const { ServerManager } = await import('../../src/main/services/server-manager.js');
const { createDiagnosticLogTransport } = await import('../../src/main/services/diagnostic-logs.js');
const { pasteHelper } = await import('../../src/main/services/paste-helper.js');
// `bun run` does not apply a child_process mock, and a real paste helper would
// write the real clipboard. With auto-paste off, none is ever started.
pasteHelper.setAutoPaste(false);

function captureProcessOutput() {
  const output: string[] = [];
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const capture = (chunk: string | Uint8Array) => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  };

  process.stdout.write = capture as typeof process.stdout.write;
  process.stderr.write = capture as typeof process.stderr.write;
  return {
    read: () => output.join(''),
    restore: () => {
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
    },
  };
}

const marker = 'EVE_ALPHA7_SYNTHETIC_PRIVATE_MARKER_92bf';
const frame: TextFrameFinal = {
  frame: 'text',
  type: 'final',
  text: `Private marker ${marker}`,
  confidence: 0.99,
  transcription_time: 0.2,
  audio_duration: 1,
};
const settings = {
  delivery: 'copy_only',
  appendPeriod: true,
  appendSpace: false,
  spokenLineBreaks: false,
} as Settings;
const expectedOutput = `Private marker ${marker}.`;
const malformedFrame = `not-json:${marker}`;
const partialMarker = 'EVE_SYNTHETIC_PARTIAL_f9d0';
const clipboardMarker = 'EVE_SYNTHETIC_CLIPBOARD_c02f';
const tokenMarker = 'hf_synthetic_token_411a';
const homeMarker = 'C:\\Users\\EveSyntheticProfile_15d2\\model.bin';
const privateValues = [marker, partialMarker, clipboardMarker, tokenMarker, homeMarker];
const profile = mkdtempSync(path.join(tmpdir(), 'eve-diagnostic-privacy-'));
addTransport(createDiagnosticLogTransport(profile, () => true));
const capturedOutput = captureProcessOutput();
let fileRecords: unknown[] = [];
let dictationConsole = '';
let dictationEntries = 0;

try {
  const result = await processFinalTranscription(frame, settings, null);
  const connection = new TranscriptionService('ws://127.0.0.1:8765', 15, { isDestroyed: () => true } as never);
  const handleMessage = (connection as unknown as {
    handleMessage(data: string): void;
  }).handleMessage;
  handleMessage.call(connection, malformedFrame);
  const partials: string[] = [];
  connection.onTranscription(payload => partials.push(payload.text));
  handleMessage.call(connection, JSON.stringify({ frame: 'control', type: 'ready' }));
  handleMessage.call(connection, JSON.stringify({ ...frame, type: 'partial', text: partialMarker }));
  assert.deepEqual(partials, [partialMarker]);

  assert.equal(result.entry.text, expectedOutput);
  assert.deepEqual(clipboardWrites, [expectedOutput]);
  await copyToClipboard(clipboardMarker);
  assert.equal(clipboardWrites[1], clipboardMarker);
  dictationConsole = capturedOutput.read();
  dictationEntries = logEntries.length;

  // The actual startup catch receives an error with arbitrary text, a path,
  // and a useful errno. Only the errno may survive in the file.
  const deps: ServerManagerDeps = {
    isPackaged: true,
    appVersion: 'fixture-build',
    readPidFile: () => null,
    getServerCommand: () => ({ command: homeMarker, cwd: 'C:\\Eve-fixture', args: [], env: {}, directRuntimeProcess: true }),
    spawn: () => { throw Object.assign(new Error(privateValues.join(' ')), { code: 'ENOENT' }); },
  };
  const failedServer = new ServerManager(undefined, deps);
  await failedServer.start();
  assert.equal(failedServer.getState().status, 'error');

  const child = Object.assign(new EventEmitter(), { pid: 92311, stdout: new EventEmitter(), stderr: new EventEmitter() });
  const server = new ServerManager(undefined, {
    ...deps,
    spawn: (() => child) as ServerManagerDeps['spawn'],
    isProcessAlive: pid => pid === child.pid,
    waitForPidFile: async () => ({ pid: child.pid, port: 8765, startedAt: Date.now() }),
    waitForHealth: async () => ({
      healthy: true,
      runtime: { app_build: 'fixture-build', server_build: 'fixture-build', pack_id: null, effective_device: 'cpu' },
      engineStatus: { current: 'whisper', status: 'error', error_code: 'model_load_failed', message: `${tokenMarker} ${homeMarker}` },
    }),
  });
  await server.start();
  assert.equal(server.getState().engineStatus?.status, 'error');
  child.stderr.emit('data', Buffer.from(privateValues.join('\n') + '\n'));
  assert.deepEqual(server.getLogs().map(entry => entry.message), privateValues);
  child.emit('error', Object.assign(new Error(homeMarker), { code: tokenMarker }));
  child.emit('exit', 0xc0000005, null);

  const file = readFileSync(path.join(profile, 'logs', 'eve.log'), 'utf8');
  for (const value of privateValues) {
    assert.ok(!file.includes(value));
    assert.ok(!file.includes(JSON.stringify(value).slice(1, -1)));
  }
  fileRecords = file.trim().split('\n').map(line => {
    const { time, ...event } = JSON.parse(line);
    assert.ok(Number.isFinite(Date.parse(time)));
    return event;
  });
} finally {
  capturedOutput.restore();
  rmSync(profile, { recursive: true, force: true });
}

assert.ok(logEntries.some((entry) =>
  entry.context === 'Pipeline' && entry.level === 'debug' && entry.message === 'Post-processing' &&
  entry.data?.inputLength === frame.text.length,
));
assert.ok(logEntries.some((entry) =>
  entry.context === 'Pipeline' && entry.level === 'debug' && entry.message === 'Post-processing complete' &&
  entry.data?.outputLength === expectedOutput.length,
));
assert.ok(logEntries.some((entry) =>
  entry.context === 'Clipboard' && entry.level === 'debug' && entry.message === 'Writing text' &&
  entry.data?.length === expectedOutput.length,
));
assert.ok(logEntries.some((entry) =>
  entry.context === 'Transcription' && entry.level === 'warn' && entry.message === 'Failed to parse server frame' &&
  entry.data?.dataLength === malformedFrame.length,
));

const contentAbsentFromTransport = !JSON.stringify(logEntries.slice(0, dictationEntries)).includes(marker);
const contentAbsentFromConsole = !dictationConsole.includes(marker);
assert.ok(contentAbsentFromTransport);
assert.ok(contentAbsentFromConsole);
process.stdout.write(JSON.stringify({
  processedOutput: expectedOutput,
  clipboardWrite: clipboardWrites[0],
  inputLength: frame.text.length,
  outputLength: expectedOutput.length,
  clipboardLength: expectedOutput.length,
  malformedDataLength: malformedFrame.length,
  contentAbsentFromTransport,
  contentAbsentFromConsole,
  fileRecords,
}) + '\n');
