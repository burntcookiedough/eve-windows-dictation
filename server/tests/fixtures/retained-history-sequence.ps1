param(
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][string]$Mode
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Source, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Retained History script did not parse.' }

$invokeFn = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-RetainedHistoryCi' }, $true))
if ($invokeFn.Count -ne 1) { throw 'Expected exactly one Invoke-RetainedHistoryCi function.' }

$sequence = @($invokeFn[0].Body.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.TryStatementAst] })
if ($sequence.Count -ne 1) { throw 'Expected exactly one try statement in Invoke-RetainedHistoryCi.' }

$allowed = @(
    'Write-Step', 'Assert-NoNvidiaDriver', 'Set-FunctionalHistoryPhase',
    'Assert-RetainedCandidateStaging', 'Download-VerifiedBaseline',
    'Initialize-PreseededSettings', 'Initialize-SyntheticSentinels',
    'Invoke-Installer', 'Assert-Installed', 'Assert-SyntheticSentinelSet',
    'Observe-RetainedHistoryLaunch', 'Invoke-HistoryDatabaseSeed', 'Uninstall-Current',
    'Assert-CandidateBinding', 'Stop-OwnedHistoryProcess', 'Write-FunctionalHistoryEvidence',
    'Join-Path', 'New-Item', 'Out-Null', 'Test-Path', 'Split-Path', 'Get-Content', 'Set-Content', 'Copy-Item',
    'ConvertTo-Json'
)
foreach ($command in $sequence[0].FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true)) {
    if ($command.GetCommandName() -notin $allowed) {
        throw "Unexpected command in extracted sequence: $($command.GetCommandName())"
    }
}

$script:RunRoot = $Root
$script:ProfileRoot = Join-Path $Root 'profile'
$script:CacheRoot = Join-Path $Root 'hf'
$script:GpuPackRoot = Join-Path $Root 'gpu-packs'
$script:InstallDir = Join-Path $Root 'install\Programs\Eve'
$script:CurrentInstallDir = $script:InstallDir
$script:CandidateArtifactDir = Join-Path $Root 'candidate'
$script:BaselineArtifactDir = Join-Path $Root 'baseline'
$script:RetainedArtifactDir = Join-Path $Root 'retained'
$script:BaselineVersion = ''
$script:CandidateVersion = '0.9.0-beta.6'
$Candidate = @{ CandidateVersion = $script:CandidateVersion }
$script:ExpectedCommit = 'b557f7dd772923d35612bde5d32bf8d9103ef42d'
$script:RepoRoot = $Root
$script:Installed = ''
$script:InstalledIsCandidate = $false
$script:Events = @()
$script:InstallDirs = @()
$script:InstallerPaths = @()
$script:StagingCalls = @()
$script:ObservationCalls = @()
$script:InitializerCalls = @()
$script:Stopped = $false
$script:FunctionalHistoryComplete = $false

. (Join-Path $PSScriptRoot '../../../scripts/installer-candidate-artifacts.ps1')
$baselines = @(Get-UpgradeBaselines)

$evidenceDir = Join-Path $script:RunRoot 'evidence'
New-Item -ItemType Directory -Path $evidenceDir, $script:CacheRoot, $script:GpuPackRoot, $script:CandidateArtifactDir, $script:BaselineArtifactDir -Force | Out-Null
$evidencePath = Join-Path $evidenceDir 'functional-history-evidence.json'

$script:FunctionalHistoryEvidence = [ordered]@{
    schema           = 1
    harnessCommit    = $script:ExpectedCommit
    candidateCommit  = 'b557f7dd772923d35612bde5d32bf8d9103ef42d'
    candidateVersion = $script:CandidateVersion
    baselines        = @($baselines | ForEach-Object { $_.Tag })
    startTimeUtc     = [DateTimeOffset]::UtcNow.ToString('o')
    currentPhase     = 'candidate_verification'
    phases           = [ordered]@{}
    disclaimers      = [ordered]@{
        seeded       = $true
        newDictation = $false
        reboot       = $false
        mic          = $false
        editor       = $false
    }
    overallStatus    = 'started'
}

foreach ($assignmentName in @('candidateInstaller')) {
    $assignments = @($invokeFn[0].Body.EndBlock.Statements | Where-Object {
        $_ -is [System.Management.Automation.Language.AssignmentStatementAst] -and
        $_.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and
        $_.Left.VariablePath.UserPath -eq $assignmentName
    })
    if ($assignments.Count -ne 1) { throw "Expected exactly one production $assignmentName assignment." }
    foreach ($command in $assignments[0].FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true)) {
        if ($command.GetCommandName() -ne 'Join-Path') { throw 'Unexpected command in installer assignment.' }
    }
    Invoke-Expression $assignments[0].Extent.Text
}

function Write-Step { param($Message) }
function Assert-NoNvidiaDriver { }

foreach ($functionName in @('Set-FunctionalHistoryPhase', 'Write-FunctionalHistoryEvidence')) {
    $definitions = @($ast.FindAll({ param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $functionName
    }, $true))
    if ($definitions.Count -ne 1) { throw "Expected one production $functionName definition." }
    Invoke-Expression $definitions[0].Extent.Text
}

function Assert-RetainedCandidateStaging {
    param($RetainedDir, $CandidateArtifactDir, $Candidate, [switch]$Stage)
    if ($Candidate.CandidateVersion -cne $script:CandidateVersion -or
        [bool]$Stage -ne ($script:StagingCalls.Count -eq 0)) { throw 'Unexpected candidate binding or staging mode.' }
    $script:StagingCalls += @{ RetainedDir = $RetainedDir; CandidateArtifactDir = $CandidateArtifactDir }
    if ($Mode -eq 'verification-failure') { throw 'Synthetic candidate verification failure.' }
    $script:Events += 'staging'
}

function Download-VerifiedBaseline {
    param($Baseline, $Destination)
    $expectedDest = Join-Path (Join-Path $Root 'baseline') $Baseline.Id
    if ($Destination -cne $expectedDest) { throw "Baseline download must use the owned per-baseline directory: $Destination" }
    $script:Events += "download-baseline:$($Baseline.Id)"
}

function Initialize-PreseededSettings {
    param($UserDataDir)
    $script:InitializerCalls += @{ Kind = 'settings'; UserDataDir = $UserDataDir }
    if ($Mode -eq 'settings-failure' -and $script:FunctionalHistoryEvidence.currentPhase -eq 'alpha5_qa_profile_setup') {
        throw 'Synthetic settings initialization failure.'
    }
    $script:Events += 'settings'
}

function Initialize-SyntheticSentinels {
    param($UserDataDir, $CacheRoot, $GpuPackRoot)
    $script:InitializerCalls += @{ Kind = 'sentinels'; UserDataDir = $UserDataDir; CacheRoot = $CacheRoot; GpuPackRoot = $GpuPackRoot }
    if ($Mode -eq 'sentinels-failure' -and $script:FunctionalHistoryEvidence.currentPhase -eq 'alpha5_qa_profile_setup') {
        throw 'Synthetic sentinel initialization failure.'
    }
    New-Item -ItemType Directory -Path $UserDataDir, $CacheRoot, $GpuPackRoot -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $UserDataDir 'installer-lifecycle-sentinel.txt') -Value 'eve-alpha7-profile-sentinel' -NoNewline
    Set-Content -LiteralPath (Join-Path $CacheRoot 'installer-lifecycle-sentinel.txt') -Value 'eve-alpha7-cache-sentinel' -NoNewline
    Set-Content -LiteralPath (Join-Path $GpuPackRoot 'installer-lifecycle-sentinel.txt') -Value 'eve-alpha7-gpu-pack-sentinel' -NoNewline
    $script:Events += 'sentinels'
}

function Invoke-Installer {
    param($Installer, $InstallDir)
    $expectedCandidate = Join-Path $script:CandidateArtifactDir "Eve.Web.Setup.$script:CandidateVersion.exe"
    $matchedBaseline = @($baselines | Where-Object { $Installer -ceq (Join-Path (Join-Path $script:BaselineArtifactDir $_.Id) "Eve.Web.Setup.$($_.Version).exe") })
    if ($Installer -ceq $expectedCandidate) {
        $script:Installed = $script:CandidateVersion
        $script:InstalledIsCandidate = $true
        $kind = "candidate:$script:CandidateVersion"
        if ($Mode -eq 'gpu-pack-removed' -and $script:FunctionalHistoryEvidence.currentPhase -eq 'alpha5_candidate_upgrade') {
            Remove-Item -LiteralPath (Join-Path $script:GpuPackRoot 'installer-lifecycle-sentinel.txt')
        }
    } elseif ($matchedBaseline.Count -eq 1) {
        $script:Installed = $matchedBaseline[0].Version
        $script:InstalledIsCandidate = $false
        $kind = "baseline:$($matchedBaseline[0].Id):$($matchedBaseline[0].Version)"
    } else {
        throw "Installer path does not match a staged baseline or candidate artifact: $Installer"
    }
    $script:InstallDirs += $InstallDir
    $script:InstallerPaths += $Installer
    $script:Events += "install:$kind"
}

function Assert-Installed {
    param($Version, [switch]$VerifyCandidatePayload)
    if ($script:Installed -ne $Version) { throw "Synthetic installed version mismatch: expected $Version, got $script:Installed" }
    if ($VerifyCandidatePayload -and -not $script:InstalledIsCandidate) { throw 'Candidate payload verification was requested for a baseline install.' }
    if (-not $VerifyCandidatePayload -and $script:InstalledIsCandidate) { throw 'Candidate install skipped candidate payload verification.' }
}

function Observe-RetainedHistoryLaunch {
    param($Phase, $InstallDir, $UserDataDir, $ExpectationsPath)
    $currentPhase = $script:FunctionalHistoryEvidence.currentPhase
    $script:ObservationCalls += @{ Phase = $Phase; CurrentPhase = $currentPhase; InstallDir = $InstallDir; UserDataDir = $UserDataDir; ExpectationsPath = $ExpectationsPath; BaselineVersion = $script:BaselineVersion }
    if ($Mode -eq $Phase -and $currentPhase.StartsWith('alpha5_')) { throw "Synthetic failure during observation phase $Phase." }
    if ($Mode -eq $currentPhase) { throw "Synthetic failure during observation phase $currentPhase." }
    $script:Events += "observe:$currentPhase"
    return @{ phase = $Phase; status = 'passed'; observations = @{ phase = $Phase }; closeRequested = $true }
}

function Invoke-HistoryDatabaseSeed {
    param($DbPath)
    $script:Events += 'seed'
    return @{
        seededRowCount = 3
        seededIds = @('fixture-hist-001', 'fixture-hist-002-delete', 'fixture-hist-003')
        records = @(
            @{ id = 'fixture-hist-003'; timestamp = 1729000003000; textHash = 'hash3' },
            @{ id = 'fixture-hist-002-delete'; timestamp = 1729000002000; textHash = 'hash2' },
            @{ id = 'fixture-hist-001'; timestamp = 1729000001000; textHash = 'hash1' }
        )
        status = 'success'
    }
}

function Uninstall-Current {
    param($Version)
    $kind = if ($script:InstalledIsCandidate) { "candidate:$Version" } else { "baseline:$Version" }
    $script:Events += "uninstall:$kind"
    $script:Installed = ''
    $script:InstalledIsCandidate = $false
}

function Assert-CandidateBinding {
    param($CandidateInstaller, $CandidatePayload, $RetainedDir, $CandidateVersion, $RepoRoot)
    $script:Events += 'binding'
}

function Stop-OwnedHistoryProcess {
    if ($Mode -eq 'cleanup-failure') { throw 'Synthetic cleanup failure.' }
    $script:Stopped = $true
}

$failure = $null
$failureRecord = $null
try {
    Invoke-Expression $sequence[0].Extent.Text
} catch {
    $failureRecord = $_
    $failure = $_.Exception.Message
}

$evidence = if (Test-Path -LiteralPath $evidencePath) {
    Get-Content -LiteralPath $evidencePath -Raw | ConvertFrom-Json -AsHashtable
} else { $null }

$expectedEvents = @(
    'staging', 'download-baseline:alpha5', 'download-baseline:beta3', 'download-baseline:beta4', 'download-baseline:beta5',
    'settings', 'sentinels',
    'install:baseline:alpha5:0.8.2-alpha.5', 'observe:alpha5_baseline_initialize', 'seed', 'observe:alpha5_baseline_read',
    'staging', 'install:candidate:0.9.0-beta.6', 'observe:alpha5_candidate_upgrade_read_mutate',
    'observe:alpha5_candidate_relaunch_verify', 'uninstall:candidate:0.9.0-beta.6',
    'install:baseline:alpha5:0.8.2-alpha.5', 'observe:alpha5_baseline_rollback_read', 'uninstall:baseline:0.8.2-alpha.5',
    'settings', 'sentinels',
    'install:baseline:beta3:0.9.0-beta.3', 'observe:beta3_baseline_initialize', 'seed', 'observe:beta3_baseline_read',
    'staging', 'install:candidate:0.9.0-beta.6', 'observe:beta3_candidate_upgrade_read_mutate',
    'observe:beta3_candidate_relaunch_verify', 'uninstall:candidate:0.9.0-beta.6',
    'install:baseline:beta3:0.9.0-beta.3', 'observe:beta3_baseline_rollback_read', 'uninstall:baseline:0.9.0-beta.3',
    'settings', 'sentinels',
    'install:baseline:beta4:0.9.0-beta.4', 'observe:beta4_baseline_initialize', 'seed', 'observe:beta4_baseline_read',
    'staging', 'install:candidate:0.9.0-beta.6', 'observe:beta4_candidate_upgrade_read_mutate',
    'observe:beta4_candidate_relaunch_verify', 'uninstall:candidate:0.9.0-beta.6',
    'install:baseline:beta4:0.9.0-beta.4', 'observe:beta4_baseline_rollback_read', 'uninstall:baseline:0.9.0-beta.4',
    'settings', 'sentinels',
    'install:baseline:beta5:0.9.0-beta.5', 'observe:beta5_baseline_initialize', 'seed', 'observe:beta5_baseline_read',
    'staging', 'install:candidate:0.9.0-beta.6', 'observe:beta5_candidate_upgrade_read_mutate',
    'observe:beta5_candidate_relaunch_verify', 'uninstall:candidate:0.9.0-beta.6',
    'install:baseline:beta5:0.9.0-beta.5', 'observe:beta5_baseline_rollback_read', 'uninstall:baseline:0.9.0-beta.5',
    'staging'
)
foreach ($call in $script:StagingCalls) {
    if ($call.RetainedDir -cne (Join-Path $Root 'retained') -or
        $call.CandidateArtifactDir -cne (Join-Path $Root 'candidate')) {
        throw 'Staging must use the owned retained input and candidate destination directories.'
    }
}
foreach ($call in $script:ObservationCalls) {
    $id = ($call.CurrentPhase -split '_')[0]
    if ($call.InstallDir -cne (Join-Path $Root "install-$id\Programs\Eve") -or
        $call.UserDataDir -cne (Join-Path $Root "profile-$id\Eve") -or
        $call.ExpectationsPath -cne (Join-Path $Root "expectations-$id.json")) {
        throw "Observation must use the owned per-baseline install, profile and expectations paths for $id."
    }
}
foreach ($call in $script:InitializerCalls) {
    if ($call.UserDataDir -notin @($baselines | ForEach-Object { Join-Path $Root "profile-$($_.Id)\Eve" }) -or
        ($call.Kind -eq 'sentinels' -and ($call.CacheRoot -cne (Join-Path $Root 'hf') -or $call.GpuPackRoot -cne (Join-Path $Root 'gpu-packs')))) {
        throw 'Initialization must use the owned profile, cache, and GPU-pack directories.'
    }
}
if ($Mode -eq 'success') {
    if ($failure) { throw "Expected success but got failure: $failure" }
    if (-not $script:Stopped) { throw 'Cleanup was not called in finally block.' }
    if ($script:InstallDirs.Count -ne 12) {
        throw "Expected 12 installations across four baselines, got $($script:InstallDirs.Count)."
    }
    $expectedCandidate = Join-Path $script:CandidateArtifactDir "Eve.Web.Setup.$script:CandidateVersion.exe"
    if (@(1, 4, 7, 10 | Where-Object { $script:InstallerPaths[$_] -cne $expectedCandidate }).Count) {
        throw 'Every candidate installation must use the staged candidate artifact.'
    }
    if (($script:Events -join '|') -cne ($expectedEvents -join '|')) {
        throw "Required retained History lifecycle order was not established. Got: $($script:Events -join '|')"
    }
    if ($null -eq $evidence) { throw 'Evidence file was not created.' }
    foreach ($b in $baselines) {
        foreach ($phaseName in @('baseline_initialize', 'database_seed', 'baseline_read',
            'candidate_upgrade_read_mutate', 'candidate_relaunch_verify', 'baseline_rollback_read')) {
            $fullName = "$($b.Id)_$phaseName"
            if (-not $evidence.phases[$fullName].Contains('observations')) {
                throw "Production evidence lost observations for $fullName."
            }
        }
    }
    if ($evidence.overallStatus -ne 'passed') { throw "Expected overallStatus 'passed', got '$($evidence.overallStatus)'" }
    if (-not $script:FunctionalHistoryComplete) { throw 'Lifecycle did not complete successfully.' }
} else {
    if (-not $failure) { throw "Expected mode '$Mode' to fail, but it succeeded." }
    if ($Mode -ne 'cleanup-failure' -and -not $script:Stopped) {
        throw 'Cleanup was not called after lifecycle failure.'
    }
    if ($Mode -eq 'verification-failure' -and ($script:InstallDirs.Count -ne 0 -or $script:InstallerPaths.Count -ne 0)) {
        throw 'Candidate verification failure must precede every installer invocation.'
    }
    if ($null -eq $evidence) { throw 'Evidence file was not created on failure.' }
    if ($evidence.overallStatus -ne 'failed') { throw "Expected overallStatus 'failed' for mode '$Mode', got '$($evidence.overallStatus)'" }
    if ($Mode -eq 'verification-failure') {
        $expectedPhase = 'candidate_verification'
        $expectedFailure = 'Synthetic candidate verification failure.'
        $expectedPrefix = @()
    } elseif ($Mode -in @('settings-failure', 'sentinels-failure')) {
        $expectedPhase = 'alpha5_qa_profile_setup'
        $expectedFailure = if ($Mode -eq 'settings-failure') { 'Synthetic settings initialization failure.' } else { 'Synthetic sentinel initialization failure.' }
        $expectedPrefix = if ($Mode -eq 'settings-failure') { $expectedEvents[0..$baselines.Count] } else { $expectedEvents[0..($baselines.Count + 1)] }
        if ($evidence.phases['baseline_download'].status -cne 'passed') { throw 'Setup failure changed the download outcome.' }
    } elseif ($Mode -eq 'cleanup-failure') {
        $expectedPhase = 'candidate_final_binding'
        $expectedFailure = 'Generic error: cleanup failed.'
        $expectedPrefix = $expectedEvents
    } elseif ($Mode -eq 'gpu-pack-removed') {
        $expectedPhase = 'alpha5_candidate_upgrade'
        $expectedFailure = 'Synthetic GPU pack sentinel was removed or changed.'
        $stopIndex = [array]::IndexOf($expectedEvents, 'observe:alpha5_candidate_upgrade_read_mutate')
        $expectedPrefix = $expectedEvents[0..($stopIndex - 1)]
    } elseif ($Mode -like 'beta3_*') {
        $expectedPhase = $Mode
        $expectedFailure = "Synthetic failure during observation phase $Mode."
        $stopIndex = [array]::IndexOf($expectedEvents, "observe:$Mode")
        if ($stopIndex -lt 1) { throw 'Unknown requested beta3 observation failure phase.' }
        $expectedPrefix = $expectedEvents[0..($stopIndex - 1)]
    } else {
        $expectedPhase = "alpha5_$($Mode.Replace('-', '_'))"
        $expectedFailure = "Synthetic failure during observation phase $Mode."
        $stopIndex = [array]::IndexOf($expectedEvents, "observe:$expectedPhase")
        if ($stopIndex -lt 1) { throw 'Unknown requested observation failure phase.' }
        $expectedPrefix = $expectedEvents[0..($stopIndex - 1)]
    }
    if ($failure -cne $expectedFailure -or $evidence.currentPhase -cne $expectedPhase -or
        ($Mode -ne 'cleanup-failure' -and $evidence.phases[$expectedPhase].status -cne 'failed') -or
        ($script:Events -join '|') -cne ($expectedPrefix -join '|')) {
        throw "Sequence did not reach the requested failure phase with its required preceding lifecycle events. failure=$failure phase=$($evidence.currentPhase)"
    }
}

Write-Output "SEQUENCE_PROOF=$Mode"
