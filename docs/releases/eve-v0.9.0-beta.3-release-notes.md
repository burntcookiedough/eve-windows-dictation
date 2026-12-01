# Eve v0.9.0-beta.3 release notes

**Status:** Windows beta candidate, awaiting acceptance.

## Changes since v0.9.0-beta.2

- **More reliable pasting:**
  - The paste helper warms up during startup and uses longer timeouts,
    measured under full CPU load, to reduce false "not pasted" failures on a
    busy computer. A late reply to a read-only clipboard or window query no
    longer kills the helper.
  - Eve reports accurate delivery status. After you stop, Eve brings the window
    you started in back to the front only within about 3 seconds of the
    transcript arriving, and only if you haven't switched windows since you
    stopped. If you switched away before stopping and stayed there, Eve can
    still bring that window back within those 3 seconds. Otherwise the text is
    kept in History and Eve says it was not pasted.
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

## Acceptance and known limitations

<!-- TODO: Fill in acceptance results and known limitations after the beta.3 candidate gates run. -->
TODO: Installer lifecycle, retained History, simulated acceptance, and physical Windows acceptance checks have not yet run for this candidate. Fill in this section with measured gate results and known limitations before publishing.
