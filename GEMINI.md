# GEMINI.md: working on Eve with Gemini / Antigravity

Read [AGENTS.md](AGENTS.md) first. It is the source of truth; this file adds rules learned from real reviews. You usually work for an orchestrator that assigns one bounded task, and your PR is reviewed by an independent model and CodeRabbit before merge.

Pick your role skill (copies are also installed in `~/.gemini/config/skills/`):
- implementation or fix: [.agent/skills/eve-implement/SKILL.md](.agent/skills/eve-implement/SKILL.md)
- review or diagnosis: [.agent/skills/eve-review/SKILL.md](.agent/skills/eve-review/SKILL.md)
- verification or CI evidence: [.agent/skills/verify-eve/SKILL.md](.agent/skills/verify-eve/SKILL.md)

## Never

- Push to `trunk`, tag, create or edit releases, or change versions or locks.
- Read or log private audio, transcripts, clipboard text, settings or History contents, tokens or user paths.
- Put shell variables (`$x`, `$(...)`) in mutating `gh api` calls. A repo hook blocks them, so use literal values.

## Checks

- Follow the root [Windows safety rules](AGENTS.md#windows-safety). Run focused local checks in PowerShell and use hosted Windows CI for desktop coverage.
- Use the verification commands in the [app](app/AGENTS.md#how-to-verify), [server](server/AGENTS.md#how-to-verify), or [scripts](scripts/AGENTS.md#how-to-verify) guide.
- When changing `app/src/main/index.ts` or `App.svelte`, update the importing tests' stubs and run the relevant local-safe tests. From `app/`, find candidates with `Get-ChildItem tests -File | Select-String -List -Pattern 'index\.ts|App\.svelte|main-source|recording-shell' | Where-Object Path -NotMatch 'rendered'`.
- From the root, run `python scripts/version.py check` and `git diff --check`.

## Implementation tasks only

- Do exactly the assigned task. If you notice something else worth doing, list it in your reply and leave the code alone.
- Merge `origin/trunk` into your branch to resolve conflicts. Never force-push.
- Use the repo PR template, `Closes #N` only when fully done, and the commit line `Co-Authored-By: Gemini 4 Hydrogen via Antigravity <noreply@google.com>`.

## Reply

Keep it brief: PR URL and head SHA if you made changes, tests run with counts, and what is still unverified. State facts you checked, not guesses.
