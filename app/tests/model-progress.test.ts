import { describe, expect, test } from 'bun:test';
import {
  formatProgressBytes,
  formatProgressDuration,
  getModelProgressShortSummary,
  getModelProgressView,
  shouldShowModelProgress,
} from '../src/shared/model-progress';

describe('model progress presentation', () => {
  test('formats download metrics and ETA', () => {
    const view = getModelProgressView({
      model: 'large-v3-turbo',
      size_gb: 1.5,
      status: 'downloading',
      phase: 'downloading',
      progress_percent: 74.4,
      downloaded_bytes: 1_200_000_000,
      total_bytes: 1_621_666_023,
      bytes_per_second: 1_250_000,
      eta_seconds: 338,
      current_file: 'model weights',
    });

    expect(view?.stepLabel).toBe('Step 2 of 3');
    expect(view?.title).toBe('Downloading model (74%)');
    expect(view?.summary).toBe('Fetching model weights. Keep Eve open until the download finishes.');
    expect(view?.metrics).toContain('74%');
    expect(view?.metrics).toContain('About 6 min remaining');
    expect(getModelProgressShortSummary({
      model: 'large-v3-turbo',
      size_gb: 1.5,
      status: 'downloading',
      phase: 'downloading',
      progress_percent: 74.4,
      eta_seconds: 338,
    })).toBe('Downloading model (74%). Keep Eve open until the download finishes. About 6 min remaining.');
  });

  test('uses an indeterminate summary until throughput is known', () => {
    const state = {
      model: 'tiny',
      size_gb: 0.07,
      status: 'downloading' as const,
      phase: 'downloading' as const,
    };
    const view = getModelProgressView(state);

    expect(view?.progressPercent).toBeNull();
    expect(view?.title).toBe('Downloading model');
    expect(view?.metrics).toBe('Estimating time remaining…');
    expect(getModelProgressShortSummary(state)).toBe(
      'Downloading model. Keep Eve open until the download finishes.'
    );
  });

  test('renders the cache-checking stage distinctly', () => {
    const state = {
      model: 'large-v3-turbo',
      size_gb: 1.5,
      status: 'missing' as const,
      phase: 'checking' as const,
    };

    const view = getModelProgressView(state);
    expect(view?.stepLabel).toBe('Step 1 of 3');
    expect(view?.title).toBe('Checking large-v3-turbo');
    expect(view?.summary).toBe('Keep Eve open until the check finishes.');
    expect(view?.metrics).toBeNull();
    expect(getModelProgressShortSummary(state)).toBe('Checking large-v3-turbo. Keep Eve open until the check finishes.');
    expect(shouldShowModelProgress(state)).toBeTrue();
  });

  test('separates loading from network ETA', () => {
    const view = getModelProgressView({
      model: 'large-v3-turbo',
      size_gb: 1.5,
      status: 'ready',
      phase: 'loading',
      progress_percent: 100,
    });

    expect(view?.stepLabel).toBe('Step 3 of 3');
    expect(view?.title).toBe('Preparing large-v3-turbo');
    expect(view?.summary).toBe('Keep Eve open and try again in a moment.');
    expect(view?.metrics).not.toContain('remaining');
  });

  test('does not render a progress card after readiness', () => {
    expect(getModelProgressView({
      model: 'tiny',
      size_gb: 0.07,
      status: 'ready',
      phase: 'ready',
    })).toBeNull();
  });

  test('formats byte and duration boundaries', () => {
    expect(formatProgressBytes(1024 ** 3)).toBe('1.00 GB');
    expect(formatProgressDuration(59)).toBe('less than a minute');
    expect(formatProgressDuration(3660)).toBe('1 hr 1 min');
  });
});
