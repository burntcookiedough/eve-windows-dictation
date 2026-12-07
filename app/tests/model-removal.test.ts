import { afterEach, describe, expect, test } from 'bun:test';
import { removeDownloadedModels } from '../src/main/services/server-settings.js';
import { closeUnlessRemoving, describeModelRemoval } from '../src/renderer/app/model-removal.js';
import type { ModelCatalogItem } from '../src/shared/types.js';

const SERVER_URL = 'ws://127.0.0.1:51717/transcribe';
const originalFetch = globalThis.fetch;
const calls: Array<{ url: string; method?: string }> = [];

function serveResponse(status: number, body: unknown): void {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  calls.length = 0;
});

describe('main-process model removal request', () => {
  test.each([
    ['missing', undefined],
    ['null', null],
    ['empty object', {}],
    ['string flag', { confirmed: 'true' }],
    ['false flag', { confirmed: false }],
    ['extra key', { confirmed: true, repo: '../other' }],
    ['array', [true]],
  ])('rejects a %s request before contacting the server', async (_name, request) => {
    serveResponse(200, { removed: [], kept_in_use: [], failed: [], freed_bytes: 0 });
    await expect(removeDownloadedModels(request, SERVER_URL)).rejects.toThrow('Invalid model removal request');
    expect(calls).toEqual([]);
  });

  test('posts a confirmed request and returns the checked result', async () => {
    serveResponse(200, { removed: ['tiny'], kept_in_use: ['small'], failed: [], freed_bytes: 77 });
    expect(await removeDownloadedModels({ confirmed: true }, SERVER_URL)).toEqual({
      status: 'done', removed: ['tiny'], keptInUse: ['small'], failed: [], freedBytes: 77,
    });
    expect(calls).toEqual([{ url: 'http://127.0.0.1:51717/models/remove-downloaded', method: 'POST' }]);
  });

  test('reports a loading model as busy', async () => {
    serveResponse(409, { detail: "A speech model is loading. Try again when it's ready." });
    expect(await removeDownloadedModels({ confirmed: true }, SERVER_URL)).toEqual({ status: 'busy' });
  });

  test('rejects a malformed server reply', async () => {
    serveResponse(200, { removed: 'tiny', kept_in_use: [], failed: [], freed_bytes: 1 });
    await expect(removeDownloadedModels({ confirmed: true }, SERVER_URL)).rejects.toThrow('Invalid model removal response');
  });
});

describe('model removal message', () => {
  const catalog = [
    { model: 'small', label: 'Small' },
    { model: 'tiny', label: 'Tiny' },
    { model: 'medium', label: 'Medium' },
  ] as ModelCatalogItem[];

  test('explains how to download a removed model again', () => {
    expect(describeModelRemoval(
      { status: 'done', removed: ['tiny', 'medium'], keptInUse: [], failed: [], freedBytes: 1.5 * 1024 ** 3 },
      catalog,
    )).toBe(
      'Removed Tiny and Medium and freed 1.5 GB. '
        + 'To dictate with a removed model again, choose it under Speech model and Eve downloads it again.',
    );
  });

  test('says which model was kept because dictation uses it', () => {
    expect(describeModelRemoval(
      { status: 'done', removed: [], keptInUse: ['small'], failed: [], freedBytes: 0 },
      catalog,
    )).toBe('Kept Small because dictation is using it. To remove it, switch to another model first.');
  });

  test('explains when nothing was Eve-owned', () => {
    expect(describeModelRemoval({ status: 'done', removed: [], keptInUse: [], failed: [], freedBytes: 0 }, catalog))
      .toBe('No downloaded models to remove. Eve removes only models it downloaded itself.');
  });

  test('refuses plainly while a model is loading', () => {
    expect(describeModelRemoval({ status: 'busy' }, catalog)).toBe("A speech model is loading. Try again when it's ready.");
  });
});

describe('removal sheet close guard', () => {
  test('ignores scrim and Escape closes while models are being removed', () => {
    let removing = true;
    let closed = 0;
    const onClose = closeUnlessRemoving(() => removing, () => { closed += 1; });
    onClose();
    expect(closed).toBe(0);
    removing = false;
    onClose();
    expect(closed).toBe(1);
  });
});
