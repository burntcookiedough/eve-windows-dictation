export const PasteAbortCode = {
  ClipboardChanged: 20,
  ForegroundChanged: 21,
  Expired: 22,
  // The keydown window runs at a higher integrity level than Eve, for example
  // an app run as administrator. Windows would drop the keys (UIPI).
  TargetElevated: 23,
  // SendInput inserted no keys, for example because a secure desktop took over.
  InputBlocked: 24,
  // The keydown window's integrity level could not be read (SYSTEM, protected
  // or another user's process), so Eve cannot tell whether the keys would land.
  TargetUnverified: 25,
} as const;

// Comment-only C# lines are dropped before launch. The persistent helpers start
// with -EncodedCommand, which must fit Windows' 32,767-character command line.
const CSHARP_COMMENT_LINES = /^[ \t]*\/\/.*\n/gm;

// Both launch paths use the same native window checks and SendInput sequence.
const ADD_NATIVE_PASTE_TYPE = `
Add-Type @"
using System;
using System.Runtime.InteropServices;

public class NativePaste {
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion U;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }

  [DllImport("user32.dll", SetLastError=true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll", SetLastError=true)]
  public static extern int CountClipboardFormats();
  [DllImport("kernel32.dll")]
  public static extern void SetLastError(uint errorCode);
  [DllImport("user32.dll")]
  public static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll")]
  public static extern bool CloseClipboard();
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("kernel32.dll")]
  public static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);
  [DllImport("advapi32.dll")]
  public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll")]
  public static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returnLength);
  [DllImport("kernel32.dll")]
  public static extern bool CloseHandle(IntPtr handle);

  public const uint INPUT_KEYBOARD = 1;
  public const uint KEYEVENTF_KEYUP = 0x0002;
  public const ushort VK_CONTROL = 0x11;
  public const ushort VK_V = 0x56;
  public const int SW_RESTORE = 9;
  private const int FOREGROUND_WAIT_MS = 750;
  private const int FOREGROUND_POLL_MS = 25;
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const uint TOKEN_QUERY = 0x0008;
  private const int TOKEN_INTEGRITY_LEVEL = 25;

  // The process's mandatory integrity RID (0x2000 medium, 0x3000 high), or -1
  // when it cannot be read.
  private static long ProcessIntegrity(uint processId) {
    IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, processId);
    if (process == IntPtr.Zero) return -1;
    IntPtr token = IntPtr.Zero;
    IntPtr label = IntPtr.Zero;
    try {
      if (!OpenProcessToken(process, TOKEN_QUERY, out token)) return -1;
      int length;
      GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL, IntPtr.Zero, 0, out length);
      if (length <= 0) return -1;
      label = Marshal.AllocHGlobal(length);
      if (!GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL, label, length, out length)) return -1;
      // TOKEN_MANDATORY_LABEL starts with the label SID. Its last subauthority
      // is the integrity RID.
      IntPtr sid = Marshal.ReadIntPtr(label);
      int count = Marshal.ReadByte(sid, 1);
      if (count < 1) return -1;
      return (uint)Marshal.ReadInt32(sid, 8 + 4 * (count - 1));
    } finally {
      if (label != IntPtr.Zero) Marshal.FreeHGlobal(label);
      if (token != IntPtr.Zero) CloseHandle(token);
      CloseHandle(process);
    }
  }

  // Windows drops input sent to a window of a higher integrity level (UIPI),
  // and the send can still report success. A level that cannot be read is
  // refused as well, so Eve never sends keys it cannot account for. UIAccess
  // processes run at a raised RID, which this comparison already covers.
  // Returns 0 when the keys can land, otherwise the abort code.
  private static int InputRefusal(IntPtr target) {
    uint processId;
    GetWindowThreadProcessId(target, out processId);
    if (processId == 0) return ${PasteAbortCode.TargetUnverified};
    long own = ProcessIntegrity((uint)System.Diagnostics.Process.GetCurrentProcess().Id);
    long theirs = ProcessIntegrity(processId);
    if (own < 0 || theirs < 0) return ${PasteAbortCode.TargetUnverified};
    return theirs <= own ? 0 : ${PasteAbortCode.TargetElevated};
  }

  private static int LastWin32Error() { return Marshal.GetLastWin32Error(); }

  // The number of clipboard formats, read without opening the clipboard, or
  // -1 when Windows reports a failure rather than an empty clipboard.
  public static int CountFormats() {
    SetLastError(0);
    int count = CountClipboardFormats();
    return count == 0 && LastWin32Error() != 0 ? -1 : count;
  }

  // Whether no other process holds the clipboard open. Opening and closing it
  // without changes leaves its contents and sequence untouched.
  public static bool ClipboardFree() {
    if (!OpenClipboard(IntPtr.Zero)) return false;
    CloseClipboard();
    return true;
  }

  // Bring the keydown window back only soon after the final, and only while
  // the window that was foreground at stop still is: once the user has moved
  // on, activating it would steal their focus.
  private static bool MayActivate(long activationDeadlineUnixMs, long stopForegroundHandle) {
    return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() < activationDeadlineUnixMs
      && stopForegroundHandle != 0 && GetForegroundWindow() == new IntPtr(stopForegroundHandle);
  }

  private static bool WaitForForeground(IntPtr target) {
    int waitedMs = 0;
    while (GetForegroundWindow() != target && waitedMs < FOREGROUND_WAIT_MS) {
      System.Threading.Thread.Sleep(FOREGROUND_POLL_MS);
      waitedMs += FOREGROUND_POLL_MS;
    }
    return GetForegroundWindow() == target;
  }

  public static int Paste(long targetWindowHandle, uint expectedClipboardSequence, long deadlineUnixMs,
      long activationDeadlineUnixMs, long stopForegroundHandle) {
    if (targetWindowHandle != 0) {
      IntPtr target = new IntPtr(targetWindowHandle);
      if (IsWindow(target)) {
        // Checked before any activation: a window Eve cannot type into is
        // never brought forward.
        int refusal = InputRefusal(target);
        if (refusal != 0) {
          return refusal;
        }
        // The overlay is non-focusable, so the original editor normally remains
        // foreground. Do not reactivate an already-active top-level window: some
        // Chromium editors lose their focused child control when that happens.
        if (GetForegroundWindow() != target) {
          if (expectedClipboardSequence == 0 || GetClipboardSequenceNumber() != expectedClipboardSequence) {
            return ${PasteAbortCode.ClipboardChanged};
          }
          if (!MayActivate(activationDeadlineUnixMs, stopForegroundHandle)) {
            return ${PasteAbortCode.ForegroundChanged};
          }
          if (IsIconic(target)) {
            ShowWindow(target, SW_RESTORE);
            System.Threading.Thread.Sleep(80);
            // The user can move on during the restore. SW_RESTORE may already
            // have brought the target forward, which needs no new activation.
            if (GetForegroundWindow() != target && !MayActivate(activationDeadlineUnixMs, stopForegroundHandle)) {
              return ${PasteAbortCode.ForegroundChanged};
            }
          }
          bool activationRequested = SetForegroundWindow(target);
          if (!activationRequested && GetForegroundWindow() != target) {
            return ${PasteAbortCode.ForegroundChanged};
          }
          if (!WaitForForeground(target)) {
            return ${PasteAbortCode.ForegroundChanged};
          }
        }
      } else {
        return ${PasteAbortCode.ForegroundChanged};
      }
    }

    INPUT[] inputs = new INPUT[4];
    inputs[0].type = INPUT_KEYBOARD; inputs[0].U.ki.wVk = VK_CONTROL;
    inputs[1].type = INPUT_KEYBOARD; inputs[1].U.ki.wVk = VK_V;
    inputs[2].type = INPUT_KEYBOARD; inputs[2].U.ki.wVk = VK_V; inputs[2].U.ki.dwFlags = KEYEVENTF_KEYUP;
    inputs[3].type = INPUT_KEYBOARD; inputs[3].U.ki.wVk = VK_CONTROL; inputs[3].U.ki.dwFlags = KEYEVENTF_KEYUP;
    int inputSize = Marshal.SizeOf(typeof(INPUT));
    if (expectedClipboardSequence == 0 || GetClipboardSequenceNumber() != expectedClipboardSequence) {
      return ${PasteAbortCode.ClipboardChanged};
    }
    if (GetForegroundWindow() != new IntPtr(targetWindowHandle)) {
      return ${PasteAbortCode.ForegroundChanged};
    }
    if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= deadlineUnixMs) {
      return ${PasteAbortCode.Expired};
    }
    uint sent = SendInput((uint)inputs.Length, inputs, inputSize);
    // No key was inserted, so nothing was pasted. A partial batch stays an
    // error, because some keys may have reached the window.
    if (sent == 0) {
      return ${PasteAbortCode.InputBlocked};
    }
    if (sent != inputs.Length) {
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    return 0;
  }
}
"@
`.trim().replace(CSHARP_COMMENT_LINES, '');

export function buildSendInputScriptContent(): string {
  return `
param(
  [Parameter(Mandatory=$true)][long]$TargetWindowHandle,
  [Parameter(Mandatory=$true)][uint32]$ClipboardSequence,
  [Parameter(Mandatory=$true)][long]$DeadlineUnixMs,
  [Parameter(Mandatory=$true)][long]$ActivationDeadlineUnixMs,
  [Parameter(Mandatory=$true)][long]$StopForegroundHandle
)

$ErrorActionPreference = 'Stop'
${ADD_NATIVE_PASTE_TYPE}
if ($TargetWindowHandle -le 0) { throw 'Invalid paste target window handle.' }
exit ([NativePaste]::Paste($TargetWindowHandle, $ClipboardSequence, $DeadlineUnixMs, $ActivationDeadlineUnixMs, $StopForegroundHandle))
`.trimStart();
}

export function buildPersistentPasteScript(): string {
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

try {
${ADD_NATIVE_PASTE_TYPE}
} catch {
  [Console]::Error.WriteLine('EVE_HELPER_ADD_TYPE_FAILED')
  exit 1
}

# Run the sequence reply path once before Ready so the first request is warm.
try {
  $warm = ConvertFrom-Json -InputObject '{"id":0,"type":"sequence"}'
  $null = ConvertTo-Json -InputObject @{ id = [long]$warm.id; type = $warm.type; sequence = [NativePaste]::GetClipboardSequenceNumber() } -Compress
} catch {}

$prepared = @{}
while ($null -ne ($line = [Console]::ReadLine())) {
  $request = ConvertFrom-Json -InputObject $line
  $id = [long]$request.id
  if ($request.type -eq 'discard') {
    $prepared.Remove($id)
    continue
  }
  $reply = @{ id = $id; type = $request.type }
  switch ($request.type) {
    'ready' {}
    'sequence' {
      $reply.sequence = [NativePaste]::GetClipboardSequenceNumber()
    }
    'formats' {
      $reply.formats = [NativePaste]::CountFormats()
    }
    'free' {
      $reply.free = [NativePaste]::ClipboardFree()
    }
    'paste' {
      $target = [long]$request.targetWindowHandle
      if ($target -le 0) { throw 'Invalid paste target window handle.' }
      $prepared[$id] = @{
        target = $target; sequence = [uint32]$request.clipboardSequence; deadline = [long]$request.deadlineUnixMs
        activationDeadline = [long]$request.activationDeadlineUnixMs; stopForeground = [long]$request.stopForegroundHandle
      }
      $reply.type = 'prepared'
    }
    'commit' {
      if (!$prepared.ContainsKey($id)) { throw 'Paste was not prepared.' }
      $paste = $prepared[$id]
      $prepared.Remove($id)
      try {
        $code = [NativePaste]::Paste($paste.target, $paste.sequence, $paste.deadline, $paste.activationDeadline, $paste.stopForeground)
        if ($code -eq 0) {
          $reply.type = 'pasted'
        } else {
          $reply.type = 'aborted'
          $reply.code = $code
        }
      } catch {
        $reply.type = 'failed'
        $reply.error = $_.Exception.GetBaseException().Message
      }
    }
    default { throw 'Unknown paste helper request.' }
  }
  [Console]::WriteLine((ConvertTo-Json -InputObject $reply -Compress))
}
`.trim();
}

// The snapshot helper never samples "whatever is foreground now". A background
// thread records every EVENT_SYSTEM_FOREGROUND, and each capture names the
// hotkey keydown by its KBDLLHOOKSTRUCT tick. Both use the GetTickCount clock,
// so the helper returns the window only when no foreground change happened at
// or after that keydown; otherwise it rejects and Eve uses the copy and History
// fallback. The C# avoids "$" because it sits in a PowerShell here-string.
export const FOREGROUND_TRACKER_TYPE = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading;

public sealed class ForegroundCapture {
  public long Handle;
  public string Reason;
}

public static class ForegroundTracker {
  public const ulong MaxKeydownAgeMs = 2000;
  private const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
  // A private event in the OEM range marks how far the hook has drained.
  private const uint EVENT_TRACKER_SYNC = 0x01EE;
  private const uint EVENT_OEM_DEFINED_END = 0x01FF;
  private const uint WINEVENT_OUTOFCONTEXT = 0;
  private const uint PM_NOREMOVE = 0;
  private const uint WS_POPUP = 0x80000000;
  private const uint WS_EX_TOOLWINDOW = 0x00000080;
  private const uint WS_EX_NOACTIVATE = 0x08000000;

  private delegate void WinEventProc(IntPtr hook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint thread, uint eventTime);

  [StructLayout(LayoutKind.Sequential)]
  private struct MSG {
    public IntPtr hwnd;
    public uint message;
    public IntPtr wParam;
    public IntPtr lParam;
    public uint time;
    public int x;
    public int y;
  }

  [DllImport("user32.dll")]
  private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr module, WinEventProc callback, uint processId, uint threadId, uint flags);
  [DllImport("user32.dll")]
  private static extern void NotifyWinEvent(uint eventType, IntPtr hwnd, int idObject, int idChild);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr CreateWindowEx(uint exStyle, string className, string windowName, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
  [DllImport("user32.dll")]
  private static extern int GetMessage(out MSG message, IntPtr hwnd, uint filterMin, uint filterMax);
  [DllImport("user32.dll")]
  private static extern bool PeekMessage(out MSG message, IntPtr hwnd, uint filterMin, uint filterMax, uint remove);
  [DllImport("user32.dll")]
  private static extern bool TranslateMessage(ref MSG message);
  [DllImport("user32.dll")]
  private static extern IntPtr DispatchMessage(ref MSG message);
  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();
  [DllImport("kernel32.dll")]
  private static extern ulong GetTickCount64();
  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();

  private static readonly object Gate = new object();
  private static readonly RandomNumberGenerator MarkerRandom = RandomNumberGenerator.Create();
  private static WinEventProc callback;
  private static IntPtr trackerWindow;
  private static uint hookThreadId;
  private static ulong installedAt;
  private static ulong lastChangeAt;
  private static int syncObjectId;
  private static int syncChildId;
  private static bool syncCompleted;

  // The window that is foreground now. Eve samples it at stop, so a late paste
  // can tell whether the user has moved on. It never selects a paste target.
  public static long Current() { return GetForegroundWindow().ToInt64(); }

  // Read-only views for diagnostics and the native ordering tests.
  public static long TrackerWindow { get { lock (Gate) { return trackerWindow.ToInt64(); } } }
  public static uint HookThreadId { get { lock (Gate) { return hookThreadId; } } }

  // Places a past GetTickCount value on the 64-bit clock that produced it.
  public static ulong ExpandTick(uint tick, ulong now) {
    uint age = unchecked((uint)now - tick);
    return age <= now ? now - age : 0;
  }

  // A change is never recorded earlier than it happened. An implausible event
  // time is replaced by the delivery time, which can only cause a rejection.
  public static ulong EventTime(uint eventTick, ulong now) {
    ulong at = ExpandTick(eventTick, now);
    return now - at > MaxKeydownAgeMs ? now : at;
  }

  // Null means the window sampled now is the one that was foreground at the keydown.
  public static string Judge(ulong keydownAt, ulong now, ulong installed, ulong lastChange, long before, long after) {
    if (keydownAt > now || now - keydownAt > MaxKeydownAgeMs) return "keydown_unverified";
    if (installed == 0 || installed >= keydownAt) return "tracker_unready";
    // The tick is coarse, so a change in the keydown's own tick counts as later.
    if (lastChange >= keydownAt || before != after) return "focus_changed";
    return null;
  }

  public static bool Start(int timeoutMs) {
    ManualResetEvent started = new ManualResetEvent(false);
    Thread thread = new Thread(delegate() { Run(started); });
    thread.IsBackground = true;
    thread.Start();
    if (!started.WaitOne(timeoutMs)) throw new TimeoutException();
    lock (Gate) { return installedAt != 0; }
  }

  private static void Run(ManualResetEvent started) {
    MSG message;
    PeekMessage(out message, IntPtr.Zero, 0, 0, PM_NOREMOVE);
    // A hidden, never-activated window that only names this helper's sync events.
    IntPtr window = CreateWindowEx(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, "STATIC", "", WS_POPUP, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    callback = OnEvent;
    // One hook delivers foreground changes and sync markers through the same
    // per-thread event queue, so a marker is never seen before an earlier change.
    IntPtr hook = window == IntPtr.Zero ? IntPtr.Zero
      : SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_OEM_DEFINED_END, IntPtr.Zero, callback, 0, 0, WINEVENT_OUTOFCONTEXT);
    if (hook != IntPtr.Zero) {
      lock (Gate) {
        trackerWindow = window;
        hookThreadId = GetCurrentThreadId();
        installedAt = GetTickCount64();
      }
    }
    started.Set();
    if (hook == IntPtr.Zero) return;
    while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) {
      TranslateMessage(ref message);
      DispatchMessage(ref message);
    }
    // A helper without a working tracker exits so Eve can start a replacement.
    Environment.Exit(3);
  }

  private static void OnEvent(IntPtr hook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint eventThread, uint eventTime) {
    if (eventType == EVENT_SYSTEM_FOREGROUND) {
      ulong at = EventTime(eventTime, GetTickCount64());
      lock (Gate) {
        if (at > lastChangeAt) lastChangeAt = at;
      }
    } else if (eventType == EVENT_TRACKER_SYNC) {
      lock (Gate) {
        // Windows attributes window events to the owner thread, including when
        // NotifyWinEvent is called elsewhere. Match the per-capture IDs as well.
        if (eventThread == hookThreadId && hwnd == trackerWindow && idObject == syncObjectId && idChild == syncChildId) {
          syncCompleted = true;
          Monitor.PulseAll(Gate);
        }
      }
    }
  }

  public static ForegroundCapture Capture(uint keydownTick, int waitMs) {
    ForegroundCapture result = new ForegroundCapture();
    ulong now = GetTickCount64();
    ulong keydownAt = ExpandTick(keydownTick, now);
    long before = GetForegroundWindow().ToInt64();
    byte[] nonce = new byte[8];
    MarkerRandom.GetBytes(nonce);
    // Positive custom object and child IDs, with neither ID equal to zero.
    int objectId = (BitConverter.ToInt32(nonce, 0) & int.MaxValue) | 1;
    int childId = (BitConverter.ToInt32(nonce, 4) & int.MaxValue) | 1;
    IntPtr window;
    lock (Gate) {
      syncObjectId = objectId;
      syncChildId = childId;
      syncCompleted = false;
      window = trackerWindow;
    }
    if (window == IntPtr.Zero) {
      result.Reason = "tracker_unavailable";
      return result;
    }
    // Every change that completed before the read above is already queued to
    // the hook thread, ahead of this marker.
    NotifyWinEvent(EVENT_TRACKER_SYNC, window, objectId, childId);
    ulong installed;
    ulong lastChange;
    DateTime until = DateTime.UtcNow.AddMilliseconds(Math.Max(0, waitMs));
    lock (Gate) {
      while (!syncCompleted) {
        int remaining = (int)(until - DateTime.UtcNow).TotalMilliseconds;
        if (remaining <= 0) {
          result.Reason = "tracker_unavailable";
          return result;
        }
        Monitor.Wait(Gate, remaining);
      }
      installed = installedAt;
    }
    long after = GetForegroundWindow().ToInt64();
    lock (Gate) { lastChange = lastChangeAt; }
    result.Reason = Judge(keydownAt, now, installed, lastChange, before, after);
    if (result.Reason == null) result.Handle = before;
    return result;
  }
}
"@
`.trim().replace(CSHARP_COMMENT_LINES, '');

export function buildForegroundSnapshotScript(): string {
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

try {
${FOREGROUND_TRACKER_TYPE}
} catch {
  [Console]::Error.WriteLine('EVE_HELPER_ADD_TYPE_FAILED')
  exit 1
}

# Ready means the foreground hook is installed, so later keydowns can be judged.
try {
  if (-not [ForegroundTracker]::Start(2000)) { throw 'Foreground tracker unavailable.' }
} catch {
  if ($_.Exception.GetBaseException() -is [System.TimeoutException]) {
    [Console]::Error.WriteLine('EVE_HELPER_TRACKER_START_TIMEOUT')
  } else {
    [Console]::Error.WriteLine('EVE_HELPER_TRACKER_START_FAILED')
  }
  exit 1
}

function Get-SnapshotReply($line) {
  $request = ConvertFrom-Json -InputObject $line
  $reply = @{ id = [long]$request.id; type = $request.type }
  switch ($request.type) {
    'ready' {}
    'current' { $reply.handle = [ForegroundTracker]::Current() }
    'foreground' {
      $remaining = [long]$request.deadlineUnixMs - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      if ($remaining -le 0) {
        $reply.type = 'expired'
      } else {
        $capture = [ForegroundTracker]::Capture([uint32]$request.keydownTick, [int]$remaining)
        if ($null -ne $capture.Reason) {
          $reply.type = 'rejected'
          $reply.reason = $capture.Reason
        } elseif ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge [long]$request.deadlineUnixMs) {
          $reply.type = 'expired'
        } else {
          $reply.handle = $capture.Handle
        }
      }
    }
    default { throw 'Unknown foreground snapshot request.' }
  }
  ConvertTo-Json -InputObject $reply -Compress
}

# Run one capture through the request path before Ready so the first hotkey is
# warm. Tick 0 names no recent keydown, and the reply is discarded either way.
try {
  $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 250
  $null = Get-SnapshotReply ('{"id":0,"type":"foreground","keydownTick":0,"deadlineUnixMs":' + $deadline + '}')
} catch {}

while ($null -ne ($line = [Console]::ReadLine())) {
  [Console]::WriteLine((Get-SnapshotReply $line))
}
`.trim();
}
