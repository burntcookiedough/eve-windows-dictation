import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  appRoot,
  isElectronLaunchAllowed,
  runRenderedElectronFixture,
} from './support/launch-electron.mjs';

const settingsViewSource = readFileSync(new URL('../src/renderer/app/views/SettingsView.svelte', import.meta.url), 'utf8');
const settingsMarkup = settingsViewSource.replace(/<script[\s\S]*?<\/script>/, '');
const screenshotDir = resolve(tmpdir(), 'eve-phase2-settings-screenshots');
const electronAllowed = isElectronLaunchAllowed();
const result = electronAllowed
  ? await runRenderedElectronFixture({
      fixturePath: '/tests/fixtures/ui/settings-speech-fixture.html',
      runnerPath: resolve(appRoot, 'tests/fixtures/settings-speech-electron.cjs'),
      env: { EVE_PHASE2_SCREENSHOT_DIR: screenshotDir },
      userDataPrefix: 'eve-settings-speech-',
      label: 'Electron Speech fixture',
    })
  : null;
const measurements = result?.measurements;

describe('rendered Phase 2 Settings/Speech fixture', () => {
  test('keeps the alpha Settings markup free of deferred engine names and controls', () => {
    expect(settingsMarkup).not.toContain('Nemotron');
    expect(settingsMarkup).not.toContain('nemotron_model');
    expect(settingsMarkup).not.toContain('nemotron_device');
  });

  test('routes model Use through only the selected preset patch', () => {
    expect(settingsViewSource).toContain('const patch = presetPatch(preset);');
    expect(settingsViewSource).toContain('pendingEngine = mergeEngineSettingsPatch(pendingEngine, patch);');
    expect(settingsViewSource).toContain('void applyEngineSettings(patch);');
    expect(settingsViewSource).toContain('onclick={() => applyEngineSettings()}');
    expect(settingsViewSource).not.toContain('onclick={applyEngineSettings}');
  });

  test.skipIf(!electronAllowed)('keeps the General and Speech fixture inside one page scroll owner at all zooms', () => {
    expect(measurements.length).toBe(30);
    for (const measurement of measurements) {
      expect(measurement.owner.overflowY).toBe('auto');
      expect(measurement.owner.overflowX).toBe('hidden');
      expect(measurement.owner.scrollHeight).toBeGreaterThanOrEqual(measurement.owner.clientHeight);
      expect(measurement.owner.scrollWidth - measurement.owner.clientWidth).toBeLessThanOrEqual(12);
      expect(measurement.document.scrollWidth).toBeLessThanOrEqual(measurement.document.clientWidth);
    }
  });

  test.skipIf(!electronAllowed)('renders radio/current/selected states and visible keyboard focus across ready/loading/error', () => {
    for (const state of ['ready', 'preparing', 'error']) {
      const stateMeasurements = measurements.filter((measurement) => measurement.view === 'speech' && measurement.state === state && !measurement.compatibility);
      expect(stateMeasurements.length).toBe(6);
      for (const measurement of stateMeasurements) {
        expect(measurement.optionCount).toBe(3);
        expect(measurement.checkedCount).toBe(1);
        expect(measurement.optionContained).toBeTrue();
        expect(measurement.focus.focusWithin).toBeTrue();
      }
    }

    const ready = measurements.find((measurement) => measurement.view === 'speech' && measurement.state === 'ready' && measurement.zoom === 1 && measurement.viewport.width === 960);
    const preparing = measurements.find((measurement) => measurement.view === 'speech' && measurement.state === 'preparing' && measurement.zoom === 1 && measurement.viewport.width === 960);
    const error = measurements.find((measurement) => measurement.view === 'speech' && measurement.state === 'error' && measurement.zoom === 1 && measurement.viewport.width === 960);
    expect(ready.states).toContain('Current');
    expect(ready.states).toContain('Available');
    expect(preparing.states.some((label) => label.includes('Selected') && label.includes('Preparing'))).toBeTrue();
    expect(error.states.some((label) => label.includes('Selected') && label.includes('Error'))).toBeTrue();
  });

  test.skipIf(!electronAllowed)('keeps advanced controls mounted in one native, accessible disclosure', () => {
    const expanded = measurements.find((measurement) => measurement.compatibility);
    expect(expanded.compatibilityExpanded).toBeTrue();
    expect(expanded.compatibilityAssociation).toBeTrue();
    expect(expanded.compatibilityControlsPresent).toBeTrue();
    expect(expanded.compatibilityControlsVisible).toBeTrue();
    expect(expanded.compatibilitySummaryHeading).toBe('Advanced');

    const collapsed = measurements.find((measurement) => measurement.view === 'speech' && measurement.state === 'ready' && !measurement.compatibility && measurement.zoom === 1 && measurement.viewport.width === 960);
    expect(collapsed.compatibilityExpanded).toBeFalse();
    expect(collapsed.compatibilityControlsPresent).toBeTrue();
    expect(collapsed.compatibilityControlsVisible).toBeFalse();

    expect(result.disclosureInteraction).toEqual({
      initiallyClosed: true,
      controlsMountedInitially: true,
      openedForAttention: true,
      manuallyClosedWhileAttention: true,
      stayedClosedAfterRerender: true,
      remainedClosedAfterAttentionCleared: true,
      stayedOpenAfterAttentionCleared: true,
      controlsVisible: true,
      controlsRemainMounted: true,
      summaryHeading: 'Advanced',
    });
  });

  test.skipIf(!electronAllowed)('keeps compatibility dropdowns usable without duplicate inline warnings', () => {
    const expandedMeasurements = measurements.filter((measurement) => measurement.view === 'speech' && measurement.compatibility);
    expect(expandedMeasurements).toHaveLength(6);

    for (const measurement of expandedMeasurements) {
      expect(measurement.inlineOptionReasonCount).toBe(0);
      expect(measurement.compatibilityDropdowns).toHaveLength(2);
      for (const dropdown of measurement.compatibilityDropdowns) {
        expect(dropdown.dropdown.width).toBeGreaterThanOrEqual(Math.min(128, dropdown.control.width) - 1);
        expect(dropdown.dropdown.left).toBeGreaterThanOrEqual(dropdown.control.left - 1);
        expect(dropdown.dropdown.right).toBeLessThanOrEqual(dropdown.control.right + 1);
      }
    }
  });

  test.skipIf(!electronAllowed)('keeps the renderer mounted while selecting every curated model', () => {
    expect(result.interactions).toHaveLength(3);
    expect(result.interactions.map((interaction) => interaction.label)).toEqual([
      'Recommended Multilingual, Current',
      'Maximum Multilingual Accuracy, Selected',
      'Lightweight, Selected',
    ]);
    for (const interaction of result.interactions) {
      expect(interaction.checked).toBeTrue();
      expect(interaction.panelPresent).toBeTrue();
      expect(interaction.optionCount).toBe(3);
      expect(interaction.rendererFailed).toBeFalse();
      expect(interaction.scrollDelta).toBeLessThanOrEqual(1);
    }
  });

  test.skipIf(!electronAllowed)('keeps model sheet choices local until Use, and Cancel reopens on the current model', () => {
    expect(result.modelSheetDraftInteraction).toEqual({
      draftChangedBeforeCancel: true,
      useEnabledBeforeCancel: true,
      pendingBeforeCancel: '',
      startedBeforeCancel: '',
      pendingAfterCancel: '',
      startedAfterCancel: '',
      reopensWithCurrent: true,
      useEnabledAfterSelection: true,
      pendingAfterUse: 'large-v3',
      startedAfterUse: 'large-v3',
      closedAfterUse: true,
      submittedPatch: { whisper_model: 'large-v3' },
      pendingEngineSettings: { whisper_device: 'cuda', whisper_language: 'en', whisper_model: 'large-v3' },
      committedAdvancedSettings: { whisper_device: 'cpu', whisper_language: 'auto' },
    });
  });

  test.skipIf(!electronAllowed)('submits staged Advanced settings on Apply and retries the same patch after failure', () => {
    const advancedPatch = { whisper_device: 'cuda', whisper_language: 'en' };
    expect(result.advancedApplyRetryInteraction).toEqual({
      firstPatch: advancedPatch,
      stagedAfterFailure: advancedPatch,
      errorShownAfterFailure: true,
      retryLabel: 'Retry compatibility changes',
      retryPatch: advancedPatch,
      stagedAfterRetry: {},
    });
  });

  test.skipIf(!electronAllowed)('writes deterministic isolated screenshots and cleans Electron userData', () => {
    expect(result.screenshots).toHaveLength(7);
    for (const screenshot of result.screenshots) {
      expect(existsSync(screenshot)).toBeTrue();
    }
    expect(result.userDataExists).toBeFalse();
  });
});
