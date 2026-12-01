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
  <a href="docs/releases/eve-v0.9.0-beta.3-release-notes.md"><img src="https://img.shields.io/badge/v0.9.0-beta.3-orange?style=flat-square&amp;label=Candidate" alt="v0.9.0-beta.3 candidate"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-111111?style=flat-square" alt="Windows x64">
  <img src="https://img.shields.io/badge/engine-Faster--Whisper-111111?style=flat-square" alt="Faster-Whisper">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111111?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <a href="https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.2"><strong>Download</strong></a> ·
  <a href="https://burntcookiedough.github.io/eve-windows-dictation/">Website</a> ·
  <a href="#a-quick-tour">Tour</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="#build-from-source">Build</a> ·
  <a href="docs/README.md">Docs</a>
</p>

<br>

<p align="center">
  <img src="site/assets/screens/eve-hero.png" alt="Eve's Insights, Home, and History windows" width="100%">
</p>

<br>

> [!NOTE]
> The **v0.9.0-beta.3** candidate is awaiting acceptance. See the
> [candidate notes](docs/releases/eve-v0.9.0-beta.3-release-notes.md).
>
> The current published pre-release is **v0.9.0-beta.2**. Read its
> [release notes](docs/releases/eve-v0.9.0-beta.2-release-notes.md) before installing.
> The previous pre-release was [v0.9.0-beta.1](docs/releases/eve-v0.9.0-beta.1-release-notes.md).

## Why Eve

Most dictation tools send your voice to a server. Eve runs
[Faster-Whisper](https://github.com/SYSTRAN/faster-whisper) in a small speech service
bundled with the app, so audio never leaves your computer. There is no account and no
telemetry. Your transcripts stay on your machine.

It stays out of the way. A translucent dot appears at the bottom of the screen, opens
into a small timer pill while you talk, and disappears when the text is pasted.

<p align="center">
  <img src="site/assets/screens/eve-overlay.png" alt="Eve's compact dictation pill while speaking, in silence, while transcribing, and when done" width="100%">
</p>

## A quick tour

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-home.png" alt="Home">
      <p><strong>Home</strong><br>Today's words, speaking pace, your streak, and the last thing you said, all in one place.</p>
    </td>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-insights.png" alt="Insights">
      <p><strong>Insights</strong><br>Words over time, time saved compared with typing, and a year of activity. Calculated locally from your History.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-history.png" alt="History">
      <p><strong>History</strong><br>Every dictation, searchable and filterable by quick or long, date, length, and confidence. Copy, delete, or export to JSON or CSV.</p>
    </td>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-settings.png" alt="Settings">
      <p><strong>Settings</strong><br>Hotkeys, microphone, output style, vocabulary, and speech model. Changes save as you go.</p>
    </td>
  </tr>
</table>

## What it does

- **Two ways to talk.** Use <kbd>Ctrl</kbd>+<kbd>Win</kbd> for quick notes and
  <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Win</kbd> for long dictation. Hold to talk, or switch to toggle.
- **Long dictation that stays light.** Long recordings are spooled to a temporary file
  and transcribed in chunks, so memory use stays flat. The audio is deleted when the session ends.
- **Text goes where you need it.** Eve pastes the text into the active window and then puts
  your previous clipboard back. You can leave the text on the clipboard instead, or only copy it.
- **Text as you said it.** Eve pastes the transcription as spoken. Optional toggles add a final
  period or a trailing space, and turn "new line" and "new paragraph" into line breaks.
- **Your vocabulary.** Hotwords help Eve spell names, acronyms, and product terms correctly.
- **Pick your model.** Choose `large-v3-turbo` (recommended, about 1.5 GB), `large-v3` for
  maximum accuracy, or `small` for lighter hardware. The current model keeps working while a new one downloads.
- **CPU by default, GPU if you want it.** Eve works out of the box on the CPU. An optional
  NVIDIA CUDA pack, downloaded separately and verified by hash, speeds up transcription on supported GPUs.

## Install

1. Download [`Eve.Web.Setup.0.9.0-beta.2.exe`](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.2/Eve.Web.Setup.0.9.0-beta.2.exe) from the
   [GitHub pre-release](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.2).
2. Run it. This is a small `nsis-web` installer that downloads the app during setup, so you need
   an internet connection. It is **unsigned**, so Windows SmartScreen may ask you to confirm.
3. Open Eve and hold <kbd>Ctrl</kbd>+<kbd>Win</kbd>. The speech model downloads from Hugging Face the first time you use it.

Checksums (`SHA256SUMS.txt`, `SHA512SUMS.txt`) are published with each release.

## Privacy

- Speech recognition runs in a local service on your machine. Audio and transcripts are never uploaded.
- History and Insights live in a local SQLite database. Long-dictation audio is temporary
  and is never written to History or logs.
- The network is used only to check for new Eve releases once a day via an anonymous
  GitHub Releases request (notify-only, toggleable in Settings), to download the
  installer payload, model weights on first use, and the optional GPU pack if you install it.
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
