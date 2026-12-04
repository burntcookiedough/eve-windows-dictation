# Eve v0.9.0-beta.5 release notes

Draft for the Windows beta pre-release. Verification results are pending.

After publication, get the [Windows web installer](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v0.9.0-beta.5/Eve.Web.Setup.0.9.0-beta.5.exe) from the [GitHub pre-release](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5).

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

- Installer lifecycle run `<LC_RUN>` on commit `<CAND_SHA>` passed `<PHASES_PASSED>/<PHASES_TOTAL>` phases. The gate covers upgrade, removal, and rollback from alpha.5, beta.3, and beta.4.
- History retention run `<HIST_RUN>` on the same candidate bytes reported `<RESULT>`.
- Simulated acceptance run `<SIM_RUN>` reported `<PASS>` pass / `<FAIL>` fail / `<OPEN>` open (54/4/34 in beta.4). Across four configurations it measured `<INSERTED>/<TOTAL>` insertions, `<RESTORED>/<TOTAL>` clipboard restores, and median paste overhead of `<RANGE_MS>` ms.
- Cold-start paste worked on the first attempt in `<CONFIGS_PASSED>/4` configurations. Helper ready in `<RANGE_MS>` ms on hosted runners.
- Installer and payload hash verification reported `<HASH_VERIFICATION_RESULT>`. The candidate provenance binds the `SHA256SUMS.txt` digest `<SUMS_SHA>` to `<CAND_SHA>`. The tampered-payload check reported `<TAMPER_TEST_RESULT>`.
- The `<PAIRS>` two-sentence CPU replays had `<DROPPED>` dropped, `<DOUBLED>` doubled, and `<FAILED>` failed.
- The installer measured `<WRAPPER_BYTES>` bytes, the payload `<PAYLOAD_BYTES>` bytes, and the unpacked app `<UNPACKED_BYTES>` bytes.

## Known limitations

- CPU Quick stop-to-insert p50 remains an open miss against the 1.5 s target (#157). Hosted runner measurements are pending.
- Clipboard restore still has a race when another app changes the clipboard at the same time. Native clipboard compare-and-write is tracked in #179.
- Holding modifier keys across screen lock or sleep can leave dictation hotkeys out of sync. The fix is tracked for beta.6 (#305).
- Simulated acceptance uses test audio and hosted runner desktops. Real microphones and third-party apps are outside that check.
