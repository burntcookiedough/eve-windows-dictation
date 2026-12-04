import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { selectGpuFallbackWarning } from '../src/renderer/app/server-status';
import type { ServerStatePayload } from '../src/shared/types';

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

const settingsView = source('../src/renderer/app/views/SettingsView.svelte');
const serverView = source('../src/renderer/app/views/ServerView.svelte');
const serverFixture = source('./fixtures/ui/SettingsServerFixture.svelte');
const settingsRow = source('../src/renderer/app/components/SettingsRow.svelte');
const appCss = source('../src/renderer/app/app.css');
const primaryPage = source('../src/renderer/app/components/PrimaryPage.svelte');

describe('Settings server and diagnostics contracts', () => {
  test('Troubleshooting shows progress for a pending download without a phase', async () => {
    const pendingStatus = settingsView.match(/{#if engineFailure}[\s\S]*?{\/if}/)?.[0];
    if (!pendingStatus) throw new Error('Missing Troubleshooting readiness message');
    const readinessUrl = new URL('../src/shared/readiness-messages.ts', import.meta.url).href;
    const { js } = compile(`
      <script>
        import { formatReadinessMessage, getModelProgressPhase, getReadinessMessage, selectReadinessFailure } from ${JSON.stringify(readinessUrl)};
        let { currentServerSnapshot } = $props();
        let sharedEngineStatus = $derived(currentServerSnapshot.engineStatus);
        let engineFailure = $derived(selectReadinessFailure(currentServerSnapshot));
      </script>
      ${pendingStatus}
    `, { generate: 'server' });

    const fixtureDir = mkdtempSync(join(tmpdir(), 'eve-settings-pending-status-'));
    try {
      const fixture = join(fixtureDir, 'pending-status.mjs');
      writeFileSync(fixture, js.code.replace('svelte/internal/server', import.meta.resolve('svelte/internal/server')));
      const { default: PendingStatus } = await import(pathToFileURL(fixture).href);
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

      const { body } = render(PendingStatus, { props: { currentServerSnapshot } });
      expect(body).toContain('Downloading model (42%). Keep Eve open until the download finishes.');
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  test('the GPU setup card tells users to restart Eve after CPU fallback fails', async () => {
    // Render the production status paragraph with the failed replacement server's state.
    const status = settingsView.match(/<p data-gpu-pack-status>[\s\S]*?<\/p>/)?.[0];
    const { js } = compile(
      `<script>let { gpuPackState, sharedServerState, gpuFallbackWarning } = $props();</script>${status}`,
      { generate: 'server' },
    );
    const fixtureDir = mkdtempSync(join(tmpdir(), 'eve-settings-gpu-status-'));
    try {
      const fixture = join(fixtureDir, 'gpu-pack-status.mjs');
      writeFileSync(fixture, js.code.replace('svelte/internal/server', import.meta.resolve('svelte/internal/server')));
      const { default: GpuPackStatus } = await import(pathToFileURL(fixture).href);
      const { body } = render(GpuPackStatus, {
        props: {
          gpuPackState: { status: 'ready', packId: 'installed-pack' },
          sharedServerState: {
            status: 'running',
            runtime: { pack_id: null, effective_device: null },
            engineStatus: { status: 'error' },
          },
          gpuFallbackWarning: null,
        },
      });
      expect(body).toContain('restart Eve to use GPU support');
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  test('GPU setup card ignores pre-pack cuda_unavailable/cuda_dll_missing warnings and keeps restart instruction', async () => {
    const status = settingsView.match(/<p data-gpu-pack-status>[\s\S]*?<\/p>/)?.[0];
    const { js } = compile(
      `<script>let { gpuPackState, sharedServerState, gpuFallbackWarning } = $props();</script>${status}`,
      { generate: 'server' },
    );
    const fixtureDir = mkdtempSync(join(tmpdir(), 'eve-settings-gpu-guidance-'));
    try {
      const fixture = join(fixtureDir, 'gpu-pack-status.mjs');
      writeFileSync(fixture, js.code.replace('svelte/internal/server', import.meta.resolve('svelte/internal/server')));
      const { default: GpuPackStatus } = await import(pathToFileURL(fixture).href);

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
        const { body } = render(GpuPackStatus, {
          props: {
            gpuPackState: { status: 'ready', packId: 'installed-pack', restartRequired: true },
            sharedServerState,
            gpuFallbackWarning: selected,
          },
        });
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
      const { body: fallbackBody } = render(GpuPackStatus, {
        props: {
          gpuPackState: { status: 'ready', packId: 'installed-pack', restartRequired: true },
          sharedServerState: fallbackState,
          gpuFallbackWarning: fallbackSelected,
        },
      });
      expect(fallbackBody).toContain('GPU unavailable — running on CPU');
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  test('keeps server status in Engine and nests full diagnostics under Advanced', () => {
    expect(settingsView).toContain('<SettingsSection title="Engine"');
    expect(settingsView).toContain('data-server-diagnostics');
    expect(settingsView).toContain('<ServerView />');
    expect(settingsView).toContain('label="Server"');
    expect(settingsView).not.toContain('Auto-start server');
    expect(settingsView).toContain('title="Advanced"');
    expect(settingsView).not.toContain('<SettingsSection title="Server">');
    expect(serverView).not.toContain('<SettingsSection');
    expect(serverView).not.toContain('title="Settings"');
    expect(serverView).toContain('<h3 id={headingId(');
    expect(serverView).not.toContain('embedded');
    expect(serverView).toContain('aria-labelledby={headingId(');
  });

  test('keeps managed lifecycle, health, diagnostics, and logs together', () => {
    expect(settingsView).not.toContain('data-server-mode-surface');
    expect(settingsView).not.toContain('Use external server');
    expect(settingsView).not.toContain('data-external-server-panel');
    expect(serverFixture).not.toContain('external');
    expect(serverView).not.toContain('data-server-section="management"');
    expect(serverView).not.toContain('serverAutoStart');
    expect(serverView).not.toContain('externalMode');
    expect(serverView).not.toContain('data-server-action-restriction');
    expect(serverView).toContain('window.murmurMain.startServer()');
    expect(serverView).toContain('window.murmurMain.stopServer()');
    expect(serverView).toContain('window.murmurMain.restartServer()');
  });

  test('keeps factual status and diagnostics readable without duplicating app announcements', () => {
    expect(serverView).toContain('data-server-health-status');
    expect(serverView).toContain('data-server-health-details');
    expect(serverView).toContain('md:grid-cols-[auto_minmax(0,1fr)_auto]');
    expect(serverView).toContain('data-server-status');
    expect(serverView).toContain('data-server-diagnostic-warnings');
    expect(serverView).toContain('<ModelProgressCard state={modelDownload} announce={false} />');
    expect(serverView).toContain('aria-describedby={diagnosticsStatusId}');
    expect(serverView).toContain('id={diagnosticsStatusId}');
    expect(serverView.match(/aria-live="polite"/g)?.length).toBe(1);
    expect(serverView).toContain('data-server-logs-loading role="status" aria-live="polite"');
    expect(serverView).not.toContain('aria-label={`Server status: ${statusDisplay.label}`}');
    expect(serverView).toContain('motion-safe:animate-ping');
    expect(serverView).toContain('[data-server-view]');
    expect(serverView).not.toContain(':global(');
    expect(serverView).toContain('var(--fg2, #9b9b9b) !important');
    expect(serverView).toContain('button:hover:not(:disabled)');
    expect(settingsRow).toContain(':global(:focus-visible)');
    expect(appCss).toContain('@media (forced-colors: active)');
    expect(appCss).toContain('@media (prefers-reduced-motion: reduce)');
  });

  test('makes logs the only bounded nested scroller and keeps the privacy warning visible', () => {
    expect(serverView).toContain('data-server-logs-toggle');
    expect(serverView).toContain('aria-expanded={showLogs}');
    expect(serverView).toContain('aria-controls={logOutputId}');
    expect(serverView).toContain('aria-describedby={privacyWarningId}');
    expect(serverView).toContain('id={logOutputId} hidden={!showLogs}');
    expect(serverView).toContain('data-server-logs-privacy');
    expect(serverView).toContain('data-server-log-output');
    expect(serverView).toContain('tabindex="0"');
    expect(serverView).toContain('role="log"');
    expect(serverView).toContain('aria-label="Server log output"');
    expect(serverView).toContain('data-log-size={logBodySize}');
    expect(serverView).toContain("${logBodySize === 'long' ? 'max-h-64 overflow-y-auto overscroll-contain' : 'min-h-16 overflow-hidden'}");
    expect(serverView).toContain('data-server-logs-state="loading"');
    expect(serverView).toContain('data-server-logs-state="error"');
    expect(serverView).toContain('data-server-logs-state="empty"');
    expect(serverView).toContain('SERVER_LOG_LOAD_ERROR');
    expect(serverView).not.toContain('data-server-logs-surface class="min-w-0 rounded-xl border border-white/10 bg-white/[0.025] p-4 focus-within');
    expect(serverView).toContain('focus:outline-offset-[-2px]');
    expect(serverView).not.toContain('opacity-45 pointer-events-none select-none');
  });

  test('keeps the Settings page as the only page-level scroll owner and wraps long controls', () => {
    expect(settingsView).not.toContain('overflow-y-auto');
    expect(settingsView).toContain('<PrimaryPage page="settings" scrollOwner="settings-page"');
    expect(primaryPage).toContain('data-scroll-owner={scrollOwner}');
    expect(primaryPage).toContain('class="primary-page__scroll"');
    expect(appCss).toContain('.primary-page__scroll {');
    expect(appCss).toContain('overflow-y: auto;');
    expect(settingsView).toContain('options={toWhisperLanguageOptions()}');
    expect(serverView).toContain('[overflow-wrap:anywhere]');
    expect(serverView).toContain('serverState.version !== undefined');
    expect(serverView).toContain('serverState.uptime !== undefined');
  });
});
