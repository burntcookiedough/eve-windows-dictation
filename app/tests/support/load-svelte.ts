import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile, compileModule } from 'svelte/compiler';
import ts from 'typescript';

const appRoot = resolve(import.meta.dir, '../..');
const svelteClient = join(dirname(Bun.resolveSync('svelte/package.json', appRoot)), 'src/index-client.js');

export interface LoadSvelteOptions {
  /** `client` runs state and effects; `server` renders markup with `svelte/server`. */
  generate: 'client' | 'server';
  /** Rewrite a production source before compiling it, for example to expose a seed. */
  transform?: (source: string, file: string) => string;
  /** Rewrite the compiled JavaScript of a file. */
  rewrite?: (code: string, file: string) => string;
}

function sourceFile(path: string): string {
  const found = [path, `${path}.ts`, path.replace(/\.js$/, '.ts')].find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  if (!found) throw new Error(`Cannot resolve ${path}`);
  return found;
}

/**
 * Import a production `.svelte` or `.svelte.ts` file without a bundler. Plain
 * TypeScript dependencies are imported as-is, so tests share their stores.
 */
export async function loadSvelte<T>(entry: URL, { generate, transform, rewrite }: LoadSvelteOptions) {
  const directory = mkdtempSync(join(tmpdir(), 'eve-svelte-'));
  const compiled = new Map<string, string>();
  const stylesheet = join(directory, 'stylesheet.mjs');
  writeFileSync(stylesheet, '');

  function specifierUrl(specifier: string, importer: string): string {
    if (specifier.endsWith('.css')) return pathToFileURL(stylesheet).href;
    const alias = specifier.match(/^\$(lib|shared)\/(.*)$/);
    if (alias) {
      const root = alias[1] === 'lib' ? 'src/renderer/lib' : 'src/shared';
      return moduleUrl(sourceFile(join(appRoot, root, alias[2]!)));
    }
    if (specifier.startsWith('.')) return moduleUrl(sourceFile(resolve(dirname(importer), specifier)));
    if (specifier === 'svelte' && generate === 'client') return pathToFileURL(svelteClient).href;
    return import.meta.resolve(specifier);
  }

  function moduleUrl(file: string): string {
    const isComponent = file.endsWith('.svelte');
    if (!isComponent && !file.endsWith('.svelte.ts')) return pathToFileURL(file).href;
    const existing = compiled.get(file);
    if (existing) return existing;
    const output = join(directory, `module-${compiled.size}.mjs`);
    compiled.set(file, pathToFileURL(output).href);

    const original = readFileSync(file, 'utf8');
    const source = transform ? transform(original, file) : original;
    const code = isComponent
      ? compile(source, { generate, filename: file, css: 'external' }).js.code
      : compileModule(
          ts.transpileModule(source, {
            compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
          }).outputText,
          { generate, filename: file.replace(/\.ts$/, '.js') },
        ).js.code;
    writeFileSync(output, (rewrite ? rewrite(code, file) : code).replace(
      // Static imports and re-exports only; markup strings never match this shape.
      /^(import\s*(?:[\w$*{},\s]+?\bfrom\s*)?|export\s*[\w$*{},\s]+?\bfrom\s*)(['"])([^'"\n]+)\2/gm,
      (_match, head: string, quote: string, specifier: string) => `${head}${quote}${specifierUrl(specifier, file)}${quote}`,
    ));
    return compiled.get(file)!;
  }

  const module = (await import(moduleUrl(fileURLToPath(entry)))) as T;
  return { module, dispose: () => rmSync(directory, { recursive: true, force: true }) };
}
