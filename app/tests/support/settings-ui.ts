import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { Component } from 'svelte';
import { compile, parse, parseCss } from 'svelte/compiler';
import { render } from 'svelte/server';
import type { EngineStatus, ModelCatalogItem } from '../../src/shared/types';
import { loadSvelte } from './load-svelte';

type Dropdown = {
  label: string;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  disabled: boolean;
  onchange: (value: string) => void;
};
type Handler = (event?: object) => unknown;
/** Log state of `ServerView`, which production fills from IPC after mounting. */
export type ServerLogSeed = { state: 'loading' | 'ready' | 'error'; entries?: object[]; open?: boolean };

declare global {
  var eveUi: {
    handlers: Handler[];
    dropdowns: Dropdown[];
    effects: Array<() => void>;
    loaded: boolean;
    engine?: object;
    sheetDraft: string | null;
    devicesLoading: boolean;
    logs: ServerLogSeed;
    /** The sheet the Settings page starts with, and the one it has open now. */
    openSheet: string | null;
    activeSheet?: () => string | null;
    /** The last rendered bottom sheet, which has no DOM and gets no new props. */
    sheet?: { attach: (panel: object) => void; setOpen: (open: boolean) => void };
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

export function replaceOnce(source: string, search: string, replacement: string): string {
  if (!source.includes(search)) throw new Error(`Test seam not found: ${search}`);
  return source.replace(search, () => replacement);
}

/** A server render drops event handlers, so keep each one and tag its element with the index. */
export function keepHandlers(source: string): string {
  const handlers: Array<{ start: number; end: number; tag: string; expression: string }> = [];
  type Node = { type?: string; name?: string; start: number; end: number; value?: { expression?: { start: number; end: number } }; attributes?: Node[] };
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const { type, attributes } = node as Node;
    // Only real elements: `<svelte:window>` and component props cannot take a data attribute.
    if (type === 'RegularElement') {
      for (const { name, start, end, value } of attributes ?? []) {
        if (!['onclick', 'onkeydown', 'onchange', 'oninput'].includes(name!) || !value?.expression) continue;
        handlers.push({ start, end, tag: `data-${name.slice(2)}`, expression: source.slice(value.expression.start, value.expression.end) });
      }
    }
    Object.values(node).forEach(visit);
  };
  visit(parse(source, { modern: true }).fragment);
  return handlers.sort((a, b) => b.start - a.start).reduce(
    (result, { start, end, tag, expression }) => `${result.slice(0, start)}${tag}={globalThis.eveUi.handlers.push(${expression}) - 1}${result.slice(end)}`,
    source,
  );
}

const inScript = (source: string, code: string) => replaceOnce(source, '</script>', `${code}\n</script>`);
// A server render runs no effects: a test can run these when it wants to.
const holdEffect = (source: string) => replaceOnce(source, '$effect(', 'globalThis.eveUi.effects.push(');

/** The few places a server render needs help to reach a state or to act on it. */
const SEAMS: Record<string, (source: string) => string> = {
  'settings-store.svelte.ts': (source) => replaceOnce(source, 'let settingsLoaded = $state(false);', 'let settingsLoaded = $state(globalThis.eveUi.loaded);'),
  'SettingsView.svelte': (source) => inScript(
    replaceOnce(
      replaceOnce(source, 'const engine = createEngineSettings();', 'const engine = globalThis.eveUi.engine ?? createEngineSettings();'),
      "'removeModels' | null>(null);",
      "'removeModels' | null>(globalThis.eveUi.openSheet as 'model' | null);",
    ),
    'globalThis.eveUi.activeSheet = () => activeSheet;',
  ),
  'DictationSettings.svelte': (source) => replaceOnce(source, 'let isLoadingDevices = $state(true);', 'let isLoadingDevices = $state(globalThis.eveUi.devicesLoading);'),
  // Run the disclosure's effect inline: it is what opens a section that needs attention.
  'SettingsGroup.svelte': (source) => replaceOnce(source, '$effect(', '((run: () => void) => run())('),
  'SettingsBottomSheet.svelte': (source) => inScript(
    holdEffect(source),
    'globalThis.eveUi.sheet = { attach: (element: HTMLElement) => { panel = element; }, setOpen: (value: boolean) => { open = value; } };',
  ),
  'HotkeyCaptureModal.svelte': holdEffect,
  'EveDropdown.svelte': (source) => inScript(source, 'globalThis.eveUi.dropdowns.push({ label, options, disabled, onchange });'),
  'SpeechModelSelectionSheet.svelte': (source) => inScript(source, 'draftPresetId = globalThis.eveUi.sheetDraft;'),
  'ServerView.svelte': (source) => [
    ['let logs = $state<ServerLogEntry[]>([]);', 'let logs = $state((globalThis.eveUi.logs.entries ?? []) as ServerLogEntry[]);'],
    ["let logsLoadState = $state<ServerLogLoadState>('loading');", 'let logsLoadState = $state(globalThis.eveUi.logs.state as ServerLogLoadState);'],
    ['let showLogs = $state(false);', 'let showLogs = $state(globalThis.eveUi.logs.open ?? false);'],
  ].reduce((result, [search, replacement]) => replaceOnce(result, search!, replacement!), source),
};

function transform(source: string, file: string): string {
  const kept = file.endsWith('.svelte') ? keepHandlers(source) : source;
  return SEAMS[basename(file)]?.(kept) ?? kept;
}

/** Visible text of a markup fragment. */
export const textOf = (markup: string) => markup.split(/<[^>]*>/).join('').replace(/\s+/g, ' ').trim();

export function renderedPage(markup: string, handlers: Handler[] = [], dropdowns: Dropdown[] = []) {
  const buttons = [...markup.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(([, attributes, inner]) => ({
    name: attributes!.match(/aria-label="([^"]*)"/)?.[1] ?? textOf(inner!),
    disabled: /\sdisabled\b/.test(attributes!),
    handler: attributes!.match(/data-click="(\d+)"/)?.[1],
  }));
  /** The button with this accessible name, or undefined when it is not offered. */
  const button = (name: string | RegExp) => buttons.find((candidate) => (typeof name === 'string' ? candidate.name === name : name.test(candidate.name)));
  const dropdown = (label: string) => {
    const found = dropdowns.find((candidate) => candidate.label === label);
    if (!found) throw new Error(`No dropdown named "${label}"`);
    return found;
  };
  /** Send an event to the element whose opening tag contains `attribute`. */
  const send = (attribute: string, type: 'keydown' | 'change' | 'input', event: object): void => {
    const index = (markup.match(/<[a-z]+\b[^>]*>/g) ?? [])
      .find((tag) => tag.includes(attribute) && tag.includes(`data-${type}=`))
      ?.match(new RegExp(`data-${type}="(\\d+)"`))?.[1];
    if (index === undefined) throw new Error(`Nothing with ${attribute} listens for ${type}`);
    handlers[Number(index)]!(event);
  };
  return {
    markup,
    button,
    dropdown,
    send,
    /** Press a button as a browser would: a disabled one does nothing. */
    click(name: string | RegExp): unknown {
      const found = button(name);
      if (!found) throw new Error(`No button named "${name}"`);
      if (found.disabled) return undefined;
      if (found.handler === undefined) throw new Error(`Button "${name}" does nothing`);
      return handlers[Number(found.handler)]!();
    },
    /** Send a key to the element whose opening tag contains `attribute`. */
    keydown: (attribute: string, event: object) => send(attribute, 'keydown', event),
    /** Pick an option as a user could: only an offered one, and nothing while disabled. */
    choose(label: string, value: string): void {
      const found = dropdown(label);
      if (found.disabled) return;
      const option = found.options.find((candidate) => candidate.value === value);
      if (!option) throw new Error(`Dropdown "${label}" does not offer "${value}"`);
      if (!option.disabled) found.onchange(value);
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
      { loaded = true, engine, openSheet = null, sheetDraft = null, devicesLoading = false, logs = { state: 'loading' } }: {
        loaded?: boolean; engine?: object; openSheet?: string | null; sheetDraft?: string | null; devicesLoading?: boolean; logs?: ServerLogSeed;
      } = {},
    ) {
      // The page starts the engine effects itself; an injected controller already owns its own.
      const injected = engine && Object.create(engine, { watch: { value: () => {} } }) as object;
      globalThis.eveUi = { handlers: [], dropdowns: [], effects: [], loaded, engine: injected, openSheet, sheetDraft, devicesLoading, logs };
      const markup = render(module.default, { props }).body;
      return renderedPage(markup, globalThis.eveUi.handlers, globalThis.eveUi.dropdowns);
    },
  };
}

export type SettingsUi = Awaited<ReturnType<typeof loadSettingsUi>>;

/**
 * Rules of a stylesheet, or of the one a component ships. Selectors lose Svelte's
 * scoping class; `scoped` records that they had one.
 */
export function styleRules(path: string) {
  const file = new URL(`../../src/renderer/app/${path}`, import.meta.url);
  const source = readFileSync(file, 'utf8');
  const css = path.endsWith('.css') ? source : compile(source, { filename: file.pathname, css: 'external', generate: 'server' }).css!.code;
  const rules: Array<{ selector: string; media: string; scoped: boolean; declarations: Record<string, string> }> = [];
  type Node = { type: string; prelude?: unknown; property?: string; value?: string; block?: { children: Node[] } };
  const visit = (nodes: Node[], media: string): void => {
    for (const node of nodes) {
      if (node.type === 'Atrule') visit(node.block?.children ?? [], String(node.prelude));
      if (node.type !== 'Rule') continue;
      const { start, end } = node.prelude as { start: number; end: number };
      const children = node.block!.children;
      visit(children, media);
      const declarations = Object.fromEntries(children.filter((child) => child.type === 'Declaration').map((child) => [child.property!, child.value!]));
      if (Object.keys(declarations).length === 0) continue;
      for (const selector of css.slice(start, end).split(',')) {
        const plain = selector.replace(/:where\(\.svelte-[a-z0-9]+\)|\.svelte-[a-z0-9]+/g, '').trim();
        rules.push({ selector: plain, media, scoped: /\.svelte-/.test(selector), declarations });
      }
    }
  };
  visit(parseCss(css).children as unknown as Node[], '');
  /** Declarations of the rules for `selector`, later ones winning, as in a browser. */
  const declared = (selector: string, media = '') => {
    const found = rules.filter((rule) => rule.selector === selector && rule.media === media);
    if (found.length === 0) throw new Error(`No rule for "${selector}" ${media} in ${path}`);
    return Object.assign({}, ...found.map((rule) => rule.declarations)) as Record<string, string>;
  };
  return { rules, declared };
}
