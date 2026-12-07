import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { settingsSource } from './support/settings-surface';
import { toDropdownOptions } from '../src/renderer/app/views/settings/engine-dropdown-options';
import { optionsForDraftWhisperDevice } from '../src/renderer/app/server-setting-options.js';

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

  test('keeps disabled-option reasons accessible through compatibility selects', () => {
    const settingsView = settingsSource();
    expect(toDropdownOptions([
      { value: 'float16', label: 'float16', disabled: true, reason: 'Not supported on cpu.' },
    ])).toEqual([{ value: 'float16', label: 'float16', disabled: true, description: 'Not supported on cpu.' }]);
    const dropdown = readFileSync(
      new URL('../src/renderer/app/components/EveDropdown.svelte', import.meta.url),
      'utf8',
    );

    expect(settingsView).toContain('<EveDropdown');
    expect(settingsView).toContain('getWhisperComputeOptions()');
    expect(settingsView).not.toContain('disabledOptionReasons');
    expect(settingsView).not.toContain('data-setting-option-reason');
    expect(dropdown).toContain('disabled={option.disabled}');
    expect(dropdown).toContain('aria-disabled={option.disabled || undefined}');
    expect(dropdown).toContain('aria-describedby={option.description ?');
    expect(dropdown).toContain('if (!option || option.disabled) return;');
  });
});
