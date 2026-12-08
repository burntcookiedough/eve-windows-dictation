import { expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { sourceLocator, transpileMain } from './support/main-source';

// Lifecycle code spans modules: moved declarations gain `export`, and a copy left
// behind must not be probed by mistake.
const locator = sourceLocator({
  'index.ts': `
    function startApplication() { register(() => answer()); }
    function twice() {}
  `,
  'dictation.ts': `
    export const DWELL_MS = 40;
    export function answer() { return DWELL_MS + 2; }
    function twice() {}
  `,
});

test('exported declarations from any source run as one vm script', () => {
  const script = transpileMain(...locator.mainConstants('DWELL_'))
    + locator.mainFunctions('startApplication', 'answer')
    + transpileMain('let seen;', 'function register(callback) { seen = callback(); }')
    + transpileMain(locator.innerStatement('startApplication', 'register('));
  expect(runInNewContext(`${script}\nseen;`, {})).toBe(42);
  expect(locator.findCall('answer').getText()).toBe('answer()');
});

test('a missing or duplicated target throws instead of probing a partial script', () => {
  expect(() => locator.mainFunctions('answer', 'gone')).toThrow('function gone in the main sources, found 0');
  expect(() => locator.mainFunctions('twice')).toThrow('function twice in the main sources, found 2');
  expect(() => locator.topLevelStatement('function twice')).toThrow('found 2');
  expect(() => locator.innerStatement('startApplication', 'gone(')).toThrow('found 0');
  expect(() => locator.mainConstants('GONE_')).toThrow('GONE_');
  expect(() => locator.findCall('gone')).toThrow('call of gone in the main sources, found 0');
});
