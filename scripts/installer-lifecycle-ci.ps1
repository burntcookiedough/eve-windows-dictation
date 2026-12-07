[CmdletBinding()]
param(
    [string]$RetainedArtifactDir = '',
    [string]$ExpectedCommit = '',
    [ValidateSet('Default', 'RetainedHistory')][string]$Mode = 'Default',
    [System.Collections.IDictionary]$HistoryCandidate
)

Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'installer-manifest.ps1')
. (Join-Path $PSScriptRoot 'installer-candidate-artifacts.ps1')
$ErrorActionPreference = 'Stop'

$script:ProductGuid = '0204d005-75b3-5b31-b1f6-ef2831e2b204'
$script:BaselineVersion = ''
$script:CandidateVersion = (Get-Content -LiteralPath (Join-Path $PSScriptRoot '../app/package.json') -Raw | ConvertFrom-Json).version
$script:OwnedAppPid = $null
$script:OwnedServerPid = $null
$script:CurrentInstallDir = $null
$script:SilentDownloadServer = $null
$script:SilentDownloadProbe = $null

function Write-Step {
    param([Parameter(Mandatory)][string]$Message)
    Write-Host "[installer-lifecycle] $Message"
}

function Assert-PathWithin {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Root)
    $fullPath = [System.IO.Path]::GetFullPath($Path).TrimEnd([char[]]@('\', '/'))
    $fullRoot = [System.IO.Path]::GetFullPath($Root).TrimEnd([char[]]@('\', '/'))
    return $fullPath.Equals($fullRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
        $fullPath.StartsWith("$fullRoot$([System.IO.Path]::DirectorySeparatorChar)", [System.StringComparison]::OrdinalIgnoreCase)
}

function Assert-CiHost {
    if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:OS -ne 'Windows_NT') {
        throw 'Installer execution is restricted to a disposable GitHub-hosted Windows runner.'
    }
    if (-not $env:RUNNER_TEMP -or -not $env:GITHUB_WORKSPACE -or -not $env:GITHUB_SHA -or -not $env:GH_TOKEN -or -not $env:LOCALAPPDATA) {
        throw 'Required GitHub Actions workspace, token, or runner paths are missing.'
    }
    $workspace = [System.IO.Path]::GetFullPath($env:GITHUB_WORKSPACE)
    $repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
    if (-not $workspace.Equals($repoRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'The script must run from the checked-out GitHub workspace.'
    }
    $root = [System.IO.Path]::GetPathRoot($workspace)
    if (-not $root.Equals([System.IO.Path]::GetPathRoot($env:RUNNER_TEMP), [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Runner temp and checkout must share a volume so build artifacts can be moved without duplicate payload copies.'
    }
    # Manual QA can test a branch head. The workflow only retains candidates from trunk.
    $isBranchQa = $Mode -eq 'Default' -and $env:GITHUB_EVENT_NAME -eq 'workflow_dispatch' -and $env:GITHUB_REF_TYPE -eq 'branch'
    if ($env:GITHUB_EVENT_NAME -eq 'pull_request') {
        if ($env:GITHUB_HEAD_REF -ne 'codex/eve-alpha7-candidate') { throw 'Only the approved candidate PR may run this installer gate.' }
    } elseif (-not $isBranchQa -and $env:GITHUB_REF -notin @('refs/heads/codex/eve-alpha7-candidate', 'refs/heads/trunk')) {
        throw "Unexpected ref for installer execution: $env:GITHUB_REF"
    }
}

function Assert-NoNvidiaDriver {
    $controllers = @(Get-CimInstance -ClassName Win32_VideoController -ErrorAction Stop)
    $drivers = @(Get-CimInstance -ClassName Win32_PnPSignedDriver -ErrorAction Stop)
    $nvidiaController = @($controllers | Where-Object { $_.Name -match '(?i)nvidia' -or $_.PNPDeviceID -match '(?i)VEN_10DE' })
    $nvidiaDriver = @($drivers | Where-Object { $_.DeviceName -match '(?i)nvidia' -or $_.DeviceID -match '(?i)VEN_10DE' })
    $nvidiaSmi = Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue
    if ($nvidiaController.Count -gt 0 -or $nvidiaDriver.Count -gt 0 -or $nvidiaSmi) {
        throw 'The runner has an NVIDIA display device/driver; this gate requires a clean no-NVIDIA-driver CPU host.'
    }
    Write-Step 'No NVIDIA display device, signed driver, or nvidia-smi is present.'
}

function Invoke-Installer {
    param([Parameter(Mandatory)][string]$Installer, [Parameter(Mandatory)][string]$InstallDir)
    if (-not (Assert-PathWithin -Path $Installer -Root $script:RunRoot) -or -not (Assert-PathWithin -Path $InstallDir -Root $script:RunRoot)) {
        throw 'Installer and install destination must stay inside the unique runner temp directory.'
    }
    $process = Start-Process -FilePath $Installer -ArgumentList @('/S', "/D=$InstallDir") -WorkingDirectory (Split-Path -Parent $Installer) -WindowStyle Hidden -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Silent installer failed with exit code $($process.ExitCode): $Installer" }
}

function Get-UninstallKeyPath {
    return "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$script:ProductGuid"
}

function Get-MachineUninstallKeyPath {
    return "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$script:ProductGuid"
}

function Resolve-RegistryUninstallerPath {
    param(
        [Parameter(Mandatory)]$Entry,
        [Parameter(Mandatory)][string]$ExpectedVersion,
        [Parameter(Mandatory)][string]$InstallDir
    )

    $displayNameProperty = $Entry.PSObject.Properties['DisplayName']
    $displayVersionProperty = $Entry.PSObject.Properties['DisplayVersion']
    $uninstallStringProperty = $Entry.PSObject.Properties['UninstallString']
    $installLocationProperty = $Entry.PSObject.Properties['InstallLocation']
    $displayName = if ($displayNameProperty) { [string]$displayNameProperty.Value } else { '' }
    $displayVersion = if ($displayVersionProperty) { [string]$displayVersionProperty.Value } else { '' }
    $uninstallString = if ($uninstallStringProperty) { [string]$uninstallStringProperty.Value } else { '' }
    $installLocation = if ($installLocationProperty) { [string]$installLocationProperty.Value } else { '' }

    if ($displayName -ne "Eve $ExpectedVersion" -or $displayVersion -ne $ExpectedVersion) {
        throw "Eve registry display identity mismatch for version $ExpectedVersion."
    }
    if ($uninstallString -notmatch '^\s*"(?<path>[^"\r\n]+\\Uninstall Eve\.exe)"\s+/currentuser\s*$') {
        throw 'Eve registry uninstall command is not the expected quoted per-user NSIS command.'
    }

    $expectedInstallDir = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd([char[]]@('\', '/'))
    $uninstallerPath = [System.IO.Path]::GetFullPath($Matches['path'])
    $expectedUninstaller = [System.IO.Path]::GetFullPath((Join-Path $expectedInstallDir 'Uninstall Eve.exe'))
    if (-not $uninstallerPath.Equals($expectedUninstaller, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Eve registry uninstall command points outside the test-owned install directory.'
    }
    if ($installLocation -and -not [System.IO.Path]::GetFullPath($installLocation).TrimEnd([char[]]@('\', '/')).Equals($expectedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Eve registry InstallLocation points outside the test-owned install directory.'
    }
    return $uninstallerPath
}

function Assert-RegistryState {
    param([string]$ExpectedVersion)
    $keyPath = Get-UninstallKeyPath
    $machineKey = Get-MachineUninstallKeyPath
    if (-not $ExpectedVersion) {
        if ((Test-Path -LiteralPath $keyPath) -or (Test-Path -LiteralPath $machineKey)) { throw 'Eve uninstall registry entry remains after uninstall.' }
        return
    }
    if (-not (Test-Path -LiteralPath $keyPath) -or (Test-Path -LiteralPath $machineKey)) { throw 'Expected only the per-user Eve uninstall entry.' }
    $key = Get-ItemProperty -LiteralPath $keyPath
    $null = Resolve-RegistryUninstallerPath -Entry $key -ExpectedVersion $ExpectedVersion -InstallDir $script:CurrentInstallDir
}

function Get-ProcessById {
    param([Parameter(Mandatory)][int]$Id)
    return Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $Id" -ErrorAction SilentlyContinue
}

function Assert-OwnedProcessPath {
    param([Parameter(Mandatory)]$Process, [Parameter(Mandatory)][string]$ExpectedPath, [Parameter(Mandatory)][string]$Description)
    if (-not $Process -or -not $Process.ExecutablePath -or
        -not ([System.IO.Path]::GetFullPath([string]$Process.ExecutablePath).Equals([System.IO.Path]::GetFullPath($ExpectedPath), [System.StringComparison]::OrdinalIgnoreCase))) {
        throw "$Description PID no longer resolves to its exact test-owned executable; refusing to stop it."
    }
}

function Stop-TestProcesses {
    if ($null -ne $script:OwnedAppPid) {
        $appExe = Join-Path $script:CurrentInstallDir 'Eve.exe'
        $process = Get-ProcessById -Id ([int]$script:OwnedAppPid)
        if ($process) {
            Assert-OwnedProcessPath -Process $process -ExpectedPath $appExe -Description 'Eve app'
            Stop-Process -Id ([int]$script:OwnedAppPid) -Force
            $deadline = (Get-Date).AddSeconds(15)
            while ((Get-Date) -lt $deadline -and (Get-ProcessById -Id ([int]$script:OwnedAppPid))) { Start-Sleep -Milliseconds 250 }
            if (Get-ProcessById -Id ([int]$script:OwnedAppPid)) { throw 'Test-owned Eve app process did not exit.' }
        }
        $script:OwnedAppPid = $null
    }
    if ($null -ne $script:OwnedServerPid) {
        $process = Get-ProcessById -Id ([int]$script:OwnedServerPid)
        if ($process) {
            $allowedServerPaths = @(
                (Join-Path $script:CurrentInstallDir 'resources\server\.runtime\python.exe'),
                (Join-Path $script:CurrentInstallDir 'resources\server\.venv\Scripts\python.exe')
            )
            if ([string]$process.ExecutablePath -notin $allowedServerPaths) { throw 'Server PID is outside the exact installed test tree; refusing to stop it.' }
            Stop-Process -Id ([int]$script:OwnedServerPid) -Force
            $deadline = (Get-Date).AddSeconds(15)
            while ((Get-Date) -lt $deadline -and (Get-ProcessById -Id ([int]$script:OwnedServerPid))) { Start-Sleep -Milliseconds 250 }
            if (Get-ProcessById -Id ([int]$script:OwnedServerPid)) { throw 'Test-owned Eve server process did not exit.' }
        }
        $script:OwnedServerPid = $null
    }
}

function Get-OptionalProperty {
    param($Object, [string]$Name)
    if ($null -eq $Object) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

function Wait-ForServerPidFile {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][long]$StartedAfter, [int]$TimeoutSeconds = 180)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $appProcess = Get-ProcessById -Id ([int]$script:OwnedAppPid)
        if (-not $appProcess) { throw 'Eve exited before starting its packaged server.' }
        Assert-OwnedProcessPath -Process $appProcess -ExpectedPath (Join-Path $script:CurrentInstallDir 'Eve.exe') -Description 'Eve app'
        if (Test-Path -LiteralPath $Path) {
            try {
                $pidData = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
                $serverPid = [int](Get-OptionalProperty $pidData 'pid')
                $port = [int](Get-OptionalProperty $pidData 'port')
                $startedAt = Get-OptionalProperty $pidData 'startedAt'
                if ($null -eq $startedAt) {
                    $lastWriteTimeUtc = (Get-Item -LiteralPath $Path).LastWriteTimeUtc
                    $startedAt = [DateTimeOffset]::new($lastWriteTimeUtc).ToUnixTimeMilliseconds()
                }
                if ($serverPid -gt 0 -and $port -gt 0 -and [long]$startedAt -ge $StartedAfter) { return $pidData }
            } catch {
                Start-Sleep -Milliseconds 250
            }
        }
        Start-Sleep -Seconds 1
    }
    throw "Eve did not write a fresh packaged server PID file: $Path"
}

function Wait-ForModelReady {
    param([Parameter(Mandatory)][string]$Url, [switch]$RequireRuntimeFingerprint, [int]$TimeoutSeconds = 1500)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $health = Invoke-RestMethod -Uri $Url -Method Get -TimeoutSec 8
            $engine = Get-OptionalProperty $health 'engine'
            $engineInfo = Get-OptionalProperty $engine 'info'
            $engineStatus = Get-OptionalProperty $engine 'status'
            $engineMessage = Get-OptionalProperty $engine 'message'
            $engineModel = Get-OptionalProperty $engineInfo 'model'
            $engineDevice = Get-OptionalProperty $engineInfo 'device'
            $download = Get-OptionalProperty $health 'model_download'
            $downloadStatus = Get-OptionalProperty $download 'status'
            $downloadDetail = Get-OptionalProperty $download 'detail'
            $runtime = Get-OptionalProperty $health 'runtime'
            $effectiveDevice = Get-OptionalProperty $runtime 'effective_device'
            $diagnostics = Get-OptionalProperty $health 'diagnostics'
            $cuda = Get-OptionalProperty $diagnostics 'cuda'
            $cudaAvailable = Get-OptionalProperty $cuda 'available'

            if ($engineStatus -eq 'error') { throw "Packaged model preparation failed: $engineMessage" }
            if ($downloadStatus -eq 'error') { throw "Packaged model download failed: $downloadDetail" }
            if ($engineStatus -eq 'ready' -and $engineModel -eq 'tiny' -and $downloadStatus -eq 'ready') {
                if (($RequireRuntimeFingerprint -and $effectiveDevice -ne 'cpu') -or $engineDevice -ne 'cpu') {
                    throw "Packaged server did not report CPU inference: effective=$effectiveDevice, engine=$engineDevice"
                }
                if ($cudaAvailable -eq $true) { throw 'CUDA unexpectedly became available on the required no-NVIDIA runner.' }
                return $health
            }
        } catch {
            if ($_.Exception.Message -match 'Packaged model|CPU inference|CUDA unexpectedly') { throw }
        }
        Start-Sleep -Seconds 2
    }
    throw "Whisper tiny did not become CPU-ready within ${TimeoutSeconds}s at $Url."
}

function Assert-ShortcutAndIcon {
    param([Parameter(Mandatory)][string]$InstallDir)
    $exePath = Join-Path $InstallDir 'Eve.exe'
    if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) { throw "Installed Eve.exe is missing: $exePath" }
    $versionInfo = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($exePath)
    if ([string]$versionInfo.ProductName -ne 'Eve') { throw "Installed executable ProductName is not Eve: $($versionInfo.ProductName)" }

    Add-Type -AssemblyName System.Drawing
    $extractedIcon = [System.Drawing.Icon]::ExtractAssociatedIcon($exePath)
    if (-not $extractedIcon -or $extractedIcon.Width -le 0 -or $extractedIcon.Height -le 0) { throw 'Installed Eve.exe has no readable associated icon resource.' }
    $extractedIcon.Dispose()

    $startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
    $shell = New-Object -ComObject WScript.Shell
    $shortcuts = @(Get-ChildItem -LiteralPath $startMenu -Filter 'Eve.lnk' -File -Recurse -ErrorAction SilentlyContinue)
    if ($shortcuts.Count -ne 1) { throw "Expected exactly one Start Menu Eve shortcut, found $($shortcuts.Count)." }
    $shortcut = $shell.CreateShortcut($shortcuts[0].FullName)
    if (-not ([System.IO.Path]::GetFullPath($shortcut.TargetPath).Equals([System.IO.Path]::GetFullPath($exePath), [System.StringComparison]::OrdinalIgnoreCase))) {
        throw "Start Menu shortcut does not target the installed Eve.exe: $($shortcut.TargetPath)"
    }
    $iconPath = ([string]$shortcut.IconLocation -replace ',\s*-?\d+$', '').Trim().Trim('"')
    if (-not $iconPath -or -not (Test-Path -LiteralPath $iconPath -PathType Leaf) -or -not (Assert-PathWithin -Path $iconPath -Root $InstallDir)) {
        throw "Start Menu shortcut icon path is missing or outside the Eve installation: $iconPath"
    }
    if ([System.IO.Path]::GetFullPath($iconPath).Equals([System.IO.Path]::GetFullPath($exePath), [System.StringComparison]::OrdinalIgnoreCase)) {
        $shortcutIcon = [System.Drawing.Icon]::ExtractAssociatedIcon($iconPath)
    } else {
        $shortcutIcon = [System.Drawing.Icon]::new($iconPath)
    }
    if (-not $shortcutIcon -or $shortcutIcon.Width -le 0 -or $shortcutIcon.Height -le 0) { throw 'Start Menu shortcut icon resource could not be loaded.' }
    $shortcutIcon.Dispose()
    Write-Step "Installed Eve.exe and shortcut icon verified at $InstallDir."
}

function Assert-Installed {
    param(
        [Parameter(Mandatory)][string]$Version,
        [switch]$VerifyCandidatePayload
    )
    $exePath = Join-Path $script:CurrentInstallDir 'Eve.exe'
    if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) { throw "Installed Eve.exe is missing for $Version." }
    Assert-RegistryState -ExpectedVersion $Version
    Assert-ShortcutAndIcon -InstallDir $script:CurrentInstallDir
    if ($VerifyCandidatePayload) {
        $candidateManifest = Join-Path $script:CandidateArtifactDir 'candidate-payload-manifest.json'
        Assert-InstalledPayload -InstallDir $script:CurrentInstallDir -ManifestPath $candidateManifest
    }
}

function Assert-SyntheticSentinels {
    Assert-SyntheticSentinelSet -UserDataDir (Join-Path $script:ProfileRoot 'Eve') -CacheRoot $script:CacheRoot -GpuPackRoot $script:GpuPackRoot
}

function Launch-And-Verify {
    param(
        [Parameter(Mandatory)][string]$Version,
        [switch]$RequireRuntimeFingerprint
    )
    $exePath = Join-Path $script:CurrentInstallDir 'Eve.exe'
    $pidFile = Join-Path (Join-Path $script:ProfileRoot 'Eve') 'server.pid'
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    $launchStartedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $arguments = @('--eve-qa-isolation', "--eve-qa-user-data-root=`"$(Join-Path $script:ProfileRoot 'Eve')`"")
    $app = Start-Process -FilePath $exePath -ArgumentList $arguments -WorkingDirectory $script:CurrentInstallDir -WindowStyle Hidden -PassThru
    $script:OwnedAppPid = $app.Id
    try {
        $pidData = Wait-ForServerPidFile -Path $pidFile -StartedAfter $launchStartedAt
        $serverProcess = Get-ProcessById -Id ([int]$pidData.pid)
        $allowedServerPaths = @(
            (Join-Path $script:CurrentInstallDir 'resources\server\.runtime\python.exe'),
            (Join-Path $script:CurrentInstallDir 'resources\server\.venv\Scripts\python.exe')
        )
        if (-not $serverProcess -or [string]$serverProcess.ExecutablePath -notin $allowedServerPaths) {
            throw 'PID file does not identify a server process inside the current Eve installation.'
        }
        $script:OwnedServerPid = [int]$pidData.pid
        $health = Wait-ForModelReady -Url "http://127.0.0.1:$([int]$pidData.port)/health" -RequireRuntimeFingerprint:$RequireRuntimeFingerprint
        if ($health.version -ne $Version) { throw "Packaged server version mismatch: expected $Version, got $($health.version)." }
        Write-Step "Eve $Version server is healthy and Whisper tiny is ready on CPU."
        return $health
    } finally {
        Stop-TestProcesses
    }
}

function Invoke-InstalledCpuInference {
    $serverRoot = Join-Path $script:CurrentInstallDir 'resources\server'
    $pythonExe = Join-Path $serverRoot '.runtime\python.exe'
    $sitePackages = Join-Path $serverRoot '.venv\Lib\site-packages'
    $audioPath = Join-Path $script:RepoRoot 'server\tests\ui\test_audio.wav'
    if (-not (Test-Path -LiteralPath $pythonExe -PathType Leaf) -or -not (Test-Path -LiteralPath $sitePackages -PathType Container)) {
        throw 'Installed candidate bundled Python or Faster-Whisper environment is missing.'
    }
    if (-not (Test-Path -LiteralPath $audioPath -PathType Leaf) -or -not (Assert-PathWithin -Path $audioPath -Root $script:RepoRoot)) {
        throw 'The repository-controlled transcription fixture is missing or outside the checkout.'
    }

    $probeScript = @'
import ctypes
import ctypes.wintypes as wintypes
import json
import logging
import os
import re
import sys

logging.disable(logging.CRITICAL)
server_root, site_packages = sys.argv[1], sys.argv[2]
sys.path.insert(0, site_packages)
sys.path.insert(0, os.path.join(server_root, "src"))
from faster_whisper import WhisperModel

model = WhisperModel("tiny", device="cpu", compute_type="int8")
segments, _ = model.transcribe(sys.argv[3], language="en", beam_size=1, vad_filter=False)
recognized = [segment.text.strip() for segment in segments if segment.text.strip()]
text = " ".join(recognized).strip()

class MODULEENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD), ("th32ModuleID", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD), ("GlblcntUsage", wintypes.DWORD),
        ("ProccntUsage", wintypes.DWORD), ("modBaseAddr", ctypes.POINTER(wintypes.BYTE)),
        ("modBaseSize", wintypes.DWORD), ("hModule", wintypes.HANDLE),
        ("szModule", wintypes.WCHAR * 256), ("szExePath", wintypes.WCHAR * 260),
    ]

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
kernel32.Module32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(MODULEENTRY32W)]
kernel32.Module32FirstW.restype = wintypes.BOOL
kernel32.Module32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(MODULEENTRY32W)]
kernel32.Module32NextW.restype = wintypes.BOOL
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.CloseHandle.restype = wintypes.BOOL
snapshot = kernel32.CreateToolhelp32Snapshot(0x00000008 | 0x00000010, os.getpid())
if snapshot in (None, ctypes.c_void_p(-1).value):
    raise ctypes.WinError(ctypes.get_last_error())
modules = []
try:
    entry = MODULEENTRY32W()
    entry.dwSize = ctypes.sizeof(entry)
    ok = kernel32.Module32FirstW(snapshot, ctypes.byref(entry))
    while ok:
        modules.append(entry.szModule)
        ok = kernel32.Module32NextW(snapshot, ctypes.byref(entry))
finally:
    kernel32.CloseHandle(snapshot)

nvidia_modules = sorted({name.lower() for name in modules if re.match(r"^(cublas.*\.dll|nvcuda\.dll)$", name, re.IGNORECASE)})
print(json.dumps({
    "has_text": bool(text),
    "segment_count": len(recognized),
    "character_count": len(text),
    "nvidia_modules": nvidia_modules,
}, separators=(",", ":")))
'@
    $output = & $pythonExe -c $probeScript $serverRoot $sitePackages $audioPath
    if ($LASTEXITCODE -ne 0) { throw "Bundled CPU transcription probe failed with exit code $LASTEXITCODE." }
    $report = ($output | Out-String | ConvertFrom-Json -Depth 10)
    if ($report.has_text -ne $true -or [int]$report.segment_count -le 0 -or [int]$report.character_count -le 0) {
        throw 'Installed candidate CPU inference returned no transcription text.'
    }
    if (@($report.nvidia_modules).Count -ne 0) { throw "CPU inference loaded NVIDIA modules: $(@($report.nvidia_modules) -join ', ')" }
    Write-Step "Installed candidate CPU inference produced text (segments=$($report.segment_count), characters=$($report.character_count)); no cuBLAS/nvcuda modules loaded."
}

function New-SyntheticGpuPack {
    param([Parameter(Mandatory)][string]$Root)
    # A canonical manager-owned pack from another build. Delete all Eve data removes every owned pack.
    $contents = [ordered]@{}
    $files = @(foreach ($name in @('eve-synthetic-a.dll', 'eve-synthetic-b.dll')) {
        $bytes = [System.Text.Encoding]::ASCII.GetBytes("synthetic GPU pack fixture $name")
        $contents[$name] = $bytes
        [ordered]@{ fileName = $name; bytes = $bytes.Length; sha256 = [System.Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant() }
    })
    $identity = [ordered]@{ schemaVersion = 1; appBuildId = 'eve-ci-synthetic'; ctranslate2BuildId = 'eve-ci-synthetic'; platform = 'win32-x64'; files = $files }
    $identityBytes = [System.Text.Encoding]::UTF8.GetBytes(($identity | ConvertTo-Json -Compress -Depth 5))
    $packId = [System.Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($identityBytes)).ToLowerInvariant()
    $manifest = [ordered]@{ schemaVersion = 1; packId = $packId; appBuildId = $identity.appBuildId; ctranslate2BuildId = $identity.ctranslate2BuildId; platform = $identity.platform; files = $files }
    $packDir = Join-Path $Root "gpu-pack-$packId"
    New-Item -ItemType Directory -Path $packDir | Out-Null
    foreach ($name in $contents.Keys) { [System.IO.File]::WriteAllBytes((Join-Path $packDir $name), $contents[$name]) }
    [System.IO.File]::WriteAllText((Join-Path $packDir 'gpu-pack.json'), "$($manifest | ConvertTo-Json -Compress -Depth 5)`n")
    return $packDir
}

function Assert-DataResetOutcome {
    $reset = $script:DataReset
    $profileDir = Join-Path $script:ProfileRoot 'Eve'
    if (@(Get-ChildItem -LiteralPath $profileDir -Force -Filter '.delete-all-data-*').Count -ne 0) { throw 'The data reset marker remains, so the reset did not finish.' }
    if (Test-Path -LiteralPath $reset.ProfileSentinel) { throw 'A synthetic Eve profile file survived Delete all Eve data.' }
    foreach ($name in @('settings.json', 'history.db', 'history.db-wal')) {
        $path = Join-Path $profileDir $name
        if ((Test-Path -LiteralPath $path) -and [System.Text.Encoding]::Latin1.GetString([System.IO.File]::ReadAllBytes($path)).Contains($reset.Marker)) {
            throw "Synthetic settings or History survived Delete all Eve data in $name."
        }
    }
    if (Test-Path -LiteralPath $reset.GpuPack) { throw 'The synthetic GPU pack survived Delete all Eve data.' }
    if ((Test-Path -LiteralPath $script:GpuPackRoot) -and @(Get-ChildItem -LiteralPath $script:GpuPackRoot -Force).Count -ne 0) {
        throw 'GPU pack storage is not empty after Delete all Eve data.'
    }
    foreach ($kept in $reset.Kept.GetEnumerator()) {
        if (-not (Test-Path -LiteralPath $kept.Key -PathType Leaf) -or (Get-Content -LiteralPath $kept.Key -Raw) -cne $kept.Value) {
            throw "Delete all Eve data removed or changed data it must keep: $(Split-Path -Leaf $kept.Key)"
        }
    }
}

function Invoke-DataResetCase {
    Set-CandidatePhaseStatus -PhaseName 'candidate_data_reset' -Status 'started'
    Write-Step 'Installing the candidate to check Delete all Eve data on a synthetic profile.'
    $script:ProfileRoot = Join-Path $script:RunRoot 'reset-profile'
    $resetInstallRoot = Join-Path $script:RunRoot 'reset-install'
    New-Item -ItemType Directory -Path $script:ProfileRoot, $resetInstallRoot | Out-Null
    $script:CurrentInstallDir = Join-Path $resetInstallRoot 'Programs\Eve'
    $profileDir = Join-Path $script:ProfileRoot 'Eve'
    Assert-CandidateBinding
    Invoke-Installer -Installer (Join-Path $script:CandidateArtifactDir "Eve.Web.Setup.$script:CandidateVersion.exe") -InstallDir $script:CurrentInstallDir
    Assert-CandidateBinding
    Assert-Installed -Version $script:CandidateVersion -VerifyCandidatePayload
    Launch-And-Verify -Version $script:CandidateVersion -RequireRuntimeFingerprint | Out-Null

    $marker = 'eve-338-synthetic-reset-fixture'
    $settingsPath = Join-Path $profileDir 'settings.json'
    $settings = if (Test-Path -LiteralPath $settingsPath) { Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json -AsHashtable } else { @{} }
    $settings['eveDataResetFixture'] = $marker
    [System.IO.File]::WriteAllText($settingsPath, ($settings | ConvertTo-Json -Depth 20))
    $python = Join-Path $script:CurrentInstallDir 'resources\server\.runtime\python.exe'
    & $python -I -c 'import sqlite3, sys, time; db = sqlite3.connect(sys.argv[1]); db.execute("INSERT INTO transcriptions (id, timestamp, text) VALUES (?, ?, ?)", (sys.argv[2], int(time.time() * 1000), sys.argv[2])); db.commit(); db.close()' (Join-Path $profileDir 'history.db') $marker
    if ($LASTEXITCODE -ne 0) { throw 'Could not seed synthetic History.' }
    $profileSentinel = Join-Path $profileDir 'Synthetic Data\reset-sentinel.txt'
    New-Item -ItemType Directory -Path (Split-Path -Parent $profileSentinel) | Out-Null
    Set-Content -LiteralPath $profileSentinel -Value $marker -NoNewline

    # The earlier phases are done with the lifecycle GPU sentinel. The reset needs Eve-owned GPU storage.
    Remove-Item -LiteralPath (Join-Path $script:GpuPackRoot 'installer-lifecycle-sentinel.txt')
    $gpuPack = New-SyntheticGpuPack -Root $script:GpuPackRoot
    $legacySentinel = Join-Path $script:ProfileRoot 'murmur\reset-sentinel.txt'
    $exportSentinel = Join-Path $script:RunRoot 'exports\eve-history-export.txt'
    New-Item -ItemType Directory -Path (Split-Path -Parent $legacySentinel), (Split-Path -Parent $exportSentinel) | Out-Null
    Set-Content -LiteralPath $legacySentinel -Value 'eve-338-legacy-murmur-profile' -NoNewline
    Set-Content -LiteralPath $exportSentinel -Value 'eve-338-outside-export' -NoNewline
    # A re-download would refill the model cache, so only this file proves the reset kept it.
    $modelDir = @(Get-ChildItem -LiteralPath $env:HF_HUB_CACHE -Directory -Filter 'models--*')[0]
    if (-not $modelDir) { throw 'The shared Hugging Face model cache is empty before the data reset.' }
    $modelSentinel = Join-Path $modelDir.FullName 'eve-338-reset-sentinel.txt'
    Set-Content -LiteralPath $modelSentinel -Value 'eve-338-shared-model-cache' -NoNewline
    $script:DataReset = @{
        Marker = $marker; ProfileSentinel = $profileSentinel; GpuPack = $gpuPack
        Kept = @{
            (Join-Path $script:CacheRoot 'installer-lifecycle-sentinel.txt') = 'eve-alpha7-cache-sentinel'; $modelSentinel = 'eve-338-shared-model-cache'
            $legacySentinel = 'eve-338-legacy-murmur-profile'; $exportSentinel = 'eve-338-outside-export'
        }
    }

    # Delete all Eve data confirms, quits and writes this authorization before relaunch. The next
    # launch applies it. Writing it here reaches the same packaged startup path without the native dialog.
    $sharedPaths = ConvertTo-Json -Compress -InputObject @([System.IO.Path]::GetFullPath($env:HF_HOME), [System.IO.Path]::GetFullPath($env:HF_HUB_CACHE))
    [System.IO.File]::WriteAllText((Join-Path $profileDir ".delete-all-data-$([guid]::NewGuid())"), $sharedPaths)
    Launch-And-Verify -Version $script:CandidateVersion -RequireRuntimeFingerprint | Out-Null
    Assert-DataResetOutcome
    Set-CandidatePhaseStatus -PhaseName 'candidate_data_reset' -Status 'passed'

    Set-CandidatePhaseStatus -PhaseName 'candidate_reset_removal' -Status 'started'
    Uninstall-Current -Version $script:CandidateVersion -AfterDataReset
    if ((Test-Path -LiteralPath $script:CurrentInstallDir) -and @(Get-ChildItem -LiteralPath $script:CurrentInstallDir -Force -Recurse).Count -ne 0) {
        throw 'Eve program files remain after uninstall.'
    }
    Set-CandidatePhaseStatus -PhaseName 'candidate_reset_removal' -Status 'passed'
    Write-Step 'Delete all Eve data reset the profile and removed the GPU pack, kept the shared cache, legacy profile and export, and uninstall removed Eve.'
}

function Uninstall-Current {
    param([Parameter(Mandatory)][string]$Version, [switch]$AfterDataReset)
    Stop-TestProcesses
    Assert-RegistryState -ExpectedVersion $Version
    $key = Get-ItemProperty -LiteralPath (Get-UninstallKeyPath)
    $uninstaller = Resolve-RegistryUninstallerPath -Entry $key -ExpectedVersion $Version -InstallDir $script:CurrentInstallDir
    if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw "Eve $Version uninstaller is missing." }
    $process = Start-Process -FilePath $uninstaller -ArgumentList @('/S', '/currentuser') -WorkingDirectory $script:CurrentInstallDir -WindowStyle Hidden -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Eve $Version uninstaller failed with exit code $($process.ExitCode)." }
    Assert-RegistryState -ExpectedVersion ''
    if (Test-Path -LiteralPath (Join-Path $script:CurrentInstallDir 'Eve.exe')) { throw "Eve $Version executable remains after uninstall." }
    $links = @(Get-ChildItem -LiteralPath (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs') -Filter 'Eve.lnk' -File -Recurse -ErrorAction SilentlyContinue)
    if ($links.Count -ne 0) { throw 'Eve Start Menu shortcut remains after uninstall.' }
    if ($AfterDataReset) { Assert-DataResetOutcome } else { Assert-SyntheticSentinels }
    Write-Step "Eve $Version uninstalled; HKCU uninstall entry and shortcut are gone, synthetic data remains."
}

function Get-SilentDownloadServerScript {
    return @'
import json
import os
import socket
import struct
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

payload_path = Path(sys.argv[1])
mode_file = Path(sys.argv[2])
stats_file = Path(sys.argv[3])
ready_file = Path(sys.argv[4])
lock = threading.Lock()


def read_mode() -> str:
    try:
        return mode_file.read_text(encoding="utf-8").strip().lower()
    except OSError:
        return "fail"


def record_stat(entry: dict) -> None:
    line = json.dumps(entry, separators=(",", ":")) + "\n"
    with lock:
        with stats_file.open("a", encoding="utf-8") as fh:
            fh.write(line)
            fh.flush()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: object) -> None:
        return

    def do_GET(self) -> None:  # noqa: N802
        mode = read_mode()
        req_name = self.path.split("?", 1)[0].rsplit("/", 1)[-1]
        if req_name != payload_path.name or not payload_path.is_file():
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()
            record_stat({"path": self.path, "mode": mode, "status": 404, "bytesSent": 0, "dropped": False})
            return

        if mode == "fail":
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()
            record_stat({"path": self.path, "mode": mode, "status": 404, "bytesSent": 0, "dropped": False})
            return

        size = payload_path.stat().st_size
        if mode == "drop":
            partial_len = max(1, min(65536, size - 1)) if size > 1 else 0
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(size))
            self.send_header("Connection", "close")
            self.end_headers()
            sent = 0
            if partial_len > 0:
                with payload_path.open("rb") as src:
                    chunk = src.read(partial_len)
                self.wfile.write(chunk)
                self.wfile.flush()
                sent = len(chunk)
                time.sleep(0.05)
            record_stat({"path": self.path, "mode": mode, "status": 200, "bytesSent": sent, "dropped": True})
            try:
                self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
            except OSError:
                pass
            self.close_connection = True
            return

        if mode != "ok":
            self.send_response(500)
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()
            record_stat({"path": self.path, "mode": mode, "status": 500, "bytesSent": 0, "dropped": False})
            return

        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(size))
        self.send_header("Connection", "close")
        self.end_headers()
        sent = 0
        try:
            with payload_path.open("rb") as src:
                while chunk := src.read(65536):
                    self.wfile.write(chunk)
                    sent += len(chunk)
            self.wfile.flush()
        finally:
            record_stat({"path": self.path, "mode": mode, "status": 200, "bytesSent": sent, "dropped": False})


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
tmp_ready = ready_file.with_suffix(".tmp")
tmp_ready.write_text(str(server.server_address[1]), encoding="utf-8")
os.replace(tmp_ready, ready_file)
server.serve_forever()
'@
}

function Start-SilentDownloadServer {
    param(
        [Parameter(Mandatory)][string]$PayloadPath,
        [Parameter(Mandatory)][string]$WorkDir,
        [string]$PythonExe = ''
    )
    if (-not $PythonExe) {
        $PythonExe = (& uv python find 3.11.17).Trim()
    }
    if (-not $PythonExe -or -not (Test-Path -LiteralPath $PythonExe -PathType Leaf)) {
        throw 'Python executable unavailable for the local silent-download server.'
    }
    New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null
    $modeFile = Join-Path $WorkDir 'mode.txt'
    $statsFile = Join-Path $WorkDir 'stats.jsonl'
    $readyFile = Join-Path $WorkDir 'ready.port'
    $serverFile = Join-Path $WorkDir 'serve.py'
    Remove-Item -LiteralPath $readyFile, $statsFile -Force -ErrorAction SilentlyContinue
    [System.IO.File]::WriteAllText($modeFile, 'ok', [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($serverFile, (Get-SilentDownloadServerScript), [System.Text.UTF8Encoding]::new($false))

    $proc = Start-Process -FilePath $PythonExe -ArgumentList @('-I', $serverFile, $PayloadPath, $modeFile, $statsFile, $readyFile) -WindowStyle Hidden -PassThru
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        if ($proc.HasExited) {
            throw "Local silent-download server exited prematurely with code $($proc.ExitCode)."
        }
        if (Test-Path -LiteralPath $readyFile -PathType Leaf) {
            $rawPort = (Get-Content -LiteralPath $readyFile -Raw).Trim()
            $parsedPort = 0
            if ([int]::TryParse($rawPort, [ref]$parsedPort) -and $parsedPort -ge 1 -and $parsedPort -le 65535) {
                $server = [pscustomobject]@{
                    Process     = $proc
                    Port        = $parsedPort
                    ModeFile    = $modeFile
                    StatsFile   = $statsFile
                    PayloadPath = $PayloadPath
                }
                $script:SilentDownloadServer = $server
                return $server
            }
        }
        Start-Sleep -Milliseconds 100
    }
    if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    throw 'Local silent-download server did not report a listening port within 15 seconds.'
}

function Stop-SilentDownloadServer {
    if ($null -ne $script:SilentDownloadServer) {
        $proc = $script:SilentDownloadServer.Process
        if ($proc -and -not $proc.HasExited) {
            Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
            $null = $proc.WaitForExit(5000)
        }
        if ($proc) { $proc.Dispose() }
        $script:SilentDownloadServer = $null
    }
}

function New-SilentDownloadProbeBuild {
    $probeDir = Join-Path $script:RunRoot 'network-probe'
    $probeBuildDir = Join-Path $probeDir 'build'
    $probeStubDir = Join-Path $probeDir 'stub'
    $payloadName = "murmur-$script:CandidateVersion-x64.nsis.7z"
    $probePayloadPath = Join-Path $probeDir $payloadName
    New-Item -ItemType Directory -Path $probeDir, $probeBuildDir, $probeStubDir | Out-Null

    $server = Start-SilentDownloadServer -PayloadPath $probePayloadPath -WorkDir (Join-Path $probeDir 'server')
    $url = "http://127.0.0.1:$($server.Port)/$payloadName"

    $appDir = Join-Path $script:RepoRoot 'app'
    $winUnpacked = Join-Path $appDir 'release\win-unpacked'
    if (-not (Test-Path -LiteralPath $winUnpacked -PathType Container)) {
        throw "Candidate win-unpacked directory is missing: $winUnpacked"
    }

    $previousOut = $env:EVE_PROBE_OUT_DIR
    $previousUrl = $env:EVE_PROBE_URL
    $previousUnpacked = $env:EVE_PROBE_PREPACKAGED
    Push-Location $appDir
    try {
        $env:EVE_PROBE_OUT_DIR = $probeBuildDir
        $env:EVE_PROBE_URL = $url
        $env:EVE_PROBE_PREPACKAGED = $winUnpacked
        $buildJs = @'
const beforePack = require('./scripts/before-pack.cjs');
(async () => {
  await beforePack({ electronPlatformName: 'win32', targets: [{ name: 'nsis-web' }] });
  await require('electron-builder').build({
    win: ['nsis-web'],
    publish: 'never',
    prepackaged: process.env.EVE_PROBE_PREPACKAGED,
    config: {
      directories: { output: process.env.EVE_PROBE_OUT_DIR },
      win: { signExecutable: false },
      nsisWeb: { appPackageUrl: process.env.EVE_PROBE_URL },
    },
  });
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
'@
        & node -e $buildJs
        if ($LASTEXITCODE -ne 0) { throw "Silent download probe packaging failed with exit code $LASTEXITCODE." }
    } finally {
        Pop-Location
        $env:EVE_PROBE_OUT_DIR = $previousOut
        $env:EVE_PROBE_URL = $previousUrl
        $env:EVE_PROBE_PREPACKAGED = $previousUnpacked
    }

    $builtDir = Join-Path $probeBuildDir 'nsis-web'
    $builtExe = Join-Path $builtDir "Eve.Web.Setup.$script:CandidateVersion.exe"
    $builtPayload = Join-Path $builtDir $payloadName
    if (-not (Test-Path -LiteralPath $builtExe -PathType Leaf) -or -not (Test-Path -LiteralPath $builtPayload -PathType Leaf)) {
        throw 'Silent download probe build did not produce the expected installer stub and payload.'
    }
    $stubInstaller = Join-Path $probeStubDir "Eve.Web.Setup.$script:CandidateVersion.exe"
    Move-Item -LiteralPath $builtExe -Destination $stubInstaller -Force
    Move-Item -LiteralPath $builtPayload -Destination $probePayloadPath -Force
    Remove-Item -LiteralPath $probeBuildDir -Recurse -Force

    $script:SilentDownloadProbe = [pscustomobject]@{
        ProbeDir      = $probeDir
        StubInstaller = $stubInstaller
        PayloadPath   = $probePayloadPath
        Server        = $server
    }
    Write-Step "Built localhost silent-download probe installer targeting $url."
}

function Assert-SilentDownloadServerOutcome {
    param(
        [Parameter(Mandatory)]$Server,
        [Parameter(Mandatory)][int]$SkipCount,
        [Parameter(Mandatory)][ValidateSet('ok', 'fail', 'drop')][string]$Mode,
        [Parameter(Mandatory)][string]$PayloadName,
        [Parameter(Mandatory)][long]$PayloadSize
    )
    $allLines = if (Test-Path -LiteralPath $Server.StatsFile -PathType Leaf) {
        @(Get-Content -LiteralPath $Server.StatsFile -ErrorAction Stop | Where-Object { $_.Trim() })
    } else {
        @()
    }
    $newLines = @($allLines | Select-Object -Skip $SkipCount)
    $events = @($newLines | ForEach-Object { $_ | ConvertFrom-Json })
    $matching = @($events | Where-Object { ([string]$_.path).Split('?')[0].Split('/')[-1] -ceq $PayloadName })
    if ($matching.Count -eq 0) {
        throw "Local HTTP server received no download request for '$PayloadName' during '$Mode' mode."
    }
    switch ($Mode) {
        'ok' {
            $completed = @($matching | Where-Object { [int]$_.status -eq 200 -and -not [bool]$_.dropped -and [long]$_.bytesSent -eq $PayloadSize })
            if ($completed.Count -eq 0) {
                throw "Local HTTP server did not complete serving '$PayloadName' ($PayloadSize bytes) in 'ok' mode."
            }
        }
        'fail' {
            $served = @($matching | Where-Object { [int]$_.status -eq 200 })
            $failed = @($matching | Where-Object { [int]$_.status -eq 404 })
            if ($served.Count -gt 0 -or $failed.Count -eq 0) {
                throw "Local HTTP server did not return an expected 404 failure for '$PayloadName' in 'fail' mode."
            }
        }
        'drop' {
            $dropped = @($matching | Where-Object { [int]$_.status -eq 200 -and [bool]$_.dropped -and [long]$_.bytesSent -gt 0 -and [long]$_.bytesSent -lt $PayloadSize })
            $full = @($matching | Where-Object { [int]$_.status -eq 200 -and -not [bool]$_.dropped -and [long]$_.bytesSent -eq $PayloadSize })
            if ($full.Count -gt 0 -or $dropped.Count -eq 0) {
                throw "Local HTTP server did not drop the payload connection mid-transfer in 'drop' mode."
            }
        }
    }
}

function Assert-NoInstallLeftBehind {
    param([Parameter(Mandatory)][string]$InstallDir)
    if (Test-Path -LiteralPath $InstallDir) {
        $leftoverFiles = @(Get-ChildItem -LiteralPath $InstallDir -Recurse -File -Force -ErrorAction SilentlyContinue)
        if ($leftoverFiles.Count -ne 0) {
            throw "Failed web install left $($leftoverFiles.Count) file(s) behind in '$InstallDir'."
        }
    }
    Assert-RegistryState -ExpectedVersion ''
    $startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
    $links = @(Get-ChildItem -LiteralPath $startMenu -Filter 'Eve.lnk' -File -Recurse -ErrorAction SilentlyContinue)
    if ($links.Count -ne 0) {
        throw 'Failed web install left an Eve Start Menu shortcut behind.'
    }
}

function Invoke-SilentNetworkDownloadAttempt {
    param(
        [Parameter(Mandatory)][string]$Installer,
        [Parameter(Mandatory)][string]$InstallDir,
        [Parameter(Mandatory)][ValidateSet('ok', 'fail', 'drop')][string]$Mode,
        [Parameter(Mandatory)][int]$ExpectedExitCode,
        [Parameter(Mandatory)]$Server,
        [int]$TimeoutSeconds = 300
    )
    if (-not (Assert-PathWithin -Path $Installer -Root $script:RunRoot) -or -not (Assert-PathWithin -Path $InstallDir -Root $script:RunRoot)) {
        throw 'Installer and install destination must stay inside the unique runner temp directory.'
    }
    $stubDir = Split-Path -Parent $Installer
    if (@(Get-ChildItem -LiteralPath $stubDir -Filter '*.nsis.7z' -File -ErrorAction SilentlyContinue).Count -ne 0) {
        throw "Silent network download stub directory must not contain a local .nsis.7z payload: $stubDir"
    }

    $statsBefore = if (Test-Path -LiteralPath $Server.StatsFile -PathType Leaf) {
        @(Get-Content -LiteralPath $Server.StatsFile -ErrorAction Stop | Where-Object { $_.Trim() }).Count
    } else {
        0
    }
    [System.IO.File]::WriteAllText($Server.ModeFile, $Mode, [System.Text.UTF8Encoding]::new($false))

    $process = Start-Process -FilePath $Installer -ArgumentList @('/S', "/D=$InstallDir") -WorkingDirectory $stubDir -WindowStyle Hidden -PassThru
    $null = $process.Handle
    try {
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
            Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
            $statsTail = if (Test-Path -LiteralPath $Server.StatsFile -PathType Leaf) {
                (@(Get-Content -LiteralPath $Server.StatsFile -ErrorAction SilentlyContinue | Select-Object -Skip $statsBefore) -join '; ')
            } else { 'none' }
            throw "Silent network installer ($Mode) timed out after ${TimeoutSeconds}s (server events: $statsTail)."
        }
        $exitCode = $process.ExitCode
    } finally {
        $process.Dispose()
    }
    if ($exitCode -ne $ExpectedExitCode) {
        throw "Silent network installer ($Mode) returned exit code $exitCode; expected $ExpectedExitCode."
    }
    $payloadSize = (Get-Item -LiteralPath $Server.PayloadPath).Length
    $payloadName = Split-Path -Leaf $Server.PayloadPath
    Assert-SilentDownloadServerOutcome -Server $Server -SkipCount $statsBefore -Mode $Mode -PayloadName $payloadName -PayloadSize $payloadSize
}

function Invoke-SilentNetworkDownloadCase {
    if ($null -eq $script:SilentDownloadProbe) {
        throw 'Silent download probe build is missing.'
    }
    Set-CandidatePhaseStatus -PhaseName 'candidate_silent_network_download' -Status 'started'
    $probe = $script:SilentDownloadProbe
    $networkProfileRoot = Join-Path $script:RunRoot 'network-profile'
    $networkEveDir = Join-Path $networkProfileRoot 'Eve'
    New-Item -ItemType Directory -Path $networkEveDir -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $networkEveDir 'installer-lifecycle-sentinel.txt') -Value 'eve-alpha7-profile-sentinel' -NoNewline

    $previousProfileRoot = $script:ProfileRoot
    $previousInstallDir = $script:CurrentInstallDir
    try {
        $script:ProfileRoot = $networkProfileRoot

        Write-Step 'Running silent web install from the local HTTP payload server (expecting exit 0).'
        $okInstallDir = Join-Path $script:RunRoot 'network-install-ok\Programs\Eve'
        $script:CurrentInstallDir = $okInstallDir
        Invoke-SilentNetworkDownloadAttempt -Installer $probe.StubInstaller -InstallDir $okInstallDir -Mode 'ok' -ExpectedExitCode 0 -Server $probe.Server
        Assert-Installed -Version $script:CandidateVersion -VerifyCandidatePayload
        Uninstall-Current -Version $script:CandidateVersion

        Write-Step 'Running silent web install against a failing 404 URL (expecting exit 2 and clean state).'
        $failInstallDir = Join-Path $script:RunRoot 'network-install-fail\Programs\Eve'
        $script:CurrentInstallDir = $failInstallDir
        Invoke-SilentNetworkDownloadAttempt -Installer $probe.StubInstaller -InstallDir $failInstallDir -Mode 'fail' -ExpectedExitCode 2 -Server $probe.Server -TimeoutSeconds 120
        Assert-NoInstallLeftBehind -InstallDir $failInstallDir

        Write-Step 'Running silent web install against a dropped HTTP connection (expecting exit 2 and clean state).'
        $dropInstallDir = Join-Path $script:RunRoot 'network-install-drop\Programs\Eve'
        $script:CurrentInstallDir = $dropInstallDir
        Invoke-SilentNetworkDownloadAttempt -Installer $probe.StubInstaller -InstallDir $dropInstallDir -Mode 'drop' -ExpectedExitCode 2 -Server $probe.Server -TimeoutSeconds 120
        Assert-NoInstallLeftBehind -InstallDir $dropInstallDir

        Set-CandidatePhaseStatus -PhaseName 'candidate_silent_network_download' -Status 'passed'
        Write-Step 'Silent nsis-web HTTP download succeeded and uninstalled cleanly; 404 and dropped-connection failures exited 2 with no install or registry entry left.'
    } finally {
        Stop-SilentDownloadServer
        if ($probe.ProbeDir -and (Test-Path -LiteralPath $probe.ProbeDir)) {
            Remove-Item -LiteralPath $probe.ProbeDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        $script:SilentDownloadProbe = $null
        $script:ProfileRoot = $previousProfileRoot
        $script:CurrentInstallDir = $previousInstallDir
    }
}

function Move-And-CleanBuildOutput {
    param([Parameter(Mandatory)][string]$CandidateDir)
    $source = Join-Path $PSScriptRoot '..\app\release\nsis-web'
    $source = [System.IO.Path]::GetFullPath($source)
    if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw "Candidate nsis-web output is missing: $source" }

    $winUnpacked = Join-Path $PSScriptRoot '..\app\release\win-unpacked'
    $winUnpacked = [System.IO.Path]::GetFullPath($winUnpacked)

    New-CandidateArtifactSet `
        -SourceBuildDir $source `
        -WinUnpackedDir $winUnpacked `
        -TargetDir $script:RetainedArtifactDir `
        -CandidateVersion $script:CandidateVersion `
        -ExpectedCommit $script:ExpectedCommit `
        -RepoRoot $script:RepoRoot

    Set-CandidatePhaseStatus -PhaseName 'candidate_staging' -Status 'started'
    $names = @(
        "Eve.Web.Setup.$script:CandidateVersion.exe",
        "murmur-$script:CandidateVersion-x64.nsis.7z"
    )
    foreach ($name in $names) {
        $path = Join-Path $script:RetainedArtifactDir $name
        Copy-Item -LiteralPath $path -Destination (Join-Path $CandidateDir $name) -Force
    }
    $qaManifestSource = Join-Path (Join-Path $script:RetainedArtifactDir 'qa') 'candidate-payload-manifest.json'
    Copy-Item -LiteralPath $qaManifestSource -Destination (Join-Path $CandidateDir 'candidate-payload-manifest.json') -Force

    Assert-CandidateBinding `
        -CandidateInstaller (Join-Path $CandidateDir "Eve.Web.Setup.$script:CandidateVersion.exe") `
        -CandidatePayload (Join-Path $CandidateDir "murmur-$script:CandidateVersion-x64.nsis.7z") `
        -RetainedDir $script:RetainedArtifactDir `
        -CandidateVersion $script:CandidateVersion

    Set-CandidatePhaseStatus -PhaseName 'candidate_staging' -Status 'passed'
    if ($env:GITHUB_OUTPUT) { 'candidate_verified=true' | Add-Content -LiteralPath $env:GITHUB_OUTPUT }
    Set-CandidatePhaseStatus -PhaseName 'build_cache_cleanup' -Status 'started'
    foreach ($relative in @('app\release', 'app\node_modules', 'server\.venv', 'server\.runtime')) {
        $path = [System.IO.Path]::GetFullPath((Join-Path (Join-Path $PSScriptRoot '..') $relative))
        if (-not (Assert-PathWithin -Path $path -Root $script:RepoRoot)) { throw "Refusing build cleanup outside checkout: $path" }
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
    }
    Set-CandidatePhaseStatus -PhaseName 'build_cache_cleanup' -Status 'passed'
    Write-Step 'Moved candidate installer artifacts to runner temp, staged verified retained release/QA assets, and removed CI build caches.'
}

Assert-CiHost
$script:RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (-not $ExpectedCommit) {
    $ExpectedCommit = if ($env:EXPECTED_COMMIT) { $env:EXPECTED_COMMIT } elseif ($env:GITHUB_EVENT_NAME -ne 'workflow_dispatch') { $env:GITHUB_SHA } else { throw 'Manual lifecycle requires ExpectedCommit.' }
}
$script:ExpectedCommit = $ExpectedCommit
Assert-ExpectedCommit -Commit $script:ExpectedCommit -RepoRoot $script:RepoRoot

$script:RunRoot = Join-Path $env:RUNNER_TEMP "eve-alpha7-installer-lifecycle-$env:GITHUB_RUN_ID"
if (Test-Path -LiteralPath $script:RunRoot) { throw 'Unique runner temp lifecycle directory already exists; refusing to clear it.' }
New-Item -ItemType Directory -Path $script:RunRoot | Out-Null
if (-not (Assert-PathWithin -Path $script:RunRoot -Root $env:RUNNER_TEMP)) { throw 'Lifecycle scratch directory escaped runner temp.' }

$script:RetainedArtifactDir = if ($RetainedArtifactDir) { [System.IO.Path]::GetFullPath($RetainedArtifactDir) } elseif ($env:GITHUB_RUN_ID) { Join-Path $env:RUNNER_TEMP "eve-candidate-artifacts-$env:GITHUB_RUN_ID" } else { Join-Path $script:RunRoot 'retained' }
if (-not (Assert-PathWithin -Path $script:RetainedArtifactDir -Root $env:RUNNER_TEMP) -or
    (Assert-PathWithin -Path $script:RetainedArtifactDir -Root $script:RepoRoot) -or
    (Assert-PathWithin -Path $script:RepoRoot -Root $script:RetainedArtifactDir)) {
    throw 'Retained artifacts must stay in runner temp outside the checkout and its cleanup paths.'
}

$script:CandidateArtifactDir = Join-Path $script:RunRoot 'candidate'
$script:BaselineArtifactDir = Join-Path $script:RunRoot 'baseline'
$script:CacheRoot = Join-Path $script:RunRoot 'hf'
$script:GpuPackRoot = Join-Path $env:LOCALAPPDATA 'Eve\gpu-packs'
foreach ($directory in @($script:CandidateArtifactDir, $script:BaselineArtifactDir, $script:CacheRoot, $script:GpuPackRoot)) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
}
$script:ProfileRoot = ''
$script:CurrentInstallDir = ''

$script:UninstallKey = Get-UninstallKeyPath
Assert-RegistryState -ExpectedVersion ''

$candidateStatusPath = Join-Path $script:RetainedArtifactDir 'qa/candidate-phase-status.json'
if ($Mode -eq 'RetainedHistory') {
    . (Join-Path $PSScriptRoot 'retained-history-ci.ps1')
    Invoke-RetainedHistoryCi -RetainedArtifactDir $script:RetainedArtifactDir -ExpectedCommit $script:ExpectedCommit -Candidate $HistoryCandidate
    return
}
try {
    Assert-NoNvidiaDriver
    New-SilentDownloadProbeBuild
    Move-And-CleanBuildOutput -CandidateDir $script:CandidateArtifactDir
    $baselines = @(Get-UpgradeBaselines)
    Set-CandidatePhaseStatus -PhaseName 'baseline_download' -Status 'started'
    foreach ($baseline in $baselines) {
        $baselineDir = Join-Path $script:BaselineArtifactDir $baseline.Id
        New-Item -ItemType Directory -Path $baselineDir -Force | Out-Null
        Download-VerifiedBaseline -Baseline $baseline -Destination $baselineDir
    }
    Set-CandidatePhaseStatus -PhaseName 'baseline_download' -Status 'passed'
    Set-CandidatePhaseStatus -PhaseName 'qa_profile_setup' -Status 'started'

    $cacheSentinel = Join-Path $script:CacheRoot 'installer-lifecycle-sentinel.txt'
    $gpuPackSentinel = Join-Path $script:GpuPackRoot 'installer-lifecycle-sentinel.txt'
    Set-Content -LiteralPath $cacheSentinel -Value 'eve-alpha7-cache-sentinel' -NoNewline
    Set-Content -LiteralPath $gpuPackSentinel -Value 'eve-alpha7-gpu-pack-sentinel' -NoNewline
    $env:HF_HOME = $script:CacheRoot
    $env:HF_HUB_CACHE = Join-Path $script:CacheRoot 'hub'
    $env:MURMUR_ENGINE = 'whisper'
    $env:MURMUR_WHISPER_MODEL = 'tiny'
    $env:MURMUR_WHISPER_DEVICE = 'cpu'
    $env:MURMUR_WHISPER_COMPUTE_TYPE = 'int8'
    $env:CUDA_VISIBLE_DEVICES = '-1'
    $env:PYTHONNOUSERSITE = '1'

    $candidateInstaller = Join-Path $script:CandidateArtifactDir "Eve.Web.Setup.$script:CandidateVersion.exe"
    $candidatePayload = Join-Path $script:CandidateArtifactDir "murmur-$script:CandidateVersion-x64.nsis.7z"
    foreach ($path in @($candidateInstaller, $candidatePayload)) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Verified installer or web payload is missing: $path" }
    }
    foreach ($baseline in $baselines) {
        $baselineDir = Join-Path $script:BaselineArtifactDir $baseline.Id
        foreach ($name in @("Eve.Web.Setup.$($baseline.Version).exe", "murmur-$($baseline.Version)-x64.nsis.7z")) {
            $path = Join-Path $baselineDir $name
            if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Verified installer or web payload is missing: $path" }
        }
    }
    Set-CandidatePhaseStatus -PhaseName 'qa_profile_setup' -Status 'passed'
    Invoke-SilentNetworkDownloadCase

    $earlierProfileSentinels = @()
    foreach ($baseline in $baselines) {
        $baselineDir = Join-Path $script:BaselineArtifactDir $baseline.Id
        $baselineInstaller = Join-Path $baselineDir "Eve.Web.Setup.$($baseline.Version).exe"
        $baselineProfileRoot = Join-Path $script:RunRoot "profile-$($baseline.Id)"
        $baselineInstallRoot = Join-Path $script:RunRoot "install-$($baseline.Id)"
        New-Item -ItemType Directory -Path $baselineProfileRoot, $baselineInstallRoot | Out-Null
        $script:ProfileRoot = $baselineProfileRoot
        $script:CurrentInstallDir = Join-Path $baselineInstallRoot 'Programs\Eve'
        $profileSentinel = Join-Path (Join-Path $script:ProfileRoot 'Eve') 'installer-lifecycle-sentinel.txt'
        $phasePrefix = "$($baseline.Id)_"

        Set-CandidatePhaseStatus -PhaseName "${phasePrefix}baseline_install_launch" -Status 'started'
        Write-Step "Installing published $($baseline.Tag) baseline into the temporary install directory."
        Invoke-Installer -Installer $baselineInstaller -InstallDir $script:CurrentInstallDir
        Assert-Installed -Version $baseline.Version
        Launch-And-Verify -Version $baseline.Version | Out-Null
        Set-Content -LiteralPath $profileSentinel -Value 'eve-alpha7-profile-sentinel' -NoNewline
        Assert-SyntheticSentinels
        Set-CandidatePhaseStatus -PhaseName "${phasePrefix}baseline_install_launch" -Status 'passed'

        Set-CandidatePhaseStatus -PhaseName "${phasePrefix}candidate_upgrade" -Status 'started'
        Write-Step "Upgrading $($baseline.Tag) in place to the locally built candidate."
        Assert-CandidateBinding
        Invoke-Installer -Installer $candidateInstaller -InstallDir $script:CurrentInstallDir
        Assert-CandidateBinding
        Assert-Installed -Version $script:CandidateVersion -VerifyCandidatePayload
        Assert-SyntheticSentinels
        Launch-And-Verify -Version $script:CandidateVersion -RequireRuntimeFingerprint | Out-Null
        Assert-SyntheticSentinels
        Invoke-InstalledCpuInference
        Set-CandidatePhaseStatus -PhaseName "${phasePrefix}candidate_upgrade" -Status 'passed'

        Set-CandidatePhaseStatus -PhaseName "${phasePrefix}candidate_removal" -Status 'started'
        Write-Step "Rolling back by uninstalling the candidate and reinstalling the published $($baseline.Tag) baseline."
        Uninstall-Current -Version $script:CandidateVersion
        Set-CandidatePhaseStatus -PhaseName "${phasePrefix}candidate_removal" -Status 'passed'

        Set-CandidatePhaseStatus -PhaseName "${phasePrefix}baseline_rollback" -Status 'started'
        Invoke-Installer -Installer $baselineInstaller -InstallDir $script:CurrentInstallDir
        Assert-Installed -Version $baseline.Version
        Assert-SyntheticSentinels
        Launch-And-Verify -Version $baseline.Version | Out-Null
        Assert-SyntheticSentinels
        Set-CandidatePhaseStatus -PhaseName "${phasePrefix}baseline_rollback" -Status 'passed'

        Set-CandidatePhaseStatus -PhaseName "${phasePrefix}baseline_removal" -Status 'started'
        Write-Step "Uninstalling the rolled-back $($baseline.Tag) baseline."
        Uninstall-Current -Version $baseline.Version
        Set-CandidatePhaseStatus -PhaseName "${phasePrefix}baseline_removal" -Status 'passed'

        $earlierProfileSentinels += $profileSentinel
    }

    Set-CandidatePhaseStatus -PhaseName 'candidate_clean_install' -Status 'started'
    Write-Step 'Installing the candidate into a fresh installation and synthetic profile.'
    $cleanProfileRoot = Join-Path $script:RunRoot 'clean-profile'
    $cleanInstallRoot = Join-Path $script:RunRoot 'clean-install'
    New-Item -ItemType Directory -Path $cleanProfileRoot, $cleanInstallRoot | Out-Null
    $script:ProfileRoot = $cleanProfileRoot
    $script:CurrentInstallDir = Join-Path $cleanInstallRoot 'Programs\Eve'
    $profileSentinel = Join-Path (Join-Path $script:ProfileRoot 'Eve') 'installer-lifecycle-sentinel.txt'
    Assert-CandidateBinding
    Invoke-Installer -Installer $candidateInstaller -InstallDir $script:CurrentInstallDir
    Assert-CandidateBinding
    Assert-Installed -Version $script:CandidateVersion -VerifyCandidatePayload
    Launch-And-Verify -Version $script:CandidateVersion -RequireRuntimeFingerprint | Out-Null
    Set-Content -LiteralPath $profileSentinel -Value 'eve-alpha7-profile-sentinel' -NoNewline
    Assert-SyntheticSentinels
    Invoke-InstalledCpuInference
    Set-CandidatePhaseStatus -PhaseName 'candidate_clean_install' -Status 'passed'
    Set-CandidatePhaseStatus -PhaseName 'candidate_clean_removal' -Status 'started'
    Uninstall-Current -Version $script:CandidateVersion
    foreach ($earlierProfileSentinel in $earlierProfileSentinels) {
        if (-not (Test-Path -LiteralPath $earlierProfileSentinel -PathType Leaf) -or
            (Get-Content -LiteralPath $earlierProfileSentinel -Raw) -ne 'eve-alpha7-profile-sentinel') {
            throw 'Earlier profile sentinel was removed or changed during the clean candidate lifecycle.'
        }
    }
    Assert-CandidateBinding
    Set-CandidatePhaseStatus -PhaseName 'candidate_clean_removal' -Status 'passed'
    Invoke-DataResetCase
} catch {
    if (Test-Path -LiteralPath $candidateStatusPath -PathType Leaf) {
        Set-CandidatePhaseStatus -PhaseName 'overall' -Status 'failed' -ErrorDetail $_.Exception.Message
    }
    throw
} finally {
    try {
        try { Stop-TestProcesses } finally { Stop-SilentDownloadServer }
        if (Test-Path -LiteralPath $candidateStatusPath -PathType Leaf) {
            Set-CandidatePhaseStatus -PhaseName 'cleanup' -Status 'passed'
        }
    } catch {
        if (Test-Path -LiteralPath $candidateStatusPath -PathType Leaf) {
            Set-CandidatePhaseStatus -PhaseName 'cleanup' -Status 'failed' -ErrorDetail $_.Exception.Message
        }
        throw
    }
}
Set-CandidatePhaseStatus -PhaseName 'overall' -Status 'passed'
$baselineSummary = (@(Get-UpgradeBaselines) | ForEach-Object { $_.Tag }) -join ', '
Write-Step "PASS: candidate clean CPU install and uninstall, upgrade from [$baselineSummary], and rollback completed."
Write-Step 'Silent installer UI was exercised; visual installer dialogs/popups were not inspected.'
