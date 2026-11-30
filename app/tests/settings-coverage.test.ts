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

const mainSources = sourceFiles(mainRoot)
  .filter((path) => !NOT_READERS.has(relative(mainRoot, path).split(sep).join('/')))
  .map((path) => readFileSync(path, 'utf8'));

function readsSetting(source: string, key: string): boolean {
  return [
    new RegExp(String.raw`\.${key}\b(?!\s*=(?!=))`), // settings.key, not an assignment
    new RegExp(String.raw`getSetting\('${key}'\)`),
    new RegExp(String.raw`\{[^}]*\b${key}\b[^}]*\}\s*=\s*getSettings\(\)`), // const { key } = getSettings()
    new RegExp(String.raw`key === '${key}'`), // acted on when the setting changes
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
});

describe('Settings layout', () => {
  const view = readFileSync(join(appRoot, 'src/renderer/app/views/SettingsView.svelte'), 'utf8');
  const page = view.slice(view.indexOf('<PrimaryPage'), view.indexOf('</PrimaryPage>'));

  // Collapsed disclosures (Advanced, Troubleshooting) are not part of the normal flow.
  function withoutDisclosures(markup: string): string {
    let result = '';
    let depth = 0;
    for (const token of markup.split(/(<SettingsGroup\b|<\/SettingsGroup>)/)) {
      if (token === '<SettingsGroup') depth += 1;
      else if (token === '</SettingsGroup>') depth -= 1;
      else if (depth === 0) result += token;
    }
    return result;
  }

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

  test('keeps engine internals in Troubleshooting', () => {
    for (const internal of ['label="Device"', 'label="Precision"', 'label="Server"', '<ServerView embedded />']) {
      expect(page).toContain(internal);
      expect(primary).not.toContain(internal);
    }
    const troubleshooting = page.slice(page.indexOf('title="Troubleshooting"'));
    for (const internal of ['label="Device"', 'label="Precision"', 'onclick={restartServer}', '<ServerView embedded />']) {
      expect(troubleshooting).toContain(internal);
    }
  });
});
