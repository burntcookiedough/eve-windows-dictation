import { afterAll, beforeAll, expect, test } from 'bun:test';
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
  public static IntPtr ClipboardOwnerWindow = new IntPtr(9999);
  public static IntPtr ClipboardOwner = IntPtr.Zero;
  public static bool ClipboardOpen = false;
  public static int OpenAttempts = 0;
  public static int OpenFailCount = 0;
  public static int SequenceBumpOnOpen = 0;
  public static bool EmptyFail = false;
  public static bool SetDataFail = false;
  public static bool SetDataFailOnce = false;
  public static bool CopyOnPostCloseSequenceRead = false;
  public static bool CloseFail = false;
  public static int EmptyCalls = 0;
  public static int SetDataCalls = 0;
  public static int CloseCalls = 0;
  public static int GlobalAllocCalls = 0;
  public static int GlobalFreeCalls = 0;
  public static int GlobalTakenCalls = 0;
  public static string ClipboardText = "";
  public static bool ClipboardHasText = false;`;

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
  GetClipboardSequenceNumber: `if (CopyOnPostCloseSequenceRead && CloseCalls > 0 && !ClipboardOpen) {
      CopyOnPostCloseSequenceRead = false;
      ClipboardOwner = new IntPtr(8888);
      SequenceNow += 5;
    }
    return SequenceNow;`,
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
  CreateWindowEx: 'return ClipboardOwnerWindow;',
  GetClipboardOwner: 'return ClipboardOwner;',
  IsClipboardFormatAvailable: 'return format == CF_UNICODETEXT && ClipboardHasText;',
  GetClipboardData: 'return ClipboardOpen && IsClipboardFormatAvailable(format) ? new IntPtr(1) : IntPtr.Zero;',
  OleDuplicateData: 'return source == new IntPtr(1) && ClipboardOpen ? AllocateUnicodeGlobal(ClipboardText) : IntPtr.Zero;',
  OpenClipboard: `if (hWndNewOwner == IntPtr.Zero) return false;
    OpenAttempts++;
    if (OpenAttempts <= OpenFailCount) return false;
    ClipboardOpen = true;
    if (SequenceBumpOnOpen != 0) { SequenceNow += (uint)SequenceBumpOnOpen; SequenceBumpOnOpen = 0; }
    return true;`,
  CloseClipboard: `if (!ClipboardOpen) return false;
    CloseCalls++;
    ClipboardOpen = false;
    if (CloseFail) return false;
    if (ClipboardHasText) SequenceNow += 3;
    return true;`,
  EmptyClipboard: `if (!ClipboardOpen) return false;
    EmptyCalls++;
    if (EmptyFail) return false;
    ClipboardOwner = ClipboardOwnerWindow;
    SequenceNow++;
    ClipboardText = "";
    ClipboardHasText = false;
    return true;`,
  SetClipboardData: `if (!ClipboardOpen || uFormat != CF_UNICODETEXT || hMem == IntPtr.Zero) return IntPtr.Zero;
    SetDataCalls++;
    if (SetDataFail || (SetDataFailOnce && SetDataCalls == 1)) return IntPtr.Zero;
    ClipboardText = Marshal.PtrToStringUni(hMem);
    ClipboardHasText = true;
    Marshal.FreeHGlobal(hMem);
    GlobalTakenCalls++;
    SequenceNow++;
    return hMem;`,
  GlobalAlloc: 'GlobalAllocCalls++; return Marshal.AllocHGlobal((int)dwBytes.ToUInt64());',
  GlobalLock: 'return hMem;',
  GlobalUnlock: 'return true;',
  GlobalFree: 'GlobalFreeCalls++; Marshal.FreeHGlobal(hMem); return IntPtr.Zero;',
  GetMessage: 'message = new MSG(); return 0;',
  PeekMessage: 'message = new MSG(); return false;',
  TranslateMessage: 'return false;',
  DispatchMessage: 'return IntPtr.Zero;',
  GetThreadDesktop: 'return IntPtr.Zero;',
  SetThreadDesktop: 'return true;',
  GetCurrentThreadId: 'return 1;',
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
    if (op == "write-clipboard") {
      object rawText;
      string text = spec.TryGetValue("text", out rawText) && rawText != null ? Convert.ToString(rawText, CultureInfo.InvariantCulture) : null;
      uint expected = Convert.ToUInt32(spec["expectedSequence"], CultureInfo.InvariantCulture);
      object rawDeadline;
      long deadline = spec.TryGetValue("deadline", out rawDeadline) && rawDeadline != null ? Convert.ToInt64(rawDeadline, CultureInfo.InvariantCulture) : 0L;
      ClipboardWriteResult res = NativePaste.WriteClipboardText(text, expected, deadline);
      Dictionary<string, object> output = new Dictionary<string, object>();
      output["status"] = res.Status;
      output["sequence"] = res.Sequence;
      output["error"] = res.Error;
      output["emptied"] = res.Emptied;
      output["clipboardText"] = NativePaste.ClipboardText;
      output["clipboardHasText"] = NativePaste.ClipboardHasText;
      output["clipboardOpen"] = NativePaste.ClipboardOpen;
      output["openAttempts"] = NativePaste.OpenAttempts;
      output["emptyCalls"] = NativePaste.EmptyCalls;
      output["setDataCalls"] = NativePaste.SetDataCalls;
      output["closeCalls"] = NativePaste.CloseCalls;
      output["globalAllocCalls"] = NativePaste.GlobalAllocCalls;
      output["globalFreeCalls"] = NativePaste.GlobalFreeCalls;
      output["globalTakenCalls"] = NativePaste.GlobalTakenCalls;
      Console.WriteLine(serializer.Serialize(output));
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
    if (spec.TryGetValue("clipboardOwnerWindow", out v)) NativePaste.ClipboardOwnerWindow = new IntPtr(Convert.ToInt64(v, CultureInfo.InvariantCulture));
    if (spec.TryGetValue("openFailCount", out v)) NativePaste.OpenFailCount = Convert.ToInt32(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("sequenceBumpOnOpen", out v)) NativePaste.SequenceBumpOnOpen = Convert.ToInt32(v, CultureInfo.InvariantCulture);
    if (spec.TryGetValue("emptyFail", out v)) NativePaste.EmptyFail = Convert.ToBoolean(v);
    if (spec.TryGetValue("setDataFail", out v)) NativePaste.SetDataFail = Convert.ToBoolean(v);
    if (spec.TryGetValue("setDataFailOnce", out v)) NativePaste.SetDataFailOnce = Convert.ToBoolean(v);
    if (spec.TryGetValue("copyOnPostCloseSequenceRead", out v)) NativePaste.CopyOnPostCloseSequenceRead = Convert.ToBoolean(v);
    if (spec.TryGetValue("closeFail", out v)) NativePaste.CloseFail = Convert.ToBoolean(v);
    if (spec.TryGetValue("clipboardText", out v)) {
      NativePaste.ClipboardText = Convert.ToString(v, CultureInfo.InvariantCulture);
      NativePaste.ClipboardHasText = true;
    }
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

function runNativeJsonProbe(spec: Record<string, unknown>): Record<string, unknown> {
  const result = Bun.spawnSync([probeExe], {
    stdin: Buffer.from(JSON.stringify(spec)),
    windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return JSON.parse(result.stdout.toString().trim()) as Record<string, unknown>;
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

test.skipIf(process.platform !== 'win32')('native compare-and-write writes UTF-16 text and returns the post-CloseClipboard sequence when sequence matches', () => {
  const sample = 'Hello\r\nCafé 🎉';
  const result = runNativeJsonProbe({
    op: 'write-clipboard', sequenceNow: 77, expectedSequence: 77, text: sample,
  });
  // EmptyClipboard (+1), SetClipboardData (+1), CloseClipboard synthesized formats (+3) = 82.
  expect(result).toMatchObject({
    status: 'written',
    sequence: 82,
    clipboardText: sample,
    clipboardHasText: true,
    clipboardOpen: false,
    openAttempts: 1,
    emptyCalls: 1,
    setDataCalls: 1,
    closeCalls: 1,
    globalAllocCalls: 1,
    globalFreeCalls: 0,
    globalTakenCalls: 1,
  });
});

test.skipIf(process.platform !== 'win32')('native compare-and-write treats baseline sequence 0 as a match only while sequence is 0', () => {
  const matched = runNativeJsonProbe({
    op: 'write-clipboard', sequenceNow: 0, expectedSequence: 0, text: 'First write',
  });
  expect(matched).toMatchObject({
    status: 'written', sequence: 5, clipboardText: 'First write', emptyCalls: 1, setDataCalls: 1,
  });

  const changed = runNativeJsonProbe({
    op: 'write-clipboard', sequenceNow: 1, expectedSequence: 0, text: 'Late write', clipboardText: 'User copy',
  });
  expect(changed).toMatchObject({
    status: 'changed', clipboardText: 'User copy', emptyCalls: 0, setDataCalls: 0,
  });
});

test.skipIf(process.platform !== 'win32')('native compare-and-write refuses without writing when sequence changes before or during OpenClipboard', () => {
  const beforeOpen = runNativeJsonProbe({
    op: 'write-clipboard', sequenceNow: 78, expectedSequence: 77, text: 'Dictation', clipboardText: 'User copy',
  });
  expect(beforeOpen).toMatchObject({
    status: 'changed', clipboardText: 'User copy', clipboardOpen: false, emptyCalls: 0, setDataCalls: 0, globalAllocCalls: 0,
  });

  // Sequence still matched before OpenClipboard, then another copy landed before the lock was acquired.
  const underLock = runNativeJsonProbe({
    op: 'write-clipboard', sequenceNow: 77, expectedSequence: 77, sequenceBumpOnOpen: 1,
    text: 'Dictation', clipboardText: 'User copy under lock',
  });
  expect(underLock).toMatchObject({
    status: 'changed',
    clipboardText: 'User copy under lock',
    clipboardOpen: false,
    openAttempts: 1,
    closeCalls: 1,
    emptyCalls: 0,
    setDataCalls: 0,
    globalAllocCalls: 0,
  });
});

test.skipIf(process.platform !== 'win32')('native compare-and-write retries a locked clipboard briefly and reports busy when it stays locked', () => {
  const transient = runNativeJsonProbe({
    op: 'write-clipboard', sequenceNow: 77, expectedSequence: 77, openFailCount: 2, text: 'After lock',
  });
  expect(transient).toMatchObject({
    status: 'written', sequence: 82, clipboardText: 'After lock', openAttempts: 3, emptyCalls: 1, setDataCalls: 1,
  });

  const stayedLocked = runNativeJsonProbe({
    op: 'write-clipboard', sequenceNow: 77, expectedSequence: 77, openFailCount: 10,
    text: 'Blocked', clipboardText: 'Untouched',
  });
  expect(stayedLocked).toMatchObject({
    status: 'busy',
    clipboardText: 'Untouched',
    clipboardOpen: false,
    openAttempts: 6,
    emptyCalls: 0,
    setDataCalls: 0,
    globalAllocCalls: 0,
  });
});

test.skipIf(process.platform !== 'win32')('native compare-and-write distinguishes empty-clipboard clear (null) from empty string ("")', () => {
  const cleared = runNativeJsonProbe({
    op: 'write-clipboard', sequenceNow: 77, expectedSequence: 77, text: null,
  });
  expect(cleared).toMatchObject({
    status: 'written', sequence: 78, clipboardHasText: false, emptyCalls: 1, setDataCalls: 0, globalAllocCalls: 0,
  });

  const emptyString = runNativeJsonProbe({
    op: 'write-clipboard', sequenceNow: 77, expectedSequence: 77, text: '',
  });
  expect(emptyString).toMatchObject({
    status: 'written', sequence: 82, clipboardText: '', clipboardHasText: true, emptyCalls: 1, setDataCalls: 1, globalTakenCalls: 1,
  });
});

test.skipIf(process.platform !== 'win32')('native compare-and-write reports the owned empty sequence when replacement and rollback fail', () => {
  const failed = runNativeJsonProbe({
    op: 'write-clipboard', expectedSequence: 77, clipboardText: 'Previous copy', setDataFail: true, text: 'Will fail',
  });
  expect(failed).toMatchObject({
    status: 'failed',
    sequence: 78,
    emptied: true,
    clipboardHasText: false,
    clipboardOpen: false,
    closeCalls: 1,
    setDataCalls: 2,
    globalAllocCalls: 2,
    globalFreeCalls: 2,
    globalTakenCalls: 0,
  });
});

test.skipIf(process.platform !== 'win32')('a failed replacement restores the previous Unicode text under the same clipboard lock', () => {
  const failed = runNativeJsonProbe({
    op: 'write-clipboard', expectedSequence: 77, clipboardText: 'Previous café 🎉', text: 'Will fail', setDataFailOnce: true,
  });
  expect(failed).toMatchObject({
    status: 'failed', sequence: 82, emptied: false, clipboardText: 'Previous café 🎉', clipboardHasText: true,
    openAttempts: 1, closeCalls: 1, setDataCalls: 2, globalFreeCalls: 1, globalTakenCalls: 1,
  });
});

test.skipIf(process.platform !== 'win32').each([false, true])('a failed write omits the sequence if another app takes ownership (emptied: %s)', (emptied) => {
  const raced = runNativeJsonProbe({
    op: 'write-clipboard', expectedSequence: 77, clipboardText: 'Previous copy', text: 'Will fail',
    setDataFailOnce: true, setDataFail: emptied, copyOnPostCloseSequenceRead: true,
  });
  expect(raced).toMatchObject({ status: 'failed', sequence: 0, emptied });
});

test.skipIf(process.platform !== 'win32')('a same-text copy before post-close sequence sampling is never attributed to Eve', () => {
  const raced = runNativeJsonProbe({
    op: 'write-clipboard', expectedSequence: 77, text: 'Same text', copyOnPostCloseSequenceRead: true,
  });
  expect(raced).toMatchObject({
    status: 'changed', sequence: 0, clipboardText: 'Same text', clipboardHasText: true, clipboardOpen: false,
  });
});

test.skipIf(process.platform !== 'win32')('the persistent helper handles write-clipboard written, changed, busy, and failed replies over JSON', () => {
  const exe = compileStubExe({});
  const requests = [
    { id: 1, type: 'write-clipboard', text: 'First', expectedSequence: 77 },
    { id: 2, type: 'write-clipboard', text: 'Stale', expectedSequence: 77 },
    { id: 3, type: 'write-clipboard', text: null, expectedSequence: 82 },
    { id: 4, type: 'write-clipboard', text: 'Missing expected sequence' },
  ];
  const result = Bun.spawnSync([exe, 'paste'], {
    stdin: Buffer.from(requests.map(r => JSON.stringify(r) + '\n').join('')), windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\r?\n/).map(line => JSON.parse(line))).toEqual([
    { id: 1, type: 'written', sequence: 82 },
    { id: 2, type: 'changed' },
    { id: 3, type: 'written', sequence: 83 },
    { id: 4, type: 'failed', error: 'Expected clipboard sequence is required.' },
  ]);

  const busyExe = compileStubExe({}, source =>
    source.replace('public static int OpenFailCount = 0;', 'public static int OpenFailCount = 10;'));
  const busyResult = Bun.spawnSync([busyExe, 'paste'], {
    stdin: Buffer.from('{"id":5,"type":"write-clipboard","text":"Locked","expectedSequence":77}\n'), windowsHide: true,
  });
  expect(busyResult.exitCode, busyResult.stderr.toString()).toBe(0);
  expect(JSON.parse(busyResult.stdout.toString().trim())).toEqual({ id: 5, type: 'busy' });

  const setDataFailExe = compileStubExe({}, source =>
    source.replace('public static bool SetDataFail = false;', 'public static bool SetDataFail = true;'));
  const failResult = Bun.spawnSync([setDataFailExe, 'paste'], {
    stdin: Buffer.from('{"id":6,"type":"write-clipboard","text":"Fail","expectedSequence":77}\n'), windowsHide: true,
  });
  expect(failResult.exitCode, failResult.stderr.toString()).toBe(0);
  expect(JSON.parse(failResult.stdout.toString().trim())).toMatchObject({ id: 6, type: 'failed', sequence: 78, emptied: true });
});

// Real Win32 probe in an isolated private window station (never touches WinSta0 / user clipboard).
const ISOLATED_WINSTA_RUNNER_CS = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;

public static class IsolatedClipboardProbeRunner {
  private const uint MAXIMUM_ALLOWED = 0x02000000;
  private const uint CF_UNICODETEXT = 13;
  private static readonly IntPtr HWND_MESSAGE = new IntPtr(-3);

  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern IntPtr CreateWindowStation(string name, uint flags, uint desiredAccess, IntPtr security);
  [DllImport("user32.dll", SetLastError=true)]
  private static extern bool SetProcessWindowStation(IntPtr hWinSta);
  [DllImport("user32.dll", SetLastError=true)]
  private static extern bool CloseWindowStation(IntPtr hWinSta);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern IntPtr CreateDesktop(string name, string device, IntPtr devMode, uint flags, uint desiredAccess, IntPtr security);
  [DllImport("user32.dll", SetLastError=true)]
  private static extern bool SetThreadDesktop(IntPtr hDesktop);
  [DllImport("user32.dll", SetLastError=true)]
  private static extern bool CloseDesktop(IntPtr hDesktop);
  [DllImport("user32.dll", SetLastError=true)]
  private static extern IntPtr GetClipboardData(uint uFormat);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern IntPtr CreateWindowEx(uint exStyle, string className, string windowName, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
  [DllImport("user32.dll", SetLastError=true)]
  private static extern bool DestroyWindow(IntPtr hWnd);

  private static string ReadIsolatedText(IntPtr owner) {
    if (!NativePaste.OpenClipboard(owner)) return null;
    try {
      IntPtr h = GetClipboardData(CF_UNICODETEXT);
      if (h == IntPtr.Zero) return null;
      IntPtr ptr = NativePaste.GlobalLock(h);
      if (ptr == IntPtr.Zero) return null;
      try {
        return Marshal.PtrToStringUni(ptr);
      } finally {
        NativePaste.GlobalUnlock(h);
      }
    } finally {
      NativePaste.CloseClipboard();
    }
  }

  public static int Main(string[] args) {
    Console.OutputEncoding = new System.Text.UTF8Encoding(false);
    IntPtr winsta = CreateWindowStation(null, 0, MAXIMUM_ALLOWED, IntPtr.Zero);
    if (winsta == IntPtr.Zero) { Console.Error.WriteLine("CreateWindowStation failed: " + Marshal.GetLastWin32Error()); return 2; }
    IntPtr desktop = IntPtr.Zero;
    try {
      if (!SetProcessWindowStation(winsta)) { Console.Error.WriteLine("SetProcessWindowStation failed: " + Marshal.GetLastWin32Error()); return 3; }
      desktop = CreateDesktop("eve_isolated_probe", null, IntPtr.Zero, 0, MAXIMUM_ALLOWED, IntPtr.Zero);
      if (desktop == IntPtr.Zero) { Console.Error.WriteLine("CreateDesktop failed: " + Marshal.GetLastWin32Error()); return 4; }
      if (!SetThreadDesktop(desktop)) { Console.Error.WriteLine("SetThreadDesktop failed: " + Marshal.GetLastWin32Error()); return 5; }

      NativePaste.WarmClipboardWrite();
      string sample = "Eve isolated probe \\u00e9 \\ud83c\\udf89";
      ClipboardWriteResult first = NativePaste.WriteClipboardText(sample, NativePaste.GetClipboardSequenceNumber(), 0);
      ClipboardWriteResult second = NativePaste.WriteClipboardText(sample, first.Sequence, 0);
      uint seqNow = NativePaste.GetClipboardSequenceNumber();

      // Compare-and-write with a stale sequence must refuse without overwriting.
      ClipboardWriteResult stale = NativePaste.WriteClipboardText("stale overwrite", first.Sequence, 0);

      // A second writer on another thread calls EmptyClipboard() which sends
      // WM_DESTROYCLIPBOARD to our owner window; a pumping owner replies in ~0 ms.
      string readBack = null;
      long emptyMs = -1;
      bool secondOk = false;
      Exception threadError = null;
      Thread writer = new Thread(delegate() {
        try {
          if (!SetThreadDesktop(desktop)) throw new InvalidOperationException("Second SetThreadDesktop failed");
          IntPtr secondHwnd = CreateWindowEx(0, "STATIC", "", 0, 0, 0, 0, 0, HWND_MESSAGE, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
          if (secondHwnd == IntPtr.Zero) throw new InvalidOperationException("Second CreateWindowEx failed");
          try {
            readBack = ReadIsolatedText(secondHwnd);
            if (!NativePaste.OpenClipboard(secondHwnd)) throw new InvalidOperationException("Second OpenClipboard failed");
            try {
              Stopwatch sw = Stopwatch.StartNew();
              secondOk = NativePaste.EmptyClipboard();
              sw.Stop();
              emptyMs = sw.ElapsedMilliseconds;
            } finally {
              NativePaste.CloseClipboard();
            }
          } finally {
            DestroyWindow(secondHwnd);
          }
        } catch (Exception ex) {
          threadError = ex;
        }
      });
      writer.Start();
      writer.Join(10000);
      if (threadError != null) { Console.Error.WriteLine(threadError.ToString()); return 6; }

      JavaScriptSerializer serializer = new JavaScriptSerializer();
      Dictionary<string, object> output = new Dictionary<string, object>();
      output["firstStatus"] = first.Status;
      output["secondStatus"] = second.Status;
      output["secondSequence"] = second.Sequence;
      output["seqNow"] = seqNow;
      output["staleStatus"] = stale.Status;
      output["readBack"] = readBack;
      output["secondOk"] = secondOk;
      output["emptyMs"] = emptyMs;
      Console.WriteLine(serializer.Serialize(output));
      return 0;
    } finally {
      if (desktop != IntPtr.Zero) CloseDesktop(desktop);
      CloseWindowStation(winsta);
    }
  }
}
`;

test.skipIf(process.platform !== 'win32')('real Win32 write in an isolated window station pumps WM_DESTROYCLIPBOARD so a second writer completes immediately', () => {
  const runnerCsPath = join(tempDir, 'isolated-probe-runner.cs');
  const isolatedExe = join(tempDir, 'isolated-probe.exe');
  writeFileSync(runnerCsPath, ISOLATED_WINSTA_RUNNER_CS, 'utf8');
  buildPasteHelper({
    sourcePath: PASTE_HELPER_SOURCE,
    extraSources: [runnerCsPath],
    mainType: 'IsolatedClipboardProbeRunner',
    outputPath: isolatedExe,
    force: true,
  });
  const result = Bun.spawnSync([isolatedExe], { windowsHide: true });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const output = JSON.parse(result.stdout.toString().trim()) as Record<string, unknown>;
  expect(output.firstStatus).toBe('written');
  expect(output.secondStatus).toBe('written');
  expect(output.secondSequence).toBe(output.seqNow);
  expect(Number(output.secondSequence)).toBeGreaterThan(0);
  expect(output.staleStatus).toBe('changed');
  expect(output.readBack).toBe('Eve isolated probe \u00e9 \ud83c\udf89');
  expect(output.secondOk).toBe(true);
  // Without a pumping owner thread, EmptyClipboard stalls ~5000 ms on WM_DESTROYCLIPBOARD.
  expect(Number(output.emptyMs)).toBeLessThan(500);
});
