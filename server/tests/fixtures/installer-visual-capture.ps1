param([string]$VisualScript, [string]$Root, [string]$Mode)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Read-ReadyPayload([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $Path -Raw
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        $ready = $raw | ConvertFrom-Json
        foreach ($field in 'main', 'page', 'dialog', 'bar') {
            $prop = $ready.PSObject.Properties[$field]
            if ($null -eq $prop) { return $null }
            $parsed = [long]$prop.Value
            if ($parsed -eq 0) { return $null }
        }
        return $ready
    } catch {
        return $null
    }
}

function Start-ReadyChildProcess(
    [Diagnostics.ProcessStartInfo]$StartInfo,
    [string]$ReadyFile,
    [double]$TimeoutSeconds = 10,
    [hashtable]$ChildState = $null
) {
    $proc = [Diagnostics.Process]::Start($StartInfo)
    if ($null -eq $proc) { throw 'Failed to start synthetic child process.' }
    if ($null -ne $ChildState) { $ChildState.Id = $proc.Id }
    try {
        # Wait until the child writes a complete readiness payload BEFORE returning ownership.
        $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
        $ready = $null
        while ($true) {
            $ready = Read-ReadyPayload $ReadyFile
            if ($null -ne $ready) { break }
            if ($proc.HasExited) { throw "Synthetic installer exited early with code $($proc.ExitCode)." }
            if ([DateTime]::UtcNow -gt $deadline) { throw 'Synthetic installer did not create its download bar.' }
            Start-Sleep -Milliseconds 10
        }
        $mainHwnd = [IntPtr][long]$ready.main
        # PowerShell is a console process whose MainWindowHandle can point at its hidden console;
        # expose the synthetic installer's real top-level Win32 window instead.
        Add-Member -InputObject $proc -MemberType ScriptProperty -Name MainWindowHandle -Value { $mainHwnd }.GetNewClosure() -Force
        return $proc
    } catch {
        if (-not $proc.HasExited) {
            Stop-Process -InputObject $proc -Force -ErrorAction SilentlyContinue
            try { [void]$proc.WaitForExit(2000) } catch {}
        }
        $proc.Dispose()
        throw
    }
}

if ($Mode -in @('unrelated-pid', 'launch-failure', 'immediate-download')) {
    $tokens = $null
    $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($VisualScript, [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count) { throw 'Visual capture script did not parse.' }

    foreach ($cmd in $ast.FindAll({
        param($n)
        $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Add-Type'
    }, $true)) {
        Invoke-Expression $cmd.Extent.Text
    }

    foreach ($fn in $ast.FindAll({
        param($n)
        $n -is [System.Management.Automation.Language.FunctionDefinitionAst]
    }, $true)) {
        Invoke-Expression $fn.Extent.Text
    }
}

if ($Mode -eq 'unrelated-pid') {
    Add-Type -Namespace EveVisualTest -Name ProbeWindow -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern IntPtr CreateWindowEx(uint exStyle, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
[DllImport("user32.dll")]
public static extern bool DestroyWindow(IntPtr hwnd);
'@
    [EveVisual.WindowEvents]::Start()
    $unrelated = [IntPtr]::Zero
    $sleeper = $null
    try {
        $unrelated = [EveVisualTest.ProbeWindow]::CreateWindowEx(0, 'STATIC', 'unrelated', 0x10000000, 0, 0, 10, 10, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)
        if ($unrelated -eq [IntPtr]::Zero) { throw 'Failed to create unrelated probe window.' }
        Start-Sleep -Milliseconds 100
        $info = [Diagnostics.ProcessStartInfo]::new((Get-Process -Id $PID).Path)
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.ArgumentList.Add('-NoProfile')
        $info.ArgumentList.Add('-Command')
        $info.ArgumentList.Add('Start-Sleep -Seconds 5')
        $sleeper = [Diagnostics.Process]::Start($info)
        [EveVisual.WindowEvents]::Attach($sleeper.Id)
        if ([EveVisual.WindowEvents]::SinceCreated($unrelated) -ne -1) {
            throw 'Unrelated process window event was associated with target PID.'
        }
        if ([EveVisual.WindowEvents]::ShowDelay(@($unrelated), 50) -ne -1) {
            throw 'Unrelated process ShowDelay matched target PID.'
        }
        Write-Output 'VISUAL_PROOF=unrelated-pid-filtered'
    } finally {
        if ($unrelated -ne [IntPtr]::Zero) { [void][EveVisualTest.ProbeWindow]::DestroyWindow($unrelated) }
        if ($null -ne $sleeper -and -not $sleeper.HasExited) { Stop-Process -InputObject $sleeper -Force -ErrorAction SilentlyContinue }
        [EveVisual.WindowEvents]::Stop()
    }
    exit 0
}

$evidence = Join-Path $Root 'evidence'
$stage = Join-Path $Root 'stage'
$installDir = Join-Path $Root 'install\Eve'
New-Item -ItemType Directory -Force -Path $evidence, $stage | Out-Null
$version = '0.0.0-test'
$uninstallKey = 'HKCU:\Software\EveVisualTest\NonExistent_' + [Guid]::NewGuid().ToString('N')

if ($Mode -eq 'launch-failure') {
    function Start-Process {
        param($FilePath, $ArgumentList, [switch]$PassThru)
        throw 'Synthetic launch failure'
    }
    $threw = $false
    try {
        Invoke-VisualInstall -CancelDownload
    } catch {
        $threw = $true
        if ($_.Exception.Message -ne 'Synthetic launch failure') {
            throw "Unexpected launch failure message: $($_.Exception.Message)"
        }
    }
    if (-not $threw) { throw 'Invoke-VisualInstall did not rethrow launch failure.' }
    $errorFile = Join-Path $evidence 'cancel-probe-error.txt'
    if (-not (Test-Path -LiteralPath $errorFile)) { throw 'Missing cancel-probe-error.txt after launch failure.' }
    # Verify hook cleanup left WindowEvents reusable.
    [EveVisual.WindowEvents]::Start()
    [EveVisual.WindowEvents]::Stop()
    Write-Output 'VISUAL_PROOF=launch-failure-cleaned-up'
    exit 0
}

if ($Mode -eq 'immediate-download') {
    $readyFile = Join-Path $Root 'child-ready.json'
    $childCs = Join-Path $Root 'synthetic-installer.cs'
    $childScript = Join-Path $Root 'synthetic-installer.ps1'
    @'
using System;
using System.Runtime.InteropServices;

public static class SyntheticInstaller {
    const uint WS_OVERLAPPEDWINDOW = 0x00CF0000;
    const uint WS_VISIBLE = 0x10000000;
    const uint WS_CHILD = 0x40000000;
    const uint WM_COMMAND = 0x0111;
    const uint WM_TIMER = 0x0113;
    const uint PBM_SETPOS = 0x0402;
    const uint PBM_SETRANGE32 = 0x0406;
    const int SW_SHOW = 5;
    const int GWLP_WNDPROC = -4;

    delegate IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public int x, y; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct WNDCLASS {
        public uint style; public WndProc lpfnWndProc; public int cbClsExtra, cbWndExtra;
        public IntPtr hInstance, hIcon, hCursor, hbrBackground; public string lpszMenuName, lpszClassName;
    }

    [DllImport("comctl32.dll")] static extern void InitCommonControls();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern ushort RegisterClass(ref WNDCLASS wc);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowEx(uint ex, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll")] static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern IntPtr CallWindowProc(IntPtr prev, IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetWindowLongPtr(IntPtr hwnd, int index, WndProc proc);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern bool UpdateWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern IntPtr SetTimer(IntPtr hwnd, IntPtr id, uint elapse, IntPtr proc);
    [DllImport("user32.dll")] static extern bool KillTimer(IntPtr hwnd, IntPtr id);
    [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG msg);
    [DllImport("user32.dll")] static extern void PostQuitMessage(int exitCode);

    static WndProc mainProc;
    static WndProc dialogProc;
    static IntPtr prevDialogProc;
    static IntPtr bar;
    static int pos = 20;
    static bool shown;

    static IntPtr OnMain(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam) {
        if (msg == WM_TIMER) {
            if (!shown) {
                shown = true;
                ShowWindow(bar, SW_SHOW);
                UpdateWindow(bar);
            }
            pos = Math.Min(350, pos + 20);
            SendMessage(bar, PBM_SETPOS, (IntPtr)pos, IntPtr.Zero);
            return IntPtr.Zero;
        }
        return DefWindowProc(hwnd, msg, wParam, lParam);
    }

    static IntPtr OnDialog(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam) {
        if (msg == WM_COMMAND && ((int)wParam & 0xFFFF) == 2) {
            PostQuitMessage(2);
            return IntPtr.Zero;
        }
        return CallWindowProc(prevDialogProc, hwnd, msg, wParam, lParam);
    }

    public static int Run(Action<long, long, long, long> onReady) {
        InitCommonControls();
        mainProc = OnMain;
        dialogProc = OnDialog;
        var cls = "EveVisualSyntheticMain_" + Guid.NewGuid().ToString("N");
        var wc = new WNDCLASS { lpfnWndProc = mainProc, lpszClassName = cls };
        if (RegisterClass(ref wc) == 0) throw new InvalidOperationException("RegisterClass failed.");

        var main = CreateWindowEx(0, cls, "Synthetic Installer", WS_OVERLAPPEDWINDOW | WS_VISIBLE, 100, 100, 400, 300, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        var page = CreateWindowEx(0, "#32770", "", WS_CHILD | WS_VISIBLE, 0, 0, 380, 260, main, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        var setupBar = CreateWindowEx(0, "msctls_progress32", "", WS_CHILD, 10, 10, 200, 10, page, (IntPtr)1004, IntPtr.Zero, IntPtr.Zero);
        var dialog = CreateWindowEx(0, "#32770", "", WS_CHILD | WS_VISIBLE, 0, 30, 380, 200, page, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        prevDialogProc = SetWindowLongPtr(dialog, GWLP_WNDPROC, dialogProc);
        // Download bar is created immediately on launch (hidden initially, then shown after 40 ms).
        bar = CreateWindowEx(0, "msctls_progress32", "", WS_CHILD, 10, 10, 200, 10, dialog, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        SendMessage(bar, PBM_SETRANGE32, IntPtr.Zero, (IntPtr)400);
        var cancel = CreateWindowEx(0, "BUTTON", "Cancel", WS_CHILD | WS_VISIBLE, 10, 40, 80, 24, dialog, (IntPtr)2, IntPtr.Zero, IntPtr.Zero);
        if (main == IntPtr.Zero || page == IntPtr.Zero || setupBar == IntPtr.Zero || dialog == IntPtr.Zero || bar == IntPtr.Zero || cancel == IntPtr.Zero) {
            throw new InvalidOperationException("CreateWindowEx failed.");
        }
        ShowWindow(main, SW_SHOW);
        UpdateWindow(main);
        onReady(main.ToInt64(), page.ToInt64(), dialog.ToInt64(), bar.ToInt64());

        SetTimer(main, (IntPtr)1, 40, IntPtr.Zero);
        SetTimer(main, (IntPtr)2, 15000, IntPtr.Zero);
        MSG msg;
        while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
            if (msg.message == WM_TIMER && msg.wParam == (IntPtr)2) {
                KillTimer(main, (IntPtr)2);
                PostQuitMessage(99);
            }
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
        return (int)msg.wParam;
    }
}
'@ | Set-Content -LiteralPath $childCs
    @'
param([string]$ReadyFile, [string]$CsPath)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition (Get-Content -LiteralPath $CsPath -Raw)
$code = [SyntheticInstaller]::Run({
    param($m, $p, $d, $b)
    $tempReady = "$ReadyFile.tmp"
    @{ main = $m; page = $p; dialog = $d; bar = $b } | ConvertTo-Json | Set-Content -LiteralPath $tempReady
    Move-Item -LiteralPath $tempReady -Destination $ReadyFile -Force
})
exit $code
'@ | Set-Content -LiteralPath $childScript

    $script:savedFrames = 0
    $script:statusChecked = $false
    function Save-DownloadFrame {
        param([IntPtr]$Handle, [IntPtr]$Bar, [IntPtr]$Dialog, [int]$BarCount, [string]$Path)
        if ($BarCount -ne 1) { throw "Expected 1 visible bar, got $BarCount" }
        if ($Bar -eq [IntPtr]::Zero) { throw 'Expected valid bar HWND' }
        $script:savedFrames++
    }
    function Assert-DownloadStatus {
        param([IntPtr]$Dialog)
        $script:statusChecked = $true
    }
    function Start-Process {
        param($FilePath, $ArgumentList, [switch]$PassThru)
        $info = [Diagnostics.ProcessStartInfo]::new((Get-Process -Id $PID).Path)
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.ArgumentList.Add('-NoProfile')
        $info.ArgumentList.Add('-File')
        $info.ArgumentList.Add($childScript)
        $info.ArgumentList.Add($readyFile)
        $info.ArgumentList.Add($childCs)
        return Start-ReadyChildProcess -StartInfo $info -ReadyFile $readyFile -TimeoutSeconds 10
    }

    Invoke-VisualInstall -CancelDownload
    if ($script:savedFrames -lt 2) { throw "Expected early and progress download frames, got $($script:savedFrames)." }
    if (-not $script:statusChecked) { throw 'Download status check did not run.' }
    Write-Output 'VISUAL_PROOF=immediate-download-recorded'
    exit 0
}

if ($Mode -eq 'readiness-timeout-cleanup' -or $Mode -eq 'readiness-invalid-json-cleanup' -or $Mode -eq 'readiness-incomplete-rejected') {
    $readyFile = Join-Path $Root 'child-ready.json'
    if ($Mode -eq 'readiness-invalid-json-cleanup') {
        '{"main":' | Set-Content -LiteralPath $readyFile
    } elseif ($Mode -eq 'readiness-incomplete-rejected') {
        @{ main = 101; page = 102; dialog = 103 } | ConvertTo-Json | Set-Content -LiteralPath $readyFile
    }
    $info = [Diagnostics.ProcessStartInfo]::new((Get-Process -Id $PID).Path)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.ArgumentList.Add('-NoProfile')
    $info.ArgumentList.Add('-Command')
    $info.ArgumentList.Add('Start-Sleep -Seconds 30')
    $childState = @{ Id = 0 }
    $threw = $false
    try {
        $null = Start-ReadyChildProcess -StartInfo $info -ReadyFile $readyFile -TimeoutSeconds 0.4 -ChildState $childState
    } catch {
        $threw = $true
    } finally {
        if ($childState.Id -gt 0) {
            $leaked = Get-Process -Id $childState.Id -ErrorAction SilentlyContinue
            if ($null -ne $leaked) {
                Stop-Process -Id $childState.Id -Force -ErrorAction SilentlyContinue
                throw "Child process $($childState.Id) was left running after readiness failure."
            }
        }
    }
    if (-not $threw) { throw "Expected readiness failure for mode $Mode." }
    if ($childState.Id -le 0) { throw 'Child PID was not recorded.' }
    Write-Output "VISUAL_PROOF=$Mode"
    exit 0
}

if ($Mode -eq 'readiness-atomic-handoff') {
    $readyFile = Join-Path $Root 'child-ready.json'
    '{"main":' | Set-Content -LiteralPath $readyFile
    $childScript = Join-Path $Root 'atomic-writer.ps1'
    @'
param([string]$ReadyFile)
$ErrorActionPreference = 'Stop'
Start-Sleep -Milliseconds 150
$tempReady = "$ReadyFile.tmp"
@{ main = 101; page = 102; dialog = 103; bar = 104 } | ConvertTo-Json | Set-Content -LiteralPath $tempReady
Move-Item -LiteralPath $tempReady -Destination $ReadyFile -Force
Start-Sleep -Seconds 10
'@ | Set-Content -LiteralPath $childScript
    $info = [Diagnostics.ProcessStartInfo]::new((Get-Process -Id $PID).Path)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.ArgumentList.Add('-NoProfile')
    $info.ArgumentList.Add('-File')
    $info.ArgumentList.Add($childScript)
    $info.ArgumentList.Add($readyFile)
    $proc = $null
    try {
        $proc = Start-ReadyChildProcess -StartInfo $info -ReadyFile $readyFile -TimeoutSeconds 5
        if ($proc.MainWindowHandle -ne [IntPtr]101) {
            throw "Expected MainWindowHandle 101, got $($proc.MainWindowHandle)."
        }
        Write-Output 'VISUAL_PROOF=readiness-atomic-handoff'
    } finally {
        if ($null -ne $proc) {
            if (-not $proc.HasExited) { Stop-Process -InputObject $proc -Force -ErrorAction SilentlyContinue }
            $proc.Dispose()
        }
    }
    exit 0
}

throw "Unknown mode: $Mode"
