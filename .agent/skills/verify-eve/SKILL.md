---
name: verify-eve
description: Use when verifying changes or collecting merge/release evidence in Eve (Windows dictation app). Maps change areas to local-safe PowerShell checks, public-corpus replay, and SHA-pinned hosted Windows CI evidence.
---

# Verifying Eve

Follow [AGENTS.md](../../../AGENTS.md#windows-safety) and keep all verification local-safe.

## 1. Hard Windows Safety & Privacy Rules

- Run `bun`, `uv`, Python tests, builds, and scripts **only** from Windows PowerShell (never WSL `.venv` or `node_modules`).
- **Never** launch Eve, Electron, Electron rendered-fixture tests (`*-rendered*.test.mjs`), `bun run test:history`, or installers locally, and **never** send real keystrokes. Leave `CI=true` and `EVE_ALLOW_LOCAL_ELECTRON=1` unset locally.
- **Never** read, log, or commit private audio, transcripts, clipboard text, settings or History contents, tokens, or unredacted user paths.
- Keep versions and lockfiles unchanged unless explicitly authorized.

## 2. Change Area → Local-Safe PowerShell Commands

Run the root baseline checks on every change, plus the matching area checks:

| Changed Area | Working Dir | Local-Safe PowerShell Commands |
| --- | --- | --- |
| **All changes (baseline)** | Repo root | `python scripts/version.py check`<br>`python scripts/check_file_sizes.py`<br>`git diff --check` |
| **`app/`** (Electron, Svelte, shared contracts) | `app/` | Fresh checkout: `bun install --frozen-lockfile`<br>Focused test: `bun test tests/<file>.test.ts`<br>Static checks: `bun run typecheck`; `bun run build` |
| **`app/src/main/index.ts` or `App.svelte`** | `app/` | Find affected non-rendered tests:<br>`Get-ChildItem tests -File \| Select-String -List -Pattern 'index\.ts\|App\.svelte\|main-source\|recording-shell' \| Where-Object Path -NotMatch 'rendered'`<br>Update stubs if needed and run each matching `bun test tests/<file>`. |
| **`server/`** (FastAPI, WebSockets, transcription) | `server/` | Prepare env: `uv sync --python 3.11 --extra whisper --group dev --frozen`<br>Focused test: `uv run --no-sync pytest tests/<test_file>.py`<br>Full suite & lint: `uv run --no-sync pytest`; `uv run --no-sync ruff check` |
| **`scripts/`** (packaging, sim_acceptance, hooks) | Repo root | Sim-acceptance unit tests:<br>`uv run --no-project --python 3.11 --with-requirements scripts/sim_acceptance/requirements.txt python -m unittest discover -s scripts/sim_acceptance -p "test_*.py"`<br>Hook guard tests: `node --test scripts/hooks/claude-guard.test.mjs`<br>Retained History unit check (requires `server/` env):<br>`uv run --project server pytest server/tests/test_retained_history_ci.py::test_real_retained_sentinel_initializer_and_verifier` |
| **`docs/` or `.agent/`** (guides, skills, protocol) | Repo root | `python scripts/version.py check`; `git diff --check`; verify referenced paths and commands match the area guides. |

## 3. Public-Corpus Replay (`scripts/sim_acceptance/`)

Use only public-corpus (`prepare_corpus.py --root <corpus-dir>`) or synthetic audio with an isolated scratch directory (`HF_HOME`, `HF_HUB_CACHE`, `MURMUR_SETTINGS_FILE`, and `MURMUR_PID_FILE` in scratch; loopback `127.0.0.1` with `MURMUR_PORT=0`). Never route replay through the packaged Eve app. See [scripts/sim_acceptance/README.md](../../../scripts/sim_acceptance/README.md) for full setup details.

- **Headless sentence-pair gate (CPU)** against a scratch loopback server:
  ```powershell
  python scripts/sim_acceptance/replay.py --sentence-pairs <port> `
    --manifest '<corpus-manifest>' --output '<scratch-dir>/sentence-pairs.json'
  ```
- **Headless CUDA replay** from a detached clean worktree at the candidate SHA:
  ```powershell
  python scripts/sim_acceptance/prepare_corpus.py --root <corpus-dir> --config gpu-close-quiet
  python scripts/sim_acceptance/replay.py --source '<candidate-worktree>' `
    --manifest '<corpus-manifest>' --output '<scratch-dir>/gpu-evidence.json' `
    --candidate '<lifecycle run ID>' '<artifact ID>' '<commit SHA>' '<manifest SHA-256>'
  ```
- **Offline scoring:**
  ```powershell
  python scripts/sim_acceptance/score.py --output acceptance.md `
    --candidate '<lifecycle run ID>' '<artifact ID>' '<commit SHA>' '<manifest SHA-256>' `
    <evidence.json ...>
  ```

## 4. Hosted Windows CI Evidence (SHA-Pinned)

Hosted Windows CI owns Electron rendered fixtures, `bun run test:history`, installer lifecycle, retained History, and the full `simulated-acceptance.yml` matrix.

- Always tie CI evidence to the **exact 40-character head SHA** (`git rev-parse HEAD`). Never reuse CI results from an earlier commit.
- Check PR/commit runs after pushing:
  ```powershell
  $sha = git rev-parse HEAD
  gh pr checks <N>
  gh run list --commit $sha
  ```
- Required PR workflow (`ci.yml`) jobs: `version-consistency`, `app-build` (runs `bun test`, `claude-guard.test.mjs`, `bun run test:history`, `typecheck`, `build`), `server-tests`, and `sim-acceptance-tests`.
- In your PR body and final report, record exact commands run with pass/fail counts, the verified head SHA, and list CI-owned checks explicitly under **Not run locally (CI-owned)**.
