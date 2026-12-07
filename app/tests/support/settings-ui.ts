import { readFileSync } from 'node:fs';
import type { Component } from 'svelte';
import { compile, parse, parseCss } from 'svelte/compiler';
import { render } from 'svelte/server';
import type { EngineStatus, ModelCatalogItem } from '../../src/shared/types';
import { loadSvelte } from './load-svelte';

declare global {
  var eveUi: {
    clicks: Array<() => unknown>;
    dropdowns: Array<{ label: string; onchange: (value: string) => void }>;
    loaded: boolean;
    engine?: object;
    sheetDraft: string | null;
  };
}

export const CATALOG: ModelCatalogItem[] = [
  { model: 'large-v3-turbo', label: 'Recommended Multilingual', summary: '', repo_id: 'example/large-v3-turbo', size_gb: 1.5, language_label: 'Multilingual', languages: ['en'], supports_hotwords: true },
  { model: 'large-v3', label: 'Maximum Multilingual Accuracy', summary: '', repo_id: 'example/large-v3', size_gb: 2.9, language_label: 'Multilingual', languages: ['en'], supports_hotwords: true },
  { model: 'small', label: 'Lightweight', summary: '', repo_id: 'example/small', size_gb: 0.5, language_label: 'Multilingual', languages: ['en'], supports_hotwords: true },
];

const option = (value: string | null, label: string) => ({ value, label });

/** A synthetic `/settings` response; `values` are the committed settings. */
export function serverResponse(
  values: Record<string, unknown> = {},
  engineStatus: EngineStatus = { current: 'whisper', status: 'ready' },
  reloadStarted = false,
) {
  const committed: Record<string, unknown> = { whisper_model: 'large-v3-turbo', whisper_language: null, whisper_device: 'cpu', whisper_compute_type: 'int8', ...values };
  const setting = (key: string, label: string, options: object[]) => ({ value: committed[key], label, options });
  return {
    settings: {
      whisper_model: setting('whisper_model', 'Model', []),
      whisper_language: setting('whisper_language', 'Language hint', [option(null, 'Any'), option('fr', 'French')]),
      whisper_device: setting('whisper_device', 'Device', [option('cpu', 'CPU'), option('cuda', 'GPU')]),
      whisper_compute_type: setting('whisper_compute_type', 'Precision', [option('int8', 'int8'), option('float16', 'float16')]),
    },
    model_catalog: CATALOG,
    engine_status: engineStatus,
    reload_started: reloadStarted,
  };
}

function replaceOnce(source: string, search: string, replacement: string): string {
  if (!source.includes(search)) throw new Error(`Test seam not found: ${search}`);
  return source.replace(search, () => replacement);
}

/** A server render drops event handlers, so keep each `onclick` and tag its element with the index. */
function keepClickHandlers(source: string): string {
  const handlers: Array<{ start: number; end: number; expression: string }> = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const { type, name, start, end, value } = node as { type?: string; name?: string; start: number; end: number; value?: { expression?: { start: number; end: number } } };
    if (type === 'Attribute' && name === 'onclick' && value?.expression) {
      handlers.push({ start, end, expression: source.slice(value.expression.start, value.expression.end) });
      return;
    }
    Object.values(node).forEach(visit);
  };
  visit(parse(source, { modern: true }).fragment);
  return handlers.sort((a, b) => b.start - a.start).reduce(
    (result, { start, end, expression }) => `${result.slice(0, start)}data-click={globalThis.eveUi.clicks.push(${expression}) - 1}${result.slice(end)}`,
    source,
  );
}

function transform(source: string, file: string): string {
  if (file.endsWith('settings-store.svelte.ts')) {
    return replaceOnce(source, 'let settingsLoaded = $state(false);', 'let settingsLoaded = $state(globalThis.eveUi.loaded);');
  }
  if (!file.endsWith('.svelte')) return source;
  let seeded = keepClickHandlers(source);
  if (file.endsWith('SettingsView.svelte')) {
    seeded = replaceOnce(seeded, 'const engine = createEngineSettings();', 'const engine = globalThis.eveUi.engine ?? createEngineSettings();');
  }
  // A server render runs no effects: run the disclosure's, which opens it for attention.
  if (file.endsWith('SettingsGroup.svelte')) {
    seeded = replaceOnce(seeded, '$effect(', '((run: () => void) => run())(');
  }
  if (file.endsWith('EveDropdown.svelte')) {
    seeded = replaceOnce(seeded, '</script>', 'globalThis.eveUi.dropdowns.push({ label, onchange });\n</script>');
  }
  if (file.endsWith('SpeechModelSelectionSheet.svelte')) {
    seeded = replaceOnce(seeded, '</script>', 'draftPresetId = globalThis.eveUi.sheetDraft;\n</script>');
  }
  return seeded;
}

/** Visible text of a markup fragment. */
export const textOf = (markup: string) => markup.split(/<[^>]*>/).join('').replace(/\s+/g, ' ').trim();

export function renderedPage(markup: string, clicks: Array<() => unknown> = [], dropdowns: typeof globalThis.eveUi.dropdowns = []) {
  const buttons = [...markup.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(([, attributes, inner]) => ({
    name: attributes!.match(/aria-label="([^"]*)"/)?.[1] ?? textOf(inner!),
    disabled: /\sdisabled\b/.test(attributes!),
    handler: attributes!.match(/data-click="(\d+)"/)?.[1],
  }));
  /** The button with this accessible name, or undefined when it is not offered. */
  const button = (name: string) => buttons.find((candidate) => candidate.name === name);
  return {
    markup,
    button,
    /** Press a button as a browser would: a disabled one does nothing. */
    click(name: string): unknown {
      const found = button(name);
      if (!found) throw new Error(`No button named "${name}"`);
      if (found.disabled) return undefined;
      if (found.handler === undefined) throw new Error(`Button "${name}" does nothing`);
      return clicks[Number(found.handler)]!();
    },
    choose(label: string, value: string): void {
      const found = dropdowns.find((dropdown) => dropdown.label === label);
      if (!found) throw new Error(`No dropdown named "${label}"`);
      found.onchange(value);
    },
    disclosure(headingId: string) {
      const block = markup.split(/(?=<details\b)/).find((part) => part.startsWith('<details') && part.includes(`id="${headingId}"`));
      if (!block) throw new Error(`No disclosure "${headingId}"`);
      return {
        open: /^<details[^>]*\sopen\b/.test(block),
        summary: textOf(block.match(/<p data-settings-summary[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? ''),
      };
    },
  };
}

/** Server-render a production component from `src/renderer/app/`. */
export async function loadSettingsUi(path: string) {
  const { module, dispose } = await loadSvelte<{ default: Component<Record<string, unknown>> }>(
    new URL(`../../src/renderer/app/${path}`, import.meta.url),
    { generate: 'server', transform },
  );
  return {
    dispose,
    render(
      props: Record<string, unknown> = {},
      { loaded = true, engine, sheetDraft = null }: { loaded?: boolean; engine?: object; sheetDraft?: string | null } = {},
    ) {
      // The page starts the engine effects itself; an injected controller already owns its own.
      const injected = engine && Object.create(engine, { watch: { value: () => {} } }) as object;
      globalThis.eveUi = { clicks: [], dropdowns: [], loaded, engine: injected, sheetDraft };
      const markup = render(module.default, { props }).body;
      return renderedPage(markup, globalThis.eveUi.clicks, globalThis.eveUi.dropdowns);
    },
  };
}

export type SettingsUi = Awaited<ReturnType<typeof loadSettingsUi>>;

/** Rules of the stylesheet a component ships, with Svelte's scoping classes removed. */
export function componentStyles(path: string) {
  const file = new URL(`../../src/renderer/app/${path}`, import.meta.url);
  const css = compile(readFileSync(file, 'utf8'), { filename: file.pathname, css: 'external', generate: 'server' }).css!.code;
  const rules: Array<{ selector: string; media: string; declarations: Record<string, string> }> = [];
  type Node = { type: string; name?: string; prelude?: unknown; property?: string; value?: string; block?: { children: Node[] } };
  const visit = (nodes: Node[], media: string): void => {
    for (const node of nodes) {
      if (node.type === 'Atrule') visit(node.block?.children ?? [], String(node.prelude));
      if (node.type !== 'Rule') continue;
      const { start, end } = node.prelude as { start: number; end: number };
      const declarations = Object.fromEntries(node.block!.children.filter((child) => child.type === 'Declaration').map((child) => [child.property!, child.value!]));
      for (const selector of css.slice(start, end).split(',')) {
        rules.push({ selector: selector.replace(/:where\(\.svelte-[a-z0-9]+\)|\.svelte-[a-z0-9]+/g, '').trim(), media, declarations });
      }
    }
  };
  visit(parseCss(css).children as unknown as Node[], '');
  return rules;
}
