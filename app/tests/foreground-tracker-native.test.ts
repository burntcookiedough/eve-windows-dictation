import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPasteHelper, PASTE_HELPER_SOURCE } from '../scripts/paste-helper-build.js';

// These tests compile the shipped C# with csc.exe. They install at most a
// passive foreground hook and never change focus, send input or touch the clipboard.
const windows = process.platform === 'win32';

let tempDir = '';
let shippedExe = '';
let compileCounter = 0;

function compileCustomExe(source: string, extraCs?: string, mainType?: string): string {
  const id = ++compileCounter;
  const csPath = join(tempDir, `tracker-${id}.cs`);
  const exePath = join(tempDir, `tracker-${id}.exe`);
  writeFileSync(csPath, source, 'utf8');
  const extraSources: string[] = [];
  if (extraCs) {
    const extraPath = join(tempDir, `tracker-runner-${id}.cs`);
    writeFileSync(extraPath, extraCs, 'utf8');
    extraSources.push(extraPath);
  }
  buildPasteHelper({
    sourcePath: csPath,
    extraSources,
    mainType,
    outputPath: exePath,
    force: true,
  });
  return exePath;
}

beforeAll(() => {
  if (!windows) return;
  tempDir = mkdtempSync(join(tmpdir(), 'eve-tracker-native-'));
  shippedExe = buildPasteHelper()!;
});

afterAll(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

test.skipIf(!windows)('the foreground tracker proves the keydown window or rejects the capture', () => {
  const runner = `
using System;
using System.Collections.Generic;
using System.Web.Script.Serialization;

public static class TrackerJudgeRunner {
  public static int Main() {
    Dictionary<string, object> result = new Dictionary<string, object>();
    result["expandSimple"] = ForegroundTracker.ExpandTick(1000u, 5000UL);
    result["expandAcrossWrap"] = ForegroundTracker.ExpandTick(4294967290u, 4294967306UL);
    result["expandFuture"] = ForegroundTracker.ExpandTick(6000u, 5000UL);
    result["eventOnTime"] = ForegroundTracker.EventTime(4990u, 5000UL);
    result["eventFromFuture"] = ForegroundTracker.EventTime(6000u, 5000UL);
    result["eventImplausiblyOld"] = ForegroundTracker.EventTime(1000u, 5000UL);
    result["accepted"] = ForegroundTracker.Judge(10000UL, 10010UL, 9000UL, 9999UL, 5L, 5L);
    result["changedSameTick"] = ForegroundTracker.Judge(10000UL, 10010UL, 9000UL, 10000UL, 5L, 5L);
    result["changedAfterKeydown"] = ForegroundTracker.Judge(10000UL, 10010UL, 9000UL, 10005UL, 5L, 5L);
    result["movedDuringSample"] = ForegroundTracker.Judge(10000UL, 10010UL, 9000UL, 9000UL, 5L, 6L);
    result["hookAfterKeydown"] = ForegroundTracker.Judge(10000UL, 10010UL, 10000UL, 0UL, 5L, 5L);
    result["hookMissing"] = ForegroundTracker.Judge(10000UL, 10010UL, 0UL, 0UL, 5L, 5L);
    result["staleKeydown"] = ForegroundTracker.Judge(10000UL, 12001UL, 9000UL, 0UL, 5L, 5L);
    result["futureKeydown"] = ForegroundTracker.Judge(10011UL, 10010UL, 9000UL, 0UL, 5L, 5L);
    Console.WriteLine(new JavaScriptSerializer().Serialize(result));
    return 0;
  }
}
`;
  const exe = compileCustomExe(readFileSync(PASTE_HELPER_SOURCE, 'utf8'), runner, 'TrackerJudgeRunner');
  const run = Bun.spawnSync([exe], { windowsHide: true });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  expect(JSON.parse(run.stdout.toString().trim())).toEqual({
    expandSimple: 1000,
    expandAcrossWrap: 4294967290,
    expandFuture: 0,
    eventOnTime: 4990,
    eventFromFuture: 5000,
    eventImplausiblyOld: 5000,
    accepted: null,
    changedSameTick: 'focus_changed',
    changedAfterKeydown: 'focus_changed',
    movedDuringSample: 'focus_changed',
    hookAfterKeydown: 'tracker_unready',
    hookMissing: 'tracker_unready',
    staleKeydown: 'keydown_unverified',
    futureKeydown: 'keydown_unverified',
  });
});

test.skipIf(!windows)('the shipped snapshot helper answers keydown-bound requests', async () => {
  const { dlopen, FFIType } = await import('bun:ffi');
  const kernel32 = dlopen('kernel32.dll', { GetTickCount64: { args: [], returns: FFIType.u64 } });
  const tick = () => Number(BigInt(kernel32.symbols.GetTickCount64()) % 0x1_0000_0000n);
  const child = Bun.spawn([shippedExe, 'snapshot'], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
  });
  const reader = child.stdout.getReader();
  let buffered = '';
  const ask = async (request: Record<string, unknown>) => {
    child.stdin.write(JSON.stringify(request) + '\n');
    await child.stdin.flush();
    while (!buffered.includes('\n')) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Snapshot helper exited');
      buffered += new TextDecoder().decode(value);
    }
    const newline = buffered.indexOf('\n');
    const line = buffered.slice(0, newline);
    buffered = buffered.slice(newline + 1);
    return JSON.parse(line) as Record<string, unknown>;
  };
  try {
    expect(await ask({ id: 1, type: 'ready' })).toEqual({ id: 1, type: 'ready' });
    await Bun.sleep(40);
    const keydown = tick();
    const sample = await ask({ id: 2, type: 'foreground', keydownTick: keydown, deadlineUnixMs: Date.now() + 2000 });
    expect(sample).toMatchObject({ id: 2, type: 'foreground', handle: expect.any(Number) });
    const staleKeydown = (tick() + 0x1_0000_0000 - 5000) % 0x1_0000_0000;
    expect(await ask({ id: 3, type: 'foreground', keydownTick: staleKeydown, deadlineUnixMs: Date.now() + 2000 }))
      .toEqual({ id: 3, type: 'rejected', reason: 'keydown_unverified' });
    // .NET Framework's UtcNow advances in ~16 ms steps, so use a clearly past deadline.
    expect(await ask({ id: 4, type: 'foreground', keydownTick: tick(), deadlineUnixMs: Date.now() - 1000 }))
      .toEqual({ id: 4, type: 'expired' });
    // The stop-time sample reports the current window without judging a keydown.
    expect(await ask({ id: 5, type: 'current' })).toEqual({ id: 5, type: 'current', handle: expect.any(Number) });
    child.stdin.end();
    expect(await child.exited).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    kernel32.close();
  }
});

for (const [scenario, objectId, childId, thread] of [
  ['another thread', 'objectId', 'childId', 'hookThreadId ^ 1u'],
  ['a different object ID', 'objectId ^ 2', 'childId', 'hookThreadId'],
  ['a different child ID', 'objectId', 'childId ^ 2', 'hookThreadId'],
] as const) {
  test.skipIf(!windows)(`a marker with ${scenario} cannot complete the foreground barrier`, () => {
    const source = readFileSync(PASTE_HELPER_SOURCE, 'utf8').replace(
      'NotifyWinEvent(EVENT_TRACKER_SYNC, window, objectId, childId);',
      `OnEvent(IntPtr.Zero, EVENT_TRACKER_SYNC, window, ${objectId}, ${childId}, ${thread}, 0);`,
    );
    const runner = `
using System;
using System.Threading;
using System.Web.Script.Serialization;

public static class MarkerTestRunner {
  public static int Main() {
    if (!ForegroundTracker.Start(5000)) throw new InvalidOperationException("Foreground tracker unavailable.");
    Thread.Sleep(50);
    uint keydown = unchecked((uint)Environment.TickCount);
    ForegroundCapture capture = ForegroundTracker.Capture(keydown, 200);
    Console.WriteLine(new JavaScriptSerializer().Serialize(capture));
    return 0;
  }
}
`;
    const exe = compileCustomExe(source, runner, 'MarkerTestRunner');
    const result = Bun.spawnSync([exe], { windowsHide: true });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString().trim())).toEqual({ Handle: 0, Reason: 'tracker_unavailable' });
  });
}

// A test-only thread message lets the hook pause after GetMessage returns.
const ORDERING_PROBE = `
public static class OrderingProbe {
  private const uint PauseMessage = 0x80EF;
  private static readonly ManualResetEvent Paused = new ManualResetEvent(false);
  private static readonly ManualResetEvent Release = new ManualResetEvent(false);
  private static readonly ManualResetEvent Finished = new ManualResetEvent(false);
  private static bool appThreadMessageReturned;
  [DllImport("kernel32.dll")] private static extern ulong GetTickCount64();
  [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint thread, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] private static extern void NotifyWinEvent(uint eventType, IntPtr hwnd, int idObject, int idChild);

  public static uint Now() { return (uint)GetTickCount64(); }

  public static void Stall(uint thread) {
    if (!PostThreadMessage(thread, PauseMessage, IntPtr.Zero, IntPtr.Zero) || !Paused.WaitOne(5000)) {
      throw new InvalidOperationException("Hook did not pause between message reads.");
    }
  }

  public static bool PauseBetweenReads(IntPtr hwnd, uint message) {
    if (hwnd != IntPtr.Zero) return false;
    if (message != PauseMessage) {
      // Let the pump dispatch window messages. If it returns an app-defined
      // thread message, hold the next read until Capture has judged its result.
      if (message >= 0x8000 && message < 0xC000 && Release.WaitOne(0)) appThreadMessageReturned = true;
      return false;
    }
    Paused.Set();
    if (!Release.WaitOne(15000)) Paused.Reset();
    return true;
  }

  public static bool BeforeGetMessage() {
    if (appThreadMessageReturned) Finished.WaitOne(15000);
    return true;
  }

  public static void MarkerQueued() {
    if (!Paused.WaitOne(0)) throw new InvalidOperationException("Hook was released before the marker was queued.");
    Release.Set();
  }

  public static void CaptureFinished() { Finished.Set(); }

  // A foreground notification that changes no focus. The tracker cannot tell it
  // apart from a real switch, which is what this test needs.
  public static void RaiseForeground(long hwnd) { NotifyWinEvent(3, new IntPtr(hwnd), 0, 0); }
}
`;

function compileOrderingProbeExe(runnerBody: string): string {
  // The clipboard owner has a message loop too, so patch only the tracker's.
  const [before, tracker] = readFileSync(PASTE_HELPER_SOURCE, 'utf8')
    .replace(/\r\n/g, '\n')
    .split('public static class ForegroundTracker {');
  const probedTracker = tracker!.replace('    while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) {', `
    while (OrderingProbe.BeforeGetMessage() && GetMessage(out message, IntPtr.Zero, 0, 0) > 0) {
      if (OrderingProbe.PauseBetweenReads(message.hwnd, message.message)) continue;`);
  const source = `${before}public static class ForegroundTracker {${probedTracker}`
    .replace('    ulong installed;', '    OrderingProbe.MarkerQueued();\n    ulong installed;')
    .replace('public static class PasteHelperProgram {', `${ORDERING_PROBE}\n\npublic static class PasteHelperProgram {`);
  expect(source).toContain('OrderingProbe.BeforeGetMessage()');
  expect(source).toContain('OrderingProbe.MarkerQueued()');
  const runner = `
using System;
using System.Threading;
using System.Web.Script.Serialization;

public static class OrderingTestRunner {
  public static int Main() {
    if (!ForegroundTracker.Start(5000)) throw new InvalidOperationException("Foreground tracker unavailable.");
    long window = ForegroundTracker.TrackerWindow;
    Thread.Sleep(50);
    OrderingProbe.Stall(ForegroundTracker.HookThreadId);
    ${runnerBody}
    ForegroundCapture capture;
    try {
      capture = ForegroundTracker.Capture(keydown, 5000);
    } finally {
      OrderingProbe.CaptureFinished();
    }
    Console.WriteLine(new JavaScriptSerializer().Serialize(capture));
    return 0;
  }
}
`;
  return compileCustomExe(source, runner, 'OrderingTestRunner');
}

test.skipIf(!windows)('a foreground change queued in-process precedes the capture marker', () => {
  const exe = compileOrderingProbeExe(`
    uint keydown = OrderingProbe.Now();
    OrderingProbe.RaiseForeground(window);
  `);
  const result = Bun.spawnSync([exe], { windowsHide: true });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString().trim())).toEqual({ Handle: 0, Reason: 'focus_changed' });
});

test.skipIf(!windows)('a foreground change queued cross-process precedes the capture marker', async () => {
  const { dlopen, FFIType } = await import('bun:ffi');
  const user32 = dlopen('user32.dll', {
    NotifyWinEvent: { args: [FFIType.u32, FFIType.i64, FFIType.i32, FFIType.i32], returns: FFIType.void },
  });
  const kernel32 = dlopen('kernel32.dll', { GetTickCount64: { args: [], returns: FFIType.u64 } });
  const exe = compileOrderingProbeExe(`
    Console.WriteLine("raise " + window);
    uint keydown = uint.Parse(Console.ReadLine());
  `);
  const child = Bun.spawn([exe], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true });
  const watchdog = setTimeout(() => child.kill(), 45_000);
  const reader = child.stdout.getReader();
  let buffered = '';
  const nextLine = async () => {
    while (!buffered.includes('\n')) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`Ordering probe exited: ${await new Response(child.stderr).text()}`);
      buffered += new TextDecoder().decode(value);
    }
    const newline = buffered.indexOf('\n');
    const line = buffered.slice(0, newline).trim();
    buffered = buffered.slice(newline + 1);
    return line;
  };
  try {
    const raise = await nextLine();
    expect(raise).toMatch(/^raise \d+$/);
    const keydown = BigInt(kernel32.symbols.GetTickCount64()) % 0x1_0000_0000n;
    user32.symbols.NotifyWinEvent(3, BigInt(raise.slice(6)), 0, 0);
    child.stdin.write(`${keydown}\n`);
    await child.stdin.flush();
    const result = JSON.parse(await nextLine()) as Record<string, unknown>;
    expect(await child.exited).toBe(0);
    expect(result).toEqual({ Handle: 0, Reason: 'focus_changed' });
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null) child.kill();
    await child.exited;
    kernel32.close();
    user32.close();
  }
});

test.skipIf(!windows)('the snapshot helper runs one capture before Ready, so the first hotkey is warm', () => {
  // Report each capture barrier while keeping the real passive hook.
  const declaration = '  [DllImport("user32.dll")]\n  private static extern void NotifyWinEvent(uint eventType, IntPtr hwnd, int idObject, int idChild);';
  const raw = readFileSync(PASTE_HELPER_SOURCE, 'utf8').replace(/\r\n/g, '\n');
  expect(raw).toContain(declaration);
  const source = raw.replace(declaration, `  [DllImport("user32.dll", EntryPoint = "NotifyWinEvent")]
  private static extern void NotifyWinEventNative(uint eventType, IntPtr hwnd, int idObject, int idChild);
  private static void NotifyWinEvent(uint eventType, IntPtr hwnd, int idObject, int idChild) {
    Console.Error.WriteLine("EVE_TEST_CAPTURE");
    NotifyWinEventNative(eventType, hwnd, idObject, idChild);
  }`);
  const exe = compileCustomExe(source);
  const result = Bun.spawnSync([exe, 'snapshot'], {
    stdin: Buffer.from('{"id":1,"type":"ready"}\n'), windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString().trim())).toEqual({ id: 1, type: 'ready' });
  expect(result.stderr.toString().match(/EVE_TEST_CAPTURE/g)?.length).toBe(1);
});
