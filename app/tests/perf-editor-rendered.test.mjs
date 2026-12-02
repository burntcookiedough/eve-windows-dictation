import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  appRoot,
  isElectronLaunchAllowed,
  runRenderedElectronFixture,
} from './support/launch-electron.mjs';

test.skipIf(!isElectronLaunchAllowed())(
  'real Electron editor rejects script events and observes native insertText input',
  async () => {
    const evidence = await runRenderedElectronFixture({
      fixturePath: '/tests/fixtures/ui/isolated-editor-observer.html',
      runnerPath: resolve(appRoot, 'tests/fixtures/perf-editor-electron.cjs'),
      timeoutMs: 30_000,
      label: 'Isolated editor fixture',
    });
    expect(evidence.initial).toBeNull();
    expect(evidence.actual.eventType).toBe('input');
    expect(evidence.actual.charCount).toBe('Fictional validation sentence.'.length);
    expect(evidence.actual.clockDomain).toBe('isolated_editor_performance_now');
    // Native DOM insertion proof only, not an OS paste or dictation latency result.
  },
  45_000,
);
