# Installer visual capture for a disposable GitHub-hosted runner (installer-visual.yml).
# Installs the unsigned nsis-web stub into RUNNER_TEMP while its payload downloads
# slowly from localhost. Verifies download progress and Cancel first, then captures
# the full install and uninstalls.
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
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, System.Text.StringBuilder text, uint flags, uint timeout, out IntPtr result);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
[DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
'@
[void][EveVisual.Win32]::SetProcessDPIAware()

function Get-ProgressBars([IntPtr]$Parent) {
    $child = [IntPtr]::Zero
    while (($child = [EveVisual.Win32]::FindWindowEx($Parent, $child, 'msctls_progress32', [NullString]::Value)) -ne [IntPtr]::Zero) {
        $child
    }
    $child = [IntPtr]::Zero
    while (($child = [EveVisual.Win32]::FindWindowEx($Parent, $child, '#32770', [NullString]::Value)) -ne [IntPtr]::Zero) {
        Get-ProgressBars $child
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

function Assert-DownloadBackground([IntPtr]$Handle, [IntPtr]$Dialog, [string]$Path) {
    $windowRect = [EveVisual.Win32+RECT]::new()
    $dialogRect = [EveVisual.Win32+RECT]::new()
    [void][EveVisual.Win32]::GetWindowRect($Handle, [ref]$windowRect)
    [void][EveVisual.Win32]::GetWindowRect($Dialog, [ref]$dialogRect)
    # Sample the top margin of the embedded dialog above the stock status control.
    $x = [int](($dialogRect.Left + $dialogRect.Right) / 2) - $windowRect.Left
    $y = $dialogRect.Top - $windowRect.Top + 4
    $bitmap = [System.Drawing.Bitmap]::new($Path)
    try {
        if (($bitmap.GetPixel($x, $y).ToArgb() -band 0xFFFFFF) -ne 0xF6F2EC) {
            throw 'The download dialog background did not match the Eve page.'
        }
    } finally { $bitmap.Dispose() }
}

function Save-DownloadFrame([IntPtr]$Handle, [IntPtr]$Bar, [IntPtr]$Dialog, [int]$BarCount, [string]$Path) {
    $page = [EveVisual.Win32]::GetParent($Dialog)
    $setupBar = [EveVisual.Win32]::GetDlgItem($page, 1004)
    $downloadRect = [EveVisual.Win32+RECT]::new()
    $setupRect = [EveVisual.Win32+RECT]::new()
    # Read both rectangles before PrintWindow can wait for the installer thread.
    $aligned = [EveVisual.Win32]::GetWindowRect($Bar, [ref]$downloadRect) -and
        [EveVisual.Win32]::GetWindowRect($setupBar, [ref]$setupRect) -and $downloadRect.Equals($setupRect)
    Save-Window $Handle $Path
    if ($BarCount -ne 1) { throw "Download showed $BarCount progress bars; expected one." }
    if (-not $aligned) {
        throw "The download bar in '$Path' did not match the native setup bar rectangle."
    }
    $fill = [EveVisual.Win32]::SendMessage($Bar, 0x040F, 0, 0).ToInt32() # PBM_GETBARCOLOR
    $track = [EveVisual.Win32]::SendMessage($Bar, 0x040E, 0, 0).ToInt32() # PBM_GETBKCOLOR
    if ($fill -ne 0x0025272B -or $track -ne 0x00CFDCE6) { throw 'Download bar did not use the Eve palette.' }
    Assert-DownloadBackground $Handle $Dialog $Path
}

function Assert-DownloadStatus([IntPtr]$Dialog) {
    $status = [EveVisual.Win32]::GetDlgItem($Dialog, 1001)
    $text = [System.Text.StringBuilder]::new(256)
    $result = [IntPtr]::Zero
    # WM_GETTEXT reads a control owned by the installer process.
    $read = [EveVisual.Win32]::SendMessageTimeout($status, 0x000D, $text.Capacity, $text, 2, 1000, [ref]$result)
    if ($read -eq [IntPtr]::Zero -or $text.ToString() -cnotmatch '^Downloading Eve · \d+ kB \(\d+%\) · about \d+ (second|minute|hour)s? left$') {
        throw "Unexpected download status: '$text'."
    }
    Write-Host "Captured status: $text"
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

function Invoke-VisualInstall([switch]$CancelDownload) {
    $prefix = if ($CancelDownload) { 'cancel-probe' } else { 'installer' }
    $installer = Start-Process (Join-Path $stage "Eve.Web.Setup.$version.exe") -ArgumentList "/D=$installDir" -PassThru
    $null = $installer.Handle # keeps ExitCode readable after exit
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $next = 0
    $shots = 0
    $downloadPosition = 0
    $downloadStartedMs = $null
    $capturedFirstDownload = $false
    try {
        while (-not $installer.HasExited) {
            $elapsed = $clock.Elapsed.TotalSeconds
            if ($elapsed -gt 1200) { throw 'Installer ran for more than 20 minutes.' }
            $installer.Refresh()
            $handle = $installer.MainWindowHandle
            if ($CancelDownload -and $handle -ne [IntPtr]::Zero) {
                $bars = @(Get-ProgressBars $handle)
                foreach ($bar in $bars) {
                    $dialog = [EveVisual.Win32]::GetParent($bar)
                    $page = [EveVisual.Win32]::GetParent($dialog)
                    # INetC is embedded under the page with the native setup bar.
                    if ([EveVisual.Win32]::GetDlgItem($page, 1004) -eq [IntPtr]::Zero) { continue }
                    if ($null -eq $downloadStartedMs) { $downloadStartedMs = $clock.ElapsedMilliseconds }
                    if (-not [EveVisual.Win32]::IsWindowVisible($bar)) { continue }
                    if (-not $capturedFirstDownload) {
                        $delayMs = $clock.ElapsedMilliseconds - $downloadStartedMs
                        $visibleCount = @($bars | Where-Object { [EveVisual.Win32]::IsWindowVisible($_) }).Count
                        Save-DownloadFrame $handle $bar $dialog $visibleCount (Join-Path $evidence 'installer-download-early.png')
                        if ($delayMs -gt 500) { throw "The first styled download bar took $delayMs ms; expected at most 500 ms." }
                        $capturedFirstDownload = $true
                        Write-Host "The first visible download bar used Eve styling after $delayMs ms."
                    }
                    $cancel = [EveVisual.Win32]::GetDlgItem($dialog, 2)
                    if (-not [EveVisual.Win32]::IsWindowVisible($cancel) -or -not [EveVisual.Win32]::IsWindowEnabled($cancel)) { continue }
                    # Inetc's embedded bar counts transferred bytes on a 0–400 scale.
                    $position = [EveVisual.Win32]::SendMessage($bar, 0x0408, 0, 0).ToInt32() # PBM_GETPOS
                    if ($downloadPosition -gt 0 -and $position -gt $downloadPosition -and $position -lt 400) {
                        $visibleCount = @($bars | Where-Object { [EveVisual.Win32]::IsWindowVisible($_) }).Count
                        Save-DownloadFrame $handle $bar $dialog $visibleCount (Join-Path $evidence 'installer-download.png')
                        Assert-DownloadStatus $dialog
                        # Deliver the visible button's BN_CLICKED command to its dialog.
                        if (-not [EveVisual.Win32]::PostMessage($dialog, 0x0111, 2, $cancel) -or -not $installer.WaitForExit(10000)) {
                            throw 'Download Cancel did not close the installer.'
                        }
                        if ($installer.ExitCode -ne 2) { throw "Download Cancel returned $($installer.ExitCode); expected 2." }
                        if ((Test-Path "$installDir\Eve.exe") -or (Test-Path $uninstallKey)) { throw 'Download Cancel left an installation.' }
                        Write-Host 'Download advanced with one Eve-colored bar, and Cancel stopped the install.'
                        return
                    }
                    $downloadPosition = $position
                }
                if (-not $capturedFirstDownload -and $null -ne $downloadStartedMs -and
                    $clock.ElapsedMilliseconds - $downloadStartedMs -gt 500) {
                    throw 'The download bar was still hidden 500 ms after INetC created it.'
                }
            }
            if (-not $CancelDownload -and $elapsed -ge $next -and [EveVisual.Win32]::IsWindowVisible($handle)) {
                try {
                    Save-Window $handle (Join-Path $evidence ("$prefix-{0:D3}s.png" -f [int]$elapsed))
                    $shots++
                } catch { Write-Host "Screenshot skipped: $($_.Exception.Message)" }
                $next = $elapsed + $EverySeconds
            }
            # This samples the former 1.5 s flash many times. The hidden parent
            # protects the first paint between samples until styling is complete.
            $pollMs = if ($CancelDownload -and -not $capturedFirstDownload) { 10 } else { 250 }
            [void]$installer.WaitForExit($pollMs)
        }
        if ($CancelDownload) { throw "Installer exited with code $($installer.ExitCode) before capturing an advancing download bar with an enabled Cancel." }
        if ($installer.ExitCode -ne 0) { throw "Installer exited with code $($installer.ExitCode)." }
        if ($shots -eq 0) { throw 'No screenshots were captured.' }
        Write-Host "Saved $shots install screenshots."
    } catch {
        $_.Exception.Message | Set-Content -LiteralPath (Join-Path $evidence "$prefix-error.txt")
        throw
    } finally {
        if (-not $installer.HasExited) { Stop-Process -InputObject $installer -Force -ErrorAction SilentlyContinue }
    }
}

$python = (& uv python find 3.11.17).Trim()
$server = Start-Process $python -PassThru -NoNewWindow -ArgumentList @(
    '-I', (Join-Path $PSScriptRoot 'installer-visual-serve.py'), $payload, $Port, $DownloadSeconds)
try {
    for ($i = 0; -not (Test-NetConnection 127.0.0.1 -Port $Port -InformationLevel Quiet -WarningAction SilentlyContinue); $i++) {
        if ($i -ge 30 -or $server.HasExited) { throw 'Payload server did not start.' }
        Start-Sleep -Milliseconds 500
    }
    Invoke-VisualInstall -CancelDownload
    Invoke-VisualInstall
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
Write-Host 'Install and silent uninstall passed.'
