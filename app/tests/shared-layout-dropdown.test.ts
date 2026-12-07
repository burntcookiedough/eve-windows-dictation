import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parse } from 'svelte/compiler';
import {
  calculateDropdownPosition,
  findFirstEnabledIndex,
  findLastEnabledIndex,
  findNextEnabledIndex,
  findTypeaheadIndex,
} from '../src/renderer/app/components/eve-dropdown';
import { fakeIpc, probeComponent, type Probe } from './support/component-probe';
import { SETTINGS_SURFACE_FILES } from './support/settings-surface';
import { loadSettingsUi, styleRules, type SettingsUi } from './support/settings-ui';

let home: Probe;
let history: Probe;
let insights: Probe;
let dropdown: Probe;
let settings: SettingsUi;

beforeAll(async () => {
  home = await probeComponent('app/views/HomeView.svelte');
  // History's delete queue takes the window as soon as it is imported.
  const before = globalThis.window;
  (globalThis as Record<string, unknown>).window = { addEventListener: () => {} };
  history = await probeComponent('app/views/HistoryView.svelte');
  globalThis.window = before;
  insights = await probeComponent('app/views/InsightsView.svelte');
  settings = await loadSettingsUi('views/SettingsView.svelte');
  dropdown = await probeComponent('app/components/EveDropdown.svelte', {
    state: ['open', 'activeIndex', 'button', 'root', 'listboxStyle'],
    expose: ['choose'],
  });
});
afterAll(() => [home, history, insights, settings, dropdown].forEach((probe) => probe?.dispose()));

const globals = ['window', 'document', 'Node'] as const;
const previous = globals.map((name) => (globalThis as Record<string, unknown>)[name]);
afterEach(() => {
  globals.forEach((name, index) => { (globalThis as Record<string, unknown>)[name] = previous[index]; });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * The element names and strings a component can put on screen in any state. A
 * render shows only one state, so rules about every state read the parsed tree.
 */
function everyState(path: string) {
  const elements: string[] = [];
  const strings: string[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const { type, name, value, data } = node as { type?: string; name?: string; value?: unknown; data?: string };
    if (type === 'RegularElement') elements.push(name!);
    if (type === 'ClassDirective') strings.push(name!);
    if (type === 'Text') strings.push(data!);
    if (type === 'Literal' && typeof value === 'string') strings.push(value);
    if (type === 'TemplateElement') strings.push((value as { raw: string }).raw);
    Object.values(node).forEach(visit);
  };
  const { fragment, instance } = parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), { modern: true });
  visit(fragment);
  visit(instance);
  return { elements, classes: strings.join(' ') };
}

const options = [
  { label: 'Alpha' },
  { label: 'Beta', disabled: true },
  { label: 'Gamma' },
  { label: 'Delta' },
];

const CHOICES = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta', disabled: true, description: 'Not available here.' },
  { value: 'g', label: 'Gamma' },
  { value: 'd', label: 'Delta' },
];

/** The dropdown with synthetic choices, its trigger near the bottom of the window. */
function mountedDropdown(seed: Record<string, unknown> = {}) {
  const chosen: string[] = [];
  const focus: unknown[] = [];
  (globalThis as Record<string, unknown>).window = { innerWidth: 320, innerHeight: 768 };
  const view = dropdown.render(
    { label: 'Synthetic', value: 'g', options: CHOICES, onchange: (value: string) => chosen.push(value) },
    seed,
  );
  view.write({
    button: {
      focus: (how: unknown) => focus.push(how),
      getBoundingClientRect: () => ({ top: 700, bottom: 736, left: 4, width: 240 }),
    },
  });
  const press = (key: string) => {
    const event = { key, prevented: false, preventDefault: () => { event.prevented = true; }, stopPropagation: () => {} };
    view.keydown('aria-label="Synthetic"', event);
    return event.prevented;
  };
  const state = () => {
    const { open, activeIndex } = view.read();
    return open ? activeIndex : 'closed';
  };
  return { view, press, state, chosen, focus };
}

describe('shared primary-page and dropdown foundation', () => {
  test('gives every primary page the same outer geometry and one page scroll owner', () => {
    (globalThis as Record<string, unknown>).window = { murmurMain: fakeIpc().api };
    for (const [page, owner, markup] of [
      ['home', 'home', home.render({ onNavigate: () => {} }).markup],
      ['history', 'history', history.render().markup],
      ['insights', 'insights', insights.render().markup],
      ['settings', 'settings-page', settings.render().markup],
    ] as const) {
      expect(markup).toMatch(new RegExp(`<div data-primary-page="${page}" class="primary-page"`));
      expect(markup.match(/data-scroll-owner="[^"]*"/g)).toEqual([`data-scroll-owner="${owner}"`]);
      expect(markup).toMatch(/class="primary-page__scroll"[^>]*>[\s\S]*?<div data-primary-page-content/);
    }
    for (const view of ['HistoryView', 'InsightsView']) {
      expect(everyState(`src/renderer/app/views/${view}.svelte`).classes).not.toMatch(/\boverflow(?:-y)?-(?:auto|scroll)\b/);
    }

    const { declared } = styleRules('app.css');
    expect(declared('.primary-page__content')['max-width']).toBe('600px');
    expect(declared('.primary-page__scroll')).toMatchObject({
      'overflow-y': 'auto', 'overscroll-behavior': 'contain', 'scrollbar-width': 'none',
    });
    for (const root of ['html', 'body', '#app']) expect(declared(root).overflow).toBe('hidden');
  });

  test('opens Insights at the top of its own page', async () => {
    const scrolled: unknown[] = [];
    (globalThis as Record<string, unknown>).window = {
      murmurMain: fakeIpc({ getInsights: () => new Promise(() => {}) }).api,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    (globalThis as Record<string, unknown>).document = {
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: (selector: string) => ({ scrollTo: (to: object) => scrolled.push([selector, to]) }),
    };
    const teardown = insights.render().mount();
    await settle();
    teardown();
    expect(scrolled).toEqual([['[data-scroll-owner="insights"]', { top: 0, behavior: 'auto' }]]);
  });

  test('keeps the production palette neutral and reserves color for semantic state/focus cues', () => {
    const { declared } = styleRules('app.css');
    const dark = { '--bg': '#0b0b0b', '--fg': '#ececec', '--fg2': '#9b9b9b', '--fg3': '#565656' };
    expect(declared(':root')).toMatchObject(dark);
    expect(declared('.eve-shell')).toMatchObject(dark);
    expect(declared('.eve-shell--light')['--bg']).toBe('#f4f4f2');
    for (const component of ['views/HomeView', 'views/HistoryView', 'components/EveDropdown']) {
      expect(everyState(`src/renderer/app/${component}.svelte`).classes).not.toMatch(/\b(?:blue|sky|violet|purple|cyan)-/);
    }
  });

  test('covers accessible dropdown semantics and interaction ownership in one reusable component', () => {
    const surface = SETTINGS_SURFACE_FILES.filter((file) => file.endsWith('.svelte'));
    for (const file of surface) expect(everyState(file).elements).not.toContain('select');

    const closed = mountedDropdown().view.markup;
    expect(closed).toMatch(/<button id="[^"]+" type="button" role="combobox" aria-label="Synthetic" aria-haspopup="listbox" aria-expanded="false"/);
    expect(closed).not.toMatch(/role="listbox"|aria-activedescendant/);

    const { markup } = mountedDropdown({ open: true, activeIndex: 3 }).view;
    const trigger = markup.match(/<button[^>]*role="combobox"[^>]*>/)![0];
    const controls = trigger.match(/aria-controls="([^"]*)"/)![1];
    expect(markup).toMatch(new RegExp(`<div id="${controls}" role="listbox" aria-label="Synthetic"`));
    const rows = [...markup.matchAll(/<button[^>]*role="option"[^>]*>/g)].map(([tag]) => tag);
    expect(rows).toHaveLength(CHOICES.length);
    const idOf = (tag: string) => tag.match(/id="([^"]*)"/)![1];
    expect(trigger).toContain(`aria-activedescendant="${idOf(rows[3]!)}"`);
    expect(rows.map((row) => row.includes('aria-selected="true"'))).toEqual([false, false, true, false]);
    // Only the unavailable choice is disabled, and its reason is attached to it.
    expect(rows.map((row) => /\sdisabled\b/.test(row))).toEqual([false, true, false, false]);
    expect(rows.map((row) => row.includes('aria-disabled="true"'))).toEqual([false, true, false, false]);
    expect(rows.map((row) => row.includes('aria-describedby'))).toEqual([false, true, false, false]);
    const reason = rows[1]!.match(/aria-describedby="([^"]*)"/)![1];
    expect(markup).toMatch(new RegExp(`<span id="${reason}" class="sr-only[^"]*">Not available here\\.</span>`));
  });

  test('drives the list from the keyboard and returns focus to the trigger', async () => {
    const { view, press, state, chosen, focus } = mountedDropdown();
    expect(press('Enter')).toBeTrue();
    expect(state()).toBe(2);
    const visited = ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp', 'End', 'Home'].map((key) => { press(key); return state(); });
    expect(visited).toEqual([3, 0, 2, 0, 3, 0]);
    expect(press('Tab')).toBeFalse();
    expect([state(), chosen]).toEqual(['closed', []]);

    press(' ');
    press('ArrowDown');
    press('Enter');
    await settle();
    expect([state(), chosen.splice(0), focus.splice(0)]).toEqual(['closed', ['d'], [{ preventScroll: true }]]);

    press('d');
    expect(state()).toBe(3);
    await settle();
    // Near the bottom edge the list takes the computed position above the trigger.
    const position = calculateDropdownPosition({
      top: 700, bottom: 736, left: 4, width: 240, viewportWidth: 320, viewportHeight: 768, optionCount: CHOICES.length,
    });
    expect(view.read().listboxStyle).toBe(
      `top: ${position.top}px; left: ${position.left}px; width: ${position.width}px; max-height: ${position.maxHeight}px;`,
    );
    press('Escape');

    view.read().choose(1);
    expect(chosen).toEqual([]);
  });

  test('closes on a press outside the dropdown, and stops listening once gone', () => {
    const listeners = new Map<string, (event: object) => void>();
    class Node {}
    const inside = new Node();
    (globalThis as Record<string, unknown>).Node = Node;
    (globalThis as Record<string, unknown>).document = {
      addEventListener: (type: string, listener: (event: object) => void) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const { view, press, state } = mountedDropdown();
    view.write({ root: { contains: (target: object) => target === inside } });
    const teardown = view.mount();
    press('Enter');
    listeners.get('pointerdown')!({ target: inside });
    expect(state()).toBe(2);
    listeners.get('pointerdown')!({ target: new Node() });
    expect(state()).toBe('closed');
    teardown();
    expect(listeners.size).toBe(0);
  });

  test('visibly marks the keyboard-active option without replacing selected or hover styling', () => {
    const { markup } = mountedDropdown({ open: true, activeIndex: 3 }).view;
    const classes = [...markup.matchAll(/<button[^>]*role="option"[^>]*class="dropdown-option([^"]*)"/g)]
      .map(([, names]) => ['selected', 'active'].filter((name) => names!.split(/\s+/).includes(name)));
    expect(classes).toEqual([[], [], ['selected'], ['active']]);

    const { declared } = styleRules('components/EveDropdown.svelte');
    expect(declared('.dropdown-option.active')).toEqual(declared('.dropdown-option:hover'));
    expect(declared('.dropdown-option.active').background).toStartWith('var(--hover');
    expect(declared('.dropdown-option.selected').color).toStartWith('var(--fg,');
    expect(declared('.dropdown-option:focus-visible').outline).toBe('1px solid var(--fg, #ececec)');
    expect(declared('.dropdown-root .dropdown-trigger:focus-visible')['box-shadow']).toStartWith('0 1px 0');
    expect(declared('.dropdown-root .dropdown-trigger:focus-visible', '(forced-colors: active)').outline).toBe('1px solid Highlight');
  });

  test('moves through enabled options and wraps typeahead deterministically', () => {
    expect(findFirstEnabledIndex(options)).toBe(0);
    expect(findLastEnabledIndex(options)).toBe(3);
    expect(findNextEnabledIndex(options, 0, 1)).toBe(2);
    expect(findNextEnabledIndex(options, 2, 1)).toBe(3);
    expect(findNextEnabledIndex(options, 3, 1)).toBe(0);
    expect(findNextEnabledIndex(options, 0, -1)).toBe(3);
    expect(findTypeaheadIndex(options, 'ga')).toBe(2);
    expect(findTypeaheadIndex(options, 'a', 0)).toBe(0);
    expect(findTypeaheadIndex(options, 'd', 2)).toBe(3);
    expect(findTypeaheadIndex(options, 'missing')).toBe(-1);
  });

  test('skips a transiently missing option during typeahead', () => {
    const sparseOptions = [undefined, { label: 'Alpha' }] as unknown as Readonly<typeof options>;

    expect(findTypeaheadIndex(sparseOptions, 'a')).toBe(1);
  });

  test('constrains the listbox to the viewport and flips above near the bottom edge', () => {
    const below = calculateDropdownPosition({
      top: 80,
      bottom: 116,
      left: 900,
      width: 160,
      viewportWidth: 1024,
      viewportHeight: 768,
      optionCount: 3,
    });
    expect(below.placement).toBe('below');
    expect(below.left + below.width).toBeLessThanOrEqual(1016);
    expect(below.top).toBeGreaterThanOrEqual(0);
    expect(below.top + below.maxHeight).toBeLessThanOrEqual(768);

    const above = calculateDropdownPosition({
      top: 700,
      bottom: 736,
      left: 4,
      width: 240,
      viewportWidth: 320,
      viewportHeight: 768,
      optionCount: 12,
    });
    expect(above.placement).toBe('above');
    expect(above.left).toBeGreaterThanOrEqual(8);
    expect(above.left + above.width).toBeLessThanOrEqual(312);
    expect(above.top + above.maxHeight).toBeLessThanOrEqual(700);
  });
});
