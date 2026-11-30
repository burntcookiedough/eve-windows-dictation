# Eve v0.9.0-beta.2 release notes

**Channel:** Published Windows beta pre-release.

[Download the Windows web installer](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.2/Eve.Web.Setup.0.9.0-beta.2.exe) · [GitHub pre-release](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.2)

## What's new

- Quitting while Eve is finishing a dictation no longer hangs the app.
- Starting Long Dictation (`Ctrl+Shift+Win`) no longer briefly starts and
  cancels a Quick dictation first.
- Starting two dictations in quick succession pastes the second result as
  expected instead of falling back to copy.
- Closing or switching away from the target window before paste finishes now
  copies the text instead, tells you so, and no longer sends a stray Alt
  keypress.
- With clipboard restore enabled, Eve restores your previous clipboard after
  a cancelled or refused paste only when it can verify the clipboard still holds
  your dictation (copies made within milliseconds of Eve's own write can still
  be replaced).

See [Verification](#verification) for acceptance evidence and known limitations.

## Upgrade from v0.9.0-beta.1

Run the Windows x64 web installer in the same Windows account
to keep your settings and History. Eve can reuse a compatible NVIDIA GPU pack.
The web installer needs internet access. Model weights and the optional NVIDIA
GPU pack are separate downloads on a fresh install.

## Unsigned beta and Windows SmartScreen

The web installer is unsigned. Windows SmartScreen may show “Windows protected
your PC” and ask for confirmation.

Download the installer and `SHA256SUMS.txt`
from the official GitHub release. In PowerShell, from the download folder, run
`Get-FileHash -Algorithm SHA256 -LiteralPath '.\Eve.Web.Setup.0.9.0-beta.2.exe'`.
Compare the hash with the entry for that installer in `SHA256SUMS.txt`. If they
match and SmartScreen shows the warning, select **More info** → **Run anyway**.
[Eve releases](https://github.com/burntcookiedough/eve-windows-dictation/releases)

## Verification

### Acceptance evidence

This exact installer passed the hosted installer lifecycle (install, upgrade,
rollback and removal), packaged History on the same bytes, and completed the
full simulated acceptance run in four acoustic setups. Files, checksums and the
build manifest were verified before publication.

- The first dictation after launch pasted once into the right window in all four
  simulated setups.
- Quitting or cancelling while Eve finishes a dictation, and closing the target
  window before paste, now pass their simulated checks (both failed in beta.1).
- Memory use during a 30-minute Long Dictation fell slightly between minutes 5
  and 30 in all four setups. Peak memory stayed between 1.10 and 1.15 GiB.
- **Post-publication update (2026-11-30):** The owner's install was upgraded
  from beta.1 to beta.2 on one machine. It kept settings, History, and the
  NVIDIA GPU pack, and Eve used the pack on CUDA without downloading it again.

### Known limitations

- On CPU with the `small` model, the median time from stopping Quick Dictation
  to inserting text was 1.56–2.92 seconds, above the 1.5-second target. One
  setup also exceeded 3 seconds for the slowest 5% of dictations.
- Simulated dictations matched 73.79–75.73% of names, numbers and terms
  exactly, below the 85% target. Most misses come from how the test scores
  numbers and from mislabelled test data rather than recognition errors. A
  scoring fix is planned.
- Live checks are pending for NVIDIA pack installation, failure recovery and
  CPU fallback, interrupted network downloads, microphone unplug and drivers,
  and pasting into third-party apps.
