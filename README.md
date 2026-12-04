<p align="center">
  <img src="app/resources/icon.png" width="88" alt="Eve cactus icon">
</p>

<h1 align="center">Eve</h1>

<p align="center">
  <strong>Talk. It types. Nobody else listens.</strong><br>
  Free, local dictation for Windows.
</p>

<p align="center">
  <a href="https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4"><img src="https://img.shields.io/badge/v0.9.0-beta.4-orange?style=flat-square&amp;label=v0.9.0%20pre-release" alt="v0.9.0-beta.4 pre-release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-111111?style=flat-square" alt="Windows x64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111111?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <a href="https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4"><strong>Download for Windows</strong></a> ·
  <a href="https://burntcookiedough.github.io/eve-windows-dictation/">Website</a> ·
  <a href="docs/README.md">Docs</a>
</p>

<p align="center">
  <img src="site/assets/screens/eve-hero.png" alt="Three Eve windows in dark theme with demo data: Insights, Home, and History" width="100%"><br>
  <sub>Screenshots use demo data.</sub>
</p>

## How it works

Hold <kbd>Ctrl</kbd>+<kbd>Win</kbd>, talk, and let go. Your words land wherever your cursor was.

For longer thoughts, press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Win</kbd> to start and again to stop.

## Your voice stays home

Most dictation apps upload your voice and call it a feature. Eve runs
[Faster-Whisper](https://github.com/SYSTRAN/faster-whisper) on your own PC, so your voice,
transcripts, and clipboard never leave it. No account, no telemetry.

Eve only goes online to download itself, its speech models, and the optional GPU pack, plus a
once-a-day update check you can turn off. The fine print is in [PRIVACY.md](PRIVACY.md).

## Install

1. Download [`Eve.Web.Setup.0.9.0-beta.4.exe`](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.4/Eve.Web.Setup.0.9.0-beta.4.exe).
2. Run it. If SmartScreen says it protected your PC, click **More info**, then **Run anyway**.
3. Grab a coffee while the small `nsis-web` installer downloads about 200 MB.
4. Open Eve, let it fetch its speech model, and start talking.

Upgrading and uninstalling keep your settings and History. To reset Eve, use **Settings → App → Advanced → Delete all Eve data**. See the [reset and uninstall guide](PRIVACY.md#reset-uninstall-and-manual-data-removal).

## Good to know

- Eve pastes your words, then puts your clipboard back.
- It doesn't rewrite what you said. It only adds a final period, and you can turn that off.
- It starts on the `small` model. Switch to `large-v3-turbo` in Settings for better accuracy.
- Got an NVIDIA GPU? Add the optional GPU pack in Settings for faster results.
- This beta isn't code-signed yet, which is why SmartScreen complains. Each release ships `SHA256SUMS.txt`.

See what changed in the [v0.9.0-beta.4 release notes](docs/releases/eve-v0.9.0-beta.4-release-notes.md).

## Build it yourself

You need Bun, uv, Python 3.11, and PowerShell 7 on Windows (not WSL).

```powershell
Set-Location app
bun install --frozen-lockfile
bun run build

Set-Location ../server
uv sync --extra whisper --group dev --frozen
uv run pytest
```

More in [Building Eve on Windows](docs/development/building.md). Want to help? Start with
[CONTRIBUTING.md](.github/CONTRIBUTING.md), and keep real dictations, audio, and personal paths out
of issues and screenshots.

## Credits

Eve grew out of [Murmur](NOTICE.md), the MIT-licensed project by Raik Rohde. Speech recognition comes
from Faster-Whisper and CTranslate2. Third-party licenses are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Need help? See [SUPPORT.md](.github/SUPPORT.md) or,
for security issues, [SECURITY.md](.github/SECURITY.md). Released under the [MIT License](LICENSE).
