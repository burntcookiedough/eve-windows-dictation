import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS } from '../src/shared/types.js';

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

/**
 * Markup in the normal flow: everything outside collapsible SettingsGroup
 * disclosures (Advanced, Troubleshooting). A group that is always open counts.
 */
function withoutDisclosures(markup: string): string {
  let result = '';
  const collapsed: boolean[] = [];
  let index = 0;
  for (const match of markup.matchAll(/<SettingsGroup\b|<\/SettingsGroup>/g)) {
    if (match.index < index) continue;
    if (!collapsed.includes(true)) result += markup.slice(index, match.index);
    if (match[0] === '</SettingsGroup>') {
      collapsed.pop();
      index = match.index + match[0].length;
      continue;
    }
    // Find the end of the opening tag, ignoring `>` inside {expressions}.
    let braces = 0;
    let end = match.index;
    for (; end < markup.length; end++) {
      if (markup[end] === '{') braces += 1;
      else if (markup[end] === '}') braces -= 1;
      else if (markup[end] === '>' && braces === 0) break;
    }
    collapsed.push(/\scollapsible\b(?!\s*=\s*\{?\s*false)/.test(markup.slice(match.index, end)));
    index = end + 1;
  }
  return result + (collapsed.includes(true) ? '' : markup.slice(index));
}

describe('Settings layout', () => {
  const view = readFileSync(join(appRoot, 'src/renderer/app/views/SettingsView.svelte'), 'utf8');
  const page = view.slice(view.indexOf('<PrimaryPage'), view.indexOf('</PrimaryPage>'));

  const primary = withoutDisclosures(page);
  const primaryControls = (primary.match(/<SettingsRow\b/g)?.length ?? 0) + (primary.match(/data-gpu-pack-card/g)?.length ?? 0);

  test('shows at most 12 primary controls', () => {
    for (const label of ['Quick', 'Long', 'Shortcut', 'Microphone', 'Text', 'Delivery', 'Vocabulary', 'Speech model',
      'Open at login', 'Start in tray', 'Appearance']) {
      expect(primary).toContain(`<SettingsRow label="${label}"`);
    }
    expect(primary).toContain('data-gpu-pack-card');
    expect(primaryControls).toBeLessThanOrEqual(12);
  });

  test('counts controls in always-open groups and skips only collapsible ones', () => {
    const markup = [
      '<SettingsRow label="Top" />',
      '<SettingsGroup title="Shown" open={a > b}><SettingsRow label="Shown row" /></SettingsGroup>',
      '<SettingsGroup title="Hidden" collapsible summary={x}>',
      '  <SettingsRow label="Hidden row" />',
      '  <SettingsGroup title="Nested"><SettingsRow label="Nested row" /></SettingsGroup>',
      '</SettingsGroup>',
      '<SettingsRow label="Bottom" />',
    ].join('\n');
    const visible = withoutDisclosures(markup);

    expect(visible.match(/<SettingsRow label="[^"]+"/g)).toEqual([
      '<SettingsRow label="Top"', '<SettingsRow label="Shown row"', '<SettingsRow label="Bottom"',
    ]);
  });

  test('keeps engine internals in Troubleshooting', () => {
    for (const internal of ['label="Device"', 'label="Precision"', 'label="Server"', '<ServerView embedded />']) {
      expect(page).toContain(internal);
      expect(primary).not.toContain(internal);
    }
    // Troubleshooting is its own disclosure beside Advanced, not nested inside it.
    const advancedToTroubleshooting = page.slice(page.indexOf('title="Advanced"'), page.indexOf('title="Troubleshooting"'));
    expect(advancedToTroubleshooting).toContain('</SettingsGroup>');
    const troubleshooting = page.slice(page.indexOf('title="Troubleshooting"'));
    for (const internal of ['label="Device"', 'label="Precision"', 'onclick={restartServer}', '<ServerView embedded />']) {
      expect(troubleshooting).toContain(internal);
    }
  });
});
