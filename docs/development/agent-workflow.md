# Agent workflow

Use a focused branch and a concise local task contract. Inspect the relevant code,
docs, and release controls before editing. Keep local task contracts, logs, screenshots, and
handoffs out of public diffs and free of private data.

## Parallel agents

- Use one branch and one dedicated worktree per task. Never share a worktree with
  another agent. Fetch `origin` and start a `<type>/<topic>` branch from fresh
  `origin/trunk`.
- Rebase onto fresh `origin/trunk` before opening a PR. Keep each PR focused on
  one purpose.
- Assign one owner at a time to each high-conflict file.
  - `server/src/transcription/processor.py`
  - `server/src/websocket/handler.py`
  - `app/src/main/index.ts`
  - `.github/workflows/ci.yml`
- Merge only with all required checks green on the exact PR head, a clean review,
  and all conversations resolved. The required checks are `Trunk Integration Target`,
  `Version Consistency`, `App Test And Build`, and `Server Tests`.
- The Claude Code guard is a speed bump for accidental commands. It can miss
  commands after shell reserved words such as `then`. Repository permissions
  and branch protection enforce access, and protected operations require owner
  approval. The guard checks the configured destination for implicit pushes
  and allows them if both push and upstream resolution fail, subject to its
  other checks.

## Release operations

The Claude Code guard allows the following commands for owner-authorized release
work. `<tag>` must use `vMAJOR.MINOR.PATCH`, optionally followed by `-alpha.N`,
`-beta.N`, or `-rc.N`, with digits in every numeric component.

- `git tag -a <tag> <40-hex-commit> -m <message>` creates an annotated tag. The
  `-m <message>` pair may also precede the commit SHA.
- `git push origin refs/tags/<tag>` pushes one full tag ref. The local tag must
  be annotated. `push.followTags` and `remote.origin.mirror` must be unset or
  false, `remote.origin.push` must be unset, and no command in the chain may
  set a `GIT_*` variable. Force, deletion, wildcard, short-name, and mixed
  branch/tag pushes remain blocked. Push a branch named like a tag by its
  `refs/heads/` name.
- `gh release create <tag> ... --draft` (or the `gh release new` alias)
  creates a draft release. A later `--draft=false` or any other draft variant
  blocks the command.
- `gh release upload <tag> <files...>` adds assets without `--clobber`.

These commands must use literal words: no variables, command substitution,
splatting, unquoted globs, or `cmd /c` wrappers. Quote arguments that contain
spaces or backslashes. The guard blocks other tag mutations and direct GitHub
release publishing, editing, release deletion, and asset deletion or
replacement. Publish approved drafts through the protected `release.yml`
workflow.

## Final integration

Stacked feature branches may use incremental pull requests for review, but the
final integration pull request must target `trunk`. A green check on a pull
request targeting another feature branch does not prove that the complete
reviewed stack will land on `trunk`; do not treat that pull request as the
integration merge. Confirm the `Trunk Integration Target` check passes on the
final pull request before merging, and keep that check required in `trunk`
branch protection.

Before handoff, inspect the complete diff, run `git diff --check`, and run the
smallest relevant Windows PowerShell validation. Release-critical work also requires
the applicable Gate plan/runbook and independent artifact/lifecycle verification.

Stop rather than guessing when scope, privacy, compatibility, or publication authority
is unclear. The agent that implements a change does not own merge or publication
approval.
