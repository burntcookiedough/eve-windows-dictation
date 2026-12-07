import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compile, compileModule } from 'svelte/compiler';
import { render as renderSvelteServer } from 'svelte/server';
import ts from 'typescript';
import {
  hasSeenLaunchIntro,
  LAUNCH_INTRO_FLY_MS,
  LAUNCH_INTRO_HOLD_MS,
  LAUNCH_INTRO_SEEN_KEY,
  markLaunchIntroSeen,
  prefersReducedMotion,
  shouldShowLaunchIntro,
  startLaunchIntroSequence,
  type MediaQueryChangeEventLike,
  type MediaQueryListLike,
  type StorageLike,
} from '../src/renderer/app/launch-intro';
import { DEFAULT_SETTINGS } from '../src/shared/types';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem(key: string) {
      return Object.hasOwn(data, key) ? data[key]! : null;
    },
    setItem(key: string, value: string) {
      data[key] = value;
    },
  };
}

function createMediaQueryController(initialReduced: boolean) {
  let matches = initialReduced;
  const listeners = new Set<(event: MediaQueryChangeEventLike) => void>();
  const mql: MediaQueryListLike = {
    get matches() {
      return matches;
    },
    addEventListener(type, listener) {
      if (type === 'change') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'change') listeners.delete(listener);
    },
  };
  return {
    matchMedia: (query: string): MediaQueryListLike =>
      query === '(prefers-reduced-motion: reduce)' ? mql : { matches: false },
    setReduced(next: boolean) {
      matches = next;
      for (const listener of [...listeners]) {
        listener({ matches: next });
      }
    },
    listenerCount: () => listeners.size,
  };
}

interface AppProbe {
  snapshot(): {
    activeView: string;
    introVisible: boolean;
    introReplayed: boolean;
    introGeneration: number;
  };
  selectView(candidate: 'home' | 'insights' | 'history' | 'settings'): void;
  handleGlobalShortcut(event: Pick<KeyboardEvent, 'key' | 'preventDefault'>): void;
  completeIntro(): void;
  replayIntro(): void;
  dispose(): void;
}

interface LaunchIntroProbe {
  snapshot(): {
    running: boolean;
    flying: boolean;
    staticMode: boolean;
    flightTransform: string;
    statusText: string;
    continueFocusCalls: number;
  };
  dismissStatic(): void;
  handleKeydown(event: { key: string; preventDefault: () => void }): void;
  dispose(): void;
}

let createAppProbe: (env: {
  localStorage: StorageLike;
  matchMedia: (query: string) => MediaQueryListLike;
  dev?: boolean;
}) => AppProbe;
let renderAppMarkup: (env: {
  localStorage: StorageLike;
  matchMedia: (query: string) => MediaQueryListLike;
  triggerReplay?: boolean;
}) => {
  html: string;
  launchIntroProps: Array<{
    phase: string;
    modelName?: string;
    progressPercent?: number;
    replay?: boolean;
    onComplete?: () => void;
  }>;
};
let createLaunchIntroProbe: (
  props: { phase: string; modelName?: string; progressPercent?: number; replay?: boolean; onComplete: () => void },
  env: {
    matchMedia: (query: string) => MediaQueryListLike;
    requestAnimationFrame?: (cb: FrameRequestCallback) => number;
    cancelAnimationFrame?: (id: number) => void;
    setTimeout?: (cb: () => void, delay: number) => number;
    clearTimeout?: (id: number) => void;
  },
) => LaunchIntroProbe;
let probeDir: string;

beforeAll(async () => {
  probeDir = mkdtempSync(join(tmpdir(), 'eve-launch-intro-probe-'));
  const launchIntroHelperUrl = new URL('../src/renderer/app/launch-intro.ts', import.meta.url).href;
  const svelteInternalClient = import.meta.resolve('svelte/internal/client');

  // Compile the actual App.svelte intro state & handlers in a Svelte 5 root.
  const appSvelte = readFileSync(new URL('../src/renderer/app/App.svelte', import.meta.url), 'utf8');
  const appScript = appSvelte.split('<script lang="ts">')[1]!.split('</script>')[0]!;
  const appSource = ts.createSourceFile('App.svelte.ts', appScript, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const wantedAppVars = new Set([
    'activeView', 'visited', 'introVisible', 'introReplayed', 'introGeneration', 'navElement', 'indicator',
    'loadLab', 'testVisited', 'primaryTabs',
  ]);
  const wantedAppFns = new Set([
    'updateIndicator', 'selectView', 'completeIntro', 'replayIntro',
    'isEditableTarget', 'hasOpenMenuOrDialog', 'handleGlobalShortcut',
  ]);
  const appDecls = appSource.statements.filter((stmt) => {
    if (ts.isVariableStatement(stmt)) {
      return stmt.declarationList.declarations.some(
        (decl) => ts.isIdentifier(decl.name) && wantedAppVars.has(decl.name.text),
      );
    }
    return ts.isFunctionDeclaration(stmt) && wantedAppFns.has(stmt.name?.text ?? '');
  });

  const appProbeInput = `
    import { markLaunchIntroSeen, shouldShowLaunchIntro } from '${launchIntroHelperUrl}';
    import { hasVisibleNavigationBlocker } from '${new URL('../src/renderer/app/navigation-shortcuts.ts', import.meta.url).href}';
    export function createAppProbe(env) {
      const prevWindow = globalThis.window;
      const requestAnimationFrame = () => 0;
      const document = { querySelectorAll: () => [] };
      const HTMLElement = class {};
      const window = {
        localStorage: env.localStorage,
        matchMedia: env.matchMedia,
        requestAnimationFrame,
      };
      globalThis.window = window;
      try {
        let controls;
        const dispose = $effect.root(() => {
          ${appDecls.map((stmt) => stmt.getText(appSource)).join('\n').replaceAll('__EVE_DEV_LAB__', 'Boolean(env.dev)')}
          const runWithWindow = (fn) => (...args) => {
            const saved = globalThis.window;
            globalThis.window = window;
            try { return fn(...args); } finally { globalThis.window = saved; }
          };
          controls = {
            snapshot: () => ({ activeView, introVisible, introReplayed, introGeneration }),
            selectView: runWithWindow(selectView),
            handleGlobalShortcut: runWithWindow(handleGlobalShortcut),
            completeIntro: runWithWindow(completeIntro),
            replayIntro: runWithWindow(replayIntro),
          };
        });
        return { ...controls, dispose };
      } finally {
        globalThis.window = prevWindow;
      }
    }
  `;

  // Compile the actual LaunchIntro.svelte script & onMount hook in a Svelte 5 root.
  const introSvelte = readFileSync(new URL('../src/renderer/app/components/LaunchIntro.svelte', import.meta.url), 'utf8');
  const introScript = introSvelte.split('<script lang="ts">')[1]!.split('</script>')[0]!;
  const introSource = ts.createSourceFile('LaunchIntro.svelte.ts', introScript, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const introBodyStatements = introSource.statements.filter(
    (stmt) =>
      !ts.isImportDeclaration(stmt) &&
      !ts.isInterfaceDeclaration(stmt) &&
      !(ts.isVariableStatement(stmt) && stmt.getText(introSource).includes('$props()')),
  );
  const onMountExpr = introBodyStatements.find(
    (stmt) => ts.isExpressionStatement(stmt) && stmt.getText(introSource).startsWith('onMount('),
  );
  if (!onMountExpr || !ts.isExpressionStatement(onMountExpr) || !ts.isCallExpression(onMountExpr.expression)) {
    throw new Error('LaunchIntro onMount call not found');
  }
  const mountCallbackText = onMountExpr.expression.arguments[0]!.getText(introSource);
  const nonMountIntroStatements = introBodyStatements.filter((stmt) => stmt !== onMountExpr);

  const readinessHelperUrl = new URL('../src/shared/readiness-messages.ts', import.meta.url).href;
  const introProbeInput = `
    import { startLaunchIntroSequence } from '${launchIntroHelperUrl}';
    import { getReadinessMessage } from '${readinessHelperUrl}';
    export function createLaunchIntroProbe(props, env) {
      const prevWindow = globalThis.window;
      const window = {
        matchMedia: env.matchMedia,
        requestAnimationFrame: env.requestAnimationFrame ?? (() => 1),
        cancelAnimationFrame: env.cancelAnimationFrame ?? (() => {}),
        setTimeout: env.setTimeout ?? (() => 1),
        clearTimeout: env.clearTimeout ?? (() => {}),
      };
      const tick = () => Promise.resolve();
      let continueFocusCalls = 0;
      globalThis.window = window;
      try {
        let controls;
        let stopMount = () => {};
        const dispose = $effect.root(() => {
          let { phase, modelName, progressPercent, replay = false, onComplete } = props;
          ${nonMountIntroStatements.map((stmt) => stmt.getText(introSource)).join('\n')}
          plant = { querySelector: () => null };
          continueButton = { focus: () => { continueFocusCalls += 1; } };
          const mountFn = ${mountCallbackText};
          stopMount = mountFn() ?? (() => {});
          controls = {
            snapshot: () => ({ running, flying, staticMode, flightTransform, statusText, continueFocusCalls }),
            dismissStatic,
            handleKeydown,
          };
        });
        return {
          ...controls,
          dispose: () => {
            const saved = globalThis.window;
            globalThis.window = window;
            try { stopMount(); } finally { globalThis.window = saved; }
            dispose();
          },
        };
      } finally {
        globalThis.window = prevWindow;
      }
    }
  `;

  // Compile App.svelte's real template (with stubbed child components) for SSR DOM attribute verification.
  const stubComponentPath = join(probeDir, 'stub-component.mjs');
  writeFileSync(
    stubComponentPath,
    `export default function StubComponent(payload) {
      if (payload?.out !== undefined) return;
      return '';
    }
    export const toastState = { toasts: [], add() {}, remove() {} };
    export function toast() {}
    `,
  );
  const stubComponentUrl = pathToFileURL(stubComponentPath).href;
  const noopModulePath = join(probeDir, 'noop-module.mjs');
  writeFileSync(
    noopModulePath,
    `import { readable } from ${JSON.stringify(import.meta.resolve('svelte/store'))};
    export const serverStatusState = readable({ phase: 'connecting', announcement: '', state: null });
    export function initializeServerStatus() {}
    export function disposeServerStatus() {}
    export function initializeRecordingRendererState() { return () => {}; }
    export function hasVisibleNavigationBlocker() { return false; }
    `,
  );
  const noopModuleUrl = pathToFileURL(noopModulePath).href;
  const svelteInternalServer = import.meta.resolve('svelte/internal/server');

  const launchIntroStubPath = join(probeDir, 'launch-intro-stub.mjs');
  writeFileSync(
    launchIntroStubPath,
    `export default function LaunchIntroStub(_payload, props) {
      globalThis.__capturedLaunchIntroProps?.push(props);
      return '';
    }
    `,
  );
  const launchIntroStubUrl = pathToFileURL(launchIntroStubPath).href;

  const transpiledAppScript = new Bun.Transpiler({ loader: 'ts' })
    .transformSync(appScript)
    .replaceAll('__EVE_DEV_LAB__', 'false')
    + '\nif (globalThis.__triggerReplayIntro) replayIntro();';
  const appMarkup = appSvelte.replace(/<script lang="ts">[\s\S]*?<\/script>/, `<script>\n${transpiledAppScript}\n</script>`);
  const compiledAppSsr = compile(appMarkup, { filename: 'App.svelte', generate: 'server', dev: false }).js.code
    .replaceAll('svelte/internal/server', svelteInternalServer)
    .replace(/from ['"]svelte['"]/g, `from ${JSON.stringify(import.meta.resolve('svelte'))}`)
    .replace(/from ['"]\.\/components\/LaunchIntro\.svelte['"]/g, `from ${JSON.stringify(launchIntroStubUrl)}`)
    .replace(/from ['"][^'"]+\.svelte['"]/g, `from ${JSON.stringify(stubComponentUrl)}`)
    .replace(/from ['"]\.\/launch-intro['"]/g, `from ${JSON.stringify(launchIntroHelperUrl)}`)
    .replace(/from ['"]\.\/(?:server-status|recording-renderer-state|navigation-shortcuts)['"]/g, `from ${JSON.stringify(noopModuleUrl)}`);
  const appSsrPath = join(probeDir, 'app-ssr.mjs');
  writeFileSync(appSsrPath, compiledAppSsr);
  const appSsrMod = await import(pathToFileURL(appSsrPath).href);
  renderAppMarkup = (env) => {
    const prevWindow = globalThis.window;
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCapture = (globalThis as Record<string, unknown>).__capturedLaunchIntroProps;
    const prevTrigger = (globalThis as Record<string, unknown>).__triggerReplayIntro;
    const launchIntroProps: Array<{
      phase: string;
      modelName?: string;
      progressPercent?: number;
      replay?: boolean;
      onComplete?: () => void;
    }> = [];
    const windowObj = {
      localStorage: env.localStorage,
      matchMedia: env.matchMedia,
      requestAnimationFrame: () => 0,
    } as unknown as Window & typeof globalThis;
    globalThis.window = windowObj;
    globalThis.requestAnimationFrame = () => 0;
    (globalThis as Record<string, unknown>).__capturedLaunchIntroProps = launchIntroProps;
    (globalThis as Record<string, unknown>).__triggerReplayIntro = Boolean(env.triggerReplay);
    try {
      const html = renderSvelteServer(appSsrMod.default).body;
      return {
        html,
        launchIntroProps: launchIntroProps.map((props) => ({
          ...props,
          onComplete: props.onComplete
            ? () => {
                const saved = globalThis.window;
                globalThis.window = windowObj;
                try {
                  props.onComplete!();
                } finally {
                  globalThis.window = saved;
                }
              }
            : undefined,
        })),
      };
    } finally {
      globalThis.window = prevWindow;
      globalThis.requestAnimationFrame = prevRaf;
      (globalThis as Record<string, unknown>).__capturedLaunchIntroProps = prevCapture;
      (globalThis as Record<string, unknown>).__triggerReplayIntro = prevTrigger;
    }
  };

  const compileProbe = (name: string, tsSource: string) => {
    const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(tsSource);
    const compiled = compileModule(js, { filename: `${name}.svelte.js`, generate: 'client', dev: false }).js.code
      .replaceAll('svelte/internal/client', svelteInternalClient);
    const outPath = join(probeDir, `${name}.mjs`);
    writeFileSync(outPath, compiled);
    return pathToFileURL(outPath).href;
  };

  ({ createAppProbe } = await import(compileProbe('app-probe', appProbeInput)));
  ({ createLaunchIntroProbe } = await import(compileProbe('launch-intro-probe', introProbeInput)));
});

afterAll(() => {
  if (probeDir) rmSync(probeDir, { recursive: true, force: true });
});

test.each([
  { dev: false, activeView: 'home' },
  { dev: true, activeView: 'test' },
])('the Lab shortcut selects a route only in development ($dev)', ({ dev, activeView }) => {
  const probe = createAppProbe({ dev, localStorage: createMemoryStorage(), ...createMediaQueryController(false) });
  try {
    probe.completeIntro();
    let handled = false;
    probe.handleGlobalShortcut({ key: '0', preventDefault: () => { handled = true; } });
    expect(probe.snapshot().activeView).toBe(activeView);
    expect(handled).toBe(dev);
  } finally {
    probe.dispose();
  }
});

describe('launch intro visibility and persistence', () => {
  test('shows once on unseen first launch when motion is allowed, then skips subsequent launches', () => {
    const storage = createMemoryStorage();
    const { matchMedia } = createMediaQueryController(false);

    expect(hasSeenLaunchIntro(storage)).toBeFalse();
    expect(shouldShowLaunchIntro({ storage, matchMedia })).toBeTrue();

    markLaunchIntroSeen(storage);

    expect(storage.data).toEqual({ [LAUNCH_INTRO_SEEN_KEY]: '1' });
    expect(hasSeenLaunchIntro(storage)).toBeTrue();
    expect(shouldShowLaunchIntro({ storage, matchMedia })).toBeFalse();
  });

  test('skips the launch intro on reduced-motion first launch without marking it seen', () => {
    const storage = createMemoryStorage();
    const media = createMediaQueryController(true);

    expect(prefersReducedMotion(media.matchMedia)).toBeTrue();
    expect(shouldShowLaunchIntro({ storage, matchMedia: media.matchMedia })).toBeFalse();
    expect(hasSeenLaunchIntro(storage)).toBeFalse();
  });

  test('handles throwing or missing storage and matchMedia safely', () => {
    const throwingStorage: StorageLike = {
      getItem() {
        throw new Error('Storage denied');
      },
      setItem() {
        throw new Error('Storage denied');
      },
    };
    const throwingMatchMedia = () => {
      throw new Error('matchMedia unavailable');
    };

    expect(hasSeenLaunchIntro(throwingStorage)).toBeFalse();
    expect(() => markLaunchIntroSeen(throwingStorage)).not.toThrow();
    expect(prefersReducedMotion(throwingMatchMedia)).toBeFalse();
    expect(shouldShowLaunchIntro({ storage: throwingStorage, matchMedia: throwingMatchMedia })).toBeTrue();
  });
});

describe('launch intro timer sequence', () => {
  test('bypasses timers and completes immediately on startup under reduced motion', () => {
    const events: string[] = [];
    let frameCalls = 0;
    let timeoutCalls = 0;

    const cleanup = startLaunchIntroSequence({
      reducedMotion: true,
      onRun: () => events.push('run'),
      onFly: () => events.push('fly'),
      onComplete: () => events.push('complete'),
      requestFrame: () => {
        frameCalls += 1;
        return 1;
      },
      setTimeoutFn: () => {
        timeoutCalls += 1;
        return 1;
      },
    });

    expect(events).toEqual(['complete']);
    expect(frameCalls).toBe(0);
    expect(timeoutCalls).toBe(0);
    expect(() => cleanup()).not.toThrow();
  });

  test('enters static mode without timers when replayed under reduced motion', () => {
    const events: string[] = [];
    let timeoutCalls = 0;

    startLaunchIntroSequence({
      reducedMotion: true,
      staticOnReducedMotion: true,
      onRun: () => events.push('run'),
      onFly: () => events.push('fly'),
      onStatic: () => events.push('static'),
      onComplete: () => events.push('complete'),
      setTimeoutFn: () => {
        timeoutCalls += 1;
        return 1;
      },
    });

    expect(events).toEqual(['static']);
    expect(timeoutCalls).toBe(0);
  });

  test('cuts the splash short and clears timers if prefers-reduced-motion turns on mid-splash', () => {
    const events: string[] = [];
    const media = createMediaQueryController(false);
    const timeouts = new Map<number, () => void>();
    const frames = new Map<number, FrameRequestCallback>();
    let nextId = 1;

    const cleanup = startLaunchIntroSequence({
      matchMedia: media.matchMedia,
      onRun: () => events.push('run'),
      onFly: () => events.push('fly'),
      onComplete: () => events.push('complete'),
      requestFrame: (cb) => {
        const id = nextId++;
        frames.set(id, cb);
        return id;
      },
      cancelFrame: (id) => {
        frames.delete(id);
      },
      setTimeoutFn: (fn) => {
        const id = nextId++;
        timeouts.set(id, fn);
        return id;
      },
      clearTimeoutFn: (id) => {
        timeouts.delete(id);
      },
    });

    expect(media.listenerCount()).toBe(1);
    expect(timeouts.size).toBe(1);

    // Changing back to no-preference does nothing.
    media.setReduced(false);
    expect(events).toEqual([]);
    expect(timeouts.size).toBe(1);

    // Turning reduced motion ON cancels pending timers and completes at once.
    media.setReduced(true);
    expect(events).toEqual(['complete']);
    expect(timeouts.size).toBe(0);
    expect(frames.size).toBe(0);
    expect(media.listenerCount()).toBe(0);
    cleanup();
  });

  test('runs the 2300ms hold and 1000ms flight sequence under normal motion and cancels cleanly', () => {
    const events: string[] = [];
    const frames = new Map<number, FrameRequestCallback>();
    const timeouts = new Map<number, { fn: () => void; delayMs: number }>();
    let nextId = 1;

    startLaunchIntroSequence({
      reducedMotion: false,
      onRun: () => events.push('run'),
      onFly: () => events.push('fly'),
      onComplete: () => events.push('complete'),
      requestFrame: (cb) => {
        const id = nextId++;
        frames.set(id, cb);
        return id;
      },
      cancelFrame: (id) => {
        frames.delete(id);
      },
      setTimeoutFn: (fn, delayMs) => {
        const id = nextId++;
        timeouts.set(id, { fn, delayMs });
        return id;
      },
      clearTimeoutFn: (id) => {
        timeouts.delete(id);
      },
    });

    const [[frameId, frameCb]] = [...frames.entries()];
    frames.delete(frameId);
    frameCb(0);
    expect(events).toEqual(['run']);

    const [[holdId, holdEntry]] = [...timeouts.entries()];
    expect(holdEntry.delayMs).toBe(LAUNCH_INTRO_HOLD_MS);
    timeouts.delete(holdId);
    holdEntry.fn();
    expect(events).toEqual(['run', 'fly']);

    const [[flyId, flyEntry]] = [...timeouts.entries()];
    expect(flyEntry.delayMs).toBe(LAUNCH_INTRO_FLY_MS);
    timeouts.delete(flyId);
    flyEntry.fn();
    expect(events).toEqual(['run', 'fly', 'complete']);
  });
});

describe('App.svelte and LaunchIntro.svelte behavioral wiring', () => {
  test('App persists seen state on completion so the next launch skips the splash', () => {
    const storage = createMemoryStorage();
    const media = createMediaQueryController(false);

    const firstLaunch = createAppProbe({ localStorage: storage, matchMedia: media.matchMedia });
    try {
      expect(firstLaunch.snapshot().introVisible).toBeTrue();
      firstLaunch.completeIntro();
      expect(firstLaunch.snapshot().introVisible).toBeFalse();
    } finally {
      firstLaunch.dispose();
    }

    const secondLaunch = createAppProbe({ localStorage: storage, matchMedia: media.matchMedia });
    try {
      expect(secondLaunch.snapshot().introVisible).toBeFalse();
    } finally {
      secondLaunch.dispose();
    }
  });

  test('LaunchIntro honors reduced motion when mounted directly without replay', () => {
    const media = createMediaQueryController(true);
    let completed = 0;
    let timeouts = 0;
    let frames = 0;

    const intro = createLaunchIntroProbe(
      { phase: 'ready', replay: false, onComplete: () => { completed += 1; } },
      {
        matchMedia: media.matchMedia,
        requestAnimationFrame: () => { frames += 1; return 1; },
        setTimeout: () => { timeouts += 1; return 1; },
      },
    );
    try {
      expect(completed).toBe(1);
      expect(timeouts).toBe(0);
      expect(frames).toBe(0);
      expect(intro.snapshot().staticMode).toBeFalse();
    } finally {
      intro.dispose();
    }
  });

  test('Replay intro under reduced motion shows a static dismissible intro with zero timers', () => {
    const storage = createMemoryStorage();
    const media = createMediaQueryController(true);

    const app = createAppProbe({ localStorage: storage, matchMedia: media.matchMedia });
    try {
      // First launch under reduced motion skips the splash and does not mark it seen.
      expect(app.snapshot().introVisible).toBeFalse();
      expect(storage.getItem(LAUNCH_INTRO_SEEN_KEY)).toBeNull();

      app.selectView('settings');
      app.replayIntro();
      expect(app.snapshot().activeView).toBe('home');
      expect(app.snapshot().introVisible).toBeTrue();
      expect(app.snapshot().introReplayed).toBeTrue();

      let timeouts = 0;
      let frames = 0;
      const intro = createLaunchIntroProbe(
        { phase: 'ready', replay: app.snapshot().introReplayed, onComplete: () => app.completeIntro() },
        {
          matchMedia: media.matchMedia,
          requestAnimationFrame: () => { frames += 1; return 1; },
          setTimeout: () => { timeouts += 1; return 1; },
        },
      );
      try {
        expect(timeouts).toBe(0);
        expect(frames).toBe(0);
        expect(intro.snapshot().staticMode).toBeTrue();
        expect(app.snapshot().introVisible).toBeTrue();

        const focusBeforeTab = intro.snapshot().continueFocusCalls;
        let prevented = false;
        intro.handleKeydown({ key: 'Tab', preventDefault: () => { prevented = true; } });
        expect(prevented).toBeTrue();
        expect(intro.snapshot().continueFocusCalls).toBe(focusBeforeTab + 1);
        expect(app.snapshot().introVisible).toBeTrue();

        prevented = false;
        intro.handleKeydown({ key: 'Escape', preventDefault: () => { prevented = true; } });
        expect(prevented).toBeTrue();
        expect(app.snapshot().introVisible).toBeFalse();
        expect(app.snapshot().introReplayed).toBeFalse();
      } finally {
        intro.dispose();
      }
    } finally {
      app.dispose();
    }
  });

  test('App shell body is inert and aria-hidden while intro is visible and restored afterwards', () => {
    const storage = createMemoryStorage();
    const media = createMediaQueryController(false);

    const duringIntroHtml = renderAppMarkup({ localStorage: storage, matchMedia: media.matchMedia }).html;
    expect(duringIntroHtml).toMatch(/<div class="eve-shell__body"[^>]*aria-hidden="true"[^>]*inert/);
    expect(duringIntroHtml).toContain('class="eve-shell app-shell--booting"');

    markLaunchIntroSeen(storage);
    const afterIntroHtml = renderAppMarkup({ localStorage: storage, matchMedia: media.matchMedia }).html;
    expect(afterIntroHtml).toContain('<div class="eve-shell__body" aria-hidden="false">');
    expect(afterIntroHtml).not.toMatch(/<div class="eve-shell__body"[^>]*\binert\b/);
    expect(afterIntroHtml).not.toContain('app-shell--booting');
  });

  test('App.svelte passes replay and completeIntro to LaunchIntro and keeps DEFAULT_SETTINGS clean', () => {
    const storage = createMemoryStorage();
    const media = createMediaQueryController(false);

    const firstRender = renderAppMarkup({ localStorage: storage, matchMedia: media.matchMedia });
    expect(firstRender.launchIntroProps).toHaveLength(1);
    expect(firstRender.launchIntroProps[0]!.replay).toBeFalse();
    expect(typeof firstRender.launchIntroProps[0]!.onComplete).toBe('function');

    firstRender.launchIntroProps[0]!.onComplete!();
    expect(storage.getItem(LAUNCH_INTRO_SEEN_KEY)).toBe('1');

    const replayStorage = createMemoryStorage();
    const replayRender = renderAppMarkup({
      localStorage: replayStorage,
      matchMedia: createMediaQueryController(true).matchMedia,
      triggerReplay: true,
    });
    expect(replayRender.launchIntroProps).toHaveLength(1);
    expect(replayRender.launchIntroProps[0]!.replay).toBeTrue();
    expect(typeof replayRender.launchIntroProps[0]!.onComplete).toBe('function');
    expect(replayStorage.getItem(LAUNCH_INTRO_SEEN_KEY)).toBeNull();
    replayRender.launchIntroProps[0]!.onComplete!();
    expect(replayStorage.getItem(LAUNCH_INTRO_SEEN_KEY)).toBe('1');
    expect(Object.hasOwn(DEFAULT_SETTINGS, 'launchIntroSeen')).toBeFalse();
  });
});
