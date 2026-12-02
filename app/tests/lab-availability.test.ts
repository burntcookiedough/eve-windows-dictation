import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { build } from 'vite';
import { IPC_CHANNELS } from '../src/shared/constants.js';

test('the packaged renderer bundle contains no Lab view', async () => {
  // Bun sets NODE_ENV=test, while the packaging build uses Vite's production environment.
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const result = await build({
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    root: fileURLToPath(new URL('../src/renderer/', import.meta.url)),
    logLevel: 'error',
    build: { write: false },
  }).finally(() => {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  });
  const outputs = Array.isArray(result) ? result : [result];
  const chunks = outputs.flatMap(output => 'output' in output ? output.output : [])
    .filter(chunk => chunk.type === 'chunk');
  expect(chunks.some(chunk => chunk.isEntry && chunk.name === 'app')).toBeTrue();
  expect(chunks.flatMap(chunk => chunk.moduleIds).some(id => id.endsWith('/views/TestView.svelte'))).toBeFalse();
}, 30_000);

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
      ? [IPC_CHANNELS.RECORDING_GET_STATE]
      : [IPC_CHANNELS.RECORDING_GET_STATE, IPC_CHANNELS.RECORDING_START, IPC_CHANNELS.RECORDING_STOP]);
  },
);
