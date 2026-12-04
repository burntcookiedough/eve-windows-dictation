# Eve v0.9.0-beta.5 release notes

**Channel:** Published Windows beta pre-release.

Get the [Windows web installer](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.5/Eve.Web.Setup.0.9.0-beta.5.exe) from the [GitHub pre-release](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5).

## What's new

- The web installer shows a single progress bar with plain-language messages as it downloads and installs Eve (#337, #341).
- To reset Eve, open **Settings → App → Advanced → Delete all Eve data** (#328).
- If speech model startup hangs on the GPU, Eve retries once on the CPU (#332).
- Eve uses plain language for status and error messages (#318).
- Eve shows **Preparing** while the speech model loads (#342).
- If the model downloads successfully and then fails to load, Eve reports the load failure directly (#344).
- The README has clearer Windows installation steps (#335).
- Under the hood, the developer Lab was excluded from packaged builds, legacy settings migration was simplified, unused runtime dependencies were removed, tests and contributor docs were updated (#315, #316, #331, #334), and the project site and release docs were refreshed for beta.4 (#321).

## Upgrade from v0.9.0-beta.4

Run the web installer in the same Windows account to keep settings, History, profiles, and the NVIDIA GPU pack. The installer needs internet access.

## Unsigned beta and Windows SmartScreen

The installer is unsigned. Check it with `Get-FileHash -Algorithm SHA256 -LiteralPath '.\Eve.Web.Setup.0.9.0-beta.5.exe'` against `SHA256SUMS.txt`, then choose **More info** → **Run anyway**.

## Verification

- Installer lifecycle run 47252025732 on commit 93e5483: all 24 phases passed, including upgrade, removal and rollback from v0.8.2-alpha.5, v0.9.0-beta.3 and v0.9.0-beta.4.
- History retention run 47264109955 on the same candidate bytes: passed.
- Simulated acceptance run 47264114309: 58 pass / 4 fail / 30 open (beta.4: 54/4/34), with no row going from pass to fail. 84/84 inserted exactly once and 84/84 clipboard restores across 4 configs; paste overhead median 150–156 ms (beta.4 145–160 ms).
- Cold-start paste worked on the first attempt in 4/4 configs; helper ready in 1.7–2.6 s on hosted runners (beta.4 1.8–2.5 s).
- Installer and payload hashes verified against `SHA256SUMS.txt`. Its SHA-256 8009d500dde9ff1038eff4002e6b5fd1c80d27b04ec91b9b747d032c39b2f88d is bound to commit 93e5483 by the candidate provenance; a tampered payload was rejected.
- Text integrity: 38 two-sentence replays on CPU with 0 dropped, 0 doubled and 0 failed.
- Sizes: installer 683,651 bytes, payload 211,984,864 bytes, unpacked app 760,273,726 bytes (beta.4: 683,199 / 212,344,307 / 762,119,746).

## Known limitations

- CPU Quick stop-to-insert p50 remains an open miss against the 1.5 s target (#157). Hosted runners measured p50 1.68–3.31 s across the 4 configs (beta.4: 1.58–3.23 s); which config is slowest changes between runs.
- Clipboard restore still has a race when another app changes the clipboard at the same time. Native clipboard compare-and-write is tracked in #179.
- Holding modifier keys across screen lock or sleep can leave dictation hotkeys out of sync. The fix is tracked for beta.6 (#305).
- Some memory rows were not measurable in three configs (peak memory 1.07–1.11 GiB against a 2.5 GiB limit).
- Simulated speech and runner desktops only; no real microphones or third-party apps.
