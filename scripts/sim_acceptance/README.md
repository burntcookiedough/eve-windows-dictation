# Simulated Windows acceptance

This lane installs a verified Eve bundle on disposable GitHub-hosted Windows
runners using a read-only token. Manual dispatch verifies the retained lifecycle
artifact, including provenance, phase status, manifest and staged files.

## Hosted CPU

`simulated-acceptance.yml` offers a one-clip disposable desktop smoke and a
four-job matrix. Same-repository pull requests targeting trunk run the smoke
when this workflow or its harness changes. Apply the sim-full label once the
smoke passes to run the full matrix. Keep the lane off the required checks.

Pull request runs download the three published `v0.9.0-beta.4` assets. They
use the installer upgrade-baseline pins to verify the tag commit, release ID,
asset metadata, and SHA-256 of `SHA256SUMS.txt` and both binaries before
installation. The verified payload archive supplies
the manifest used to check installed files. All candidates must report settled
paste readiness and insert on the first attempt in both smoke and full runs.

For a new candidate, dispatch `installer-lifecycle-ci.yml` on `trunk` with
`expected_commit` set to the full trunk commit and `retain_candidate=true`.
After that run succeeds, use its retained artifact to dispatch the full matrix
on `trunk` from Windows PowerShell.

```powershell
@{
  candidate_run_id = '<successful lifecycle run ID>'
  artifact_id = '<ID of eve-v0.9.0-beta.5-unsigned-candidate-qa-RUN_ID>'
  candidate_commit = '<40-character commit SHA from the lifecycle run>'
  manifest_sha256 = '<SHA-256 of eve-v0.9.0-beta.5-artifact-manifest.json>'
  smoke_only = $false
} | ConvertTo-Json -Compress | gh workflow run simulated-acceptance.yml --ref trunk --json
```

Each CPU job uses `small` and an isolated candidate profile
and Hugging Face cache. The launch includes Chromium's fake audio capture
flags and a non-looping file. Eve opens its normal audio worklet with packaged
media processing enabled. The noise mix SNR applies at the WAV input.

The desktop fixture observes two delivered F9 or F10 key-downs and actual
text editing in the same editor and monotonic clock. The second key is the
stop. The fixture observes the clipboard after the paste restore window.
Scored trials enable `paste_keep_clipboard` (and set `autoPaste: true`,
`restoreClipboardAfterPaste: true`, `autoCopy: false` for the pinned `v0.9.0-beta.2`
smoke build), because the candidate retains the dictated text on the clipboard when
copy-on-paste is enabled. An isolated native Ctrl+V control checks the runner/editor path.
Evidence retains counts, timings, hashes and scores. Performance marks use
Eve's main clock for stop-to-final and for paste helper diagnostics. The
completed trace's allowlisted `paste_pre_dispatch_reason` is retained when the
candidate provides it. Warm-up evidence also records the time from app
readiness to the first hotkey and counts foreground helper startup failures.
The hosted artifact includes `paste-helper-startup.log` when helper startup
records are available. It contains allowlisted Eve log lines with helper
channels, elapsed times, and fixed failure codes for the warm-up launches.
For the GPU latency estimate the scorer adds the largest observed close/quiet
stop-to-insert minus main stop-to-final interval per mode. This subtraction
uses durations and includes hotkey delivery and observer timing. Full GPU
editor latency remains open.

The warm-up exercises actual desktop focus, global hotkeys, fake microphone,
model output, History and Win32 paste. A warm-up fixture error fails the run.
Standalone replay uses a different audio and finalization path, so its timings
are diagnostic and leave the frozen stop-to-editor rows open.

One corpus job populates the archive cache before the matrix starts. The
cache key includes the SHA-256 of `sources.json` and the smoke/full mode.
Every matrix job rechecks each source archive digest before use and keeps
extracted audio and generated WAVs in its own runner scratch directory.

The first observed final is scored. Insertion, clipboard restoration and
History are checked independently. Confirmed empty output counts as all
deletions. The table reports scored and attempted totals and keeps a limit open
when missing observations could change the verdict. Percentiles use nearest
rank with the sample count beside each estimate. GPU timing proxies and Long
transcript heuristics appear below the frozen gate table.

RSS uses the owned app tree's working set, including the verified managed
server PID. Sampling targets one second, permits at most 2.5 seconds between
samples and validates each window boundary within two seconds. Sampler errors
leave coverage unverified. `resources.long_rss_window` records the Long window's
`duration_s`, `sampled_s`, `stop_elapsed_s`, `start_gap_s`, `end_gap_s`, and
`max_gap_s`, which the scorer validates alongside `long_rss_window_covered` after
synchronous scoring runs outside the sampling window. Idle CPU uses
same-process-set interval deltas across two minutes. Cancellation records the
quit request and app exit path.

`resources.long_rss_breakdown` records the Long working-set peak and the
minute-5 and minute-30 readings in bytes for the managed server subtree and
the rest of the app tree, with the same measurements for each sampled PID.
Group peaks use simultaneous readings and include finalization. The minute-5
and minute-30 readings use the median over the trailing 60-second window ending
at minute 5 and at the observed stop, respectively, so transient per-chunk
decode spikes do not skew growth while peaks keep the true maximum. Endpoint
readings follow the coverage requirements of the combined growth metric. A
process absent throughout an endpoint window has a null reading. The numeric
`instance_id` uniquely
identifies a process lifetime within that Long observation even when a PID
is reused. The sampler verifies the managed server's process lifetime for
each sample. Replay records its owned tree in the server group.

## Local headless sentence-pair gate

Run this manual check for #289 on a candidate server checkout. Use a full
manifest from `prepare_corpus.py --root <corpus-dir>`. Replay joins the same
14–25 s LibriSpeech pairs from the close-quiet and far-moderate review sets.
This check uses its own evidence file and leaves the frozen trial matrix and
limits unchanged.

Prepare the candidate server with
`uv sync --python 3.11 --extra whisper --group dev --frozen`. In a fresh
PowerShell session, start its `server/src/main.py` with the dev venv from an
external scratch directory. Set `MURMUR_HOST=127.0.0.1`, `MURMUR_PORT=0`,
`MURMUR_WHISPER_DEVICE=cpu`, `MURMUR_WHISPER_MODEL=small` and
`MURMUR_INCREMENTAL_COMMIT=true`. Point `HF_HOME`, `HF_HUB_CACHE`,
`MURMUR_SETTINGS_FILE` and `MURMUR_PID_FILE` at scratch paths.

Once the model is ready, read the loopback port from the scratch PID file.
From the harness checkout, use Python with `requirements.txt` installed.

```powershell
python scripts/sim_acceptance/replay.py --sentence-pairs <port> `
  --manifest '<corpus-manifest>' --output '<scratch-dir>/sentence-pairs.json'
```

The command exits nonzero when it flags a missing or repeated sentence or a
replay fails. Duplicate detection is heuristic. A near-repeat with one
substituted word can pass. The JSON contains counts and pair IDs without
transcript text. Stop the development server when finished.

## Local headless CUDA

Use Windows PowerShell and a detached clean worktree at the candidate SHA.
Prepare the server with `uv sync --python 3.11 --extra whisper --group dev --frozen`
in that worktree. The harness also needs the pinned packages in
`scripts/sim_acceptance/requirements.txt`. Use an explicit external scratch
directory for the corpus, cache, model, PID file, settings, logs and output.
Never route this command through the packaged Eve app.

From the harness checkout, run
`python scripts/sim_acceptance/prepare_corpus.py --root <corpus-dir> --config gpu-close-quiet`.
Use the installed CUDA Toolkit through the dev environment. Pass the same four
verified pins as the hosted dispatch and offline scorer. Replay checks the clean
checkout, launches its server with the prepared venv, and publishes evidence only
after the owned process completes the observations. It uses a loopback ephemeral
port, an isolated PID and settings file, and an `hf` cache beside the output.

```powershell
python scripts/sim_acceptance/replay.py --source '<candidate-worktree>' `
  --manifest '<corpus-manifest>' --output '<scratch-dir>/gpu-evidence.json' `
  --candidate '<lifecycle run ID>' '<artifact ID>' '<commit SHA>' '<manifest SHA-256>'
```

For the original retained candidate's manually started server, supply
`--pid-file '<scratch-pid-file>'` without `--candidate`. Start its
`server/src/main.py` directly from the checkout using the dev venv, localhost,
and `MURMUR_PORT=0`. Set `HF_HOME`, `HF_HUB_CACHE`, `MURMUR_SETTINGS_FILE`
and `MURMUR_PID_FILE` to isolated paths, and set `MURMUR_PERF_TRACE=1`,
`MURMUR_WHISPER_MODEL=large-v3-turbo` and `MURMUR_WHISPER_DEVICE=cuda`.
Clear `MURMUR_GPU_RUNTIME_DIR` and `MURMUR_GPU_PACK_ID` in that shell.

## Offline scoring

Use `score.py --output <report.md> <cpu/gpu evidence files>` to render the
frozen gate table. For beta.4 PR evidence, use
`--published-checksums-candidate <tag> <commit> <checksums-sha256>`. Published
`v0.9.0-beta.3` remains the default for historical evidence. For other
manifest-based releases, use `--published-candidate <tag> <commit> <manifest-sha256>`.
For a retained candidate, pass the same four pins you supplied to the hosted
dispatch. Every evidence file must match the full tuple.

```powershell
python scripts/sim_acceptance/score.py --output acceptance.md `
  --candidate '<lifecycle run ID>' '<artifact ID>' '<commit SHA>' '<manifest SHA-256>' `
  .\far-quiet\evidence.json .\far-moderate\evidence.json `
  .\close-moderate\evidence.json .\close-quiet\evidence.json
```

Include `gpu-evidence.json` as another input if you ran the local CUDA replay
with those pins.

Exit codes are 0 for all rows passed, 1 for at least one failure and 2 for
open rows with no observed failure. To verify G2 for a retained candidate,
supply `--lifecycle-run`, `--history-run`, `--history-evidence` pointing to
the original History artifact ZIP, and `--history-metadata` pointing to the
GitHub artifact API response. The scorer checks the ZIP digest and run linkage.
The main evidence JSON contains sanitized observations. Keep audio, full references
and hypotheses, History databases, model caches and raw diagnostics in scratch.

## Supplemental entity audit

The opt-in `--entity-audit` replay output applies Whisper's English
normalizer to both reference and output for WER and exact entity alignment.
The full hosted matrix also collects this audit. Its uploaded sidecar holds
scores, hashes, clip IDs and reference entity indexes. Compare any raw model
spans in scratch. The entity gate reuses this Whisper English normalizer against ≥ 85% and
discloses the literal score; WER retains the frozen normalization. Review rare-name
spelling variants separately before calculating the supplementary
genuine-error-only score.

## Coverage limits

The simulation cannot establish real microphone acoustics, drivers, hardware
unplug, human hotkey timing, accent coverage, actual third-party application
paste, or installed GPU pack behavior. The current hosted harness covers model
download interruption via managed server termination. A physical network
interruption and trusted certificate path across Wi-Fi recovery, corrupt model
and GPU pack fixtures, and physical USB microphone recovery require their own
observations. Each such row remains open until evidence is recorded.

See [corpora and attribution](CORPORA.md) and the
[frozen plan](../../docs/architecture/eve-beta1-release-plan.md).
