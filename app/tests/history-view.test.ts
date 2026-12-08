import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import * as nodePath from 'node:path';
import * as nodeUrl from 'node:url';
import { localeDateTime } from '../src/renderer/app/locale-format';
import { HISTORY_RETENTION_LABELS } from '../src/shared/history-retention';
import { loadWithFakes } from './support/load-with-fakes';
import { entry, probeHistoryView, settle, type HistoryViewProbe } from './support/history-view';

let ui: HistoryViewProbe;
beforeAll(async () => { ui = await probeHistoryView(); });
afterAll(() => ui?.dispose());

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  ui.toasts.length = 0;
  ui.document.activeElement = null;
  ui.document.visibilityState = 'visible';
});

const entries = [entry('a'), entry('b')];

/** Hold timers and the clock; `sleep` passes time without firing, as a suspended page does. */
function holdClock() {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };
  const timers = new Map<number, { at: number; run: () => void }>();
  let now = real.now();
  let next = 0;
  globalThis.setTimeout = ((run: () => void, delay = 0) => { timers.set(++next, { at: now + delay, run }); return next; }) as never;
  globalThis.clearTimeout = ((id: number) => { timers.delete(id); }) as never;
  Date.now = () => now;
  cleanups.push(() => { Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout }); Date.now = real.now; });
  return {
    sleep: (ms: number) => { now += ms; },
    async advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.run();
      }
      await settle();
    },
  };
}

function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function keyPress(key: string, shiftKey = false) {
  const event = { key, shiftKey, target: null, prevented: false, preventDefault: () => { event.prevented = true; } };
  return event;
}

/** Mount the view so its IPC, window and document listeners run. */
async function mounted(seed: Record<string, unknown> = {}) {
  const view = ui.render(seed);
  cleanups.push(view.mount());
  await settle();
  return view;
}

/** Scroll the end of the list into view, as the browser's observer reports it. */
function reachEnd(view: ReturnType<HistoryViewProbe['render']>) {
  const globals = globalThis as Record<string, unknown>;
  let report!: (found: object[]) => void;
  const before = globals.IntersectionObserver;
  globals.IntersectionObserver = class {
    constructor(callback: typeof report) { report = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  try {
    view.read().observePagination({ closest: () => null });
  } finally {
    globals.IntersectionObserver = before;
  }
  report([{ isIntersecting: true }]);
}

describe('History selection', () => {
  test('select mode offers a labelled checkbox per entry and announces the count', () => {
    ui.ipc(entries);
    const start = ui.render({ history: entries });
    expect(start.markup).not.toContain('type="checkbox"');

    start.click('select');
    const selecting = ui.shown(start);

    expect(selecting.markup).toMatch(/data-history-selection-toggle[^>]*aria-pressed="true"/);
    expect(selecting.markup).toContain(`aria-label="Select transcription from ${localeDateTime(entries[0]!.timestamp)}"`);
    expect(selecting.markup).toMatch(/<p data-history-selection-count="" aria-live="polite"[^>]*>(<!---->)?0 selected/);
    expect(selecting.button('Delete selected')!.disabled).toBeTrue();
    expect(selecting.button('Clear selection')!.disabled).toBeTrue();

    selecting.send('data-history-select-entry="b"', 'change', { currentTarget: { checked: true } });
    const one = ui.shown(selecting);
    expect(one.text).toContain('1 selected');
    expect(one.button('Delete selected')!.disabled).toBeFalse();

    one.send('data-history-select-entry="b"', 'change', { currentTarget: { checked: false } });
    expect(one.read().selectedIds).toEqual(new Set());

    one.click('done');
    expect(one.read().selectionMode).toBeFalse();
  });

  test('selects every entry the current filters match, loaded or not, and can clear them', async () => {
    const asked: unknown[] = [];
    ui.ipc(entries, { getHistoryEntryIds: async (filters) => { asked.push(filters); return ['a', 'b', 'not-loaded']; } });
    const view = ui.render({ history: entries, selectionMode: true, searchQuery: ' synthetic ', sessionFilter: 'long' });

    view.click('Select all');
    await settle();

    expect(asked).toEqual([{ text: 'synthetic', sessionMode: 'long' }]);
    const all = ui.shown(view);
    expect(all.text).toContain('3 selected');
    all.click('Clear selection');
    expect(all.read().selectedIds).toEqual(new Set());
  });

  test('leaves an entry that is waiting to be deleted out of the selection', async () => {
    const clock = holdClock();
    ui.ipc(entries, { getHistoryEntryIds: async () => ['a', 'b'] });
    ui.render({ history: [entries[0]], expandedId: 'a' }).click('Delete');
    const view = ui.render({ history: entries, selectionMode: true });

    view.click('Select all');
    await settle();

    expect(view.read().selectedIds).toEqual(new Set(['b']));
    await clock.advance(5000);
  });

  test.each([
    ['nothing matches', async () => [], 'No entries match the current filters.'],
    ['the request fails', async () => { throw new Error('synthetic'); }, 'History could not be selected. Try again.'],
  ])('says so when %s', async (_, answer, message) => {
    ui.ipc(entries, { getHistoryEntryIds: answer });
    const view = ui.render({ history: entries, selectionMode: true });

    view.click('Select all');
    await settle();

    expect(ui.shown(view).text).toContain(message);
  });

  test('ignores a slow select-all answer once the filters have changed', async () => {
    const answer = held<string[]>();
    const asked: unknown[] = [];
    ui.ipc(entries, { getHistoryEntryIds: (filters) => { asked.push(filters); return answer.promise; } });
    const view = ui.render({ history: entries, selectionMode: true });

    view.click('Select all');
    view.click('Select all');
    expect(asked).toHaveLength(1);
    expect(ui.shown(view).markup).toMatch(/data-history-select-all[^>]*aria-busy="true"/);

    view.click('long');
    answer.resolve(['a', 'b']);
    await settle();

    expect(view.read().selectedIds).toEqual(new Set());
  });

  test('drops the selection when the filters or the search change', async () => {
    const clock = holdClock();
    const asked: unknown[] = [];
    ui.ipc(entries, { getHistoryEntries: async (_offset, _limit, filters) => { asked.push(filters); return { entries, hasMore: false }; } });
    const filtered = ui.render({ history: entries, selectionMode: true, selectedIds: new Set(['a']) });

    filtered.click('long');
    await settle();
    expect(filtered.read()).toMatchObject({ selectionMode: false, selectedIds: new Set() });
    expect(asked).toEqual([{ sessionMode: 'long' }]);

    const searched = ui.render({ history: entries, selectionMode: true, selectedIds: new Set(['a']), searchQuery: 'dictation' });
    searched.send('type="search"', 'input', {});
    // The selection goes at once; the reload waits for typing to pause.
    expect(searched.read().selectedIds).toEqual(new Set());
    expect(asked).toHaveLength(1);
    await clock.advance(300);
    expect(asked.at(-1)).toEqual({ text: 'dictation' });
  });
});

describe('History bulk delete dialog', () => {
  const selected = { history: entries, selectionMode: true, selectedIds: new Set(['a', 'b']) };
  const confirming = { ...selected, bulkDeleteConfirmOpen: true };
  const deleted = { requestedCount: 2, deletedCount: 2, deletedIds: ['a', 'b'], missingIds: [] as string[] };

  test('names the exact number of entries and takes focus', async () => {
    ui.ipc(entries);
    const focused: string[] = [];
    const view = ui.render(selected);
    view.write({ bulkDeleteDialog: { querySelector: () => ui.element(() => focused.push('first button')) } });

    view.click('Delete selected');
    await settle();

    expect(focused).toEqual(['first button']);
    const dialog = ui.shown(view);
    expect(dialog.markup).toMatch(/role="dialog" aria-modal="true" aria-labelledby="bulk-delete-dialog-title" aria-describedby="bulk-delete-dialog-description"/);
    expect(dialog.text).toContain('Delete 2 selected entries?');
    expect(dialog.text).toContain('Exactly 2 selected entries will be permanently removed from your history.');
    expect(dialog.button('Delete 2')!.disabled).toBeFalse();
  });

  test.each([
    [deleted, 'Deleted 2 selected entries.'],
    [{ ...deleted, deletedCount: 1, deletedIds: ['a'], missingIds: ['b'] }, 'Deleted 1 of 2 selected entries; 1 were already gone.'],
  ])('deletes the selection once, reloads and reports what happened', async (result, message) => {
    const sent: unknown[] = [];
    const committed: unknown[] = [];
    const ipc = ui.ipc([], { deleteHistoryEntries: async (ids) => { sent.push(ids); return result; } });
    const listener = (event: Event) => committed.push((event as CustomEvent).detail);
    ui.window.addEventListener('history-delete-committed', listener);
    cleanups.push(() => ui.window.removeEventListener('history-delete-committed', listener));
    const view = ui.render(confirming);

    view.click('Delete 2');
    await settle();

    expect(sent).toEqual([['a', 'b']]);
    expect(committed).toEqual([{ ids: result.deletedIds, deleted: true }]);
    expect(view.read()).toMatchObject({ bulkDeleteConfirmOpen: false, selectionMode: false, history: [] });
    expect(ipc.calls).toContain('getHistoryEntries');
    expect(ui.toasts).toEqual([[message, 'info']]);
  });

  test('keeps the selection after a failed delete so it can be tried again', async () => {
    let attempts = 0;
    ui.ipc(entries, {
      deleteHistoryEntries: async () => {
        if (++attempts === 1) throw new Error('synthetic delete failure');
        return deleted;
      },
    });
    const view = ui.render(confirming);

    view.click('Delete 2');
    await settle();

    expect(view.read()).toMatchObject({ bulkDeleteConfirmOpen: true, selectedIds: new Set(['a', 'b']) });
    const failed = ui.shown(view);
    expect(failed.text).toContain('History could not be deleted. Nothing was removed. Try again.');
    // Announced in the dialog only, not a second time behind it.
    expect(failed.markup.match(/role="alert"/g)).toHaveLength(1);

    failed.click('Delete 2');
    await settle();
    expect(attempts).toBe(2);
    expect(failed.read().bulkDeleteConfirmOpen).toBeFalse();
  });

  test('cannot be repeated, cancelled or escaped while deleting', async () => {
    const answer = held<typeof deleted>();
    let attempts = 0;
    ui.ipc(entries, { deleteHistoryEntries: () => { attempts++; return answer.promise; } });
    const view = ui.render(confirming);
    view.write({ bulkDeleteDialog: ui.element() });

    view.click('Delete 2');
    view.click('Delete 2');
    view.windowKeydown(keyPress('Escape'));

    expect(attempts).toBe(1);
    expect(view.read().bulkDeleteConfirmOpen).toBeTrue();
    const busy = ui.shown(view);
    expect(busy.button('Cancel')!.disabled).toBeTrue();
    expect(busy.button('Deleting…')!.disabled).toBeTrue();
    expect(busy.markup).toMatch(/aria-busy="true"[^>]*>(<!--[^>]*-->)*Deleting…/);

    answer.resolve(deleted);
    await settle();
  });

  test('Cancel leaves select mode without deleting', () => {
    const ipc = ui.ipc(entries);
    const view = ui.render(confirming);

    view.click('Cancel');

    expect(view.read()).toMatchObject({ bulkDeleteConfirmOpen: false, selectionMode: false, selectedIds: new Set() });
    expect(ipc.calls).not.toContain('deleteHistoryEntries');
  });

  test.each([
    ['the button that opened it', true, 'trigger'],
    ['the select toggle when that button is gone', false, 'toggle'],
  ])('Escape closes it and returns focus to %s', async (_, connected, expected) => {
    ui.ipc(entries);
    const focused: string[] = [];
    const trigger = Object.assign(ui.element(() => focused.push('trigger')), { isConnected: connected });
    const view = ui.render(selected);
    view.write({
      bulkDeleteDialog: { querySelector: () => null, focus: () => {} },
      selectionToggle: ui.element(() => focused.push('toggle')),
    });
    ui.document.activeElement = trigger;
    view.click('Delete selected');
    await settle();

    const escape = keyPress('Escape');
    view.windowKeydown(escape);
    await settle();

    expect(escape.prevented).toBeTrue();
    expect(view.read()).toMatchObject({ bulkDeleteConfirmOpen: false, selectionMode: false });
    expect(focused).toEqual([expected]);
  });

  test('keeps Tab inside the dialog', () => {
    ui.ipc(entries);
    const focused: string[] = [];
    const first = ui.element(() => focused.push('first'));
    const last = ui.element(() => focused.push('last'));
    const view = ui.render(confirming);
    view.write({ bulkDeleteDialog: { querySelectorAll: () => [first, last] } });
    const tab = (from: object, shift = false) => {
      ui.document.activeElement = from;
      const event = keyPress('Tab', shift);
      view.windowKeydown(event);
      return event.prevented;
    };

    expect(tab(last)).toBeTrue();
    expect(tab(first, true)).toBeTrue();
    expect(tab(first)).toBeFalse();
    expect(focused).toEqual(['first', 'last']);
  });

  test('takes no keys while another page covers History', () => {
    ui.ipc(entries);
    const view = ui.render(confirming);
    view.write({ bulkDeleteDialog: ui.element(), historyRoot: { closest: () => ({}) } });

    view.windowKeydown(keyPress('Escape'));

    expect(view.read().bulkDeleteConfirmOpen).toBeTrue();
  });
});

describe('History list updates', () => {
  /** An IPC that records each page request and always has more to give. */
  function paged(first = entries) {
    const offsets: number[] = [];
    const ipc = ui.ipc([], {
      getHistoryEntries: async (offset: number) => {
        offsets.push(offset);
        return { entries: offset === 0 ? first : [], hasMore: true };
      },
    });
    return { ipc, offsets };
  }
  const ids = (view: ReturnType<HistoryViewProbe['render']>) => view.read().history.map((item: { id: string }) => item.id);

  test('adds a new dictation on top, and the next page starts after it', async () => {
    const { ipc, offsets } = paged();
    const view = await mounted();
    view.write({ selectionMode: true, selectedIds: new Set(['a']) });

    ipc.listeners.onNewHistoryEntry!(entry('new'));
    ipc.listeners.onNewHistoryEntry!(entry('new'));

    expect(ids(view)).toEqual(['new', 'a', 'b']);
    // A dictation arriving does not throw the user's selection away.
    expect(view.read()).toMatchObject({ selectionMode: true, selectedIds: new Set(['a']) });
    reachEnd(view);
    await settle();
    expect(offsets).toEqual([0, 3]);
  });

  test('leaves out a new dictation the filters do not match', async () => {
    const { ipc } = paged();
    const view = await mounted();
    view.write({ sessionFilter: 'long' });

    ipc.listeners.onNewHistoryEntry!(entry('new', { sessionMode: 'quick' }));

    expect(ids(view)).toEqual(['a', 'b']);
  });

  test('reloads the first page when a dictation arrives during a fetch', async () => {
    const first = held<object>();
    const offsets: number[] = [];
    const ipc = ui.ipc([], {
      getHistoryEntries: (offset: number) => {
        offsets.push(offset);
        return offsets.length === 1 ? first.promise : Promise.resolve({ entries: [entry('new'), ...entries], hasMore: false });
      },
    });
    const view = await mounted();

    ipc.listeners.onNewHistoryEntry!(entry('new'));
    first.resolve({ entries, hasMore: false });
    await settle();

    expect(offsets).toEqual([0, 0]);
    expect(ids(view)).toEqual(['new', 'a', 'b']);
  });

  test('removes committed deletes in place, from the list and the selection', async () => {
    const { offsets } = paged([entry('a'), entry('b'), entry('c')]);
    const view = await mounted();
    view.write({ selectionMode: true, selectedIds: new Set(['a', 'b']) });
    const commit = (deleted: boolean) => ui.window.dispatchEvent(
      new CustomEvent('history-delete-committed', { detail: { ids: ['a'], deleted } }),
    );

    commit(false);
    expect(ids(view)).toEqual(['a', 'b', 'c']);
    commit(true);
    await settle();

    expect(ids(view)).toEqual(['b', 'c']);
    expect(view.read().selectedIds).toEqual(new Set(['b']));
    expect(offsets).toEqual([0]);
    reachEnd(view);
    await settle();
    expect(offsets).toEqual([0, 2]);
  });

  test('stops listening once History is closed', async () => {
    const { ipc } = paged();
    const view = ui.render();
    const unmount = view.mount();
    await settle();

    unmount();
    ui.window.dispatchEvent(new CustomEvent('history-delete-committed', { detail: { ids: ['a'], deleted: true } }));

    expect(ids(view)).toEqual(['a', 'b']);
    expect(ipc.calls).toContain('off onNewHistoryEntry');
  });
});

describe('Single-entry delete', () => {
  function deleting() {
    const sent: string[] = [];
    const answer = held<void>();
    ui.ipc(entries, { deleteHistoryEntry: (id: string) => { sent.push(id); return answer.promise; } });
    // Delete is reachable only on an expanded row; a collapsed one is inert.
    const inert = /class="entry-more[^>]*\sinert/;
    const remove = (id: string) => {
      expect(ui.render({ history: [entry(id)] }).markup).toMatch(inert);
      const row = ui.render({ history: [entry(id)], expandedId: id });
      expect(row.markup).not.toMatch(inert);
      row.click('Delete');
    };
    return { sent, remove, finish: async () => { answer.resolve(); await settle(); } };
  }

  test('waits five seconds before deleting, and Undo keeps the entry', async () => {
    const clock = holdClock();
    const { sent, remove, finish } = deleting();

    remove('a');
    ui.render({ history: entries }).click('Undo');
    await clock.advance(5000);
    expect(sent).toEqual([]);

    remove('a');
    await clock.advance(4999);
    expect(sent).toEqual([]);
    await clock.advance(1);
    expect(sent).toEqual(['a']);
    await finish();
  });

  test('deletes at once when the window is hidden', async () => {
    holdClock();
    const { sent, remove, finish } = deleting();
    await mounted();
    remove('a');

    ui.document.visibilityState = 'hidden';
    ui.document.dispatchEvent(new Event('visibilitychange'));

    expect(sent).toEqual(['a']);
    await finish();
  });

  test('on return, deletes only the entries whose time ran out while hidden', async () => {
    const clock = holdClock();
    const { sent, remove, finish } = deleting();
    await mounted();
    remove('a');
    clock.sleep(3000);
    remove('b');
    clock.sleep(2000);

    ui.document.dispatchEvent(new Event('visibilitychange'));

    expect(sent).toEqual(['a']);
    await clock.advance(3000);
    expect(sent).toEqual(['a', 'b']);
    await finish();
  });

  test('quitting Eve sends a waiting delete and exits only after it finishes', async () => {
    holdClock();
    const { sent, remove, finish } = deleting();
    let beforeQuit!: (event: { preventDefault: () => void }) => void;
    let quits = 0;
    const window = {
      isDestroyed: () => false, isMinimized: () => false, setBounds: () => {}, getBounds: () => ({}),
      on: () => {}, once: () => {}, loadFile: async () => {},
      webContents: {
        isDestroyed: () => false,
        setWindowOpenHandler: () => {},
        // The main process reaches into the renderer by evaluating this script.
        executeJavaScript: async (script: string) => new Function('window', `return ${script}`)(ui.window),
      },
    };
    const main = loadWithFakes<{ createMainWindow: () => Promise<unknown> }>('src/main/windows/main.ts', {
      electron: {
        app: { isPackaged: true, on: (_: string, listener: typeof beforeQuit) => { beforeQuit = listener; }, quit: () => { quits++; } },
        BrowserWindow: function () { return window; },
        screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ id: 1 }), on: () => {}, off: () => {} },
        shell: {},
      },
      path: nodePath,
      url: nodeUrl,
      './main-window-open.js': {},
      './main-window-bounds.js': { fitMainWindowBounds: () => ({}) },
      '../services/settings.js': { getMainWindowBounds: () => undefined, setMainWindowBounds: () => {}, getSettings: () => ({}) },
      '../services/app-icon.js': { getEveIcon: () => undefined },
      '../services/clipboard.js': { suspendClipboardPaste: () => {}, resumeClipboardPaste: () => {} },
    });
    await main.createMainWindow();
    remove('a');
    let prevented = false;

    beforeQuit({ preventDefault: () => { prevented = true; } });
    await settle();

    expect(prevented).toBeTrue();
    expect(sent).toEqual(['a']);
    expect(quits).toBe(0);
    await finish();
    expect(quits).toBe(1);
  });
});

describe('History retention notices', () => {
  const status = { retention: '30d', lastAutoCutoff: null, lastAutoRunAt: null, catchingUp: false, paused: false };

  test.each([
    ['clock_jump', 'detected a clock change. Check your system clock, then review and confirm to resume.'],
    [undefined, `until you review and confirm your ${HISTORY_RETENTION_LABELS['30d']} retention setting.`],
  ])('explains a paused cleanup (%s) and offers the review', (pauseReason, message) => {
    ui.ipc(entries);
    const view = ui.render({ historyRetention: '30d', retentionStatus: { ...status, paused: true, pauseReason } });
    const page = ui.shown(view);

    expect(page.text).toContain(message);
    expect(page.button('Review and confirm')).toBeDefined();
  });

  test('says when cleanup is catching up, and nothing when History is kept forever', () => {
    ui.ipc(entries);
    const catchingUp = { ...status, catchingUp: true };

    expect(ui.shown(ui.render({ historyRetention: '30d', retentionStatus: catchingUp })).text).toContain('History cleanup is catching up gradually');
    const forever = ui.shown(ui.render({ historyRetention: 'forever', retentionStatus: { ...catchingUp, paused: true } }));
    expect(forever.text).not.toContain('catching up');
    expect(forever.button('Review and confirm')).toBeUndefined();
  });

  test('reviewing a paused cleanup previews the deletions and applies only on confirmation', async () => {
    const previews: string[] = [];
    const saved: unknown[] = [];
    ui.ipc(entries, {
      previewHistoryRetention: async (retention: string) => { previews.push(retention); return { expiredCount: 3, confirmationToken: 'synthetic-token' }; },
      setHistoryRetention: async (request) => {
        saved.push(request);
        return { settings: { historyRetention: '30d' }, pruned: { deletedIds: [], deletedCount: 0, catchingUp: false, paused: false } };
      },
    });
    const view = ui.render({ historyRetention: '30d', retentionStatus: { ...status, paused: true } });

    view.click('Review and confirm');
    await settle();

    expect(previews).toEqual(['30d']);
    expect(saved).toEqual([]);
    const confirm = ui.shown(view);
    expect(confirm.text).toContain('Automatic cleanup relies on your system clock');
    expect(confirm.text).toContain(`3 existing entries older than ${HISTORY_RETENTION_LABELS['30d']} will be deleted now.`);

    confirm.click('Delete 3 &amp; apply');
    await settle();
    expect(saved).toEqual([{ retention: '30d', confirmationToken: 'synthetic-token' }]);
  });

  test('says "enable" rather than "apply" when turning retention on', () => {
    ui.ipc(entries);
    const view = ui.render({
      historyRetention: 'forever', retentionDraft: '7d', retentionDialogOpen: true, retentionStep: 'confirm',
      retentionPreview: { expiredCount: 3, confirmationToken: 'synthetic-token' },
    });
    const page = ui.shown(view);

    expect(page.button('Delete 3 &amp; enable')).toBeDefined();
    expect(page.button(/apply/)).toBeUndefined();
  });
});
