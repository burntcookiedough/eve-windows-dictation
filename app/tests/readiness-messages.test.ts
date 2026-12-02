import { describe, expect, test } from 'bun:test';
import {
  formatReadinessMessage,
  getReadinessMessage,
  resolveReadinessErrorCode,
  resolveServerReadinessErrorCode,
} from '../src/shared/readiness-messages';
import { condenseWarning } from '../src/renderer/overlay/pill-view';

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

  test('shares exact titles between overlay condenseWarning and getReadinessMessage', () => {
    for (const code of [
      'audio_capture_NotAllowedError',
      'audio_capture_NotFoundError',
      'audio_capture_AudioCaptureError',
      'insufficient_space',
      'cuda_unavailable',
      'engine_failed',
      'vram_exhausted',
    ]) {
      const full = formatReadinessMessage(getReadinessMessage(code));
      expect(condenseWarning(code, full)).toBe(getReadinessMessage(code).title);
    }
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

    expect(resolveServerReadinessErrorCode({
      error: undefined,
      engineStatus: { current: 'whisper', status: 'error', message: 'Unknown native error' },
      modelDownload: undefined,
    })).toBe('engine_failed');
  });
});
