import { readFileSync } from 'node:fs';
import ts from 'typescript';

/**
 * Run a main-process, preload or build-script module with fake imports, so it
 * reaches no Electron. Unlike `mock.module`, nothing leaks into other test files.
 * An import without a fake throws.
 */
export function loadWithFakes<T = Record<string, unknown>>(
  path: string,
  fakes: Record<string, unknown>,
  globals: Record<string, unknown> = {},
): T {
  const file = new URL(`../../${path}`, import.meta.url);
  const source = readFileSync(file, 'utf8').replaceAll('import.meta.url', JSON.stringify(file.href));
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  const module = { exports: {} };
  const load = (id: string) => {
    if (!(id in fakes)) throw new Error(`${path} imports "${id}", which this test does not fake`);
    return fakes[id];
  };
  new Function('require', 'module', 'exports', ...Object.keys(globals), outputText)(load, module, module.exports, ...Object.values(globals));
  return module.exports as T;
}
