"""Check the simulated acceptance workflow without launching an app or installer."""

import os
from pathlib import Path
import subprocess

import pytest
import yaml


ROOT = Path(__file__).resolve().parents[2]
TAG = "v0.9.0-beta.3"
COMMIT = "23f123f7a2823e07e409013cdaa2312ec5e8c25b"
DIGEST = "4acb96288432d01e7d601085e1dbccb8872b932659552e63855b83c73cd6d450"


def workflow():
    path = ROOT / ".github/workflows/simulated-acceptance.yml"
    return yaml.load(path.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)


def test_pr_uses_release_pins_and_dispatch_keeps_retained_pins():
    candidate = next(step for step in workflow()["jobs"]["acceptance"]["steps"] if step.get("id") == "candidate")
    assert candidate["env"]["RELEASE_TAG"] == TAG
    assert candidate["env"]["CANDIDATE_COMMIT"] == (
        "${{ github.event_name == 'pull_request' && '" + COMMIT + "' || inputs.candidate_commit }}"
    )
    assert candidate["env"]["MANIFEST_SHA256"] == (
        "${{ github.event_name == 'pull_request' && '" + DIGEST + "' || inputs.manifest_sha256 }}"
    )
    assert candidate["env"]["CANDIDATE_RUN_ID"] == "${{ inputs.candidate_run_id }}"
    assert candidate["env"]["ARTIFACT_ID"] == "${{ inputs.artifact_id }}"
    assert "$pins.ReleaseTag = $env:RELEASE_TAG" in candidate["run"]
    assert "$pins.RunId = $env:CANDIDATE_RUN_ID" in candidate["run"]
    assert "$pins.ArtifactId = $env:ARTIFACT_ID" in candidate["run"]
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
def test_published_candidate_rejects_bad_manifest_before_extracting(tmp_path):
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

function gh {
    $directory = $args[$args.IndexOf('--dir') + 1]
    foreach ($asset in @('Eve.Web.Setup.0.9.0-beta.3.exe', 'murmur-0.9.0-beta.3-x64.nsis.7z',
        'latest.yml', 'eve-v0.9.0-beta.3-artifact-manifest.json', 'SHA256SUMS.txt',
        'SHA512SUMS.txt', 'THIRD_PARTY_NOTICES.txt')) {
        Set-Content -LiteralPath (Join-Path $directory $asset) -Value 'synthetic tampered release'
    }
    $global:LASTEXITCODE = 0
}
function Resolve-SevenZip { throw 'Reached archive extraction before digest verification' }
$root = $env:SIM_VERIFICATION_FIXTURE
try {
    Initialize-PublishedSimCandidate (Join-Path $root 'bundle') $root 'example/repo' $env:SIM_TEST_RELEASE_TAG $env:SIM_TEST_RELEASE_COMMIT $env:SIM_TEST_RELEASE_DIGEST
} catch {
    if ($_.Exception.Message -cne 'Manifest SHA-256 mismatch.') { throw }
    exit 0
}
throw 'Tampered manifest was accepted'
"""
    result = subprocess.run(
        ["pwsh", "-NoProfile", "-Command", script],
        cwd=ROOT, capture_output=True, text=True, timeout=20,
        env={**os.environ, "SIM_VERIFICATION_FIXTURE": str(tmp_path), "SIM_TEST_RELEASE_TAG": TAG,
             "SIM_TEST_RELEASE_COMMIT": COMMIT, "SIM_TEST_RELEASE_DIGEST": DIGEST},
    )
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.skipif(os.name != "nt", reason="PowerShell release verification runs on Windows")
def test_published_three_asset_candidate_rejects_bad_checksums_before_extracting(tmp_path):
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

function gh {
    $directory = $args[$args.IndexOf('--dir') + 1]
    foreach ($asset in @('Eve.Web.Setup.0.9.0-beta.4.exe', 'murmur-0.9.0-beta.4-x64.nsis.7z', 'SHA256SUMS.txt')) {
        Set-Content -LiteralPath (Join-Path $directory $asset) -Value 'synthetic tampered release'
    }
    $global:LASTEXITCODE = 0
}
function Resolve-SevenZip { throw 'Reached archive extraction before checksum verification' }
$root = $env:SIM_VERIFICATION_FIXTURE
try {
    Initialize-PublishedSimCandidate (Join-Path $root 'bundle') $root 'example/repo' 'v0.9.0-beta.4' ('a' * 40) '' ('b' * 64)
} catch {
    if ($_.Exception.Message -cne 'SHA256SUMS.txt SHA-256 mismatch.') { throw }
    exit 0
}
throw 'Tampered 3-asset release was accepted'
"""
    result = subprocess.run(
        ["pwsh", "-NoProfile", "-Command", script],
        cwd=ROOT, capture_output=True, text=True, timeout=20,
        env={**os.environ, "SIM_VERIFICATION_FIXTURE": str(tmp_path)},
    )
    assert result.returncode == 0, result.stdout + result.stderr
