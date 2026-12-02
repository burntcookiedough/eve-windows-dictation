import { mkdtempSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, test } from 'bun:test';
import {
  isElectronLaunchAllowed,
  runElectronFixture,
} from './support/launch-electron.mjs';

describe('native shutdown acknowledgement', () => {
  test.skipIf(process.platform !== 'win32' || !isElectronLaunchAllowed())(
    'waits for renderer acknowledgement and allows retry after rejection',
    async () => {
      const tempRoot = mkdtempSync(join(tmpdir(), 'eve-shutdown-ack-test-'));
      const resolvedTempRoot = resolve(tempRoot);
      const resolvedOsTemp = resolve(tmpdir());
      if (dirname(resolvedTempRoot) !== resolvedOsTemp || !basename(resolvedTempRoot).startsWith('eve-shutdown-ack-test-')) {
        throw new Error(`Refusing unexpected shutdown test path: ${resolvedTempRoot}`);
      }

      try {
        const { stdout, stderr, exitCode, signal } = await runElectronFixture({
          runnerPath: resolve(import.meta.dir, 'fixtures', 'shutdown-ack-electron.cjs'),
          env: { EVE_SHUTDOWN_ACK_TEMP_ROOT: resolvedTempRoot },
          timeoutMs: 15_000,
          label: 'Electron shutdown probe',
        });

        if (exitCode !== 0) {
          throw new Error([
            `Electron shutdown probe failed (status ${exitCode}, signal ${signal ?? 'none'}).`,
            stdout,
            stderr,
          ].filter(Boolean).join('\n'));
        }

        const proofLine = stdout.split(/\r?\n/).find((line) => line.startsWith('SHUTDOWN_ACK_PROOF='));
        expect(proofLine).toBeDefined();
        const proof = JSON.parse(proofLine!.slice('SHUTDOWN_ACK_PROOF='.length));
        expect(proof).toMatchObject({
          attemptCount: 2,
          failureShowCalled: true,
          failureFocusCalled: true,
          willQuitBeforeAck: false,
          acknowledged: true,
          willQuitAfterAck: true,
          willQuitCount: 1,
        });
        expect(proof.retryAckDelayMs).toBeGreaterThan(5000);
        console.log(proofLine);
      } finally {
        rmSync(resolvedTempRoot, { recursive: true, force: true });
      }
    },
    25_000,
  );
});
