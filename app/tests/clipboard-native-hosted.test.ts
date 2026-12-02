import { mkdtempSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from 'bun:test';
import { buildPasteHelper } from '../scripts/paste-helper-build.js';
import {
  isElectronLaunchAllowed,
  runElectronFixture,
} from './support/launch-electron.mjs';

const hostedWindows = process.platform === 'win32'
  && process.env.GITHUB_ACTIONS === 'true'
  && process.env.RUNNER_ENVIRONMENT === 'github-hosted';

test.skipIf(!hostedWindows || !isElectronLaunchAllowed())(
  'native clipboard round trip on disposable hosted Windows',
  async () => {
    buildPasteHelper();
    const root = resolve(mkdtempSync(join(tmpdir(), 'eve-hosted-clipboard-')));
    if (dirname(root) !== resolve(tmpdir()) || !basename(root).startsWith('eve-hosted-clipboard-')) {
      throw new Error('Unexpected hosted clipboard test directory.');
    }
    try {
      const { exitCode, stdout, stderr } = await runElectronFixture({
        runnerPath: resolve(import.meta.dir, 'fixtures/clipboard-native-hosted.cjs'),
        env: { EVE_HOSTED_CLIPBOARD_ROOT: root },
        timeoutMs: 20_000,
        label: 'Hosted clipboard fixture',
      });
      expect(exitCode, stderr).toBe(0);
      expect(stdout).toContain('HOSTED_CLIPBOARD_PROOF=passed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  25_000,
);
