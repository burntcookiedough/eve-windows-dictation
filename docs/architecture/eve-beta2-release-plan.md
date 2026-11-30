# Eve v0.9.0-beta.2 release plan

[v0.9.0-beta.2](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.2) was published as a Windows pre-release on 2026-11-30
from commit `c7436adebeb46ce45d003f767cc57e2fd581e62f`. See the
[published release notes](../releases/eve-v0.9.0-beta.2-release-notes.md) for
the verification completed and the checks still pending.

The original plan below used the unsigned Windows web installer and the pinned
v0.8.2-alpha.5 upgrade and rollback baseline. The beta reuses the optional
NVIDIA pack. The exact-tag version check also verifies the CTranslate2 wheel
pin.

1. Review the preparation PR, require the four trunk CI checks and CodeRabbit
   review, and verify post-merge trunk CI. Record the full lowercase trunk
   commit SHA as `$candidate` and run `python scripts/version.py check --tag v0.9.0-beta.2`
   at that commit.
2. After the owner approves an exact-head lifecycle run and artifact retention,
   dispatch the hosted installer gate in Windows PowerShell.

   ```powershell
   gh workflow run installer-lifecycle-ci.yml --ref trunk -f "expected_commit=$candidate" -f retain_candidate=true
   ```

   Require the overall run and every phase to pass. Within seven days, download
   `eve-v0.9.0-beta.2-unsigned-candidate-qa-<run-id>`. Record its artifact ID as
   `$artifactId`, archive SHA-256 and size, seven release files, and three QA JSON
   files.
3. After the owner approves exact-artifact verification, independently hash
   the release manifest as `$manifestHash` and compare it with retained
   provenance. Verify the retained directory `$retainedDir`.

   ```powershell
   ./scripts/release-artifacts.ps1 -Mode Verify -ArtifactDir $retainedDir -ExpectedTag v0.9.0-beta.2 -ExpectedCommit $candidate -ExpectedManifestSha256 $manifestHash -AllowUnsigned
   ```

   Follow [procedure B](../development/alpha-quality-gates.md) for installed
   bytes and runtime, using the retained `qa/candidate-payload-manifest.json`.
4. After the owner approves the History run and aggregate evidence upload, set
   `$harness` to the full lowercase SHA of the reviewed trunk harness.

   ```powershell
   gh workflow run retained-history-ci.yml --ref trunk -f "expected_commit=$harness" `
     -f candidate_source=retained -f "candidate_id=$artifactId" -f "candidate_commit=$candidate" `
     -f candidate_tag=v0.9.0-beta.2 -f "expected_manifest_sha256=$manifestHash"
   ```

   Require History and settings persistence through upgrade and relaunch, and
   History retention through rollback. Record both SHAs, and retain the
   aggregate evidence within seven days. Changes to packaging inputs require
   a fresh candidate and acceptance on those bytes.
5. With owner approval and participant consent, complete the
   [physical and GPU gates](../development/alpha-quality-gates.md) against the
   [frozen beta limits](../archive/architecture/eve-beta1-release-plan.md#frozen-beta-passfail-limits).
6. After acceptance and with separate owner approval, tag the accepted commit
   and upload the seven verified assets to a prerelease draft with the
   [beta.2 notes](../releases/eve-v0.9.0-beta.2-release-notes.md). Follow the
   [protected promotion runbook](../archive/release-gates/gate-6/eve-gate-6c-publication-runbook.md) and verify
   the published downloads before updating download links.
