import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { SetupPractice } from '../src/main/services/setup-practice';
import { IPC_CHANNELS } from '../src/shared/constants';
import type { SetupPracticeUpdate } from '../src/shared/types';
import { isCapturing } from '../src/main/services/recording-session';
import { recordingGlobals, sessionIn } from './support/recording-shell';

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
  expect(updates).toEqual([{ phase: 'starting' }, { phase: 'listening' }, { phase: 'retry', reason: 'audio' }]);

  expect(practice.start()).toBeTrue();
  expect(practice.finish('  This is my first dictation.  ')).toBeTrue();
  practice.fail('engine');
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

function probeSetup(recordingSource: 'setup' | 'normal' = 'setup') {
  const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const functions = source.statements.filter(node => ts.isFunctionDeclaration(node)
    && ['setupMainWindowHandlers', 'setupDictationTarget', 'resolveDictationTarget'].includes(node.name?.text ?? ''));
  const script = ts.transpileModule(functions.map(node => node.getText(source)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const updates: SetupPracticeUpdate[] = [];
  const contents = Object.assign(new EventEmitter(), {
    id: 1, mainFrame: {}, isDestroyed: () => false,
    send: (_channel: string, _id: number, update: SetupPracticeUpdate) => { updates.push(update); },
  });
  const event = { sender: contents, senderFrame: contents.mainFrame };
  let action!: (event: unknown, action: string, visitId?: number) => number;
  let stops = 0;
  let focused = true;
  let visible = true;
  let minimized = false;
  const mainWindow = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isFocused: () => focused, isVisible: () => visible, isMinimized: () => minimized, webContents: contents,
  });
  const app = Object.assign(new EventEmitter(), { isPackaged: true });
  const context = {
    IPC_CHANNELS, SetupPractice, app, mainWindow,
    ipcMain: { handle: (channel: string, handler: typeof action) => { if (channel === IPC_CHANNELS.SETUP_ACTION) action = handler; } },
    ...recordingGlobals(), session: sessionIn('idle'), quitCleanupStarted: false,
    setupVisit: null, setupVisitId: 0,
    stopRecording: () => { if (isCapturing(context.session)) stops++; context.session = sessionIn('idle'); },
    getSetting: () => false, updateSetting: () => {},
  };
  runInNewContext(script + '\nsetupMainWindowHandlers();', context);
  return {
    mainWindow, app, updates,
    focus: (value: boolean) => { focused = value; },
    show: (value: boolean) => { visible = value; },
    minimize: (value: boolean) => { minimized = value; },
    action: (name: string, id?: number) => action(event, name, id),
    destination: (): SetupPractice | false | null => runInNewContext('setupDictationTarget()', context),
    resolve: (atKeydown: SetupPractice | false | null): SetupPractice | null | undefined => runInNewContext('resolveDictationTarget(atKeydown)', Object.assign(context, { atKeydown })),
    record: () => { context.session = sessionIn('recording', { source: recordingSource }); },
    stops: () => stops,
  };
}

test('setup on screen blocks normal delivery before arming, while checking the mic, and through Done', () => {
  const probe = probeSetup();
  expect(probe.destination()).toBeNull();
  const id = probe.action('enter');
  expect(probe.destination()).toBeFalse();
  // Focus in another window does not release Setup while it is on screen.
  probe.focus(false);
  expect(probe.destination()).toBeFalse();
  probe.focus(true);
  probe.action('start', id);
  const practice = probe.destination();
  expect(practice).toBeInstanceOf(SetupPractice);
  probe.action('pause', id);
  expect(probe.destination()).toBeFalse();
  expect((practice as SetupPractice).start()).toBeFalse();
  probe.action('start', id);
  const retry = probe.destination() as SetupPractice;
  retry.start();
  retry.finish('Synthetic phrase.');
  probe.action('complete', id);
  expect(probe.destination()).toBeFalse();
  probe.action('leave', id);
  expect(probe.destination()).toBeNull();
});

test('a stale setup visit cannot arm or release its replacement', () => {
  const probe = probeSetup();
  const oldId = probe.action('enter');
  probe.action('leave', oldId);
  const currentId = probe.action('enter');
  expect(() => probe.action('start', oldId)).toThrow('Setup visit has ended');
  probe.action('leave', oldId);
  expect(probe.destination()).toBeFalse();
  probe.action('start', currentId);
  expect(probe.destination()).toBeInstanceOf(SetupPractice);
});

test.each(['hide', 'close', 'minimize', 'before-quit'])('%s stops active practice and blocks its queued or late output', (event) => {
  const probe = probeSetup();
  const id = probe.action('enter');
  probe.action('start', id);
  const practice = probe.destination() as SetupPractice;
  practice.start();
  probe.record();
  const emitter = event === 'before-quit' ? probe.app : probe.mainWindow;
  emitter.emit(event);
  expect(probe.stops()).toBe(1);
  expect(practice.finish('A late test sentence.')).toBeFalse();
  expect(practice.start()).toBeFalse();
  expect(probe.updates.at(-1)).toEqual({ phase: 'paused' });
  expect(probe.destination()).toBeFalse();
});

test.each(['setup', 'normal'] as const)('leaving setup stops only practice capture while %s dictation is active', (recordingSource) => {
  const probe = probeSetup(recordingSource);
  const id = probe.action('enter');
  probe.action('start', id);
  probe.record();
  probe.action('leave', id);
  expect(probe.stops()).toBe(recordingSource === 'setup' ? 1 : 0);
});

test('armed practice keeps every dictation private while another window has focus', () => {
  const probe = probeSetup();
  const id = probe.action('enter');
  probe.action('start', id);
  const practice = probe.destination() as SetupPractice;
  probe.focus(false);
  // A keydown in another window still goes only to practice, never to normal delivery.
  expect(probe.destination()).toBe(practice);
  expect(probe.resolve(probe.destination())).toBe(practice);
  expect(probe.resolve(null)).toBeUndefined();
  probe.action('pause', id);
  expect(probe.resolve(probe.destination())).toBeUndefined();
});

test.each(['hidden', 'minimized'] as const)('%s Setup pauses practice and restores normal dictation until it returns', (state) => {
  const probe = probeSetup();
  const id = probe.action('enter');
  probe.action('start', id);
  const practice = probe.destination() as SetupPractice;
  if (state === 'hidden') { probe.show(false); probe.mainWindow.emit('hide'); } else { probe.minimize(true); probe.mainWindow.emit('minimize'); }
  expect(probe.destination()).toBeNull();
  expect(probe.resolve(null)).toBeNull();
  // A keydown captured while practice was armed cannot start after Setup leaves the screen.
  expect(probe.resolve(practice)).toBeUndefined();
  if (state === 'hidden') probe.show(true); else probe.minimize(false);
  expect(probe.destination()).toBeFalse();
  expect(probe.resolve(null)).toBeUndefined();
  probe.action('leave', id);
  expect(probe.resolve(null)).toBeNull();
});

test('a keydown armed for practice is rejected if practice was paused and rearmed before it dispatched', () => {
  const probe = probeSetup();
  const id = probe.action('enter');
  probe.action('start', id);
  const atKeydown = probe.destination() as SetupPractice;
  probe.action('pause', id);
  probe.action('start', id);
  expect(probe.destination()).not.toBe(atKeydown);
  expect(probe.resolve(atKeydown)).toBeUndefined();
});