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

# Records window create, show and hide events with the installer's own timestamps,
# so download timing does not depend on how often the capture polls.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

namespace EveVisual {
public static class WindowEvents {
    const uint Create = 0x8000, Show = 0x8002, Hide = 0x8003, WmQuit = 0x0012;
    struct Entry { public uint Kind; public IntPtr Hwnd; public uint Time; public uint Pid; }
    delegate void Proc(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, Proc proc, uint pid, uint tid, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] static extern bool PeekMessage(out MSG msg, IntPtr hwnd, uint min, uint max, uint remove);
    [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] static extern bool PostThreadMessage(uint threadId, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public int x, y; }
    static readonly List<Entry> log = new List<Entry>();
    static readonly object stateLock = new object();
    static readonly Proc proc = OnEvent; // Keeps the callback alive for native code.
    static uint targetPid;
    static Thread hookThread;
    static uint hookThreadId;

    // Arms one out-of-context hook before launch and pumps its events on a background thread.
    public static void Start() {
        Stop();
        lock (log) {
            targetPid = 0;
            log.Clear();
        }
        using (var started = new ManualResetEventSlim()) {
            var hook = IntPtr.Zero;
            uint tid = 0;
            var thread = new Thread(() => {
                MSG msg;
                // Ensure the thread message queue exists before Start() returns so Stop() can post WM_QUIT.
                PeekMessage(out msg, IntPtr.Zero, 0, 0, 0);
                hook = SetWinEventHook(Create, Hide, IntPtr.Zero, proc, 0, 0, 0);
                if (hook != IntPtr.Zero) tid = GetCurrentThreadId();
                started.Set();
                if (hook != IntPtr.Zero) {
                    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { }
                    UnhookWinEvent(hook);
                }
            });
            thread.IsBackground = true;
            lock (stateLock) {
                thread.Start();
                started.Wait();
                if (hook == IntPtr.Zero) {
                    thread.Join();
                    throw new InvalidOperationException("SetWinEventHook failed.");
                }
                hookThread = thread;
                hookThreadId = tid;
            }
        }
    }

    public static void Start(int pid) {
        Start();
        Attach(pid);
    }

    // Associates recorded and future events with one process ID.
    public static void Attach(int pid) {
        if (pid <= 0) throw new ArgumentOutOfRangeException("pid");
        lock (log) {
            targetPid = (uint)pid;
            log.RemoveAll(e => e.Pid != targetPid);
            Monitor.PulseAll(log);
        }
    }

    // Stops the hook thread and unhooks WinEvent delivery.
    public static void Stop() {
        Thread thread;
        uint tid;
        lock (stateLock) {
            thread = hookThread;
            tid = hookThreadId;
            hookThread = null;
            hookThreadId = 0;
        }
        if (thread != null) {
            if (tid != 0) PostThreadMessage(tid, WmQuit, IntPtr.Zero, IntPtr.Zero);
            thread.Join(5000);
        }
    }

    static void OnEvent(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time) {
        if (obj != 0 || child != 0 || kind == 0x8001) return; // whole windows only; skip destroy
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        lock (log) {
            if (targetPid != 0 && pid != targetPid) return;
            if (pid == 0) return;
            log.Add(new Entry { Kind = kind, Hwnd = hwnd, Time = time, Pid = pid });
            Monitor.PulseAll(log);
        }
    }

    static int LastCreate(IntPtr window) {
        if (targetPid == 0) return -1;
        return log.FindLastIndex(e => e.Kind == Create && e.Hwnd == window && e.Pid == targetPid);
    }

    // Milliseconds since the window was created, or -1 before its create event arrives.
    public static long SinceCreated(IntPtr window) {
        lock (log) {
            var i = LastCreate(window);
            return i < 0 ? -1 : unchecked((uint)Environment.TickCount - log[i].Time);
        }
    }

    // Milliseconds from chain[0]'s creation to the first event after which no window in chain
    // (chain[0] and its ancestors) is hidden. Windows report no show event when they are created
    // visible under a hidden parent, so only a hide event marks a window hidden until it is
    // shown again. Waits up to timeoutMs for the events.
    public static long ShowDelay(IntPtr[] chain, int timeoutMs) {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        lock (log) {
            while (true) {
                var created = LastCreate(chain[0]);
                var hidden = new HashSet<IntPtr>();
                for (var i = 0; created >= 0 && i < log.Count; i++) {
                    var e = log[i];
                    if (e.Pid != targetPid || Array.IndexOf(chain, e.Hwnd) < 0) continue;
                    if (e.Kind == Show) hidden.Remove(e.Hwnd);
                    if (e.Kind == Hide) hidden.Add(e.Hwnd);
                    if (i >= created && hidden.Count == 0) return unchecked(e.Time - log[created].Time);
                }
                var wait = deadline - DateTime.UtcNow;
                if (wait <= TimeSpan.Zero) return -1;
                Monitor.Wait(log, wait);
            }
        }
    }
}
}
'@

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
    $installer = $null
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $next = 0
    $shots = 0
    $downloadPosition = 0
    $capturedFirstDownload = $false
    try {
        # Arm window event recording before launch so an immediate download bar is never missed.
        if ($CancelDownload) { [EveVisual.WindowEvents]::Start() }
        $installer = Start-Process (Join-Path $stage "Eve.Web.Setup.$version.exe") -ArgumentList "/D=$installDir" -PassThru
        $null = $installer.Handle # keeps ExitCode readable after exit
        if ($CancelDownload) { [EveVisual.WindowEvents]::Attach($installer.Id) }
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
                    # Read the age first, so a hidden result is never older than the age it is judged by.
                    $barAgeMs = [EveVisual.WindowEvents]::SinceCreated($bar)
                    if (-not [EveVisual.Win32]::IsWindowVisible($bar)) {
                        if (-not $capturedFirstDownload -and $barAgeMs -gt 500) {
                            throw 'The download bar was still hidden 500 ms after INetC created it.'
                        }
                        continue
                    }
                    if (-not $capturedFirstDownload) {
                        $visibleCount = @($bars | Where-Object { [EveVisual.Win32]::IsWindowVisible($_) }).Count
                        Save-DownloadFrame $handle $bar $dialog $visibleCount (Join-Path $evidence 'installer-download-early.png')
                        # Measure from INetC creating the bar to the installer showing it.
                        $delayMs = [EveVisual.WindowEvents]::ShowDelay(@($bar, $dialog, $page), 5000)
                        if ($delayMs -lt 0) { throw 'No window events recorded when the download bar was created and shown.' }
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
            }
            if (-not $CancelDownload -and $elapsed -ge $next -and [EveVisual.Win32]::IsWindowVisible($handle)) {
                try {
                    Save-Window $handle (Join-Path $evidence ("$prefix-{0:D3}s.png" -f [int]$elapsed))
                    $shots++
                } catch { Write-Host "Screenshot skipped: $($_.Exception.Message)" }
                $next = $elapsed + $EverySeconds
            }
            # Sample the first visible frame soon after the show. The hidden parent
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
        if ($null -ne $installer -and -not $installer.HasExited) { Stop-Process -InputObject $installer -Force -ErrorAction SilentlyContinue }
        if ($CancelDownload) { [EveVisual.WindowEvents]::Stop() }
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
