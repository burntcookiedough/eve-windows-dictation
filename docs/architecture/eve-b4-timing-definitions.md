# B4 timing boundaries and regression benchmark

Instrumentation is opt-in with `MURMUR_PERF_TRACE=1`. It must retain only bounded,
content-free events and must not change model choice, user settings, partials,
auto-stop, cancellation, final delivery, clipboard restoration, or Long memory
bounds. See the [shared protocol](../development/microphone-validation-protocol.md)
and [baseline](eve-b4-validation-baseline.md). B4 physical/candidate evidence is
still **n = 0**; there is no measured implementation speedup.

## Clock and stage definitions

Electron main `performance.now()`, overlay renderer `performance.now()`, editor
renderer `performance.now()`, replay observer `time.perf_counter()`, and server
`time.perf_counter()` are separate clock domains, even on one machine. Correlation
IDs join events; they do not synchronize clocks. Calculate durations only within
a domain and record observer/boundaries. Never estimate network transit by
subtracting a sum of internal spans. Missing observations are null, not zero.

| Stage | Boundary and evidence |
| --- | --- |
| Hotkey and dispatch | Main `hotkeyAt` is entry to Eve's keyboard hook callback for the initiating keydown. `recordingStartDispatchedAt` is start entry after the overlap and overlay guards. Queued Long retains the keydown that requested it and includes the queue wait. Report queued Long separately from idle starts. Lab has no hotkey timestamp. |
| WebSocket startup | Main `wsOpenedAt` is entry to the socket's open callback. `wsReadyAt` is acceptance of the first protocol `ready` frame. `captureCommandAt` is immediately before sending the start-capture IPC. |
| Capture setup | Overlay `captureStartedAt` is start-command handling. `mediaResolvedAt`, `contextCreatedAt`, and `workletModuleLoadedAt` mark successful completion of microphone acquisition, AudioContext construction, and worklet registration in the active generation. `captureReadyAt` follows graph wiring. Main `captureReadyObservedAt` records the first validated overlay report with graph readiness. |
| First audio | Overlay `firstAudioPostedAt` follows posting the first nonempty PCM frame to main. Main `firstAudioSentAt` follows the first nonempty audio frame's WebSocket send call returning. The timestamps observe local handoffs. A frame can contain silence and the server's receipt is unobserved at these boundaries. |
| Stop / last audio | Main stop entry and last dispatched frame; separately overlay stop/capture/last-frame markers. A dispatched frame is not proof the server accepted it. |
| First partial | First partial receipt minus capture/stream start, within that observer. A successful regular dictation leaves this null. Incomplete recovery can populate it on failed sessions. |
| Outstanding work | State of the recording inference task at stop plus measured global lock and executor queue waits. Global lock wait can include jobs from other sessions. |
| Final inference | Worker entry through completed transcription, including lazy segment iteration and any instrumented retry. Long chunk totals are sums of observed spans, not a single contiguous inference interval. |
| Final WebSocket send | Server ASGI send start through awaited send completion. This measures transport handoff, not client receipt. Send completion cannot be included in the frame being sent; use the server-side trace. |
| Receipt / display | Main final receipt; separately overlay final receipt through Svelte DOM commit after tick. DOM commit does not establish paint. |
| History | Final receipt through save completion within main, plus save call duration separately. History is saved before clipboard and paste delivery. |
| Clipboard | Native write start through return, plus final receipt through `clipboardCompletedAt` within main where observed. |
| Paste dispatch | `pasteSettleCompletedAt` follows the focus delay. `pasteOwnershipCheckedAt` records the pre-dispatch sequence check. The clipboard write's own helper request sets no markers. The helper span goes from `pasteHelperRequestSentAt` (prepare or one-shot launch) to `pasteHelperResponseAt` (terminal reply or callback). If Eve launches a one-shot fallback, its launch and callback replace the persistent attempt's markers. The final span measures the one-shot attempt. |
| Actual insertion | Verified insertion into the explicitly isolated editor after a trusted input event and value change. Beforeinput, delete, unchanged value, key request, or paste promise are insufficient. Editor timestamps cannot be subtracted from main stop. |

The wired runtime is covered by default-wire, correlated-session, lock/executor,
lifecycle, privacy, and editor tests. `final_inference_start_offset_ms` and
`final_inference_end_offset_ms` are worker boundaries relative to the server final
processing entry; the inference duration sums observed completed calls.
`partial_task_active_at_stop` observes the asynchronous recording inference
task. Native inference can continue after that task is cancelled.
`outstanding_partial_wait_ms` is the final's
wait on its own session's work lock, behind at most one bounded background job
(an incremental commit or a Lab draft) of that session. That job holds the session
lock while it waits for the global inference lock, so this value can include
global inference-lock contention from other work; it is not pure model time of
this session's job. `lock_wait_ms` is that wait plus the final's own
global-inference-lock wait, and `stop_to_lock_wait_ms` ends when the final starts
waiting on the session work lock. Only tested
boundaries may be reported as observed; tests do not establish product timings. The isolated editor's local insertion span
and a whole stop-to-insertion measurement are different results. When one observer
cannot observe both boundaries, whole insertion latency remains unavailable.

## Opt-in diagnostics and isolated editor

Set `$env:MURMUR_PERF_TRACE='1'` before launching an authorized isolated test Eve
and its server; remove the variable after the experiment. No capture starts from
this setting. Preserve the usual capture notice and agreement for every trial.
The start frame carries optional `trace_id`; final `perf.session_id` echoes it.
Main and server log fixed-field `B4_PERF` records only while enabled; retain them
outside the repository. Each process retains at most 50 in-memory records; main
exports at most eight snapshots per trial: five ordinary updates plus one reserved
record for each of closed, cancelled, and complete. Renderer updates cannot exhaust
the terminal-record budget; repeated terminal states do not produce duplicate exports.
Normal wire frames omit diagnostics.
Renderer IPC is accepted only from the overlay and only with the fixed schema.
Later snapshots may include output/DOM stages absent from an earlier snapshot.
Select the latest observed fields by correlation ID within their clock domain.

Main trace snapshots include `startupSpansMs`. `hotkeyToReady` ends at
`wsReadyAt`, `readyToCaptureReadyObserved` runs from `wsReadyAt` to
`captureReadyObservedAt`, and `hotkeyToFirstAudioSent` ends at
`firstAudioSentAt`. These are main-clock spans in milliseconds. The graph-ready
span is an upper bound that includes IPC dispatch, delivery, and handling. Use
the overlay timestamps for capture setup and graph-to-first-PCM spans. Missing
endpoints produce null. Hook delivery measures Eve's receipt of the keydown.
Physical switch closure and whether the first syllable survived require
independent observations.

The persistent Windows helper prepares each paste before Eve authorizes keyboard
input. Eve verifies clipboard ownership and the operation generation at dispatch,
including immediately before a one-shot fallback. Both SendInput paths verify
the Win32 clipboard sequence sampled after Eve's write before changing focus.
Focus restoration uses the normal Windows activation rules. Afterward the
helpers verify the sequence and captured window handle again just before
sending Ctrl+V. A mismatch cancels the paste. An
unavailable clipboard sequence skips SendInput dispatch. Eve always uses this
guarded SendInput path (any legacy saved `pasteMethod` value is unread).
A failed transport can fall back while the request is still in preparation.
Once Eve hands off the commit, an absent or invalid reply leaves the result
ambiguous, so Eve reports the failure and skips retrying the paste. The helper
reply measures dispatch and leaves actual editor insertion to the isolated
observer.

With auto-paste enabled, Eve starts the paste and foreground helpers when it
starts, in parallel with window creation and server startup. The dictation hook
is registered before the server can report Ready and never waits for the
helpers. The server state carries `pasteReadiness` (`off`, `warming`, `ready`
or `degraded`). While it is `warming`, the app shows "dictation ready · paste
warming up". The hosted harness waits for paste readiness to settle on
candidates that report it. After 15 seconds without both helpers, Eve reports
Ready with auto-paste degraded. Each startup has up to 15 seconds to complete.
Before answering Ready, each helper runs its request path once (a clipboard
sequence read or a discarded capture), so the first real request is not cold.
A helper that disconnects after reaching ready gets an immediate replacement.
If startup fails, Eve retries once after 500 ms and once more after 1 second.
A paste that arrives between those retries starts the helper at once and waits
for it. After that, the next hotkey or enabling auto-paste starts a new warm-up.
Disabling auto-paste cancels retries and stops the foreground helper once any
in-flight capture has settled.

The foreground target is bound to the hotkey keydown. The global hook reports
the keydown's `KBDLLHOOKSTRUCT.time`, a 32-bit `GetTickCount` value, and Eve
sends it with the capture request. The foreground helper runs a
`SetWinEventHook` tracker on a message-pumping thread.
Each `EVENT_SYSTEM_FOREGROUND` is recorded at its `dwmsEventTime`, which uses the
same clock. For each request, the helper reads the foreground window, then raises
a private OEM event with `NotifyWinEvent` on a hidden helper-owned window and
waits until the same hook delivers it. Out-of-context events reach the hook
thread in the order they were raised. A thread message would not work here,
because `GetMessage` can return a posted message before pending events. So every
change that finished before the read is recorded by the time the marker arrives,
even when the hook thread lags. The helper returns that window only when no foreground change
happened at or after the keydown's tick and the window did not change during
the read. The tick has a resolution of about 16 ms, so a change in the
keydown's own tick counts as a later change. Otherwise the helper rejects the
capture and never returns a window that became foreground after the keydown.
The helper also rejects a keydown older than two seconds, and one that happened
before its tracker was installed. The foreground helper handles only readiness
and capture requests, so clipboard sequence queries and paste commits cannot
delay a capture. Overlapping captures are processed in request order, with each
request verified against its own keydown and given its own 1.5-second deadline.
Clipboard sequence reads get up to 1.5 seconds, ending no later than 1.5 seconds
before the delivery deadline. A read-only request that misses its deadline fails
only that request: Eve ignores its late reply by id and replaces the helper only
if no reply comes within 5 more seconds. Before declaring any timeout, Eve
first reads replies already waiting in the pipe, because Node runs expired
timers before pipe reads after a busy stretch on the main thread. A paste commit
that loses its reply still replaces the helper and is never retried.
Eve keeps each result for its session, including when a Long dictation waits
for the previous dictation to finish.

If the foreground helper is missing at keydown, Eve starts it. If it is still
starting, Eve records audio while waiting up to 1.5 seconds for its handshake,
then asks it to verify the original keydown. When the helper is unavailable or
its tracker started too late to prove the target, Eve shows "Paste warming up"
and follows the session's copy and History settings. If a target was captured
but the paste helper is still starting at stop, Eve waits up to
6 seconds for the helper before writing to the clipboard. This keeps the
sequence sample adjacent to the write and reserves 1.5 seconds of the 10-second
delivery deadline for the guarded paste or configured copy fallback. If Eve
wrote the dictation but cannot read the post-write sequence, it skips the paste.
With "keep clipboard" delivery it then restores the previous clipboard, guarded
by the content signature, and reports "Paste skipped".

Windows reports clipboard sequence 0 until something writes to the clipboard in
the session. Eve accepts 0 as the sequence before its write, but the sequence
after its write must be nonzero, and the native paste still refuses 0.

A paste lands in the keydown window whenever that window is still foreground,
up to the delivery deadline. Eve brings the keydown window back to the
foreground only within 3 seconds of the final, and only while the window that
was foreground when the dictation stopped still is. Eve samples that window at
stop, or when the server ends the dictation. The native paste checks both rules
at the moment it would activate the window, and again after restoring a
minimized window. Otherwise it neither activates nor
pastes, keeps the dictation in History, and shows "Saved to History, not
pasted" (or "Copied, not pasted" when the delivery leaves the text copied).

Copy verification and clipboard restoration each have a 1-second read window.
Their sequence reads give up 200 ms before it closes. A copy whose sequence is
unknown is verified by reading its text again. A restore retries its sequence
read once, then reads the clipboard content with a fresh 1-second budget, so a
different copy made during the wait blocks it and a large clipboard still has
time to be read. If the sequence is still unknown, the content signature is
the only guard. It can replace a user copy only when that copy is identical to
the dictation, which History also holds.

Completed performance traces include an allowlisted `pastePreDispatchReason`
when a foreground capture or clipboard preflight prevents dispatch. Capture
reasons from Eve are `helper_absent`, `helper_unready`, `rpc_timeout`, and
`no_hwnd`. Older builds could also report `helper_busy`. Reasons from the
foreground helper are `focus_changed`, `tracker_unready`,
`tracker_unavailable`, and `keydown_unverified`. Clipboard reasons identify
the failing preflight step, such as `paste_helper_not_ready`,
`clipboard_sequence_unavailable`, or `clipboard_ownership_changed`.
The field contains only a reason code or null.
For the explicit editor, from `app/` run `bunx vite --config tests/support/vite-fixture.config.mjs` and open
`http://127.0.0.1:5173/tests/fixtures/ui/isolated-editor-observer.html` (use the configured
port if different). Focus its empty textarea before the scripted dictation paste.
It observes only that element; it never reads a clipboard or other window.
A trusted insertion with changed value is observed; typing also counts as insertion,
so confirm the intended paste action and expected script with the operator.
Copy only numeric observations into external evidence. Close/reset between trials.
The automated Electron `insertText` fixture proves DOM filtering, **not** native
Windows paste or physical dictation. Whole stop-to-insertion requires a single
external observer covering both endpoints; otherwise report it unavailable.

## Real-time prerecorded replay

`scripts/perf_regression_benchmark.py replay` streams **explicitly supplied external
WAV files** to a separately started localhost speech server. It never launches
Eve, records a microphone, reads daily data, or downloads a model. Use only
consented scripted recordings or an approved public corpus. Record artifact
identity and verify effective model/settings through existing health/runtime
controls before running; manifest declarations alone are not runtime verification.

Create an external JSON manifest with exactly `record` and `clips`. `record` is a
fully populated shared-schema record from `validation_harness.py template`, with
verified nonzero source/artifact hashes, clean-tree true, `evidence_type: replay`,
and `warmup_policy: one_excluded_per_clip`. `clips` is an ordered array of:

```json
{"audio":"script-Q1.wav","reference":"script-Q1.txt","speaker_stratum":"indian_english_01","content_domain":"general_english"}
```

Paths resolve relative to the external manifest. The runner rejects repository
inputs, linked/reparse paths, remote servers, credentials, and fixture artifact
identities. WAVs must be mono signed 16-bit PCM at 16 kHz. It hashes each WAV and
reference plus clip metadata/order into the corpus ID, so comparisons cannot
silently use different inputs. No filenames, reference text, or recognized text
are printed or written to safe trial records.

From Windows PowerShell, after separately verifying the authorized local server:

```powershell
Set-Location server
uv run --no-sync python ../scripts/perf_regression_benchmark.py replay --manifest E:\EveValidation\replay-manifest.json --output E:\EveValidation\before.ndjson --repetitions 2 --raw
# Repeat using the source-matched after artifact and identical environment/settings.
uv run --no-sync python ../scripts/perf_regression_benchmark.py replay --manifest E:\EveValidation\after-manifest.json --output E:\EveValidation\after.ndjson --repetitions 2 --raw
uv run --no-sync python ../scripts/perf_regression_benchmark.py compare --before E:\EveValidation\before.ndjson --after E:\EveValidation\after.ndjson --thresholds E:\EveValidation\thresholds.json
```

Outputs are created exclusively, never overwritten. One excluded warm-up precedes
measured repetitions **for each clip**. Streaming defaults to the app's
128-sample (8 ms) PCM frames at real-time pace (`--frame-samples` can override,
e.g., `3200` for 200 ms legacy comparisons); first partial starts at streaming
start, stop-to-final starts immediately before the observer sends stop and ends
upon final receipt. Last-audio
metric is the observer's elapsed gap from last frame send to stop. Explicit stop
uses a declared 7,200-second silence timeout; this is a benchmark condition,
not a production settings change or an auto-stop test. A premature final is a
failed comparable trial. Failed/empty trials stay in the denominator.

The runner scores only externally supplied test reference/output in memory and
writes numeric errors/rates. Resource, microphone, Electron display, History,
clipboard, and insertion stages remain unavailable. Server lock/inference spans
may be copied only from a correlated fixed-field trace; their domain stays server.
The schema measurement policy `b4_replay_explicit_stop_v1_frame_<samples>`
(replacing the legacy 3200-sample `b4_replay_explicit_stop_v1`) maps these
fields to these domains and boundaries while preventing cross-cadence
comparisons. Full server-side send completion is available only
in a separately captured server trace. The runner does not claim GPU/CPU identity
from speed alone.

## Predeclared provisional comparison limits

These limits are **provisional optimization guardrails**, not accepted alpha release
requirements or historical acceptance thresholds. Freeze them, sample allocation,
and environment manifest before any before/after measurement; retain their hash
and timestamp with the external evidence. Recalibration requires a documented
reason before a new experiment, never after seeing an unfavorable result.

Example external `thresholds.json`:

```json
{"minimum_samples":20,"latency_absolute_ms":200,"latency_relative":0.10,"wer_absolute":0.01}
```

| Metric | Provisional regression limit |
| --- | --- |
| Stop-to-final p50/p95 | Neither grows by more than the larger of 200 ms or 10% of its comparable baseline; at least 20 observed samples per stratum per side |
| Pooled raw WER | No increase greater than 1 percentage point; at least 20 scored trials per stratum per side; normalized scores remain separate |
| Empty / unexpected failures | No increase in comparable rates; every attempted trial included |
| Critical names/numbers/dates/amounts/terms | No additional human-reviewed critical errors on paired corpus |
| CPU / RAM | No greater than 10% CPU relative regression under the same sampling convention; sampled peak/settled RSS no increase above the larger of 10% or 100 MiB; inspect thermal/load conditions |
| Partials / auto-stop / cancellation / recovery | Existing regression tests pass and physical paired scenarios show no lost partials, new premature stops, hangs, duplicate outputs, or recovery failures |
| Actual insertion | Expected scripted text is inserted once into the isolated editor; clipboard restoration verified with synthetic seeded data; missing insertion evidence cannot pass |

Comparison matches hardware, corpus, warm-up, load, runtime and measurement policies,
mode, speaker/domain/edge/duration, and scoring identity. Only source/artifact identity
may differ. Multiple incompatible artifacts per side are rejected. It reports
unavailable metrics rather than perfect results. A command exit zero means a
valid comparison report without a measured regression, **not** optimization or
alpha acceptance: CPU/RAM, partial quality, auto-stop, insertion, and physical
coverage still require independent evidence. `optimization_accepted` stays false.

## Current before/after report

| Evidence | Before | After | Acceptance |
| --- | --- | --- | --- |
| Source-matched CPU product p50/p95 | n=0 | n=0 | Pending |
| Shared physical corpus quality / failure / insertion | n=0 | n=0 | Pending |
| Resource / auto-stop / partial quality regression | Unmeasured | Unmeasured | Pending |
| Replay runner mechanics | Local synthetic protocol test | 5 automated runner tests | Software proof only |
| CPU optimization | None evaluated | None applied | No speedup claim |

Historical profiles suggest inference and serialization behind partials dominate,
but cannot select a new code optimization without comparable current measurements.
Next: obtain candidate authorization, verify exact artifacts, run shared corpus
on representative CPUs with declared settings/load/warm-up, profile dominant
spans, and apply only the smallest evidence-supported change. Compare identical
inputs and reject guardrail regressions. Do not use smaller models or disabled
partials as implementation speedups.
