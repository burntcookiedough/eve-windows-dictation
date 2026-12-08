# Review Pitfalls

Recurring defects surfaced by Eve PR reviews, CodeRabbit runs, and bug diagnoses. Each entry pairs the failure mechanism with the invariant it violates and an existing behavioral regression test on `trunk`.

Use this list alongside [the review skill](../../.agent/skills/eve-review/SKILL.md) and the scoped [app](../../app/AGENTS.md), [server](../../server/AGENTS.md), and [scripts](../../scripts/AGENTS.md) guides when implementing or reviewing changes in these areas.

## App: Hotkeys and recovery

| Pitfall | Invariant | Regression test |
| --- | --- | --- |
| Stale Shift flags or queued keydowns turn a fresh Quick chord into Long during lock/sleep/resume recovery | Distinguish stale events from new input even when timestamps tie; never re-OR stale modifier flags | `app/tests/hotkey-key-state.test.ts` — `a key-down at or before the boundary is stale and changes nothing`; `app/tests/fixtures/hotkey-capture-lifecycle-fixture.ts` — `key-downs queued before an unlock cannot turn Quick into Long or resolve it early` |
| 32-bit hook timestamps wrap or linger across long uptime, rejecting fresh presses | Handle 32-bit hook timestamp wraparound and retire the boundary once uptime advances past the max age | `app/tests/hotkey-key-state.test.ts` — `32-bit hook timestamps compare correctly across their wrap`, `the boundary retires, so long uptime never rejects a fresh press` |
| Per-side modifier state or held keys get out of sync across wake/capture boundaries | Track each modifier side independently and keep held keys coherent when control returns from shortcut capture | `app/tests/hotkey-key-state.test.ts` — `each side is tracked on its own`; `app/tests/fixtures/hotkey-capture-lifecycle-fixture.ts` — `custom hotkeys defer a modifier prefix and dispatch a non-overlapping Quick immediately` |
| A tap rejected during delivery or a reset/shutdown leaves a pending Quick callback armed | Discard pending Quick callbacks on reset, shutdown, or rejected delivery | `app/tests/fixtures/hotkey-capture-lifecycle-fixture.ts` — `a tap rejected during delivery cannot seed Long or release Quick`, `reset and hook shutdown discard pending Quick callbacks` |

## App: Clipboard, paste, and delivery

| Pitfall | Invariant | Regression test |
| --- | --- | --- |
| A successor write empties the clipboard and fails, losing the original restore baseline | Keep the original baseline and re-arm restore before supersession checks; never lose a user's clipboard on a failed write | `app/tests/clipboard.test.ts` — `a failed successor that emptied the clipboard keeps the original baseline`, `keeps the original baseline when a newer paste starts during settling` |
| Clipboard restore overwrites a newer user copy or rich format with matching plain text | Restore only when the clipboard sequence/owner proves Eve still holds it; never overwrite a newer copy or rich payload | `app/tests/clipboard.test.ts` — `a sequence mismatch preserves a new clipboard owner even when its text matches`, `does not restore over rich clipboard content with the same text`, `a restore never writes through Electron over a newer copy` |
| Stalled or expired clipboard/paste operations still dispatch keys or fall back to untargeted paste | Save History before clipboard delivery, gate writes on deadlines, and never fall back to untargeted paste when targeted `SendInput` fails | `app/tests/clipboard.test.ts` — `saves History before a stalled clipboard write and ignores its late completion`, `does not fall back to untargeted VBScript when targeted SendInput fails`, `an expired write is never sent` |
| `bun run` ignores a `child_process` mock, letting a fixture invoke the real paste helper | Fake the helper only under `bun test` and assert the fake started before any write | `app/tests/fixtures/clipboard-write-privacy-fixture.ts` — `dictation and clipboard text reach the helper and nothing else` |

## App: Transcription readiness and settings

| Pitfall | Invariant | Regression test |
| --- | --- | --- |
| A failed model switch blocks recording even though the old engine is still ready | Gate recording on current process failure or engine unavailability and keep a working model usable | `app/tests/transcription-readiness.test.ts` — `packaged startRecording keeps a ready engine usable after a failed model switch` |
| Cached Ready or `wsUrl` outlives a process failure, or a pre-ready close looks like cancellation | Check current process failure before accepting readiness and preserve typed server error codes | `app/tests/transcription-readiness.test.ts` — `packaged startRecording without wsUrl preserves the resolved server error code`, `unexpected closure before readiness remains an error, not user cancellation` |
| Stale `/health` or an in-flight `/settings` apply overwrites a newer recovery/confirmation state | Serialize or token-guard `engine-settings` reads and applies so stale completions cannot clobber recovery errors | `app/tests/engine-settings-reconciliation.test.ts` — `terminal failure invalidates the ordinary read that deferred confirmation`, `Revert during an ordinary read refreshes current settings after that read settles` |
| A session CPU fallback outlives an explicit retry and keeps Eve on CPU until relaunch | Keep session-only fallback overrides out of saved settings; an explicit speech-server restart or confirmed engine settings change retries GPU once, and automatic restarts keep the fallback | `app/tests/server-manager-gpu-retry.test.ts` — `an explicit restart after a CPU fallback retries GPU and clears the fallback notice`, `a restart whose stop fails keeps the CPU fallback for the next server`; `app/tests/server-manager-cuda-fallback.test.ts` — `a missing CUDA DLL falls back to CPU once, and a fresh Eve launch retries GPU` |
| A restart right after an engine `PATCH /settings` discards the change, because the server saves it only after the new model loads | Restart (for example, to retry GPU) only after the renderer confirms the engine change | `app/tests/engine-settings-reconciliation.test.ts` — `GPU is retried only after the server confirms it saved the engine change, not after the PATCH` |
| In-memory settings migration vanishes on restart | Persist migrated settings on startup and verify across a reopen | `app/tests/settings-migration.test.ts` — `migrates a synthetic settings file on startup and preserves values across reopen` |

## App: Lifecycle, logs, and packaging

| Pitfall | Invariant | Regression test |
| --- | --- | --- |
| Setup screen accepts dictation before arming practice or leaves mic recording on hide/leave | Block normal delivery while setup is active and drop late practice results when leaving or hiding | `app/tests/setup-practice.test.ts` — `setup on screen blocks normal delivery before arming, while checking the mic, and through Done`, `leaving during a recording drops its late result and prevents queued practice from starting` |
| Log rotation deletes or shifts archives before renaming a locked `eve.log` (`EBUSY`) | Rename or stage `eve.log` first and roll back if an archive cannot rotate so existing archives survive | `app/tests/diagnostic-logs.test.ts` — `keeps existing archives intact when eve.log is locked during rotation`, `rolls back staged eve.log when an archive cannot be rotated` |
| A sheet closes on Escape/scrim or failed save while an async operation is active | Keep confirmation/removal sheets open while an operation is in flight or after a failed save | `app/tests/model-removal.test.ts` — `ignores scrim and Escape closes while models are being removed` |
| `NODE_ENV=development` leaks the Dev Lab chunk or shortcut into packaged builds | Require Vite dev serve mode and explicit `EVE_DEV_LAB=1` opt-in for Lab availability | `app/tests/lab-availability.test.ts` — `packaged renderer build excludes Lab chunk and shortcut even when NODE_ENV=development`, `Vite Lab flag requires dev serve mode with explicit EVE_DEV_LAB=1` |

## Server: Transcription, CUDA, and models

| Pitfall | Invariant | Regression test |
| --- | --- | --- |
| An empty final decode reports failure despite exhausting the tail | Check remaining speech before enforcing the retry limit and finalize any committed prefix | `server/tests/test_incremental_commit.py` — `test_always_empty_final_terminates_after_the_last_pause`, `test_stop_after_an_empty_decode_always_decodes_the_tail` |
| A model path containing `cuda` triggers CPU fallback on missing weights, or TLS fallback masks a CUDA error | Classify native CUDA diagnostics into typed failures without matching model paths, and use the same typed load path on cache retry | `server/tests/test_cuda_load_policy.py` — `test_whisper_engine_classifies_cuda_load_failures_with_typed_error`, `test_health_exposes_engine_error_code_for_model_load_failures` |
| Model deletion deletes a folder swapped or recreated by another tool (TOCTOU) | Claim via private-name rename, store NTFS file ID + creation time, reject reparse points, and re-verify identity after rename-aside | `server/tests/test_owned_models.py` — `test_a_recreated_folder_is_kept_even_with_the_old_creation_time`, `test_a_folder_swapped_after_the_check_is_put_back_whole` |

## Scripts, CI, and fixtures

| Pitfall | Invariant | Regression test |
| --- | --- | --- |
| `optimizeDeps.entries` resolves to `[]` on Windows when passed absolute backslash paths | Use root-relative forward-slash patterns in `vite-fixture.config.mjs` so Vite crawls all HTML fixture entries | `app/tests/launch-electron.test.ts` — `vite fixture config uses root-relative forward-slash optimizeDeps entries that match HTML files` |
| Synchronous scoring inside the RSS sampler `watch()` inflates `end_gap_s` | Stop the RSS sampler before synchronous scoring and reject sampled windows with gaps or errors | `scripts/sim_acceptance/test_hosted_diagnostics.py` — `test_long_capture_stops_rss_sampler_before_synchronous_scoring`; `scripts/sim_acceptance/test_score.py` — `test_long_rss_uses_sampled_window_shape_to_pass_or_fail_and_rejects_gaps` |
| Idle CPU sampling finishes early with transient processes, leaving `< 120` valid seconds | Extend idle sampling up to the bounded limit until 120 valid seconds are collected, stopping early on sample errors | `scripts/sim_acceptance/test_replay.py` — `test_idle_resources_reaches_120_valid_seconds_with_transient_child_processes`, `test_idle_resources_stops_extending_when_sample_error_breaks_coverage` |
| Retained-history or installer lifecycle checks pass despite failed sentinel or unpinned baseline drift | Bind candidate downloads to manifests/checksums and fail closed if any sentinel observation fails | `server/tests/test_retained_history_ci.py` — `test_retained_download_binds_run_archive_and_staged_files`; `server/tests/test_installer_lifecycle_sequence.py` — `test_download_verified_baseline_enforces_pins_and_checksums` |
