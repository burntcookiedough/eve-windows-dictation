import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  appRoot,
  isElectronLaunchAllowed,
  runRenderedElectronFixture,
} from './support/launch-electron.mjs';

test.skipIf(!isElectronLaunchAllowed())(
  'production Settings GPU controls work offline, confirm removal, preserve preferences and keep progress local',
  async () => {
    const result = await runRenderedElectronFixture({
      fixturePath: '/tests/fixtures/ui/settings-gpu-fixture.html',
      runnerPath: resolve(appRoot, 'tests/fixtures/settings-gpu-electron.cjs'),
      timeoutMs: 30_000,
      userDataPrefix: 'eve-settings-gpu-',
      label: 'GPU rendered fixture',
    });
  expect(result.ready.repair).toBeTrue();
  expect(result.confirmation.calls).toEqual([]);
  expect(result.confirmation.focus).toBe('cancel');
  expect(result.confirmation.reducedMotion).toBeTrue();
  expect(result.removed.normalMotionFocus).toBeTrue();
  expect(result.confirmation.dialog).toContain('settings and downloaded models are not changed');
  expect(result.cancelled.calls).toEqual([]);
  expect(result.cancelled.focus).toBeTrue();
  expect(result.repairing.calls).toEqual(['repair']);
  expect(result.repairing.enabled).toBeFalse();
  expect(result.repairing.status).toContain('Verifying');
  expect(result.fallback).toContain('CPU fallback');
  expect(result.deviceUnknown).toContain('not reported');
  expect(result.deviceUnknown).not.toContain('CPU fallback');
  expect(result.removed.calls).toEqual(['repair', 'remove']);
  expect(result.removed.download).toBeTrue();
  expect(result.interrupted).toBeTrue();
  expect(result.broken).toEqual({ repair: true, remove: true });
  expect(result.repairedBroken).toEqual(['repair', 'remove', 'repair']);
  expect(result.rejectedRepair.alert).toContain('could not be repaired');
  expect(result.rejectedRepair.repairDisabled).toBeFalse();
  expect(result.rejectedRepair.calls).toEqual(['repair', 'remove', 'repair', 'repair']);
  expect(result.rejectedRemove.alert).toContain('could not be removed');
  expect(result.rejectedRemove.removeDisabled).toBeFalse();
  expect(result.rejectedRemove.sheetOpen).toBeFalse();
  expect(result.rejectedRemove.calls).toEqual(['repair', 'remove', 'repair', 'repair', 'remove']);
  for (const rejected of [result.rejectedRepair, result.rejectedRemove]) {
    expect(rejected.hasAction).toBeFalse();
    expect(rejected.hasRepair).toBeTrue();
    expect(rejected.hasRemove).toBeTrue();
    expect(rejected.calls).not.toContain('install');
    expect(rejected.calls).not.toContain('updateSetting');
  }
  for (const layout of result.layouts) {
    expect(layout.overflow).toBeFalse();
    expect(layout.local).toBeTrue();
    expect(layout.value).toBe(62);
  }
  },
  45_000,
);
