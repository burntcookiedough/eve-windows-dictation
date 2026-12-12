/**
 * Locates main-process lifecycle code for tests that run it in a `vm` context.
 * Add a module to `MAIN_LIFECYCLE_SOURCES` when lifecycle code moves into it.
 */
import { readFileSync } from 'node:fs';
import ts from 'typescript';

export const MAIN_LIFECYCLE_SOURCES = [
  'src/main/index.ts',
  'src/main/app-services.ts',
  'src/main/dictation/recording-readiness.ts',
  'src/main/windows/app-windows.ts',
  'src/main/windows/overlay-display-follow.ts',
];

/** No-op stand-ins for the owner modules `startApplication` calls. */
export function startupGlobals() {
  const noop = () => {};
  return { attachAppServices: noop, attachMainWindow: noop, attachOverlayWindow: noop, trackOverlayDisplay: noop };
}

/** A `vm` script cannot hold `export`, so a moved declaration drops it. */
const textOf = (node: ts.Node) => node.getText().replace(/^export\s+/, '');

/** Nodes and literal code, as one script for a `vm` context. */
export function transpileMain(...parts: (ts.Node | string)[]): string {
  const code = parts.map(part => (typeof part === 'string' ? part : textOf(part))).join('\n');
  return ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

/** Lookups across `sources` (path to text). Each throws unless its target is unambiguous. */
export function sourceLocator(sources: Record<string, string>) {
  const files = Object.entries(sources).map(([path, text]) =>
    ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  const statements = files.flatMap(file => [...file.statements]);

  function only<T>(found: T[], what: string): T {
    if (found.length !== 1) throw new Error(`Expected one ${what} in the main sources, found ${found.length}`);
    return found[0]!;
  }

  function mainFunctionNode(name: string): ts.FunctionDeclaration {
    const found = statements.filter(ts.isFunctionDeclaration).filter(node => node.name?.text === name);
    return only(found, `function ${name}`);
  }

  /** The named top-level functions, in source order. */
  function mainFunctionNodes(...names: string[]): ts.FunctionDeclaration[] {
    const wanted = new Set<ts.Node>(names.map(mainFunctionNode));
    return statements.filter((node): node is ts.FunctionDeclaration => wanted.has(node));
  }

  /** The named top-level functions, ready to run in a context. */
  const mainFunctions = (...names: string[]) => transpileMain(...mainFunctionNodes(...names));

  const startingWith = (nodes: Iterable<ts.Statement>, prefix: string) =>
    only([...nodes].filter(node => textOf(node).startsWith(prefix)), `statement starting "${prefix}"`);

  const topLevelStatement = (prefix: string) => startingWith(statements, prefix);

  /** A direct statement of the named function's body. */
  const innerStatement = (fn: string, prefix: string) => startingWith(mainFunctionNode(fn).body!.statements, prefix);

  /** The top-level `const` statements whose name starts with `prefix`. */
  function mainConstants(prefix: string): ts.Statement[] {
    const found = statements.filter(node => ts.isVariableStatement(node) && textOf(node).startsWith(`const ${prefix}`));
    if (!found.length) throw new Error(`No constant starting "${prefix}" in the main sources`);
    return found;
  }

  /** The one call of `name`, at any depth. */
  function findCall(name: string): ts.CallExpression {
    const found: ts.CallExpression[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText() === name) found.push(node);
      ts.forEachChild(node, visit);
    };
    files.forEach(visit);
    return only(found, `call of ${name}`);
  }

  return { mainFunctionNode, mainFunctionNodes, mainFunctions, topLevelStatement, innerStatement, mainConstants, findCall };
}

export const {
  mainFunctionNode, mainFunctionNodes, mainFunctions, topLevelStatement, innerStatement, mainConstants, findCall,
} = sourceLocator(Object.fromEntries(MAIN_LIFECYCLE_SOURCES.map(path =>
  [path, readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')])));
