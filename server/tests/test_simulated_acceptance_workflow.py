"""Check the simulated acceptance workflow without launching an app or installer."""

import os
from pathlib import Path
import subprocess

import pytest
import yaml


ROOT = Path(__file__).resolve().parents[2]
TAG = "v0.9.0-beta.4"


def workflow():
    path = ROOT / ".github/workflows/simulated-acceptance.yml"
    return yaml.load(path.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)


def test_pr_uses_release_pins_and_dispatch_keeps_retained_pins():
    candidate = next(step for step in workflow()["jobs"]["acceptance"]["steps"] if step.get("id") == "candidate")
    assert candidate["env"]["RELEASE_TAG"] == TAG
    assert candidate["env"]["CANDIDATE_COMMIT"] == "${{ inputs.candidate_commit }}"
    assert candidate["env"]["MANIFEST_SHA256"] == "${{ inputs.manifest_sha256 }}"
    assert candidate["env"]["CANDIDATE_RUN_ID"] == "${{ inputs.candidate_run_id }}"
    assert candidate["env"]["ARTIFACT_ID"] == "${{ inputs.artifact_id }}"
    assert "-ReleaseTag $env:RELEASE_TAG" in candidate["run"]
    assert "-RunId $env:CANDIDATE_RUN_ID -ArtifactId $env:ARTIFACT_ID" in candidate["run"]
    assert "-Commit $env:CANDIDATE_COMMIT -ManifestSha256 $env:MANIFEST_SHA256" in candidate["run"]
    acceptance = next(step for step in workflow()["jobs"]["acceptance"]["steps"]
                      if step.get("name") == "Run isolated acceptance")
    assert acceptance["env"]["VERIFIED_VERSION"] == "${{ steps.candidate.outputs.version }}"


def test_matrix_restores_archive_cache_seeded_by_source_manifest_digest():
    jobs = workflow()["jobs"]
    seed, acceptance = jobs["corpus"], jobs["acceptance"]
    hash_step = next(step for step in seed["steps"] if step.get("id") == "corpus-key")
    assert "Get-FileHash -LiteralPath scripts/sim_acceptance/sources.json -Algorithm SHA256" in hash_step["run"]
    assert '"key=$env:RUNNER_OS-eve-corpus-$env:SMOKE_ONLY-$digest" >> $env:GITHUB_OUTPUT' in hash_step["run"]
    seed_restore = next(step for step in seed["steps"] if step.get("id") == "corpus-cache")
    download = next(step for step in seed["steps"] if step.get("name") == "Download and hash corpus archives")
    save = next(step for step in seed["steps"] if step.get("uses", "").startswith("actions/cache/save@"))
    restore = next(step for step in acceptance["steps"] if step.get("uses", "").startswith("actions/cache/restore@"))
    prep = next(step for step in acceptance["steps"] if step.get("name") == "Prepare public corpus")
    assert acceptance["needs"] == "corpus"
    assert seed["outputs"]["cache_key"] == seed_restore["with"]["key"] == "${{ steps.corpus-key.outputs.key }}"
    assert save["with"]["key"] == "${{ steps.corpus-cache.outputs.cache-primary-key }}"
    assert restore["with"]["key"] == "${{ needs.corpus.outputs.cache_key }}"
    archive_path = "${{ runner.temp }}/eve-corpus-archives"
    assert seed_restore["with"]["path"] == save["with"]["path"] == restore["with"]["path"] == archive_path
    assert download["env"]["CORPUS_ARCHIVES"] == prep["env"]["CORPUS_ARCHIVES"] == archive_path
    assert "'--archives', $env:CORPUS_ARCHIVES" in prep["run"]
    assert "github.event_name == 'pull_request'" in acceptance["if"]


def test_trunk_push_warms_smoke_corpus_cache_key_and_verifies_digest():
    seed = workflow()["jobs"]["corpus"]
    hash_step = next(step for step in seed["steps"] if step.get("id") == "corpus-key")
    assert '"smoke_key=$env:RUNNER_OS-eve-corpus-true-$digest" >> $env:GITHUB_OUTPUT' in hash_step["run"]
    smoke_lookup = next(step for step in seed["steps"] if step.get("id") == "smoke-corpus-cache")
    assert smoke_lookup["if"] == "github.event_name == 'push'"
    assert smoke_lookup["with"]["key"] == "${{ steps.corpus-key.outputs.smoke_key }}"
    assert smoke_lookup["with"]["lookup-only"] == "true"
    prep_smoke = next(step for step in seed["steps"] if step.get("name") == "Prepare smoke corpus archives")
    assert prep_smoke["if"] == "github.event_name == 'push' && steps.smoke-corpus-cache.outputs.cache-hit != 'true'"
    assert "--download-only --config close-quiet --smoke" in prep_smoke["run"]
    save_smoke = next(step for step in seed["steps"] if step.get("name") == "Save verified smoke corpus archives")
    assert save_smoke["if"] == "github.event_name == 'push' && steps.smoke-corpus-cache.outputs.cache-hit != 'true'"
    assert save_smoke["with"]["key"] == "${{ steps.corpus-key.outputs.smoke_key }}"
    assert save_smoke["with"]["path"] == "${{ runner.temp }}/eve-corpus-archives"


@pytest.mark.skipif(os.name != "nt", reason="PowerShell release verification runs on Windows")
def test_published_candidate_requires_verification_before_extracting(tmp_path):
    script = r"""
$ErrorActionPreference = 'Stop'
$script:RepoRoot = $PWD.Path
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(
    (Join-Path $script:RepoRoot 'scripts/sim_acceptance/install.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Installer harness failed to parse' }
$download = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -eq 'Initialize-PublishedSimCandidate'
}, $true)
if (-not $download) { throw 'Published release verification is missing' }
Invoke-Expression $download.Extent.Text

. (Join-Path $script:RepoRoot 'scripts/installer-candidate-artifacts.ps1')
function Download-VerifiedBaseline {
    param($Baseline, $Destination)
    if ($Baseline.Tag -cne $env:SIM_TEST_RELEASE_TAG -or -not (Test-Path -LiteralPath $Destination -PathType Container)) {
        throw 'Incorrect release verification inputs.'
    }
    throw 'Synthetic checksum verification failure.'
}
function Resolve-SevenZip { throw 'Reached archive extraction before digest verification' }
$root = $env:SIM_VERIFICATION_FIXTURE
$baseline = Get-UpgradeBaselines | Where-Object Tag -CEQ $env:SIM_TEST_RELEASE_TAG
try {
    Initialize-PublishedSimCandidate (Join-Path $root 'bundle') $root $baseline
} catch {
    if ($_.Exception.Message -cne 'Synthetic checksum verification failure.') { throw }
    exit 0
}
throw 'Release was accepted after failed verification'
"""
    result = subprocess.run(
        ["pwsh", "-NoProfile", "-Command", script],
        cwd=ROOT, capture_output=True, text=True, timeout=20,
        env={**os.environ, "SIM_VERIFICATION_FIXTURE": str(tmp_path), "SIM_TEST_RELEASE_TAG": TAG},
    )
    assert result.returncode == 0, result.stdout + result.stderr
