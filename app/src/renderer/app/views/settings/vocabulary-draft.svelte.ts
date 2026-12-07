import { HOTWORDS_WARNING_THRESHOLD, formatHotwordsCsl, parseHotwordsCsl } from '$shared/hotwords';
import type { SettingsStore } from './settings-store.svelte';

/** Unsaved vocabulary edits: nothing is written until the sheet is done. */
export function createVocabularyDraft(store: SettingsStore) {
  let vocabularyDraft = $state('');
  let vocabularyEnabledDraft = $state(false);
  let hotwordsFileMessage = $state('');
  // Changes on every reopen and edit, so a slow save can tell it is out of date.
  let revision = 0;
  let vocabularyCount = $derived(parseHotwordsCsl(vocabularyDraft).length);
  let vocabularyHasOverflowWarning = $derived(vocabularyCount > HOTWORDS_WARNING_THRESHOLD);

  /** Start over from the saved vocabulary, dropping edits from an earlier cancel. */
  function begin(): void {
    revision += 1;
    vocabularyDraft = store.values.hotwordsCsl;
    vocabularyEnabledDraft = store.values.hotwordsEnabled;
    hotwordsFileMessage = '';
  }

  function updateHotwordsCsl(value: string) {
    revision += 1;
    vocabularyDraft = value;
    hotwordsFileMessage = '';
  }

  function setEnabled(enabled: boolean): void {
    revision += 1;
    vocabularyEnabledDraft = enabled;
  }

  /** Resolves to true only when both settings were saved. */
  async function save(): Promise<boolean> {
    const results = await Promise.all([
      store.updateSetting('hotwordsCsl', formatHotwordsCsl(parseHotwordsCsl(vocabularyDraft))),
      store.updateSetting('hotwordsEnabled', vocabularyEnabledDraft),
    ]);
    return results.every(Boolean);
  }

  async function importHotwords() {
    const imported = await window.murmurMain.importHotwordsFromFile();
    if (imported === null) {
      return;
    }

    const normalized = formatHotwordsCsl(parseHotwordsCsl(imported));
    updateHotwordsCsl(normalized);
    hotwordsFileMessage = `Imported ${parseHotwordsCsl(normalized).length} terms`;
  }

  async function exportHotwords(value = vocabularyDraft) {
    const ok = await window.murmurMain.exportHotwordsToFile(value);
    hotwordsFileMessage = ok ? 'Exported hotwords list' : 'Export canceled';
  }

  return {
    get revision() { return revision; },
    get text() { return vocabularyDraft; },
    get enabled() { return vocabularyEnabledDraft; },
    get count() { return vocabularyCount; },
    get hasOverflowWarning() { return vocabularyHasOverflowWarning; },
    get fileMessage() { return hotwordsFileMessage; },
    begin,
    updateHotwordsCsl,
    setEnabled,
    save,
    importHotwords,
    exportHotwords,
  };
}

export type VocabularyDraft = ReturnType<typeof createVocabularyDraft>;
