import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compile, preprocess } from 'svelte/compiler';
import { render as renderSvelteServer } from 'svelte/server';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import {
  formatDiagnosticWarning,
  formatReadinessMessage,
  getReadinessMessage,
  resolveReadinessErrorCode,
  selectReadinessFailure,
} from '../src/shared/readiness-messages';
import { getServerStatusPhase } from '../src/renderer/app/server-status';
import { GPU_FALLBACK_WARNING_PREFIX } from '../src/shared/constants';
import type { ServerStatePayload } from '../src/shared/types';
import { condenseWarning } from '../src/renderer/overlay/pill-view';
import ts from 'typescript';
import { compileModule } from 'svelte/compiler';

describe('shared readiness message mapping', () => {
  test.each([
    ['connecting', {}, { title: 'Starting speech setup', nextStep: 'Keep Eve open until it is ready.' }],
    ['stale', {}, { title: 'Checking speech model', nextStep: 'Keep Eve open for a moment.' }],
    ['checking', {}, { title: 'Checking speech model files', nextStep: 'Keep Eve open until the check finishes.' }],
    ['downloading', {}, { title: 'Downloading model', nextStep: 'Keep Eve open until the download finishes.' }],
    ['downloading', { percent: 63.6 }, { title: 'Downloading model (64%)', nextStep: 'Keep Eve open until the download finishes.' }],
    ['loading', {}, { title: 'Preparing speech model', nextStep: 'Keep Eve open and try again in a moment.' }],
    ['engine_not_ready', {}, { title: 'Preparing speech model', nextStep: 'Keep Eve open and try again in a moment.' }],
    ['engine_not_ready', { percent: 15 }, { title: 'Downloading model (15%)', nextStep: 'Keep Eve open until the download finishes.' }],
    ['preparing', {}, { title: 'Dictation is ready', nextStep: 'Auto-paste is still starting.' }],
    ['ready', {}, { title: 'Speech model is ready', nextStep: '' }],
    ['paste_degraded', {}, { title: 'Dictation is ready', nextStep: 'Auto-paste is unavailable.' }],
    ['missing', { model: 'large-v3' }, { title: 'large-v3 is not ready', nextStep: 'Open Settings to download or choose a speech model.' }],
    ['partial', { model: 'small' }, { title: 'small needs more files', nextStep: 'Open Settings to finish downloading the model.' }],
    ['unavailable', {}, { title: 'Speech setup unavailable', nextStep: 'Try again in Settings, or restart Eve.' }],
    ['audio_capture_NotAllowedError', {}, { title: 'Microphone blocked', nextStep: 'Allow microphone access in Windows Settings and try again.' }],
    ['audio_capture_NotFoundError', {}, { title: 'No microphone found', nextStep: 'Reconnect your microphone or choose another in Settings.' }],
    ['audio_capture_OverconstrainedError', {}, { title: 'No microphone found', nextStep: 'Reconnect your microphone or choose another in Settings.' }],
    ['audio_capture_AudioCaptureError', {}, { title: 'Microphone unavailable', nextStep: 'Check your microphone in Settings and try again.' }],
    ['insufficient_space', {}, { title: 'Not enough disk space', nextStep: 'Free up disk space, then try again in Settings.' }],
    ['disk_check_failed', {}, { title: 'Could not check disk space', nextStep: 'Check your storage drive, then try again in Settings.' }],
    ['offline_cache_miss', {}, { title: 'Internet connection needed', nextStep: 'Connect to the internet, then try again in Settings.' }],
    ['provider_unreachable', {}, { title: 'Could not download model', nextStep: 'Check your internet connection, then try again in Settings.' }],
    ['download_failed', {}, { title: 'Model download failed', nextStep: 'Check your internet connection and try again in Settings.' }],
    ['authentication_failed', {}, { title: 'Model access denied', nextStep: 'Check your model access or choose another model in Settings.' }],
    ['repository_unavailable', {}, { title: 'Speech model not found', nextStep: 'Choose another speech model in Settings and try again.' }],
    ['cuda_unavailable', {}, { title: 'GPU setup failed', nextStep: 'Switch to CPU in Settings, or restart Eve.' }],
    ['vram_exhausted', {}, { title: 'GPU memory low', nextStep: 'Close other GPU apps or choose a smaller model in Settings.' }],
    ['server_identity_mismatch', {}, { title: 'Speech setup needs restart', nextStep: 'Restart Eve to finish updating.' }],
    ['server_not_found', {}, { title: 'Speech files missing', nextStep: 'Restart Eve, or reinstall if the problem continues.' }],
    ['server_unresponsive', {}, { title: 'Speech setup stopped', nextStep: 'Try again in Settings, or restart Eve.' }],
    ['preparation_interrupted', {}, { title: 'Model setup interrupted', nextStep: 'Restart speech setup in Settings, then select your model again.' }],
    ['engine_failed', {}, { title: 'Speech setup needs attention', nextStep: 'Try again in Settings, or restart Eve.' }],
    ['recording_busy', {}, { title: 'Busy', nextStep: 'Wait for the current dictation to finish.' }],
    ['paste_warming_up', {}, { title: 'Auto-paste starting', nextStep: 'Dictation works now; text will copy if paste is not ready.' }],
  ] as const)('maps %s to plain title and next step', (code, options, expected) => {
    const mapped = getReadinessMessage(code, options);
    expect(mapped).toEqual(expected);
    const full = formatReadinessMessage(mapped);
    expect(full).not.toMatch(/server status|transcription engine/i);
    if (code !== 'ready') {
      expect(mapped.nextStep.length).toBeGreaterThan(0);
    }
  });

  test('shares exact titles and recovery steps between overlay condenseWarning and getReadinessMessage', () => {
    for (const code of [
      'audio_capture_NotAllowedError',
      'audio_capture_NotFoundError',
      'audio_capture_AudioCaptureError',
      'insufficient_space',
      'cuda_unavailable',
      'cuda_dll_missing',
      'engine_failed',
      'vram_exhausted',
    ]) {
      const full = formatReadinessMessage(getReadinessMessage(code));
      expect(condenseWarning(code, full)).toBe(full);
    }
  });

  test('consumes existing engine error_code over generic download detail on 401 failure', () => {
    const authFailure = selectReadinessFailure({
      engineStatus: {
        current: 'whisper',
        status: 'error',
        error_code: 'authentication_failed',
        message: 'Unexpected auth wording',
      },
      modelDownload: {
        model: 'custom/private',
        size_gb: 1.5,
        status: 'error',
        detail: 'download failed',
      },
    });
    expect(authFailure?.code).toBe('authentication_failed');
    expect(authFailure?.formatted).toBe(
      'Model access denied. Check your model access or choose another model in Settings.',
    );

    const cudaFailure = selectReadinessFailure({
      engineStatus: {
        current: 'whisper',
        status: 'error',
        error_code: 'cuda_dll_missing',
        message: 'Native CUDA detail',
        pending: {
          engine: 'whisper',
          status: 'error',
          error_code: 'cuda_unavailable',
          message: 'Ignored pending failure detail',
        },
      },
    });
    expect(cudaFailure?.code).toBe('cuda_dll_missing');
    expect(cudaFailure?.formatted).toBe(
      'GPU support unavailable. Update your NVIDIA driver or switch to CPU in Settings.',
    );
  });

  test('maps CUDA/setup diagnostics to plain copy while preserving the PR #303 GPU fallback warning', () => {
    expect(formatDiagnosticWarning({
      code: 'cuda_unavailable',
      message: 'CUDA was requested but is not available.',
      action: 'Install a compatible NVIDIA driver or switch to CPU mode in Settings > Server.',
      severity: 'warning',
    })).toEqual({
      message: 'GPU setup failed',
      action: 'Switch to CPU in Settings, or restart Eve.',
      url: undefined,
    });

    expect(formatDiagnosticWarning({
      code: 'cuda_dll_missing',
      message: 'CTranslate2 did not confirm CUDA runtime support.',
      action: 'Check the CTranslate2 CUDA runtime and compatible NVIDIA driver, or switch to CPU mode in Settings > Server.',
      url: 'https://example.invalid/driver',
      severity: 'warning',
    })).toEqual({
      message: 'GPU support unavailable',
      action: 'Update your NVIDIA driver or switch to CPU in Settings.',
      url: 'https://example.invalid/driver',
    });

    expect(formatDiagnosticWarning({
      code: 'cuda_unavailable',
      message: `${GPU_FALLBACK_WARNING_PREFIX} using small on CPU for this session.`,
      action: 'Restart Eve to try GPU again.',
      severity: 'warning',
    })).toEqual({
      message: `${GPU_FALLBACK_WARNING_PREFIX} using small on CPU for this session.`,
      action: 'Restart Eve to try GPU again.',
      url: undefined,
    });
  });

  test('classifies server and model errors to actionable codes', () => {
    expect(resolveReadinessErrorCode({
      downloadDetail: 'Not enough free space to prepare the selected model (needs about 3.1 GB free; 1.0 GB available).',
      engineMessage: 'The selected speech model could not be prepared.',
    })).toBe('insufficient_space');

    expect(resolveReadinessErrorCode({
      engineMessage: 'This model is not fully cached and Eve is offline.',
    })).toBe('offline_cache_miss');

    expect(resolveReadinessErrorCode({
      downloadDetail: 'download failed: network error',
    })).toBe('provider_unreachable');

    expect(resolveReadinessErrorCode({
      engineMessage: 'Hugging Face authentication failed while preparing this model.',
    })).toBe('authentication_failed');

    expect(resolveReadinessErrorCode({
      engineMessage: 'The selected model repository could not be accessed.',
    })).toBe('repository_unavailable');

    expect(resolveReadinessErrorCode({
      engineMessage: 'The selected model could not initialize the CUDA runtime.',
    })).toBe('cuda_unavailable');

    expect(resolveReadinessErrorCode({
      serverError: 'Server runtime identity did not match this Eve build',
    })).toBe('server_identity_mismatch');

    expect(resolveReadinessErrorCode({
      serverError: 'Cannot find server executable',
    })).toBe('server_not_found');

    expect(resolveReadinessErrorCode({
      serverError: 'Server process exited unexpectedly',
    })).toBe('server_unresponsive');

    expect(selectReadinessFailure({
      error: undefined,
      engineStatus: { current: 'whisper', status: 'error', message: 'Unknown native error' },
      modelDownload: undefined,
    })?.code).toBe('engine_failed');
  });
});

describe('ServerView readiness and diagnostic rendering', () => {
  let workDir: string;
  let renderServerView: (state: ServerStatePayload) => string;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'eve-server-view-ssr-'));
    const modelProgressUrl = new URL('../src/shared/model-progress.ts', import.meta.url).href;
    const readinessUrl = new URL('../src/shared/readiness-messages.ts', import.meta.url).href;
    const serverLogUrl = new URL('../src/renderer/app/server-log.ts', import.meta.url).href;

    const statusStubPath = join(workDir, 'server-status-stub.mjs');
    writeFileSync(
      statusStubPath,
      `import { writable } from ${JSON.stringify(import.meta.resolve('svelte/store'))};
      export const serverStatusState = writable({ phase: 'error', announcement: '', state: null });
      `,
    );
    const statusStubUrl = pathToFileURL(statusStubPath).href;

    const cardStubPath = join(workDir, 'model-progress-card-stub.mjs');
    writeFileSync(cardStubPath, 'export default function ModelProgressCard() { return ""; }\n');
    const cardStubUrl = pathToFileURL(cardStubPath).href;

    const svelteSource = readFileSync(new URL('../src/renderer/app/views/ServerView.svelte', import.meta.url), 'utf8');
    const preprocessed = await preprocess(svelteSource, vitePreprocess(), { filename: 'ServerView.svelte' });
    let compiled = compile(preprocessed.code, { filename: 'ServerView.svelte', generate: 'server', dev: false }).js.code
      .replaceAll('svelte/internal/server', import.meta.resolve('svelte/internal/server'))
      .replace(/from ['"]svelte['"]/g, `from ${JSON.stringify(import.meta.resolve('svelte'))}`)
      .replace(/from ['"]\.\.\/components\/ModelProgressCard\.svelte['"]/g, `from ${JSON.stringify(cardStubUrl)}`)
      .replace(/from ['"]\$shared\/model-progress['"]/g, `from ${JSON.stringify(modelProgressUrl)}`)
      .replace(/from ['"]\$shared\/readiness-messages['"]/g, `from ${JSON.stringify(readinessUrl)}`)
      .replace(/from ['"]\.\.\/server-status['"]/g, `from ${JSON.stringify(statusStubUrl)}`)
      .replace(/from ['"]\.\.\/server-log['"]/g, `from ${JSON.stringify(serverLogUrl)}`);

    const outPath = join(workDir, 'ServerView.mjs');
    writeFileSync(outPath, compiled);
    const mod = await import(pathToFileURL(outPath).href);
    const statusMod = await import(statusStubUrl);

    renderServerView = (state) => {
      statusMod.serverStatusState.set({ phase: 'error', announcement: '', state });
      return renderSvelteServer(mod.default).body;
    };
  });

  afterAll(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test('shows one auth recovery message on 401 and routes CUDA diagnostics without Settings > Server', () => {
    const html = renderServerView({
      status: 'running',
      managed: true,
      engineStatus: {
        current: 'whisper',
        status: 'error',
        error_code: 'authentication_failed',
        message: 'Hugging Face authentication failed while preparing this model.',
      },
      modelDownload: {
        model: 'custom/private',
        size_gb: 1.5,
        status: 'error',
        detail: 'download failed',
      },
      diagnostics: {
        generated_at: '2026-12-03T00:00:00Z',
        cuda: { available: false, device: 'cuda' },
        cuda_dlls: { available: false },
        nvidia_driver: { available: true },
        vc_redist: { required: false },
        warnings: [
          {
            code: 'cuda_unavailable',
            message: 'CUDA was requested but is not available.',
            action: 'Install a compatible NVIDIA driver or switch to CPU mode in Settings > Server.',
            severity: 'warning',
          },
          {
            code: 'cuda_unavailable',
            message: `${GPU_FALLBACK_WARNING_PREFIX} using small on CPU for this session.`,
            action: 'Restart Eve to try GPU again.',
            severity: 'warning',
          },
        ],
      },
    });

    expect(html).toContain('Model access denied');
    expect(html).toContain('Check your model access or choose another model in Settings.');
    expect(html).not.toContain('Check your internet connection');
    expect(html).not.toContain('Model download failed');
    expect(html).not.toContain('Settings &gt; Server');
    expect(html).not.toContain('Settings > Server');
    expect(html).toContain('GPU setup failed');
    expect(html).toContain('Switch to CPU in Settings, or restart Eve.');
    expect(html).toContain(`${GPU_FALLBACK_WARNING_PREFIX} using small on CPU for this session.`);
  });

  test('shows one process-exit recovery card over retained 401 engine and download details', () => {
    const html = renderServerView({
      status: 'error',
      managed: true,
      error: 'Server runtime identity changed',
      engineStatus: {
        current: 'whisper',
        status: 'error',
        error_code: 'authentication_failed',
        message: 'Hugging Face authentication failed while preparing this model.',
        pending: {
          engine: 'whisper',
          model: 'custom/private',
          status: 'error',
          error_code: 'authentication_failed',
          message: 'Hugging Face authentication failed while preparing this model.',
        },
      },
      modelDownload: {
        model: 'custom/private',
        size_gb: 1.5,
        status: 'error',
        detail: 'download failed',
      },
    });

    expect(html).toContain('Speech setup needs restart');
    expect(html).toContain('Restart Eve to finish updating.');
    expect(html).not.toContain('Model access denied');
    expect(html).not.toContain('Model download failed');
  });
});

describe('selectReadinessFailure priority and Settings status label', () => {
  test('enforces process failure > engine error_code > download detail and ignores pending error objects', () => {
    expect(selectReadinessFailure({
      status: 'error',
      error: 'Server runtime identity changed',
      engineStatus: {
        current: 'whisper',
        status: 'error',
        error_code: 'authentication_failed',
        message: 'Hugging Face authentication failed while preparing this model.',
        pending: {
          engine: 'whisper',
          model: 'custom/private',
          status: 'error',
          error_code: 'authentication_failed',
          message: 'Hugging Face authentication failed while preparing this model.',
        },
      },
      modelDownload: {
        model: 'custom/private',
        size_gb: 1.5,
        status: 'error',
        detail: 'Not enough free space to prepare the selected model.',
      },
    })).toEqual({
      code: 'server_identity_mismatch',
      message: { title: 'Speech setup needs restart', nextStep: 'Restart Eve to finish updating.' },
      formatted: 'Speech setup needs restart. Restart Eve to finish updating.',
    });

    expect(selectReadinessFailure({
      status: 'running',
      engineStatus: {
        current: 'whisper',
        status: 'error',
        error_code: 'authentication_failed',
        message: 'Hugging Face authentication failed while preparing this model.',
      },
      modelDownload: {
        model: 'large-v3',
        size_gb: 2.9,
        status: 'error',
        detail: 'Not enough free space to prepare the selected model.',
      },
    })).toEqual({
      code: 'authentication_failed',
      message: {
        title: 'Model access denied',
        nextStep: 'Check your model access or choose another model in Settings.',
      },
      formatted: 'Model access denied. Check your model access or choose another model in Settings.',
    });

    expect(selectReadinessFailure({
      status: 'running',
      engineStatus: {
        current: 'whisper',
        status: 'ready',
        pending: {
          engine: 'whisper',
          model: 'custom/private',
          status: 'error',
          error_code: 'cuda_unavailable',
          message: 'CUDA failed',
        },
      },
      modelDownload: { model: 'large-v3-turbo', size_gb: 1.5, status: 'ready', phase: 'ready' },
    })).toBeNull();
  });

  test('Settings shows loading and terminal failures from the current server snapshot', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'eve-settings-status-label-'));
    try {
      const settingsSource = readFileSync(new URL('../src/renderer/app/views/SettingsView.svelte', import.meta.url), 'utf8');
      const script = settingsSource.split('<script lang="ts">')[1]!.split('</script>')[0]!;
      const parsed = ts.createSourceFile('SettingsView.ts', script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const decl = (name: string) => {
        const stmt = parsed.statements.find(
          (node) => ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name),
        );
        if (!stmt) throw new Error(`Missing declaration ${name}`);
        return stmt.getText(parsed);
      };
      const readinessUrl = new URL('../src/shared/readiness-messages.ts', import.meta.url).href;
      const statusUrl = new URL('../src/renderer/app/server-status.ts', import.meta.url).href;
      const txUrl = new URL('../src/renderer/app/engine-settings-transaction.ts', import.meta.url).href;
      const input = `
        import { formatReadinessMessage, getModelProgressPhase, getReadinessMessage, selectReadinessFailure } from '${readinessUrl}';
        import { getServerStatusPhase } from '${statusUrl}';
        import { enginePreparationPhase } from '${txUrl}';
        export function evaluateSettingsStatus(serverState, engineStatusOverride = null) {
          let result;
          const dispose = $effect.root(() => {
            const sharedServerState = serverState;
            const engineStatus = engineStatusOverride ?? null;
            const sharedServerRevision = 0;
            const settingsEngineRevision = engineStatusOverride === null ? null : sharedServerRevision;
            const serverConnected = serverState?.status === 'running';
            const stagedPreset = null;
            const enginePreparationActive = false;
            const engineApplying = false;
            const engineApplyError = '';
            ${decl('settingsEngineIsNewer')}
            ${decl('sharedEngineStatus')}
            ${decl('currentServerSnapshot')}
            ${decl('preparationFailed')}
            ${decl('engineFailure')}
            ${decl('engineFailureMessage')}
            ${decl('enginePendingMessage')}
            ${decl('serverStatusLabel')}
            result = { serverStatusLabel, enginePendingMessage, engineFailureMessage };
          });
          dispose();
          return result;
        }
      `;
      const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(input);
      const compiled = compileModule(js, { filename: 'settingsStatus.svelte.js', generate: 'client', dev: false }).js.code
        .replaceAll('svelte/internal/client', import.meta.resolve('svelte/internal/client'));
      const outPath = join(workDir, 'settingsStatus.mjs');
      writeFileSync(outPath, compiled);
      const { evaluateSettingsStatus } = await import(pathToFileURL(outPath).href);

      const loading = evaluateSettingsStatus({
        status: 'running',
        managed: true,
        engineStatus: { current: 'whisper', status: 'loading' },
        modelDownload: {
          model: 'large-v3-turbo',
          size_gb: 1.5,
          status: 'downloading',
          phase: 'loading',
          progress_percent: 100,
        },
      });
      expect(loading.serverStatusLabel).toBe('running · preparing model');
      expect(loading.enginePendingMessage).toBe(
        'Preparing large-v3-turbo. Keep Eve open and try again in a moment.',
      );

      const terminal401 = evaluateSettingsStatus({
        status: 'running',
        managed: true,
        engineStatus: {
          current: 'whisper',
          status: 'error',
          error_code: 'authentication_failed',
          message: 'Hugging Face authentication failed while preparing this model.',
          pending: {
            engine: 'whisper',
            model: 'custom/private',
            status: 'error',
            error_code: 'authentication_failed',
            message: 'Hugging Face authentication failed while preparing this model.',
          },
        },
      });

      expect(terminal401.serverStatusLabel).toBe('running · needs attention');
      expect(terminal401.serverStatusLabel).not.toContain('preparing');
      expect(terminal401.enginePendingMessage).toBe('');
      expect(terminal401.engineFailureMessage).toBe(
        'Model access denied. Check your model access or choose another model in Settings.',
      );

      const readyFromSettings = evaluateSettingsStatus(
        {
          status: 'running',
          managed: true,
          engineStatus: { current: 'whisper', status: 'loading' },
          modelDownload: {
            model: 'large-v3',
            size_gb: 2.9,
            status: 'error',
            detail: 'Not enough free space to prepare the selected model (needs about 3.1 GB free; 1.0 GB available).',
          },
        },
        { current: 'whisper', status: 'ready' },
      );
      expect(readyFromSettings.serverStatusLabel).toBe('running · model ready');
      expect(readyFromSettings.engineFailureMessage).toBe('');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
