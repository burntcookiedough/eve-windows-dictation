## Summary

<!-- Explain the problem and what changed in 2–4 plain-English bullets using the repo's domain terms. -->

## Linked Issue

<!-- Use `Closes #123` when fully resolved so GitHub closes the issue on merge, or `Refs #123` for partial work. -->

## Risk & Tier

- **Tier:** `A` (data loss / security / lifecycle / release) | `B` (feature / fix) | `C` (docs / tests / CI)
- **Blast radius:** <!-- Affected workflows, users, and modules -->
- **Upgrade / rollback impact:** <!-- Safe to revert? Preserves user settings, History, profiles, and runtime assets? -->

## Verification

- **Commands & results:** <!-- Exact commands run locally + pass/fail counts -->
- **Mutation check:** <!-- Confirm the new/updated behavioral test fails when the fix is broken -->
- **Not run locally (CI-owned):** <!-- e.g., Electron rendered fixtures, Windows installers -->

## Docs & Housekeeping

- [ ] Updated affected docs and area guides (or `N/A — no behavior, command, or layout change`)
- [ ] No stale docs, dead code, scratch files, or stray artifacts left behind

## Checklist

- [ ] Diff and evidence contain no private audio, transcripts, clipboard data, tokens, or unredacted user paths
- [ ] Versions and lockfiles are unchanged unless explicitly authorized
- [ ] `git diff --check` passed and CodeRabbit findings are addressed
