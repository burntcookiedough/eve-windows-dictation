# GEMINI.md: working on Eve with Gemini / Antigravity

Read [AGENTS.md](AGENTS.md) first. It is the source of truth; this file adds rules learned from real reviews. You usually work for an orchestrator that assigns one bounded task, and your PR is reviewed by an independent model and CodeRabbit before merge.

Pick your role skill (copies are also installed in `~/.gemini/config/skills/`):
- implementation or fix: [.agent/skills/eve-implement/SKILL.md](.agent/skills/eve-implement/SKILL.md)
- review or diagnosis: [.agent/skills/eve-review/SKILL.md](.agent/skills/eve-review/SKILL.md)

## Never

- Launch Eve, Electron, Electron test fixtures or installers (do not set `EVE_ALLOW_LOCAL_ELECTRON=1` locally). Local full `bun test` is now safe: every Electron test and `bun run test:history` routes through `app/tests/support/launch-electron.mjs` and skips unless `CI=true` or `EVE_ALLOW_LOCAL_ELECTRON=1`. CI runs the full Electron suites.
- Push to `trunk`, tag, create or edit releases, or change versions or locks.
- Read or log private audio, transcripts, clipboard text, settings or History contents, tokens or user paths.
- Put shell variables (`$x`, `$(...)`) in mutating `gh api` calls. A repo hook blocks them, so use literal values.

## Checks: run tooling in PowerShell, as AGENTS.md requires

- **App.**
  - Run `Set-Location app; bun install --frozen-lockfile`, then focused tests (`bun test tests/<file>.test.ts`) or full `bun test` (Electron suites skip locally unless `EVE_ALLOW_LOCAL_ELECTRON=1`).
  - If you touch `app/src/main/index.ts` or `App.svelte`, also run the tests that load them, and update their stubs:
    `Get-ChildItem tests -File | Select-String -List -Pattern 'index\.ts|App\.svelte' | Where-Object Path -notmatch 'rendered'`
  - Then run `bun run typecheck` and `bun run build`.
- **Server.** Run `Set-Location server; uv sync --extra whisper --group dev --frozen; uv run pytest tests/<file>.py`, the full `uv run pytest` if you changed `server/src`, and update `docs/protocol.md` if you change the app↔server protocol.
- **Always:** `python scripts/version.py check` and `git diff --check`.

## Implementation tasks only

- Do exactly the assigned task. If you notice something else worth doing, list it in your reply and leave the code alone.
- Merge `origin/trunk` into your branch to resolve conflicts. Never force-push.
- Use the repo PR template, `Closes #N` only when fully done, and the commit line `Co-Authored-By: Gemini 4 Hydrogen via Antigravity <noreply@google.com>`.

## Reply

Keep it brief: PR URL and head SHA if you made changes, tests run with counts, and what is still unverified. State facts you checked, not guesses.
