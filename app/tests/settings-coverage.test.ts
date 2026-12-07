import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS } from '../src/shared/types.js';
import { loadEngineSettings } from './support/engine-settings-probe';
import { loadSettingsUi, serverResponse, type SettingsUi } from './support/settings-ui';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const mainRoot = join(appRoot, 'src', 'main');

// Storing, typing and migrating a key is not reading it.
const NOT_READERS = new Set(['services/settings.ts', 'services/settings-migration.ts', 'preload/main.ts']);

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

/** Drop log calls: a value that is only logged does not change behavior. */
function withoutLogCalls(source: string): string {
  let result = '';
  let index = 0;
  for (const match of source.matchAll(/\blog\.(?:debug|info|warn|error)\(/g)) {
    if (match.index < index) continue;
    result += source.slice(index, match.index);
    let depth = 0;
    let quote: string | null = null;
    let end = match.index + match[0].length - 1;
    for (; end < source.length; end++) {
      const char = source[end];
      if (quote) {
        if (char === '\\') end += 1; // Skip the escaped character.
        else if (char === quote) quote = null;
      } else if (char === "'" || char === '"' || char === '`') quote = char;
      else if (char === '(') depth += 1;
      else if (char === ')' && --depth === 0) break;
    }
    index = end + 1;
  }
  return result + source.slice(index);
}

const mainSources = sourceFiles(mainRoot)
  .filter((path) => !NOT_READERS.has(relative(mainRoot, path).split(sep).join('/')))
  .map((path) => withoutLogCalls(readFileSync(path, 'utf8')));

/**
 * A read must come from the settings themselves: a settings object, getSetting,
 * or a destructured getSettings(). IPC validation (`key === 'x' && ...`) does not
 * count; a handler block that acts on a changed key (`if (key === 'x') {`) does.
 */
function readsSetting(source: string, key: string): boolean {
  return [
    new RegExp(String.raw`\bsettings\.${key}\b(?!\s*=(?!=))`),
    new RegExp(String.raw`\bgetSetting\('${key}'\)`),
    new RegExp(String.raw`\{[^}]*\b${key}\b[^}]*\}\s*=\s*getSettings\(\)`),
    new RegExp(String.raw`\bif \(key === '${key}'\) \{`),
  ].some((form) => form.test(source));
}

function unreadSettings(keys: readonly string[], sources: readonly string[]): string[] {
  return keys.filter((key) => !sources.some((source) => readsSetting(source, key)));
}

// A dead setting has no behavior to exercise, so this one check reads the main
// process sources: it fails for a saved key that nothing ever reads.
describe('Settings keys', () => {
  test('every saved setting changes behavior somewhere in the main process', () => {
    expect(unreadSettings(Object.keys(DEFAULT_SETTINGS), mainSources)).toEqual([]);
  });

  test('the reader check reports a key that is only stored and written', () => {
    const writerOnly = "updateSetting('exampleUnreadSetting', true); store.set('exampleUnreadSetting', true);";
    expect(unreadSettings(['exampleUnreadSetting'], [...mainSources, writerOnly])).toEqual(['exampleUnreadSetting']);
    expect(unreadSettings(['exampleUnreadSetting'], ['if (settings.exampleUnreadSetting) run();'])).toEqual([]);
  });

  test('removes a log call whose strings contain parentheses', () => {
    const source = [
      "log.info('Closing ) early', { exampleUnreadSetting: settings.exampleUnreadSetting });",
      'log.warn("unbalanced ( text", `template ) ${f(1)}`);',
      "if (settings.realReader) run();",
    ].join('\n');
    const stripped = withoutLogCalls(source);

    expect(unreadSettings(['exampleUnreadSetting', 'realReader'], [stripped])).toEqual(['exampleUnreadSetting']);
    expect(stripped).toContain('if (settings.realReader) run();');
  });

  test('a logged or validated value is not a reader', () => {
    const notReaders = withoutLogCalls([
      "log.debug('Post-processing', { exampleUnreadSetting: settings.exampleUnreadSetting, nested: f(1) });",
      "if (key === 'exampleUnreadSetting' && typeof value !== 'boolean') throw new TypeError('Invalid');",
      'const outcome = result.exampleUnreadSetting;',
    ].join('\n'));
    expect(unreadSettings(['exampleUnreadSetting'], [notReaders])).toEqual(['exampleUnreadSetting']);
  });
});

/** Rendered markup in the normal flow: everything outside collapsed disclosures. */
function outsideDisclosures(markup: string): string {
  let depth = 0;
  return markup.split(/(<details\b|<\/details>)/).filter((part) => {
    if (part === '<details') depth += 1;
    else if (part === '</details>') depth -= 1;
    else return depth === 0;
    return false;
  }).join('');
}

describe('Settings layout', () => {
  let settings: SettingsUi;
  let engine: Awaited<ReturnType<typeof loadEngineSettings>>;
  beforeAll(async () => {
    settings = await loadSettingsUi('views/SettingsView.svelte');
    engine = await loadEngineSettings();
  });
  afterAll(() => {
    settings?.dispose();
    engine?.unload();
  });

  /** The scrolling page, without the sheets mounted after it. */
  async function renderedSettings(status: 'running' | 'stopped') {
    const serverState = status === 'running'
      ? { status, managed: true, engineStatus: { current: 'whisper', status: 'ready' as const } }
      : { status, managed: true };
    const { controller, dispose } = engine.create({ getServerSettings: async () => serverResponse() }, { serverState });
    try {
      if (status === 'running') expect(await controller.loadServerSettings()).toBeTrue();
      return settings.render({}, { engine: controller }).markup.split('<div class="sheet-layer')[0]!;
    } finally {
      dispose();
    }
  }

  const rows = (markup: string) => [...markup.matchAll(/<span class="settings-row-label[^"]*">([^<]*)<\/span>/g)].map(([, label]) => label);

  test('shows at most 12 primary controls', async () => {
    for (const status of ['running', 'stopped'] as const) {
      const primary = outsideDisclosures(await renderedSettings(status));
      for (const label of ['Quick', 'Long', 'Shortcut', 'Microphone', 'Text', 'Delivery', 'Vocabulary', 'Speech model',
        'Open at login', 'Start in tray', 'Appearance']) {
        expect(rows(primary)).toContain(label);
      }
      const gpuCards = primary.match(/data-gpu-pack-card/g)?.length ?? 0;
      expect(gpuCards).toBe(1);
      expect(rows(primary).length + gpuCards).toBeLessThanOrEqual(12);
    }
  });

  test('keeps engine internals in Troubleshooting', async () => {
    const page = await renderedSettings('running');
    const primary = outsideDisclosures(page);
    const heading = page.indexOf('id="troubleshooting-heading"');
    const start = page.lastIndexOf('<details', heading);
    // Troubleshooting is its own disclosure beside Advanced, not nested inside it.
    expect(page.slice(0, start)).toContain('id="advanced-settings-heading"');
    expect(page.slice(0, start).match(/<details\b/g)).toHaveLength(page.slice(0, start).match(/<\/details>/g)!.length);

    const troubleshooting = page.slice(start, page.indexOf('id="settings-app"'));
    for (const internal of ['Device', 'Precision', 'Server']) {
      expect(rows(troubleshooting)).toContain(internal);
      expect(rows(primary)).not.toContain(internal);
    }
    for (const internal of ['aria-label="Restart managed speech server"', 'data-server-view']) {
      expect(troubleshooting).toContain(internal);
      expect(primary).not.toContain(internal);
    }
  });
});
