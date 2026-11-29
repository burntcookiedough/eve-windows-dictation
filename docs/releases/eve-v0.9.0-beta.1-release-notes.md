# Eve v0.9.0-beta.1 release notes

**Channel:** Published Windows beta pre-release.

[Download the Windows web installer](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.1/Eve.Web.Setup.0.9.0-beta.1.exe) · [GitHub pre-release](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.1)

Long dictation finishes much faster after you stop. Eve transcribes as you speak,
then only has to finish the last bit of audio. Text is still inserted once, when you stop.

The first dictation after launch now pastes into the window you started in, even
on a slow first start. Eve shows whether each dictation was pasted, copied, or
could not be delivered, and tells you if History could not be saved.

Eve reuses the optional NVIDIA GPU pack across updates while the pack is compatible.
If you installed the pack in alpha.9 and it passes validation, you skip another
495 MB download.

The refreshed website shows the current dictation pill in action, with updated
screenshots, system requirements, and a clearer link to the latest app release.
[Eve website](https://burntcookiedough.github.io/eve-windows-dictation/)

Internal changes add automated checks for History retention, code quality, and contributor safeguards.

## Upgrade from v0.8.2-alpha.9

Install the beta over alpha.9 in the same Windows account. Your settings and History
carry over, along with the compatible NVIDIA GPU pack if installed.
The web installer needs internet access. Model weights and the optional GPU pack
are separate downloads on a fresh install.
Hosted tests upgraded from an earlier alpha to this exact installer and kept
settings and History. A direct upgrade from alpha.9 and GPU pack reuse have not
been tested on this build yet.

**Update, 2026-11-29:** After publication, one alpha.9 install with the NVIDIA GPU
pack was upgraded to this installer. Settings and History carried over, and Eve
used the existing GPU pack on CUDA without downloading it or the model again.
This covers one machine. Broader GPU pack tests (fresh install, interruption,
repair, removal, and CPU fallback) are still pending.

## Unsigned beta: Windows SmartScreen

The installer is unsigned. Windows SmartScreen may show “Windows protected your PC”
because the installer has no verified publisher and may have limited download reputation.

Download the installer and `SHA256SUMS.txt` from the official GitHub release.
In PowerShell, from the download folder, run
`Get-FileHash -Algorithm SHA256 -LiteralPath '.\Eve.Web.Setup.0.9.0-beta.1.exe'`.
Compare the `Hash` with the entry for that exact installer in `SHA256SUMS.txt`.
If they match and SmartScreen shows the warning, select **More info** → **Run anyway**.
[Eve releases](https://github.com/burntcookiedough/eve-windows-dictation/releases) · [Microsoft Get-FileHash documentation](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.utility/get-filehash)

## Trial results and known limitations

- With the `small` model and a 94.7-second English clip replayed in real time,
  the time from stop to final transcription fell from a median of 5.11 s to 0.25 s
  on an RTX 3060 Laptop GPU (two runs per build). On a Ryzen 7 5800H with the GPU
  disabled, it fell from 21.92 s to 4.53 s (one run per build). These development
  server trials compared trunk with an earlier #137 build and ended before paste. They were measured on development builds, not on
  this installer.
- With the `small` model on CPU, median time from stopping a Quick dictation
  to text insertion exceeded the 1.5 s target in all four simulated setups.
  The medians ranged from 2.20 to 3.11 s. Two setups also exceeded the 3 s
  target at the 95th percentile.
- The simulations scored 73.79–75.73% on literal matching of names, numbers,
  and terms against an 85% target. Whisper normalization raised the scores
  to 82.52–85.44%. After accounting for annotation artifacts, the estimated
  genuine-error-only scores were 93.20–96.12% (4–7 recognition errors per 103).
- If you close the window you were dictating into before Eve can paste,
  Eve can report that delivery failed even when it copied the text and
  saved it to History.
- Quitting Eve while it finishes a dictation can leave it running until
  force-closed. In the hosted test, existing History entries survived
  and dictation worked again after relaunch.
- During a 30-minute Long dictation in one simulated setup, Eve's memory use
  grew 20% between minutes 5 and 30, above the 15% target. Peak memory stayed
  at 1.15 GiB, under the 2.5 GiB limit, and another setup's memory fell 11%
  over the same window.
- Live checks are pending for GPU pack install, interruption, corruption,
  wrong-version handling, repair, removal, and CPU fallback. Other pending checks
  cover HTTPS retry after a network interruption, microphone hardware and drivers,
  physical unplug, and paste into third-party applications. The hosted retry
  covered a process interruption during download.
- With clipboard restoration enabled, cancelling a paste or changing the
  foreground window can leave the dictation on the clipboard. If you copy
  something while Eve is reading the clipboard, restoration can overwrite
  that newer copy. [#150](https://github.com/burntcookiedough/eve-windows-dictation/issues/150) · [#151](https://github.com/burntcookiedough/eve-windows-dictation/issues/151)
