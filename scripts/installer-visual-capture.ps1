[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Capture', 'SetScale', 'ReportDpi')]
    [string]$Mode,
    # Capture: label for this pass, for example dpi100 or dpi150.
    [string]$Label = 'dpi100',
    # SetScale: target display scale in percent.
    [int]$ScalePercent = 150,
    [int]$Port = 8763,
    [int]$DownloadSeconds = 60
)

# Installer visual capture for a disposable GitHub-hosted Windows runner.
# Capture runs the unsigned nsis-web stub built by installer-visual.yml into
# RUNNER_TEMP, serves its payload slowly from localhost, photographs the window
# at start, during the download, and during the install, then uninstalls it.

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$script:RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$script:ProductGuid = '0204d005-75b3-5b31-b1f6-ef2831e2b204'

function Assert-CiContext {
    if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:OS -ne 'Windows_NT') {
        throw 'Installer visual capture runs only on a disposable GitHub-hosted Windows runner.'
    }
    if ([string]::IsNullOrWhiteSpace($env:RUNNER_TEMP) -or $env:RUNNER_TEMP -match '\s') {
        throw 'RUNNER_TEMP is missing or contains whitespace; NSIS /D needs an unquoted path.'
    }
}

function Test-PathWithin {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Root)
    $fullPath = [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
    $fullRoot = [System.IO.Path]::GetFullPath($Root).TrimEnd('\')
    return $fullPath.Equals($fullRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
        $fullPath.StartsWith($fullRoot + '\', [System.StringComparison]::OrdinalIgnoreCase)
}

function Add-NativeType {
    if ('EveInstallerVisual.Native' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace EveInstallerVisual {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    public static class Native {
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out RECT rect);
        [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
        [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr hdc);
        [DllImport("gdi32.dll")] static extern int GetDeviceCaps(IntPtr hdc, int index);
        [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();

        public static int SystemDpi() {
            IntPtr hdc = GetDC(IntPtr.Zero);
            try { return GetDeviceCaps(hdc, 88); } finally { ReleaseDC(IntPtr.Zero, hdc); }
        }

        [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr hdc, uint flags);
    }

    // Display scale through the display-config API that Settings uses.
    // Relative scale steps are counted from the monitor's recommended scale.
    public static class DisplayScale {
        static readonly int[] Steps = { 100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500 };
        [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
        [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint flags, ref uint paths, IntPtr pathInfo, ref uint modes, IntPtr modeInfo, IntPtr topology);
        [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(IntPtr packet);
        [DllImport("user32.dll")] static extern int DisplayConfigSetDeviceInfo(IntPtr packet);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct DEVMODE {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
            public short dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra;
            public int dmFields, dmPositionX, dmPositionY, dmDisplayOrientation, dmDisplayFixedOutput;
            public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
            public short dmLogPixels;
            public int dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency;
            public int dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight;
        }
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettings(string device, int mode, ref DEVMODE devMode);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ChangeDisplaySettings(ref DEVMODE devMode, int flags);

        public static string Resolution() {
            DEVMODE dm = new DEVMODE(); dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
            EnumDisplaySettings(null, -1, ref dm);
            return dm.dmPelsWidth + "x" + dm.dmPelsHeight;
        }

        public static int SetResolution(int width, int height) {
            DEVMODE dm = new DEVMODE(); dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
            if (!EnumDisplaySettings(null, -1, ref dm)) return -100;
            dm.dmPelsWidth = width; dm.dmPelsHeight = height; dm.dmFields = 0x80000 | 0x100000;
            return ChangeDisplaySettings(ref dm, 0);
        }

        static void FirstSource(out uint low, out int high, out uint id) {
            uint paths, modes;
            int rc = GetDisplayConfigBufferSizes(2, out paths, out modes);
            if (rc != 0) throw new InvalidOperationException("GetDisplayConfigBufferSizes " + rc);
            IntPtr p = Marshal.AllocHGlobal((int)paths * 72), m = Marshal.AllocHGlobal((int)modes * 64);
            try {
                rc = QueryDisplayConfig(2, ref paths, p, ref modes, m, IntPtr.Zero);
                if (rc != 0 || paths == 0) throw new InvalidOperationException("QueryDisplayConfig " + rc);
                low = (uint)Marshal.ReadInt32(p, 0); high = Marshal.ReadInt32(p, 4); id = (uint)Marshal.ReadInt32(p, 8);
            } finally { Marshal.FreeHGlobal(p); Marshal.FreeHGlobal(m); }
        }

        static IntPtr Header(int type, int size, uint low, int high, uint id) {
            IntPtr packet = Marshal.AllocHGlobal(size);
            for (int i = 0; i < size; i += 4) Marshal.WriteInt32(packet, i, 0);
            Marshal.WriteInt32(packet, 0, type); Marshal.WriteInt32(packet, 4, size);
            Marshal.WriteInt32(packet, 8, (int)low); Marshal.WriteInt32(packet, 12, high);
            Marshal.WriteInt32(packet, 16, (int)id);
            return packet;
        }

        // Returns "recommended,current,maximum" in percent.
        public static string Get() {
            uint low, id; int high; FirstSource(out low, out high, out id);
            IntPtr packet = Header(-3, 32, low, high, id);
            try {
                int rc = DisplayConfigGetDeviceInfo(packet);
                if (rc != 0) throw new InvalidOperationException("get scale " + rc);
                int min = Marshal.ReadInt32(packet, 20), cur = Marshal.ReadInt32(packet, 24), max = Marshal.ReadInt32(packet, 28);
                int rec = Math.Abs(min);
                return Steps[rec] + "," + Steps[Math.Min(Steps.Length - 1, rec + cur)] + "," + Steps[Math.Min(Steps.Length - 1, rec + max)];
            } finally { Marshal.FreeHGlobal(packet); }
        }

        public static int Set(int percent) {
            int target = Array.IndexOf(Steps, percent);
            if (target < 0) throw new ArgumentException("unsupported scale " + percent);
            uint low, id; int high; FirstSource(out low, out high, out id);
            IntPtr get = Header(-3, 32, low, high, id);
            int rec;
            try {
                int rc = DisplayConfigGetDeviceInfo(get);
                if (rc != 0) return rc;
                rec = Math.Abs(Marshal.ReadInt32(get, 20));
            } finally { Marshal.FreeHGlobal(get); }
            IntPtr set = Header(-4, 24, low, high, id);
            try {
                Marshal.WriteInt32(set, 20, target - rec);
                return DisplayConfigSetDeviceInfo(set);
            } finally { Marshal.FreeHGlobal(set); }
        }
    }
}
'@
}

function Save-WindowPng {
    param([Parameter(Mandatory)][IntPtr]$Window, [Parameter(Mandatory)][string]$Path)
    Add-Type -AssemblyName System.Drawing
    $rect = [EveInstallerVisual.RECT]::new()
    if (-not [EveInstallerVisual.Native]::GetWindowRect($Window, [ref]$rect)) { throw 'GetWindowRect failed.' }
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    if ($width -lt 50 -or $height -lt 50) { throw 'Installer window is too small to capture.' }
    $bitmap = [System.Drawing.Bitmap]::new($width, $height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        # PW_RENDERFULLCONTENT captures the composed window, including children
        # that plugin threads own, even when another window overlaps it.
        $hdc = $graphics.GetHdc()
        try { $printed = [EveInstallerVisual.Native]::PrintWindow($Window, $hdc, 2) } finally { $graphics.ReleaseHdc($hdc) }
        if (-not $printed) { $graphics.CopyFromScreen($rect.Left, $rect.Top, 0, 0, [System.Drawing.Size]::new($width, $height)) }
        $bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $graphics.Dispose()
        $bitmap.Dispose()
    }
}

function Assert-InteractiveDesktop {
    if (-not [Environment]::UserInteractive) { throw 'Runner process is not attached to an interactive desktop.' }
    $active = [EveInstallerVisual.Native]::WTSGetActiveConsoleSessionId()
    $current = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    if ($active -eq [uint32]::MaxValue -or $current -ne [int]$active) {
        throw "Runner session $current is not the active console session."
    }
}

function New-SanitizedStartInfo {
    param([string]$FilePath, [string]$WorkingDirectory, [string]$Arguments, [string]$TempDir)
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $FilePath
    $startInfo.WorkingDirectory = $WorkingDirectory
    $startInfo.UseShellExecute = $false
    $startInfo.Arguments = $Arguments
    $startInfo.Environment.Clear()
    $source = [System.Environment]::GetEnvironmentVariables('Process')
    foreach ($name in @('SystemRoot', 'WINDIR', 'ComSpec', 'PATH', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
            'ALLUSERSPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS')) {
        $value = [string]$source[$name]
        if (-not [string]::IsNullOrWhiteSpace($value)) { $startInfo.Environment[$name] = $value }
    }
    $startInfo.Environment['TEMP'] = $TempDir
    $startInfo.Environment['TMP'] = $TempDir
    if (@($startInfo.Environment.Keys | Where-Object { $_ -match '(?i)(TOKEN|SECRET|PASSWORD|CREDENTIAL|ACTIONS_|GITHUB_)' }).Count -ne 0) {
        throw 'Installer environment unexpectedly includes a credential-like variable.'
    }
    return $startInfo
}

function Stop-ProcessesWithin {
    param([Parameter(Mandatory)][string]$Root)
    if (-not (Test-Path -LiteralPath $Root -PathType Container)) { return }
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    while ($true) {
        $owned = @(Get-CimInstance -ClassName Win32_Process | Where-Object {
                $path = [string]$_.ExecutablePath
                -not [string]::IsNullOrWhiteSpace($path) -and (Test-PathWithin -Path $path -Root $Root)
            })
        if ($owned.Count -eq 0) { return }
        foreach ($process in $owned) { try { Stop-Process -Id ([int]$process.ProcessId) -Force -ErrorAction Stop } catch { } }
        if ([DateTime]::UtcNow -ge $deadline) { throw "Processes under '$Root' did not exit." }
        Start-Sleep -Milliseconds 250
    }
}

function Read-Progress {
    param([string]$Path)
    try { return Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json } catch { return $null }
}

function Invoke-Capture {
    Assert-CiContext
    Add-NativeType
    [void][EveInstallerVisual.Native]::SetProcessDPIAware()
    Assert-InteractiveDesktop

    $package = Get-Content -LiteralPath (Join-Path $script:RepoRoot 'app\package.json') -Raw | ConvertFrom-Json
    $version = [string]$package.version
    $releaseDir = Join-Path $script:RepoRoot 'app\release\nsis-web'
    $installerName = "Eve.Web.Setup.$version.exe"
    $payloadName = "murmur-$version-x64.nsis.7z"

    $root = Join-Path $env:RUNNER_TEMP "eve-installer-visual-$Label"
    if (Test-Path -LiteralPath $root) { throw "Scratch directory already exists: $root" }
    $stage = Join-Path $root 'stage'
    $serve = Join-Path $root 'serve'
    $temp = Join-Path $root 'temp'
    $installDir = Join-Path $root 'install\Eve'
    $evidence = Join-Path $env:RUNNER_TEMP "eve-installer-visual-evidence\$Label"
    foreach ($dir in @($stage, $serve, $temp, $evidence)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }

    # The stub alone in its folder, so it cannot find a local payload and must download.
    Copy-Item -LiteralPath (Join-Path $releaseDir $installerName) -Destination $stage
    Copy-Item -LiteralPath (Join-Path $releaseDir $payloadName) -Destination $serve
    $installer = Join-Path $stage $installerName
    $keyPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$script:ProductGuid"
    if (Test-Path -LiteralPath $keyPath) { throw 'An Eve uninstall entry already exists on this runner.' }

    $state = [ordered]@{
        label = $Label
        version = $version
        systemDpi = [EveInstallerVisual.Native]::SystemDpi()
        resolution = [EveInstallerVisual.DisplayScale]::Resolution()
        downloadSeconds = $DownloadSeconds
        screenshots = @()
        exitCode = $null
        installed = $null
        uninstalled = $null
    }
    try { $state.displayScale = [EveInstallerVisual.DisplayScale]::Get() } catch { $state.displayScale = "unavailable: $($_.Exception.Message)" }

    $progressPath = Join-Path $root 'progress.json'
    $python = (& uv python find 3.11.17).Trim()
    $server = Start-Process -FilePath $python -PassThru -NoNewWindow -ArgumentList @(
        '-I', (Join-Path $script:RepoRoot 'scripts\installer-visual-serve.py'), (Join-Path $serve $payloadName),
        "$Port", "$DownloadSeconds", $progressPath)
    $process = $null
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        while (-not (Test-Path -LiteralPath $progressPath)) {
            if ([DateTime]::UtcNow -ge $deadline -or $server.HasExited) { throw 'Payload server did not start.' }
            Start-Sleep -Milliseconds 200
        }

        $startInfo = New-SanitizedStartInfo -FilePath $installer -WorkingDirectory $stage -Arguments "/D=$installDir" -TempDir $temp
        $process = [System.Diagnostics.Process]::Start($startInfo)
        $started = [DateTime]::UtcNow
        $firstSeen = $null
        $taken = @{}
        $downloadDoneAt = $null
        $installShots = 0
        $lastInstallShot = [DateTime]::MinValue

        $shoot = {
            param($handle, $name)
            [void][EveInstallerVisual.Native]::SetForegroundWindow($handle)
            Start-Sleep -Milliseconds 250
            $file = Join-Path $evidence "$Label-$name.png"
            Save-WindowPng -Window $handle -Path $file
            $progress = Read-Progress -Path $progressPath
            $state.screenshots += [ordered]@{
                file = [System.IO.Path]::GetFileName($file)
                secondsSinceStart = [Math]::Round(([DateTime]::UtcNow - $started).TotalSeconds, 1)
                downloaded = if ($progress -and $progress.size) { [Math]::Round($progress.sent / $progress.size, 3) } else { $null }
            }
            Write-Host "[installer-visual] captured $name"
        }

        while (-not $process.HasExited) {
            if (([DateTime]::UtcNow - $started).TotalMinutes -gt 20) { throw 'Installer exceeded 20 minutes.' }
            $process.Refresh()
            $handle = $process.MainWindowHandle
            if ($handle -ne [IntPtr]::Zero -and [EveInstallerVisual.Native]::IsWindowVisible($handle)) {
                if ($null -eq $firstSeen) { $firstSeen = [DateTime]::UtcNow }
                $progress = Read-Progress -Path $progressPath
                $fraction = if ($progress -and $progress.size) { [double]$progress.sent / [double]$progress.size } else { 0 }
                try {
                    if (-not $taken['start'] -and ([DateTime]::UtcNow - $firstSeen).TotalSeconds -ge 1.5) {
                        & $shoot $handle '01-start'; $taken['start'] = $true
                    }
                    foreach ($step in @(@{ k = '02-download-15'; f = 0.15 }, @{ k = '03-download-50'; f = 0.5 }, @{ k = '04-download-90'; f = 0.9 })) {
                        if (-not $taken[$step.k] -and $fraction -ge $step.f -and $fraction -lt 1) { & $shoot $handle $step.k; $taken[$step.k] = $true }
                    }
                    if ($fraction -ge 1 -and $null -eq $downloadDoneAt) { $downloadDoneAt = [DateTime]::UtcNow }
                    if ($null -ne $downloadDoneAt -and $installShots -lt 6 -and ([DateTime]::UtcNow - $lastInstallShot).TotalSeconds -ge 2) {
                        $installShots++
                        & $shoot $handle ('05-install-{0}' -f $installShots)
                        $lastInstallShot = [DateTime]::UtcNow
                    }
                } catch {
                    Write-Host "[installer-visual] capture skipped: $($_.Exception.Message)"
                }
            } elseif ($null -eq $firstSeen -and ([DateTime]::UtcNow - $started).TotalSeconds -gt 60) {
                throw 'No visible installer window after 60 seconds.'
            }
            [void]$process.WaitForExit(300)
        }
        $state.exitCode = $process.ExitCode
        if ($process.ExitCode -ne 0) { throw "Installer exited with code $($process.ExitCode)." }

        # One-click runs Eve after install; stop it before checking and uninstalling.
        Start-Sleep -Seconds 3
        Stop-ProcessesWithin -Root $installDir
        if (-not (Test-Path -LiteralPath (Join-Path $installDir 'Eve.exe') -PathType Leaf)) { throw 'Eve.exe is missing after install.' }
        $entry = Get-ItemProperty -LiteralPath $keyPath
        $state.installed = [ordered]@{
            displayName = [string]$entry.DisplayName
            displayVersion = [string]$entry.DisplayVersion
            installLocationMatches = (Test-PathWithin -Path ([string]$entry.InstallLocation) -Root $installDir)
            hive = 'HKCU'
        }
        if (-not $state.installed.installLocationMatches) { throw 'Uninstall entry points outside the disposable install folder.' }
    } finally {
        if ($null -ne $process -and -not $process.HasExited) { try { $process.Kill($true) } catch { } }
        if ($null -ne $server -and -not $server.HasExited) { try { Stop-Process -Id $server.Id -Force } catch { } }
        try {
            Stop-ProcessesWithin -Root $installDir
            $uninstaller = Join-Path $installDir 'Uninstall Eve.exe'
            if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
                $copy = Join-Path $temp 'Uninstall Eve.exe'
                Copy-Item -LiteralPath $uninstaller -Destination $copy
                $uninstall = [System.Diagnostics.Process]::Start((New-SanitizedStartInfo -FilePath $copy -WorkingDirectory $temp -Arguments "/S /currentuser _?=$installDir" -TempDir $temp))
                if (-not $uninstall.WaitForExit(180000)) { throw 'Uninstaller timed out.' }
                $state.uninstalled = [ordered]@{
                    exitCode = $uninstall.ExitCode
                    entryRemoved = -not (Test-Path -LiteralPath $keyPath)
                    appRemoved = -not (Test-Path -LiteralPath (Join-Path $installDir 'Eve.exe'))
                }
            }
        } finally {
            $state | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $evidence "$Label-result.json") -Encoding utf8
        }
    }
    if ($null -eq $state.uninstalled -or $state.uninstalled.exitCode -ne 0 -or -not $state.uninstalled.entryRemoved -or -not $state.uninstalled.appRemoved) {
        throw 'Silent uninstall did not remove Eve and its uninstall entry.'
    }
    if (@($state.screenshots).Count -eq 0) { throw 'No installer screenshots were captured.' }
}

function Invoke-SetScale {
    Assert-CiContext
    Add-NativeType
    $before = [EveInstallerVisual.DisplayScale]::Get()
    Write-Host "[installer-visual] display $([EveInstallerVisual.DisplayScale]::Resolution()) scale (recommended,current,max) $before"
    $max = [int]($before.Split(',')[2])
    if ($max -lt $ScalePercent) {
        $rc = [EveInstallerVisual.DisplayScale]::SetResolution(1920, 1080)
        Write-Host "[installer-visual] set 1920x1080: $rc; now $([EveInstallerVisual.DisplayScale]::Resolution()) scale $([EveInstallerVisual.DisplayScale]::Get())"
    }
    $rc = [EveInstallerVisual.DisplayScale]::Set($ScalePercent)
    Start-Sleep -Seconds 3
    Write-Host "[installer-visual] set scale $ScalePercent : $rc; now $([EveInstallerVisual.DisplayScale]::Get())"
    $dpi = & pwsh -NoProfile -File $PSCommandPath -Mode ReportDpi
    Write-Host "[installer-visual] system DPI seen by a new process: $dpi"
}

switch ($Mode) {
    'Capture' { Invoke-Capture }
    'SetScale' { Invoke-SetScale }
    'ReportDpi' { Add-NativeType; [void][EveInstallerVisual.Native]::SetProcessDPIAware(); [EveInstallerVisual.Native]::SystemDpi() }
}
