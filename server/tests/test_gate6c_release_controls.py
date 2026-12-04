"""Static guards for the no-rebuild Gate 6C release promotion path."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest


ROOT = Path(__file__).resolve().parents[2]
RELEASE_COMMIT = "d03c7eab7e3e10afc2f62662d25ccd63427c22e9"


def _digest(path: Path, algorithm: str) -> str:
    digest = hashlib.new(algorithm)
    digest.update(path.read_bytes())
    return digest.hexdigest()


def _signed_wrapper_fixture() -> bytes:
    where_exe = shutil.which("where.exe")
    assert where_exe, "The signed Windows where.exe fixture is required."
    return Path(where_exe).read_bytes()


def _write_release_fixture(
    directory: Path, *, include_manifest: bool = True, version: str = "1.2.3"
) -> tuple[str, str]:
    binary_files = {
        f"Eve.Web.Setup.{version}.exe": _signed_wrapper_fixture(),
        f"murmur-{version}-x64.nsis.7z": b"payload fixture",
    }
    for name, content in binary_files.items():
        (directory / name).write_bytes(content)

    checksums_path = directory / "SHA256SUMS.txt"
    lines = [f"{_digest(directory / name, 'sha256')} *{name}" for name in binary_files]
    checksums_path.write_text("\n".join(lines) + "\n", encoding="ascii")
    checksums_sha256 = _digest(checksums_path, "sha256")

    if not include_manifest:
        return "", checksums_sha256

    asset_names = (*binary_files, "SHA256SUMS.txt")
    manifest = {
        "schema": 1,
        "tag": "v1.2.3",
        "commit": RELEASE_COMMIT,
        "version": "1.2.3",
        "assets": [
            {
                "name": name,
                "bytes": (directory / name).stat().st_size,
                "sha256": _digest(directory / name, "sha256"),
            }
            for name in asset_names
        ],
    }
    manifest_path = directory / "eve-v1.2.3-artifact-manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    return _digest(manifest_path, "sha256"), checksums_sha256


def _verify_release_fixture(
    directory: Path, manifest_sha256: str
) -> subprocess.CompletedProcess[str]:
    pwsh = shutil.which("pwsh")
    assert pwsh, "PowerShell 7 is required for release-control tests."
    return subprocess.run(
        [
            pwsh,
            "-NoProfile",
            "-File",
            str(ROOT / "scripts" / "release-artifacts.ps1"),
            "-Mode",
            "Verify",
            "-ArtifactDir",
            str(directory),
            "-ExpectedTag",
            "v1.2.3",
            "-ExpectedCommit",
            RELEASE_COMMIT,
            "-ExpectedManifestSha256",
            manifest_sha256,
        ],
        check=False,
        capture_output=True,
        text=True,
    )


def _verify_public_release_fixture(
    directory: Path, checksums_sha256: str
) -> subprocess.CompletedProcess[str]:
    pwsh = shutil.which("pwsh")
    assert pwsh, "PowerShell 7 is required for release-control tests."
    return subprocess.run(
        [
            pwsh,
            "-NoProfile",
            "-File",
            str(ROOT / "scripts" / "release-artifacts.ps1"),
            "-Mode",
            "VerifyRelease",
            "-ArtifactDir",
            str(directory),
            "-ExpectedTag",
            "v1.2.3",
            "-ExpectedChecksumsSha256",
            checksums_sha256,
        ],
        check=False,
        capture_output=True,
        text=True,
    )


def _create_release_fixture(directory: Path) -> subprocess.CompletedProcess[str]:
    pwsh = shutil.which("pwsh")
    assert pwsh, "PowerShell 7 is required for release-control tests."
    return subprocess.run(
        [
            pwsh,
            "-NoProfile",
            "-File",
            str(ROOT / "scripts" / "release-artifacts.ps1"),
            "-Mode",
            "Create",
            "-ArtifactDir",
            str(directory),
            "-ExpectedTag",
            "v1.2.3",
            "-ExpectedCommit",
            RELEASE_COMMIT,
        ],
        check=False,
        capture_output=True,
        text=True,
    )


def test_explicit_empty_measurement_directory_fails(tmp_path: Path) -> None:
    pwsh = shutil.which("pwsh")
    assert pwsh, "PowerShell 7 is required for release-control tests."
    result = subprocess.run(
        [
            pwsh,
            "-NoProfile",
            "-File",
            str(ROOT / "scripts" / "measure-package-footprint.ps1"),
            "-ArtifactDir",
            str(tmp_path),
            "-AsJson",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode != 0
    assert "No .7z or .exe installer artifacts" in result.stderr


def test_default_measurement_scans_only_nsis_web_outputs(tmp_path: Path) -> None:
    pwsh = shutil.which("pwsh")
    assert pwsh, "PowerShell 7 is required for release-control tests."
    nsis_web = tmp_path / "app" / "release" / "nsis-web"
    unpacked = tmp_path / "app" / "release" / "win-unpacked"
    nsis_web.mkdir(parents=True)
    unpacked.mkdir(parents=True)
    (nsis_web / "Eve.Web.Setup.exe").write_bytes(b"installer")
    (nsis_web / "murmur-x64.nsis.7z").write_bytes(b"payload")
    (unpacked / "Eve.exe").write_bytes(b"unpacked application")

    result = subprocess.run(
        [
            pwsh,
            "-NoProfile",
            "-File",
            str(ROOT / "scripts" / "measure-package-footprint.ps1"),
            "-RepositoryRoot",
            str(tmp_path),
            "-AsJson",
        ],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr
    artifacts = json.loads(result.stdout)["installerArtifacts"]
    assert {artifact["name"] for artifact in artifacts} == {
        "Eve.Web.Setup.exe",
        "murmur-x64.nsis.7z",
    }


def test_default_measurement_does_not_accept_only_win_unpacked_exe(
    tmp_path: Path,
) -> None:
    pwsh = shutil.which("pwsh")
    assert pwsh, "PowerShell 7 is required for release-control tests."
    unpacked = tmp_path / "app" / "release" / "win-unpacked"
    unpacked.mkdir(parents=True)
    (unpacked / "Eve.exe").write_bytes(b"unpacked application")

    result = subprocess.run(
        [
            pwsh,
            "-NoProfile",
            "-File",
            str(ROOT / "scripts" / "measure-package-footprint.ps1"),
            "-RepositoryRoot",
            str(tmp_path),
            "-AsJson",
        ],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode != 0
    assert "No .7z or .exe installer artifacts" in result.stderr


def test_release_workflow_is_manual_and_never_builds_or_uploads() -> None:
    workflow = (ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8")
    dispatch_block = workflow.split("workflow_dispatch:", 1)[1].split("permissions:", 1)[0]
    risk_gate_step = workflow.split("- name: Require explicit risk gates", 1)[1].split(
        "- name: Download existing draft assets only", 1
    )[0]
    assert dispatch_block
    assert "push:" not in workflow
    for forbidden in ("package:win", "electron-builder", "bun install", "softprops/action-gh-release", "gh release upload", "gh release create"):
        assert forbidden not in workflow
    assert "production-release" in workflow
    assert "allow_unsigned" in workflow
    assert "accepted_name_risk" in workflow
    assert "publish_prerelease:" in dispatch_block
    allow_block = workflow.split("allow_unsigned:", 1)[1].split("accepted_name_risk:", 1)[0]
    name_block = workflow.split("accepted_name_risk:", 1)[1].split("permissions:", 1)[0]
    assert "default: false" in allow_block
    assert "default: false" in name_block
    assert "draft=false" in workflow
    assert "PUBLISH_PRERELEASE: ${{ inputs.publish_prerelease }}" in risk_gate_step
    assert "A stable tag cannot be published as a prerelease." in risk_gate_step


def test_release_asset_contract_and_notice_generator_are_tracked() -> None:
    artifacts = (ROOT / "scripts/release-artifacts.ps1").read_text(encoding="utf-8")
    notices = (ROOT / "scripts/generate-third-party-notices.ps1").read_text(encoding="utf-8")
    for name in ("Eve.Web.Setup.$version.exe", "murmur-$version-x64.nsis.7z", "SHA256SUMS.txt"):
        assert name in artifacts
    for dropped in ("latest.yml", "SHA512SUMS.txt", "THIRD_PARTY_NOTICES.txt"):
        assert dropped not in artifacts
    assert "Asset exceeds 2.10 GB safety ceiling" in artifacts
    assert "NSIS-web payload exceeds 2.05 GB release target" in artifacts
    assert "NotSigned" in artifacts
    assert "Authenticode must be Valid when allow_unsigned=false" in artifacts
    assert "Manifest schema, format, tag, commit, or version mismatch." in artifacts
    assert "SHA256SUMS.txt SHA-256 mismatch." in artifacts
    assert "Unclassified shipped component" in notices
    assert "THIRD_PARTY_INVENTORY.json" in notices
    assert "Get-ChildItem $dist.FullName -Recurse -File" in notices
    assert "the mit license" in notices.lower()
    assert "$Matches[1].Trim()" in notices
    assert "ToLowerInvariant" in notices
    assert "unknown|none|n/?a" in notices
    assert "$isBsd3" in notices
    assert "neither the name.*endorse or promote" in notices
    assert "Reviewed override SHA-256 mismatch" in notices
    assert "Get-StableSource" in notices
    assert "Packaged native DLL inventory is empty." in notices
    assert "Configured native notice absent from packaged DLL inventory" in notices
    assert "onnx='(?i)onnx'" in notices


def test_release_workflow_maps_inputs_and_preserves_release_boundaries() -> None:
    workflow = (ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8")
    verify_draft = workflow.split("  verify-draft:\n", 1)[1].split("\n  promote:", 1)[0]
    assert "permissions:\n      contents: write" in verify_draft
    for forbidden in (
        "gh release edit",
        "gh release upload",
        "gh release create",
        "gh release delete",
        "gh api --method",
        "gh api -X",
        "curl.exe -X",
        "curl.exe --request",
        "--data",
        "--form",
        "git tag",
        "git update-ref",
        "git replace",
        "git push",
    ):
        assert forbidden not in verify_draft
    assert workflow.count("persist-credentials: false") == 2
    assert workflow.count("ref: ${{ github.sha }}") == 2
    assert "ref: ${{ inputs.expected_commit }}" not in workflow
    assert workflow.count("$head -ne $env:GITHUB_SHA") == 2
    assert workflow.count("$env:GITHUB_REF -ne 'refs/heads/trunk'") == 2
    assert workflow.count("Release tag commit does not match ExpectedCommit.") == 2
    assert "expected_release_id:" in workflow
    assert workflow.count("$env:EXPECTED_RELEASE_ID -notmatch '^[1-9][0-9]*$'") == 2
    assert workflow.count('gh api "repos/${{ github.repository }}/releases/$env:EXPECTED_RELEASE_ID"') == 3
    assert workflow.count("[string]$release.id -ne $env:EXPECTED_RELEASE_ID") == 2
    assert workflow.count("$release.tag_name -ne $env:TAG") == 2
    assert workflow.count("$release.target_commitish -ne $env:EXPECTED_COMMIT") == 2
    duplicate_tag_query = 'gh api --paginate "repos/${{ github.repository }}/releases?per_page=100" --jq \'.[] | {id: .id, tag_name: .tag_name}\''
    assert verify_draft.count(duplicate_tag_query) == 1
    prerelease_check = (
        "[bool]$release.prerelease -ne ($env:PUBLISH_PRERELEASE -eq 'true')"
    )
    assert verify_draft.count(prerelease_check) == 1
    assert workflow.count("$assets.Count -ne $expectedNames.Count") == 2
    assert workflow.count("'Accept: application/octet-stream'") == 2
    assert workflow.count('"Authorization: Bearer $env:GH_TOKEN"') == 2
    assert workflow.count("--output (Join-Path release-assets $asset.name)") == 2
    assert workflow.count("$download.Length -ne [int64]$asset.size") == 2
    assert workflow.count("$downloadDigest -ne $asset.digest") == 2
    verifier = "& .\\scripts\\release-artifacts.ps1 -Mode VerifyRelease"
    assert workflow.count(verifier) == 2
    assert "Artifact verification failed." not in workflow
    assert "Artifact re-verification failed." not in workflow
    verify_checksums_step = workflow.split(
        "- name: Verify draft checksums and artifacts", 1
    )[1].split("\n  promote:", 1)[0]
    assert "$ErrorActionPreference = 'Stop'" in verify_checksums_step
    assert "EXPECTED_COMMIT" not in verify_checksums_step
    assert verifier in verify_checksums_step
    promote_step = workflow.split(
        "- name: Re-download and reverify after approval", 1
    )[1].split("- name: Publish the existing verified draft only", 1)[0]
    assert (
        "EXPECTED_RELEASE_ID: ${{ inputs.expected_release_id }}" in promote_step
    )
    assert "PUBLISH_PRERELEASE: ${{ inputs.publish_prerelease }}" in promote_step
    assert promote_step.count(prerelease_check) == 1
    assert promote_step.count(duplicate_tag_query) == 1
    assert "$ErrorActionPreference = 'Stop'" in promote_step
    assert verifier in promote_step
    assert "gh release view" not in workflow
    assert "gh release download" not in workflow
    assert "gh release edit" not in workflow
    assert "EXPECTED_SHA256SUMS_SHA256" in workflow
    assert "-AllowUnsigned:($env:ALLOW_UNSIGNED -eq 'true')" in workflow
    publish_step = workflow.split(
        "- name: Publish the existing verified draft only", 1
    )[1]
    assert "EXPECTED_COMMIT: ${{ inputs.expected_commit }}" in publish_step
    assert "EXPECTED_RELEASE_ID: ${{ inputs.expected_release_id }}" in publish_step
    assert "PUBLISH_PRERELEASE: ${{ inputs.publish_prerelease }}" in publish_step
    assert 'gh api -X PATCH "repos/${{ github.repository }}/releases/$env:EXPECTED_RELEASE_ID"' in publish_step
    assert "-F draft=false -F prerelease=true -f make_latest=false" in publish_step
    assert "-F draft=false -F prerelease=false -f make_latest=true" in publish_step
    assert "$published.draft -ne $false" in publish_step
    assert "$published.tag_name -ne $env:TAG" in publish_step
    assert "$verifiedDigest -ne $asset.digest" in publish_step
    assert "gh release upload" not in workflow
    assert "gh release create" not in workflow


def test_packaged_resource_and_runtime_harness_guards() -> None:
    package = (ROOT / "app/package.json").read_text(encoding="utf-8")
    verify = (ROOT / "scripts/release-verify.ps1").read_text(encoding="utf-8")
    assert '"package": "bun run notices:generate && bun run build && electron-builder"' in package
    assert '"to": "legal"' in package
    assert ".runtime\\python.exe" in verify
    assert "import faster_whisper, ctranslate2" in verify
    assert "nemo.collections.asr" not in verify
    assert "Unsupported model-runtime packages" in verify
    assert 'src\\transcription\\engines\\nemotron.py' in verify
    assert 'src\\transcription\\nemotron_runtime.py' in verify
    assert "discover_models" in verify
    assert "discover_engines" not in verify
    assert 'Remove-Item -Path "env:$key"' in verify


def test_release_artifacts_verify_release_accepts_three_asset_release(
    tmp_path: Path,
) -> None:
    _, checksums_sha256 = _write_release_fixture(tmp_path, include_manifest=False)
    result = _verify_public_release_fixture(tmp_path, checksums_sha256)
    assert result.returncode == 0, result.stdout + result.stderr


def test_release_artifacts_create_generates_and_verifies_manifest_from_three_inputs(
    tmp_path: Path,
) -> None:
    manifest_path = tmp_path / "eve-v1.2.3-artifact-manifest.json"
    _write_release_fixture(tmp_path, include_manifest=False)

    create = _create_release_fixture(tmp_path)

    assert create.returncode == 0, create.stdout + create.stderr
    assert manifest_path.is_file()
    verify = _verify_release_fixture(tmp_path, _digest(manifest_path, "sha256"))
    assert verify.returncode == 0, verify.stdout + verify.stderr


@pytest.mark.parametrize(
    ("mutate", "expected_error"),
    [
        (
            lambda d: "0" * 64,
            "SHA256SUMS.txt SHA-256 mismatch.",
        ),
        (
            lambda d: (d / "SHA256SUMS.txt").write_text(
                (d / "SHA256SUMS.txt").read_text(encoding="ascii").splitlines()[0] + "\n",
                encoding="ascii",
            )
            and None,
            "missing one or more required release files",
        ),
        (
            lambda d: (d / "murmur-1.2.3-x64.nsis.7z").write_bytes(b"tampered payload")
            and None,
            "SHA256 checksum mismatch: murmur-1.2.3-x64.nsis.7z",
        ),
        (
            lambda d: (d / "latest.yml").write_text("version: 1.2.3\n", encoding="utf-8")
            and None,
            "Release asset allowlist mismatch",
        ),
        (
            lambda d: (d / "murmur-1.2.3-x64.nsis.7z").rename(
                d / "murmur-1.2.3-x64.NSIS.7z"
            )
            and None,
            "Release asset allowlist mismatch",
        ),
    ],
)
def test_release_artifacts_verify_release_rejects_tampered_or_extra_assets(
    tmp_path: Path, mutate, expected_error: str
) -> None:
    _write_release_fixture(tmp_path, include_manifest=False)
    override_digest = mutate(tmp_path)
    target_digest = (
        override_digest
        if isinstance(override_digest, str)
        else _digest(tmp_path / "SHA256SUMS.txt", "sha256")
    )
    result = _verify_public_release_fixture(tmp_path, target_digest)
    assert result.returncode != 0
    assert expected_error in result.stdout + result.stderr


def _extract_release_step_script(step_name: str) -> str:
    workflow = (ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8")
    step_block = workflow.split(f"- name: {step_name}\n", 1)[1]
    run_block = step_block.split("        run: |\n", 1)[1]
    lines: list[str] = []
    for line in run_block.splitlines():
        if line and not line.startswith("          "):
            break
        lines.append(line[10:] if line.startswith("          ") else "")
    return "\n".join(lines).replace(
        "${{ github.repository }}", "burntcookiedough/eve-windows-dictation"
    )


def _release_assets_payload(directory: Path) -> list[dict[str, object]]:
    assets: list[dict[str, object]] = []
    for index, path in enumerate(sorted(directory.iterdir()), start=1):
        asset_id = 1000 + index
        assets.append(
            {
                "id": asset_id,
                "name": path.name,
                "size": path.stat().st_size,
                "state": "uploaded",
                "digest": f"sha256:{_digest(path, 'sha256')}",
                "url": f"https://api.github.com/repos/burntcookiedough/eve-windows-dictation/releases/assets/{asset_id}",
            }
        )
    return assets


def _run_release_step_with_gh_stub(
    tmp_path: Path,
    *,
    workdir: Path,
    script: str,
    env_vars: dict[str, str],
    gh_responses: dict[str, object],
    fixture_dir: Path | None = None,
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    pwsh = shutil.which("pwsh")
    assert pwsh, "PowerShell 7 is required for release-control tests."
    responses_file = tmp_path / "gh-responses.json"
    responses_file.write_text(json.dumps(gh_responses), encoding="utf-8")
    calls_file = tmp_path / "gh-calls.log"
    calls_file.write_text("", encoding="utf-8")
    step_file = tmp_path / "step.ps1"
    step_file.write_text(script, encoding="utf-8")
    harness_file = tmp_path / "harness.ps1"
    fixture_dir_literal = str(fixture_dir or workdir).replace("'", "''")
    harness_file.write_text(
        "\n".join(
            [
                "$ErrorActionPreference = 'Stop'",
                f"$global:ghTestResponses = Get-Content -LiteralPath '{str(responses_file).replace(chr(39), chr(39)*2)}' -Raw | ConvertFrom-Json",
                f"$global:ghTestCallsFile = '{str(calls_file).replace(chr(39), chr(39)*2)}'",
                f"$global:ghTestFixtureDir = '{fixture_dir_literal}'",
                "function global:gh {",
                "  $joined = ($args | ForEach-Object { [string]$_ }) -join ' '",
                "  Add-Content -LiteralPath $global:ghTestCallsFile -Value $joined",
                "  if ($args -contains '-X' -and $args -contains 'PATCH') {",
                "    $global:LASTEXITCODE = 0",
                "    return ($global:ghTestResponses.patch | ConvertTo-Json -Depth 10 -Compress)",
                "  }",
                "  if ($args -contains '--paginate') {",
                "    $global:LASTEXITCODE = 0",
                "    foreach ($entry in @($global:ghTestResponses.list)) {",
                "      $entry | ConvertTo-Json -Depth 5 -Compress",
                "    }",
                "    return",
                "  }",
                "  $endpoint = [string]$args[-1]",
                "  if ($endpoint -like '*/git/ref/tags/*') {",
                "    $global:LASTEXITCODE = 0",
                "    return ($global:ghTestResponses.tag_ref | ConvertTo-Json -Depth 10 -Compress)",
                "  }",
                "  $global:LASTEXITCODE = 0",
                "  return ($global:ghTestResponses.release_get | ConvertTo-Json -Depth 10 -Compress)",
                "}",
                "function global:curl.exe {",
                "  $outIdx = [Array]::IndexOf($args, '--output')",
                "  if ($outIdx -lt 0 -or ($outIdx + 1) -ge $args.Count) { throw 'Missing --output in curl stub' }",
                "  $dest = [string]$args[$outIdx + 1]",
                "  $name = Split-Path -Leaf $dest",
                "  Copy-Item -LiteralPath (Join-Path $global:ghTestFixtureDir $name) -Destination $dest -Force",
                "  $global:LASTEXITCODE = 0",
                "}",
                f"& '{str(step_file).replace(chr(39), chr(39)*2)}'",
            ]
        ),
        encoding="utf-8",
    )
    env = {
        **os.environ,
        "GH_TOKEN": "stub-token",
        **env_vars,
    }
    result = subprocess.run(
        [pwsh, "-NoProfile", "-File", str(harness_file)],
        cwd=workdir,
        env=env,
        check=False,
        capture_output=True,
        text=True,
    )
    calls = [line for line in calls_file.read_text(encoding="utf-8").splitlines() if line]
    return result, calls


@pytest.mark.parametrize(
    ("tag", "publish_prerelease", "expected_error"),
    [
        ("v0.9.0-beta.6", "false", None),
        ("v0.9.0-beta.6", "true", None),
        ("v1.0.0", "false", None),
        ("v1.0.0", "true", "A stable tag cannot be published as a prerelease."),
    ],
)
def test_release_workflow_risk_gate_lets_betas_publish_as_latest(
    tmp_path: Path, tag: str, publish_prerelease: str, expected_error: str | None
) -> None:
    script = _extract_release_step_script("Require explicit risk gates")
    result, calls = _run_release_step_with_gh_stub(
        tmp_path,
        workdir=tmp_path,
        script=script,
        env_vars={
            "TAG": tag,
            "EXPECTED_COMMIT": RELEASE_COMMIT,
            "EXPECTED_RELEASE_ID": "464500468",
            "ALLOW_UNSIGNED": "true",
            "ACCEPTED_NAME_RISK": "true",
            "PUBLISH_PRERELEASE": publish_prerelease,
        },
        gh_responses={},
    )

    assert calls == []
    if expected_error is None:
        assert result.returncode == 0, result.stdout + result.stderr
    else:
        assert result.returncode != 0
        assert expected_error in result.stdout + result.stderr


@pytest.mark.parametrize(
    ("tag", "publish_prerelease", "expected_flags"),
    [
        ("v1.2.3-beta.1", "true", "-F draft=false -F prerelease=true -f make_latest=false"),
        ("v1.2.3-beta.1", "false", "-F draft=false -F prerelease=false -f make_latest=true"),
        ("v1.2.3", "false", "-F draft=false -F prerelease=false -f make_latest=true"),
    ],
)
def test_release_workflow_publish_step_updates_by_id_and_verifies(
    tmp_path: Path, tag: str, publish_prerelease: str, expected_flags: str
) -> None:
    workdir = tmp_path / "work"
    release_assets = workdir / "release-assets"
    release_assets.mkdir(parents=True)
    _write_release_fixture(release_assets, include_manifest=False, version=tag[1:])
    assets_payload = _release_assets_payload(release_assets)

    published_release = {
        "id": 464500468,
        "draft": False,
        "prerelease": publish_prerelease == "true",
        "tag_name": tag,
        "target_commitish": RELEASE_COMMIT,
        "assets": assets_payload,
    }
    script = _extract_release_step_script("Publish the existing verified draft only")
    result, calls = _run_release_step_with_gh_stub(
        tmp_path,
        workdir=workdir,
        script=script,
        env_vars={
            "TAG": tag,
            "EXPECTED_COMMIT": RELEASE_COMMIT,
            "EXPECTED_RELEASE_ID": "464500468",
            "PUBLISH_PRERELEASE": publish_prerelease,
        },
        gh_responses={"patch": published_release, "release_get": published_release},
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert calls == [
        f"api -X PATCH repos/burntcookiedough/eve-windows-dictation/releases/464500468 {expected_flags}",
        "api repos/burntcookiedough/eve-windows-dictation/releases/464500468",
    ]


@pytest.mark.parametrize(
    ("mutate_published", "expected_error"),
    [
        (lambda r: {**r, "draft": True}, "Published release identity, draft state, prerelease flag, tag, or target mismatch."),
        (lambda r: {**r, "tag_name": "v1.2.4"}, "Published release identity, draft state, prerelease flag, tag, or target mismatch."),
        (
            lambda r: {
                **r,
                "assets": [
                    {**r["assets"][0], "digest": "sha256:" + ("0" * 64)},
                    *r["assets"][1:],
                ],
            },
            "Published asset digest or size mismatch",
        ),
        (
            lambda r: {
                **r,
                "assets": [
                    {**asset, "name": "murmur-1.2.3-x64.NSIS.7z"}
                    if asset["name"] == "murmur-1.2.3-x64.nsis.7z"
                    else asset
                    for asset in r["assets"]
                ],
            },
            "Published release asset allowlist mismatch.",
        ),
    ],
)
def test_release_workflow_publish_step_fails_on_post_publish_mismatch(
    tmp_path: Path, mutate_published, expected_error: str
) -> None:
    workdir = tmp_path / "work"
    release_assets = workdir / "release-assets"
    release_assets.mkdir(parents=True)
    _write_release_fixture(release_assets, include_manifest=False)
    assets_payload = _release_assets_payload(release_assets)

    base_published = {
        "id": 464500468,
        "draft": False,
        "prerelease": True,
        "tag_name": "v1.2.3",
        "target_commitish": RELEASE_COMMIT,
        "assets": assets_payload,
    }
    script = _extract_release_step_script("Publish the existing verified draft only")
    result, _ = _run_release_step_with_gh_stub(
        tmp_path,
        workdir=workdir,
        script=script,
        env_vars={
            "TAG": "v1.2.3",
            "EXPECTED_COMMIT": RELEASE_COMMIT,
            "EXPECTED_RELEASE_ID": "464500468",
            "PUBLISH_PRERELEASE": "true",
        },
        gh_responses={
            "patch": base_published,
            "release_get": mutate_published(base_published),
        },
    )

    assert result.returncode != 0
    assert expected_error in result.stdout + result.stderr


@pytest.mark.parametrize(
    ("other_releases", "should_pass"),
    [
        ([{"id": 464500468, "tag_name": "v1.2.3"}, {"id": 462766057, "tag_name": "v1.2.2"}], True),
        ([{"id": 464500468, "tag_name": "v1.2.3"}, {"id": 464495873, "tag_name": "v1.2.3"}], False),
    ],
)
def test_release_workflow_verification_rejects_other_release_sharing_tag(
    tmp_path: Path, other_releases: list[dict[str, object]], should_pass: bool
) -> None:
    fixture_dir = tmp_path / "fixture"
    fixture_dir.mkdir()
    _write_release_fixture(fixture_dir, include_manifest=False)
    assets_payload = _release_assets_payload(fixture_dir)

    workdir = tmp_path / "work"
    workdir.mkdir()
    script = _extract_release_step_script("Download existing draft assets only")
    result, _ = _run_release_step_with_gh_stub(
        tmp_path,
        workdir=workdir,
        script=script,
        fixture_dir=fixture_dir,
        env_vars={
            "TAG": "v1.2.3",
            "EXPECTED_COMMIT": RELEASE_COMMIT,
            "EXPECTED_RELEASE_ID": "464500468",
            "PUBLISH_PRERELEASE": "false",
        },
        gh_responses={
            "tag_ref": {"object": {"type": "commit", "sha": RELEASE_COMMIT}},
            "release_get": {
                "id": 464500468,
                "draft": True,
                "prerelease": False,
                "tag_name": "v1.2.3",
                "target_commitish": RELEASE_COMMIT,
                "assets": assets_payload,
            },
            "list": other_releases,
        },
    )

    if should_pass:
        assert result.returncode == 0, result.stdout + result.stderr
    else:
        assert result.returncode != 0
        assert "Another release (464495873) already shares tag v1.2.3." in (
            result.stdout + result.stderr
        )


@pytest.mark.parametrize(
    ("step_name", "expected_error", "extra_env"),
    [
        ("Download existing draft assets only", "Draft release asset allowlist mismatch.", {}),
        (
            "Re-download and reverify after approval",
            "Draft release asset allowlist changed after verification.",
            {"ALLOW_UNSIGNED": "true", "EXPECTED_SHA256SUMS_SHA256": "0" * 64},
        ),
    ],
)
def test_release_workflow_rejects_wrong_case_draft_asset_names(
    tmp_path: Path, step_name: str, expected_error: str, extra_env: dict[str, str]
) -> None:
    fixture_dir = tmp_path / "fixture"
    fixture_dir.mkdir()
    _write_release_fixture(fixture_dir, include_manifest=False)
    assets_payload = [
        {**asset, "name": "murmur-1.2.3-x64.NSIS.7z"}
        if asset["name"] == "murmur-1.2.3-x64.nsis.7z"
        else asset
        for asset in _release_assets_payload(fixture_dir)
    ]

    workdir = tmp_path / "work"
    workdir.mkdir()
    script = _extract_release_step_script(step_name)
    result, _ = _run_release_step_with_gh_stub(
        tmp_path,
        workdir=workdir,
        script=script,
        fixture_dir=fixture_dir,
        env_vars={
            "TAG": "v1.2.3",
            "EXPECTED_COMMIT": RELEASE_COMMIT,
            "EXPECTED_RELEASE_ID": "464500468",
            "PUBLISH_PRERELEASE": "false",
            **extra_env,
        },
        gh_responses={
            "tag_ref": {"object": {"type": "commit", "sha": RELEASE_COMMIT}},
            "release_get": {
                "id": 464500468,
                "draft": True,
                "prerelease": False,
                "tag_name": "v1.2.3",
                "target_commitish": RELEASE_COMMIT,
                "assets": assets_payload,
            },
            "list": [{"id": 464500468, "tag_name": "v1.2.3"}],
        },
    )

    assert result.returncode != 0
    assert expected_error in result.stdout + result.stderr
