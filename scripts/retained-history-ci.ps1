# Dot-source only: functions for hosted Retained History acceptance lane.
Set-StrictMode -Version Latest

if (-not (Get-Command Assert-ExpectedCommit -ErrorAction SilentlyContinue)) {
    . (Join-Path $PSScriptRoot 'installer-candidate-artifacts.ps1')
}
if (-not (Get-Command Get-FileSha256 -ErrorAction SilentlyContinue)) {
    . (Join-Path $PSScriptRoot 'installer-manifest.ps1')
}

$script:OwnedAppProcessInfo = $null

function Assert-RetainedHistoryCiHost {
    param(
        [Parameter(Mandatory)][string]$ExpectedCommit,
        [Parameter(Mandatory)][string]$RepoRoot
    )

    if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:OS -ne 'Windows_NT') {
        throw 'Retained History gate is restricted to a disposable GitHub-hosted Windows runner.'
    }
    if ($env:GITHUB_EVENT_NAME -ne 'workflow_dispatch') {
        throw 'Retained History gate requires workflow_dispatch manual trigger.'
    }
    if ($env:GITHUB_REF -ne 'refs/heads/trunk') {
        throw "Retained History gate is restricted to trunk, observed ref: $env:GITHUB_REF"
    }
    if (-not $env:RUNNER_TEMP -or -not $env:GITHUB_WORKSPACE -or -not $env:GITHUB_SHA) {
        throw 'Required GitHub Actions runner temp or workspace variables are missing.'
    }

    $workspace = [System.IO.Path]::GetFullPath($env:GITHUB_WORKSPACE)
    if (-not $workspace.Equals([System.IO.Path]::GetFullPath($RepoRoot), [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'The script must run from the checked-out GitHub workspace.'
    }

    $root = [System.IO.Path]::GetPathRoot($workspace)
    if (-not $root.Equals([System.IO.Path]::GetPathRoot($env:RUNNER_TEMP), [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Runner temp and workspace must share the same volume.'
    }

    if ($ExpectedCommit -cne $env:GITHUB_SHA) {
        throw "ExpectedCommit ($ExpectedCommit) does not match GITHUB_SHA ($env:GITHUB_SHA)."
    }

    Assert-ExpectedCommit -Commit $ExpectedCommit -RepoRoot $RepoRoot
}

function Get-PublishedHistoryCandidatePins {
    return [ordered]@{
        Source                = 'published'
        ReleaseId             = '429752581'
        CandidateCommit       = 'b557f7dd772923d35612bde5d32bf8d9103ef42d'
        CandidateVersion      = '0.8.2-alpha.9'
        ManifestSha256        = 'e180604fd9e59bbbe8ca6adb0929b2762883115ba908e30e74e421aaddab61ab'
        PayloadManifestSha256 = 'e5de8f80a86a96fe4163ba789e01b6bd74fb09d086dfdd55f7f177d084de37e1'
        PayloadFileCount      = 5212
        Assets = @(
            [pscustomobject]@{ Name = 'Eve.Web.Setup.0.8.2-alpha.9.exe'; Id = '694519593'; Bytes = [int64]654633 }
            [pscustomobject]@{ Name = 'murmur-0.8.2-alpha.9-x64.nsis.7z'; Id = '695103834'; Bytes = [int64]212196890 }
            [pscustomobject]@{ Name = 'eve-v0.8.2-alpha.9-artifact-manifest.json'; Id = '694519594'; Bytes = [int64]2019 }
            [pscustomobject]@{ Name = 'latest.yml'; Id = '694519592'; Bytes = [int64]596 }
            [pscustomobject]@{ Name = 'THIRD_PARTY_NOTICES.txt'; Id = '694519739'; Bytes = [int64]9510 }
            [pscustomobject]@{ Name = 'SHA256SUMS.txt'; Id = '694519606'; Bytes = [int64]368 }
            [pscustomobject]@{ Name = 'SHA512SUMS.txt'; Id = '694519700'; Bytes = [int64]624 }
        )
        Files = [ordered]@{
            'Eve.Web.Setup.0.8.2-alpha.9.exe'           = 'debfc43d275c947e4065586baf76d0a0d7acb10cd1fa5c16296396e3fd7cedef'
            'murmur-0.8.2-alpha.9-x64.nsis.7z'          = '5908c899bc2caffe48b95c920d23d660be5227c45b844b92d01dfc81347f164c'
            'eve-v0.8.2-alpha.9-artifact-manifest.json' = 'e180604fd9e59bbbe8ca6adb0929b2762883115ba908e30e74e421aaddab61ab'
            'latest.yml'                                = 'df110ec1a628c119a654c01580fa4122d7de27389bd22b1f669a414104f00225'
            'THIRD_PARTY_NOTICES.txt'                   = '8b8359ccb1f406e734da60a4783d46c32d7255a4ffa0b3407be67602039b2b41'
            'SHA256SUMS.txt'                            = '317b2e889f59f11a9982cc5234c245cf07acd017055e0964064fb2e330d7363e'
            'SHA512SUMS.txt'                            = '81250d76e975f32fa155694290983e815841fb6e5c30fe114eb4ab55d6092c53'
            'qa/candidate-payload-manifest.json'        = 'e5de8f80a86a96fe4163ba789e01b6bd74fb09d086dfdd55f7f177d084de37e1'
        }
    }
}

function Save-RetainedHistoryCandidate {
    param(
        [Parameter(Mandatory)][string]$RetainedDir,
        [Parameter(Mandatory)][ValidateSet('retained', 'published')][string]$Source,
        [Parameter(Mandatory)][ValidatePattern('^[1-9][0-9]*$')][string]$CandidateId,
        [Parameter(Mandatory)][ValidatePattern('(?-i)^[0-9a-f]{40}$')][string]$CandidateCommit,
        [Parameter(Mandatory)][ValidatePattern('(?-i)^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$')][string]$CandidateTag,
        [Parameter(Mandatory)][ValidatePattern('(?-i)^[0-9a-f]{64}$')][string]$ExpectedManifestSha256
    )

    if (-not $env:RUNNER_TEMP) {
        throw 'RUNNER_TEMP environment variable is required.'
    }

    $targetFull = [System.IO.Path]::GetFullPath($RetainedDir)
    $runnerTempFull = [System.IO.Path]::GetFullPath($env:RUNNER_TEMP)
    $repoRootFull = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))

    if (-not $targetFull.StartsWith("$runnerTempFull$([System.IO.Path]::DirectorySeparatorChar)", [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'RetainedDir must be within RUNNER_TEMP.'
    }
    if ($targetFull.StartsWith("$repoRootFull$([System.IO.Path]::DirectorySeparatorChar)", [System.StringComparison]::OrdinalIgnoreCase) -or
        $repoRootFull.StartsWith("$targetFull$([System.IO.Path]::DirectorySeparatorChar)", [System.StringComparison]::OrdinalIgnoreCase) -or
        $targetFull.Equals($repoRootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'RetainedDir must stay outside the checkout workspace.'
    }

    if (Test-Path -LiteralPath $targetFull) {
        $existingItems = @(Get-ChildItem -LiteralPath $targetFull -Force)
        if ($existingItems.Count -gt 0) {
            throw "Target directory already exists and is non-empty: $targetFull (collision refusal)"
        }
    } else {
        New-Item -ItemType Directory -Path $targetFull -Force | Out-Null
    }

    if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) { throw 'curl.exe is required for candidate download.' }
    if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw 'GitHub CLI required for candidate identity verification.' }
    $repository = 'burntcookiedough/eve-windows-dictation'

    if ($Source -eq 'retained') {
        return Save-RetainedHistoryArtifact -TargetDir $targetFull -Repository $repository -ArtifactId $CandidateId `
            -CandidateCommit $CandidateCommit -CandidateTag $CandidateTag -ManifestSha256 $ExpectedManifestSha256
    }

    $pins = Get-PublishedHistoryCandidatePins
    $tag = "v$($pins.CandidateVersion)"
    if ($CandidateId -cne $pins.ReleaseId -or $CandidateCommit -cne $pins.CandidateCommit -or
        $CandidateTag -cne $tag -or $ExpectedManifestSha256 -cne $pins.ManifestSha256) {
        throw 'Published inputs must match the explicitly supported release pins.'
    }

    $json = & gh api "repos/$repository/releases/$($pins.ReleaseId)"
    if ($LASTEXITCODE -ne 0) { throw 'Candidate release metadata unavailable.' }
    $release = $json | Out-String | ConvertFrom-Json -Depth 30
    if ([string]$release.id -ne $pins.ReleaseId -or $release.draft -ne $false -or $release.prerelease -ne $true -or
        $release.tag_name -cne $tag -or $release.target_commitish -cne $pins.CandidateCommit) {
        throw 'Published candidate release identity or state differs from the pinned candidate.'
    }
    $assets = @($release.assets)
    $expectedNames = @($pins.Assets.Name | Sort-Object) -join "`n"
    if ($assets.Count -ne $pins.Assets.Count -or (@($assets.name | Sort-Object) -join "`n") -ne $expectedNames) {
        throw 'Published candidate asset allowlist differs from the pinned candidate.'
    }

    foreach ($pin in $pins.Assets) {
        $asset = @($assets | Where-Object { $_.name -eq $pin.Name })
        $digest = "sha256:$($pins.Files[$pin.Name])"
        if ($asset.Count -ne 1 -or [string]$asset[0].id -ne $pin.Id -or [int64]$asset[0].size -ne $pin.Bytes -or
            [string]$asset[0].digest -ne $digest -or $asset[0].state -ne 'uploaded') {
            throw "Published candidate asset metadata differs from its pin: $($pin.Name)"
        }
    }

    foreach ($pin in $pins.Assets) {
        $digest = "sha256:$($pins.Files[$pin.Name])"
        $targetPath = Join-Path $targetFull $pin.Name
        & curl.exe --silent --show-error --fail --location --retry 3 --retry-all-errors --max-time 1800 `
            --header "Authorization: Bearer $env:GH_TOKEN" `
            --header 'Accept: application/octet-stream' `
            --output $targetPath `
            "https://api.github.com/repos/$repository/releases/assets/$($pin.Id)"
        if ($LASTEXITCODE -ne 0) { throw "Authenticated download failed for $($pin.Name)." }
        $actual = 'sha256:' + (Get-FileHash -LiteralPath $targetPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ((Get-Item -LiteralPath $targetPath).Length -ne $pin.Bytes -or $actual -ne $digest) {
            throw "Downloaded candidate asset failed size or digest validation: $($pin.Name)"
        }
    }

    # The published release has no payload manifest, so derive it from the pinned payload archive.
    $sevenZip = Join-Path $env:ProgramFiles '7-Zip\7z.exe'
    if (-not (Test-Path -LiteralPath $sevenZip -PathType Leaf)) { throw '7-Zip is required to derive the candidate payload manifest.' }
    $extractDir = Join-Path $runnerTempFull "eve-candidate-payload-extract-$PID"
    if (Test-Path -LiteralPath $extractDir) { throw "Payload extraction directory already exists: $extractDir" }
    try {
        & $sevenZip x (Join-Path $targetFull "murmur-$($pins.CandidateVersion)-x64.nsis.7z") "-o$extractDir" -y | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "7-Zip payload extraction failed with exit code $LASTEXITCODE." }
        $qa = Join-Path $targetFull 'qa'
        New-Item -ItemType Directory -Path $qa | Out-Null
        $payloadManifest = Join-Path $qa 'candidate-payload-manifest.json'
        New-InstalledPayloadManifest -SourceDir $extractDir -OutputFile $payloadManifest
        if ((Get-FileHash -LiteralPath $payloadManifest -Algorithm SHA256).Hash.ToLowerInvariant() -ne $pins.PayloadManifestSha256) {
            throw 'Derived candidate payload manifest differs from the pinned manifest.'
        }
    } finally {
        if (Test-Path -LiteralPath $extractDir) { Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue }
    }
    Write-Host "[retained-history] Downloaded published $tag assets from release $($pins.ReleaseId) and derived the $($pins.PayloadFileCount)-file payload manifest."
    return $pins
}

function Save-RetainedHistoryArtifact {
    param(
        [string]$TargetDir,
        [string]$Repository,
        [string]$ArtifactId,
        [string]$CandidateCommit,
        [string]$CandidateTag,
        [string]$ManifestSha256
    )

    $version = $CandidateTag.Substring(1)
    $json = & gh api "repos/$Repository/actions/artifacts/$ArtifactId"
    if ($LASTEXITCODE -ne 0) { throw 'Candidate artifact metadata unavailable.' }
    $artifact = $json | Out-String | ConvertFrom-Json
    $runId = [string]$artifact.workflow_run.id
    if ([string]$artifact.id -cne $ArtifactId -or $artifact.expired -ne $false -or
        $runId -cnotmatch '^[1-9][0-9]*$' -or $artifact.workflow_run.head_sha -cne $CandidateCommit -or
        $artifact.name -cne "eve-$CandidateTag-unsigned-candidate-qa-$runId" -or
        $artifact.digest -cnotmatch '^sha256:[0-9a-f]{64}$' -or [int64]$artifact.size_in_bytes -le 0) {
        throw 'Retained candidate artifact identity mismatch.'
    }
    $zipSha256 = $artifact.digest.Substring(7)
    $zipBytes = [int64]$artifact.size_in_bytes

    $json = & gh api "repos/$Repository/actions/runs/$runId"
    if ($LASTEXITCODE -ne 0) { throw 'Candidate lifecycle run metadata unavailable.' }
    $run = $json | Out-String | ConvertFrom-Json
    if ([string]$run.id -cne $runId -or $run.head_sha -cne $CandidateCommit -or
        $run.head_repository.full_name -cne $Repository -or $run.head_branch -cne 'trunk' -or
        $run.path -cne '.github/workflows/installer-lifecycle-ci.yml' -or $run.event -cne 'workflow_dispatch' -or
        $run.status -cne 'completed' -or $run.conclusion -cne 'success') {
        throw 'Retained candidate must come from a successful trunk installer lifecycle run on the requested commit.'
    }

    $names = @(
        "Eve.Web.Setup.$version.exe", "murmur-$version-x64.nsis.7z", "eve-$CandidateTag-artifact-manifest.json",
        'SHA256SUMS.txt',
        'qa/candidate-payload-manifest.json', 'qa/candidate-provenance.json', 'qa/candidate-phase-status.json'
    )
    $zipPath = Join-Path $TargetDir 'candidate-artifact.zip'
    try {
        & curl.exe --disable --fail --silent --show-error --location --retry 3 --max-time 1800 `
            --header "Authorization: Bearer $env:GH_TOKEN" --header 'Accept: application/vnd.github+json' `
            --output $zipPath "https://api.github.com/repos/$Repository/actions/artifacts/$ArtifactId/zip"
        if ($LASTEXITCODE -ne 0) { throw 'Retained candidate archive download failed.' }
        if ((Get-Item -LiteralPath $zipPath).Length -ne $zipBytes -or
            (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $zipSha256) {
            throw 'Retained candidate archive size or SHA-256 mismatch.'
        }
        $archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
        try {
            $entries = @($archive.Entries.FullName | Sort-Object)
            if ($entries.Count -ne $names.Count -or (Compare-Object $names $entries -CaseSensitive)) {
                throw 'Retained candidate archive file allowlist mismatch.'
            }
        } finally {
            $archive.Dispose()
        }
        [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $TargetDir)
    } finally {
        if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
    }

    $files = [ordered]@{}
    foreach ($name in $names) {
        $files[$name] = (Get-FileHash -LiteralPath (Join-Path $TargetDir $name) -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    $payloadManifestSha256 = $files['qa/candidate-payload-manifest.json']
    $provenance = Get-Content -LiteralPath (Join-Path $TargetDir 'qa/candidate-provenance.json') -Raw | ConvertFrom-Json
    if ($provenance.schema -ne 1 -or $provenance.tag -cne $CandidateTag -or
        $provenance.version -cne $version -or $provenance.commit -cne $CandidateCommit -or
        [string]$provenance.runId -cne $runId -or
        $provenance.manifestSha256 -cne $ManifestSha256 -or $files["eve-$CandidateTag-artifact-manifest.json"] -cne $ManifestSha256 -or
        $provenance.payloadManifestSha256 -cne $payloadManifestSha256 -or
        $provenance.build.signed -ne $false -or $provenance.build.allowUnsigned -ne $true -or
        $provenance.build.publish -cne 'never' -or $provenance.build.target -cne 'nsis-web') {
        throw 'Retained candidate provenance does not match the verified archive and requested build.'
    }

    $status = Get-Content -LiteralPath (Join-Path $TargetDir 'qa/candidate-phase-status.json') -Raw | ConvertFrom-Json -AsHashtable
    $baselinePhases = @(foreach ($baseline in (Get-UpgradeBaselines)) {
        "$($baseline.Id)_baseline_install_launch",
        "$($baseline.Id)_candidate_upgrade",
        "$($baseline.Id)_candidate_removal",
        "$($baseline.Id)_baseline_rollback",
        "$($baseline.Id)_baseline_removal"
    })
    $requiredPhases = @('candidate_artifacts_prepared', 'candidate_staging', 'build_cache_cleanup',
        'baseline_download', 'qa_profile_setup') + $baselinePhases + @(
        'candidate_clean_install', 'candidate_clean_removal', 'cleanup', 'overall')
    if ($status.schema -ne 1 -or $status.commit -cne $CandidateCommit -or $status.version -cne $version -or
        $status.overallStatus -cne 'passed' -or
        @($requiredPhases | Where-Object { $status.phases[$_]?.status -cne 'passed' }).Count -gt 0 -or
        @($status.phases.Values | Where-Object { $_.status -cne 'passed' }).Count -gt 0) {
        throw 'Retained candidate lifecycle evidence is incomplete or unsuccessful.'
    }

    return [ordered]@{
        Source = 'retained'
        RunId = $runId
        ArtifactId = $ArtifactId
        ZipSha256 = $zipSha256
        ZipBytes = $zipBytes
        CandidateCommit = $CandidateCommit
        CandidateVersion = $version
        ManifestSha256 = $ManifestSha256
        PayloadManifestSha256 = $payloadManifestSha256
        Files = $files
    }
}

function Assert-RetainedCandidateStaging {
    param(
        [Parameter(Mandatory)][string]$RetainedDir,
        [Parameter(Mandatory)][string]$CandidateArtifactDir,
        [Parameter(Mandatory)][System.Collections.IDictionary]$Candidate,
        [switch]$Stage
    )

    $retainedFull = [System.IO.Path]::GetFullPath($RetainedDir)
    if (-not (Test-Path -LiteralPath $retainedFull -PathType Container)) {
        throw 'Retained candidate directory does not exist.'
    }

    $allFiles = @(Get-ChildItem -LiteralPath $retainedFull -Recurse -File)
    foreach ($f in $allFiles) {
        if ($f.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
            throw 'Retained candidate directory contains reparse points.'
        }
    }

    $actualRelativePaths = @($allFiles | ForEach-Object {
        $_.FullName.Substring($retainedFull.Length).TrimStart([char[]]@('\', '/')).Replace('\', '/')
    })

    $expectedRelativePaths = @($Candidate.Files.Keys)
    $missing = @($expectedRelativePaths | Where-Object { $_ -notin $actualRelativePaths })
    $unexpected = @($actualRelativePaths | Where-Object { $_ -notin $expectedRelativePaths })
    if ($missing.Count -gt 0 -or $unexpected.Count -gt 0) {
        throw 'Retained candidate file allowlist mismatch'
    }

    foreach ($relativePath in $expectedRelativePaths) {
        $fullPath = Join-Path $retainedFull ($relativePath -replace '/', [System.IO.Path]::DirectorySeparatorChar)
        $actualHash = (Get-FileHash -LiteralPath $fullPath -Algorithm SHA256).Hash.ToLowerInvariant()
        $expectedHash = $Candidate.Files[$relativePath]
        if ($actualHash -ne $expectedHash) {
            throw "Retained candidate hash mismatch for ${relativePath}: expected $expectedHash, got $actualHash"
        }
    }

    if (-not ($Candidate.Contains('Source') -and $Candidate['Source'] -eq 'published')) {
        $releaseScript = Join-Path $script:RepoRoot 'scripts/release-artifacts.ps1'
        $global:LASTEXITCODE = 0
        & $releaseScript -Mode Verify -ArtifactDir $retainedFull -ExpectedTag "v$($Candidate.CandidateVersion)" -ExpectedCommit $Candidate.CandidateCommit -ExpectedManifestSha256 $Candidate.ManifestSha256 -AllowUnsigned
        if ($LASTEXITCODE -ne 0) {
            throw 'Retained candidate release verification failed; refusing to stage artifacts.'
        }
    }

    $stagedItems = @(
        @("Eve.Web.Setup.$($Candidate.CandidateVersion).exe", "Eve.Web.Setup.$($Candidate.CandidateVersion).exe"),
        @("murmur-$($Candidate.CandidateVersion)-x64.nsis.7z", "murmur-$($Candidate.CandidateVersion)-x64.nsis.7z"),
        @('qa/candidate-payload-manifest.json', 'candidate-payload-manifest.json')
    )

    foreach ($pair in $stagedItems) {
        $src = Join-Path $retainedFull ($pair[0] -replace '/', [System.IO.Path]::DirectorySeparatorChar)
        $dst = Join-Path $CandidateArtifactDir $pair[1]
        if ($Stage) { Copy-Item -LiteralPath $src -Destination $dst }
        if ((Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Candidate.Files[$pair[0]]) {
            throw "Staged candidate hash mismatch for $($pair[1])."
        }
    }

    Write-Step 'Retained and staged candidate artifacts verified against the selected digests.'
}

function Assert-NodeWebSocketCapability {
    $code = @'
if (typeof globalThis.WebSocket !== 'function') {
    process.exit(2);
}
process.exit(0);
'@
    $res = & node -e $code
    if ($LASTEXITCODE -ne 0) {
        throw 'Node 22+ built-in WebSocket capability check failed; environment lacks required native WebSocket.'
    }
    Write-Step 'Verified Node 22+ built-in WebSocket support.'
}

function Initialize-PreseededSettings {
    param([Parameter(Mandatory)][string]$UserDataDir)

    if (-not (Test-Path -LiteralPath $UserDataDir)) {
        New-Item -ItemType Directory -Path $UserDataDir -Force | Out-Null
    }
    $settingsPath = Join-Path $UserDataDir 'settings.json'
    [ordered]@{
        serverAutoStart = $false
        startMinimized  = $false
        appearance      = 'dark'
    } | ConvertTo-Json | Set-Content -LiteralPath $settingsPath -Encoding utf8
    Write-Step "Pre-seeded isolated settings at $settingsPath (serverAutoStart: false, startMinimized: false, appearance: dark)."
}

function Initialize-SyntheticSentinels {
    param(
        [Parameter(Mandatory)][string]$UserDataDir,
        [Parameter(Mandatory)][string]$CacheRoot,
        [Parameter(Mandatory)][string]$GpuPackRoot
    )

    if (-not (Test-Path -LiteralPath $UserDataDir)) {
        New-Item -ItemType Directory -Path $UserDataDir -Force | Out-Null
    }
    if (-not (Test-Path -LiteralPath $CacheRoot)) {
        New-Item -ItemType Directory -Path $CacheRoot -Force | Out-Null
    }
    if (-not (Test-Path -LiteralPath $GpuPackRoot)) {
        New-Item -ItemType Directory -Path $GpuPackRoot -Force | Out-Null
    }

    Set-Content -LiteralPath (Join-Path $UserDataDir 'installer-lifecycle-sentinel.txt') -Value 'eve-alpha7-profile-sentinel' -NoNewline
    Set-Content -LiteralPath (Join-Path $CacheRoot 'installer-lifecycle-sentinel.txt') -Value 'eve-alpha7-cache-sentinel' -NoNewline
    Set-Content -LiteralPath (Join-Path $GpuPackRoot 'installer-lifecycle-sentinel.txt') -Value 'eve-alpha7-gpu-pack-sentinel' -NoNewline
    Write-Step 'Initialized synthetic sentinels in profile, cache, and GPU-pack roots.'
}

function Invoke-HistoryDatabaseSeed {
    param(
        [Parameter(Mandatory)][string]$DbPath,
        [string]$PythonExe = 'python'
    )

    if (-not (Test-Path -LiteralPath $DbPath -PathType Leaf)) {
        throw "Target History database not found for seeding: $DbPath"
    }

    $seedScript = @'
import hashlib
import json
import sqlite3
import sys

db_path = sys.argv[1]
conn = sqlite3.connect(db_path)
try:
    cur = conn.cursor()

    # 1. Integrity check before seed
    cur.execute("PRAGMA integrity_check;")
    check = cur.fetchall()
    if check != [("ok",)]:
        raise RuntimeError(f"Database integrity check failed before seed: {check}")

    # 2. Schema check
    cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='transcriptions';")
    if not cur.fetchall():
        raise RuntimeError("Table 'transcriptions' not found in initialized database")

    cur.execute("PRAGMA table_info(transcriptions);")
    cols = {row[1] for row in cur.fetchall()}
    required_cols = {"id", "timestamp", "text", "confidence", "audioDuration", "transcriptionTime", "wordCount"}
    missing = required_cols - cols
    if missing:
        raise RuntimeError(f"Transcriptions table is missing required columns: {missing}")

    cur.execute("SELECT COUNT(*) FROM transcriptions;")
    initial_count = cur.fetchone()[0]
    if initial_count != 0:
        raise RuntimeError(f"Expected empty transcriptions table before seed, found {initial_count} rows")

    # 3. Fixed fictional test records (minimal 7 known columns)
    rows = [
        ("fixture-hist-001", 1729000001000, "alpha functional history baseline entry one", 0.98, 3.5, 210, 6),
        ("fixture-hist-002-delete", 1729000002000, "beta designated delete entry two", 0.95, 2.8, 180, 5),
        ("fixture-hist-003", 1729000003000, "gamma persisted history baseline entry three", 0.99, 4.1, 250, 6),
    ]

    cur.executemany(
        """
        INSERT INTO transcriptions (
            id, timestamp, text, confidence, audioDuration, transcriptionTime, wordCount
        ) VALUES (?, ?, ?, ?, ?, ?, ?);
        """,
        rows,
    )
    conn.commit()

    # 4. Integrity check after seed
    cur.execute("PRAGMA integrity_check;")
    check = cur.fetchall()
    if check != [("ok",)]:
        raise RuntimeError(f"Database integrity check failed after seed: {check}")

    records = [
        {
            "id": r[0],
            "timestamp": r[1],
            "textHash": hashlib.sha256(r[2].encode("utf-8")).hexdigest(),
        }
        for r in sorted(rows, key=lambda x: x[1], reverse=True)
    ]

    manifest = {
        "seededRowCount": len(rows),
        "seededIds": [r[0] for r in rows],
        "seededTextHashes": [hashlib.sha256(r[2].encode("utf-8")).hexdigest() for r in rows],
        "records": records,
        "status": "success",
    }
    print(json.dumps(manifest, separators=(",", ":")))
finally:
    conn.close()
'@

    $output = & $PythonExe -c $seedScript $DbPath
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to seed History database via Python sqlite3, exit code $LASTEXITCODE."
    }
    $manifest = ($output | Out-String | ConvertFrom-Json)
    Write-Step "Seeded $($manifest.seededRowCount) fixed fictional History rows into $DbPath."
    return $manifest
}

function Assert-SqliteIntegrity {
    param(
        [Parameter(Mandatory)][string]$DbPath,
        [string]$PythonExe = 'python'
    )
    if (-not (Test-Path -LiteralPath $DbPath -PathType Leaf)) {
        throw "Database file missing for integrity check: $DbPath"
    }
    $pyCheck = @'
import sqlite3
import sys

db_path = sys.argv[1]
conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
try:
    cur = conn.cursor()
    cur.execute("PRAGMA integrity_check;")
    res = cur.fetchall()
    if res != [("ok",)]:
        raise RuntimeError(f"Readonly integrity check failed: {res}")
finally:
    conn.close()
'@
    $res = & $PythonExe -c $pyCheck $DbPath
    if ($LASTEXITCODE -ne 0) {
        throw "SQLite readonly integrity check failed on $DbPath"
    }
    Write-Step "SQLite readonly integrity verified on $DbPath."
}

function Get-EphemeralLoopbackPort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
    $listener.Stop()
    return $port
}

function Launch-AppWithCdp {
    param(
        [Parameter(Mandatory)][string]$InstallDir,
        [Parameter(Mandatory)][string]$UserDataDir,
        [Parameter(Mandatory)][int]$CdpPort
    )

    $exePath = [System.IO.Path]::GetFullPath((Join-Path $InstallDir 'Eve.exe'))
    if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) {
        throw "Eve executable missing: $exePath"
    }

    $arguments = @(
        '--eve-qa-isolation',
        "--eve-qa-user-data-root=`"$UserDataDir`"",
        "--remote-debugging-port=$CdpPort",
        '--remote-debugging-address=127.0.0.1'
    )

    # Current builds always start their speech service; this keeps the gate backend-free.
    # Earlier builds ignore it and read the pre-seeded serverAutoStart instead.
    $env:MURMUR_SERVER_AUTOSTART = '0'
    $proc = Start-Process -FilePath $exePath -ArgumentList $arguments -WorkingDirectory $InstallDir -WindowStyle Hidden -PassThru
    # Retain the original OS handle so exit status remains available after PID removal/reuse.
    if ($proc) { $null = $proc.Handle }
    if (-not $proc -or $proc.HasExited) {
        throw "Failed to start Eve app from $exePath"
    }

    $procId = $proc.Id
    $procStartTime = $proc.StartTime.ToUniversalTime().Ticks
    $procInfo = [pscustomobject]@{
        Id            = $procId
        CreationTicks = $procStartTime
        ExePath       = $exePath
        Process       = $proc
    }
    $script:OwnedAppProcessInfo = $procInfo
    $script:OwnedAppPid = $procId

    $deadline = (Get-Date).AddSeconds(30)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
        if (-not $p -or $p.HasExited) {
            throw "Eve app process $procId exited prematurely during startup."
        }
        try {
            $ver = Invoke-RestMethod -Uri "http://127.0.0.1:$CdpPort/json/version" -TimeoutSec 2 -ErrorAction Stop
            if ($ver -and $ver.webSocketDebuggerUrl) {
                $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $CdpPort -ErrorAction Stop)
                if (-not $listeners.Count -or @($listeners | Where-Object { $_.OwningProcess -ne $procId -or $_.LocalAddress -ne '127.0.0.1' }).Count) {
                    throw 'Debugger listener does not belong exclusively to the QA app on loopback.'
                }
                if ($p.StartTime.ToUniversalTime().Ticks -ne $procStartTime) { throw 'QA app PID identity changed.' }
                $ready = $true
                break
            }
        } catch {
            Start-Sleep -Milliseconds 500
        }
    }

    if (-not $ready) {
        Stop-OwnedHistoryProcess
        throw "CDP endpoint did not become ready at http://127.0.0.1:$CdpPort within 30s."
    }

    Write-Step "Launched Eve (PID $procId) with loopback CDP debugging on port $CdpPort."
    return $procInfo
}

function Wait-ForOwnedProcessExit {
    param(
        [Parameter(Mandatory)]$ProcInfo,
        [int]$TimeoutSeconds = 30
    )

    $procId = [int]$ProcInfo.Id
    $process = $ProcInfo.Process
    if ($process.WaitForExit($TimeoutSeconds * 1000)) {
        $process.Refresh()
        $exitCode = $process.ExitCode
        $script:OwnedAppPid = $null
        $script:OwnedAppProcessInfo = $null
        if ($null -eq $exitCode -or $exitCode -ne 0) {
            throw "Process $procId returned a nonzero or unavailable exit code; graceful shutdown was not proved."
        }
        Write-Step "Process $procId exited gracefully with code 0."
        return
    }

    Stop-OwnedHistoryProcess
    throw "Process $procId did not exit gracefully within ${TimeoutSeconds}s."
}

function Stop-OwnedHistoryProcess {
    if ($null -ne $script:OwnedAppProcessInfo) {
        $procInfo = $script:OwnedAppProcessInfo
        $procId = [int]$procInfo.Id
        $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
        if ($p -and -not $p.HasExited) {
            if ($p.StartTime.ToUniversalTime().Ticks -eq [long]$procInfo.CreationTicks) {
                Stop-TestProcesses
            }
        }
        $script:OwnedAppProcessInfo = $null
        $script:OwnedAppPid = $null
    } else {
        Stop-TestProcesses
    }
}

function Invoke-RetainedHistoryProbe {
    param(
        [Parameter(Mandatory)][int]$CdpPort,
        [Parameter(Mandatory)][string]$Phase,
        [Parameter(Mandatory)][string]$InstallDir,
        [Parameter(Mandatory)][string]$ExpectationsPath,
        [Parameter(Mandatory)][string]$ExpectedVersion
    )

    $probeScript = Join-Path $script:RepoRoot 'scripts/retained-history-probe.mjs'
    if (-not (Test-Path -LiteralPath $probeScript -PathType Leaf)) {
        throw "CDP probe script missing: $probeScript"
    }

    $arguments = @(
        $probeScript,
        "--port=$CdpPort",
        "--phase=$Phase",
        "--install-dir=$InstallDir",
        "--expectations=$ExpectationsPath",
        "--expected-version=$ExpectedVersion"
    )

    $output = & node @arguments
    if ($LASTEXITCODE -ne 0) {
        throw "CDP probe failed in phase '$Phase': required packaged-app observation was not established."
    }

    $evidence = ($output | Out-String | ConvertFrom-Json)
    if ($evidence.status -ne 'passed' -or $evidence.closeRequested -ne $true) {
        throw "CDP probe phase '$Phase' did not pass or request graceful close."
    }

    Write-Step "CDP probe phase '$Phase' succeeded."
    return $evidence
}

function Observe-RetainedHistoryLaunch {
    param(
        [Parameter(Mandatory)][string]$Phase,
        [Parameter(Mandatory)][string]$InstallDir,
        [Parameter(Mandatory)][string]$UserDataDir,
        [Parameter(Mandatory)][string]$ExpectationsPath,
        [int]$CdpPort = 0
    )

    if ($CdpPort -eq 0) {
        $CdpPort = Get-EphemeralLoopbackPort
    }

    $expectedVersion = if ($Phase.StartsWith('candidate-')) { $script:CandidateVersion } else { $script:BaselineVersion }
    $procInfo = Launch-AppWithCdp -InstallDir $InstallDir -UserDataDir $UserDataDir -CdpPort $CdpPort
    $evidence = $null
    try {
        $evidence = Invoke-RetainedHistoryProbe -CdpPort $CdpPort -Phase $Phase -InstallDir $InstallDir `
            -ExpectationsPath $ExpectationsPath -ExpectedVersion $expectedVersion
        Wait-ForOwnedProcessExit -ProcInfo $procInfo -TimeoutSeconds 30
    } catch {
        Stop-OwnedHistoryProcess
        throw
    }

    $dbPath = Join-Path $UserDataDir 'history.db'
    Assert-SqliteIntegrity -DbPath $dbPath

    return $evidence
}

function Set-FunctionalHistoryPhase {
    param(
        [Parameter(Mandatory)][string]$PhaseName,
        [Parameter(Mandatory)][ValidateSet('started', 'passed', 'failed')][string]$Status,
        [string]$ErrorDetail = '',
        [object]$Observations = $null
    )

    $phase = [ordered]@{
        status        = $Status
        recordedAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
    }
    if ($ErrorDetail) {
        $phase['error'] = 'Generic error: phase failed'
    }
    if ($Observations) {
        $phase['observations'] = $Observations
    }

    $script:FunctionalHistoryEvidence.phases[$PhaseName] = $phase
    $script:FunctionalHistoryEvidence.currentPhase = $PhaseName

    if ($Status -eq 'failed') {
        $script:FunctionalHistoryEvidence.overallStatus = 'failed'
    }
}

function Write-FunctionalHistoryEvidence {
    param(
        [hashtable]$EvidenceData = $null
    )

    if ($null -eq $EvidenceData) {
        $EvidenceData = $script:FunctionalHistoryEvidence
    }

    $evidenceDir = Join-Path $script:RunRoot 'evidence'
    if (-not (Test-Path -LiteralPath $evidenceDir)) {
        New-Item -ItemType Directory -Path $evidenceDir -Force | Out-Null
    }

    $evidencePath = Join-Path $evidenceDir 'functional-history-evidence.json'
    $EvidenceData | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $evidencePath -Encoding utf8
    Write-Step "Wrote aggregate functional History evidence to $evidencePath."
}

function Invoke-RetainedHistoryCi {
    param(
        [string]$RetainedArtifactDir = $script:RetainedArtifactDir,
        [string]$ExpectedCommit = $script:ExpectedCommit,
        [Parameter(Mandatory)][System.Collections.IDictionary]$Candidate
    )

    Write-Step 'Starting Retained History acceptance lifecycle.'
    Assert-RetainedHistoryCiHost -ExpectedCommit $ExpectedCommit -RepoRoot $script:RepoRoot
    Assert-NodeWebSocketCapability

    # Harness release versions may advance independently of the immutable candidate.
    $script:CandidateVersion = $Candidate.CandidateVersion
    $baselines = @(Get-UpgradeBaselines)
    $sourceEvidence = if ($Candidate.Source -eq 'retained') {
        [ordered]@{ source = 'retained'; runId = $Candidate.RunId; artifactId = $Candidate.ArtifactId
            zipSha256 = $Candidate.ZipSha256; zipBytes = $Candidate.ZipBytes }
    } else {
        [ordered]@{ source = 'published'; releaseId = $Candidate.ReleaseId }
    }
    $script:FunctionalHistoryComplete = $false
    $script:FunctionalHistoryEvidence = [ordered]@{
        schema                = 1
        harnessCommit         = $ExpectedCommit
        candidateCommit       = $Candidate.CandidateCommit
        candidateVersion      = $script:CandidateVersion
        candidateSource       = $sourceEvidence
        manifestSha256        = $Candidate.ManifestSha256
        payloadManifestSha256 = $Candidate.PayloadManifestSha256
        candidateFileSha256   = $Candidate.Files
        baselines             = @($baselines | ForEach-Object { $_.Tag })
        startTimeUtc          = [DateTimeOffset]::UtcNow.ToString('o')
        currentPhase          = 'candidate_verification'
        phases                = [ordered]@{}
        disclaimers           = [ordered]@{
            seeded       = $true
            newDictation = $false
            reboot       = $false
            mic          = $false
            editor       = $false
        }
        overallStatus         = 'started'
    }

    $candidateInstaller = Join-Path $script:CandidateArtifactDir "Eve.Web.Setup.$script:CandidateVersion.exe"

    try {
        Assert-NoNvidiaDriver

        Set-FunctionalHistoryPhase -PhaseName 'candidate_verification' -Status 'started'
        Assert-RetainedCandidateStaging -RetainedDir $RetainedArtifactDir -CandidateArtifactDir $script:CandidateArtifactDir -Candidate $Candidate -Stage
        Set-FunctionalHistoryPhase -PhaseName 'candidate_verification' -Status 'passed'

        Set-FunctionalHistoryPhase -PhaseName 'baseline_download' -Status 'started'
        foreach ($baseline in $baselines) {
            $baselineDir = Join-Path $script:BaselineArtifactDir $baseline.Id
            New-Item -ItemType Directory -Path $baselineDir -Force | Out-Null
            Download-VerifiedBaseline -Baseline $baseline -Destination $baselineDir
        }
        Set-FunctionalHistoryPhase -PhaseName 'baseline_download' -Status 'passed'

        foreach ($baseline in $baselines) {
            $phasePrefix = "$($baseline.Id)_"
            $script:BaselineVersion = $baseline.Version
            $baselineDir = Join-Path $script:BaselineArtifactDir $baseline.Id
            $baselineInstaller = Join-Path $baselineDir "Eve.Web.Setup.$($baseline.Version).exe"
            $baselineProfileRoot = Join-Path $script:RunRoot "profile-$($baseline.Id)"
            $baselineInstallDir = Join-Path $script:RunRoot "install-$($baseline.Id)\Programs\Eve"
            $userData = Join-Path $baselineProfileRoot 'Eve'
            $expectationsPath = Join-Path $script:RunRoot "expectations-$($baseline.Id).json"
            New-Item -ItemType Directory -Path $baselineProfileRoot, (Split-Path -Parent $baselineInstallDir) -Force | Out-Null
            $script:ProfileRoot = $baselineProfileRoot
            $script:CurrentInstallDir = $baselineInstallDir
            [ordered]@{ records = @() } | ConvertTo-Json | Set-Content -LiteralPath $expectationsPath -Encoding utf8

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}qa_profile_setup" -Status 'started'
            Initialize-PreseededSettings -UserDataDir $userData
            Initialize-SyntheticSentinels -UserDataDir $userData -CacheRoot $script:CacheRoot -GpuPackRoot $script:GpuPackRoot
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}qa_profile_setup" -Status 'passed'

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_install" -Status 'started'
            Invoke-Installer -Installer $baselineInstaller -InstallDir $baselineInstallDir
            Assert-Installed -Version $baseline.Version
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_install" -Status 'passed'

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_initialize" -Status 'started'
            $obsInit = Observe-RetainedHistoryLaunch -Phase 'baseline-initialize' -InstallDir $baselineInstallDir -UserDataDir $userData -ExpectationsPath $expectationsPath
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_initialize" -Status 'passed' -Observations $obsInit.observations

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}database_seed" -Status 'started'
            $dbPath = Join-Path $userData 'history.db'
            $seedManifest = Invoke-HistoryDatabaseSeed -DbPath $dbPath
            [ordered]@{ records = $seedManifest.records } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $expectationsPath -Encoding utf8
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}database_seed" -Status 'passed' -Observations $seedManifest

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_read" -Status 'started'
            $obsBaseRead = Observe-RetainedHistoryLaunch -Phase 'baseline-read' -InstallDir $baselineInstallDir -UserDataDir $userData -ExpectationsPath $expectationsPath
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_read" -Status 'passed' -Observations $obsBaseRead.observations

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}candidate_upgrade" -Status 'started'
            Assert-RetainedCandidateStaging -RetainedDir $RetainedArtifactDir -CandidateArtifactDir $script:CandidateArtifactDir -Candidate $Candidate
            Invoke-Installer -Installer $candidateInstaller -InstallDir $baselineInstallDir
            Assert-Installed -Version $script:CandidateVersion -VerifyCandidatePayload
            Assert-SyntheticSentinelSet -UserDataDir $userData -CacheRoot $script:CacheRoot -GpuPackRoot $script:GpuPackRoot
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}candidate_upgrade" -Status 'passed'

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}candidate_upgrade_read_mutate" -Status 'started'
            $obsMutate = Observe-RetainedHistoryLaunch -Phase 'candidate-upgrade-read-mutate' -InstallDir $baselineInstallDir -UserDataDir $userData -ExpectationsPath $expectationsPath
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}candidate_upgrade_read_mutate" -Status 'passed' -Observations $obsMutate.observations

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}candidate_relaunch_verify" -Status 'started'
            $obsRelaunch = Observe-RetainedHistoryLaunch -Phase 'candidate-relaunch-verify' -InstallDir $baselineInstallDir -UserDataDir $userData -ExpectationsPath $expectationsPath
            Assert-SyntheticSentinelSet -UserDataDir $userData -CacheRoot $script:CacheRoot -GpuPackRoot $script:GpuPackRoot
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}candidate_relaunch_verify" -Status 'passed' -Observations $obsRelaunch.observations

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}candidate_uninstall" -Status 'started'
            Uninstall-Current -Version $script:CandidateVersion
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}candidate_uninstall" -Status 'passed'

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_rollback_install" -Status 'started'
            Invoke-Installer -Installer $baselineInstaller -InstallDir $baselineInstallDir
            Assert-Installed -Version $baseline.Version
            Assert-SyntheticSentinelSet -UserDataDir $userData -CacheRoot $script:CacheRoot -GpuPackRoot $script:GpuPackRoot
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_rollback_install" -Status 'passed'

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_rollback_read" -Status 'started'
            $obsRollback = Observe-RetainedHistoryLaunch -Phase 'baseline-rollback-read' -InstallDir $baselineInstallDir -UserDataDir $userData -ExpectationsPath $expectationsPath
            Assert-SyntheticSentinelSet -UserDataDir $userData -CacheRoot $script:CacheRoot -GpuPackRoot $script:GpuPackRoot
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_rollback_read" -Status 'passed' -Observations $obsRollback.observations

            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_uninstall" -Status 'started'
            Uninstall-Current -Version $baseline.Version
            Set-FunctionalHistoryPhase -PhaseName "${phasePrefix}baseline_uninstall" -Status 'passed'
        }

        Set-FunctionalHistoryPhase -PhaseName 'candidate_final_binding' -Status 'started'
        Assert-RetainedCandidateStaging -RetainedDir $RetainedArtifactDir -CandidateArtifactDir $script:CandidateArtifactDir -Candidate $Candidate
        Set-FunctionalHistoryPhase -PhaseName 'candidate_final_binding' -Status 'passed'

        $script:FunctionalHistoryComplete = $true
    } catch {
        Set-FunctionalHistoryPhase -PhaseName $script:FunctionalHistoryEvidence.currentPhase -Status 'failed'
        $script:FunctionalHistoryEvidence.overallStatus = 'failed'
        $script:FunctionalHistoryEvidence.error = 'Generic error: lifecycle execution failed.'
        throw
    } finally {
        $cleanupFailed = $false
        try {
            Stop-OwnedHistoryProcess
        } catch {
            $cleanupFailed = $true
            $script:FunctionalHistoryEvidence.overallStatus = 'failed'
            $script:FunctionalHistoryEvidence.error = 'Generic error: cleanup failed.'
        }

        if ($script:FunctionalHistoryEvidence.overallStatus -ne 'failed') {
            $allPassed = $true
            foreach ($p in $script:FunctionalHistoryEvidence.phases.Values) {
                if ($p.status -ne 'passed') { $allPassed = $false; break }
            }
            if ($allPassed -and $script:FunctionalHistoryComplete) {
                $script:FunctionalHistoryEvidence.overallStatus = 'passed'
            } else {
                $script:FunctionalHistoryEvidence.overallStatus = 'failed'
            }
        }
        $script:FunctionalHistoryEvidence.endTimeUtc = [DateTimeOffset]::UtcNow.ToString('o')
        Write-FunctionalHistoryEvidence -EvidenceData $script:FunctionalHistoryEvidence

        if ($cleanupFailed) {
            throw 'Generic error: cleanup failed.'
        }
    }
    if ($script:FunctionalHistoryEvidence.overallStatus -ne 'passed') { throw 'Functional History observations incomplete.' }
    Write-Step 'PASS: Retained candidate functional History acceptance lifecycle completed successfully.'
}
