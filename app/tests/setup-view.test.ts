import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { compile, compileModule } from 'svelte/compiler';
import { render } from 'svelte/server';
import ts from 'typescript';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { serverStatusState } from '../src/renderer/app/server-status';

const setupViewUrl = new URL('../src/renderer/app/views/SetupView.svelte', import.meta.url);
const markup = readFileSync(setupViewUrl, 'utf8');
const script = markup.split('<script lang="ts">')[1]!.split('</script>')[0]!;
const source = ts.createSourceFile('SetupView.svelte.ts', script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function probeView(hotkey: string, getName: (shortcut: unknown) => Promise<string>, setupAction: (action: string) => Promise<void>, settings = DEFAULT_SETTINGS) {
  const behavior = source.statements.filter(node => ts.isFunctionDeclaration(node)
    || (ts.isExpressionStatement(node) && node.getText(source).startsWith('onMount(')));
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(behavior.map(node => node.getText(source)).join('\n'));
  let unmount!: () => void;
  let micOpens = 0;
  let instructionFocuses = 0;
  const context = {
    AbortController, console, settings, hotkey, visitId: 1, generation: 0, disposed: false,
    heading: { focus() {} }, document: { hasFocus: () => true },
    tick: async () => {}, instructions: { focus() { instructionFocuses++; } },
    micController: null, micLevel: 0, micStatus: 'idle', micError: '', practice: null, pending: false, actionError: '',
    onMount: (mount: () => () => void) => { unmount = mount(); },
    checkSetupMicrophone: async () => { micOpens++; },
    window: { murmurMain: { getHotkeyDisplayName: getName, setupAction, onSetupPracticeUpdate: () => () => {} } },
  };
  const actions: { armPractice: () => Promise<void>; startMicCheck: () => Promise<void> } = runInNewContext(`${js}\n({ armPractice, startMicCheck });`, context);
  return { ...actions, unmount, micOpens: () => micOpens, instructionFocuses: () => instructionFocuses, displayedHotkey: () => context.hotkey, actionError: () => context.actionError };
}

test('leaving while shortcut formatting is pending never arms the obsolete view', async () => {
  const name = Promise.withResolvers<string>();
  const calls: string[] = [];
  const view = probeView('', () => name.promise, async action => { calls.push(action); });
  const arm = view.armPractice();
  view.unmount();
  name.resolve('Ctrl+Win');
  await arm;
  expect(calls).toEqual(['leave']);
  expect(view.displayedHotkey()).toBe('');
});

test('a late arm acknowledgement cannot update an unmounted setup screen', async () => {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const view = probeView('', async () => 'Ctrl+Win', async action => {
    if (action !== 'start') return;
    started.resolve();
    await reply.promise;
  });
  const arm = view.armPractice();
  await started.promise;
  view.unmount();
  reply.resolve();
  await arm;
  expect(view.displayedHotkey()).toBe('');
});

test('arming practice moves focus to the shortcut instructions that replace the button', async () => {
  const view = probeView('', async () => 'Ctrl+Win', async () => {});
  await view.armPractice();
  expect(view.displayedHotkey()).toBe('Ctrl+Win');
  expect(view.actionError()).toBe('');
  expect(view.instructionFocuses()).toBe(1);
});

/** Runs App's settings state on Svelte's client runtime, so Setup receives the same object as in the app. */
async function appSettingsAfterLoad(loaded: typeof DEFAULT_SETTINGS): Promise<typeof DEFAULT_SETTINGS> {
  const app = readFileSync(new URL('../src/renderer/app/App.svelte', import.meta.url), 'utf8');
  const appSource = ts.createSourceFile('App.svelte.ts', app.split('<script lang="ts">')[1]!.split('</script>')[0]!, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const parts = appSource.statements.filter(node =>
    (ts.isVariableStatement(node) && ['appearance', 'appSettings'].includes(node.declarationList.declarations[0]!.name.getText(appSource)))
    || (ts.isFunctionDeclaration(node) && node.name?.text === 'applyAppSettings'));
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(`${parts.map(node => node.getText(appSource)).join('\n')}
    function openSetup() {}
    export function load(settings) { applyAppSettings(settings); return appSettings; }`);
  const module = compileModule(js, { generate: 'client' }).js.code
    .replace(/from (['"])(svelte[^'"]*)\1/g, (_match, _quote, path: string) => `from ${JSON.stringify(import.meta.resolve(path))}`);
  const { load } = await import(`data:text/javascript;base64,${Buffer.from(module).toString('base64')}`);
  return load(loaded);
}

test('Try dictation arms practice with the settings App loaded at startup', async () => {
  const settings = await appSettingsAfterLoad(structuredClone(DEFAULT_SETTINGS));
  const calls: string[] = [];
  const view = probeView('', async shortcut => {
    // Electron's context bridge cannot copy a Proxy, and neither can structuredClone.
    structuredClone(shortcut);
    return 'Ctrl+Win';
  }, async action => { calls.push(action); }, settings);
  await view.armPractice();
  expect(view.actionError()).toBe('');
  expect(calls).toEqual(['start']);
  expect(view.displayedHotkey()).toBe('Ctrl+Win');
});

test('leaving while practice is being paused never opens the microphone', async () => {
  const paused = Promise.withResolvers<void>();
  const view = probeView('Ctrl+Win', async () => 'Ctrl+Win', async action => {
    if (action === 'pause') await paused.promise;
  });
  const mic = view.startMicCheck();
  view.unmount();
  paused.resolve();
  await mic;
  expect(view.micOpens()).toBe(0);
});

test('App waits for main to protect the visit before showing Setup', async () => {
  const app = readFileSync(new URL('../src/renderer/app/App.svelte', import.meta.url), 'utf8');
  const script = app.split('<script lang="ts">')[1]!.split('</script>')[0]!;
  const source = ts.createSourceFile('App.svelte.ts', script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const open = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'openSetup');
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(open!.getText(source));
  const entered = Promise.withResolvers<number>();
  let entryRequests = 0;
  const context = {
    activeView: 'settings', setupVisitId: null, openingSetup: false, appLifetime: new AbortController(),
    window: { murmurMain: { enterSetup: () => { entryRequests++; return entered.promise; } } },
  };
  const opening = runInNewContext(`${js}\nopenSetup();`, context);
  expect(context.activeView).toBe('settings');
  entered.resolve(42);
  await opening;
  expect(context.activeView).toBe('setup');
  expect(context.setupVisitId).toBe(42);
  context.setupVisitId = null;
  context.appLifetime.abort();
  await runInNewContext('openSetup();', context);
  expect(entryRequests).toBe(1);
});

test('speech setup failures render a direct recovery button', async () => {
  const stubComponent = `data:text/javascript;base64,${Buffer.from('export default function stub(renderer, props) { props.children?.(renderer); }').toString('base64')}`;
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(script);
  const component = compile(markup.replace(script, js).replace('<script lang="ts">', '<script>'), { generate: 'server' }).js.code
    .replace(/from (['"])([^'"]+)\1/g, (_match, _quote, path: string) => {
      const url = path.endsWith('.svelte') ? stubComponent
        : path.startsWith('$shared/') ? new URL(`../src/shared/${path.slice('$shared/'.length)}.ts`, import.meta.url).href
        : path.startsWith('.') ? new URL(`${path}.ts`, setupViewUrl).href
        : import.meta.resolve(path);
      return `from ${JSON.stringify(url)}`;
    });
  const { default: SetupView } = await import(`data:text/javascript;base64,${Buffer.from(component).toString('base64')}`);
  const props = { settings: DEFAULT_SETTINGS, visitId: 1, onClose() {} };
  try {
    for (const phase of ['error', 'unavailable', 'missing', 'partial'] as const) {
      serverStatusState.set({ state: null, phase, announcement: '' });
      expect(render(SetupView, { props }).body).toMatch(/<button[^>]*>Open speech settings<\/button>/);
    }
    serverStatusState.set({ state: null, phase: 'ready', announcement: '' });
    expect(render(SetupView, { props }).body).not.toContain('Open speech settings');
    // A failed download of a replacement model keeps the error visible but does not block practice.
    const state = { status: 'running', engineStatus: { status: 'ready' }, modelDownload: { status: 'error' } } as never;
    serverStatusState.set({ state, phase: 'error', announcement: '' });
    const body = render(SetupView, { props }).body;
    expect(body).toContain('Open speech settings');
    expect(body).toMatch(/<button type="button" class="try-button[^"]*">Try dictation<\/button>/);
    serverStatusState.set({ state: null, phase: 'error', announcement: '' });
    expect(render(SetupView, { props }).body).toMatch(/<button[^>]*disabled[^>]*>Try dictation<\/button>/);
  } finally {
    serverStatusState.set({ state: null, phase: 'connecting', announcement: '' });
  }
});
