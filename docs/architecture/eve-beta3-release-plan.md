# Eve v0.9.0-beta.3 release plan

[v0.9.0-beta.3](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.3) was published as a Windows pre-release on 2026-12-01
from commit `23f123f7a2823e07e409013cdaa2312ec5e8c25b`. See the
[published release notes](../releases/eve-v0.9.0-beta.3-release-notes.md) for
the verification completed and the checks still pending.

The original plan below was written before publication, so its statuses are
not updated. It used the unsigned Windows web installer and the pinned
v0.8.2-alpha.5 upgrade and rollback baseline. The beta reuses the optional
NVIDIA pack. The exact-tag version check also verifies the CTranslate2 wheel
pin.

## M1 exit criteria ("M1 · beta.3 Subtract")

| Criterion | Status | Evidence / gap |
| --- | --- | --- |
| At most 12 visible settings controls | Evidenced in source tests | Verified by `Settings layout > shows at most 12 primary controls` in [`app/tests/settings-coverage.test.ts`](../../app/tests/settings-coverage.test.ts) against [`SettingsView.svelte`](../../app/src/renderer/app/views/SettingsView.svelte) and its [section components](../../app/src/renderer/app/views/settings). |
| Every Settings key has a reader | Evidenced in source tests | Verified by `Settings keys > every saved setting changes behavior somewhere in the main process` in [`app/tests/settings-coverage.test.ts`](../../app/tests/settings-coverage.test.ts), checking `DEFAULT_SETTINGS` in [`types.ts`](../../app/src/shared/types.ts) against `app/src/main/`. |
| 100% simulated clipboard restoration by default | Partial (candidate matrix pending) | `DEFAULT_SETTINGS.delivery` defaults to `'paste_keep_clipboard'` in [`types.ts`](../../app/src/shared/types.ts); unit/integration restoration is covered by [`app/tests/clipboard.test.ts`](../../app/tests/clipboard.test.ts), and [`scripts/sim_acceptance/hosted.py`](../../scripts/sim_acceptance/hosted.py) checks restoration under `paste_keep_clipboard`. Full 4-config matrix evidence on the exact beta.3 candidate bytes is pending the hosted `simulated-acceptance.yml` run. |
| `dictationMode` migration unit-tested and verified on a real upgrade | Unit-tested; real upgrade pending | Migration logic is implemented in [`settings-migration.ts`](../../app/src/main/services/settings-migration.ts), called at startup in [`settings.ts`](../../app/src/main/services/settings.ts), and unit-tested in [`app/tests/settings-migration.test.ts`](../../app/tests/settings-migration.test.ts). Real upgrade verification from an installed `v0.9.0-beta.2` profile to `v0.9.0-beta.3` cannot be evidenced until the beta.3 candidate installer is built and exercised (hosted lifecycle/History gates use `v0.8.2-alpha.5` and pre-seeded settings without `dictationMode`). The simulated-acceptance lane seeds `dictationMode: raw`, so running it on the candidate gives partial migration evidence. |
| Beta.3 client shown finding beta.4 | Unit-tested; live check blocked on beta.4 | Semver ordering and finding `v0.9.0-beta.4` from `0.9.0-beta.3` are unit-tested in [`app/tests/release-check.test.ts`](../../app/tests/release-check.test.ts), wired through [`release-check.ts`](../../app/src/main/services/release-check.ts) and [`index.ts`](../../app/src/main/index.ts). Live end-to-end verification of an installed beta.3 client finding beta.4 cannot be evidenced yet and can only be shown after `v0.9.0-beta.4` exists on GitHub Releases. |

## Candidate qualification steps

1. Review the preparation PR, require the four trunk CI checks and CodeRabbit
   review, and verify post-merge trunk CI. Record the full lowercase trunk
   commit SHA as `$candidate` and run `python scripts/version.py check --tag v0.9.0-beta.3`
   at that commit.
2. After the owner approves an exact-head lifecycle run and artifact retention,
   dispatch the hosted installer gate in Windows PowerShell.

   ```powershell
   gh workflow run installer-lifecycle-ci.yml --ref trunk -f "expected_commit=$candidate" -f retain_candidate=true
   ```

   Require the overall run and every phase to pass. Within seven days, download
   `eve-v0.9.0-beta.3-unsigned-candidate-qa-<run-id>`. Record its artifact ID as
   `$artifactId`, archive SHA-256 and size, seven release files, and three QA JSON
   files.
3. After the owner approves exact-artifact verification, independently hash
   the release manifest as `$manifestHash` and compare it with retained
   provenance. Verify the retained directory `$retainedDir`.

   ```powershell
   ./scripts/release-artifacts.ps1 -Mode Verify -ArtifactDir $retainedDir -ExpectedTag v0.9.0-beta.3 -ExpectedCommit $candidate -ExpectedManifestSha256 $manifestHash -AllowUnsigned
   ```

   Follow [procedure B](../development/alpha-quality-gates.md) for installed
   bytes and runtime, using the retained `qa/candidate-payload-manifest.json`.
4. After the owner approves the History run and aggregate evidence upload, set
   `$harness` to the full lowercase SHA of the reviewed trunk harness.

   ```powershell
   gh workflow run retained-history-ci.yml --ref trunk -f "expected_commit=$harness" `
     -f candidate_source=retained -f "candidate_id=$artifactId" -f "candidate_commit=$candidate" `
     -f candidate_tag=v0.9.0-beta.3 -f "expected_manifest_sha256=$manifestHash"
   ```

   Require History and settings persistence through upgrade and relaunch, and
   History retention through rollback. Record both SHAs, and retain the
   aggregate evidence within seven days. Changes to packaging inputs require
   a fresh candidate and acceptance on those bytes.
5. With owner approval and participant consent, complete the
   [physical and GPU gates](../development/alpha-quality-gates.md) against the
   [frozen beta limits](eve-beta1-release-plan.md#frozen-beta-passfail-limits),
   including the full simulated acceptance matrix (`simulated-acceptance.yml`).
6. After acceptance and with separate owner approval, tag the accepted commit
   and upload the seven verified assets to a prerelease draft with the
   [beta.3 notes](../releases/eve-v0.9.0-beta.3-release-notes.md). Follow the
   [protected promotion runbook](eve-gate-6c-publication-runbook.md) and verify
   the published downloads before updating download links.
