import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const appRoot = resolve(import.meta.dir, '../..');
const viewsRoot = join(appRoot, 'src/renderer/app/views');

/** Every file of the Settings surface, relative to `app/`. */
export const SETTINGS_SURFACE_FILES = [
  'src/renderer/app/views/SettingsView.svelte',
  ...readdirSync(join(viewsRoot, 'settings')).map((name) => `src/renderer/app/views/settings/${name}`),
];
