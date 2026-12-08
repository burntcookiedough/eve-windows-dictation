import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Component } from 'svelte';
import { render } from 'svelte/server';
import { loadSvelte } from './load-svelte';
import { keepHandlers, renderedPage, replaceOnce } from './settings-ui';

type Cleanup = void | (() => void);

declare global {
  var eveProbe: {
    seed: Record<string, unknown>;
    mounts: Array<() => Cleanup>;
    destroys: Array<() => void>;
    effects: Array<() => Cleanup>;
    /** Props each stubbed child component was last rendered with. */
    stubs: Record<string, Record<string, unknown>>;
    read: () => Record<string, unknown>;
    write: (patch: Record<string, unknown>) => void;
    windowKeydown?: (event: object) => void;
  };
}

export interface ProbeOptions {
  /** Script variables (state or props) a test may seed before a render, read and write. */
  state?: string[];
  /** Script functions or deriveds a test may call or read. */
  expose?: string[];
  /** Child components replaced by an empty marker that records its props. */
  stubs?: string[];
  /** Source replacements in the component itself; each must match. */
  replace?: Array<[string, string]>;
  /**
   * A server render computes each `$derived` once. Set this to recompute them on
   * every read, so handlers see the state they changed, as in a browser.
   */
  liveDeriveds?: boolean;
}

const stub = (name: string) => `<script>let props = $props(); globalThis.eveProbe.stubs['${name}'] = props;</script><div data-stub="${name}"></div>`;

function instrument(source: string, { state = [], expose = [], replace = [] }: ProbeOptions): string {
  const replaced = replace.reduce((result, [search, replacement]) => replaceOnce(result, search, replacement), source);
  const code = [
    ...state.map((name) => `if ('${name}' in globalThis.eveProbe.seed) ${name} = globalThis.eveProbe.seed.${name};`),
    `globalThis.eveProbe.read = () => ({ ${[...state, ...expose].join(', ')} });`,
    `globalThis.eveProbe.write = (patch) => { ${state.map((name) => `if ('${name}' in patch) ${name} = patch.${name};`).join(' ')} };`,
  ].join('\n');
  // A server render runs no mount or effect, and destroys at once: hold all three for the test.
  const held = replaced
    .replace(/\bonMount\(/g, 'globalThis.eveProbe.mounts.push(')
    .replace(/\bonDestroy\(/g, 'globalThis.eveProbe.destroys.push(')
    .replace(/\$effect\(/g, 'globalThis.eveProbe.effects.push(')
    .replace(/<svelte:window onkeydown=\{(\w+)\} \/>/, "{(globalThis.eveProbe.windowKeydown = $1) && ''}");
  return replaceOnce(held, '</script>', `${code}\n</script>`);
}

/**
 * Server-render a production component from `src/renderer/` and keep hold of its
 * script, so a test can run the mount hooks and handlers a browser would run.
 */
export async function probeComponent(path: string, options: ProbeOptions = {}) {
  const entry = new URL(`../../src/renderer/${path}`, import.meta.url);
  const entryFile = fileURLToPath(entry);
  const { module, dispose } = await loadSvelte<{ default: Component<Record<string, unknown>> }>(entry, {
    generate: 'server',
    transform: (source, file) => {
      const name = basename(file, '.svelte');
      if (file !== entryFile && options.stubs?.includes(name)) return stub(name);
      if (!file.endsWith('.svelte')) return source;
      const kept = keepHandlers(source);
      return file === entryFile ? instrument(kept, options) : kept;
    },
    rewrite: (code, file) => (options.liveDeriveds && file === entryFile
      ? code.replaceAll('$.derived(', '((read) => read)(')
      : code),
  });
  return {
    dispose,
    render(props: Record<string, unknown> = {}, seed: Record<string, unknown> = {}) {
      const probe: typeof globalThis.eveProbe = {
        seed, mounts: [], destroys: [], effects: [], stubs: {}, read: () => ({}), write: () => {},
      };
      const handlers: Array<(event?: object) => unknown> = [];
      globalThis.eveProbe = probe;
      globalThis.eveUi = { ...globalThis.eveUi, handlers };
      const markup = render(module.default, { props }).body;
      return {
        ...renderedPage(markup, handlers),
        stubs: probe.stubs,
        effects: probe.effects,
        read: <T = Record<string, any>>() => probe.read() as T,
        write: (patch: Record<string, unknown>) => probe.write(patch),
        /** Send a key to the component's `<svelte:window>` listener. */
        windowKeydown(event: object): void {
          if (!probe.windowKeydown) throw new Error(`${path} does not listen for keys on the window`);
          probe.windowKeydown(event);
        },
        /** Run the mount hooks; the returned function tears the component down. */
        mount() {
          const cleanups = probe.mounts.map((hook) => hook());
          return () => {
            for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup();
            probe.destroys.forEach((hook) => hook());
          };
        },
      };
    },
  };
}

export type Probe = Awaited<ReturnType<typeof probeComponent>>;

/**
 * A recording `window.murmurMain`: every call is logged by name. `on*` methods
 * keep their listener and return an unsubscribe that logs `off <name>`.
 */
export function fakeIpc(answers: Record<string, (...args: any[]) => unknown> = {}) {
  const calls: string[] = [];
  const listeners: Record<string, (...args: any[]) => void> = {};
  const api = new Proxy({} as Record<string, (...args: any[]) => unknown>, {
    get: (_target, name: string) => (...args: any[]) => {
      calls.push(name);
      if (answers[name]) return answers[name](...args);
      if (!name.startsWith('on')) return Promise.resolve(undefined);
      listeners[name] = args[0];
      return () => { calls.push(`off ${name}`); };
    },
  });
  return { api, calls, listeners };
}
