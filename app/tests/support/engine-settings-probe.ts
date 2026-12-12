import { effect_root } from 'svelte/internal/client';
import { serverStatusState } from '../../src/renderer/app/server-status';
import type { createEngineSettings, EngineSettings } from '../../src/renderer/app/views/settings/engine-settings.svelte';
import type { ServerStatePayload } from '../../src/shared/types';
import { loadSvelte } from './load-svelte';

// Tests start in the middle of a preparation, which the public API only reaches
// through several IPC round trips. Expose those fields for seeding and reading.
const SEEDABLE = [
  'pendingEngine', 'enginePreparationPatch', 'enginePreparationRequested', 'enginePreparationActive',
  'enginePreparationObserved', 'serverConnected', 'engineStatus', 'settingsEngineRevision',
];
const READABLE = [...SEEDABLE, 'serverSettings', 'serverSettingsLoading', 'engineApplyError', 'engineFailureMessage', 'serverStatusLabel', 'refreshingCommittedSettings'];

function exposeState(source: string, file: string): string {
  if (!file.endsWith('engine-settings.svelte.ts')) return source;
  const seed = SEEDABLE.map((name) => `if ('${name}' in values) ${name} = values.${name} === 'current' ? sharedServerRevision : values.${name};`);
  const exposed = source.replace(/^  return \{\r?$/m, `  return {
    seed: (values) => { ${seed.join(' ')} },
    snapshot: () => JSON.parse(JSON.stringify({ ${READABLE.join(', ')} })),
`);
  if (exposed === source) throw new Error('Engine settings return object not found');
  return exposed;
}

export type EngineProbeController = EngineSettings & {
  seed: (values: Record<string, unknown>) => void;
  snapshot: () => Record<string, unknown>;
};

export async function loadEngineSettings() {
  const { module, dispose: unload } = await loadSvelte<{ createEngineSettings: typeof createEngineSettings }>(
    new URL('../../src/renderer/app/views/settings/engine-settings.svelte.ts', import.meta.url),
    { generate: 'client', transform: exposeState },
  );

  function publish(state: object | null): void {
    serverStatusState.set({ phase: 'ready', announcement: '', state: state as ServerStatePayload | null });
  }

  function create(
    ipc: object,
    { serverState = null, state = {}, watch = false }: { serverState?: unknown; state?: Record<string, unknown>; watch?: boolean } = {},
  ) {
    publish(serverState as object | null);
    const previousWindow = globalThis.window;
    globalThis.window = { murmurMain: ipc } as unknown as typeof globalThis.window;
    let controller!: EngineProbeController;
    const stop = effect_root(() => {
      controller = module.createEngineSettings() as EngineProbeController;
      controller.seed(state);
      if (watch) controller.watch();
    });
    return {
      controller,
      dispose: () => {
        stop();
        globalThis.window = previousWindow;
        publish(null);
      },
    };
  }

  return { create, publish, unload };
}
