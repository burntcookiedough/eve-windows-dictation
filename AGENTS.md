# AGENTS.md

Eve is a Windows dictation app. Read the area guide before changing its code.

- [App](app/AGENTS.md) covers Electron, Svelte, and Bun.
- [Server](server/AGENTS.md) covers FastAPI, WebSockets, and transcription.
- [Scripts](scripts/AGENTS.md) covers validation, packaging, and release tooling.

## Windows safety

- Run `bun`, `uv`, Python tests, dependency changes, builds, and packaging only
  from Windows PowerShell. Never create Linux/WSL `.venv` or `node_modules`.
- Use the current clone path; do not copy environments or depend on user paths.
- Run focused test files while you work, then the full area suite before you push (`Set-Location app; bun test` is safe locally: Electron-backed tests skip themselves; `Set-Location server; uv run pytest`). Check script and fixture entry points before running them.
- Never launch Eve, Electron (including test fixtures), or installers locally, and never send real keystrokes. Keep `bun run test:history`, Electron-backed tests and rendered fixtures on hosted Windows CI. Leave `CI=true` and `EVE_ALLOW_LOCAL_ELECTRON=1` off for local runs.
- Use mocked desktop APIs in local tests. A development server on localhost with public-corpus or synthetic audio is permitted.
- Use `uv sync --python 3.11 --no-dev --extra release --frozen` for release-runtime
  preparation. The release extra is the only shipped model-runtime closure; future
  model families require a separately reviewed adapter and dependency closure.

## Product and privacy boundaries

- Packaged processing is local; development may connect to a separately started localhost server.
- Never commit or inspect private audio, transcripts, clipboard data, tokens,
  personal profiles, caches, or unredacted user paths.
- Preserve frozen Eve identity and Murmur compatibility: appId, NSIS GUID,
  profiles, environment names, install chain, runtime, and cache
  behavior. Do not rename internal Murmur identifiers without an approved migration.
- Until Eve has external users (owner decision, 2026-11-25), the internal
  app↔server protocol may change without backward compatibility, because both
  ship in one installer. Update `docs/protocol.md` instead of adding shims for
  older builds. Upgrades from published builds must still keep settings,
  History, profiles, and the GPU pack.

## Release boundaries

- `nsis-web` is the supported installer. Do not alter released assets or hashes.
- Packaging, signing, installer, runtime, identity, and release work require the
  applicable release plan and explicit authorization. Do not tag, upload, or publish
  without it.
- Keep versions and locks unchanged unless the task explicitly authorizes them;
  verify with `python scripts/version.py check` and pass the exact candidate tag when
  preparing a release.

## Workflow

- Keep changes focused; preserve existing user changes and do not rewrite history.
- Run the full area suite and review `git diff --check` before pushing. Hosted CI also runs the Electron-backed and installer checks.
- Set up [local hooks](.github/CONTRIBUTING.md#local-hooks) in a new clone.
- Gemini/Antigravity agents: also read [GEMINI.md](GEMINI.md) and its role skills in `.agent/skills/`.
- Verification: follow [.agent/skills/verify-eve/SKILL.md](.agent/skills/verify-eve/SKILL.md) to map changed areas to local-safe PowerShell checks, public-corpus replay, and SHA-pinned hosted Windows CI evidence.
- Follow the [parallel agent workflow](docs/development/agent-workflow.md#parallel-agents) when working alongside other agents.
- Extended collaboration and validation guidance: [agent workflow](docs/development/agent-workflow.md).

## Commit attribution

- Use the documented attribution byline for the active agent and never invent or impersonate an identity.
