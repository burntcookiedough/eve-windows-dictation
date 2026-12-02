# Eve v0.9.0-beta.4 release notes

**Channel:** Candidate Windows beta pre-release (awaiting acceptance).

After publication, get the [Windows web installer](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.4/Eve.Web.Setup.0.9.0-beta.4.exe) from the [GitHub pre-release](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4).

## What's new

- Eve ships the paste helper prebuilt so it can be ready for the first dictation after launch. Candidate startup time is pending (`<N>` ms, #282 and #272).
- Switching pages is smoother, with the animations kept (#281).
- Home has a new cactus mascot (#276).
- The installer shows a new Eve progress page (#280).
- Releases now carry three files: the web installer, the app payload, and `SHA256SUMS.txt` (#283).
- Quick dictation on CPU can finalize without waiting for an in-progress mid-session decode (#290).
- Eve recovers trailing sentences, including speech after a short detected pause (#294, #312).
- Eve waits for modifier keys to be released before pasting and resets stale key state after screen lock or sleep resume (#300).
- If a GPU model fails to load with a recognized CUDA error, Eve retries on CPU once and shows the fallback status (#303).
- Long dictation now uses a 10-minute silence timeout, and hold-to-talk Quick dictation disables silence auto-stop (#306).
- Long dictation memory checks use 60-second window medians for steadier RSS growth reporting (#309).
- The docs explain what uninstall keeps and where Eve's speech models come from (#314).
- The project site has refreshed copy, screenshots, and a dictation demo (#253, #270).
- Under the hood, release publishing uses the release ID (#274), docs and release gates were updated (#275, #307), CI and tests were hardened (#269, #278, #293, #297, #298, #299, #301, #302, #304, #311, #313, #317), and unused app and server code was removed (#291, #292).

See [Verification](#verification) for acceptance evidence and known limitations.

## Upgrade from v0.9.0-beta.3

Run the web installer in the same Windows account to keep settings, History, profiles, and the NVIDIA GPU pack. The installer needs internet access.

## Unsigned beta and Windows SmartScreen

The installer is unsigned. Check it with `Get-FileHash -Algorithm SHA256 -LiteralPath '.\Eve.Web.Setup.0.9.0-beta.4.exe'` against `SHA256SUMS.txt`, then choose **More info** → **Run anyway**.

## Verification

Acceptance is pending. Fill in the results from the verified candidate runs before publication.

- Installer lifecycle run `<LC_RUN>` on commit `<CAND_SHA>` with phase results `<status>`.
- History retention run `<HIST_RUN>` on the same candidate bytes with result `<status>`.
- Simulated acceptance run `<SIM_RUN>` with `<P>P/<F>F/<O>O`, `<n>/<n>` inserted exactly once and `<n>/<n>` clipboard restores.
- Cold-start paste on the first attempt in `<n>/4` configs with a maximum helper startup time of `<N>` ms.
- Installer and payload hashes verified against `SHA256SUMS.txt`. Its SHA-256 `<SUMS_SHA>` is bound to `<CAND_SHA>` by the candidate provenance.
- Owner upgrade from beta.3 to beta.4 with settings, History (`<before>` → `<after>`), profiles, and GPU pack retention `<status>`.

## Known limitations

- CPU Quick stop-to-insert p50 remains an open miss against the 1.5 s target. Candidate range `<x>`–`<y>` s is pending. The fix moved to M3 (#157).
- Native clipboard compare-and-write remains pending (#179).
- Literal entity accuracy `<x>`–`<y>`% against the 85% target.
- Simulated speech and runner desktops only; no real microphones or third-party apps.
- `<Any rerun job, with its reason.>`
