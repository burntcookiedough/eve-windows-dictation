# Eve v0.9.0-beta.5 release plan

Published 2026-12-04 as GitHub release `468731231`, first as a prerelease by steps 14–16 below; the owner then marked it Latest
([v0.9.0-beta.5](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5)).
The three public assets are `Eve.Web.Setup.0.9.0-beta.5.exe`, `murmur-0.9.0-beta.5-x64.nsis.7z`,
and `SHA256SUMS.txt`.
[`release.yml`](../../.github/workflows/release.yml) verifies the published asset
set against `expected_sha256sums_sha256`. The beta reuses the optional NVIDIA
GPU pack, and the exact-tag version check verifies the CTranslate2 wheel pin.
See the [published release notes](../releases/eve-v0.9.0-beta.5-release-notes.md)
and the [beta.4 verification results](../releases/eve-v0.9.0-beta.4-release-notes.md).

## Pre-gate checks

1. Fetch and confirm `origin/trunk` matches the reviewed candidate commit `<CAND_SHA>`.
2. Run `python scripts/version.py check --tag v0.9.0-beta.5` at `<CAND_SHA>` and confirm every required trunk check is green (`gh run list --commit <CAND_SHA>`).
3. Confirm `git ls-remote origin refs/tags/v0.9.0-beta.5` is empty and `gh release list --limit 10` has no `v0.9.0-beta.5` entry.

## Ordered gate sequence

Run the commands from the repository clone root. Replace placeholders with their recorded literal values.

1. **Lifecycle + retain.** `gh workflow run installer-lifecycle-ci.yml --ref trunk -f expected_commit=<CAND_SHA> -f retain_candidate=true`
   Builds from `<CAND_SHA>` and exercises install, upgrade, removal, and rollback from the three published baselines (`v0.8.2-alpha.5`, `v0.9.0-beta.3`, and `v0.9.0-beta.4`), plus clean install and removal. Require all 24 phases to pass. Record the run ID `<LC_RUN>` and verify the rest of the gates within the 7-day artifact retention window.
2. **Find the artifact.** `gh api repos/burntcookiedough/eve-windows-dictation/actions/runs/<LC_RUN>/artifacts --jq '.artifacts[] | [.id, .name, .size_in_bytes, .digest] | @tsv'`
   Record `<ART_ID>`, archive size, and digest for `eve-v0.9.0-beta.5-unsigned-candidate-qa-<LC_RUN>`.
3. **Download.** `gh run download <LC_RUN> -n eve-v0.9.0-beta.5-unsigned-candidate-qa-<LC_RUN> -D E:/Temp/eve-beta5/cand-<LC_RUN>`
   Expect 4 root files (`Eve.Web.Setup.0.9.0-beta.5.exe`, `murmur-0.9.0-beta.5-x64.nsis.7z`, `SHA256SUMS.txt`, `eve-v0.9.0-beta.5-artifact-manifest.json`) plus 3 JSON files under `qa/`. Stop if any `latest.yml`, `SHA512SUMS`, or notices file appears.
4. **Hash the anchors.** Hash `eve-v0.9.0-beta.5-artifact-manifest.json` (`<MANIFEST_SHA>`) and `SHA256SUMS.txt` (`<SUMS_SHA>`) with `Get-FileHash -Algorithm SHA256`. Require provenance `commit`, `runId`, `manifestSha256`, and `checksumsSha256` to match the recorded values, and `build.signed` to be false. The manifest's checksum entry must also match `<SUMS_SHA>`.
5. **Verify the retained set.** `./scripts/release-artifacts.ps1 -Mode Verify -ArtifactDir E:/Temp/eve-beta5/cand-<LC_RUN> -ExpectedTag v0.9.0-beta.5 -ExpectedCommit <CAND_SHA> -ExpectedManifestSha256 <MANIFEST_SHA> -AllowUnsigned`
   Proves the manifest binds tag, commit, and version to the 3 asset digests and `NotSigned` wrapper. Follow [procedure B](../development/alpha-quality-gates.md) on `qa/candidate-payload-manifest.json`.
6. **Stage the 3 release files.** Copy only `Eve.Web.Setup.0.9.0-beta.5.exe`, `murmur-0.9.0-beta.5-x64.nsis.7z`, and `SHA256SUMS.txt` into `E:/Temp/eve-beta5/release`, then run `./scripts/release-artifacts.ps1 -Mode VerifyRelease -ArtifactDir E:/Temp/eve-beta5/release -ExpectedTag v0.9.0-beta.5 -ExpectedChecksumsSha256 <SUMS_SHA> -AllowUnsigned`.
7. **Negative control.** Copy the staged directory to `E:/Temp/eve-beta5/negative`, append one byte to the `.7z` copy, and run the step 6 command on that directory. Require `SHA256 checksum mismatch`.
8. **History gate.** `gh workflow run retained-history-ci.yml --ref trunk -f expected_commit=<HARNESS_SHA> -f candidate_source=retained -f candidate_id=<ART_ID> -f candidate_commit=<CAND_SHA> -f candidate_tag=v0.9.0-beta.5 -f expected_manifest_sha256=<MANIFEST_SHA>`
   Set `<HARNESS_SHA>` to trunk HEAD at dispatch. Require seeded History, settings, profile, cache, and GPU-pack evidence across upgrade, relaunch, and rollback for all three baselines on the same artifact ZIP digest and manifest. Record `<HIST_RUN>`.
9. **Sim full matrix.** `gh workflow run simulated-acceptance.yml --ref trunk -f candidate_run_id=<LC_RUN> -f artifact_id=<ART_ID> -f candidate_commit=<CAND_SHA> -f manifest_sha256=<MANIFEST_SHA> -f smoke_only=false`
   Dispatch alongside the History gate. The run exercises four CPU configs (`far-quiet`, `far-moderate`, `close-moderate`, `close-quiet`), including cold paste-helper startup (#272), delivery, clipboard restore, History, and latency and entity metrics. Record `<SIM_RUN>`.
10. **Score.** Save the original History artifact ZIP and its GitHub artifact API metadata per the [offline scoring guide](../../scripts/sim_acceptance/README.md#offline-scoring). Download the four evidence JSON files with `gh run download <SIM_RUN> -D E:/Temp/eve-beta5/sim-<SIM_RUN>`, then run `uv run --no-project --with rapidfuzz python -I scripts/sim_acceptance/score.py <4 evidence JSON files> --output E:/Temp/eve-beta5/sim-<SIM_RUN>/acceptance.md --candidate <LC_RUN> <ART_ID> <CAND_SHA> <MANIFEST_SHA> --lifecycle-run <LC_RUN> --history-run <HIST_RUN> --history-evidence <original History ZIP> --history-metadata <History artifact metadata JSON>` against the [frozen beta limits](eve-beta1-release-plan.md#frozen-beta-passfail-limits).
11. **Text-integrity replay (#312).** Follow the [manual sentence-pair gate](../../scripts/sim_acceptance/README.md#local-headless-sentence-pair-gate) to start a CPU dev server with the `small` model at `<CAND_SHA>`. Once ready, run `python scripts/sim_acceptance/replay.py --sentence-pairs <port> --manifest '<corpus-manifest>' --output '<scratch>/sentence-pairs.json'`. Require exit 0 and verify `pairs == 38` and zero `dropped`, `doubled`, and `failed` in the JSON summary. Record the JSON counts in the beta.5 release notes.
12. **Ship decision.** Apply the acceptance criteria below and record the owner's decision.
13. **Final notes.** Fill the [beta.5 release notes](../releases/eve-v0.9.0-beta.5-release-notes.md) with the verified measurements.
14. **Tag and draft.** After owner approval, create and verify annotated tag `v0.9.0-beta.5` at `<CAND_SHA>`. Create one prerelease draft targeting that commit with the three staged files. Verify its tag, target, prerelease flag, and asset list, then record `<RELEASE_ID>`. Follow the [release operation rules](../development/agent-workflow.md#release-operations).
15. **Promote.** Dispatch `release.yml` on trunk with `tag=v0.9.0-beta.5`, `expected_commit=<CAND_SHA>`, `expected_sha256sums_sha256=<SUMS_SHA>`, `expected_release_id=<RELEASE_ID>`, `allow_unsigned=true`, `accepted_name_risk=true`, and `publish_prerelease=true`. Approve the `production-release` job after the draft verification passes.
16. **Verify public bytes.** Confirm the same release ID is public and marked as a prerelease with three assets. Download them into a fresh directory, rerun `-Mode VerifyRelease` with `<SUMS_SHA>`, and compare each file hash with the staged copy. Confirm `v0.7.0` remains the latest stable release.

## Acceptance criteria

- Require all lifecycle phases, retained artifact checks and the negative control to pass. Require History to pass on the same `<ART_ID>` and `<MANIFEST_SHA>`.
- Require each Quick and Long trial across all four configs to insert exactly once, restore the clipboard, and match History. Compare every scored row with beta.4 (54 PASS, 4 FAIL, 34 OPEN). Any PASS-to-FAIL regression blocks publication unless the owner signs off.
- Require zero `warmup-paste-skipped-before-helper` and `helper_unready` results on the first attempt of every config. Verify the warmup logs report readiness for both helper channels and repeat the log check for the close-quiet TLS interrupt case. Require no startup error or diagnostics lines. Record maximum `spawnToReadyMs` per config and flag values over 1000 ms.
- Record median paste overhead per config against beta.4's 145–160 ms. Record CPU Quick stop-to-insert p50 and p95 against the frozen 1500 ms and 3000 ms limits. Disclose the #157 p50 miss and flag any config worse than beta.4's 3.23 s maximum.
- Compare known misses with the beta.4 results. Report literal entity accuracy alongside the 85% target. Disclose any remaining misses.
- Require the step 11 replay to report exactly 38 sentence pairs with zero dropped, doubled, or failed results. CI unit tests cover three-sentence boundaries (#294, #312).
- Record installer, payload, and unpacked sizes. Review payload or unpacked growth above 5% versus beta.4 (212,344,307 B and 762,119,746 B, respectively). The beta.4 wrapper was 683,199 B.
- Rerun a failed job at most once for a known harness flake and disclose the rerun in the notes. A first-attempt cold-start failure blocks this beta.
