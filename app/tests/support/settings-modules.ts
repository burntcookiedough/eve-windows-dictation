import { loadSvelte } from './load-svelte';

declare global {
  var eveTestToast: (message: string, type?: string) => void;
}

// Record toasts through `globalThis.eveTestToast` instead of the live toast store.
const TOAST_STUB = 'export function toast(message: string, type?: string) { globalThis.eveTestToast(message, type); }';

/** Import one of the Settings state modules from `views/settings/`. */
export function loadSettingsModule<T>(name: string) {
  return loadSvelte<T>(new URL(`../../src/renderer/app/views/settings/${name}`, import.meta.url), {
    generate: 'client',
    transform: (source, file) => (file.endsWith('toast.svelte.ts') ? TOAST_STUB : source),
  });
}
