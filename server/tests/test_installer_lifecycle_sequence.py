"""Exercise extracted lifecycle sequencing with synthetic files, never installers."""
import hashlib
import json
import os
from pathlib import Path
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[2]
pytestmark = pytest.mark.skipif(os.name != 'nt', reason='Windows lifecycle harness')


def ps_literal(value):
    return "'" + str(value).replace("'", "''") + "'"


@pytest.mark.parametrize('mode', [
    'success', 'existing-profile', 'existing-install', 'launch-failure',
    'earlier-profile-removed', 'earlier-profile-changed', 'gpu-pack-removed',
    'cleanup-failure', 'baseline-download-failure',
])
def test_candidate_clean_install_is_isolated_and_fail_closed(tmp_path, mode):
    result = subprocess.run(
        ['pwsh', '-NoProfile', '-File',
         str(Path(__file__).parent / 'fixtures/installer-lifecycle-sequence.ps1'),
         '-LifecycleScript', str(ROOT / 'scripts/installer-lifecycle-ci.ps1'),
         '-Root', str(tmp_path), '-Mode', mode],
        capture_output=True, text=True, timeout=20,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert f'SEQUENCE_PROOF={mode}' in result.stdout


@pytest.mark.parametrize('mode', ['existing-profile', 'existing-install'])
def test_collision_proof_rejects_an_unrelated_failure(tmp_path, mode):
    source = (ROOT / 'scripts/installer-lifecycle-ci.ps1').read_text(encoding='utf-8')
    phase = "Write-Step 'Installing the candidate into a fresh installation and synthetic profile.'"
    assert source.count(phase) == 1
    mutated = tmp_path / 'lifecycle.ps1'
    mutated.write_text(source.replace(phase, "throw 'Synthetic unrelated phase failure.'"), encoding='utf-8')
    result = subprocess.run(
        ['pwsh', '-NoProfile', '-File',
         str(Path(__file__).parent / 'fixtures/installer-lifecycle-sequence.ps1'),
         '-LifecycleScript', str(mutated), '-Root', str(tmp_path / 'owned'), '-Mode', mode],
        capture_output=True, text=True, timeout=20,
    )
    assert result.returncode != 0, 'An unrelated failure was accepted as collision proof.'
    assert 'Expected collision rejection' in result.stderr


BETA5_COMMIT = '93e54838ea74d677a7e23021aae3ecb7c7d8c626'
BETA5_RELEASE_ID = '468731231'
# name: (asset ID, bytes, digest), as published on the v0.9.0-beta.5 GitHub Release.
BETA5_ASSETS = {
    'Eve.Web.Setup.0.9.0-beta.5.exe': (
        '830633945', 683651, 'sha256:a6c8137fc034525a65cd719a6b3cddd57951df14a3e8c778c980b2de3390285f',
    ),
    'murmur-0.9.0-beta.5-x64.nsis.7z': (
        '830633953', 211984864, 'sha256:e048db7cfb2a1f8c512d382b9ee4d3586291a667fd19b6357e8d404a50dac9a1',
    ),
    'SHA256SUMS.txt': (
        '830633943', 197, 'sha256:8009d500dde9ff1038eff4002e6b5fd1c80d27b04ec91b9b747d032c39b2f88d',
    ),
}


@pytest.mark.parametrize('defect,expected', [
    # Matching release metadata gets as far as the download, where substituted bytes are refused.
    ('bytes', 'failed size or digest validation: Eve.Web.Setup.0.9.0-beta.5.exe'),
    ('digest', 'asset metadata differs from its pin: murmur-0.9.0-beta.5-x64.nsis.7z'),
    ('commit', 'tag commit differs from the pinned baseline'),
    ('prerelease', 'release identity or state differs'),
])
def test_beta5_pin_accepts_only_the_published_release(tmp_path, defect, expected):
    repo = 'burntcookiedough/eve-windows-dictation'
    tag_ref_path = tmp_path / 'tag_ref.json'
    tag_ref_path.write_text(json.dumps({
        'object': {'type': 'commit', 'sha': '0' * 40 if defect == 'commit' else BETA5_COMMIT},
    }), encoding='utf-8')
    release_path = tmp_path / 'release.json'
    release_path.write_text(json.dumps({
        'id': int(BETA5_RELEASE_ID), 'draft': False, 'prerelease': defect == 'prerelease',
        'tag_name': 'v0.9.0-beta.5', 'target_commitish': BETA5_COMMIT,
        'assets': [{
            'name': name, 'id': int(asset_id), 'size': size, 'state': 'uploaded',
            'digest': 'sha256:' + '0' * 64 if defect == 'digest' and name.endswith('.7z') else digest,
            'url': f'https://api.github.com/repos/{repo}/releases/assets/{asset_id}',
        } for name, (asset_id, size, digest) in BETA5_ASSETS.items()],
    }), encoding='utf-8')

    command = f"""
$ErrorActionPreference = 'Stop'
. {ps_literal(ROOT / 'scripts/installer-candidate-artifacts.ps1')}
function gh {{
    $global:LASTEXITCODE = 0
    switch ($args[1]) {{
        'repos/{repo}/git/ref/tags/v0.9.0-beta.5' {{ Get-Content -LiteralPath {ps_literal(tag_ref_path)} -Raw }}
        'repos/{repo}/releases/{BETA5_RELEASE_ID}' {{ Get-Content -LiteralPath {ps_literal(release_path)} -Raw }}
        default {{ throw "Unexpected gh api endpoint: $($args[1])" }}
    }}
}}
function curl.exe {{
    $global:LASTEXITCODE = 0
    [System.IO.File]::WriteAllBytes($args[[array]::IndexOf($args, '--output') + 1], [byte[]](1,2,3))
}}
$baseline = Get-UpgradeBaselines | Where-Object Tag -CEQ 'v0.9.0-beta.5'
Download-VerifiedBaseline -Baseline $baseline -Destination {ps_literal(tmp_path)}
"""
    result = subprocess.run(['pwsh', '-NoProfile', '-Command', command],
                            capture_output=True, text=True, timeout=20)
    assert result.returncode != 0
    assert expected in result.stderr, result.stdout + result.stderr


def test_upgrade_baselines_pin_alpha5_through_beta5():
    command = (
        f"$ErrorActionPreference='Stop'; . {ps_literal(ROOT / 'scripts/installer-candidate-artifacts.ps1')}; "
        "Get-UpgradeBaselines | ConvertTo-Json -Depth 6"
    )
    result = subprocess.run(['pwsh', '-NoProfile', '-Command', command],
                            capture_output=True, text=True, timeout=15)
    assert result.returncode == 0, result.stdout + result.stderr
    baselines = json.loads(result.stdout)
    assert [b['Tag'] for b in baselines] == [
        'v0.8.2-alpha.5', 'v0.9.0-beta.3', 'v0.9.0-beta.4', 'v0.9.0-beta.5',
    ]
    beta5 = baselines[3]
    assert (beta5['Id'], beta5['Version'], beta5['ReleaseId'], beta5['Commit']) == (
        'beta5', '0.9.0-beta.5', BETA5_RELEASE_ID, BETA5_COMMIT,
    )
    assert (beta5['Prerelease'], beta5['ManifestName'], beta5['ManifestAssetCount']) == (False, '', 0)
    assert {a['Name']: (a['Id'], a['Bytes'], a['Digest']) for a in beta5['Assets']} == BETA5_ASSETS
    # The published SHA256SUMS.txt is rebuilt from the pinned digests, so all three must agree.
    checksums = ''.join(
        f"{a['Digest'].removeprefix('sha256:')} *{a['Name']}\r\n"
        for a in beta5['Assets'] if a['Name'] != 'SHA256SUMS.txt'
    ).encode('ascii')
    assert BETA5_ASSETS['SHA256SUMS.txt'][1:] == (
        len(checksums), 'sha256:' + hashlib.sha256(checksums).hexdigest(),
    )
    beta3 = baselines[1]
    assert beta3['ReleaseId'] == '464495873'
    assert beta3['Commit'] == '23f123f7a2823e07e409013cdaa2312ec5e8c25b'
    by_name = {a['Name']: a for a in beta3['Assets']}
    assert by_name['Eve.Web.Setup.0.9.0-beta.3.exe']['Digest'] == (
        'sha256:0eeca408cbe17ed2380871d848e23b27de3f14cb02fb757c49d637fc798d2c3d'
    )
    assert by_name['murmur-0.9.0-beta.3-x64.nsis.7z']['Digest'] == (
        'sha256:a4bbefae3912e0e44da88334b0cd40b0faac92d6faad3d921c4fa0c91691740f'
    )
    beta4 = baselines[2]
    assert beta4['ReleaseId'] == '467023568'
    assert beta4['Commit'] == 'd5f2f33477f3d2fb53dfebdfada1a1188cb8076e'
    assert beta4['ManifestName'] == ''
    assert {a['Name']: (a['Id'], a['Bytes'], a['Digest']) for a in beta4['Assets']} == {
        'Eve.Web.Setup.0.9.0-beta.4.exe': (
            '824550806', 683199, 'sha256:e8b7b189be128c80c6989f8fe0109411d26775e13fb29b1e3b176a098aa155a8',
        ),
        'murmur-0.9.0-beta.4-x64.nsis.7z': (
            '824550779', 212344307, 'sha256:99bbdfae32d468dd044b6c96dcc9eb0e3ea220bcb0c55c33cf924a06423d049b',
        ),
        'SHA256SUMS.txt': (
            '824550821', 197, 'sha256:4718e17985e6627414123c681dab4b7691de3fac5f27cbd81c695eb64a11c263',
        ),
    }


@pytest.mark.parametrize('checksums_only,defect,expected', [
    (False, None, 'DOWNLOAD_VERIFIED'),
    (False, 'commit', 'tag commit differs from the pinned baseline'),
    (False, 'digest', 'asset metadata differs from its pin'),
    (False, 'tamper', 'failed size or digest validation'),
    (False, 'checksum', 'checksum does not agree with the manifest'),
    (False, 'missing-manifest', 'missing ManifestName'),
    (True, None, 'DOWNLOAD_VERIFIED'),
    (True, 'checksum', 'SHA256 checksum mismatch: Eve.Web.Setup.0.9.0-beta.4.exe'),
    (True, 'tamper', 'failed size or digest validation'),
])
def test_download_verified_baseline_enforces_pins_and_checksums(tmp_path, checksums_only, defect, expected):
    version = '0.9.0-beta.4' if checksums_only else '0.9.0-beta.3'
    tag = f'v{version}'
    commit = 'b' * 40
    repo = 'burntcookiedough/eve-windows-dictation'
    installer_name = f'Eve.Web.Setup.{version}.exe'
    payload_name = f'murmur-{version}-x64.nsis.7z'
    manifest_name = '' if checksums_only or defect == 'missing-manifest' else f'eve-{tag}-artifact-manifest.json'

    fixtures = {
        installer_name: b'fictional-installer-bytes',
        payload_name: b'fictional-payload-bytes',
    }
    sha256_of = lambda data: hashlib.sha256(data).hexdigest()
    sha512_of = lambda data: hashlib.sha512(data).hexdigest()
    checksum_lines = [
        f"{'0' * 64 if defect == 'checksum' else sha256_of(fixtures[installer_name])} *{installer_name}",
        f"{sha256_of(fixtures[payload_name])} *{payload_name}",
    ]
    fixtures['SHA256SUMS.txt'] = ('\n'.join(checksum_lines) + '\n').encode('ascii')
    if manifest_name:
        manifest_obj = {
            'schema': 1, 'tag': tag, 'commit': commit, 'version': version,
            'assets': [
                {'name': name, 'bytes': len(data), 'sha256': sha256_of(data), 'sha512': sha512_of(data)}
                for name, data in fixtures.items()
            ],
        }
        fixtures[manifest_name] = json.dumps(manifest_obj).encode('utf-8')

    src_dir = tmp_path / 'src'
    dst_dir = tmp_path / 'dst'
    src_dir.mkdir()
    dst_dir.mkdir()
    assets_pin = []
    release_assets = []
    for idx, (name, data) in enumerate(fixtures.items(), start=1001):
        (src_dir / name).write_bytes(data)
        digest = f'sha256:{sha256_of(data)}'
        assets_pin.append({'Name': name, 'Id': str(idx), 'Bytes': len(data), 'Digest': digest})
        release_assets.append({
            'name': name, 'id': idx, 'size': len(data), 'state': 'uploaded',
            'digest': 'sha256:' + '0' * 64 if (defect == 'digest' and name == payload_name) else digest,
            'url': f'https://api.github.com/repos/{repo}/releases/assets/{idx}',
        })

    baseline_pin = {
        'Id': 'test', 'Tag': tag, 'Version': version, 'Commit': commit,
        'ReleaseId': '999999', 'Prerelease': True,
        'ManifestName': manifest_name, 'ManifestAssetCount': 0 if checksums_only else 3,
        'Assets': assets_pin,
    }
    pin_path = tmp_path / 'pin.json'
    pin_path.write_text(json.dumps(baseline_pin), encoding='utf-8')
    tag_ref_path = tmp_path / 'tag_ref.json'
    tag_ref_path.write_text(json.dumps({
        'object': {'type': 'commit', 'sha': '0' * 40 if defect == 'commit' else commit},
    }), encoding='utf-8')
    release_path = tmp_path / 'release.json'
    release_path.write_text(json.dumps({
        'id': 999999, 'draft': False, 'prerelease': True, 'tag_name': tag,
        'target_commitish': commit, 'assets': release_assets,
    }), encoding='utf-8')

    command = f"""
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. {ps_literal(ROOT / 'scripts/installer-candidate-artifacts.ps1')}
$env:GH_TOKEN = 'fixture-token'
function Get-AuthenticodeSignature {{ [pscustomobject]@{{ Status = 'NotSigned' }} }}
function gh {{
    $global:LASTEXITCODE = 0
    switch ($args[1]) {{
        'repos/{repo}/git/ref/tags/{tag}' {{ Get-Content -LiteralPath {ps_literal(tag_ref_path)} -Raw }}
        'repos/{repo}/releases/999999' {{ Get-Content -LiteralPath {ps_literal(release_path)} -Raw }}
        default {{ throw "Unexpected gh api endpoint: $($args[1])" }}
    }}
}}
function curl.exe {{
    $global:LASTEXITCODE = 0
    $out = $args[[array]::IndexOf($args, '--output') + 1]
    $name = Split-Path -Leaf $out
    Copy-Item -LiteralPath (Join-Path {ps_literal(src_dir)} $name) -Destination $out
    if ({ps_literal(defect or '')} -eq 'tamper' -and $name -eq '{payload_name}') {{
        [System.IO.File]::WriteAllBytes($out, [byte[]](1,2,3))
    }}
}}
$baseline = Get-Content -LiteralPath {ps_literal(pin_path)} -Raw | ConvertFrom-Json
Download-VerifiedBaseline -Baseline $baseline -Destination {ps_literal(dst_dir)}
Write-Output 'DOWNLOAD_VERIFIED'
"""
    result = subprocess.run(['pwsh', '-NoProfile', '-Command', command],
                            capture_output=True, text=True, timeout=20)
    if defect:
        assert result.returncode != 0
        assert expected in result.stderr, result.stdout + result.stderr
    else:
        assert result.returncode == 0, result.stdout + result.stderr
        assert expected in result.stdout
        assert (dst_dir / installer_name).exists()
        assert (dst_dir / payload_name).exists()
