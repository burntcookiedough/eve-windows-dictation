# GEMINI.md: working on Eve with Gemini / Antigravity

Read [AGENTS.md](AGENTS.md) first. It is the source of truth; this file adds rules learned from real reviews. You usually work for an orchestrator that assigns one bounded task and reviews your PR independently. Your PR is reviewed by an independent model and CodeRabbit before merge.

Pick your role skill:
- implementation or fix: [.agent/skills/eve-implement/SKILL.md](.agent/skills/eve-implement/SKILL.md)
- review or diagnosis: [.agent/skills/eve-review/SKILL.md](.agent/skills/eve-review/SKILL.md)

## Never

- Launch Eve, Electron, Electron test fixtures or installers. That includes the full `bun test`, any `*-rendered*.test.mjs`, `bun run test:history`, and any `package.json` script that starts Electron. Check the script before running it.
- Push to `trunk`, tag, create or edit releases, or change versions or locks.
- Read or log private audio, transcripts, clipboard text, settings or History contents, tokens or user paths.
- Put shell variables (`$x`, `$(...)`) in mutating `gh api` calls. A repo hook blocks them, so use literal values.

## Always

- Do exactly the assigned task. If you notice something else worth doing, list it in your reply and leave the code alone. Don't change unrelated behavior.
- In `app/`, run `bun install --frozen-lockfile` before testing. Then run only focused files: `bun test tests/<file>.test.ts`.
- If you touch `app/src/main/index.ts`, also run every test file that loads it: `grep -rln "index.ts" app/tests`.
- Merge `origin/trunk` into your branch to resolve conflicts. Never force-push.
- Finish with typecheck, build, `python scripts/version.py check` and `git diff --check`.
- Use the repo PR template, `Closes #N` only when fully done, and the commit line `Co-Authored-By: Gemini 4 Hydrogen via Antigravity <noreply@google.com>`.
- Reply briefly: PR URL, head SHA, tests run with counts, and what is still unverified. State facts you checked, not guesses.
