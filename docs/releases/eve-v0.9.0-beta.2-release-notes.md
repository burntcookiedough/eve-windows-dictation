# Eve v0.9.0-beta.2 release notes

**Channel:** Published Windows beta pre-release.

[Download the Windows web installer](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.2/Eve.Web.Setup.0.9.0-beta.2.exe) · [GitHub pre-release](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.2)

## What's new

- Eve can quit while it is finishing a dictation without hanging.
- Starting Long Dictation with Ctrl+Shift+Win no longer briefly starts and
  cancels a Quick dictation first.
- Starting two dictations in quick succession no longer causes Eve to copy
  the second result when it could paste it.
- If you close the target window before Eve can paste, Eve tells you when it
  copied the text instead. Pasting no longer sends a stray Alt keypress, which
  could reach whichever window was in front. If you switched windows during a
  dictation and Windows refuses to bring the original window back, Eve now
  copies the text instead of pasting it.
- If clipboard restore is enabled, Eve restores the previous clipboard after
  a cancelled or refused paste when it can verify that the clipboard still
  holds the dictation. If you copy something new, Eve usually leaves it in
  place. A copy made within milliseconds of Eve's own write can still be
  replaced.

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

This exact installer passed the hosted installer lifecycle (install, upgrade, rollback and removal), packaged History on the same bytes, and completed the full simulated acceptance run in four acoustic setups with the results below, including two known target misses. Files, checksums and the build manifest were verified before publication.

- The first dictation after launch pasted once into the right window in all four simulated setups.
- Quitting or cancelling while Eve finishes a dictation, and closing the target window before paste, now pass their simulated checks. Both failed in beta.1.
- Memory use during a 30-minute Long Dictation fell slightly between minutes 5 and 30 in all four setups. Peak memory stayed between 1.10 and 1.15 GiB.

**Update, 2026-11-30:** After publication, the owner's install was upgraded from
beta.1 to beta.2. It kept settings, History, and the NVIDIA GPU pack. Eve used
the pack on CUDA without downloading it again. This covers one machine.

### Known limitations

- On CPU with the `small` model, the median time from stopping Quick Dictation to inserting text was 1.56–2.92 seconds, above the 1.5-second target. One setup also exceeded 3 seconds for the slowest 5% of dictations.
- Simulated dictations matched 73.79–75.73% of names, numbers and terms exactly, below the 85% target. Most misses come from how the test scores numbers and from mislabelled test data rather than recognition errors. A scoring fix is planned.
- Live checks are pending for NVIDIA pack installation, failure recovery and CPU fallback, interrupted network downloads, microphone unplug and drivers, and pasting into third-party apps.
