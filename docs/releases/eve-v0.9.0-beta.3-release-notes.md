# Eve v0.9.0-beta.3 release notes

**Channel:** Published Windows beta pre-release.

[Download the Windows web installer](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.3/Eve.Web.Setup.0.9.0-beta.3.exe) · [GitHub pre-release](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.3)

## Changes since v0.9.0-beta.2

- **More reliable pasting:**
  - The paste helper warms up during startup and uses longer timeouts,
    measured under full CPU load, to reduce false "not pasted" failures on a
    busy computer. A late reply to a read-only clipboard or window query no
    longer kills the helper.
  - Eve reports accurate delivery status. After you stop, Eve brings the window
    you started in back to the front only within about 3 seconds of the
    transcript arriving, and only while the window that was in front when you
    stopped is still in front. That includes the case where you switched away
    before stopping. Otherwise the text is kept in History and Eve says it was
    not pasted.
  - The first dictation in a fresh Windows session now pastes before anything
    else has been copied to the clipboard. Eve also retries brief clipboard
    locks and tolerates CRLF line-ending changes when it checks its own
    clipboard write. Windows blocks pasting into a window that runs as
    administrator; Eve now detects this and says so instead of reporting a
    paste.
- **Opt-in History retention:** History keeps entries forever by default. You
  can optionally choose a 90-day, 30-day, or 7-day retention limit in History
  with a dry-run preview and confirmation before anything is deleted. If
  retention state is unreadable or needs re-confirmation, automatic cleanup
  pauses without deleting entries.
- **Notify-only update check:** Eve checks GitHub Releases at most once a day
  for a newer release and shows an in-app notice with a link to the release
  page, without downloading or installing anything automatically. You can
  dismiss a notice or turn off update checks in Settings.
- **Simplified Settings and History:** Replaced cleanup modes with independent
  Text toggles (`final period`, `line breaks`, `space`) and unified delivery
  into a single choice (`Paste and keep my clipboard` by default, `Paste and
  leave text on clipboard`, `Copy only`, or `Don't copy (History only)`).
  Removed the Auto-start server toggle and the raw Whisper model selector,
  capped primary Settings at 12 controls with engine internals moved under
  Troubleshooting, and removed the Edited filter from History.
- **Launch splash shown once:** The launch animation now plays only on first
  launch, honors Windows reduced-motion preferences, and can still be replayed
  from Settings.
- **Singular day labels:** Home streak and Insights day counts now display
  `1 day` instead of `1 days`.

## Upgrade from v0.9.0-beta.2

After publication, run the Windows x64 web installer in the same Windows account
to keep your settings and History. Saved `dictationMode` and delivery settings
from `v0.9.0-beta.2` migrate automatically at startup, while keeping legacy keys
on disk in case you roll back. Eve can reuse a compatible NVIDIA GPU pack. The
web installer needs internet access. Model weights and the optional NVIDIA GPU
pack are separate downloads on a fresh install.

## Unsigned beta and Windows SmartScreen

The web installer is unsigned. Windows SmartScreen may show “Windows protected
your PC” and ask for confirmation.

Once this release is published, download the installer and `SHA256SUMS.txt`
from the official GitHub release. In PowerShell, from the download folder, run
`Get-FileHash -Algorithm SHA256 -LiteralPath '.\Eve.Web.Setup.0.9.0-beta.3.exe'`.
Compare the hash with the entry for that installer in `SHA256SUMS.txt`. If they
match and SmartScreen shows the warning, select **More info** → **Run anyway**.
[Eve releases](https://github.com/burntcookiedough/eve-windows-dictation/releases)

## Acceptance evidence

This exact installer passed the hosted installer lifecycle (install, upgrade,
rollback and removal) and packaged History on the same bytes. It also completed
the full simulated acceptance run in four acoustic setups, with the results
below and the same two known target misses as beta.2. Files, checksums and the
build manifest were verified before publication.

- Every simulated dictation was pasted exactly once, with nothing lost or
  duplicated, and Eve restored the clipboard every time: 84 of 84 across the
  four setups.
- The new paste safety checks add about 25 ms. Eve's own paste step took a
  median of 0.18–0.22 seconds, compared with 0.17–0.18 seconds in beta.2.
- Quitting, cancelling, a crashed speech service, a dropped connection, and a
  target window that closes before paste all recovered without losing History.
- Memory during a 30-minute Long Dictation stayed between 1.12 and 1.15 GiB at
  peak, and fell between minutes 5 and 30 in every setup where the full window
  was recorded.

## Known limitations

- On CPU with the `small` model, the median time from stopping Quick Dictation
  to inserting text was 1.73–3.10 seconds, above the 1.5-second target. Two
  setups also exceeded 3 seconds for the slowest 5% of dictations. Nearly all
  of this time is transcription, which varies with the test machine's hardware.
- Simulated dictations matched 73.79–75.73% of names, numbers and terms
  exactly, below the 85% target. Most misses come from how the test scores
  numbers and from mislabelled test data rather than recognition errors. A
  scoring fix is planned.
- In one simulated setup, the paste helper took more than 15 seconds to start
  on a cold test machine. The first dictation in that run was saved to History
  and reported as not pasted, as designed. A rerun pasted normally. If you
  dictate within about 20 seconds of starting Eve on a slow or freshly booted
  PC, the first dictation can land in History instead of being pasted. A fix
  that ships the helper prebuilt is planned for beta.4.
- Live checks are pending for NVIDIA pack installation, failure recovery and
  CPU fallback, interrupted network downloads, microphone unplug and drivers,
  and pasting into third-party apps.
