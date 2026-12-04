using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

public static class PasteAbortCode {
  public const int ClipboardChanged = 20;
  public const int ForegroundChanged = 21;
  public const int Expired = 22;
  // The keydown window runs at a higher integrity level than Eve, for example
  // an app run as administrator. Windows would drop the keys (UIPI).
  public const int TargetElevated = 23;
  // No keys were inserted. A modifier stayed down or Windows blocked the send.
  public const int InputBlocked = 24;
  // The keydown window's integrity level could not be read (SYSTEM, protected
  // or another user's process), so Eve cannot tell whether the keys would land.
  public const int TargetUnverified = 25;
}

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
  public static extern short GetAsyncKeyState(int vKey);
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
  private const int VK_SHIFT = 0x10;
  public const ushort VK_CONTROL = 0x11;
  private const int VK_MENU = 0x12;
  public const ushort VK_V = 0x56;
  private const int VK_LWIN = 0x5B;
  private const int VK_RWIN = 0x5C;
  public const int SW_RESTORE = 9;
  private const int FOREGROUND_WAIT_MS = 750;
  private const int FOREGROUND_POLL_MS = 25;
  private const int MODIFIER_WAIT_MS = 600;
  private const int MODIFIER_POLL_MS = 25;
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
    if (processId == 0) return PasteAbortCode.TargetUnverified;
    long own = ProcessIntegrity((uint)Process.GetCurrentProcess().Id);
    long theirs = ProcessIntegrity(processId);
    if (own < 0 || theirs < 0) return PasteAbortCode.TargetUnverified;
    return theirs <= own ? 0 : PasteAbortCode.TargetElevated;
  }

  private static int LastWin32Error() { return Marshal.GetLastWin32Error(); }

  // The number of clipboard formats, read without opening the clipboard, or
  // -1 when Windows reports a failure rather than an empty clipboard.
  public static int CountFormats() {
    SetLastError(0);
    int count = CountClipboardFormats();
    return count == 0 && LastWin32Error() != 0 ? -1 : count;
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
      Thread.Sleep(FOREGROUND_POLL_MS);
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
            return PasteAbortCode.ClipboardChanged;
          }
          if (!MayActivate(activationDeadlineUnixMs, stopForegroundHandle)) {
            return PasteAbortCode.ForegroundChanged;
          }
          if (IsIconic(target)) {
            ShowWindow(target, SW_RESTORE);
            Thread.Sleep(80);
            // The user can move on during the restore. SW_RESTORE may already
            // have brought the target forward, which needs no new activation.
            if (GetForegroundWindow() != target && !MayActivate(activationDeadlineUnixMs, stopForegroundHandle)) {
              return PasteAbortCode.ForegroundChanged;
            }
          }
          bool activationRequested = SetForegroundWindow(target);
          if (!activationRequested && GetForegroundWindow() != target) {
            return PasteAbortCode.ForegroundChanged;
          }
          if (!WaitForForeground(target)) {
            return PasteAbortCode.ForegroundChanged;
          }
        }
      } else {
        return PasteAbortCode.ForegroundChanged;
      }
    }

    INPUT[] inputs = new INPUT[4];
    inputs[0].type = INPUT_KEYBOARD; inputs[0].U.ki.wVk = VK_CONTROL;
    inputs[1].type = INPUT_KEYBOARD; inputs[1].U.ki.wVk = VK_V;
    inputs[2].type = INPUT_KEYBOARD; inputs[2].U.ki.wVk = VK_V; inputs[2].U.ki.dwFlags = KEYEVENTF_KEYUP;
    inputs[3].type = INPUT_KEYBOARD; inputs[3].U.ki.wVk = VK_CONTROL; inputs[3].U.ki.dwFlags = KEYEVENTF_KEYUP;
    int inputSize = Marshal.SizeOf(typeof(INPUT));
    // A custom chord can stop recording before its modifiers are released.
    // Wait briefly without injecting releases. Recheck the clipboard and
    // keydown window on every poll, including the one that permits dispatch.
    Stopwatch modifierWait = null;
    while (true) {
      bool modifierDown = GetAsyncKeyState(VK_SHIFT) < 0 || GetAsyncKeyState(VK_CONTROL) < 0
        || GetAsyncKeyState(VK_MENU) < 0 || GetAsyncKeyState(VK_LWIN) < 0 || GetAsyncKeyState(VK_RWIN) < 0;
      if (expectedClipboardSequence == 0 || GetClipboardSequenceNumber() != expectedClipboardSequence) {
        return PasteAbortCode.ClipboardChanged;
      }
      if (GetForegroundWindow() != new IntPtr(targetWindowHandle)) {
        return PasteAbortCode.ForegroundChanged;
      }
      long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
      if (now >= deadlineUnixMs) {
        return PasteAbortCode.Expired;
      }
      if (modifierWait == null) {
        if (!modifierDown) break;
        modifierWait = Stopwatch.StartNew();
      }
      // A delayed poll can see all modifiers released after the wait expired.
      long remaining = MODIFIER_WAIT_MS - modifierWait.ElapsedMilliseconds;
      if (remaining <= 0) return PasteAbortCode.InputBlocked;
      if (!modifierDown) break;
      Thread.Sleep((int)Math.Min(MODIFIER_POLL_MS, Math.Min(remaining, deadlineUnixMs - now)));
    }
    uint sent = SendInput((uint)inputs.Length, inputs, inputSize);
    // No key was inserted, so nothing was pasted. A partial batch stays an
    // error, because some keys may have reached the window.
    if (sent == 0) {
      return PasteAbortCode.InputBlocked;
    }
    if (sent != inputs.Length) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    return 0;
  }
}

public sealed class ForegroundCapture {
  public long Handle;
  public string Reason;
}

// The snapshot helper never samples "whatever is foreground now". A background
// thread records every EVENT_SYSTEM_FOREGROUND, and each capture names the
// hotkey keydown by its KBDLLHOOKSTRUCT tick. Both use the GetTickCount clock,
// so the helper returns the window only when no foreground change happened at
// or after that keydown; otherwise it rejects and Eve uses the copy and History
// fallback.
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

public static class PasteHelperProgram {
  private struct PreparedPaste {
    public long Target;
    public uint Sequence;
    public long Deadline;
    public long ActivationDeadline;
    public long StopForeground;
  }

  public static int Main(string[] args) {
    Console.InputEncoding = new UTF8Encoding(false);
    Console.OutputEncoding = new UTF8Encoding(false);
    try {
      if (args.Length < 1) {
        Console.Error.WriteLine("Missing paste helper mode.");
        return 1;
      }
      switch (args[0]) {
        case "paste":
          return RunPasteLoop();
        case "snapshot":
          return RunSnapshotLoop();
        case "hotkey-session":
          return RunHotkeySessionMonitor();
        case "send-input":
          return RunSendInput(args);
        default:
          Console.Error.WriteLine("Unknown paste helper mode.");
          return 1;
      }
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.GetBaseException().Message);
      return 1;
    }
  }

  private const uint DEVICE_NOTIFY_CALLBACK = 2;
  private const uint PBT_APMSUSPEND = 0x04;
  private const uint PBT_APMRESUMESUSPEND = 0x07;
  private const uint PBT_APMRESUMEAUTOMATIC = 0x12;
  private const uint WM_CLOSE = 0x0010;
  private const uint WM_WTSSESSION_CHANGE = 0x02B1;
  private const uint WS_POPUP = 0x80000000;
  private const uint WS_EX_TOOLWINDOW = 0x00000080;
  private const uint WS_EX_NOACTIVATE = 0x08000000;
  private const int NOTIFY_FOR_THIS_SESSION = 0;
  private const int WTS_CONSOLE_CONNECT = 0x1;
  private const int WTS_CONSOLE_DISCONNECT = 0x2;
  private const int WTS_REMOTE_CONNECT = 0x3;
  private const int WTS_REMOTE_DISCONNECT = 0x4;
  private const int WTS_SESSION_LOCK = 0x7;
  private const int WTS_SESSION_UNLOCK = 0x8;

  [UnmanagedFunctionPointer(CallingConvention.Winapi)]
  private delegate uint PowerNotifyCallback(IntPtr context, uint type, IntPtr setting);

  [UnmanagedFunctionPointer(CallingConvention.Winapi)]
  private delegate IntPtr SessionWndProcDelegate(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  private struct PowerNotifySubscription {
    public PowerNotifyCallback Callback;
    public IntPtr Context;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WNDCLASSEX {
    public uint cbSize;
    public uint style;
    public SessionWndProcDelegate lpfnWndProc;
    public int cbClsExtra;
    public int cbWndExtra;
    public IntPtr hInstance;
    public IntPtr hIcon;
    public IntPtr hCursor;
    public IntPtr hbrBackground;
    public string lpszMenuName;
    public string lpszClassName;
    public IntPtr hIconSm;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct SESSION_MSG {
    public IntPtr hwnd;
    public uint message;
    public IntPtr wParam;
    public IntPtr lParam;
    public uint time;
    public int x;
    public int y;
    public uint lPrivate;
  }

  // Keep native callbacks rooted for the lifetime of the registration.
  private static readonly PowerNotifyCallback HotkeyPowerCallback = OnHotkeyPowerNotification;
  private static readonly SessionWndProcDelegate HotkeySessionWndProc = OnHotkeySessionMessage;
  private static readonly object HotkeyNotificationGate = new object();
  private static bool hotkeySessionReady;

  [DllImport("powrprof.dll")]
  private static extern uint PowerRegisterSuspendResumeNotification(uint flags, ref PowerNotifySubscription recipient, out IntPtr registration);
  [DllImport("powrprof.dll")]
  private static extern uint PowerUnregisterSuspendResumeNotification(IntPtr registration);
  [DllImport("wtsapi32.dll", SetLastError = true)]
  private static extern bool WTSRegisterSessionNotification(IntPtr hWnd, int dwFlags);
  [DllImport("wtsapi32.dll", SetLastError = true)]
  private static extern bool WTSUnRegisterSessionNotification(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern ushort RegisterClassEx(ref WNDCLASSEX lpwcx);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool UnregisterClass(string lpClassName, IntPtr hInstance);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateWindowEx(uint exStyle, string className, string windowName, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool DestroyWindow(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr DefWindowProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")]
  private static extern void PostQuitMessage(int nExitCode);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetMessage(out SESSION_MSG message, IntPtr hwnd, uint filterMin, uint filterMax);
  [DllImport("user32.dll")]
  private static extern bool TranslateMessage(ref SESSION_MSG message);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr DispatchMessage(ref SESSION_MSG message);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr GetModuleHandle(string lpModuleName);
  [DllImport("kernel32.dll")]
  private static extern ulong GetTickCount64();

  private static bool RegisterSessionNotification(IntPtr hWnd) {
    return WTSRegisterSessionNotification(hWnd, NOTIFY_FOR_THIS_SESSION);
  }

  private static void UnregisterSessionNotification(IntPtr hWnd) {
    WTSUnRegisterSessionNotification(hWnd);
  }

  private static uint RegisterPowerNotification(ref PowerNotifySubscription subscription, out IntPtr registration) {
    return PowerRegisterSuspendResumeNotification(DEVICE_NOTIFY_CALLBACK, ref subscription, out registration);
  }

  private static void UnregisterPowerNotification(IntPtr registration) {
    PowerUnregisterSuspendResumeNotification(registration);
  }

  private static void PublishHotkeySessionEvent(string name) {
    lock (HotkeyNotificationGate) {
      if (!hotkeySessionReady) return;
      ulong tick = GetTickCount64();
      Console.WriteLine(name + " " + tick.ToString(CultureInfo.InvariantCulture));
    }
  }

  private static uint OnHotkeyPowerNotification(IntPtr context, uint type, IntPtr setting) {
    if (type == PBT_APMSUSPEND) PublishHotkeySessionEvent("suspend");
    if (type == PBT_APMRESUMEAUTOMATIC || type == PBT_APMRESUMESUSPEND) PublishHotkeySessionEvent("resume");
    return 0;
  }

  private static IntPtr OnHotkeySessionMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam) {
    if (msg == WM_WTSSESSION_CHANGE) {
      switch (wParam.ToInt32()) {
        case WTS_SESSION_LOCK:
          PublishHotkeySessionEvent("lock");
          break;
        case WTS_SESSION_UNLOCK:
          PublishHotkeySessionEvent("unlock");
          break;
        case WTS_CONSOLE_CONNECT:
        case WTS_REMOTE_CONNECT:
          PublishHotkeySessionEvent("connect");
          break;
        case WTS_CONSOLE_DISCONNECT:
        case WTS_REMOTE_DISCONNECT:
          PublishHotkeySessionEvent("disconnect");
          break;
      }
      return IntPtr.Zero;
    }
    if (msg == WM_CLOSE) {
      PostQuitMessage(0);
      return IntPtr.Zero;
    }
    return DefWindowProc(hWnd, msg, wParam, lParam);
  }

  private static int RunHotkeySessionMonitor() {
    ManualResetEvent started = new ManualResetEvent(false);
    IntPtr sessionWindow = IntPtr.Zero;
    Exception startupError = null;
    int stopping = 0;
    string className = "EveHotkeySessionWindow_" + Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture);

    Thread messageThread = new Thread(delegate() {
      IntPtr hInstance = GetModuleHandle(null);
      bool classRegistered = false;
      bool wtsRegistered = false;
      bool ready = false;
      IntPtr hwnd = IntPtr.Zero;
      IntPtr powerRegistration = IntPtr.Zero;
      try {
        WNDCLASSEX wc = new WNDCLASSEX();
        wc.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
        wc.lpfnWndProc = HotkeySessionWndProc;
        wc.hInstance = hInstance;
        wc.lpszClassName = className;
        if (RegisterClassEx(ref wc) == 0) {
          throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        classRegistered = true;

        hwnd = CreateWindowEx(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, className, "", WS_POPUP,
          0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, hInstance, IntPtr.Zero);
        if (hwnd == IntPtr.Zero) {
          throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        if (!RegisterSessionNotification(hwnd)) {
          int wtsError = Marshal.GetLastWin32Error();
          throw wtsError != 0 ? (Exception)new Win32Exception(wtsError)
            : new InvalidOperationException("WTSRegisterSessionNotification failed.");
        }
        wtsRegistered = true;

        PowerNotifySubscription subscription = new PowerNotifySubscription { Callback = HotkeyPowerCallback };
        uint status = RegisterPowerNotification(ref subscription, out powerRegistration);
        if (status != 0) throw new Win32Exception(unchecked((int)status));

        sessionWindow = hwnd;
        lock (HotkeyNotificationGate) {
          Console.WriteLine("ready");
          hotkeySessionReady = true;
        }
        ready = true;
        started.Set();

        SESSION_MSG message;
        while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) {
          TranslateMessage(ref message);
          DispatchMessage(ref message);
        }
      } catch (Exception ex) {
        if (!ready) {
          startupError = ex;
          started.Set();
        }
      } finally {
        lock (HotkeyNotificationGate) { hotkeySessionReady = false; }
        if (powerRegistration != IntPtr.Zero) UnregisterPowerNotification(powerRegistration);
        if (wtsRegistered) UnregisterSessionNotification(hwnd);
        if (hwnd != IntPtr.Zero) DestroyWindow(hwnd);
        if (classRegistered) UnregisterClass(className, hInstance);
      }
      if (ready && Volatile.Read(ref stopping) == 0) Environment.Exit(3);
    });
    messageThread.IsBackground = true;
    messageThread.Start();

    if (!started.WaitOne(5000)) {
      throw new TimeoutException("Hotkey session monitor startup timed out.");
    }
    if (startupError != null) {
      messageThread.Join(1000);
      throw startupError;
    }

    try {
      // The parent keeps stdin open for the lifetime of the keyboard hook.
      while (Console.ReadLine() != null) {}
    } finally {
      Interlocked.Exchange(ref stopping, 1);
      if (sessionWindow != IntPtr.Zero) PostMessage(sessionWindow, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
      messageThread.Join(2000);
    }
    return 0;
  }

  private static int RunSendInput(string[] args) {
    if (args.Length != 6) {
      Console.Error.WriteLine("Invalid send-input arguments.");
      return 1;
    }
    long targetWindowHandle = long.Parse(args[1], CultureInfo.InvariantCulture);
    uint clipboardSequence = uint.Parse(args[2], CultureInfo.InvariantCulture);
    long deadlineUnixMs = long.Parse(args[3], CultureInfo.InvariantCulture);
    long activationDeadlineUnixMs = long.Parse(args[4], CultureInfo.InvariantCulture);
    long stopForegroundHandle = long.Parse(args[5], CultureInfo.InvariantCulture);
    if (targetWindowHandle <= 0) throw new ArgumentException("Invalid paste target window handle.");
    return NativePaste.Paste(targetWindowHandle, clipboardSequence, deadlineUnixMs, activationDeadlineUnixMs, stopForegroundHandle);
  }

  private static int RunPasteLoop() {
    JavaScriptSerializer serializer = new JavaScriptSerializer();
    // Run the sequence reply path once before Ready so the first request is warm.
    try {
      Dictionary<string, object> warm = serializer.DeserializeObject("{\"id\":0,\"type\":\"sequence\"}") as Dictionary<string, object>;
      if (warm != null) {
        Dictionary<string, object> warmReply = new Dictionary<string, object>();
        warmReply["id"] = GetLong(warm, "id");
        warmReply["type"] = GetString(warm, "type");
        warmReply["sequence"] = NativePaste.GetClipboardSequenceNumber();
        serializer.Serialize(warmReply);
      }
    } catch {}

    Dictionary<long, PreparedPaste> prepared = new Dictionary<long, PreparedPaste>();
    string line;
    while ((line = Console.ReadLine()) != null) {
      Dictionary<string, object> request = serializer.DeserializeObject(line) as Dictionary<string, object>;
      if (request == null) throw new InvalidOperationException("Invalid paste helper request.");
      long id = GetLong(request, "id");
      string type = GetString(request, "type");
      if (type == "discard") {
        prepared.Remove(id);
        continue;
      }
      Dictionary<string, object> reply = new Dictionary<string, object>();
      reply["id"] = id;
      reply["type"] = type;
      switch (type) {
        case "ready":
          break;
        case "sequence":
          reply["sequence"] = NativePaste.GetClipboardSequenceNumber();
          break;
        case "formats":
          reply["formats"] = NativePaste.CountFormats();
          break;
        case "paste": {
          long target = GetLong(request, "targetWindowHandle");
          if (target <= 0) throw new ArgumentException("Invalid paste target window handle.");
          PreparedPaste entry = new PreparedPaste();
          entry.Target = target;
          entry.Sequence = GetUInt32(request, "clipboardSequence");
          entry.Deadline = GetLong(request, "deadlineUnixMs");
          entry.ActivationDeadline = GetLong(request, "activationDeadlineUnixMs");
          entry.StopForeground = GetLong(request, "stopForegroundHandle");
          prepared[id] = entry;
          reply["type"] = "prepared";
          break;
        }
        case "commit": {
          PreparedPaste paste;
          if (!prepared.TryGetValue(id, out paste)) throw new InvalidOperationException("Paste was not prepared.");
          prepared.Remove(id);
          try {
            int code = NativePaste.Paste(paste.Target, paste.Sequence, paste.Deadline, paste.ActivationDeadline, paste.StopForeground);
            if (code == 0) {
              reply["type"] = "pasted";
            } else {
              reply["type"] = "aborted";
              reply["code"] = code;
            }
          } catch (Exception ex) {
            reply["type"] = "failed";
            reply["error"] = ex.GetBaseException().Message;
          }
          break;
        }
        default:
          throw new InvalidOperationException("Unknown paste helper request.");
      }
      Console.WriteLine(serializer.Serialize(reply));
    }
    return 0;
  }

  private static string GetSnapshotReply(JavaScriptSerializer serializer, string line) {
    Dictionary<string, object> request = serializer.DeserializeObject(line) as Dictionary<string, object>;
    if (request == null) throw new InvalidOperationException("Invalid foreground snapshot request.");
    long id = GetLong(request, "id");
    string type = GetString(request, "type");
    Dictionary<string, object> reply = new Dictionary<string, object>();
    reply["id"] = id;
    reply["type"] = type;
    switch (type) {
      case "ready":
        break;
      case "current":
        reply["handle"] = ForegroundTracker.Current();
        break;
      case "foreground": {
        long deadlineUnixMs = GetLong(request, "deadlineUnixMs");
        long remaining = deadlineUnixMs - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (remaining <= 0) {
          reply["type"] = "expired";
        } else {
          int waitMs = remaining > int.MaxValue ? int.MaxValue : (int)remaining;
          ForegroundCapture capture = ForegroundTracker.Capture(GetUInt32(request, "keydownTick"), waitMs);
          if (capture.Reason != null) {
            reply["type"] = "rejected";
            reply["reason"] = capture.Reason;
          } else if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= deadlineUnixMs) {
            reply["type"] = "expired";
          } else {
            reply["handle"] = capture.Handle;
          }
        }
        break;
      }
      default:
        throw new InvalidOperationException("Unknown foreground snapshot request.");
    }
    return serializer.Serialize(reply);
  }

  private static int RunSnapshotLoop() {
    // Ready means the foreground hook is installed, so later keydowns can be judged.
    try {
      if (!ForegroundTracker.Start(2000)) throw new InvalidOperationException("Foreground tracker unavailable.");
    } catch (Exception ex) {
      if (ex.GetBaseException() is TimeoutException) {
        Console.Error.WriteLine("EVE_HELPER_TRACKER_START_TIMEOUT");
      } else {
        Console.Error.WriteLine("EVE_HELPER_TRACKER_START_FAILED");
      }
      return 1;
    }

    JavaScriptSerializer serializer = new JavaScriptSerializer();
    // Run one capture through the request path before Ready so the first hotkey is
    // warm. Tick 0 names no recent keydown, and the reply is discarded either way.
    try {
      long deadline = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 250;
      GetSnapshotReply(serializer, "{\"id\":0,\"type\":\"foreground\",\"keydownTick\":0,\"deadlineUnixMs\":" + deadline.ToString(CultureInfo.InvariantCulture) + "}");
    } catch {}

    string line;
    while ((line = Console.ReadLine()) != null) {
      Console.WriteLine(GetSnapshotReply(serializer, line));
    }
    return 0;
  }

  private static string GetString(Dictionary<string, object> dict, string key) {
    object value;
    return dict.TryGetValue(key, out value) && value != null ? Convert.ToString(value, CultureInfo.InvariantCulture) : null;
  }

  private static long GetLong(Dictionary<string, object> dict, string key) {
    object value;
    return dict.TryGetValue(key, out value) && value != null ? Convert.ToInt64(value, CultureInfo.InvariantCulture) : 0L;
  }

  private static uint GetUInt32(Dictionary<string, object> dict, string key) {
    object value;
    return dict.TryGetValue(key, out value) && value != null ? Convert.ToUInt32(value, CultureInfo.InvariantCulture) : 0U;
  }
}
