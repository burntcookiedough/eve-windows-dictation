import { expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  isElectronLaunchAllowed,
  runRenderedElectronFixture,
} from './support/launch-electron.mjs';

test.skipIf(process.platform !== 'win32' || !isElectronLaunchAllowed())(
  'History pagination survives repeated empty filters in rendered Electron',
  async () => {
    const { stdout } = await runRenderedElectronFixture({
      fixturePath: '/tests/fixtures/ui/history-pagination-fixture.html',
      runnerPath: join(import.meta.dir, 'fixtures/history-pagination-electron.cjs'),
      timeoutMs: 20_000,
      viteReadyTimeoutMs: 15_000,
      userDataPrefix: 'eve-pagination-',
      parseJson: false,
      label: 'Pagination fixture',
    });
    expect(stdout).toContain('PAGINATION_PROOF=3');
  },
  40_000,
);
