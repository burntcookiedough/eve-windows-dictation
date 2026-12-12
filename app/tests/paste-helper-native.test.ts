import { afterAll, beforeAll, expect, onTestFinished, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildPasteHelper, CSC_COMPILE_FLAGS, PASTE_HELPER_SOURCE } from '../scripts/paste-helper-build.js';
import { PasteAbortCode } from '../src/main/services/paste-helper.js';

// Simulated Win32 state. No clipboard, process or keystroke reaches Windows.
const NATIVE_STATE = `
  public static bool TargetExists = true;
  public static bool CanActivate = true;
  public static bool Iconic = false;
  public static long ForegroundAfterRestore = 0;
  public static uint SequenceNow = 77;
  public static int FormatCount = 1;
  public static int CountError = 0;
  public static IntPtr Foreground = new IntPtr(12345);
  public static int InputsAccepted = -1;
  public static int ModifierKey = 0;
  public static short ModifierState = 0;
  public static int ModifierReads = 0;
  public static int ModifierReadsBeforeRelease = int.MaxValue;
  public static int ModifierPollDelayMs = 0;
  public static long ForegroundAfterModifierWait = 0;
  public static uint SequenceAfterModifierWait = 0;
  public static uint KeysSent = 0;
  public static uint Restores = 0;
  public static uint Activations = 0;
  public const uint TargetProcess = 0xFFFFFFFC;
  public static bool TargetReadable = true;
  public static bool OwnReadable = true;
  public static int TargetIntegrity = 0x2000;
  public static int OwnIntegrity = 0x2000;
  // The simulated clipboard. EVE_STUB_* variables script what other apps do.
  public static IntPtr ClipboardOwnerWindow = IntPtr.Zero;
  public static string ClipboardText = null;
  public static List<uint> Formats = new List<uint>();
  public static int Opens = 0;
  public static int Closes = 0;
  public static int Delivered = 0;
  public static readonly System.Collections.Concurrent.BlockingCollection<uint> Messages = new System.Collections.Concurrent.BlockingCollection<uint>();
  public static int Knob(string name) {
    string value = Environment.GetEnvironmentVariable("EVE_STUB_" + name);
    return value == null ? 0 : int.Parse(value);
  }
  public static void Call(string name) {
    if (Knob("TRACE") != 0) Console.Error.WriteLine("CALL " + name);
  }`;

// Win32 imports replaced by the state above. GetTokenInformation writes a
// TOKEN_MANDATORY_LABEL whose SID (S-1-16-RID) follows it in the same buffer.
const NATIVE_API: Record<string, string> = {
  SendInput: 'uint accepted = InputsAccepted < 0 ? nInputs : (uint)InputsAccepted; KeysSent += accepted; return accepted;',
  GetAsyncKeyState: `if (vKey != ModifierKey) return 0;
    if (++ModifierReads > 1) {
      if (ModifierReads == 2 && ModifierPollDelayMs > 0) Thread.Sleep(ModifierPollDelayMs);
      if (ForegroundAfterModifierWait != 0) Foreground = new IntPtr(ForegroundAfterModifierWait);
      if (SequenceAfterModifierWait != 0) SequenceNow = SequenceAfterModifierWait;
    }
    return ModifierReads <= ModifierReadsBeforeRelease ? ModifierState : (short)0;`,
  SetForegroundWindow: 'Activations++; if (CanActivate) Foreground = hWnd; return CanActivate;',
  IsWindow: 'return TargetExists;',
  ShowWindow: 'Restores++; if (ForegroundAfterRestore != 0) Foreground = new IntPtr(ForegroundAfterRestore); return true;',
  GetForegroundWindow: 'return Foreground;',
  IsIconic: 'return Iconic;',
  GetClipboardSequenceNumber: 'Call("Seq"); return SequenceNow;',
  CountClipboardFormats: 'return FormatCount;',
  SetLastError: '',
  GetWindowThreadProcessId: 'processId = TargetProcess; return 1;',
  OpenProcess: 'return (processId == TargetProcess ? TargetReadable : OwnReadable) ? new IntPtr((long)processId) : IntPtr.Zero;',
  OpenProcessToken: 'token = process; return true;',
  GetTokenInformation: `returnLength = 32;
    if (info == IntPtr.Zero || length < 32) return false;
    Marshal.WriteIntPtr(info, IntPtr.Add(info, 16));
    for (int i = 16; i < 24; i++) Marshal.WriteByte(info, i, 0);
    Marshal.WriteByte(info, 16, 1); Marshal.WriteByte(info, 17, 1); Marshal.WriteByte(info, 23, 16);
    Marshal.WriteInt32(info, 24, token.ToInt64() == TargetProcess ? TargetIntegrity : OwnIntegrity);
    return true;`,
  CloseHandle: 'return true;',
  CreateWindowEx: 'Call("Window"); return Knob("NoWindow") != 0 ? IntPtr.Zero : new IntPtr(555);',
  PostMessage: 'Messages.Add(message); return true;',
  GetMessage: `message = new MSG(); message.message = Messages.Take();
    if (++Delivered == 1 && Knob("OwnerDelayMs") > 0) Thread.Sleep(Knob("OwnerDelayMs"));
    return 1;`,
  PeekMessage: 'message = new MSG(); Call("Peek"); return false;',
  DispatchMessage: 'return IntPtr.Zero;',
  OpenClipboard: `if (++Opens <= Knob("BusyOpens") || (Knob("BusyAfterClose") != 0 && Closes > 0)) { Call("OpenBusy"); return false; }
    if (Knob("OpenDelayMs") > 0) Thread.Sleep(Knob("OpenDelayMs"));
    if (Knob("CopyOnOpen") != 0) SequenceNow++;
    Call("Open"); return true;`,
  // Delayed rendering can change the owner while retaining the sequence.
  CloseClipboard: `Call("Close"); Closes++;
    if (Closes == Knob("ForeignOwnerAtClose")) { ClipboardOwnerWindow = new IntPtr(999); SequenceNow++; }
    if (Closes == Knob("DelayedOwnerAtClose")) ClipboardOwnerWindow = new IntPtr(999);
    if (Closes == Knob("NullOwnerAtClose")) ClipboardOwnerWindow = IntPtr.Zero;
    if (Closes == Knob("ExtraFormatAtClose")) { Formats.Add(49500); FormatCount++; SequenceNow++; }
    if (Closes == Knob("NewTextAtClose")) { ClipboardText = "Another app's text"; SequenceNow++; }
    if (Closes == Knob("SeqAtClose")) SequenceNow++;
    return true;`,
  EmptyClipboard: `Call("Empty"); if (Knob("EmptyFails") != 0) return false;
    Formats.Clear(); FormatCount = 0; ClipboardText = null; ClipboardOwnerWindow = new IntPtr(555); SequenceNow++; return true;`,
  SetClipboardData: `Call("Set"); if (Knob("SetFails") != 0) return IntPtr.Zero;
    ClipboardText = Marshal.PtrToStringUni(memory); Formats.Add(format); FormatCount = Formats.Count; SequenceNow++; return memory;`,
  GetClipboardData: 'Call("GetData"); return Marshal.StringToHGlobalUni(ClipboardText);',
  GetClipboardOwner: 'Call("Owner"); return ClipboardOwnerWindow;',
  EnumClipboardFormats: `if (format == 0) Call("Enum");
    int next = format == 0 ? 0 : Formats.IndexOf(format) + 1;
    return next < Formats.Count ? Formats[next] : 0u;`,
  GlobalAlloc: 'Call("Alloc:" + bytes.ToUInt64()); return Marshal.AllocHGlobal((int)bytes.ToUInt64());',
  GlobalLock: 'return Knob("LockFails") != 0 ? IntPtr.Zero : memory;',
  GlobalUnlock: 'return true;',
  GlobalFree: 'Call("Free"); return IntPtr.Zero;',
};

const TEST_RUNNER_CS = `
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;

public static class NativePasteTestRunner {
  public static int Main(string[] args) {
    JavaScriptSerializer serializer = new JavaScriptSerializer();
    Dictionary<string, object> spec = serializer.DeserializeObject(Console.In.ReadToEnd()) as Dictionary<string, object>;
    if (spec == null) return 1;
    Apply(spec);
    string op = Convert.ToString(spec["op"]);
    if (op == "paste") {
      long target = Convert.ToInt64(spec["target"], CultureInfo.InvariantCulture);
      uint seq = Convert.ToUInt32(spec["sequence"], CultureInfo.InvariantCulture);
      long deadline = Convert.ToInt64(spec["deadline"], CultureInfo.InvariantCulture);
      long activationDeadline = Convert.ToInt64(spec["activationDeadline"], CultureInfo.InvariantCulture);
      long stopForeground = Convert.ToInt64(spec["stopForeground"], CultureInfo.InvariantCulture);
      int code = NativePaste.Paste(target, seq, deadline, activationDeadline, stopForeground);
      Console.WriteLine(string.Format(CultureInfo.InvariantCulture, "{0} {1} {2} {3}",
        code, NativePaste.KeysSent, NativePaste.Restores, NativePaste.Activations));
      return 0;
    }
    if (op == "formats") {
      Console.WriteLine(NativePaste.CountFormats().ToString(CultureInfo.InvariantCulture));
      return 0;
    }
    if (op == "meta") {
      Console.WriteLine(string.Format(CultureInfo.InvariantCulture, "{0} {1} {2} {3} {4} {5} {6} {7}",
        Marshal.SizeOf(typeof(NativePaste.INPUT)),
        IntPtr.Size,
        PasteAbortCode.ClipboardChanged,
        PasteAbortCode.ForegroundChanged,
        PasteAbortCode.Expired,
        PasteAbortCode.TargetElevated,
        PasteAbortCode.InputBlocked,
        PasteAbortCode.TargetUnverified));
      return 0;
    }
    return 1;
  }

  private static void Apply(Dictionary<string, object> spec) {
    object v;
    if (spec.TryGetValue("targetExists", out v)) NativePaste.TargetExists = Convert.ToBoolean(v);
    if (spec.TryGetValue("iconic", out v)) NativePaste.Iconic = Convert.ToBoolean(v);
    if (spec.TryGetValue("foregroundAfterRestore", out v)) NativePaste.ForegroundAfterRestore = Convert.ToInt64(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("sequenceNow", out v)) NativePaste.SequenceNow = Convert.ToUInt32(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("formatCount", out v)) NativePaste.FormatCount = Convert.ToInt32(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("countError", out v)) NativePaste.CountError = Convert.ToInt32(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("foreground", out v)) NativePaste.Foreground = new IntPtr(Convert.ToInt64(v, CultureInfo.InvariantCulture));
    if (spec.TryGetValue("inputsAccepted", out v)) NativePaste.InputsAccepted = Convert.ToInt32(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("modifierKey", out v)) NativePaste.ModifierKey = Convert.ToInt32(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("modifierState", out v)) NativePaste.ModifierState = Convert.ToInt16(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("modifierReadsBeforeRelease", out v)) NativePaste.ModifierReadsBeforeRelease = Convert.ToInt32(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("modifierPollDelayMs", out v)) NativePaste.ModifierPollDelayMs = Convert.ToInt32(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("foregroundAfterModifierWait", out v)) NativePaste.ForegroundAfterModifierWait = Convert.ToInt64(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("sequenceAfterModifierWait", out v)) NativePaste.SequenceAfterModifierWait = Convert.ToUInt32(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("targetReadable", out v)) NativePaste.TargetReadable = Convert.ToBoolean(v);
    if (spec.TryGetValue("ownReadable", out v)) NativePaste.OwnReadable = Convert.ToBoolean(v);
    if (spec.TryGetValue("targetIntegrity", out v)) NativePaste.TargetIntegrity = Convert.ToInt32(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("ownIntegrity", out v)) NativePaste.OwnIntegrity = Convert.ToInt32(v, CultureInfo.InvariantCulture);
  }
}
`;

let tempDir = '';
let shippedExe = '';
let probeExe = '';
let compileCounter = 0;

function stubNativeSource(overrides: Record<string, string> = {}, transform?: (source: string) => string): string {
  const api = { ...NATIVE_API, ...overrides };
  const raw = readFileSync(PASTE_HELPER_SOURCE, 'utf8');
  const nativeStart = raw.indexOf('public class NativePaste {');
  const trackerStart = raw.indexOf('public sealed class ForegroundCapture {');
  const nativeSection = raw.slice(nativeStart, trackerStart);
  const stubbedNative = nativeSection.replace(/  \[DllImport[^\n]+\n  public static extern (\w+) (\w+)(\([^\n]*\));/g,
    (_original, type, name, parameters) => {
      if (!(name in api)) throw new Error(`Missing stub for ${name}`);
      return `  public static ${type} ${name}${parameters} { ${api[name]} }`;
    }).replace('public class NativePaste {', `public class NativePaste {${NATIVE_STATE}`)
    .replace('private static int LastWin32Error() { return Marshal.GetLastWin32Error(); }',
      'private static int LastWin32Error() { return CountError; }');
  expect(stubbedNative).toContain('return CountError;');
  expect(stubbedNative).not.toContain('[DllImport');
  let combined = raw.slice(0, nativeStart) + stubbedNative + raw.slice(trackerStart);
  if (transform) combined = transform(combined);
  return combined;
}

function compileStubExe(overrides: Record<string, string> = {}, transform?: (source: string) => string): string {
  const id = ++compileCounter;
  const csPath = join(tempDir, `stub-${id}.cs`);
  const exePath = join(tempDir, `stub-${id}.exe`);
  writeFileSync(csPath, stubNativeSource(overrides, transform), 'utf8');
  buildPasteHelper({ sourcePath: csPath, outputPath: exePath, force: true });
  return exePath;
}

function runNativeProbe(spec: Record<string, unknown>): string[] {
  const result = Bun.spawnSync([probeExe], {
    stdin: Buffer.from(JSON.stringify(spec)),
    windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim().split(/\s+/);
}

beforeAll(() => {
  if (process.platform !== 'win32') return;
  // Resolve 8.3 short names (RUNNER~1 on hosted runners) so expected paths match resolved ones.
  tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'eve-paste-native-')));
  shippedExe = buildPasteHelper()!;
  const stubCsPath = join(tempDir, 'probe-source.cs');
  const runnerCsPath = join(tempDir, 'probe-runner.cs');
  probeExe = join(tempDir, 'probe.exe');
  writeFileSync(stubCsPath, stubNativeSource(), 'utf8');
  writeFileSync(runnerCsPath, TEST_RUNNER_CS, 'utf8');
  buildPasteHelper({
    sourcePath: stubCsPath,
    extraSources: [runnerCsPath],
    mainType: 'NativePasteTestRunner',
    outputPath: probeExe,
    force: true,
  });
});

afterAll(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

test.skipIf(process.platform !== 'win32')('compiled x64 INPUT struct and abort codes match expectations', () => {
  const values = runNativeProbe({ op: 'meta' }).map(Number);
  const intPtrSize = values[1];
  expect(values[0]).toBe(intPtrSize === 8 ? 40 : 28);
  expect(values.slice(2)).toEqual([
    PasteAbortCode.ClipboardChanged,
    PasteAbortCode.ForegroundChanged,
    PasteAbortCode.Expired,
    PasteAbortCode.TargetElevated,
    PasteAbortCode.InputBlocked,
    PasteAbortCode.TargetUnverified,
  ]);
});

test.skipIf(process.platform !== 'win32')('shipped paste-helper.exe answers ready, sequence and formats without PowerShell', () => {
  const result = Bun.spawnSync([shippedExe, 'paste'], {
    stdin: Buffer.from('{"id":1,"type":"ready"}\n{"id":2,"type":"sequence"}\n{"id":3,"type":"formats"}\n'),
    windowsHide: true,
    // The clipboard owner thread must not keep the helper alive once input ends.
    timeout: 20_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const replies = result.stdout.toString().trim().split(/\r?\n/).map(line => JSON.parse(line));
  expect(replies[0]).toEqual({ id: 1, type: 'ready' });
  expect(replies[1]).toMatchObject({ id: 2, type: 'sequence', sequence: expect.any(Number) });
  expect(replies[2]).toMatchObject({ id: 3, type: 'formats', formats: expect.any(Number) });
});

test.skipIf(process.platform !== 'win32')('shipped paste-helper.exe rejects invalid send-input target and unknown modes', () => {
  const invalidTarget = Bun.spawnSync([shippedExe, 'send-input', '0', '77', '9999999999999', '0', '0'], {
    windowsHide: true,
  });
  expect(invalidTarget.exitCode).toBe(1);
  const badMode = Bun.spawnSync([shippedExe, 'unknown-mode'], { windowsHide: true });
  expect(badMode.exitCode).toBe(1);
});

test.skipIf(process.platform !== 'win32')('electron-builder packages paste-helper.exe into resources outside app.asar', async () => {
  const { createRequire } = await import('node:module');
  const { resolve } = await import('node:path');
  const { existsSync } = await import('node:fs');
  const require = createRequire(import.meta.url);
  const { getFileMatchers } = require('app-builder-lib/out/fileMatcher.js') as {
    getFileMatchers: (config: Record<string, unknown>, name: string, outDir: string, options: Record<string, unknown>) => Array<{
      from: string;
      to: string;
      createFilter: () => (file: string, stat: { isFile: () => boolean; isDirectory: () => boolean }) => boolean;
    }>;
  };
  const appRoot = resolve(import.meta.dir, '..');
  const pkg = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8')) as { build: Record<string, unknown> };
  const opts = {
    macroExpander: (it: string) => it,
    customBuildOptions: pkg.build,
    globalOutDir: resolve(appRoot, 'release'),
    defaultSrc: appRoot,
  };
  const [helperMatcher] = getFileMatchers(pkg.build, 'extraResources', resolve(appRoot, 'release/win-unpacked/resources'), opts);
  const [appMatcher] = getFileMatchers(pkg.build, 'files', resolve(appRoot, 'release/win-unpacked/resources/app'), opts);
  expect(helperMatcher?.from).toBe(shippedExe);
  expect(helperMatcher?.to).toBe(resolve(appRoot, 'release/win-unpacked/resources/paste-helper.exe'));
  expect(existsSync(helperMatcher!.from)).toBe(true);
  const appFilter = appMatcher!.createFilter();
  expect(appFilter(shippedExe, { isFile: () => true, isDirectory: () => false })).toBe(false);
});

test.skipIf(process.platform !== 'win32')('bundled dist/main resolves paste-helper.exe under a \\src\\ clone for persistent and one-shot paths', async () => {
  const esbuild = await import('esbuild');
  const appRoot = resolve(import.meta.dir, '..');
  const cloneAppRoot = join(tempDir, 'src', 'eve-clone', 'app');
  const generatedDir = join(cloneAppRoot, 'resources', 'generated');
  const distMainDir = join(cloneAppRoot, 'dist', 'main');
  mkdirSync(generatedDir, { recursive: true });
  mkdirSync(distMainDir, { recursive: true });
  const expectedExe = join(generatedDir, 'paste-helper.exe');
  copyFileSync(shippedExe, expectedExe);

  const bundleOut = join(distMainDir, 'index.js');
  const entry = `
    import { PersistentPasteHelper, PasteHelperUnavailableError, pasteHelper, resolvePasteHelperPath } from ${JSON.stringify(join(appRoot, 'src/main/services/paste-helper.ts'))};
    import { simulatePaste } from ${JSON.stringify(join(appRoot, 'src/main/services/clipboard.ts'))};

    const resolved = resolvePasteHelperPath();
    if (resolved !== ${JSON.stringify(expectedExe)}) {
      throw new Error('Unexpected helper path: ' + resolved);
    }

    const persistent = new PersistentPasteHelper();
    try {
      await persistent.warmUp();
      if (persistent.readiness() !== 'ready') throw new Error('Expected persistent helper ready');
    } finally {
      persistent.shutdown();
    }

    pasteHelper.paste = async () => { throw new PasteHelperUnavailableError('force fallback', true); };
    let abortedCode = null;
    try {
      // HWND 1 (HWND_BOTTOM) is never a real window, so IsWindow fails safely without sending input.
      await simulatePaste(1, 77, undefined, async dispatch => dispatch(), new AbortController().signal, Date.now() + 5000);
    } catch (error) {
      abortedCode = error?.code ?? null;
    }
    if (abortedCode !== 21) {
      throw new Error('Expected ForegroundChanged abort code 21 from one-shot fallback, got ' + abortedCode);
    }
  `;

  await esbuild.build({
    stdin: { contents: entry, resolveDir: appRoot, loader: 'ts' },
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    outfile: bundleOut,
    plugins: [{
      name: 'mock-electron',
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'mock-electron' }));
        build.onLoad({ filter: /.*/, namespace: 'mock-electron' }, () => ({
          contents: 'export const app = {}; export const clipboard = {}; export class ClipboardItem {}',
          loader: 'js',
        }));
      },
    }],
  });

  const run = Bun.spawnSync([process.execPath, bundleOut], { windowsHide: true });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
});

test.skipIf(process.platform !== 'win32')('build-main runs and builds outputs when invoked through a directory junction', () => {
  const appRoot = resolve(import.meta.dir, '..');
  const junctionRoot = join(tempDir, 'app-junction');
  symlinkSync(appRoot, junctionRoot, 'junction');
  const result = Bun.spawnSync(['node', join(junctionRoot, 'scripts', 'build-main.js')], {
    cwd: junctionRoot,
    windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stderr.toString()).toContain('dist\\main\\index.js');
  expect(existsSync(join(appRoot, 'dist', 'main', 'index.js'))).toBe(true);
  expect(existsSync(shippedExe)).toBe(true);
});

test.skipIf(process.platform !== 'win32')('buildPasteHelper rebuilds when csc flags change', async () => {
  const cachedExe = join(tempDir, 'cached-paste-helper.exe');
  buildPasteHelper({ outputPath: cachedExe });
  const firstMtime = statSync(cachedExe).mtimeMs;

  await Bun.sleep(25);
  buildPasteHelper({ outputPath: cachedExe });
  expect(statSync(cachedExe).mtimeMs).toBe(firstMtime);

  await Bun.sleep(25);
  buildPasteHelper({ outputPath: cachedExe, flags: [...CSC_COMPILE_FLAGS, '/define:EVE_CACHE_KEY_TEST'] });
  expect(statSync(cachedExe).mtimeMs).toBeGreaterThan(firstMtime);
});

test.skipIf(process.platform !== 'win32')('buildPasteHelper swaps paste-helper.exe even while an older copy is running', async () => {
  const lockedDir = mkdtempSync(join(tempDir, 'locked-build-'));
  const lockedExe = join(lockedDir, 'paste-helper.exe');
  buildPasteHelper({ outputPath: lockedExe });
  const running = Bun.spawn([lockedExe, 'paste'], { stdin: 'pipe', stdout: 'pipe', windowsHide: true });
  try {
    running.stdin.write('{"id":1,"type":"ready"}\n');
    await running.stdin.flush();
    const reader = running.stdout.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('"ready"');

    const beforeMtime = statSync(lockedExe).mtimeMs;
    await Bun.sleep(25);
    buildPasteHelper({ outputPath: lockedExe, force: true });
    expect(statSync(lockedExe).mtimeMs).toBeGreaterThan(beforeMtime);
  } finally {
    running.stdin.end();
    await running.exited;
  }
  // Next build cleans up any stale copy once the older process exits.
  buildPasteHelper({ outputPath: lockedExe, force: true });
  const { readdirSync } = await import('node:fs');
  expect(readdirSync(lockedDir).filter(name => name.startsWith('paste-helper.stale-'))).toEqual([]);
});

test.skipIf(process.platform !== 'win32')('native paste treats a vanished target as a foreground refusal before input', () => {
  const [code, keys] = runNativeProbe({
    op: 'paste', targetExists: false, target: 12345, sequence: 77,
    deadline: Number.MAX_SAFE_INTEGER, activationDeadline: Number.MAX_SAFE_INTEGER, stopForeground: 23456,
  });
  expect([code, keys]).toEqual([String(PasteAbortCode.ForegroundChanged), '0']);
});

// Window 12345 had focus at keydown. 23456 is another window.
const past = () => Date.now() - 1;
const farFuture = '9223372036854775807';
test.skipIf(process.platform !== 'win32').each([
  ['the keydown window is still foreground after the activation window', 12345, () => past(), 0, 0, 4, 0],
  ['the user is still where they were at stop, within the activation window', 23456, () => farFuture, 23456, 0, 4, 1],
  ['the activation window has passed', 23456, () => past(), 23456, PasteAbortCode.ForegroundChanged, 0, 0],
  ['the foreground changed after stop', 23456, () => farFuture, 34567, PasteAbortCode.ForegroundChanged, 0, 0],
  ['the stop-time foreground is unknown', 23456, () => farFuture, 0, PasteAbortCode.ForegroundChanged, 0, 0],
] as const)('native paste when %s', (_case, foreground, activationDeadline, stopForeground, code, keys, activations) => {
  const [gotCode, gotKeys, _restores, gotActivations] = runNativeProbe({
    op: 'paste', foreground, target: 12345, sequence: 77,
    deadline: farFuture, activationDeadline: activationDeadline(), stopForeground,
  });
  expect([gotCode, gotKeys, gotActivations]).toEqual([String(code), String(keys), String(activations)]);
});

test.skipIf(process.platform !== 'win32')('the paste helper reads the clipboard sequence once before Ready, so the first request is warm', () => {
  const exe = compileStubExe({
    GetClipboardSequenceNumber: 'Console.Error.WriteLine("EVE_TEST_SEQUENCE_READ"); return 77;',
  });
  const run = (requests: string[]) => {
    const result = Bun.spawnSync([exe, 'paste'], {
      stdin: Buffer.from(requests.map(request => request + '\n').join('')), windowsHide: true,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return {
      replies: result.stdout.toString().trim().split(/\r?\n/).map(line => JSON.parse(line)),
      sequenceReads: result.stderr.toString().match(/EVE_TEST_SEQUENCE_READ/g)?.length ?? 0,
    };
  };
  expect(run(['{"id":1,"type":"ready"}'])).toEqual({ replies: [{ id: 1, type: 'ready' }], sequenceReads: 1 });
  expect(run(['{"id":1,"type":"ready"}', '{"id":2,"type":"sequence"}'])).toEqual({
    replies: [{ id: 1, type: 'ready' }, { id: 2, type: 'sequence', sequence: 77 }], sequenceReads: 2,
  });
});

test.skipIf(process.platform !== 'win32').each([
  ['brings the keydown window back while the user is where they were at stop', 23456, { type: 'pasted' }],
  ['refuses once the foreground has changed since stop', 34567, { type: 'aborted', code: PasteAbortCode.ForegroundChanged }],
] as const)('the persistent helper %s', (_case, stopForegroundHandle, outcome) => {
  // Window 23456 is foreground; 12345 had focus at keydown. No input reaches Windows.
  const exe = compileStubExe({}, source =>
    source.replace('public static IntPtr Foreground = new IntPtr(12345);', 'public static IntPtr Foreground = new IntPtr(23456);'));
  const far = Date.now() + 60_000;
  const requests = [
    { id: 1, type: 'paste', targetWindowHandle: 12345, clipboardSequence: 77, deadlineUnixMs: far, activationDeadlineUnixMs: far, stopForegroundHandle },
    { id: 1, type: 'commit' },
  ];
  const result = Bun.spawnSync([exe, 'paste'], {
    stdin: Buffer.from(requests.map(request => JSON.stringify(request) + '\n').join('')), windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\r?\n/).map(line => JSON.parse(line)))
    .toEqual([{ id: 1, type: 'prepared' }, { id: 1, ...outcome }]);
});

test.skipIf(process.platform !== 'win32').each([
  ['the user moves on during the restore', 34567, PasteAbortCode.ForegroundChanged, 0, 0],
  ['the restore itself brings the keydown window forward', 12345, 0, 4, 1],
  ['the user stays put during the restore', 0, 0, 4, 1],
] as const)('a minimized keydown window rechecks activation when %s', (_case, foregroundAfterRestore, code, keys, activations) => {
  // Window 23456 was foreground at stop and still is when the paste starts.
  const [gotCode, gotKeys, gotRestores, gotActivations] = runNativeProbe({
    op: 'paste', foreground: 23456, iconic: true, foregroundAfterRestore,
    target: 12345, sequence: 77, deadline: farFuture, activationDeadline: farFuture, stopForeground: 23456,
  });
  expect([gotCode, gotKeys, gotRestores, gotActivations]).toEqual([String(code), String(keys), '1', String(activations)]);
});

test.skipIf(process.platform !== 'win32').each([
  ['the keydown window is foreground', 12345],
  ['the keydown window must be brought back', 23456],
] as const)('native paste refuses an expected clipboard sequence of 0 when %s', (_case, foreground) => {
  // Windows also reports 0 before the session's first write, so 0 never proves ownership.
  const [gotCode, gotKeys, _restores, gotActivations] = runNativeProbe({
    op: 'paste', sequenceNow: 0, foreground,
    target: 12345, sequence: 0, deadline: farFuture, activationDeadline: farFuture, stopForeground: 23456,
  });
  expect([gotCode, gotKeys, gotActivations]).toEqual([String(PasteAbortCode.ClipboardChanged), '0', '0']);
});

test.skipIf(process.platform !== 'win32').each([
  ['brings the keydown window back while the user stays put', 23456, 0],
  ['refuses once the foreground has changed since stop', 34567, PasteAbortCode.ForegroundChanged],
] as const)('the one-shot mode binds its arguments and %s', (_case, stopForegroundHandle, exitCode) => {
  const exe = compileStubExe({}, source =>
    source.replace('public static IntPtr Foreground = new IntPtr(12345);', 'public static IntPtr Foreground = new IntPtr(23456);'));
  const far = String(Date.now() + 60_000);
  const result = Bun.spawnSync([exe, 'send-input', '12345', '77', far, far, String(stopForegroundHandle)], {
    windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(exitCode);
});

// Window 12345 had focus at keydown. 23456 was foreground at stop.
test.skipIf(process.platform !== 'win32').each([
  ['an admin window is foreground', 12345, { targetIntegrity: 0x3000 }, PasteAbortCode.TargetElevated, 0, 0],
  ['an admin window would need to be brought back', 23456, { targetIntegrity: 0x3000 }, PasteAbortCode.TargetElevated, 0, 0],
  ['the target integrity level cannot be read', 12345, { targetReadable: false }, PasteAbortCode.TargetUnverified, 0, 0],
  ['Eve cannot read its own integrity level', 12345, { ownReadable: false, targetIntegrity: 0x1000 }, PasteAbortCode.TargetUnverified, 0, 0],
  ['the target runs at a lower integrity level', 12345, { targetIntegrity: 0x1000 }, 0, 4, 0],
  ['Eve runs as administrator and the target does not', 12345, { ownIntegrity: 0x3000 }, 0, 4, 0],
  ['Eve and an admin target both run as administrator', 12345, { ownIntegrity: 0x3000, targetIntegrity: 0x3000 }, 0, 4, 0],
] as const)('native paste when %s', (_case, foreground, setup, code, keys, activations) => {
  const [gotCode, gotKeys, _restores, gotActivations] = runNativeProbe({
    op: 'paste', foreground, ...setup,
    target: 12345, sequence: 77, deadline: farFuture, activationDeadline: farFuture, stopForeground: 23456,
  });
  expect([gotCode, gotKeys, gotActivations]).toEqual([String(code), String(keys), String(activations)]);
});

test.skipIf(process.platform !== 'win32').each([
  ['Shift down', 0x10, -32768, PasteAbortCode.InputBlocked, 0],
  ['Ctrl down', 0x11, -32768, PasteAbortCode.InputBlocked, 0],
  ['Alt down', 0x12, -32768, PasteAbortCode.InputBlocked, 0],
  ['left Win down', 0x5B, -32768, PasteAbortCode.InputBlocked, 0],
  ['right Win down', 0x5C, -32768, PasteAbortCode.InputBlocked, 0],
  ['Win recently pressed but now up', 0x5B, 1, 0, 4],
] as const)('native paste with %s', (_case, modifierKey, modifierState, code, keys) => {
  const [gotCode, gotKeys] = runNativeProbe({
    op: 'paste', modifierKey, modifierState, target: 12345, sequence: 77,
    deadline: farFuture, activationDeadline: farFuture, stopForeground: 23456,
  });
  expect([gotCode, gotKeys]).toEqual([String(code), String(keys)]);
});

test.skipIf(process.platform !== 'win32').each([
  ['the keydown window and clipboard stay unchanged', {}, 0, 4],
  ['the user changes windows', { foregroundAfterModifierWait: 34567 }, PasteAbortCode.ForegroundChanged, 0],
  ['the clipboard changes', { sequenceAfterModifierWait: 78 }, PasteAbortCode.ClipboardChanged, 0],
] as const)('native paste after Ctrl releases while %s', (_case, changes, code, keys) => {
  const [gotCode, gotKeys] = runNativeProbe({
    op: 'paste', modifierKey: 0x11, modifierState: -32768, modifierReadsBeforeRelease: 1, ...changes,
    target: 12345, sequence: 77, deadline: farFuture, activationDeadline: farFuture, stopForeground: 23456,
  });
  expect([gotCode, gotKeys]).toEqual([String(code), String(keys)]);
});

test.skipIf(process.platform !== 'win32')('native paste blocks when a delayed poll finds Ctrl released after the modifier timeout', () => {
  const [gotCode, gotKeys] = runNativeProbe({
    op: 'paste', modifierKey: 0x11, modifierState: -32768, modifierReadsBeforeRelease: 1, modifierPollDelayMs: 750,
    target: 12345, sequence: 77, deadline: farFuture, activationDeadline: farFuture, stopForeground: 23456,
  });
  expect([gotCode, gotKeys]).toEqual([String(PasteAbortCode.InputBlocked), '0']);
});

test.skipIf(process.platform !== 'win32')('native paste reports a send that Windows inserted no keys for as not pasted', () => {
  const [gotCode] = runNativeProbe({
    op: 'paste', inputsAccepted: 0,
    target: 12345, sequence: 77, deadline: farFuture, activationDeadline: farFuture, stopForeground: 23456,
  });
  expect(gotCode).toBe(String(PasteAbortCode.InputBlocked));
});

test.skipIf(process.platform !== 'win32')('the persistent helper never reports a refused or partial send as pasted', () => {
  // Request 1 targets an admin window, 2 gets no keys inserted, 3 gets half of them.
  const exe = compileStubExe({
    GetTokenInformation: NATIVE_API.GetTokenInformation!.replace('TargetIntegrity : OwnIntegrity', 'Requests == 1 ? 0x3000 : 0x2000 : OwnIntegrity'),
    SendInput: 'uint accepted = Requests == 2 ? 0u : 2u; KeysSent += accepted; return accepted;',
    GetClipboardSequenceNumber: 'return 77;',
    IsWindow: 'Requests++; return true;',
  }, source => source.replace('public class NativePaste {', 'public class NativePaste {\n  public static int Requests = 0;'));
  const far = Date.now() + 60_000;
  const requests = [1, 2, 3].flatMap(id => [
    { id, type: 'paste', targetWindowHandle: 12345, clipboardSequence: 77, deadlineUnixMs: far, activationDeadlineUnixMs: far, stopForegroundHandle: 23456 },
    { id, type: 'commit' },
  ]);
  const result = Bun.spawnSync([exe, 'paste'], {
    stdin: Buffer.from(requests.map(request => JSON.stringify(request) + '\n').join('')), windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const replies = result.stdout.toString().trim().split(/\r?\n/).map(line => JSON.parse(line));
  expect(replies.filter(reply => reply.type !== 'prepared').map(({ error: _error, ...reply }) => reply)).toEqual([
    { id: 1, type: 'aborted', code: PasteAbortCode.TargetElevated },
    { id: 2, type: 'aborted', code: PasteAbortCode.InputBlocked },
    { id: 3, type: 'failed' },
  ]);
});

test.skipIf(process.platform !== 'win32')('the persistent helper counts clipboard formats without reading the clipboard', () => {
  const exe = compileStubExe({ CountClipboardFormats: 'return 0;' });
  const result = Bun.spawnSync([exe, 'paste'], {
    stdin: Buffer.from('{"id":1,"type":"formats"}\n'), windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString().trim())).toEqual({ id: 1, type: 'formats', formats: 0 });
});

test.skipIf(process.platform !== 'win32')('the one-shot mode exits with the admin-window code', () => {
  const exe = compileStubExe({}, source =>
    source.replace('public static int TargetIntegrity = 0x2000;', 'public static int TargetIntegrity = 0x3000;'));
  const far = String(Date.now() + 60_000);
  const result = Bun.spawnSync([exe, 'send-input', '12345', '77', far, far, '23456'], { windowsHide: true });
  expect(result.exitCode, result.stderr.toString()).toBe(PasteAbortCode.TargetElevated);
});

test.skipIf(process.platform !== 'win32').each([
  ['an empty clipboard', { formatCount: 0 }, 0],
  ['two formats', { formatCount: 2 }, 2],
  ['a failed count', { formatCount: 0, countError: 5 }, -1],
] as const)('the native format count reports %s', (_case, setup, expected) => {
  const [gotCount] = runNativeProbe({ op: 'formats', ...setup });
  expect(gotCount).toBe(String(expected));
});

test.skipIf(process.platform !== 'win32')('the persistent helper reports a failed format count as -1', () => {
  const exe = compileStubExe({}, source =>
    source.replace('public static int CountError = 0;', 'public static int CountError = 5;')
      .replace('public static int FormatCount = 1;', 'public static int FormatCount = 0;'));
  const result = Bun.spawnSync([exe, 'paste'], {
    stdin: Buffer.from('{"id":2,"type":"formats"}\n'), windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\r?\n/).map(line => JSON.parse(line))).toEqual([
    { id: 2, type: 'formats', formats: -1 },
  ]);
});

let writeStubExe = '';

// Drives the compiled paste loop over stdin against the simulated clipboard.
// Deadlines are set after Ready, so a slow helper start cannot expire them.
async function startWriteHelper(knobs: Record<string, number> = {}) {
  writeStubExe ||= compileStubExe();
  const child = Bun.spawn([writeStubExe, 'paste'], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
    env: {
      ...process.env,
      ...Object.fromEntries(Object.entries({ TRACE: 1, ...knobs }).map(([name, value]) => [`EVE_STUB_${name}`, String(value)])),
    },
  });
  // A failed assertion must not leave the helper waiting for input.
  onTestFinished(async () => {
    child.kill();
    await child.exited;
  });
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let output = '';
  const nextReply = async (): Promise<Record<string, unknown> | null> => {
    while (!output.includes('\n')) {
      const { value, done } = await reader.read();
      if (done) return null;
      output += decoder.decode(value, { stream: true });
    }
    const line = output.slice(0, output.indexOf('\n'));
    output = output.slice(line.length + 1);
    return JSON.parse(line);
  };
  const send = async (request: object) => {
    child.stdin.write(JSON.stringify(request) + '\n');
    await child.stdin.flush();
    return nextReply();
  };
  const finish = async () => {
    child.stdin.end();
    const exitCode = await child.exited;
    const log = await stderr;
    const calls = log.split(/\r?\n/).filter(line => line.startsWith('CALL ')).map(line => line.slice(5));
    // Only what the owner thread did for requests, not the startup calls.
    return { exitCode, log, calls: calls.slice(calls.indexOf('Window') + 1) };
  };
  return { send, finish };
}

const TEXT = 'Synthetic dictation';
const writeRequest = (fields: Record<string, unknown> = {}) => ({
  id: 2, type: 'write', text: TEXT, condition: 'sequence', expectedSequence: 77,
  deadlineUnixMs: Date.now() + 60_000, ...fields,
});
const unconditional = { condition: 'none', expectedSequence: undefined };
const owned = { condition: 'owned', expectedSequence: undefined };

async function nativeWrite(knobs: Record<string, number> = {}, fields: Record<string, unknown> = {}) {
  const helper = await startWriteHelper(knobs);
  await helper.send({ id: 1, type: 'ready' });
  const reply = await helper.send(writeRequest(fields));
  return { reply, ...await helper.finish() };
}

const count = (calls: string[], name: string) => calls.filter(call => call === name).length;

test.skipIf(process.platform !== 'win32')('a matching write compares, replaces and proves it owns the result under one lock', async () => {
  const { reply, calls, exitCode } = await nativeWrite();
  expect(reply).toEqual({ id: 2, type: 'written', sequence: 79 });
  expect(calls).toEqual(['Alloc:40', 'Open', 'Seq', 'Empty', 'Set', 'Owner', 'Enum', 'GetData', 'Seq', 'Close', 'Seq', 'Owner']);
  expect(exitCode).toBe(0);
});

test.skipIf(process.platform !== 'win32')('a sequence that moved after close is proven again under a second lock', async () => {
  const { reply, calls } = await nativeWrite({ SeqAtClose: 1 });
  expect(reply).toEqual({ id: 2, type: 'written', sequence: 80 });
  expect(calls.slice(calls.indexOf('Close'))).toEqual(['Close', 'Seq', 'Open', 'Owner', 'Enum', 'GetData', 'Seq', 'Close']);
});

test.skipIf(process.platform !== 'win32')('a copy that lands before Eve opens the clipboard is never replaced', async () => {
  const { reply, calls } = await nativeWrite({ CopyOnOpen: 1 });
  expect(reply).toEqual({ id: 2, type: 'changed', sequence: 78 });
  expect([count(calls, 'Empty'), count(calls, 'Set'), count(calls, 'Close'), count(calls, 'Free')]).toEqual([0, 0, 1, 1]);
});

test.skipIf(process.platform !== 'win32')('a clipboard held past the deadline is reported busy and left alone', async () => {
  const { reply, calls } = await nativeWrite({ BusyOpens: 1_000_000 }, { deadlineUnixMs: Date.now() + 1500 });
  expect(reply).toEqual({ id: 2, type: 'busy' });
  expect([count(calls, 'Empty'), count(calls, 'Close'), count(calls, 'Free')]).toEqual([0, 0, 1]);
});

test.skipIf(process.platform !== 'win32')('a busy clipboard is retried while the owner thread keeps answering messages', async () => {
  const { reply, calls } = await nativeWrite({ BusyOpens: 3 });
  expect(reply).toMatchObject({ type: 'written', sequence: 79 });
  expect(calls.slice(1, 8)).toEqual(['OpenBusy', 'Peek', 'OpenBusy', 'Peek', 'OpenBusy', 'Peek', 'Open']);
});

test.skipIf(process.platform !== 'win32')('a failed set is reported with the emptied clipboard Eve owns and never echoes the text', async () => {
  const { reply, calls, log } = await nativeWrite({ SetFails: 1 });
  expect(reply).toEqual({ id: 2, type: 'failed', sequence: 78, emptied: true, error: 'set_failed' });
  expect([count(calls, 'Free'), count(calls, 'Open'), count(calls, 'Close')]).toEqual([1, 1, 1]);
  expect(JSON.stringify(reply) + log).not.toContain(TEXT);
});

test.skipIf(process.platform !== 'win32').each([
  ['another app owns the clipboard', { ForeignOwnerAtClose: 1 }],
  ['a foreign owner takes over at the same sequence', { DelayedOwnerAtClose: 1 }],
  ['there is no owner at the same sequence', { NullOwnerAtClose: 1 }],
  ['another format was added without taking ownership', { ExtraFormatAtClose: 1 }],
  ['the text was replaced without taking ownership', { NewTextAtClose: 1 }],
] as const)('a write is left unproven when %s', async (_case, knobs) => {
  const { reply, calls } = await nativeWrite(knobs);
  expect(reply).toEqual({ id: 2, type: 'written', sequence: null });
  expect(count(calls, 'Open')).toBe(2);
});

test.skipIf(process.platform !== 'win32')('a lock obtained after the deadline writes nothing', async () => {
  const helper = await startWriteHelper({ OpenDelayMs: 1500 });
  await helper.send({ id: 1, type: 'ready' });
  expect(await helper.send(writeRequest({ deadlineUnixMs: Date.now() + 1000 }))).toEqual({ id: 2, type: 'busy' });
  const { calls } = await helper.finish();
  expect([count(calls, 'Open'), count(calls, 'Empty'), count(calls, 'Close'), count(calls, 'Free')]).toEqual([1, 0, 1, 1]);
});

test.skipIf(process.platform !== 'win32')('a null text empties the clipboard and proves it holds no format', async () => {
  const cleared = await nativeWrite({}, { text: null, ...unconditional });
  expect(cleared.reply).toEqual({ id: 2, type: 'written', sequence: 78 });
  expect([count(cleared.calls, 'Empty'), count(cleared.calls, 'Set'), count(cleared.calls, 'GetData')]).toEqual([1, 0, 0]);
  const refilled = await nativeWrite({ ExtraFormatAtClose: 1 }, { text: null, ...unconditional });
  expect(refilled.reply).toEqual({ id: 2, type: 'written', sequence: null });
});

test.skipIf(process.platform !== 'win32')('an empty text is set as a lone terminator, not as a clear', async () => {
  const { reply, calls } = await nativeWrite({}, { text: '' });
  expect(reply).toEqual({ id: 2, type: 'written', sequence: 79 });
  expect([calls[0], count(calls, 'Set')]).toEqual(['Alloc:2', 1]);
});

test.skipIf(process.platform !== 'win32')('a 2.5 million character write is answered without echoing it', async () => {
  const helper = await startWriteHelper();
  await helper.send({ id: 1, type: 'ready' });
  const reply = await helper.send(writeRequest({ text: 'x'.repeat(2_500_000) }));
  expect(reply).toEqual({ id: 2, type: 'written', sequence: 79 });
  expect(await helper.send({ id: 3, type: 'ready' })).toEqual({ id: 3, type: 'ready' });
  expect((await helper.finish()).exitCode).toBe(0);
});

test.skipIf(process.platform !== 'win32')('a helper without a clipboard owner window never reports ready', async () => {
  const helper = await startWriteHelper({ NoWindow: 1 });
  expect(await helper.send({ id: 1, type: 'ready' })).toBeNull();
  const { exitCode, log } = await helper.finish();
  expect(exitCode).toBe(1);
  expect(log.split(/\r?\n/)).toContain('EVE_HELPER_CLIPBOARD_OWNER_START_FAILED');
});

test.skipIf(process.platform !== 'win32')('a refused empty never sets data and leaves the clipboard alone', async () => {
  const { reply, calls } = await nativeWrite({ EmptyFails: 1 });
  expect(reply).toEqual({ id: 2, type: 'failed', sequence: null, emptied: false, error: 'empty_failed' });
  expect([count(calls, 'Set'), count(calls, 'Free'), count(calls, 'Close')]).toEqual([0, 1, 1]);
});

test.skipIf(process.platform !== 'win32')('an unavailable proof lock leaves the write unproven within its own budget', async () => {
  const startedAt = performance.now();
  const { reply } = await nativeWrite({ BusyAfterClose: 1, SeqAtClose: 1 });
  expect(reply).toEqual({ id: 2, type: 'written', sequence: null });
  expect(performance.now() - startedAt).toBeLessThan(4000);
});

test.skipIf(process.platform !== 'win32')('a failed memory lock fails before the clipboard is opened', async () => {
  const { reply, calls } = await nativeWrite({ LockFails: 1 });
  expect(reply).toEqual({ id: 2, type: 'failed', sequence: null, emptied: false, error: 'alloc_failed' });
  expect([count(calls, 'Open'), count(calls, 'Free')]).toEqual([0, 1]);
});

test.skipIf(process.platform !== 'win32').each([
  ["Eve's last write is still in place", {}, { type: 'written', sequence: 81 }, 2],
  ['another app took the clipboard', { ForeignOwnerAtClose: 1 }, { type: 'changed', sequence: 80 }, 1],
] as const)('an owned write when %s', async (_case, knobs, expected, empties) => {
  const helper = await startWriteHelper(knobs);
  await helper.send({ id: 1, type: 'ready' });
  await helper.send(writeRequest(unconditional));
  expect(await helper.send(writeRequest({ id: 3, text: 'Previous copy', ...owned }))).toEqual({ id: 3, ...expected });
  expect(count((await helper.finish()).calls, 'Empty')).toBe(empties);
});

test.skipIf(process.platform !== 'win32')('an owned write by a helper that never wrote changes nothing', async () => {
  const { reply, calls } = await nativeWrite({}, owned);
  expect(reply).toEqual({ id: 2, type: 'changed', sequence: 77 });
  expect(count(calls, 'Empty')).toBe(0);
});

test.skipIf(process.platform !== 'win32').each([
  ['no text', { text: undefined }],
  ['a numeric text', { text: 5 }],
  ['no condition', { condition: undefined, expectedSequence: undefined }],
  ['an unknown condition', { condition: 'always', expectedSequence: undefined }],
  ['no expected sequence', { expectedSequence: undefined }],
  ['a null expected sequence', { expectedSequence: null }],
  ['a negative expected sequence', { expectedSequence: -1 }],
  ['an expected sequence past 32 bits', { expectedSequence: 2 ** 32 }],
  ['a fractional expected sequence', { expectedSequence: 77.5 }],
  ['a text expected sequence', { expectedSequence: '77' }],
  ['a sequence for an unconditional write', { condition: 'none' }],
  ['no deadline', { deadlineUnixMs: undefined }],
] as const)('a write request with %s ends the helper without touching the clipboard', async (_case, fields) => {
  const { reply, calls, exitCode, log } = await nativeWrite({}, fields);
  expect(reply).toBeNull();
  expect(exitCode).toBe(1);
  expect(count(calls, 'Open')).toBe(0);
  expect(log).not.toContain(TEXT);
});

test.skipIf(process.platform !== 'win32')('a fresh-session expected sequence of 0 is accepted', async () => {
  const { reply, exitCode } = await nativeWrite({}, { expectedSequence: 0 });
  expect(reply).toEqual({ id: 2, type: 'changed', sequence: 77 });
  expect(exitCode).toBe(0);
});

test.skipIf(process.platform !== 'win32')('a write the owner thread never started in time is cancelled for good', async () => {
  const helper = await startWriteHelper({ OwnerDelayMs: 3000 });
  await helper.send({ id: 1, type: 'ready' });
  expect(await helper.send(writeRequest({ deadlineUnixMs: Date.now() + 100 }))).toEqual({ id: 2, type: 'busy' });
  // The owner thread wakes after the reply and must drop the cancelled write.
  await Bun.sleep(2500);
  await helper.send({ id: 3, type: 'ready' });
  expect(count((await helper.finish()).calls, 'Open')).toBe(0);
}, 15_000);

test.skipIf(process.platform !== 'win32').each([
  ['written, cleared and refused writes', {}, [
    { type: 'written', sequence: 79 }, { type: 'written', sequence: 80 }, { type: 'changed' },
  ]],
  ['a write that emptied the clipboard but could not fill it', { SetFails: 1 }, [
    { type: 'failed', emptied: true, sequence: 78 }, { type: 'written', sequence: 79 }, { type: 'changed' },
  ]],
] as const)('the app reads the helper replies for %s', async (_case, knobs, expected) => {
  const esbuild = await import('esbuild');
  const appRoot = resolve(import.meta.dir, '..');
  const cloneAppRoot = mkdtempSync(join(tempDir, 'write-clone-'));
  const generatedDir = join(cloneAppRoot, 'resources', 'generated');
  mkdirSync(generatedDir, { recursive: true });
  writeStubExe ||= compileStubExe();
  copyFileSync(writeStubExe, join(generatedDir, 'paste-helper.exe'));
  const bundleOut = join(cloneAppRoot, 'dist', 'main', 'index.mjs');
  await esbuild.build({
    stdin: {
      resolveDir: appRoot,
      loader: 'ts',
      contents: `
        import { PersistentPasteHelper } from ${JSON.stringify(join(appRoot, 'src/main/services/paste-helper.ts'))};
        const helper = new PersistentPasteHelper();
        await helper.warmUp();
        const results = [
          await helper.writeClipboard('Synthetic dictation', 'none', Date.now() + 5000),
          await helper.writeClipboard(null, 'owned', Date.now() + 5000),
          await helper.writeClipboard('Stale', { sequence: 1 }, Date.now() + 5000),
        ];
        helper.shutdown();
        process.stdout.write('RESULTS ' + JSON.stringify(results) + '\\n');
        process.exit(0);
      `,
    },
    bundle: true, platform: 'node', target: 'node20', format: 'esm', outfile: bundleOut,
  });
  const run = Bun.spawnSync([process.execPath, bundleOut], {
    windowsHide: true, timeout: 30_000,
    env: { ...process.env, ...Object.fromEntries(Object.entries(knobs).map(([name, value]) => [`EVE_STUB_${name}`, String(value)])) },
  });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  const line = run.stdout.toString().split(/\r?\n/).find(output => output.startsWith('RESULTS '))!;
  expect(JSON.parse(line.slice('RESULTS '.length))).toEqual([...expected]);
}, 40_000);
