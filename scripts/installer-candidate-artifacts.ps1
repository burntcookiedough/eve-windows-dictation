# Dot-source only: these helpers never run an installer.
Set-StrictMode -Version Latest

function Get-UpgradeBaselines {
    return @(
        [pscustomobject]@{
            Id                 = 'alpha5'
            Tag                = 'v0.8.2-alpha.5'
            Version            = '0.8.2-alpha.5'
            Commit             = 'f0ae5d902fbb47f4cae240a68932a5b76cf6a187'
            ReleaseId          = '392037744'
            Prerelease         = $true
            ManifestName       = 'eve-v0.8.2-alpha.5-artifact-manifest.json'
            ManifestAssetCount = 6
            Assets             = @(
                [pscustomobject]@{ Name = 'murmur-0.8.2-alpha.5-x64.nsis.7z'; Id = '574608952'; Bytes = [int64]1860486151; Digest = 'sha256:ec0f67f2acb1ea6fa479a7a65e9fc712424b23335700fcd17e0a289f18631563' }
                [pscustomobject]@{ Name = 'Eve.Web.Setup.0.8.2-alpha.5.exe'; Id = '574608953'; Bytes = [int64]654605; Digest = 'sha256:1616d072bd7d230f013976f3659e9e037b2d2e212413ea78cbef2fe8e5db194c' }
                [pscustomobject]@{ Name = 'latest.yml'; Id = '574608954'; Bytes = [int64]598; Digest = 'sha256:acdb4a9ab42b15872885698a0874b1e417126e00a6ce9750abae7863d6836016' }
                [pscustomobject]@{ Name = 'SHA256SUMS.txt'; Id = '574608955'; Bytes = [int64]277; Digest = 'sha256:b40424f2c9bc980fcb8fa8795caa84c9b65d6c4d4b9c350850d311801ae0b5ee' }
                [pscustomobject]@{ Name = 'eve-v0.8.2-alpha.5-artifact-manifest.json'; Id = '574608956'; Bytes = [int64]2020; Digest = 'sha256:f3ee241f1e6ce39ace05f88b90d1c05cd526e97ce66b6e9c28cf62e335a9ada3' }
                [pscustomobject]@{ Name = 'SHA512SUMS.txt'; Id = '574608982'; Bytes = [int64]469; Digest = 'sha256:a09b70fbedc9eb42bfd4b0fde02175323e62f518c03715d2abf75ef8e655e9ca' }
                [pscustomobject]@{ Name = 'THIRD_PARTY_NOTICES.txt'; Id = '574608995'; Bytes = [int64]9927; Digest = 'sha256:f1bd635761bd739276b03083bd46518f69b7c49308c61074c18a300f443a819c' }
            )
        }
        [pscustomobject]@{
            Id                 = 'beta3'
            Tag                = 'v0.9.0-beta.3'
            Version            = '0.9.0-beta.3'
            Commit             = '23f123f7a2823e07e409013cdaa2312ec5e8c25b'
            ReleaseId          = '464495873'
            Prerelease         = $true
            ManifestName       = 'eve-v0.9.0-beta.3-artifact-manifest.json'
            ManifestAssetCount = 6
            Assets             = @(
                [pscustomobject]@{ Name = 'murmur-0.9.0-beta.3-x64.nsis.7z'; Id = '816561802'; Bytes = [int64]212350370; Digest = 'sha256:a4bbefae3912e0e44da88334b0cd40b0faac92d6faad3d921c4fa0c91691740f' }
                [pscustomobject]@{ Name = 'Eve.Web.Setup.0.9.0-beta.3.exe'; Id = '816561803'; Bytes = [int64]654634; Digest = 'sha256:0eeca408cbe17ed2380871d848e23b27de3f14cb02fb757c49d637fc798d2c3d' }
                [pscustomobject]@{ Name = 'latest.yml'; Id = '816561808'; Bytes = [int64]591; Digest = 'sha256:e78646e4e09bb3107a716400616959db2473ca20334cb35b19d7cdca4c0d8389' }
                [pscustomobject]@{ Name = 'SHA256SUMS.txt'; Id = '816561810'; Bytes = [int64]366; Digest = 'sha256:c90010dfc457d0694064619234255a41558db52782fd37105e105822e057fac7' }
                [pscustomobject]@{ Name = 'eve-v0.9.0-beta.3-artifact-manifest.json'; Id = '816561901'; Bytes = [int64]2015; Digest = 'sha256:4acb96288432d01e7d601085e1dbccb8872b932659552e63855b83c73cd6d450' }
                [pscustomobject]@{ Name = 'SHA512SUMS.txt'; Id = '816561801'; Bytes = [int64]622; Digest = 'sha256:5464b63a39847359891797a8bfde35b4f3518ed8266b34997a681b7f11ee29b2' }
                [pscustomobject]@{ Name = 'THIRD_PARTY_NOTICES.txt'; Id = '816561888'; Bytes = [int64]9493; Digest = 'sha256:960840d572b2875e2f81b85d89dac1f0028f2a42d92f5b416e6056c170466310' }
            )
        }
        [pscustomobject]@{
            Id                 = 'beta4'
            Tag                = 'v0.9.0-beta.4'
            Version            = '0.9.0-beta.4'
            Commit             = 'd5f2f33477f3d2fb53dfebdfada1a1188cb8076e'
            ReleaseId          = '467023568'
            Prerelease         = $true
            ManifestName       = ''
            ManifestAssetCount = 0
            Assets             = @(
                [pscustomobject]@{ Name = 'Eve.Web.Setup.0.9.0-beta.4.exe'; Id = '824550806'; Bytes = [int64]683199; Digest = 'sha256:e8b7b189be128c80c6989f8fe0109411d26775e13fb29b1e3b176a098aa155a8' }
                [pscustomobject]@{ Name = 'murmur-0.9.0-beta.4-x64.nsis.7z'; Id = '824550779'; Bytes = [int64]212344307; Digest = 'sha256:99bbdfae32d468dd044b6c96dcc9eb0e3ea220bcb0c55c33cf924a06423d049b' }
                [pscustomobject]@{ Name = 'SHA256SUMS.txt'; Id = '824550821'; Bytes = [int64]197; Digest = 'sha256:4718e17985e6627414123c681dab4b7691de3fac5f27cbd81c695eb64a11c263' }
            )
        }
        [pscustomobject]@{
            Id                 = 'beta5'
            Tag                = 'v0.9.0-beta.5'
            Version            = '0.9.0-beta.5'
            Commit             = '93e54838ea74d677a7e23021aae3ecb7c7d8c626'
            ReleaseId          = '468731231'
            Prerelease         = $false
            ManifestName       = ''
            ManifestAssetCount = 0
            Assets             = @(
                [pscustomobject]@{ Name = 'Eve.Web.Setup.0.9.0-beta.5.exe'; Id = '830633945'; Bytes = [int64]683651; Digest = 'sha256:a6c8137fc034525a65cd719a6b3cddd57951df14a3e8c778c980b2de3390285f' }
                [pscustomobject]@{ Name = 'murmur-0.9.0-beta.5-x64.nsis.7z'; Id = '830633953'; Bytes = [int64]211984864; Digest = 'sha256:e048db7cfb2a1f8c512d382b9ee4d3586291a667fd19b6357e8d404a50dac9a1' }
                [pscustomobject]@{ Name = 'SHA256SUMS.txt'; Id = '830633943'; Bytes = [int64]197; Digest = 'sha256:8009d500dde9ff1038eff4002e6b5fd1c80d27b04ec91b9b747d032c39b2f88d' }
            )
        }
    )
}

function Invoke-GhJson {
    param([Parameter(Mandatory)][string]$Endpoint)
    $output = & gh api $Endpoint
    if ($LASTEXITCODE -ne 0) { throw "GitHub API request failed: $Endpoint" }
    return ($output | Out-String | ConvertFrom-Json -Depth 30)
}

function Resolve-TagCommit {
    param([Parameter(Mandatory)][string]$Tag, [Parameter(Mandatory)][string]$Repository)
    $ref = Invoke-GhJson -Endpoint "repos/$Repository/git/ref/tags/$Tag"
    $target = $ref.object
    $depth = 0
    while ($target.type -eq 'tag') {
        $depth++
        if ($depth -gt 4) { throw 'Baseline tag indirection exceeded the supported bound.' }
        $tagData = Invoke-GhJson -Endpoint "repos/$Repository/git/tags/$($target.sha)"
        $target = $tagData.object
    }
    if ($target.type -ne 'commit') { throw "Published baseline tag $Tag does not resolve to a commit." }
    return [string]$target.sha
}

function Download-VerifiedBaseline {
    param(
        [Parameter(Mandatory)]$Baseline,
        [Parameter(Mandatory)][string]$Destination
    )

    if (-not (Get-Command gh -ErrorAction SilentlyContinue) -or -not (Get-Command curl.exe -ErrorAction SilentlyContinue)) {
        throw 'The hosted runner must provide gh and curl.exe for authenticated release asset verification.'
    }
    $Repository = 'burntcookiedough/eve-windows-dictation'
    $tag = [string]$Baseline.Tag
    $version = [string]$Baseline.Version
    $resolvedTagCommit = Resolve-TagCommit -Tag $tag -Repository $Repository
    if ($resolvedTagCommit -ne $Baseline.Commit) {
        throw "Published $tag tag commit differs from the pinned baseline."
    }

    $release = Invoke-GhJson -Endpoint "repos/$Repository/releases/$($Baseline.ReleaseId)"
    if ([string]$release.id -ne $Baseline.ReleaseId -or $release.draft -ne $false -or [bool]$release.prerelease -ne [bool]$Baseline.Prerelease -or
        $release.tag_name -ne $tag -or $release.target_commitish -ne $resolvedTagCommit) {
        throw "The published $tag release identity or state differs from the pinned baseline."
    }

    $pins = @($Baseline.Assets)
    $assets = @($release.assets)
    if ($assets.Count -ne $pins.Count) { throw "Published $tag asset count differs from the pinned baseline." }
    $expectedNames = @($pins.Name | Sort-Object) -join "`n"
    $actualNames = @($assets.name | Sort-Object) -join "`n"
    if ($actualNames -ne $expectedNames) { throw "Published $tag asset allowlist differs from the pinned baseline." }

    foreach ($pin in $pins) {
        $asset = @($assets | Where-Object { $_.name -eq $pin.Name })
        if ($asset.Count -ne 1 -or [string]$asset[0].id -ne $pin.Id -or [int64]$asset[0].size -ne $pin.Bytes -or
            [string]$asset[0].digest -ne $pin.Digest -or $asset[0].state -ne 'uploaded' -or
            [string]$asset[0].url -ne "https://api.github.com/repos/$Repository/releases/assets/$($pin.Id)") {
            throw "Published $tag asset metadata differs from its pin: $($pin.Name)"
        }
    }

    $installerName = "Eve.Web.Setup.$version.exe"
    $payloadName = "murmur-$version-x64.nsis.7z"
    $manifestName = [string]$Baseline.ManifestName
    $checksumsOnly = -not $manifestName -and $Baseline.ManifestAssetCount -eq 0 -and $pins.Count -eq 3
    $downloadNames = @($installerName, $payloadName, 'SHA256SUMS.txt')
    if (-not $checksumsOnly) {
        if (-not $manifestName) { throw "Pinned baseline $tag is missing ManifestName." }
        $downloadNames += $manifestName
    }

    foreach ($pin in $pins | Where-Object { $_.Name -in $downloadNames }) {
        $asset = @($assets | Where-Object { $_.name -eq $pin.Name })[0]
        $targetPath = Join-Path $Destination $pin.Name
        Write-Host "Downloading pinned $tag asset $($pin.Name) ($($pin.Bytes) bytes)"
        & curl.exe --silent --show-error --fail --location --retry 3 --retry-all-errors `
            --header "Authorization: Bearer $env:GH_TOKEN" `
            --header 'Accept: application/octet-stream' `
            --output $targetPath `
            $asset.url
        if ($LASTEXITCODE -ne 0) { throw "Authenticated download failed for $($pin.Name)." }
        $file = Get-Item -LiteralPath $targetPath
        $digest = 'sha256:' + (Get-FileHash -LiteralPath $targetPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($file.Length -ne $pin.Bytes -or $digest -ne $pin.Digest) { throw "Downloaded $tag asset failed size or digest validation: $($pin.Name)" }
    }

    if ($checksumsOnly) {
        $checksumsDigest = ($pins | Where-Object Name -CEQ 'SHA256SUMS.txt').Digest
        & (Join-Path $PSScriptRoot 'release-artifacts.ps1') -Mode VerifyRelease -ArtifactDir $Destination `
            -ExpectedTag $tag -ExpectedChecksumsSha256 ($checksumsDigest.Substring(7)) -AllowUnsigned
        Write-Host "Verified published $tag release assets against release ID $($Baseline.ReleaseId) and SHA256SUMS.txt."
        return
    }

    $checksumLines = Get-Content -LiteralPath (Join-Path $Destination 'SHA256SUMS.txt')
    $seenChecksums = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)

    $manifestPath = Join-Path $Destination $manifestName
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -Depth 20
    if ($manifest.schema -ne 1 -or $manifest.tag -ne $tag -or $manifest.version -ne $version -or
        $manifest.commit -ne $resolvedTagCommit -or @($manifest.assets).Count -ne [int]$Baseline.ManifestAssetCount) {
        throw "Published $tag artifact manifest identity or schema is invalid."
    }
    foreach ($entry in @($manifest.assets)) {
        $pin = @($pins | Where-Object { $_.Name -eq $entry.name })
        if ($pin.Count -ne 1 -or [int64]$entry.bytes -ne $pin[0].Bytes -or [string]$entry.sha256 -notmatch '^[0-9a-f]{64}$' -or [string]$entry.sha512 -notmatch '^[0-9a-f]{128}$' -or ('sha256:' + [string]$entry.sha256) -ne $pin[0].Digest) {
            throw "Published $tag manifest entry is malformed: $($entry.name)"
        }
    }
    foreach ($line in $checksumLines) {
        if ($line -notmatch '^([0-9a-fA-F]{64}) \*?(.+)$') { throw "Published $tag SHA256SUMS.txt contains a malformed entry." }
        $name = $Matches[2]
        $entry = @($manifest.assets | Where-Object { $_.name -eq $name })
        if (-not $seenChecksums.Add($name) -or $entry.Count -ne 1 -or $Matches[1].ToLowerInvariant() -ne $entry[0].sha256) {
            throw "Published $tag checksum does not agree with the manifest: $name"
        }
    }
    foreach ($name in @($installerName, $payloadName)) {
        if (-not $seenChecksums.Contains($name)) { throw "Published $tag SHA256SUMS.txt is missing required entry: $name" }
        $entry = @($manifest.assets | Where-Object { $_.name -eq $name })[0]
        $file = Get-Item -LiteralPath (Join-Path $Destination $name)
        if ($file.Length -ne [int64]$entry.bytes -or (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA512).Hash.ToLowerInvariant() -ne $entry.sha512) {
            throw "Published $tag artifact does not match its SHA-512 manifest entry: $name"
        }
    }
    Write-Host "Verified published $tag release assets against release ID $($Baseline.ReleaseId) and its manifest."
}

function Assert-SyntheticSentinelSet {
    param(
        [Parameter(Mandatory)][string]$UserDataDir,
        [Parameter(Mandatory)][string]$CacheRoot,
        [Parameter(Mandatory)][string]$GpuPackRoot
    )
    $checks = @(
        @((Join-Path $UserDataDir 'installer-lifecycle-sentinel.txt'), 'eve-alpha7-profile-sentinel', 'Synthetic Eve profile sentinel was removed or changed.'),
        @((Join-Path $CacheRoot 'installer-lifecycle-sentinel.txt'), 'eve-alpha7-cache-sentinel', 'Synthetic model cache sentinel was removed or changed.'),
        @((Join-Path $GpuPackRoot 'installer-lifecycle-sentinel.txt'), 'eve-alpha7-gpu-pack-sentinel', 'Synthetic GPU pack sentinel was removed or changed.')
    )
    foreach ($check in $checks) {
        if (-not (Test-Path -LiteralPath $check[0] -PathType Leaf) -or (Get-Content -LiteralPath $check[0] -Raw) -cne $check[1]) {
            throw $check[2]
        }
    }
}

function Assert-ExpectedCommit {
    param([Parameter(Mandatory)][string]$Commit, [Parameter(Mandatory)][string]$RepoRoot)
    if ($Commit -cnotmatch '^[0-9a-f]{40}$') { throw 'ExpectedCommit must be a lowercase 40-character SHA.' }
    $head = & git -C $RepoRoot rev-parse HEAD 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $head) { throw 'Cannot verify candidate source HEAD.' }
    if ($head.Trim() -cne $Commit) { throw 'ExpectedCommit does not match git HEAD.' }
}

function Get-CandidateRuntimeVersion {
    param([Parameter(Mandatory)][string]$WinUnpackedDir)
    $python = Join-Path $WinUnpackedDir 'resources/server/.runtime/python.exe'
    if (-not (Test-Path -LiteralPath $python -PathType Leaf)) { throw 'Bundled candidate Python is missing.' }
    $version = & $python -B -I -c 'import sys; print(sys.version.split()[0])'
    if ($LASTEXITCODE -ne 0 -or $version -notmatch '^3\.11\.\d+$') { throw 'Cannot identify bundled candidate Python3.11.' }
    return $version.Trim()
}

function New-CandidateArtifactSet {
    param(
        [Parameter(Mandatory)][string]$SourceBuildDir,
        [Parameter(Mandatory)][string]$WinUnpackedDir,
        [Parameter(Mandatory)][string]$TargetDir,
        [Parameter(Mandatory)][string]$CandidateVersion,
        [Parameter(Mandatory)][string]$ExpectedCommit,
        [Parameter(Mandatory)][string]$RepoRoot
    )
    Assert-ExpectedCommit -Commit $ExpectedCommit -RepoRoot $RepoRoot
    if ($CandidateVersion -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { throw 'Invalid candidate version.' }
    if (Test-Path -LiteralPath $TargetDir) { throw 'Target candidate artifact directory already exists and is not empty or owned by an earlier attempt.' }
    if (Test-Path -LiteralPath (Join-Path $SourceBuildDir 'latest.yml')) { throw 'Unexpected latest.yml in nsis-web build output.' }
    foreach ($legalFile in @('resources/legal/THIRD_PARTY_NOTICES.txt', 'resources/legal/LICENSE.txt', 'resources/legal/NOTICE.txt')) {
        if (-not (Test-Path -LiteralPath (Join-Path $WinUnpackedDir $legalFile) -PathType Leaf)) {
            throw "Bundled candidate legal resource is missing: $legalFile"
        }
    }
    $runtimeVersion = Get-CandidateRuntimeVersion -WinUnpackedDir $WinUnpackedDir
    Assert-SevenZipArchiveMethods -ArchivePath (Join-Path $SourceBuildDir "murmur-$CandidateVersion-x64.nsis.7z") -AppDir (Join-Path $RepoRoot 'app')
    New-Item -ItemType Directory -Path $TargetDir | Out-Null
    $names = @("Eve.Web.Setup.$CandidateVersion.exe", "murmur-$CandidateVersion-x64.nsis.7z")
    foreach ($name in $names) {
        Copy-Item -LiteralPath (Join-Path $SourceBuildDir $name) -Destination (Join-Path $TargetDir $name) -ErrorAction Stop
    }
    $checksumsPath = Join-Path $TargetDir 'SHA256SUMS.txt'
    @(foreach ($name in $names) { "{0} *{1}" -f (Get-FileHash -LiteralPath (Join-Path $TargetDir $name) -Algorithm SHA256).Hash.ToLowerInvariant(), $name }) |
        Set-Content -LiteralPath $checksumsPath -Encoding ascii
    $checksumsHash = (Get-FileHash -LiteralPath $checksumsPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $releaseScript = Join-Path $RepoRoot 'scripts/release-artifacts.ps1'
    & $releaseScript -Mode Create -ArtifactDir $TargetDir -ExpectedTag "v$CandidateVersion" -ExpectedCommit $ExpectedCommit
    $manifest = Join-Path $TargetDir "eve-v$CandidateVersion-artifact-manifest.json"
    $manifestHash = (Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash.ToLowerInvariant()
    & $releaseScript -Mode Verify -ArtifactDir $TargetDir -ExpectedTag "v$CandidateVersion" -ExpectedCommit $ExpectedCommit -ExpectedManifestSha256 $manifestHash -AllowUnsigned
    $qa = Join-Path $TargetDir 'qa'
    New-Item -ItemType Directory -Path $qa | Out-Null
    New-InstalledPayloadManifest -SourceDir $WinUnpackedDir -OutputFile (Join-Path $qa 'candidate-payload-manifest.json')
    [ordered]@{
        schema=1;tag="v$CandidateVersion";commit=$ExpectedCommit;version=$CandidateVersion
        manifestSha256=$manifestHash
        checksumsSha256=$checksumsHash
        payloadManifestSha256=(Get-FileHash -LiteralPath (Join-Path $qa 'candidate-payload-manifest.json') -Algorithm SHA256).Hash.ToLowerInvariant()
        build=@{signed=$false;allowUnsigned=$true;publish='never';target='nsis-web'}
        tools=@{node=(& node --version);bun=(& bun --version);uv=(& uv --version);bundledPython=$runtimeVersion}
        runId=$env:GITHUB_RUN_ID;createdAtUtc=[DateTimeOffset]::UtcNow.ToString('o')
    } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $qa 'candidate-provenance.json') -Encoding utf8
    [ordered]@{
        schema=1;commit=$ExpectedCommit;version=$CandidateVersion;overallStatus='staged';currentPhase='candidate_artifacts_prepared'
        phases=@{candidate_artifacts_prepared=@{status='passed'}}
        disclaimers=@{functionalHistoryProof=$false;physicalMicAcceptance=$false;syntheticSentinelsOnly=$true}
    } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $qa 'candidate-phase-status.json') -Encoding utf8
}

function Assert-CandidateBinding {
    param(
        [string]$CandidateInstaller=$script:candidateInstaller,
        [string]$CandidatePayload=$script:candidatePayload,
        [string]$RetainedDir=$script:RetainedArtifactDir,
        [string]$CandidateVersion=$script:CandidateVersion,
        [string]$RepoRoot=(Split-Path -Parent $PSScriptRoot)
    )
    $qa = Join-Path $RetainedDir 'qa'
    $provenance = Get-Content -LiteralPath (Join-Path $qa 'candidate-provenance.json') -Raw | ConvertFrom-Json
    Assert-ExpectedCommit -Commit $provenance.commit -RepoRoot $RepoRoot
    if ($provenance.schema -ne 1 -or $provenance.version -ne $CandidateVersion) { throw 'Candidate provenance identity mismatch.' }
    & (Join-Path $RepoRoot 'scripts/release-artifacts.ps1') -Mode Verify -ArtifactDir $RetainedDir -ExpectedTag "v$CandidateVersion" -ExpectedCommit $provenance.commit -ExpectedManifestSha256 $provenance.manifestSha256 -AllowUnsigned
    foreach ($pair in @(
        @($CandidateInstaller, (Join-Path $RetainedDir "Eve.Web.Setup.$CandidateVersion.exe")),
        @($CandidatePayload, (Join-Path $RetainedDir "murmur-$CandidateVersion-x64.nsis.7z")),
        @((Join-Path (Split-Path -Parent $CandidateInstaller) 'candidate-payload-manifest.json'), (Join-Path $qa 'candidate-payload-manifest.json'))
    )) {
        if ((Get-FileHash -LiteralPath $pair[0] -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $pair[1] -Algorithm SHA256).Hash) { throw 'Candidate bytes do not match retained copy.' }
    }
    if ((Get-FileHash -LiteralPath (Join-Path $qa 'candidate-payload-manifest.json') -Algorithm SHA256).Hash.ToLowerInvariant() -ne $provenance.payloadManifestSha256) { throw 'Candidate payload manifest hash mismatch.' }
}

function Set-CandidatePhaseStatus {
    param(
        [string]$RetainedDir=$script:RetainedArtifactDir,
        [Parameter(Mandatory)][string]$PhaseName,
        [Parameter(Mandatory)][ValidateSet('started','passed','failed')][string]$Status,
        [string]$ErrorDetail=''
    )
    $path = Join-Path $RetainedDir 'qa/candidate-phase-status.json'
    $data = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json -AsHashtable
    if ($PhaseName -eq 'overall' -and $Status -eq 'passed' -and $data.overallStatus -eq 'failed') { return }
    $recordedOverall = $data.phases['overall']
    if ($PhaseName -eq 'overall' -and $Status -eq 'failed' -and $recordedOverall -and $recordedOverall.status -eq 'failed' -and $recordedOverall['error']) { return }
    $phase = @{status=$Status;recordedAtUtc=[DateTimeOffset]::UtcNow.ToString('o')}
    if ($ErrorDetail) {
        foreach ($root in @($env:GITHUB_WORKSPACE,$env:RUNNER_TEMP)) { if ($root) { $ErrorDetail=$ErrorDetail -replace [regex]::Escape($root),'<qa-root>' } }
        $phase.error = ($ErrorDetail -replace '[A-Za-z]:\\Users\\[^\\\s]+','<user-home>')
    }
    if ($PhaseName -ne 'overall') { $data.currentPhase=$PhaseName }
    if ($PhaseName -eq 'overall' -and $Status -eq 'failed' -and $data.overallStatus -ne 'failed' -and $data.currentPhase) { $data.phases[$data.currentPhase]=$phase }
    $data.phases[$PhaseName]=$phase
    if ($Status -eq 'failed') { $data.overallStatus='failed' }
    elseif ($PhaseName -eq 'overall' -and $Status -eq 'passed' -and $data.overallStatus -ne 'failed') { $data.overallStatus='passed' }
    $data | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $path -Encoding utf8
}
