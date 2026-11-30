import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPersistentPasteScript, buildSendInputScriptContent, PasteAbortCode } from '../src/main/services/paste-helper-script.js';

// Replaces Eve's Win32 imports with simulated state. No clipboard or keystrokes reach Windows.
function stubNativePaste(script: string): string {
  const api: Record<string, string> = {
    SendInput: 'KeysSent += nInputs; return nInputs;',
    SetForegroundWindow: 'Activations++; if (CanActivate) Foreground = hWnd; return CanActivate;',
    IsWindow: 'return TargetExists;',
    ShowWindow: 'Restores++; if (ForegroundAfterRestore != 0) Foreground = new IntPtr(ForegroundAfterRestore); return true;',
    GetForegroundWindow: 'return Foreground;',
    IsIconic: 'return Iconic;',
    GetClipboardSequenceNumber: 'return SequenceNow;',
  };
  const stubbed = script.replace(/  \[DllImport[^\n]+\n  public static extern (\w+) (\w+)(\([^\n]*\));/g,
    (_original, type, name, parameters) => {
      if (!(name in api)) throw new Error(`Missing stub for ${name}`);
      return `  public static ${type} ${name}${parameters} { ${api[name]} }`;
    }).replace('public class NativePaste {', `public class NativePaste {
  public static bool TargetExists = true;
  public static bool CanActivate = true;
  public static bool Iconic = false;
  public static long ForegroundAfterRestore = 0;
  public static uint SequenceNow = 77;
  public static IntPtr Foreground = new IntPtr(12345);
  public static uint KeysSent = 0;
  public static uint Restores = 0;
  public static uint Activations = 0;`);
  expect(stubbed).not.toContain('[DllImport');
  return stubbed;
}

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
  // Stub every Win32 call; the sequence stub only reports that it ran.
  const api: Record<string, string> = {
    SendInput: 'return 0;',
    SetForegroundWindow: 'return false;',
    IsWindow: 'return false;',
    ShowWindow: 'return false;',
    GetForegroundWindow: 'return IntPtr.Zero;',
    IsIconic: 'return false;',
    GetClipboardSequenceNumber: 'Console.Error.WriteLine("EVE_TEST_SEQUENCE_READ"); return 77;',
  };
  const script = buildPersistentPasteScript().replace(/  \[DllImport[^\n]+\n  public static extern (\w+) (\w+)(\([^\n]*\));/g,
    (_original, type, name, parameters) => {
      if (!(name in api)) throw new Error(`Missing stub for ${name}`);
      return `  public static ${type} ${name}${parameters} { ${api[name]} }`;
    });
  expect(script).not.toContain('[DllImport');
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
  const api: Record<string, string> = {
    SendInput: 'return nInputs;',
    SetForegroundWindow: 'Foreground = hWnd; return true;',
    IsWindow: 'return true;',
    ShowWindow: 'return true;',
    GetForegroundWindow: 'return Foreground;',
    IsIconic: 'return false;',
    GetClipboardSequenceNumber: 'return 77;',
  };
  const script = buildPersistentPasteScript().replace(/  \[DllImport[^\n]+\n  public static extern (\w+) (\w+)(\([^\n]*\));/g,
    (_original, type, name, parameters) => `  public static ${type} ${name}${parameters} { ${api[name]} }`)
    .replace('public class NativePaste {', 'public class NativePaste {\n  public static IntPtr Foreground = new IntPtr(23456);');
  expect(script).not.toContain('[DllImport');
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
