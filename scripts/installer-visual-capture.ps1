# Installer visual capture for a disposable GitHub-hosted runner (installer-visual.yml).
# Installs the unsigned nsis-web stub into RUNNER_TEMP while its payload downloads
# slowly from localhost, saves a window screenshot every few seconds, then uninstalls.
param([int]$Port = 8763, [int]$DownloadSeconds = 60, [int]$EverySeconds = 5)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Run this only on a disposable GitHub-hosted runner.' }

Add-Type -AssemblyName System.Drawing
Add-Type -Namespace EveVisual -Name Win32 -MemberDefinition @'
public struct RECT { public int Left, Top, Right, Bottom; }
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hWnd);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
[DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr dialog, int id);
[DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hWnd);
[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
[DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
'@
[void][EveVisual.Win32]::SetProcessDPIAware()

function Get-VisibleProgressBars([IntPtr]$Parent) {
    $child = [IntPtr]::Zero
    while (($child = [EveVisual.Win32]::FindWindowEx($Parent, $child, 'msctls_progress32', [NullString]::Value)) -ne [IntPtr]::Zero) {
        if ([EveVisual.Win32]::IsWindowVisible($child)) { $child }
    }
    $child = [IntPtr]::Zero
    while (($child = [EveVisual.Win32]::FindWindowEx($Parent, $child, '#32770', [NullString]::Value)) -ne [IntPtr]::Zero) {
        Get-VisibleProgressBars $child
    }
}

function Save-Window([IntPtr]$Handle, [string]$Path) {
    $rect = [EveVisual.Win32+RECT]::new()
    [void][EveVisual.Win32]::GetWindowRect($Handle, [ref]$rect)
    $bitmap = [System.Drawing.Bitmap]::new($rect.Right - $rect.Left, $rect.Bottom - $rect.Top)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $hdc = $graphics.GetHdc()
    try {
        # PW_RENDERFULLCONTENT includes child windows that plugin threads own.
        $printed = [EveVisual.Win32]::PrintWindow($Handle, $hdc, 2)
        $graphics.ReleaseHdc($hdc)
        if (-not $printed) { throw 'PrintWindow failed.' }
        $bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $graphics.Dispose()
        $bitmap.Dispose()
    }
}

function Stop-EveProcesses([string]$Dir) {
    for ($i = 0; $i -lt 20; $i++) {
        $owned = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "$Dir\*" })
        if ($owned.Count -eq 0) { return }
        $owned | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 500
    }
    throw "Processes under $Dir did not exit."
}

$version = (Get-Content (Join-Path $PSScriptRoot '..\app\package.json') -Raw | ConvertFrom-Json).version
$release = Join-Path $PSScriptRoot '..\app\release\nsis-web'
$root = Join-Path $env:RUNNER_TEMP 'eve-installer-visual'
$evidence = Join-Path $root 'evidence'
$stage = Join-Path $root 'stage'
$installDir = Join-Path $root 'install\Eve'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\0204d005-75b3-5b31-b1f6-ef2831e2b204'
New-Item -ItemType Directory -Force -Path $evidence, $stage | Out-Null
# The stub sits alone in its folder, so it has to download the payload.
Copy-Item (Join-Path $release "Eve.Web.Setup.$version.exe") $stage
$payload = Join-Path $release "murmur-$version-x64.nsis.7z"

$python = (& uv python find 3.11.17).Trim()
$server = Start-Process $python -PassThru -NoNewWindow -ArgumentList @(
    '-I', (Join-Path $PSScriptRoot 'installer-visual-serve.py'), $payload, $Port, $DownloadSeconds)
try {
    for ($i = 0; -not (Test-NetConnection 127.0.0.1 -Port $Port -InformationLevel Quiet -WarningAction SilentlyContinue); $i++) {
        if ($i -ge 30 -or $server.HasExited) { throw 'Payload server did not start.' }
        Start-Sleep -Milliseconds 500
    }
    $installer = Start-Process (Join-Path $stage "Eve.Web.Setup.$version.exe") -ArgumentList "/D=$installDir" -PassThru
    $null = $installer.Handle # keeps ExitCode readable after exit
    $started = Get-Date
    $next = 0
    $shots = 0
    $downloadPosition = 0
    $downloadFrame = $false
    while (-not $installer.HasExited) {
        $elapsed = ((Get-Date) - $started).TotalSeconds
        if ($elapsed -gt 1200) { throw 'Installer ran for more than 20 minutes.' }
        $installer.Refresh()
        $handle = $installer.MainWindowHandle
        if (-not $downloadFrame -and $handle -ne [IntPtr]::Zero) {
            $bars = @(Get-VisibleProgressBars $handle)
            foreach ($bar in $bars) {
                $dialog = [EveVisual.Win32]::GetParent($bar)
                $cancel = [EveVisual.Win32]::GetDlgItem($dialog, 2)
                if (-not [EveVisual.Win32]::IsWindowVisible($cancel) -or -not [EveVisual.Win32]::IsWindowEnabled($cancel)) { continue }
                # The embedded inetc bar counts transferred bytes on a 0–400 scale.
                $position = [EveVisual.Win32]::SendMessage($bar, 0x0408, [IntPtr]::Zero, [IntPtr]::Zero).ToInt32() # PBM_GETPOS
                if ($downloadPosition -gt 0 -and $position -gt $downloadPosition -and $position -lt 400) {
                    Save-Window $handle (Join-Path $evidence 'installer-download.png')
                    if ($bars.Count -ne 1) { throw "Download showed $($bars.Count) progress bars; expected one." }
                    $downloadFrame = $true
                    break
                }
                $downloadPosition = $position
            }
        }
        if ($elapsed -ge $next -and $handle -ne [IntPtr]::Zero -and [EveVisual.Win32]::IsWindowVisible($handle)) {
            try {
                Save-Window $handle (Join-Path $evidence ('installer-{0:D3}s.png' -f [int]$elapsed))
                $shots++
            } catch { Write-Host "Screenshot skipped: $($_.Exception.Message)" }
            $next = $elapsed + $EverySeconds
        }
        [void]$installer.WaitForExit(250)
    }
    if ($installer.ExitCode -ne 0) { throw "Installer exited with code $($installer.ExitCode)." }
    if ($shots -eq 0) { throw 'No screenshots were captured.' }
    if (-not $downloadFrame) { throw 'No frame captured an advancing download bar with an enabled Cancel.' }
} finally {
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
}

# One-click starts Eve after installing; stop it, then prove the silent uninstall.
Start-Sleep -Seconds 3
Stop-EveProcesses $installDir
if (-not (Test-Path "$installDir\Eve.exe") -or -not (Test-Path $uninstallKey)) { throw 'Eve.exe or its uninstall entry is missing.' }
$uninstaller = Join-Path $root 'Uninstall Eve.exe'
Copy-Item (Join-Path $installDir 'Uninstall Eve.exe') $uninstaller
$uninstall = Start-Process $uninstaller -ArgumentList "/S /currentuser _?=$installDir" -PassThru -Wait
if ($uninstall.ExitCode -ne 0 -or (Test-Path $uninstallKey) -or (Test-Path "$installDir\Eve.exe")) {
    throw 'Silent uninstall did not remove Eve and its uninstall entry.'
}
Write-Host "Saved $shots screenshots; install and silent uninstall passed."
