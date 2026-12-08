import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { connectHistory } from './support/history-bridge';
import { historySandbox, transcription, type History } from './support/history-service';
import { entry, probeHistoryView, settle, type HistoryViewProbe } from './support/history-view';

const sandbox = historySandbox();
let ui: HistoryViewProbe;
beforeAll(async () => { ui = await probeHistoryView(); });
afterAll(() => ui?.dispose());
afterEach(() => {
  sandbox.dispose();
  ui.toasts.length = 0;
});

const NOW = Date.UTC(2026, 10, 20, 12);

function seeded() {
  const { service, directory } = sandbox.open([
    transcription('newer', NOW, 'alpha'),
    transcription('older', NOW - 1000, 'bravo'),
  ]);
  return { service, destination: path.join(directory, 'export.json') };
}

/** Records whether each export snapshot the service hands out was closed. */
function watchSnapshots(service: History) {
  const closed: boolean[] = [];
  const create = service.createExportSnapshot.bind(service);
  service.createExportSnapshot = () => {
    const snapshot = create();
    const index = closed.push(false) - 1;
    return {
      iterateExportEntries: (ids) => snapshot.iterateExportEntries(ids),
      close: () => { closed[index] = true; snapshot.close(); },
    };
  };
  return closed;
}

const exportedIds = (file: string) => (JSON.parse(readFileSync(file, 'utf8')) as { entries: Array<{ id: string }> })
  .entries.map((item) => item.id);

describe('History export across IPC', () => {
  test('writes all entries, or only the selected ones, to the chosen file', async () => {
    const { service, destination } = seeded();
    const closed = watchSnapshots(service);
    const { api, dialogs } = connectHistory(service, () => ({ canceled: false, filePath: destination }));

    expect(await api.exportHistory!({ format: 'json', scope: 'all' })).toMatchObject({ status: 'saved', exportedCount: 2 });
    expect(exportedIds(destination)).toEqual(['newer', 'older']);

    expect(await api.exportHistory!({ format: 'json', scope: 'selected', ids: ['older', 'gone'] }))
      .toMatchObject({ requestedCount: 2, exportedCount: 1, missingCount: 1 });
    expect(exportedIds(destination)).toEqual(['older']);

    expect(dialogs[0]).toMatchObject({ filters: [{ name: 'JSON', extensions: ['json'] }] });
    expect(dialogs[0]!.defaultPath).toMatch(/^eve-history-\d{4}-\d{2}-\d{2}\.json$/);
    expect(closed).toEqual([true, true]);
  });

  test('offers a CSV file name and filter for a CSV export', async () => {
    const { api, dialogs } = connectHistory(seeded().service);

    await api.exportHistory!({ format: 'csv', scope: 'all' });

    expect(dialogs[0]).toMatchObject({ filters: [{ name: 'CSV', extensions: ['csv'] }] });
    expect(dialogs[0]!.defaultPath).toEndWith('.csv');
  });

  test('writes nothing and takes no snapshot when the save dialog is cancelled', async () => {
    const { service, destination } = seeded();
    const closed = watchSnapshots(service);
    const { api } = connectHistory(service, () => ({ canceled: true, filePath: destination }));

    expect(await api.exportHistory!({ format: 'json', scope: 'selected', ids: ['older', 'older', 'newer'] }))
      .toEqual({ status: 'cancelled', requestedCount: 2, exportedCount: 0, missingCount: 0 });
    expect(existsSync(destination)).toBeFalse();
    expect(closed).toEqual([]);
  });

  test('closes its snapshot when the file cannot be written', async () => {
    const { service, destination } = seeded();
    mkdirSync(destination);
    const closed = watchSnapshots(service);
    const { api } = connectHistory(service, () => ({ canceled: false, filePath: destination }));

    await expect(api.exportHistory!({ format: 'json', scope: 'all' })).rejects.toThrow();

    expect(closed).toEqual([true]);
  });

  test.each([
    ['an unknown format', { format: 'xml', scope: 'all' }],
    ['a destination of its own', { format: 'json', scope: 'all', filePath: 'C:/elsewhere.json' }],
    ['no selected IDs', { format: 'json', scope: 'selected', ids: [] }],
  ])('refuses a request with %s before any dialog opens', async (_, request) => {
    const { api, dialogs } = connectHistory(seeded().service);

    await expect(api.exportHistory!(request)).rejects.toThrow('Invalid history export request');

    expect(dialogs).toEqual([]);
  });

  test('reports an unavailable History without asking for a file', async () => {
    const { api, dialogs } = connectHistory(undefined);

    await expect(api.exportHistory!({ format: 'json', scope: 'all' })).rejects.toThrow('History service is unavailable');

    expect(dialogs).toEqual([]);
  });
});

describe('History export controls', () => {
  const entries = [entry('a'), entry('b')];
  const exported = { status: 'saved', requestedCount: 0, exportedCount: 2, missingCount: 0 };

  function exporting(answer: (request: unknown) => unknown = async () => exported) {
    const requests: unknown[] = [];
    ui.ipc(entries, { exportHistory: (request) => { requests.push(request); return answer(request); } });
    return requests;
  }

  test('exports all of History from the toolbar without selecting', async () => {
    const requests = exporting();
    const view = ui.render({ history: entries });

    view.click('Export all history');
    await settle();

    expect(requests).toEqual([{ format: 'json', scope: 'all' }]);
    expect(ui.toasts).toEqual([['Exported 2 entries as JSON.']]);
  });

  test('keeps all and selected scopes apart, in the format the Eve dropdown picked', async () => {
    const requests = exporting();
    const view = ui.render({ history: entries, selectionMode: true });
    const empty = ui.shown(view);

    expect(empty.text).toContain('Export all entries, or select a filtered subset.');
    expect(empty.button('Export selected')!.disabled).toBeTrue();
    expect(empty.button('Export all')!.disabled).toBeFalse();
    expect(empty.markup).not.toContain('<select');
    expect(empty.markup).not.toMatch(/class="[^"]*\b(?:blue|sky|violet|purple|cyan)-/);
    expect(empty.dropdownProps).toMatchObject({
      label: 'History export format',
      value: 'json',
      options: [{ value: 'json', label: 'JSON' }, { value: 'csv', label: 'CSV' }],
    });

    (view.stubs.EveDropdown!.onchange as (value: string) => void)('csv');
    view.write({ selectedIds: new Set(['b']) });
    const selected = ui.shown(view);
    selected.click('Export selected');
    await settle();
    selected.click('Export all');
    await settle();
    expect(requests).toEqual([{ format: 'csv', scope: 'selected', ids: ['b'] }, { format: 'csv', scope: 'all' }]);
  });

  test('shows it is busy and ignores a second press while an export runs', async () => {
    let finish!: (result: unknown) => void;
    const requests = exporting(() => new Promise((resolve) => { finish = resolve; }));
    const view = ui.render({ history: entries, selectionMode: true, selectedIds: new Set(['a']) });

    view.click('Export all');
    view.click('Export all');
    view.click('Export selected');

    expect(requests).toHaveLength(1);
    const busy = ui.shown(view);
    expect(busy.markup.match(/aria-busy="true"[^>]*>Exporting…/g)).toHaveLength(2);
    expect(busy.button('Delete selected')!.disabled).toBeTrue();
    expect(busy.dropdownProps!.disabled).toBeTrue();

    finish(exported);
    await settle();
    expect(view.read().exporting).toBeFalse();
  });

  test('says nothing after a cancelled dialog', async () => {
    exporting(async () => ({ status: 'cancelled', requestedCount: 0, exportedCount: 0, missingCount: 0 }));

    ui.render({ history: entries }).click('Export all history');
    await settle();

    expect(ui.toasts).toEqual([]);
  });

  test('says how many selected entries were already gone', async () => {
    const requests = exporting(async () => ({ status: 'saved', requestedCount: 3, exportedCount: 2, missingCount: 1 }));

    ui.render({ history: entries, selectionMode: true, selectedIds: new Set(['a', 'b', 'gone']) }).click('Export selected');
    await settle();

    expect(requests).toEqual([{ format: 'json', scope: 'selected', ids: ['a', 'b', 'gone'] }]);
    expect(ui.toasts).toEqual([['Exported 2 of 3 selected entries as JSON; 1 were no longer available.', 'info']]);
  });

  test('keeps the selection and says nothing was written when an export fails', async () => {
    exporting(async () => { throw new Error('synthetic export failure'); });
    const view = ui.render({ history: entries, selectionMode: true, selectedIds: new Set(['a']) });

    view.click('Export selected');
    await settle();

    expect(ui.shown(view).text).toContain('History could not be exported. Nothing was written. Try again.');
    expect(view.read().selectedIds).toEqual(new Set(['a']));
    expect(ui.toasts).toEqual([['Failed to export history', 'error']]);
  });
});
