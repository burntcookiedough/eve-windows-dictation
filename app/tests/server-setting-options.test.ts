import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { toDropdownOptions } from '../src/renderer/app/views/settings/engine-dropdown-options';
import { optionsForDraftWhisperDevice } from '../src/renderer/app/server-setting-options.js';
import { loadEngineSettings } from './support/engine-settings-probe';
import { loadSettingsUi, serverResponse, type SettingsUi } from './support/settings-ui';

let settings: SettingsUi;
let engine: Awaited<ReturnType<typeof loadEngineSettings>>;
beforeAll(async () => {
  settings = await loadSettingsUi('views/SettingsView.svelte');
  engine = await loadEngineSettings();
});
afterAll(() => {
  settings?.dispose();
  engine?.unload();
});

describe('Server setting option compatibility metadata', () => {
  test.each([
    ['cpu', true, true],
    ['cuda', false, false],
  ])('uses the draft %s device for precision availability', (device, float16Disabled, mixedDisabled) => {
    const options = optionsForDraftWhisperDevice([
      {
        value: 'float16',
        label: 'Float16',
        disabled: true,
        reason: 'Not supported by CTranslate2 on cpu.',
        device_compatibility: {
          cpu: { disabled: true, reason: 'Not supported by CTranslate2 on cpu.' },
          cuda: { disabled: false },
        },
      },
      {
        value: 'int8_float16',
        label: 'Int8+Float16',
        disabled: true,
        reason: 'Not supported by CTranslate2 on cpu.',
        device_compatibility: {
          cpu: { disabled: true, reason: 'Not supported by CTranslate2 on cpu.' },
          cuda: { disabled: false },
        },
      },
    ], device);

    expect(options[0].disabled).toBe(float16Disabled);
    expect(options[1].disabled).toBe(mixedDisabled);
  });

  // How EveDropdown disables an option and attaches its reason is in shared-layout-dropdown.test.ts.
  test('keeps disabled-option reasons accessible through compatibility selects', async () => {
    const reason = 'Not supported on cpu.';
    expect(toDropdownOptions([
      { value: 'float16', label: 'float16', disabled: true, reason },
    ])).toEqual([{ value: 'float16', label: 'float16', disabled: true, description: reason }]);

    const response = serverResponse();
    response.settings.whisper_compute_type.options = [
      { value: 'int8', label: 'int8' },
      { value: 'float16', label: 'float16', device_compatibility: { cpu: { disabled: true, reason }, cuda: { disabled: false } } },
    ];
    const serverState = { status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'ready' as const } };
    const { controller, dispose } = engine.create({ getServerSettings: async () => response }, { serverState });
    try {
      expect(await controller.loadServerSettings()).toBeTrue();
      const onCpu = settings.render({}, { engine: controller });
      expect(onCpu.dropdown('Precision').options[1]).toMatchObject({ value: 'float16', disabled: true, description: reason });
      // The reason belongs to its option, not to a second list on the page.
      expect(onCpu.markup).not.toContain(reason);
      onCpu.choose('Precision', 'float16');
      expect(controller.pendingEngine.whisper_compute_type).toBeUndefined();

      onCpu.choose('Whisper device', 'cuda');
      const onGpu = settings.render({}, { engine: controller });
      expect(onGpu.dropdown('Precision').options[1]).toMatchObject({ value: 'float16', disabled: false });
      onGpu.choose('Precision', 'float16');
      expect(controller.pendingEngine.whisper_compute_type).toBe('float16');
    } finally {
      dispose();
    }
  });
});
