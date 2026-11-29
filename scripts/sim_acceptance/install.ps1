[CmdletBinding(DefaultParameterSetName = 'Retained')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Retained')][ValidatePattern('\A[1-9][0-9]*\z')][string]$RunId,
    [Parameter(Mandatory, ParameterSetName = 'Retained')][ValidatePattern('\A[1-9][0-9]*\z')][string]$ArtifactId,
    [Parameter(Mandatory, ParameterSetName = 'Published')][ValidatePattern('\Av\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\z')][string]$ReleaseTag,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9a-fA-F]{40}\z')][string]$Commit,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9a-fA-F]{64}\z')][string]$ManifestSha256
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_ACTIONS -ne 'true' -or $env:GITHUB_EVENT_NAME -notin @('workflow_dispatch', 'pull_request') -or
    $env:GITHUB_REPOSITORY -cne 'burntcookiedough/eve-windows-dictation' -or !$env:RUNNER_TEMP) {
    throw 'Simulated acceptance requires the repository''s disposable GitHub-hosted Windows runner.'
}
if ($env:GITHUB_EVENT_NAME -eq 'pull_request') {
    if ($PSCmdlet.ParameterSetName -ne 'Published') { throw 'Pull requests require a pinned published release.' }
    $event = Get-Content -LiteralPath $env:GITHUB_EVENT_PATH -Raw | ConvertFrom-Json
    if ($event.pull_request.head.repo.full_name -cne $env:GITHUB_REPOSITORY -or $event.pull_request.base.ref -cne 'trunk') {
        throw 'Only pull requests from the same repository to trunk may run packaged trials.'
    }
} elseif ($PSCmdlet.ParameterSetName -ne 'Retained') {
    throw 'Manual dispatch requires a retained candidate.'
}
if ($env:GITHUB_RUN_ID -notmatch '^[1-9][0-9]*$' -or $env:GITHUB_RUN_ATTEMPT -notmatch '^[1-9][0-9]*$') {
    throw 'A unique hosted run and attempt are required.'
}
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$script:RepoRoot = $repo
. (Join-Path $repo 'scripts/retained-history-ci.ps1')

function Initialize-PublishedSimCandidate {
    param([string]$Bundle, [string]$Root, [string]$Repository, [string]$Tag,
          [string]$ExpectedCommit, [string]$ExpectedManifestSha256)

    New-Item -ItemType Directory -Path $Bundle | Out-Null
    & gh release download $Tag --repo $Repository --dir $Bundle --pattern '*' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not download the pinned published release.' }
    $verification = @{
        Mode = 'Verify'; ArtifactDir = $Bundle; ExpectedTag = $Tag
        ExpectedCommit = $ExpectedCommit; ExpectedManifestSha256 = $ExpectedManifestSha256
        AllowUnsigned = $true
    }
    & (Join-Path $script:RepoRoot 'scripts/release-artifacts.ps1') @verification
    if ($LASTEXITCODE -ne 0) { throw 'Published release verification failed.' }

    # Derive installed-file expectations from the already verified payload archive.
    $sevenZip = Resolve-SevenZip -ExplicitPath (Join-Path $env:ProgramFiles '7-Zip/7z.exe')
    $extract = Join-Path $Root 'verified-payload'
    $manifest = Join-Path $Root 'candidate-payload-manifest.json'
    & $sevenZip x (Join-Path $Bundle "murmur-$($Tag.Substring(1))-x64.nsis.7z") "-o$extract" -y | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not extract the verified release payload.' }
    New-InstalledPayloadManifest -SourceDir $extract -OutputFile $manifest
    return $manifest
}

Assert-ExpectedCommit -Commit $env:GITHUB_SHA -RepoRoot $repo
$root = Join-Path $env:RUNNER_TEMP "eve-sim-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"
if (Test-Path -LiteralPath $root) { throw 'Hosted scratch directory already exists.' }
New-Item -ItemType Directory -Path $root | Out-Null
$bundle = Join-Path $root 'candidate'
$commit = $Commit.ToLowerInvariant()
$digest = $ManifestSha256.ToLowerInvariant()
$identity = @{ commit = $commit; manifest_sha256 = $digest }
try {
    if ($PSCmdlet.ParameterSetName -eq 'Published') {
        $pins = @{
            Bundle = $bundle; Root = $root; Repository = $env:GITHUB_REPOSITORY
            Tag = $ReleaseTag; ExpectedCommit = $commit; ExpectedManifestSha256 = $digest
        }
        $manifest = Initialize-PublishedSimCandidate @pins
        $stage = $bundle
        $tag = $ReleaseTag
        $identity.release_tag = $tag
    } else {
        $version = (Get-Content -LiteralPath (Join-Path $repo 'app/package.json') -Raw | ConvertFrom-Json).version
        $tag = "v$version"
        $pins = @{
            RetainedDir = $bundle; Source = 'retained'; CandidateId = $ArtifactId
            CandidateCommit = $commit; CandidateTag = $tag; ExpectedManifestSha256 = $digest
        }
        $candidate = Save-RetainedHistoryCandidate @pins
        if ($candidate.RunId -cne $RunId) { throw 'The retained artifact does not belong to the requested run.' }
        $stage = Join-Path $root 'verified-stage'
        New-Item -ItemType Directory -Path $stage | Out-Null
        function Write-Step { param([string]$Message) Write-Host $Message }
        Assert-RetainedCandidateStaging -RetainedDir $bundle -CandidateArtifactDir $stage -Candidate $candidate -Stage
        $manifest = Join-Path $stage 'candidate-payload-manifest.json'
        $identity.run_id = $candidate.RunId
        $identity.artifact_id = $candidate.ArtifactId
    }
} finally {
    $env:GH_TOKEN = $null
}
$install = Join-Path $root 'install'
$wrapper = Join-Path $stage "Eve.Web.Setup.$($tag.Substring(1)).exe"

$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\0204d005-75b3-5b31-b1f6-ef2831e2b204'
if (Test-Path -LiteralPath $uninstallKey) { throw 'Eve is already installed on the runner.' }
$installer = Start-Process -FilePath $wrapper -ArgumentList @('/S', "/D=$install") -WorkingDirectory $stage -WindowStyle Hidden -Wait -PassThru
if ($installer.ExitCode -ne 0) { throw "Verified installer exit code $($installer.ExitCode)." }
Assert-InstalledPayload -InstallDir $install -ManifestPath $manifest
$identity = $identity | ConvertTo-Json -Compress
"root=$root" | Add-Content -LiteralPath $env:GITHUB_OUTPUT
"install=$install" | Add-Content -LiteralPath $env:GITHUB_OUTPUT
"version=$($tag.Substring(1))" | Add-Content -LiteralPath $env:GITHUB_OUTPUT
"identity=$identity" | Add-Content -LiteralPath $env:GITHUB_OUTPUT
