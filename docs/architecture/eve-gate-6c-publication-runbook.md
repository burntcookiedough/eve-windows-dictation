# Gate 6C publication runbook

> Originated as the v0.7.0 Gate 6C publication runbook (which used an earlier seven-asset set); updated for the current three-asset promotion flow. These steps do not authorize a new release. Current release controls are linked from
> the [documentation index](../README.md).

1. Merge the reviewed preparation PR and freeze its exact commit.
2. Run the single authorized final-head package and full lifecycle validation; stop on failure.
3. Generate the three-asset checksum set (`SHA256SUMS.txt`) and CI manifest (`eve-v<version>-artifact-manifest.json`) and rehash them independently.
4. Create the exact annotated tag only after acceptance; tag pushes do not trigger a workflow.
5. Manually create a draft release with the intended prerelease state and upload exactly the three release assets: the web installer (`Eve.Web.Setup.<version>.exe`),
   app payload (`murmur-<version>-x64.nsis.7z`), and `SHA256SUMS.txt`.
6. Record the draft's immutable numeric REST release ID, then dispatch the verifier from
   `trunk` with that release ID, exact tag, release commit, expected `SHA256SUMS.txt` SHA-256
   (`expected_sha256sums_sha256`), `allow_unsigned=true`, `accepted_name_risk=true`, and
   `publish_prerelease` matching the draft. Stable tags use `false`. Until `v1.0.0`
   ships, betas also use `false` so they show as the latest release; see the
   [release operations](../development/agent-workflow.md#release-operations). The immutable dispatch
   `github.sha` supplies the reviewed control-plane scripts; the release tag and draft
   `targetCommitish` must independently identify the accepted release commit, and the
   staged `SHA256SUMS.txt` hash must match the provenance-bound checksum digest. The
   workflow fetches the draft by release ID and downloads each of the exact three assets
   through its authenticated asset API URL; it never builds or uploads.
   GitHub requires `contents: write` on this otherwise read/download/verify-only job to
   access an existing draft release; checkout credentials remain disabled.
7. A configured `production-release` environment reviewer approves the promotion job.
   The job re-downloads and re-verifies, then publishes by the dispatch input:
   `publish_prerelease=true` gives `prerelease=true` and `latest=false`;
   `publish_prerelease=false` gives `prerelease=false` and marks the release latest.
   Only a hyphenated tag may use `true`.
8. Download public assets and compare hashes. On any mismatch stop: never move the tag or
   replace assets. Preserve evidence and follow the incident withdrawal procedure.
