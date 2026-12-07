import type { ServerSettingOption } from '$shared/types';
import type { EveDropdownOption } from '../../components/EveDropdown.svelte';

const WHISPER_LANGUAGE_AUTO_VALUE = '__whisper_language_auto__';
const whisperLanguageNames = new Intl.DisplayNames(undefined, { type: 'language' });

function whisperLanguageLabel(code: string): string {
  try {
    const label = whisperLanguageNames.of(code);
    return label ? `${label} (${code})` : code;
  } catch {
    return code;
  }
}

export function toDropdownOptions(
  options: Array<ServerSettingOption<unknown>>,
  mapLabelAndValue?: (option: ServerSettingOption<unknown>) => Pick<EveDropdownOption, 'value' | 'label'>,
): EveDropdownOption[] {
  return options.map((option) => {
    const mapped = mapLabelAndValue?.(option);
    return {
      value: mapped?.value ?? String(option.value),
      label: mapped?.label ?? option.label,
      disabled: option.disabled,
      description: option.reason,
    };
  });
}

export function toWhisperLanguageOptions(
  serverOptions: Array<ServerSettingOption<unknown>>,
  currentValue: unknown,
): EveDropdownOption[] {
  const options = [...serverOptions];
  if (options.length === 0) options.push({ value: null, label: 'Auto detect' });
  if (
    typeof currentValue === 'string'
    && currentValue.trim().length > 0
    && !options.some((option) => option.value === currentValue)
  ) {
    options.push({ value: currentValue, label: currentValue, disabled: true });
  }

  return toDropdownOptions(options, (option) => {
    if (option.value === null) {
      return { value: WHISPER_LANGUAGE_AUTO_VALUE, label: 'Auto detect' };
    }
    const code = String(option.value);
    return { value: code, label: whisperLanguageLabel(code) };
  });
}

export function whisperLanguageDropdownValue(value: unknown): string {
  return value === null || value === undefined ? WHISPER_LANGUAGE_AUTO_VALUE : String(value);
}

/** The saved setting value for a dropdown choice; null means auto detect. */
export function whisperLanguageFromDropdown(value: string): string | null {
  return value === WHISPER_LANGUAGE_AUTO_VALUE ? null : value;
}
