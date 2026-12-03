<p align="center">
  <img src="app/resources/icon.png" width="88" alt="Eve cactus icon">
</p>

<h1 align="center">Eve</h1>

<p align="center">
  <strong>Talk. It types. Nobody else listens.</strong><br>
  Free, local dictation for Windows. Your voice never leaves your PC.
</p>

<p align="center">
  <a href="https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4"><img src="https://img.shields.io/badge/v0.9.0-beta.4-orange?style=flat-square&amp;label=v0.9.0%20pre-release" alt="v0.9.0-beta.4 pre-release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-111111?style=flat-square" alt="Windows x64">
  <img src="https://img.shields.io/badge/audio-stays%20on%20your%20PC-111111?style=flat-square" alt="Audio stays on your PC">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111111?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <a href="https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4"><strong>Download for Windows</strong></a> ·
  <a href="https://burntcookiedough.github.io/eve-windows-dictation/">Website</a> ·
  <a href="docs/README.md">Docs</a>
</p>

<br>

<p align="center">
  <img src="site/assets/screens/eve-hero.png" alt="Three Eve windows in dark theme with demo data: Insights, Home, and History" width="100%">
</p>

## How it works

| 1. Hold | 2. Talk | 3. Let go |
| :---: | :---: | :---: |
| <kbd>Ctrl</kbd> + <kbd>Win</kbd> | Say it like you'd type it | Your words land where your cursor was |

<p align="center">
  <img src="site/assets/screens/eve-overlay.png" alt="Eve's compact dictation pill showing a check mark and the words Paste sent" width="160"><br>
  <sub>A tiny pill at the bottom of your screen. It shows up, does its job, and leaves.</sub>
</p>

## What leaves your PC

Most dictation apps upload your voice and call it a feature. Eve runs
[Faster-Whisper](https://github.com/SYSTRAN/faster-whisper) on your own machine instead.
Here is the whole list:

| | Leaves your PC? |
| --- | --- |
| Your voice | **Never** |
| Your transcripts | **Never** |
| Your clipboard | **Never** |
| An account or telemetry | There isn't one |
| An update check | Once a day, anonymous, and you can turn it off |
| Speech model downloads | Once per model, from Hugging Face |

The fine print is in [PRIVACY.md](PRIVACY.md).

## A quick tour

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-home.png" alt="Eve Home window in dark theme with demo data: 53 words today, time spoken, pace, a one-day streak, five weeks of activity, and the last dictation">
      <p><strong>Home.</strong> Today's words, your pace, and your streak.</p>
    </td>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-insights.png" alt="Eve Insights window in dark theme with demo data: words dictated over 30 days, time spoken, dictations, pace, average length, confidence, active days, and a year of activity">
      <p><strong>Insights.</strong> How much typing your mouth saved you this year.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-history.png" alt="Eve History window in dark theme with demo data: five dictations from today, search, all, quick, and long filters, and keep forever, export, and select actions">
      <p><strong>History.</strong> Everything you said, searchable. Export to JSON or CSV.</p>
    </td>
    <td width="50%" valign="top">
      <img src="site/assets/screens/eve-settings.png" alt="Eve Settings window in dark theme: hold or toggle shortcuts, microphone, text options with final period on, delivery set to paste and keep my clipboard, four Vocabulary terms, the Small speech model, and optional GPU support">
      <p><strong>Settings.</strong> Hotkeys, mic, model, and how text is delivered.</p>
    </td>
  </tr>
</table>

## The good stuff

- **Quick notes.** Hold <kbd>Ctrl</kbd>+<kbd>Win</kbd>, or switch it to tap-to-toggle.
- **Long dictation.** <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Win</kbd> to start and stop. Ramble away. It stops itself after 10 minutes of silence.
- **Your clipboard is safe.** Eve pastes, then puts back what you had copied whenever it safely can.
- **Your words, unedited.** No AI rewriting. Eve adds a final period, and you can turn that off too.
- **Vocabulary.** Teach it your names, acronyms, and jargon.
- **Pick your brain.** Start on `small` (0.5 GB). Move up to `large-v3-turbo` for the best balance.
- **Got an NVIDIA GPU?** Add the optional GPU pack from Settings for faster results.

## Install

1. Download [`Eve.Web.Setup.0.9.0-beta.4.exe`](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.4/Eve.Web.Setup.0.9.0-beta.4.exe).
2. Run it. If SmartScreen says it protected your PC, click **More info**, then **Run anyway**.
3. Grab a coffee. The small `nsis-web` installer downloads about 200 MB of app.
4. Open Eve, wait for the speech model to download, then hold <kbd>Ctrl</kbd>+<kbd>Win</kbd> and talk.

Upgrading? Run the new installer. Your settings, History, and GPU pack stay put.
Leaving? Uninstall keeps your data in case you come back. [Here's how to wipe it](PRIVACY.md#uninstall-and-manual-data-removal).

## Honest beta notes

- The installer isn't code-signed yet, hence the SmartScreen dance. Every release ships `SHA256SUMS.txt`.
- Windows x64 only.
- GPU speedups are NVIDIA only. AMD and Intel machines run on the CPU.
- On CPU, `large-v3-turbo` is slow for short notes. Stick with `small` there.

What's new in this build: [v0.9.0-beta.4 release notes](docs/releases/eve-v0.9.0-beta.4-release-notes.md).

## Build it yourself

Electron + Svelte app in `app/`, Python speech service in `server/`. You need Bun, uv,
Python 3.11, and PowerShell 7. Use Windows PowerShell, not WSL.

```powershell
Set-Location app
bun install --frozen-lockfile
bun run build

Set-Location ../server
uv sync --extra whisper --group dev --frozen
uv run pytest
```

More in [Building Eve on Windows](docs/development/building.md) and the [protocol](docs/protocol.md).
Want to help? Start with [CONTRIBUTING.md](.github/CONTRIBUTING.md), and never put real dictations,
audio, or personal paths in issues or screenshots.

## Credits

Eve grew out of [Murmur](NOTICE.md), the MIT-licensed project by Raik Rohde. Speech recognition
comes from Faster-Whisper and CTranslate2. Third-party licenses are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Help: [SUPPORT.md](.github/SUPPORT.md).
Security: [SECURITY.md](.github/SECURITY.md). Released under the [MIT License](LICENSE).

<p align="center"><sub>Screenshots use demo data, not real dictations.</sub></p>
