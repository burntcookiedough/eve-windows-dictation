import { describe, expect, test } from 'bun:test';
import { recordingStartRefusal } from '../src/main/dictation/recording-readiness';
import type { ServerStatePayload } from '../src/shared/types';

const ready: ServerStatePayload = {
  status: 'running',
  managed: true,
  wsUrl: 'ws://127.0.0.1:1234',
  engineStatus: { current: 'whisper', status: 'ready' },
};
const loading = { current: 'whisper', status: 'loading', message: 'Loading' } as const;
const download = { model: 'large-v3-turbo', size_gb: 1.5, status: 'downloading', progress_percent: 42 } as const;

describe('recordingStartRefusal', () => {
  test('a packaged build with a ready engine and a URL records', () => {
    expect(recordingStartRefusal(ready, true)).toBeNull();
  });

  test.each(['starting', 'stopping', 'stopped'] as const)('a cached ready engine and URL cannot admit while %s', (status) => {
    const state = { ...ready, status };
    expect(recordingStartRefusal(state, true)?.code).toBe('connecting');
    expect(recordingStartRefusal(state, false)).toBeNull();
  });

  test('development never refuses', () => {
    for (const state of [undefined, { status: 'error', managed: false, error: 'Failed to start server' } as const]) {
      expect(recordingStartRefusal(state, false)).toBeNull();
    }
  });

  // A cached Ready engine and URL can outlive the process, and a failure also
  // wins over the missing URL.
  test.each([
    ['with a cached ready engine and URL', ready],
    ['without a URL', { status: 'running', managed: true } as const],
  ])('a failed process %s reports why', (_label, state) => {
    expect(recordingStartRefusal({ ...state, status: 'error', error: 'Cannot find server executable' }, true)).toEqual({
      code: 'server_not_found',
      message: 'Speech files missing. Restart Eve, or reinstall if the problem continues.',
      level: 'warn',
      logMessage: 'Cannot start recording: speech setup needs attention',
      logFields: {
        serverStatus: 'error',
        engineStatus: 'engineStatus' in state ? 'ready' : 'unknown',
        code: 'server_not_found',
      },
    });
  });

  // The missing URL wins over an engine that is still loading.
  test.each([
    ['no server state', undefined, undefined, undefined],
    ['a ready engine', { ...ready, wsUrl: undefined }, 'running', true],
    ['a loading engine', { status: 'starting', managed: true, engineStatus: loading } as const, 'starting', true],
  ])('%s and no discovered URL is still connecting', (_label, state, serverStatus, managed) => {
    expect(recordingStartRefusal(state, true)).toEqual({
      code: 'connecting',
      message: 'Starting speech setup. Keep Eve open until it is ready.',
      level: 'error',
      logMessage: 'Cannot start recording: managed server URL unavailable',
      logFields: { serverStatus, managed },
    });
  });

  test.each([
    ['downloading', download, 'downloading', 'Downloading model (42%). Keep Eve open until the download finishes.'],
    ['idle', undefined, 'engine_not_ready', 'Preparing speech model. Keep Eve open and try again in a moment.'],
  ])('an engine that is not ready while %s says so', (_label, modelDownload, code, message) => {
    expect(recordingStartRefusal({ ...ready, engineStatus: loading, modelDownload }, true)).toEqual({
      code,
      message,
      level: 'warn',
      logMessage: 'Cannot start recording: speech model is not ready',
      logFields: { engine: 'whisper', engineStatus: 'loading', code, message: 'Loading' },
    });
  });
});
