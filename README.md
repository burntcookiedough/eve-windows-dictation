<p align="center">
  <img src="app/resources/icon.png" width="72" alt="Eve cactus icon">
</p>

<h1 align="center">Eve</h1>

<p align="center">
  <strong>Quiet, local dictation for Windows.</strong><br>
  Hold a hotkey, speak, and your words land wherever you were typing.<br>
  Speech recognition runs on your machine.
</p>

<p align="center">
  <a href="https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4"><img src="https://img.shields.io/badge/v0.9.0-beta.4-orange?style=flat-square&amp;label=v0.9.0%20pre-release" alt="v0.9.0-beta.4 pre-release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-111111?style=flat-square" alt="Windows x64">
  <img src="https://img.shields.io/badge/engine-Faster--Whisper-111111?style=flat-square" alt="Faster-Whisper">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111111?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <a href="https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4"><strong>Download</strong></a> ·
  <a href="https://burntcookiedough.github.io/eve-windows-dictation/">Website</a> ·
  <a href="#a-quick-tour">Tour</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="#build-from-source">Build</a> ·
  <a href="docs/README.md">Docs</a>
</p>

<br>

<p align="center">
  <img src="site/assets/screens/eve-hero.png" alt="Three Eve windows in dark theme with demo data: Insights, Home, and History" width="100%">
</p>

<br>

> [!NOTE]
> The current published pre-release is **v0.9.0-beta.4**. Read its
> [release notes](docs/releases/eve-v0.9.0-beta.4-release-notes.md) before installing.
> The previous pre-release was [v0.9.0-beta.3](docs/releases/eve-v0.9.0-beta.3-release-notes.md).

## Why Eve

Most dictation tools send your voice to a server. Eve runs
[Faster-Whisper](https://github.com/SYSTRAN/faster-whisper) in a small speech service
bundled with the app, so audio never leaves your computer. There is no account and no
telemetry. Your transcripts stay on your machine.

It stays out of the way. A translucent dot appears at the bottom of the screen, opens
into a small timer pill while you talk, and disappears when the text is pasted.

<p align="center">
  <img src="site/assets/screens/eve-overlay.png" alt="Eve's compact dictation pill showing a check mark and the words Paste sent" width="254">
</p>

## A quick tour

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-home.png" alt="Eve Home window in dark theme with demo data: 53 words today, time spoken, pace, a one-day streak, five weeks of activity, and the last dictation">
      <p><strong>Home</strong><br>Today's words, speaking pace, your streak, and the last thing you said, all in one place.</p>
    </td>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-insights.png" alt="Eve Insights window in dark theme with demo data: words dictated over 30 days, time spoken, dictations, pace, average length, confidence, active days, and a year of activity">
      <p><strong>Insights</strong><br>Words over time, time saved compared with typing, and a year of activity. Calculated locally from your History.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-history.png" alt="Eve History window in dark theme with demo data: five dictations from today, search, all, quick, and long filters, and keep forever, export, and select actions">
      <p><strong>History</strong><br>Your saved dictations, searchable and filterable by quick or long, date, length, and confidence. Copy, delete, or export to JSON or CSV.</p>
    </td>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-settings.png" alt="Eve Settings window in dark theme: hold or toggle shortcuts, microphone, text options with final period on, delivery set to paste and keep my clipboard, four Vocabulary terms, the Small speech model, and optional GPU support">
      <p><strong>Settings</strong><br>Hotkeys, microphone, text options, delivery, Vocabulary, and speech model.</p>
    </td>
  </tr>
</table>

## What it does

- **Two ways to talk.** Use <kbd>Ctrl</kbd>+<kbd>Win</kbd> for quick notes: hold to talk, or switch
  to toggle (which stops after 15 seconds without speech by default). For Long dictation, press
  <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Win</kbd> to start and again to stop. Long also stops
  after 10 minutes of silence.
- **Long dictation that stays light.** Long recordings are spooled to a temporary file
  and transcribed in chunks, so memory use stays flat. The audio is deleted when the session ends.
- **Text goes where you need it.** By default, Eve pastes into the window you started in. It then
  restores your previous clipboard when it can do so safely. In Delivery, you can instead leave the
  text on the clipboard, only copy it, or only save it to History.
- **Raw text.** Eve does not rewrite the words from the speech model. It adds a final period by
  default, and you can turn that off. Two options are off by default: a trailing space, and spoken
  line breaks, which turn "new line" and "new paragraph" into breaks.
- **Vocabulary.** Add names, acronyms, and product terms, then turn Vocabulary on. Eve gives them to
  the speech model as hints. Hints do not guarantee spelling, and long lists can reduce recognition quality.
- **First-run model.** A new install starts with `small` (about 0.5 GB) and runs on the CPU. If you
  upgrade, Eve keeps your model.
- **Pick your model.** `large-v3-turbo` (about 1.5 GB) is the recommended multilingual choice, and
  `large-v3` (about 2.9 GB) is for maximum accuracy. `medium`, `small`, and `tiny` are also listed.
  The current model keeps working while a new one downloads.
- **Optional NVIDIA GPU.** An NVIDIA CUDA pack can speed up transcription. It is a separate download
  from Settings (about 495 MB, about 771 MB installed), verified by hash. After installing it, restart
  the speech server. To use `large-v3-turbo`, select it. In the project's CPU tests, that model was
  slow for short dictation.
- **GPU limits.** Only NVIDIA GPUs are accelerated. With AMD or Intel graphics, Eve uses the CPU.
  The pack needs a supported driver (Eve flags versions older than 525.0) and enough GPU memory. It has not been
  shown to work on every NVIDIA machine.

## Install

1. Download [`Eve.Web.Setup.0.9.0-beta.4.exe`](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.4/Eve.Web.Setup.0.9.0-beta.4.exe) from the
   [GitHub pre-release](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4).
2. Run it. This is a small `nsis-web` installer that downloads the app during setup, so you need
   an internet connection. It is **unsigned**, so Windows SmartScreen may ask you to confirm.
3. Open Eve. On first launch it downloads the speech model from Hugging Face. When it is ready,
   hold <kbd>Ctrl</kbd>+<kbd>Win</kbd> and speak.

Checksums (`SHA256SUMS.txt`) are published with each release.

### Speech model downloads

Built-in models download anonymously over HTTPS from public Hugging Face repositories (`Systran/faster-whisper-small`, `tiny`, `medium`, `large-v3`, and `mobiuslabsgmbh/faster-whisper-large-v3-turbo`) into the shared Hugging Face cache (`%USERPROFILE%\.cache\huggingface\hub`, or `HF_HUB_CACHE`, `HUGGINGFACE_HUB_CACHE`, or `%HF_HOME%\hub` when set). Eve fetches only model weight, config, tokenizer, and vocabulary files, checks free disk space before downloading, and checks that required files exist with no zero-byte or temporary/incomplete files. Eve does not pin Hugging Face revisions or check speech models against a hardcoded SHA-256 allowlist (unlike the optional GPU pack, which is pinned by exact size and SHA-256 hash).

## Uninstall

To reset Eve, open **Settings → App → Advanced → Delete all Eve data** and confirm. Eve removes its profile data and optional GPU pack, turns off **Open at login**, and restarts with default settings. The shared Hugging Face model cache and separate legacy Murmur profile are kept. Eve creates a fresh profile when it restarts. To remove that profile when uninstalling, follow the manual steps below.

Uninstalling Eve from Windows **Installed apps** removes the app files (normally `%LOCALAPPDATA%\Programs\Eve`), Start Menu shortcut, and uninstall entry. It keeps your data and downloads so upgrades and reinstalls do not wipe them:

- **Eve-owned data:** `%APPDATA%\Eve` (settings, History, Insights, and Electron session/cache files) and `%LOCALAPPDATA%\Eve\gpu-packs` (optional GPU pack). Eve does not write log files to disk.
- **Shared Hugging Face cache (not Eve-only):** `%USERPROFILE%\.cache\huggingface\hub` (or your `HF_HUB_CACHE` / `HUGGINGFACE_HUB_CACHE` / `%HF_HOME%\hub` override), which other Hugging Face tools may share.
- **Optional login item:** if you enabled **Open at login** under **Settings → App**, turn it off before uninstalling (or remove Eve in Windows Startup Apps).

To remove Eve and its data manually: quit Eve, uninstall it, delete `%APPDATA%\Eve` and `%LOCALAPPDATA%\Eve\gpu-packs`, and—if no other tool on your PC uses those models—delete only the `models--Systran--faster-whisper-*` and `models--mobiuslabsgmbh--faster-whisper-large-v3-turbo` folders inside the Hugging Face cache instead of deleting the whole cache. Any separate legacy Murmur profile (`%APPDATA%\murmur`) is untouched.

## Privacy

- Speech recognition runs in a local service on your machine. Audio and transcripts are never uploaded.
- History and Insights live in a local SQLite database. History is kept forever unless you choose
  to delete entries older than 90, 30, or 7 days. Long-dictation audio is temporary and is never
  written to History or logs.
- The network is used only to check for new Eve releases on launch, at most once a day, via an
  anonymous GitHub Releases request (notify-only, toggleable in Settings), to download the
  installer payload, model weights (on first launch, and again when you pick a model that is not
  cached yet), and the optional GPU pack if you install it.
- Copied diagnostics exclude logs, file paths, History, and transcript text.

Full details are in [PRIVACY.md](PRIVACY.md).

## Build from source

Eve is an Electron + Svelte app (`app/`) with a Python FastAPI/WebSocket speech service (`server/`).
You need Bun, uv, Python 3.11, and PowerShell 7. Run everything from Windows PowerShell, not WSL.

```powershell
Set-Location app
bun install --frozen-lockfile
bun run build

Set-Location ../server
uv sync --extra whisper --group dev --frozen
uv run pytest
```

See [Building Eve on Windows](docs/development/building.md) for running the dev server,
packaging, and release checks, and the [protocol](docs/protocol.md) for how the app talks to the speech service.

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](.github/CONTRIBUTING.md),
and please never include real dictated text, audio, or personal paths in reports, fixtures, or screenshots.
For help, see [SUPPORT.md](.github/SUPPORT.md). For security issues, see [SECURITY.md](.github/SECURITY.md).

## Credits

Eve is derived from [Murmur](NOTICE.md), the MIT-licensed project created by Raik Rohde.
Speech recognition is powered by Faster-Whisper and CTranslate2.
Third-party licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Released under the [MIT License](LICENSE).

<p align="center"><sub>The screenshots use demo data, not real dictations.</sub></p>
