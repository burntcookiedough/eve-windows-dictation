import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const appRoot = resolve(import.meta.dir, '../..');
const viewsRoot = join(appRoot, 'src/renderer/app/views');

/** Every file of the Settings surface, relative to `app/`. */
export const SETTINGS_SURFACE_FILES = [
  'src/renderer/app/views/SettingsView.svelte',
  ...readdirSync(join(viewsRoot, 'settings')).map((name) => `src/renderer/app/views/settings/${name}`),
];

const read = (file: string) => readFileSync(file, 'utf8');

/** The Settings view's markup with its section and sheet components inlined where they are used. */
export function settingsMarkup(file = join(viewsRoot, 'SettingsView.svelte')): string {
  const source = read(file);
  let markup = source.replace(/<script[\s\S]*?<\/script>/, '').replace(/<style>[\s\S]*<\/style>/, '');
  // Only siblings from the split (`./`); shared components and ServerView stay as tags.
  for (const [, name, path] of source.matchAll(/import (\w+) from '(\.\/[^']+\.svelte)';/g)) {
    markup = markup.replace(
      new RegExp(`<${name}\\b(?:[^>{]|\\{[^}]*\\})*/>`, 'g'),
      () => settingsMarkup(resolve(file, '..', path!)),
    );
  }
  return markup;
}

/** Scripts, modules and styles of the whole surface, followed by its composed markup. */
export function settingsSource(): string {
  const code = SETTINGS_SURFACE_FILES.map((relative) => {
    const source = read(join(appRoot, relative));
    if (!relative.endsWith('.svelte')) return source;
    return [...source.matchAll(/<(script|style)\b[\s\S]*?<\/\1>/g)].map(([block]) => block).join('\n');
  });
  return [...code, settingsMarkup()].join('\n');
}
