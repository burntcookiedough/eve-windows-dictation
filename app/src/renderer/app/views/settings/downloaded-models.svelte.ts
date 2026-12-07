import type { ModelCatalogItem } from '$shared/types';
import { MODEL_REMOVAL_FAILED_MESSAGE, describeModelRemoval } from '../../model-removal';

/** The "remove downloaded models" action and its result message. */
export function createDownloadedModels(catalog: () => ModelCatalogItem[]) {
  let modelRemovalOperating = $state(false);
  let modelRemovalMessage = $state('');
  let modelRemovalOfferDownload = $state(false);

  async function confirmRemoveModels(onSettled: () => void): Promise<void> {
    if (modelRemovalOperating) return;
    modelRemovalOperating = true;
    modelRemovalMessage = '';
    modelRemovalOfferDownload = false;
    try {
      const result = await window.murmurMain.removeDownloadedModels();
      modelRemovalMessage = describeModelRemoval(result, catalog());
      modelRemovalOfferDownload = result.status === 'done' && result.removed.length > 0;
    } catch {
      modelRemovalMessage = MODEL_REMOVAL_FAILED_MESSAGE;
    } finally {
      modelRemovalOperating = false;
      onSettled();
    }
  }

  return {
    get operating() { return modelRemovalOperating; },
    get message() { return modelRemovalMessage; },
    get offerDownload() { return modelRemovalOfferDownload; },
    confirmRemoveModels,
  };
}

export type DownloadedModels = ReturnType<typeof createDownloadedModels>;
