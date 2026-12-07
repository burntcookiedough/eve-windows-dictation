import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { build, resolveConfig } from 'vite';
import { IPC_CHANNELS } from '../src/shared/constants.js';

const viteConfigFile = fileURLToPath(new URL('../vite.config.ts', import.meta.url));
const rendererRoot = fileURLToPath(new URL('../src/renderer/', import.meta.url));

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function findFunctionDeclaration(source: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined {
  let found: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  return found;
}

test('packaged renderer build excludes Lab chunk and shortcut even when NODE_ENV=development', async () => {
  await withEnv({ NODE_ENV: 'development', EVE_DEV_LAB: '1' }, async () => {
    const result = await build({
      configFile: viteConfigFile,
      root: rendererRoot,
      logLevel: 'error',
      build: { write: false },
    });
    const outputs = Array.isArray(result) ? result : [result];
    const chunks = outputs.flatMap(output => 'output' in output ? output.output : [])
      .filter(chunk => chunk.type === 'chunk');
    expect(chunks.some(chunk => chunk.isEntry && chunk.name === 'app')).toBeTrue();
    expect(chunks.flatMap(chunk => chunk.moduleIds).some(id => id.endsWith('/views/TestView.svelte'))).toBeFalse();

    const unminifiedResult = await build({
      configFile: viteConfigFile,
      root: rendererRoot,
      logLevel: 'error',
      build: { write: false, minify: false },
    });
    const unminifiedOutputs = Array.isArray(unminifiedResult) ? unminifiedResult : [unminifiedResult];
    const unminifiedChunks = unminifiedOutputs.flatMap(output => 'output' in output ? output.output : [])
      .filter(chunk => chunk.type === 'chunk');
    const appChunk = unminifiedChunks.find(chunk => chunk.isEntry && chunk.name === 'app');
    expect(appChunk).toBeDefined();
    expect(unminifiedChunks.flatMap(chunk => chunk.moduleIds).some(id => id.endsWith('/views/TestView.svelte'))).toBeFalse();

    const source = ts.createSourceFile('app.js', appChunk!.code, ts.ScriptTarget.Latest, true);
    const shortcutFn = findFunctionDeclaration(source, 'handleGlobalShortcut');
    expect(shortcutFn).toBeDefined();

    // Match any helper identifiers Rollup/Svelte emitted inside handleGlobalShortcut (e.g. get$1, strict_equals).
    const fnText = shortcutFn!.getText(source);
    const getHelper = fnText.match(/\b(get(?:\$\d+)?)\(/)?.[1] ?? 'get';
    const eqHelper = fnText.match(/\b(strict_equals(?:\$\d+)?)\(/)?.[1] ?? 'strict_equals';

    let selectedView: string | null = null;
    let labVisited = false;
    const context: Record<string, unknown> = {
      primaryTabs: [
        { id: 'home', label: 'home' },
        { id: 'insights', label: 'insights' },
        { id: 'history', label: 'history' },
        { id: 'settings', label: 'settings' },
      ],
      introVisible: { value: false },
      testVisited: { value: false },
      activeView: { value: 'home' },
      isEditableTarget: () => false,
      hasOpenMenuOrDialog: () => false,
      selectView: (view: string) => { selectedView = view; },
      loadLab: () => Promise.resolve({}),
      [getHelper]: (sig: { value: unknown }) => sig?.value ?? false,
      [eqHelper]: (left: unknown, right: unknown) => left === right,
      set: (sig: { value: unknown }, val: unknown) => {
        if (sig === context.testVisited) labVisited = Boolean(val);
        if (sig === context.activeView) selectedView = String(val);
      },
    };

    const runShortcut = (key: string) => {
      let prevented = false;
      runInNewContext(
        `${fnText}\nhandleGlobalShortcut(event);`,
        {
          ...context,
          event: {
            key,
            defaultPrevented: false,
            repeat: false,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            target: null,
            preventDefault: () => { prevented = true; },
          },
        },
      );
      return prevented;
    };

    expect(runShortcut('0')).toBeFalse();
    expect(labVisited).toBeFalse();
    expect(selectedView).toBeNull();

    expect(runShortcut('2')).toBeTrue();
    expect(selectedView).toBe('insights');
  });
}, 30_000);

test('Vite Lab flag requires dev serve mode with explicit EVE_DEV_LAB=1', async () => {
  const devFlag = await withEnv({ NODE_ENV: 'development', EVE_DEV_LAB: '1' }, async () =>
    (await resolveConfig({ configFile: viteConfigFile, root: rendererRoot, logLevel: 'error' }, 'serve')).define?.__EVE_DEV_LAB__,
  );
  expect(devFlag).toBe('true');

  const serveWithoutFlag = await withEnv({ NODE_ENV: 'development', EVE_DEV_LAB: undefined }, async () =>
    (await resolveConfig({ configFile: viteConfigFile, root: rendererRoot, logLevel: 'error' }, 'serve')).define?.__EVE_DEV_LAB__,
  );
  expect(serveWithoutFlag).toBe('false');

  const buildWithDevEnv = await withEnv({ NODE_ENV: 'development', EVE_DEV_LAB: '1' }, async () =>
    (await resolveConfig({ configFile: viteConfigFile, root: rendererRoot, logLevel: 'error' }, 'build')).define?.__EVE_DEV_LAB__,
  );
  expect(buildWithDevEnv).toBe('false');
});

test.each([{ isPackaged: true }, { isPackaged: false }])(
  'only development registers Lab recording controls (packaged: $isPackaged)',
  ({ isPackaged }) => {
    const source = ts.createSourceFile(
      'index.ts',
      readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const setup = source.statements.find(node =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'setupMainWindowHandlers');
    const { outputText } = ts.transpileModule(setup!.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    });
    const handlers: string[] = [];
    runInNewContext(outputText + '\nsetupMainWindowHandlers();', {
      app: { isPackaged },
      IPC_CHANNELS,
      ipcMain: { handle: (channel: string) => handlers.push(channel) },
    });
    expect(handlers).toEqual(isPackaged
      ? [IPC_CHANNELS.RECORDING_GET_STATE, IPC_CHANNELS.SETUP_ACTION, IPC_CHANNELS.DELETE_ALL_EVE_DATA, IPC_CHANNELS.OPEN_DIAGNOSTIC_LOG_FOLDER]
      : [IPC_CHANNELS.RECORDING_GET_STATE, IPC_CHANNELS.SETUP_ACTION, IPC_CHANNELS.DELETE_ALL_EVE_DATA, IPC_CHANNELS.OPEN_DIAGNOSTIC_LOG_FOLDER, IPC_CHANNELS.RECORDING_START, IPC_CHANNELS.RECORDING_STOP]);
  },
);
