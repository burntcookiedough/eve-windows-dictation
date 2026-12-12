# App guide

[Root guidance](../AGENTS.md) applies here. `src/main/` owns lifecycle, IPC, and native integration. `src/renderer/` holds the Svelte app and overlay, `src/shared/` holds their contracts, and `tests/` holds Bun and hosted desktop fixtures. Settings is a shell, `views/SettingsView.svelte`, over section components and `.svelte.ts` state in `views/settings/`; mount sheets from the shell, outside the scrolling page.

## Invariants

- Save successful dictation to History before clipboard delivery. Paste at most once, only into the window captured at hotkey keydown, and preserve a newer clipboard copy.
- Validate renderer requests in the main process before privileged work. Keep packaged server startup on the managed local runtime.
- Preserve existing user settings, History, and hardware preferences across upgrades. Keep session-only fallback state out of saved settings.

## History

`HistoryService` owns the database connection, entry operations, and retention scheduling. The schema module sets up the connection, transcription schema, and retention metadata. The Insights ledger owns its tables and catch-up timer, and the Insights read model builds the response from ledger and transcription queries. The retention store uses the shared connection and the live session ID set to prune and update the ledger in one transaction.

## How to verify

From `app/` in Windows PowerShell, run `bun install --frozen-lockfile` on a fresh checkout. Run the relevant focused test file, such as `bun test tests/clipboard.test.ts`. For app source changes, run `bun run typecheck`, `bun run build`, and the full `bun test` before pushing (Electron-backed tests skip locally).

Use hosted Windows CI for rendered fixtures and desktop input coverage.

## Known pitfalls

- Lifecycle flags set at separate call sites drift into illegal recording states. `services/recording-session.ts` owns the phase and the terminal pill, and only `dispatch` in `index.ts` changes them. Deliver a final only on its own `deliver` effect ([T24 a re-entrant final is refused while the first is still delivering](tests/transcription-readiness.test.ts)).
- A failed switch with the old engine still ready can block recording. Gate on current process failure or engine unavailability and preserve recording with the working model (no test yet).
- Cached Ready and a WebSocket URL can outlive a process failure. Check current process failure before accepting readiness (no test yet).
- Stale `/health` can overwrite a newer `/settings` result. Give process failures priority and derive Settings copy, phase, and label from one current engine snapshot (no test yet).
- A test-only readiness resolver can keep obsolete error priority alive. Use the shared failure selector and test it through its consumers (no test yet).
- Stale Shift flags or queued keydowns can turn a fresh Quick chord into Long during resume recovery. Distinguish stale events from new input even when timestamps tie ([key-downs queued before an unlock cannot turn Quick into Long or resolve it early](tests/fixtures/hotkey-capture-lifecycle-fixture.ts), [a key-down at or before the boundary is stale and changes nothing](tests/hotkey-key-state.test.ts)).
- Unlock during resume recovery can cancel a valid Quick chord. Preserve the pending chord and its grace window across overlapping recovery events ([a unlock-screen then resume pair keeps a pending Quick](tests/fixtures/hotkey-capture-lifecycle-fixture.ts), [a companion wake keeps keys pressed since the first wake](tests/hotkey-key-state.test.ts)).
- Capturing a shortcut can clear a modifier that is still held. Keep held modifiers coherent when control returns from shortcut capture ([a modifier held through capture still counts for the new binding](tests/fixtures/hotkey-capture-lifecycle-fixture.ts)).
- A dev environment flag can leak Lab into packaged builds. Require explicit opt-in and Vite serve mode ([packaged renderer build excludes Lab chunk and shortcut even when NODE_ENV=development](tests/lab-availability.test.ts)).
- In-memory settings migration can vanish on restart. Persist migrated values on startup and test a reopen ([migrates a synthetic settings file on startup and preserves values across reopen](tests/settings-migration.test.ts)).
- An explicit speech-server restart retries GPU once after a session CPU fallback. A confirmed engine change retries only in its original fallback episode, once dictation is idle and the saved device allows GPU ([GPU retry lifecycle tests](tests/server-manager-gpu-retry.test.ts)).
- An engine `PATCH /settings` returns before the server saves the change; it saves only after the new model loads. A restart right after the PATCH discards the change. Retry GPU only after the renderer confirms the change ([GPU is retried only after the server confirms it saved the engine change, not after the PATCH](tests/engine-settings-reconciliation.test.ts)).
- A fresh-launch test can miss GPU fallback entirely. Trigger a real CUDA failure in the test scenario before checking that a fresh launch retries GPU ([a missing CUDA DLL falls back to CPU once, and a fresh Eve launch retries GPU](tests/server-manager-cuda-fallback.test.ts)).
- A successor write can empty the clipboard and then fail, losing the original restore. Keep the original baseline and re-arm with the proven sequence, or let the helper check its own last write ([a failed successor that emptied the clipboard keeps the original baseline](tests/clipboard.test.ts)).
- `bun run` ignores a `child_process` mock, so a fixture can start the real paste helper and write the real clipboard. Fake the helper only under `bun test` and check that the fake started before any write ([dictation and clipboard text reach the helper and nothing else](tests/fixtures/clipboard-write-privacy-fixture.ts)).
- GPU pack modules must call `fs.promises.*` through the default `fs` import at call time; destructuring breaks the oracle's fault-injection spies ([failed publication restores stage ownership…](tests/gpu-pack-manager.test.ts)).
- Server manager modules must probe health through the manager instance at call time and read globals at call time; tests patch `getHealthState` and the timers ([restores running state after a transient health-check failure](tests/request-deadlines.test.ts)).
