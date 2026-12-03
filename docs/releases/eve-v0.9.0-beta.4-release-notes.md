# Eve v0.9.0-beta.4 release notes

**Channel:** Published Windows beta pre-release.

Get the [Windows web installer](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.4/Eve.Web.Setup.0.9.0-beta.4.exe) from the [GitHub pre-release](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4).

## What's new

- The first dictation after Eve starts now pastes reliably: the paste helper ships prebuilt instead of compiling at startup (#272, #282).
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

- Installer lifecycle run 46971664977 on commit d5f2f33: all 19 phases passed, including upgrade, removal and rollback from both v0.8.2-alpha.5 and v0.9.0-beta.3.
- History retention run 46982425348 on the same candidate bytes: passed.
- Simulated acceptance run 46982432202: 54 pass / 4 fail / 34 open (beta.3: 56/8/28); 84/84 inserted exactly once and 84/84 clipboard restores across 4 configs; paste overhead median 145–160 ms (beta.3 179–216 ms).
- Cold-start paste worked on the first attempt in 4/4 configs; helper ready in 1.8–2.5 s on hosted runners (beta.3 compiled it in 2.4–7.8 s).
- Installer and payload hashes verified against `SHA256SUMS.txt`. Its SHA-256 4718e17985e6627414123c681dab4b7691de3fac5f27cbd81c695eb64a11c263 is bound to commit d5f2f33 by the candidate provenance; a tampered payload was rejected.
- Text integrity: 38 two-sentence replays on CPU with 0 dropped and 0 doubled sentences.

## Known limitations

- CPU Quick stop-to-insert p50 remains an open miss against the 1.5 s target. Hosted runners measured p50 1.58–3.23 s across the 4 configs (beta.3: 1.73–3.10 s). The fix moved to M3 (#157).
- Native clipboard compare-and-write is not in this release (#179, M3).
- Some memory and idle-CPU rows were not measurable in this run (peak memory 1.06–1.13 GiB against a 2.5 GiB limit).
- Simulated speech and runner desktops only; no real microphones or third-party apps.
