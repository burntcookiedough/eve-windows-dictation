# Eve v0.9.0-beta.2 release notes

**Status:** Windows beta candidate, awaiting acceptance.

## Fixes since v0.9.0-beta.1

- Eve can quit while it is finishing a dictation without hanging.
- Starting Long Dictation with Ctrl+Shift+Win no longer briefly starts and
  cancels a Quick dictation first.
- Starting two dictations in quick succession no longer causes Eve to copy
  the second result when it could paste it.
- If you close the target window before Eve can paste, Eve tells you when it
  copied the text instead.
- If clipboard restore is enabled, Eve restores the previous clipboard after
  a cancelled or refused paste when it can verify that the clipboard still
  holds the dictation. If you copy something new, Eve usually leaves it in
  place. A copy made within milliseconds of Eve's own write can still be
  replaced.
- Pasting no longer sends a stray Alt keypress, which could reach whichever
  window was in front. If you switched windows during a dictation and Windows
  refuses to bring the original window back, Eve now copies the text instead
  of pasting it.

## Upgrade from v0.9.0-beta.1

After publication, run the Windows x64 web installer in the same Windows account
to keep your settings and History. Eve can reuse a compatible NVIDIA GPU pack.
The web installer needs internet access. Model weights and the optional NVIDIA
GPU pack are separate downloads on a fresh install.

## Unsigned beta and Windows SmartScreen

The web installer is unsigned. Windows SmartScreen may show “Windows protected
your PC” and ask for confirmation.

Once this release is published, download the installer and `SHA256SUMS.txt`
from the official GitHub release. In PowerShell, from the download folder, run
`Get-FileHash -Algorithm SHA256 -LiteralPath '.\Eve.Web.Setup.0.9.0-beta.2.exe'`.
Compare the hash with the entry for that installer in `SHA256SUMS.txt`. If they
match and SmartScreen shows the warning, select **More info** → **Run anyway**.
[Eve releases](https://github.com/burntcookiedough/eve-windows-dictation/releases)

## Acceptance and known limitations

Installer, History, and physical Windows acceptance are pending for this
candidate. The [beta.1 trials](eve-v0.9.0-beta.1-release-notes.md#trial-results-and-known-limitations)
provide the following measurements to compare against the candidate.

- On CPU with the `small` model, median time from stopping Quick Dictation
  to inserting text was 2.20–3.11 seconds in four simulations, above the
  1.5-second target. Two setups also missed the 3-second target for the
  slowest 5% of insertions.
- Simulated dictations matched 73.79–75.73% of names, numbers, and terms
  exactly, below the 85% target. Normalizing the text raised the scores
  to 82.52–85.44%.
- In one simulated 30-minute Long Dictation, memory use grew 20% between
  minutes 5 and 30, above the 15% target. Peak memory was 1.15 GiB, below
  the 2.5 GiB limit.
- Broader live checks are pending for NVIDIA pack installation, failure
  recovery and CPU fallback, as well as interrupted network downloads,
  microphone unplug and driver behavior, and pasting into third-party apps.
