# Privacy boundaries

The default packaged configuration performs speech recognition on the user's machine. Microphone audio travels from the Electron renderer through the main process to the packaged Python service over a WebSocket on that machine. Final transcripts and derived History/Insights data are stored locally.

## Network access

Network access is still required in these cases:

- the NSIS web installer downloads the application payload from GitHub Releases;
- an engine downloads its model files from Hugging Face on first launch, and again when you pick a model that is not cached yet;
- a user explicitly installs optional NVIDIA GPU support from Eve's versioned GitHub Release assets;
- on launch (at most once per day, unless disabled under Settings → App → Advanced), Eve makes a single anonymous `GET` request with a generic `User-Agent` and no identifiers or telemetry to the GitHub Releases API for `burntcookiedough/eve-windows-dictation` to check if a newer release exists (GitHub sees your IP address and that Eve is running; notify-only, never downloads or installs updates automatically);
- a developer runs a separately started localhost speech service during development.

Packaged Eve keeps speech processing on its bundled local service. The release check and optional GPU download send no audio, transcripts, identifiers, or telemetry. Eve does not expose a configurable external-server endpoint.

## Local data

Current Eve builds use a separate Electron profile, normally `%APPDATA%\Eve` on Windows. It contains app settings (`settings.json`), internal app state (`internal.json`), persisted server settings (`server-settings.json`), a list of speech models Eve downloaded (`downloaded-models.json`), Electron session and cache files, and the SQLite transcription History/Insights database (`history.db`, plus its `-wal` and `-shm` files). History is kept forever by default unless you opt into a 90-day, 30-day, or 7-day retention window, which runs automatic cleanup at most once every 20 hours and deletes entries older than the selected window (advancing up to 48 hours per automatic pass and pausing for re-confirmation after 3 consecutive catch-up runs or if its checkpoint is missing, with SQLite `secure_delete` enabled and WAL checkpointing on retention cleanup) and updates derived Insights rollups to match. For a single sequence of consecutive catch-up passes after a large clock jump or offline gap, pausing after 3 runs bounds deletion to at most 6 days of the oldest retained entries before asking for confirmation (smaller drifts under 48 hours per pass are not bounded by this pause). By default Eve does not write app or server log files to disk; logs stay in memory or console output only unless you turn on **Save diagnostic logs** (see below), and temporary long-dictation audio spools are deleted when the session ends.

Optional NVIDIA GPU support files normally live under `%LOCALAPPDATA%\Eve\gpu-packs` (falling back to `%APPDATA%\Eve\gpu-packs` if `LOCALAPPDATA` is unset), separately from the profile's speech data. Speech model files use the shared Hugging Face cache: `%USERPROFILE%\.cache\huggingface\hub` by default, or `HF_HUB_CACHE`, `HUGGINGFACE_HUB_CACHE`, or `%HF_HOME%\hub` when set. **Settings → Engine → Advanced → remove downloaded models** asks for confirmation, then deletes only the model folders Eve downloaded itself: folders that did not exist before Eve's download and have not been recreated since. It keeps the model in use, models that were already in the cache, and everything else in the shared cache. Other tools may also use a model folder Eve created; after removal they download it again. Models downloaded before this control existed are not on Eve's list, so remove those manually (step 4 below).

The historical Murmur v0.6.3 release uses its own profile, normally `%APPDATA%\murmur`. Eve does not import that profile's History, settings, hotwords, browser storage, credentials, or external-server configuration. Naming changes do not authorize moving or deleting legacy data. Shared third-party model caches may be reused without reading Murmur userData.

Developer data-reset tools have narrower scopes than the whole profile. See [local data and reset scope](docs/development/building.md#local-data-and-reset-scope) before resetting settings or History. The [historical Murmur setup guide](docs/windows-local-cuda-dictation.md) retains its original paths as release evidence.

## Reset, uninstall, and manual data removal

**Settings → App → Advanced → Delete all Eve data** asks for confirmation before deleting Eve settings, History and Insights, and local profile and cache files. It also removes the optional GPU pack and turns off **Open at login**. Eve stops active dictation and restarts with default settings. It keeps the shared Hugging Face cache, the separate legacy Murmur profile, and exports saved outside Eve's data folders. If profile deletion is interrupted or blocked by locked files, Eve resumes it the next time it opens, before saving new data.

Normal Windows uninstall removes the Eve program files (normally `%LOCALAPPDATA%\Programs\Eve`), the Start Menu shortcut, and the per-user uninstall registry entry.

Because the installer sets `deleteAppDataOnUninstall: false`, uninstall keeps your data and downloads so upgrades and reinstalls do not wipe them:

- **Eve-owned data:** `%APPDATA%\Eve` (settings, History, Insights, and Electron session/cache files) and `%LOCALAPPDATA%\Eve\gpu-packs` (the optional GPU pack).
- **Windows login item:** if you turned on **Open at login** under **Settings → App**, that per-user startup entry stays registered unless you turn it off.
- **Shared Hugging Face model cache (not Eve-only):** `%USERPROFILE%\.cache\huggingface\hub` (or your `HF_HUB_CACHE`, `HUGGINGFACE_HUB_CACHE`, or `%HF_HOME%\hub` override), which other Hugging Face tools on your PC may share.
- **Legacy Murmur profile (if present):** `%APPDATA%\murmur` is never modified or removed by Eve.

To remove Eve and its data manually:

1. Before uninstalling, optionally turn off **Open at login** under **Settings → App** and click **remove** under **Settings → Engine → Optional GPU support**.
2. Quit Eve and uninstall it from Windows **Installed apps** (or run `Uninstall Eve.exe`).
3. Delete `%APPDATA%\Eve` and `%LOCALAPPDATA%\Eve\gpu-packs` (or `%LOCALAPPDATA%\Eve` if nothing else is inside it).
4. To remove downloaded speech models without affecting other apps in the shared Hugging Face cache, delete only the folders Eve uses if no other tool on your PC needs them: `models--Systran--faster-whisper-small`, `models--Systran--faster-whisper-tiny`, `models--Systran--faster-whisper-medium`, `models--Systran--faster-whisper-large-v3`, and `models--mobiuslabsgmbh--faster-whisper-large-v3-turbo`. Do not delete the entire Hugging Face cache if other tools use it.

## Model sources and verification

Built-in Faster-Whisper models are downloaded over HTTPS from public Hugging Face repositories via `huggingface_hub`: `Systran/faster-whisper-small` (default on a new install), `Systran/faster-whisper-tiny`, `Systran/faster-whisper-medium`, `Systran/faster-whisper-large-v3`, and `mobiuslabsgmbh/faster-whisper-large-v3-turbo`.

- **Anonymous fetch and file filter:** built-in catalog downloads pass `token=False`, so Eve does not send a saved Hugging Face token for them. Downloads only request `config.json`, `preprocessor_config.json`, `model.bin`, `tokenizer.json`, and `vocabulary.*`. (Custom repositories configured manually keep `huggingface_hub`'s default authentication behavior.)
- **What Eve checks:** before downloading, Eve checks free disk space on the cache drive (estimated remaining model size plus the larger of 10% or 512 MiB). To treat a cached model as ready, Eve checks that required files exist in a snapshot (`config.json`, `model.bin`, `tokenizer.json`, plus `preprocessor_config.json` and `vocabulary.json` for `large-v3-turbo`) and that no zero-byte or temporary/incomplete files (`.incomplete`, `.lock`, `.tmp`, `.temp`, `.partial`) remain.
- **What Eve does not pin or hash-check:** Eve does not pin Hugging Face commit revisions (it fetches each repository's default branch) and does not verify speech models against an Eve-maintained SHA-256 allowlist. By contrast, the optional NVIDIA GPU pack is pinned in the app by exact byte size and SHA-256 hash.

## Diagnostics and contributions

The in-app diagnostics copy feature is designed around an allowlisted summary and excludes logs, paths, History, and transcription text. Users should still review any report before sharing it.

**Save diagnostic logs** is off by default. If you turn it on in Settings, Eve saves startup and speech service events, including model failures and process exit codes, in up to three 1 MiB files in `%APPDATA%\Eve\logs`. Eve saves only approved event names and fields. The files exclude transcripts and partial text, audio, clipboard contents, keystrokes, tokens, profiles, and personal file paths. Eve keeps the files on your device. **Open log folder** takes you to them. Turning logging off stops new entries and keeps existing files. **Delete all Eve data** removes them.

Do not add telemetry or analytics without a separate privacy review, explicit documentation, and user-visible controls. Test fixtures, screenshots, crash reports, and pull requests must not contain private dictated text, audio, clipboard data, tokens, device labels, or unredacted paths.
