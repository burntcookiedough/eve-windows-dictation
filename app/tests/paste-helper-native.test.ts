import { expect, test } from 'bun:test';
import { buildSendInputScriptContent, PasteAbortCode } from '../src/main/services/paste-helper-script.js';

function runNativePaste(body: string) {
  const api: Record<string, string> = {
    SendInput: 'KeysSent += nInputs; return nInputs;',
    SetForegroundWindow: 'if (CanActivate) Foreground = hWnd; return CanActivate;',
    IsWindow: 'return TargetExists;',
    ShowWindow: 'return true;',
    GetForegroundWindow: 'return Foreground;',
    IsIconic: 'return false;',
    GetClipboardSequenceNumber: 'return 77;',
  };
  const native = buildSendInputScriptContent().match(/Add-Type @"[\s\S]+?\n"@/)?.[0];
  if (!native) throw new Error('Missing native paste type');
  // Run Eve's C# with simulated Win32 state. No clipboard or keystrokes reach Windows.
  const script = native.replace(/  \[DllImport[^\n]+\n  public static extern (\w+) (\w+)(\([^\n]*\));/g,
    (_original, type, name, parameters) => {
      if (!(name in api)) throw new Error(`Missing stub for ${name}`);
      return `  public static ${type} ${name}${parameters} { ${api[name]} }`;
    }).replace('public class NativePaste {', `public class NativePaste {
  public static bool TargetExists = true;
  public static bool CanActivate = true;
  public static IntPtr Foreground = new IntPtr(12345);
  public static uint KeysSent = 0;`);
  expect(script).not.toContain('[DllImport');
  return Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(`$ErrorActionPreference = 'Stop'\n${script}\n${body}`, 'utf16le').toString('base64'),
  ], { windowsHide: true });
}

test.skipIf(process.platform !== 'win32')('native paste treats a vanished target as a foreground refusal before input', () => {
  const result = runNativePaste(`
[NativePaste]::TargetExists = $false
[NativePaste]::Paste(12345, 77, [long]::MaxValue)
[NativePaste]::KeysSent
`);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split(/\s+/)).toEqual([String(PasteAbortCode.ForegroundChanged), '0']);
});
