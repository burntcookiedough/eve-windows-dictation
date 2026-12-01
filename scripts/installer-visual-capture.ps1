#requires -Version 7.2
<#
.SYNOPSIS
Runs an unsigned Eve web installer on a disposable GitHub-hosted Windows runner
and captures its window while it downloads and installs.

.DESCRIPTION
For CI only. The script refuses to run anywhere except a GitHub-hosted Windows
runner, because it installs Eve for the runner user and changes the display
scale.

It serves the payload from a throttled HTTP server on 127.0.0.1 (the installer
must be built with installer-visual-build.cjs so it downloads from there),
starts the installer into RUNNER_TEMP, and saves a PNG of the installer window
every couple of seconds with a JSON dump of its child controls. Each file name
carries the elapsed time and the download percentage, so the start,
mid-download and near-end states are easy to pick out.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$InstallerDir,
    [Parameter(Mandatory)][string]$OutDir,
    [ValidateSet(100, 125, 150, 175, 200)][int]$Scale = 100,
    [int]$Port = 8765,
    [int]$DownloadSeconds = 45,
    [int]$IntervalMilliseconds = 3000
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:OS -ne 'Windows_NT') {
    throw 'Installer visual capture runs only on a disposable GitHub-hosted Windows runner.'
}

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
namespace EveVisualCapture {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    public class Control {
        public long Handle; public long Parent; public int Id; public string Class; public string Text;
        public bool Visible; public int X; public int Y; public int Width; public int Height; public long Position;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DEVMODE {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
        public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra;
        public int dmFields; public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation;
        public int dmDisplayFixedOutput; public short dmColor; public short dmDuplex; public short dmYResolution;
        public short dmTTOption; public short dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
        public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
        public int dmDisplayFlags; public int dmDisplayFrequency; public int dmICMMethod; public int dmICMIntent;
        public int dmMediaType; public int dmDitherType; public int dmReserved1; public int dmReserved2;
        public int dmPanningWidth; public int dmPanningHeight;
    }
    public static class Native {
        delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
        [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc proc, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hwnd, StringBuilder name, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
        [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr hwnd);
        [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
        [DllImport("shcore.dll")] public static extern int GetScaleFactorForMonitor(IntPtr monitor, out int scale);
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")] public static extern bool SystemParametersInfoW(uint action, int param, IntPtr pv, uint winIni);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettingsW(string device, int mode, ref DEVMODE devMode);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ChangeDisplaySettingsW(ref DEVMODE devMode, int flags);
        [DllImport("user32.dll")] static extern IntPtr SendMessageW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

        // Returns the DISP_CHANGE code (0 = changed).
        public static int SetResolution(int width, int height) {
            var mode = new DEVMODE(); mode.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
            if (!EnumDisplaySettingsW(null, -1, ref mode)) return -100;
            mode.dmPelsWidth = width; mode.dmPelsHeight = height; mode.dmFields = 0x80000 | 0x100000;
            return ChangeDisplaySettingsW(ref mode, 0);
        }

        public static List<Control> Tree(IntPtr root) {
            var list = new List<Control>();
            EnumChildWindows(root, (hwnd, _) => {
                var cls = new StringBuilder(128); GetClassNameW(hwnd, cls, cls.Capacity);
                var text = new StringBuilder(512); GetWindowTextW(hwnd, text, text.Capacity);
                RECT r; GetWindowRect(hwnd, out r);
                list.Add(new Control {
                    Handle = hwnd.ToInt64(), Parent = GetParent(hwnd).ToInt64(), Id = GetDlgCtrlID(hwnd),
                    Class = cls.ToString(), Text = text.ToString(), Visible = IsWindowVisible(hwnd),
                    X = r.Left, Y = r.Top, Width = r.Right - r.Left, Height = r.Bottom - r.Top,
                    Position = cls.ToString() == "msctls_progress32" ? SendMessageW(hwnd, 0x408, IntPtr.Zero, IntPtr.Zero).ToInt64() : -1 });
                return true;
            }, IntPtr.Zero);
            return list;
        }
    }
}
'@

# Physical pixels for every rectangle and screenshot.
[void][EveVisualCapture.Native]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))

$root = Join-Path $env:RUNNER_TEMP "eve-installer-visual-$Scale"
$stageDir = Join-Path $root 'stage'
$installDir = Join-Path $root 'install\Eve'
New-Item -ItemType Directory -Force -Path $stageDir, $OutDir | Out-Null

$installer = @(Get-ChildItem -LiteralPath $InstallerDir -Filter 'Eve.Web.Setup.*.exe' -File)
$payload = @(Get-ChildItem -LiteralPath $InstallerDir -Filter '*.nsis.7z' -File)
if ($installer.Count -ne 1 -or $payload.Count -ne 1) { throw 'Expected exactly one Eve web installer and one payload.' }
# The stub alone: with no payload next to it, it must download.
$stub = Join-Path $stageDir $installer[0].Name
Copy-Item -LiteralPath $installer[0].FullName -Destination $stub

$summary = [ordered]@{
    installer = $installer[0].Name
    payloadBytes = $payload[0].Length
    requestedScale = $Scale
    screens = @()
}

# Display scale. Windows caps the scale of the 1024x768 runner display at
# 125%, so raise the resolution first. SPI_SETLOGICALDPIOVERRIDE is relative
# to the recommended scale, which stays 100% at 1920x1080.
if ($Scale -ne 100) {
    $summary.resolutionChange = [EveVisualCapture.Native]::SetResolution(1920, 1080)
    Start-Sleep -Seconds 2
    $steps = @(100, 125, 150, 175, 200).IndexOf($Scale)
    if (-not [EveVisualCapture.Native]::SystemParametersInfoW(0x009F, $steps, [IntPtr]::Zero, 3)) {
        Write-Warning "Could not request $Scale% display scale."
    }
    Start-Sleep -Seconds 3
}

# Throttled payload server in its own process.
$progressFile = Join-Path $root 'download-percent.txt'
Set-Content -LiteralPath $progressFile -Value '0'
$serverScript = Join-Path $root 'payload-server.ps1'
Set-Content -LiteralPath $serverScript -Value @'
param([string]$Payload, [int]$Port, [int]$Seconds, [string]$ProgressFile)
$ErrorActionPreference = 'Stop'
$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
$listener.Start()
$length = (Get-Item -LiteralPath $Payload).Length
$chunk = 256KB
$delay = [Math]::Max(1, [int](($Seconds * 1000) / [Math]::Ceiling($length / $chunk)))
while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
        $stream = $client.GetStream()
        $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::ASCII, $false, 1024, $true)
        $request = $reader.ReadLine()
        while (($line = $reader.ReadLine()) -and $line -ne '') { }
        $head = "HTTP/1.1 200 OK`r`nContent-Type: application/octet-stream`r`nContent-Length: $length`r`nConnection: close`r`n`r`n"
        $bytes = [System.Text.Encoding]::ASCII.GetBytes($head)
        $stream.Write($bytes, 0, $bytes.Length)
        if ($request -notlike 'HEAD *') {
            $file = [System.IO.File]::OpenRead($Payload)
            try {
                $buffer = [byte[]]::new($chunk)
                $sent = 0
                while (($read = $file.Read($buffer, 0, $chunk)) -gt 0) {
                    $stream.Write($buffer, 0, $read)
                    $sent += $read
                    Set-Content -LiteralPath $ProgressFile -Value ([int](100 * $sent / $length))
                    Start-Sleep -Milliseconds $delay
                }
            } finally { $file.Dispose() }
        }
        $stream.Flush()
    } catch {
        Write-Warning $_
    } finally {
        $client.Close()
    }
}
'@
$server = Start-Process -FilePath (Get-Process -Id $PID).Path -PassThru -WindowStyle Hidden -ArgumentList @(
    '-NoProfile', '-File', $serverScript, '-Payload', $payload[0].FullName, '-Port', $Port,
    '-Seconds', $DownloadSeconds, '-ProgressFile', $progressFile)

function Save-WindowShot {
    param([IntPtr]$Handle, [string]$Path)
    $rect = [EveVisualCapture.RECT]::new()
    if (-not [EveVisualCapture.Native]::GetWindowRect($Handle, [ref]$rect)) { return $null }
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    if ($width -lt 120 -or $height -lt 80) { return $null }
    [void][EveVisualCapture.Native]::SetForegroundWindow($Handle)
    Start-Sleep -Milliseconds 250
    $bitmap = [System.Drawing.Bitmap]::new($width, $height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen($rect.Left, $rect.Top, 0, 0, [System.Drawing.Size]::new($width, $height))
        $bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $graphics.Dispose()
        $bitmap.Dispose()
    }
    return [ordered]@{ x = $rect.Left; y = $rect.Top; width = $width; height = $height }
}

function Save-Desktop {
    param([string]$Path)
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bitmap = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bounds.Size)
        $bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $graphics.Dispose()
        $bitmap.Dispose()
    }
}
Add-Type -AssemblyName System.Windows.Forms

$process = $null
try {
    Start-Sleep -Seconds 2
    if ($server.HasExited) { throw 'Payload server exited early.' }
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new($stub)
    $startInfo.WorkingDirectory = $stageDir
    $startInfo.UseShellExecute = $false
    $startInfo.ArgumentList.Add("/D=$installDir")
    $process = [System.Diagnostics.Process]::Start($startInfo)
    $started = [DateTime]::UtcNow
    $index = 0
    $desktopSaved = $false
    while (-not $process.HasExited) {
        $elapsed = [int]([DateTime]::UtcNow - $started).TotalSeconds
        if ($elapsed -gt 900) { throw 'Installer did not finish within 15 minutes.' }
        $process.Refresh()
        $handle = $process.MainWindowHandle
        if ($handle -ne [IntPtr]::Zero -and [EveVisualCapture.Native]::IsWindowVisible($handle)) {
            $percent = [int](Get-Content -LiteralPath $progressFile -Raw)
            $name = 'scale{0}-{1:d2}-t{2:d3}s-dl{3:d3}' -f $Scale, $index, $elapsed, $percent
            $bounds = Save-WindowShot -Handle $handle -Path (Join-Path $OutDir "$name.png")
            if ($null -ne $bounds) {
                $scaleFactor = 0
                [void][EveVisualCapture.Native]::GetScaleFactorForMonitor([EveVisualCapture.Native]::MonitorFromWindow($handle, 2), [ref]$scaleFactor)
                [EveVisualCapture.Native]::Tree($handle) | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $OutDir "$name.controls.json")
                $summary.screens += [ordered]@{
                    file = "$name.png"; elapsedSeconds = $elapsed; downloadPercent = $percent
                    windowDpi = [EveVisualCapture.Native]::GetDpiForWindow($handle); monitorScale = $scaleFactor
                    title = $process.MainWindowTitle; bounds = $bounds
                }
                if (-not $desktopSaved) {
                    Save-Desktop -Path (Join-Path $OutDir "scale$Scale-desktop.png")
                    $desktopSaved = $true
                }
                $index++
            }
        }
        [void]$process.WaitForExit($IntervalMilliseconds)
    }
    $summary.exitCode = $process.ExitCode
    $summary.installedExe = Test-Path -LiteralPath (Join-Path $installDir 'Eve.exe') -PathType Leaf
    if ($process.ExitCode -ne 0) { throw "Installer exited with code $($process.ExitCode)." }
    if ($summary.screens.Count -eq 0) { throw 'No installer window was captured.' }
} finally {
    if ($null -ne $server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force }
    # The one-click installer starts Eve when it finishes; stop anything it ran.
    Get-Process -ErrorAction SilentlyContinue | Where-Object {
        try { $_.Path -and $_.Path.StartsWith($installDir, [StringComparison]::OrdinalIgnoreCase) } catch { $false }
    } | Stop-Process -Force -ErrorAction SilentlyContinue
    $summary | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $OutDir "scale$Scale-summary.json")
}
