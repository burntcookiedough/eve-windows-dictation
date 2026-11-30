import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildForegroundSnapshotScript, buildPersistentPasteScript, buildSendInputScriptContent, PasteAbortCode } from '../src/main/services/paste-helper-script.js';

// Simulated Win32 state. No clipboard, process or keystroke reaches Windows.
const NATIVE_STATE = `
  public static bool TargetExists = true;
  public static bool CanActivate = true;
  public static bool Iconic = false;
  public static long ForegroundAfterRestore = 0;
  public static uint SequenceNow = 77;
  public static int FormatCount = 1;
  public static int CountError = 0;
  public static bool ClipboardHeld = false;
  public static uint ClipboardOpens = 0;
  public static IntPtr Foreground = new IntPtr(12345);
  public static int InputsAccepted = -1;
  public static uint KeysSent = 0;
  public static uint Restores = 0;
  public static uint Activations = 0;
  public const uint TargetProcess = 0xFFFFFFFC;
  public static bool TargetReadable = true;
  public static bool OwnReadable = true;
  public static int TargetIntegrity = 0x2000;
  public static int OwnIntegrity = 0x2000;`;

// Win32 imports replaced by the state above. GetTokenInformation writes a
// TOKEN_MANDATORY_LABEL whose SID (S-1-16-RID) follows it in the same buffer.
const NATIVE_API: Record<string, string> = {
  SendInput: 'uint accepted = InputsAccepted < 0 ? nInputs : (uint)InputsAccepted; KeysSent += accepted; return accepted;',
  SetForegroundWindow: 'Activations++; if (CanActivate) Foreground = hWnd; return CanActivate;',
  IsWindow: 'return TargetExists;',
  ShowWindow: 'Restores++; if (ForegroundAfterRestore != 0) Foreground = new IntPtr(ForegroundAfterRestore); return true;',
  GetForegroundWindow: 'return Foreground;',
  IsIconic: 'return Iconic;',
  GetClipboardSequenceNumber: 'return SequenceNow;',
  CountClipboardFormats: 'return FormatCount;',
  SetLastError: '',
  OpenClipboard: 'if (ClipboardHeld) return false; ClipboardOpens++; return true;',
  CloseClipboard: 'ClipboardOpens--; return true;',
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
};

function stubNative(script: string, overrides: Record<string, string> = {}): string {
  const api = { ...NATIVE_API, ...overrides };
  const stubbed = script.replace(/  \[DllImport[^\n]+\n  public static extern (\w+) (\w+)(\([^\n]*\));/g,
    (_original, type, name, parameters) => {
      if (!(name in api)) throw new Error(`Missing stub for ${name}`);
      return `  public static ${type} ${name}${parameters} { ${api[name]} }`;
    }).replace('public class NativePaste {', `public class NativePaste {${NATIVE_STATE}`)
    // The last Win32 error comes from the simulated state as well.
    .replace('private static int LastWin32Error() { return Marshal.GetLastWin32Error(); }',
      'private static int LastWin32Error() { return CountError; }');
  expect(stubbed).toContain('return CountError;');
  expect(stubbed).not.toContain('[DllImport');
  return stubbed;
}

const stubNativePaste = (script: string) => stubNative(script);

function runNativePaste(body: string) {
  const native = buildSendInputScriptContent().match(/Add-Type @"[\s\S]+?\n"@/)?.[0];
  if (!native) throw new Error('Missing native paste type');
  return Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(`$ErrorActionPreference = 'Stop'\n${stubNativePaste(native)}\n${body}`, 'utf16le').toString('base64'),
  ], { windowsHide: true });
}

test.skipIf(process.platform !== 'win32')('native paste treats a vanished target as a foreground refusal before input', () => {
  const result = runNativePaste(`
[NativePaste]::TargetExists = $false
[NativePaste]::Paste(12345, 77, [long]::MaxValue, [long]::MaxValue, 23456)
[NativePaste]::KeysSent
`);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\s+/)).toEqual([String(PasteAbortCode.ForegroundChanged), '0']);
});

// Window 12345 had focus at keydown. 23456 is another window.
const past = '([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 1)';
test.skipIf(process.platform !== 'win32').each([
  ['the keydown window is still foreground after the activation window', 12345, past, 0, 0, 4, 0],
  ['the user is still where they were at stop, within the activation window', 23456, '[long]::MaxValue', 23456, 0, 4, 1],
  ['the activation window has passed', 23456, past, 23456, PasteAbortCode.ForegroundChanged, 0, 0],
  ['the foreground changed after stop', 23456, '[long]::MaxValue', 34567, PasteAbortCode.ForegroundChanged, 0, 0],
  ['the stop-time foreground is unknown', 23456, '[long]::MaxValue', 0, PasteAbortCode.ForegroundChanged, 0, 0],
] as const)('native paste when %s', (_case, foreground, activationDeadline, stopForeground, code, keys, activations) => {
  const result = runNativePaste(`
[NativePaste]::Foreground = New-Object IntPtr ${foreground}
[NativePaste]::Paste(12345, 77, [long]::MaxValue, ${activationDeadline}, ${stopForeground})
[NativePaste]::KeysSent
[NativePaste]::Activations
`);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\s+/)).toEqual([String(code), String(keys), String(activations)]);
});

test.skipIf(process.platform !== 'win32')('the paste helper reads the clipboard sequence once before Ready, so the first request is warm', () => {
  // The sequence stub only reports that it ran.
  const script = stubNative(buildPersistentPasteScript(), {
    GetClipboardSequenceNumber: 'Console.Error.WriteLine("EVE_TEST_SEQUENCE_READ"); return 77;',
  });
  const run = (requests: string[]) => {
    const result = Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], {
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
}, 60_000);

test.skipIf(process.platform !== 'win32').each([
  ['brings the keydown window back while the user is where they were at stop', 23456, { type: 'pasted' }],
  ['refuses once the foreground has changed since stop', 34567, { type: 'aborted', code: PasteAbortCode.ForegroundChanged }],
] as const)('the persistent helper %s', (_case, stopForegroundHandle, outcome) => {
  // Window 23456 is foreground; 12345 had focus at keydown. No input reaches Windows.
  const script = stubNative(buildPersistentPasteScript())
    .replace('public static IntPtr Foreground = new IntPtr(12345);', 'public static IntPtr Foreground = new IntPtr(23456);');
  const far = Date.now() + 60_000;
  const requests = [
    { id: 1, type: 'paste', targetWindowHandle: 12345, clipboardSequence: 77, deadlineUnixMs: far, activationDeadlineUnixMs: far, stopForegroundHandle },
    { id: 1, type: 'commit' },
  ];
  const result = Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {
    stdin: Buffer.from(requests.map(request => JSON.stringify(request) + '\n').join('')), windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\r?\n/).map(line => JSON.parse(line)))
    .toEqual([{ id: 1, type: 'prepared' }, { id: 1, ...outcome }]);
}, 60_000);

test.skipIf(process.platform !== 'win32').each([
  ['the user moves on during the restore', 34567, PasteAbortCode.ForegroundChanged, 0, 0],
  ['the restore itself brings the keydown window forward', 12345, 0, 4, 1],
  ['the user stays put during the restore', 0, 0, 4, 1],
] as const)('a minimized keydown window rechecks activation when %s', (_case, foregroundAfterRestore, code, keys, activations) => {
  // Window 23456 was foreground at stop and still is when the paste starts.
  const result = runNativePaste(`
[NativePaste]::Foreground = New-Object IntPtr 23456
[NativePaste]::Iconic = $true
[NativePaste]::ForegroundAfterRestore = ${foregroundAfterRestore}
[NativePaste]::Paste(12345, 77, [long]::MaxValue, [long]::MaxValue, 23456)
[NativePaste]::KeysSent
[NativePaste]::Restores
[NativePaste]::Activations
`);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\s+/)).toEqual([String(code), String(keys), '1', String(activations)]);
});

test.skipIf(process.platform !== 'win32').each([
  ['the keydown window is foreground', 12345],
  ['the keydown window must be brought back', 23456],
] as const)('native paste refuses an expected clipboard sequence of 0 when %s', (_case, foreground) => {
  // Windows also reports 0 before the session's first write, so 0 never proves ownership.
  const result = runNativePaste(`
[NativePaste]::SequenceNow = 0
[NativePaste]::Foreground = New-Object IntPtr ${foreground}
[NativePaste]::Paste(12345, 0, [long]::MaxValue, [long]::MaxValue, 23456)
[NativePaste]::KeysSent
[NativePaste]::Activations
`);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\s+/)).toEqual([String(PasteAbortCode.ClipboardChanged), '0', '0']);
});

test.skipIf(process.platform !== 'win32').each([
  ['brings the keydown window back while the user stays put', 23456, 0],
  ['refuses once the foreground has changed since stop', 34567, PasteAbortCode.ForegroundChanged],
] as const)('the one-shot script binds its named parameters and %s', (_case, stopForegroundHandle, exitCode) => {
  // Run the shipped one-shot script with -File, as the fallback does.
  const directory = mkdtempSync(join(tmpdir(), 'eve-one-shot-'));
  try {
    const path = join(directory, 'paste-sendinput.ps1');
    writeFileSync(path, stubNativePaste(buildSendInputScriptContent())
      .replace('public static IntPtr Foreground = new IntPtr(12345);', 'public static IntPtr Foreground = new IntPtr(23456);'), 'utf8');
    const far = String(Date.now() + 60_000);
    const result = Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path,
      '-TargetWindowHandle', '12345', '-ClipboardSequence', '77', '-DeadlineUnixMs', far,
      '-ActivationDeadlineUnixMs', far, '-StopForegroundHandle', String(stopForegroundHandle)], { windowsHide: true });
    expect(result.exitCode, result.stderr.toString()).toBe(exitCode);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);

// Window 12345 had focus at keydown. 23456 was foreground at stop.
test.skipIf(process.platform !== 'win32').each([
  ['an admin window is foreground', 12345, 'TargetIntegrity = 0x3000', PasteAbortCode.TargetElevated, 0, 0],
  ['an admin window would need to be brought back', 23456, 'TargetIntegrity = 0x3000', PasteAbortCode.TargetElevated, 0, 0],
  ['the target integrity level cannot be read', 12345, 'TargetReadable = $false', PasteAbortCode.TargetUnverified, 0, 0],
  ['Eve cannot read its own integrity level', 12345, 'OwnReadable = $false; [NativePaste]::TargetIntegrity = 0x1000', PasteAbortCode.TargetUnverified, 0, 0],
  ['the target runs at a lower integrity level', 12345, 'TargetIntegrity = 0x1000', 0, 4, 0],
  ['Eve runs as administrator and the target does not', 12345, 'OwnIntegrity = 0x3000', 0, 4, 0],
  ['Eve and an admin target both run as administrator', 12345, 'OwnIntegrity = 0x3000; [NativePaste]::TargetIntegrity = 0x3000', 0, 4, 0],
] as const)('native paste when %s', (_case, foreground, setup, code, keys, activations) => {
  const result = runNativePaste(`
[NativePaste]::${setup}
[NativePaste]::Foreground = New-Object IntPtr ${foreground}
[NativePaste]::Paste(12345, 77, [long]::MaxValue, [long]::MaxValue, 23456)
[NativePaste]::KeysSent
[NativePaste]::Activations
`);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\s+/)).toEqual([String(code), String(keys), String(activations)]);
});

test.skipIf(process.platform !== 'win32')('native paste reports a send that Windows inserted no keys for as not pasted', () => {
  const result = runNativePaste(`
[NativePaste]::InputsAccepted = 0
[NativePaste]::Paste(12345, 77, [long]::MaxValue, [long]::MaxValue, 23456)
`);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim()).toBe(String(PasteAbortCode.InputBlocked));
});

test.skipIf(process.platform !== 'win32')('the persistent helper never reports a refused or partial send as pasted', () => {
  // Request 1 targets an admin window, 2 gets no keys inserted, 3 gets half of them.
  const script = stubNative(buildPersistentPasteScript(), {
    GetTokenInformation: NATIVE_API.GetTokenInformation!.replace('TargetIntegrity : OwnIntegrity', 'Requests == 1 ? 0x3000 : 0x2000 : OwnIntegrity'),
    SendInput: 'uint accepted = Requests == 2 ? 0u : 2u; KeysSent += accepted; return accepted;',
    GetClipboardSequenceNumber: 'return 77;',
    IsWindow: 'Requests++; return true;',
  }).replace('public class NativePaste {', 'public class NativePaste {\n  public static int Requests = 0;');
  const far = Date.now() + 60_000;
  const requests = [1, 2, 3].flatMap(id => [
    { id, type: 'paste', targetWindowHandle: 12345, clipboardSequence: 77, deadlineUnixMs: far, activationDeadlineUnixMs: far, stopForegroundHandle: 23456 },
    { id, type: 'commit' },
  ]);
  const result = Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {
    stdin: Buffer.from(requests.map(request => JSON.stringify(request) + '\n').join('')), windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const replies = result.stdout.toString().trim().split(/\r?\n/).map(line => JSON.parse(line));
  expect(replies.filter(reply => reply.type !== 'prepared').map(({ error: _error, ...reply }) => reply)).toEqual([
    { id: 1, type: 'aborted', code: PasteAbortCode.TargetElevated },
    { id: 2, type: 'aborted', code: PasteAbortCode.InputBlocked },
    { id: 3, type: 'failed' },
  ]);
}, 60_000);

test.skipIf(process.platform !== 'win32')('the persistent helper counts clipboard formats without reading the clipboard', () => {
  const script = stubNative(buildPersistentPasteScript(), { CountClipboardFormats: 'return 0;' });
  const result = Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {
    stdin: Buffer.from('{"id":1,"type":"formats"}\n'), windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString().trim())).toEqual({ id: 1, type: 'formats', formats: 0 });
}, 60_000);

test.skipIf(process.platform !== 'win32')('the one-shot script exits with the admin-window code', () => {
  const directory = mkdtempSync(join(tmpdir(), 'eve-one-shot-'));
  try {
    const path = join(directory, 'paste-sendinput.ps1');
    writeFileSync(path, stubNativePaste(buildSendInputScriptContent())
      .replace('public static int TargetIntegrity = 0x2000;', 'public static int TargetIntegrity = 0x3000;'), 'utf8');
    const far = String(Date.now() + 60_000);
    const result = Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path,
      '-TargetWindowHandle', '12345', '-ClipboardSequence', '77', '-DeadlineUnixMs', far,
      '-ActivationDeadlineUnixMs', far, '-StopForegroundHandle', '23456'], { windowsHide: true });
    expect(result.exitCode, result.stderr.toString()).toBe(PasteAbortCode.TargetElevated);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);

test.skipIf(process.platform !== 'win32').each([
  ['an empty clipboard', 'FormatCount = 0', 0],
  ['two formats', 'FormatCount = 2', 2],
  ['a failed count', 'FormatCount = 0; [NativePaste]::CountError = 5', -1],
] as const)('the native format count reports %s', (_case, setup, expected) => {
  const result = runNativePaste(`
[NativePaste]::${setup}
[NativePaste]::CountFormats()
`);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim()).toBe(String(expected));
});

test.skipIf(process.platform !== 'win32').each([
  ['nobody holds the clipboard', '$false', 'True'],
  ['another app holds the clipboard', '$true', 'False'],
] as const)('the native lock probe reports free when %s and leaves it closed', (_case, held, free) => {
  const result = runNativePaste(`
[NativePaste]::ClipboardHeld = ${held}
[NativePaste]::ClipboardFree()
[NativePaste]::ClipboardOpens
`);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\s+/)).toEqual([free, '0']);
});

test.skipIf(process.platform !== 'win32')('the persistent helper answers the lock probe and a failed format count', () => {
  const script = stubNative(buildPersistentPasteScript())
    .replace('public static int CountError = 0;', 'public static int CountError = 5;')
    .replace('public static int FormatCount = 1;', 'public static int FormatCount = 0;');
  const result = Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {
    stdin: Buffer.from('{"id":1,"type":"free"}\n{"id":2,"type":"formats"}\n'), windowsHide: true,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\r?\n/).map(line => JSON.parse(line))).toEqual([
    { id: 1, type: 'free', free: true }, { id: 2, type: 'formats', formats: -1 },
  ]);
}, 60_000);

test.each([
  ['paste', buildPersistentPasteScript],
  ['snapshot', buildForegroundSnapshotScript],
] as const)('the %s helper launch fits the Windows command line with room to grow', (_channel, build) => {
  const script = build();
  const commandLine = `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
  expect(commandLine.length).toBeLessThan(32_767 - 4096);
  expect(script).not.toMatch(/^[ 	]*\/\//m);
});
