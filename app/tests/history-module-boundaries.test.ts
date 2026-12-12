import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const services = path.resolve(import.meta.dir, '../src/main/services');
const historyModules = readdirSync(services).filter((name) => /^history(?:-.*)?\.ts$/.test(name));
const ledger = 'history-insights-ledger.ts';
const facade = 'history.ts';

function parseModule(name: string): ts.SourceFile {
  const source = readFileSync(path.join(services, name), 'utf8');
  return ts.createSourceFile(name, source, ts.ScriptTarget.Latest);
}

test('production History modules form an acyclic graph behind the facade', () => {
  const graph = new Map(historyModules.map((name) => {
    const imports: string[] = [];
    for (const statement of parseModule(name).statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith('.')) continue;
      const relativePath = path.relative(services, path.resolve(services, specifier.text));
      const target = path.extname(relativePath) ? relativePath.replace(/\.js$/, '.ts') : `${relativePath}.ts`;
      if (historyModules.includes(target)) imports.push(target);
    }
    expect(imports, name).not.toContain(facade);
    return [name, imports] as const;
  }));

  const visited = new Set<string>();
  function visit(name: string, ancestors: string[]) {
    expect(ancestors, [...ancestors, name].join(' → ')).not.toContain(name);
    if (visited.has(name)) return;
    for (const dependency of graph.get(name) ?? []) visit(dependency, [...ancestors, name]);
    visited.add(name);
  }
  for (const name of historyModules) visit(name, []);
});

test('the ledger owns all Insights table and index references', () => {
  for (const name of historyModules) {
    if (name === ledger) continue;
    function visit(node: ts.Node): void {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
        expect(node.text, name).not.toMatch(/insights_/i);
      }
      ts.forEachChild(node, visit);
    }
    visit(parseModule(name));
  }
});
