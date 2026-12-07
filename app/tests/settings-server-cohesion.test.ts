import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { SERVER_LOG_LOAD_ERROR, SHORT_SERVER_LOG_ENTRY_LIMIT } from '../src/renderer/app/server-log';
import { selectGpuFallbackWarning, serverStatusState } from '../src/renderer/app/server-status';
import type { ServerStatePayload } from '../src/shared/types';
import { loadEngineSettings } from './support/engine-settings-probe';
import { loadSettingsUi, serverResponse, styleRules, textOf, type ServerLogSeed, type SettingsUi } from './support/settings-ui';

let page: SettingsUi;
let troubleshooting: SettingsUi;
let gpuCard: SettingsUi;
let serverView: SettingsUi;
let engine: Awaited<ReturnType<typeof loadEngineSettings>>;

beforeAll(async () => {
  [page, troubleshooting, gpuCard, serverView] = await Promise.all([
    'views/SettingsView.svelte',
    'views/settings/TroubleshootingSettings.svelte',
    'views/settings/GpuPackCard.svelte',
    'views/ServerView.svelte',
  ].map(loadSettingsUi)) as [SettingsUi, SettingsUi, SettingsUi, SettingsUi];
  engine = await loadEngineSettings();
});
afterAll(() => {
  for (const loaded of [page, troubleshooting, gpuCard, serverView]) loaded?.dispose();
  engine?.unload();
});

const previousWindow = globalThis.window;
afterEach(() => {
  globalThis.window = previousWindow;
  publish(null);
});

function publish(state: ServerStatePayload | null): void {
  serverStatusState.set({ phase: 'ready', announcement: '', state });
}

const running: ServerStatePayload = { status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'ready' } };

/** ServerView with this server state, and synthetic logs as if IPC had answered. */
function view(state: ServerStatePayload = running, logs: ServerLogSeed = { state: 'loading' }) {
  publish(state);
  return serverView.render({}, { logs });
}

const entries = (count: number) => Array.from({ length: count }, (_, index) => ({ timestamp: index, level: 'stdout', message: `synthetic line ${index}` }));
/** The opening tag that carries `attribute`. */
const tag = (markup: string, attribute: string) => {
  const found = markup.match(new RegExp(`<[a-z0-9]+\\b[^>]*\\s${attribute}(?=[\\s=>/])[^>]*>`))?.[0];
  if (!found) throw new Error(`No element with ${attribute}`);
  return found;
};
const attributeOf = (element: string, name: string) => element.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];

describe('Settings server and diagnostics contracts', () => {
  test('Troubleshooting shows progress for a pending download without a phase', () => {
    const currentServerSnapshot: ServerStatePayload = {
      status: 'running',
      managed: true,
      engineStatus: {
        current: 'whisper',
        status: 'ready',
        pending: { engine: 'whisper', model: 'large-v3-turbo', status: 'loading' },
      },
      modelDownload: { model: 'large-v3-turbo', size_gb: 1.5, status: 'downloading', progress_percent: 42 },
    };
    const controller = {
      serverConnected: true,
      serverSettings: {},
      sharedServerState: currentServerSnapshot,
      sharedEngineStatus: currentServerSnapshot.engineStatus,
      currentServerSnapshot,
      engineFailure: null,
    };

    const body = troubleshooting.render({ store: { values: {} }, engine: controller }).markup;
    expect(body).toContain('Downloading model (42%). Keep Eve open until the download finishes.');
  });

  test('the GPU setup card tells users to restart Eve after CPU fallback fails', () => {
    // Render the production card with the failed replacement server's state.
    const body = gpuCard.render({
      gpuPack: { state: { status: 'ready', packId: 'installed-pack' } },
      engine: {
        sharedServerState: {
          status: 'running',
          runtime: { pack_id: null, effective_device: null },
          engineStatus: { status: 'error' },
        },
        gpuFallbackWarning: null,
      },
    }).markup;
    expect(body).toContain('restart Eve to use GPU support');
  });

  test('GPU setup card ignores pre-pack cuda_unavailable/cuda_dll_missing warnings and keeps restart instruction', () => {
    const renderCard = (sharedServerState: ServerStatePayload, gpuFallbackWarning: unknown) =>
      gpuCard.render({
        gpuPack: { state: { status: 'ready', packId: 'installed-pack', restartRequired: true } },
        engine: { sharedServerState, gpuFallbackWarning },
      }).markup;

    for (const serverWarning of [
      {
        code: 'cuda_unavailable',
        message: 'CUDA was requested but is not available: The optional GPU runtime is not installed.',
        action: 'Install a compatible NVIDIA driver or switch to CPU mode in Settings > Server.',
        severity: 'warning' as const,
      },
      {
        code: 'cuda_dll_missing',
        message: 'CTranslate2 did not confirm CUDA runtime support.',
        action: 'Check the CTranslate2 CUDA runtime and compatible NVIDIA driver, or switch to CPU mode in Settings > Server.',
        severity: 'warning' as const,
      },
    ]) {
      const sharedServerState: ServerStatePayload = {
        status: 'running',
        managed: true,
        runtime: { app_build: '0.9.0-beta.5', server_build: '0.9.0-beta.5', pack_id: null, effective_device: 'cpu' },
        engineStatus: { current: 'whisper', status: 'ready' },
        diagnostics: {
          generated_at: '2026-12-02T00:00:00Z',
          cuda: { available: false, device: 'cpu' },
          cuda_dlls: { available: false },
          nvidia_driver: { available: true },
          vc_redist: { required: false },
          warnings: [serverWarning],
        },
      };
      const selected = selectGpuFallbackWarning(sharedServerState);
      expect(selected).toBeNull();
      const body = renderCard(sharedServerState, selected);
      expect(body).toContain('Installed · restart Eve to use GPU support.');
      expect(body).not.toContain('NVIDIA driver');
      expect(body).not.toContain('CTranslate2');
    }

    // Actual ServerManager GPU->CPU fallback notice still surfaces when CPU server is ready.
    const fallbackState: ServerStatePayload = {
      status: 'running',
      managed: true,
      runtime: { app_build: '0.9.0-beta.5', server_build: '0.9.0-beta.5', pack_id: null, effective_device: 'cpu' },
      engineStatus: { current: 'whisper', status: 'ready' },
      diagnostics: {
        generated_at: '2026-12-02T00:00:00Z',
        cuda: { available: false, device: 'cpu' },
        cuda_dlls: { available: true },
        nvidia_driver: { available: false },
        vc_redist: { required: false },
        warnings: [{
          code: 'cuda_unavailable',
          message: 'GPU unavailable — running on CPU: The selected model could not initialize the CUDA runtime.',
          severity: 'warning',
        }],
      },
    };
    const fallbackSelected = selectGpuFallbackWarning(fallbackState);
    expect(fallbackSelected?.code).toBe('cuda_unavailable');
    const fallbackBody = renderCard(fallbackState, fallbackSelected);
    expect(fallbackBody).toContain('GPU unavailable — running on CPU');
  });

  test('keeps server status in Engine and nests full diagnostics under Troubleshooting', async () => {
    const { controller, dispose } = engine.create({ getServerSettings: async () => serverResponse() }, { serverState: running });
    try {
      expect(await controller.loadServerSettings()).toBeTrue();
      const { markup } = page.render({}, { engine: controller });
      const inEngine = markup.slice(markup.indexOf('id="settings-engine"'), markup.indexOf('id="settings-app"'));
      const disclosure = inEngine.slice(inEngine.indexOf('id="troubleshooting-heading"'));
      expect(disclosure).toContain('aria-label="Server. running · model ready"');
      expect(disclosure).toMatch(/data-server-diagnostics[\s\S]*data-server-view/);
      expect(markup.match(/<div data-server-view/g)).toHaveLength(1);
      expect([...markup.matchAll(/<h2 [^>]*>([^<]*)<\/h2>/g)].map(([, title]) => title)).not.toContain('Server');
      expect(markup).not.toContain('Auto-start server');
      expect(markup).not.toMatch(/external server|data-server-mode-surface|data-external-server/i);
    } finally {
      dispose();
    }
  });

  test('presents diagnostics, health and logs as labelled parts of one view, with no management mode', () => {
    const { markup } = view();
    const sections = [...markup.matchAll(/<section data-server-section="([^"]*)"[^>]*aria-labelledby="([^"]*)"/g)];
    expect(sections.map(([, name]) => name)).toEqual(['diagnostics', 'health', 'logs']);
    for (const [, , labelledBy] of sections) expect(markup).toContain(`<h3 id="${labelledBy}"`);
    expect(markup).not.toContain('<h2');
    expect(textOf(markup)).not.toMatch(/external|auto-?start/i);
    expect(markup).not.toContain('data-server-action-restriction');
  });

  test('starts, stops and restarts the managed server', async () => {
    const calls: string[] = [];
    const record = (name: string) => async () => { calls.push(name); };
    globalThis.window = {
      murmurMain: { startServer: record('start'), stopServer: record('stop'), restartServer: record('restart') },
    } as unknown as typeof globalThis.window;

    await view().click('Restart');
    await view().click('Stop');
    for (const status of ['stopped', 'idle', 'error'] as const) await view({ status, managed: true }).click('Start');
    expect(calls.splice(0)).toEqual(['restart', 'stop', 'start', 'start', 'start']);

    const unmanaged = view({ ...running, managed: false });
    for (const name of ['Restart', 'Stop']) {
      expect(unmanaged.button(name)!.disabled).toBeTrue();
      unmanaged.click(name);
    }
    expect(view({ status: 'starting', managed: true }).button('Start')!.disabled).toBeTrue();
    expect(calls).toEqual([]);
  });

  test('states health facts plainly, including a zero uptime', () => {
    const details = (state: Partial<ServerStatePayload>) => {
      const { markup } = view({ ...running, ...state });
      return textOf(markup.match(/<dl data-server-health-details[^>]*>[\s\S]*?<\/dl>/)?.[0] ?? '');
    };
    expect(details({})).toBe('');
    expect(details({ version: '1.2.3' })).toBe('Versionv1.2.3');
    expect(details({ uptime: 0 })).toBe('Uptime0s');
    expect(details({ port: 8000, pid: 42 })).toBe('Port8000 PID42');

    const status = (engineStatus: 'ready' | 'loading' | 'error') => {
      const { markup } = view({ ...running, engineStatus: { current: 'whisper', status: engineStatus } });
      return { label: textOf(markup.match(/<span data-server-status[^>]*>[\s\S]*?<\/span>/)![0]), pings: markup.includes('motion-safe:animate-ping'), markup };
    };
    expect([status('ready').label, status('loading').label, status('error').label]).toEqual(['Running', 'Preparing model', 'Needs attention']);
    expect([status('ready').pings, status('loading').pings]).toEqual([true, false]);
    expect(status('ready').markup).not.toContain('Server status:');
    expect(tag(status('ready').markup, 'data-server-health-status')).toContain('md:grid-cols-[auto_minmax(0,1fr)_auto]');
  });

  test('shows warnings and download progress without a second announcement', () => {
    const { markup } = view({
      ...running,
      modelDownload: { model: 'large-v3-turbo', size_gb: 1.5, status: 'downloading', progress_percent: 42 },
      diagnostics: {
        generated_at: '2026-12-02T00:00:00Z',
        cuda: { available: false, device: 'cpu' },
        cuda_dlls: { available: false },
        nvidia_driver: { available: false },
        vc_redist: { required: false },
        warnings: [{ code: 'synthetic_warning', message: 'Synthetic diagnostic warning', severity: 'warning' }],
      },
    });
    expect(markup).toMatch(/data-server-diagnostic-warnings[\s\S]*Synthetic diagnostic warning/);
    expect(markup).toContain('model-progress-inline');
    // The app announces progress already; here only the log loading line is live.
    expect(markup.match(/aria-live="polite"/g)).toHaveLength(1);
    expect(tag(markup, 'data-server-logs-loading')).toContain('role="status" aria-live="polite"');
  });

  test('copies the diagnostics summary, with its outcome tied to the button', () => {
    let copies = 0;
    globalThis.window = { murmurMain: { copyDiagnostics: async () => { copies += 1; } } } as unknown as typeof globalThis.window;
    const rendered = view();
    const describedBy = attributeOf(tag(rendered.markup, 'data-server-diagnostics-copy'), 'aria-describedby');
    expect(rendered.markup).toContain(`<span id="${describedBy}"`);
    rendered.click('Copy diagnostics');
    expect(copies).toBe(1);
  });

  test('keeps the log disclosure closed by default and its privacy warning always visible', () => {
    for (const open of [false, true]) {
      const { markup } = view(running, { state: 'ready', entries: entries(1), open });
      const toggle = tag(markup, 'data-server-logs-toggle');
      expect(attributeOf(toggle, 'aria-expanded')).toBe(String(open));
      expect(attributeOf(toggle, 'aria-label')).toBe('Server logs, 1 log');
      const output = markup.match(new RegExp(`<div id="${attributeOf(toggle, 'aria-controls')}"[^>]*>`))![0];
      expect(/\shidden\b/.test(output)).toBe(!open);
      const warning = tag(markup, 'data-server-logs-privacy');
      expect(attributeOf(warning, 'id')).toBe(attributeOf(toggle, 'aria-describedby'));
      expect(attributeOf(warning, 'id')).toBe(attributeOf(tag(markup, 'data-server-logs-copy'), 'aria-describedby'));
      expect(warning).not.toMatch(/\shidden\b/);
      // Outside the collapsible region, so it shows before the logs do.
      expect(markup.indexOf(warning)).toBeLessThan(markup.indexOf(output));
      expect(markup).toContain('Logs may contain local paths. Review before sharing.');
    }
  });

  test('says whether logs are loading, unavailable or empty, and copies only real ones', () => {
    const copied: string[] = [];
    globalThis.window = { murmurMain: { copyToClipboard: async (text: string) => { copied.push(text); } } } as unknown as typeof globalThis.window;
    for (const [logs, state] of [
      [{ state: 'loading' }, 'loading'],
      [{ state: 'error' }, 'error'],
      [{ state: 'ready' }, 'empty'],
    ] as const) {
      const rendered = view(running, { ...logs, open: true });
      expect([...rendered.markup.matchAll(/data-server-logs-state="([^"]*)"/g)].map(([, name]) => name)).toEqual([state]);
      expect(rendered.markup.includes(SERVER_LOG_LOAD_ERROR)).toBe(state === 'error');
      expect(rendered.button('Retry') !== undefined).toBe(state === 'error');
      expect(rendered.markup).not.toContain('data-server-log-output');
      expect(rendered.button('Copy raw logs')!.disabled).toBeTrue();
      expect(rendered.markup).not.toMatch(/opacity-45|pointer-events-none|select-none|focus-within/);
    }
    view(running, { state: 'ready', entries: entries(2), open: true }).click('Copy raw logs');
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain('synthetic line 0');
    expect(copied[0]).toContain('synthetic line 1');
  });

  test('makes a long log the only bounded nested scroller', () => {
    for (const [count, size] of [[SHORT_SERVER_LOG_ENTRY_LIMIT, 'short'], [SHORT_SERVER_LOG_ENTRY_LIMIT + 1, 'long']] as const) {
      const { markup } = view(running, { state: 'ready', entries: entries(count), open: true });
      const output = tag(markup, 'data-server-log-output');
      expect(output).toContain('tabindex="0" role="log" aria-label="Server log output"');
      expect(attributeOf(output, 'data-log-size')).toBe(size);
      const classes = attributeOf(output, 'class')!.split(' ');
      const bounded = ['max-h-64', 'overflow-y-auto', 'overscroll-contain'];
      expect(bounded.filter((name) => classes.includes(name))).toEqual(size === 'long' ? bounded : []);
      expect(classes.includes('overflow-hidden')).toBe(size === 'short');
      expect(markup.match(/overflow-(?:y-)?(?:auto|scroll)/g) ?? []).toHaveLength(size === 'long' ? 1 : 0);
      for (const control of [output, tag(markup, 'data-server-logs-toggle'), tag(markup, 'data-server-logs-copy')]) {
        expect(control).toContain('focus:outline-offset-[-2px]');
      }
    }
  });

  test('wraps long diagnostic text', () => {
    const { markup } = view(running, { state: 'error', open: true });
    for (const element of [tag(markup, 'data-server-status'), tag(markup, 'data-server-logs-privacy')]) {
      expect(element).toContain('[overflow-wrap:anywhere]');
    }
    expect(markup).toMatch(new RegExp(`<p class="[^"]*\\[overflow-wrap:anywhere\\][^"]*">${SERVER_LOG_LOAD_ERROR}`));
  });

  test('keeps ServerView monochrome, locally styled and respectful of system preferences', () => {
    const { rules, declared } = styleRules('views/ServerView.svelte');
    expect(rules.filter((rule) => !rule.scoped).map(({ selector }) => selector)).toEqual([]);
    const secondary = 'var(--fg2, #9b9b9b) !important';
    for (const color of ['emerald', 'amber', 'red', 'sky']) {
      expect(declared(`[class*="text-${color}-"]:not(button)`).color).toBe(secondary);
    }
    expect(declared('[data-server-health-status] [aria-hidden="true"] > span:last-child')['background-color']).toBe(secondary);
    expect(declared('button:hover:not(:disabled)').color).toStartWith('var(--fg,');

    expect(styleRules('components/SettingsRow.svelte').declared('.settings-row :focus-visible').outline).toStartWith('1px solid');
    const app = styleRules('app.css');
    expect(app.declared('*', '(prefers-reduced-motion: reduce)')['animation-duration']).toBe('.01ms !important');
    expect(app.declared(':focus-visible', '(forced-colors: active)').outline).toBe('2px solid Highlight !important');
  });
});
