import type { ModelCatalogItem, RemoveDownloadedModelsResult } from '$shared/types';

export const MODEL_REMOVAL_FAILED_MESSAGE = 'Eve could not remove downloaded models. Check that Eve is running, then try again.';

function formatFreed(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 0.1 ? `${gb.toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

function joinLabels(models: string[], catalog: ModelCatalogItem[]): string {
  const labels = models.map((model) => catalog.find((item) => item.model === model)?.label ?? model);
  return labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}` : labels[0] ?? '';
}

/** Plain-language result of "remove downloaded models" for Settings. */
export function describeModelRemoval(result: RemoveDownloadedModelsResult, catalog: ModelCatalogItem[]): string {
  if (result.status === 'busy') return "A speech model is loading. Try again when it's ready.";
  const parts: string[] = [];
  if (result.removed.length > 0) {
    parts.push(
      `Removed ${joinLabels(result.removed, catalog)} and freed ${formatFreed(result.freedBytes)}. `
        + 'To dictate with a removed model again, choose it under Speech model and Eve downloads it again.',
    );
  } else if (result.keptInUse.length === 0 && result.failed.length === 0) {
    parts.push('No downloaded models to remove. Eve removes only models it downloaded itself.');
  }
  if (result.keptInUse.length > 0) {
    const pronoun = result.keptInUse.length > 1 ? 'them' : 'it';
    parts.push(`Kept ${joinLabels(result.keptInUse, catalog)} because dictation is using ${pronoun}. To remove ${pronoun}, switch to another model first.`);
  }
  if (result.failed.length > 0) {
    parts.push(`Some files of ${joinLabels(result.failed, catalog)} could not be removed. Close apps that use them, then try again.`);
  }
  return parts.join(' ');
}

/** Close handler for the removal sheet that ignores scrim clicks and Escape while models are being deleted. */
export function closeUnlessRemoving(isRemoving: () => boolean, close: () => void): () => void {
  return () => {
    if (!isRemoving()) close();
  };
}
