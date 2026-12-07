# Agent workflow

Use a focused branch and a concise local task contract. Inspect the relevant code,
docs, [review pitfalls](review-pitfalls.md), and release controls before editing. Keep local task contracts, logs, screenshots, and
handoffs out of public diffs and free of private data.

## Parallel agents

- Use one branch and one dedicated worktree per task. Never share a worktree with
  another agent. Fetch `origin` and start a `<type>/<topic>` branch from fresh
  `origin/trunk`.
- Rebase onto fresh `origin/trunk` before opening a PR. Keep each PR focused on
  one purpose.
- Assign one owner at a time to each high-conflict file (`server/src/transcription/processor.py`, `server/src/websocket/handler.py`, `app/src/main/index.ts`, `.github/workflows/ci.yml`).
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
  `-m <message>` pair may also precede the commit SHA, and the SHA must name a
  commit.
- `git push origin refs/tags/<tag>` pushes one full tag ref. The local tag must
  already exist and be annotated, so create it in an earlier command.
  `push.followTags` and `remote.origin.mirror` must be unset or false, and
  `remote.origin.push` must be unset. The push must not follow a `git config`
  or `git remote` write in the same command. Force, deletion, wildcard,
  short-name, and mixed branch/tag pushes remain blocked. Push a branch named
  like a tag by its `refs/heads/` name.
- `gh release create <tag> --draft --verify-tag --target <40-hex-commit> ...`
  (or the `gh release new` alias) creates a draft release for a tag that already
  exists on GitHub. `release.yml` requires `--target` to be the commit the tag
  points to: without it the draft targets the default branch, and the
  `verify-draft` and publish checks reject it. The guard allows `--target` only
  with a 40-hex commit. `-d` works as `--draft`. A later `--draft=false`,
  `--verify-tag=false`, combined short flags such as `-dp`, or other variants
  block the command.
- `gh release upload <tag> <files...>` adds assets without `--clobber`, only
  when `gh release view <tag> --json isDraft` reports a draft. Any `gh` error
  blocks the upload.
- `gh release edit <tag> --notes-file <file>` (or `-F <file>`) replaces only the
  description of a draft or published release, for example to correct release
  notes. `gh release edit` selects by tag, so first confirm that exactly one
  release (draft or published) exists for that tag
  (`gh api "repos/{owner}/{repo}/releases" --paginate --jq '.[] | select(.tag_name=="<tag>") | .id'`);
  if more than one exists, stop and ask the owner to delete the stale draft in
  the GitHub UI. Any other option, such as `--draft`, `--prerelease`, `--latest`,
  `--tag`, `--target`, `--title` or `--notes`, blocks the command, as does
  reading notes from standard input (`-`).

Until `v1.0.0` ships, betas publish as the latest GitHub release (owner decision,
2026-12-04). Create the beta draft without `--prerelease` and dispatch `release.yml`
with `publish_prerelease=false`. The app still treats a hyphenated tag as a
pre-release, so stable installs never see beta update notices. After `v1.0.0`,
publish betas as prereleases again: stable installs read only the latest release,
so a beta marked latest would hide a newer stable update from them.

Release commands always target the current checkout: `--repo`, `-R`, and
`GH_REPO` are blocked, and Git release commands take no `-C`, `--git-dir`, or
`--work-tree`. They must also run without an earlier directory or branch change,
or an environment variable assignment, in the same command, and not after a Git
config, remote, or `gh repo set-default` change in the same command.
Arguments must be literal words: no variables, command substitution, splatting,
unquoted globs, or `cmd /c` wrappers. Backslashes, backticks, and curly quotes
are blocked even inside quotes, so write paths with forward slashes. Quote
arguments that contain spaces.

The guard blocks other tag mutations, direct GitHub release publishing and
editing, release deletion, asset deletion or replacement, `gh alias set`, and
Git aliases set through `-c` or `git config`. It also blocks mutating `gh api`
calls to `releases`, `git/refs`, or `git/tags` paths, and GraphQL mutations
that create, update, or delete refs or releases. A mutating call whose method,
path, or query comes from a variable or file is also blocked. Other mutations,
such as issue comments and `resolveReviewThread`, stay allowed. Publish approved drafts through the protected
`release.yml` workflow.

## Final integration

Stacked feature branches may use incremental pull requests for review, but the
final integration pull request must target `trunk`. A green check on a pull
request targeting another feature branch does not prove that the complete
reviewed stack will land on `trunk`; do not treat that pull request as the
integration merge. Confirm the `Trunk Integration Target` check passes on the
final pull request before merging, and keep that check required in `trunk`
branch protection.

Before handoff, inspect the complete diff, run `git diff --check`, and run the full area suite plus focused
local checks in Windows PowerShell under the root [Windows safety rules](../../AGENTS.md#windows-safety).
Hosted Windows CI owns desktop coverage. Release-critical work also requires the
applicable Gate plan/runbook and independent artifact/lifecycle verification.

Stop rather than guessing when scope, privacy, compatibility, or publication authority
is unclear. The agent that implements a change does not own merge or publication
approval.
