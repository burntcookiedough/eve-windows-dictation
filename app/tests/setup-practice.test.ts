import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { SetupPractice } from '../src/main/services/setup-practice';
import { IPC_CHANNELS } from '../src/shared/constants';
import type { SetupPracticeUpdate } from '../src/shared/types';

test('Done becomes available only after a nonblank practice result and can retry a failed save', () => {
  const updates: SetupPracticeUpdate[] = [];
  let saved = false;
  const persist = () => { saved = true; };
  const practice = new SetupPractice(update => updates.push(update));

  expect(() => practice.complete(persist)).toThrow();
  expect(practice.start()).toBeTrue();
  practice.listening();
  expect(practice.finish('  ')).toBeFalse();
  expect(() => practice.complete(persist)).toThrow();
  expect(saved).toBeFalse();
  expect(updates).toEqual([{ phase: 'starting' }, { phase: 'listening' }, { phase: 'retry' }]);

  expect(practice.start()).toBeTrue();
  expect(practice.finish('  This is my first dictation.  ')).toBeTrue();
  practice.fail();
  expect(updates.at(-1)).toEqual({ phase: 'result', text: 'This is my first dictation.' });
  expect(() => practice.complete(() => { throw new Error('Settings write failed'); })).toThrow('Settings write failed');
  practice.complete(persist);
  expect(saved).toBeTrue();
  expect(practice.start()).toBeFalse();
});

test('leaving during a recording drops its late result and prevents queued practice from starting', () => {
  const updates: SetupPracticeUpdate[] = [];
  const practice = new SetupPractice(update => updates.push(update));
  expect(practice.start()).toBeTrue();
  practice.cancel();
  expect(practice.finish('A late test sentence.')).toBeFalse();
  expect(practice.start()).toBeFalse();
  expect(updates).toEqual([{ phase: 'starting' }]);
});

test.each(['setup', 'normal'])('leaving setup stops only practice capture while %s dictation is active', (recordingSource) => {
  const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const setup = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'setupMainWindowHandlers');
  const script = ts.transpileModule(setup!.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const contents = Object.assign(new EventEmitter(), { id: 1, mainFrame: {} });
  const event = { sender: contents, senderFrame: contents.mainFrame };
  let action!: (event: unknown, action: string) => void;
  let stops = 0;
  const context = {
    IPC_CHANNELS, SetupPractice, app: { isPackaged: true },
    mainWindow: { isDestroyed: () => false, isFocused: () => true, webContents: contents },
    ipcMain: { handle: (channel: string, handler: typeof action) => { if (channel === IPC_CHANNELS.SETUP_ACTION) action = handler; } },
    isRecording: false, isStopping: false, recordingSource, quitCleanupStarted: false,
    setupPractice: null, closeSetupPractice: null,
    stopRecording: () => { stops++; },
  };
  runInNewContext(script + '\nsetupMainWindowHandlers();', context);
  action(event, 'start');
  context.isRecording = true;
  action(event, 'leave');
  expect(stops).toBe(recordingSource === 'setup' ? 1 : 0);
});
