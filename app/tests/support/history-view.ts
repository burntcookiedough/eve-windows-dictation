import type { HistoryEntryWithGroup } from '../../src/shared/types.js';
import { fakeIpc, probeComponent } from './component-probe';
import { textOf } from './settings-ui';

const STATE = [
  'history', 'hasMore', 'loading', 'loadError', 'offset', 'searchQuery', 'sessionFilter', 'showFilters', 'expandedId',
  'selectionMode', 'selectedIds', 'selectingAll', 'selectionFeedback', 'selectionToggle',
  'bulkDeleteConfirmOpen', 'bulkDeleteDialog', 'bulkDeleting', 'exporting', 'exportFormat', 'historyRoot',
  'historyRetention', 'retentionStatus', 'retentionDialogOpen', 'retentionStep', 'retentionPreview', 'retentionDraft',
  'retentionPreviewLoading', 'retentionSaving', 'retentionFeedback',
];

export const entry = (id: string, overrides: Partial<HistoryEntryWithGroup> = {}): HistoryEntryWithGroup => ({
  id,
  timestamp: Date.UTC(2026, 10, 20, 9),
  text: `Synthetic dictation ${id}`,
  confidence: 0.9,
  audioDuration: 4,
  transcriptionTime: 400,
  sessionMode: 'quick',
  dateGroup: 'Today',
  ...overrides,
});

/** Let awaited IPC answers and their follow-ups run, even while a test holds `setTimeout`. */
const realSetTimeout = globalThis.setTimeout;
export const settle = () => new Promise<void>((resolve) => { realSetTimeout(resolve, 0); });

class FakeElement {
  isConnected = true;
  constructor(private readonly onFocus: () => void = () => {}) {}
  focus(): void { this.onFocus(); }
  closest(_selector: string): object | null { return null; }
}

/**
 * The production `HistoryView` with a window, document and IPC a test controls.
 * A server render does not repaint: `shown()` renders the state a view reached.
 */
export async function probeHistoryView() {
  const globals = globalThis as Record<string, unknown>;
  const names = ['window', 'document', 'HTMLElement', 'eveToasts'];
  const previous = names.map((name) => globals[name]);
  const window = new EventTarget() as EventTarget & Record<string, any>;
  const document = Object.assign(new EventTarget(), { activeElement: null as object | null, visibilityState: 'visible' });
  const toasts: Array<[string, string?]> = [];
  const restore = () => names.forEach((name, index) => { globals[name] = previous[index]; });
  Object.assign(globals, { window, document, HTMLElement: FakeElement, eveToasts: toasts });

  // History's delete queue takes the window as soon as it is imported.
  const probe = await probeComponent('app/views/HistoryView.svelte', {
    state: STATE,
    expose: ['observePagination'],
    stubs: ['EveDropdown'],
    liveDeriveds: true,
    replace: [["import { toast } from '$lib/toast.svelte';", 'const toast = (...args: unknown[]) => (globalThis as any).eveToasts.push(args);']],
  }).catch((error: unknown) => {
    restore();
    throw error;
  });

  const render = (seed: Record<string, unknown> = {}) => probe.render({}, seed);
  return {
    window,
    document,
    toasts,
    render,
    element: (onFocus?: () => void) => new FakeElement(onFocus),
    /** Give the component an IPC whose first page of History is `entries`. */
    ipc(entries: HistoryEntryWithGroup[] = [], answers: Record<string, (...args: any[]) => unknown> = {}) {
      const ipc = fakeIpc({
        getHistoryEntries: async () => ({ entries, hasMore: false }),
        getSettings: async () => ({}),
        getHistoryRetentionStatus: async () => null,
        ...answers,
      });
      window.murmurMain = ipc.api;
      return ipc;
    },
    /** The page as it would look in the state `view` is in now. */
    shown(view: ReturnType<typeof render>) {
      const page = render(view.read());
      return Object.assign(page, { text: textOf(page.markup), dropdownProps: page.stubs.EveDropdown });
    },
    dispose(): void {
      probe.dispose();
      restore();
    },
  };
}

export type HistoryViewProbe = Awaited<ReturnType<typeof probeHistoryView>>;
