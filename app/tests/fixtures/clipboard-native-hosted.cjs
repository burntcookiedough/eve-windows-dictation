// Never run this clipboard probe on a personal machine.
if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true'
  || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
  throw new Error('Clipboard probe requires disposable hosted Windows.');
}
const { app, clipboard } = require('electron');
const { build } = require('esbuild');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');
const root = path.resolve(process.env.EVE_HOSTED_CLIPBOARD_ROOT);
if (path.dirname(root) !== path.resolve(os.tmpdir())
  || !path.basename(root).startsWith('eve-hosted-clipboard-')) {
  throw new Error('Unexpected hosted clipboard probe directory.');
}
const appDir = path.resolve(__dirname, '../..');
const profile = path.join(root, 'profile');
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

// Another process empties the clipboard. Windows then sends a message to the
// owner window, so a helper that stops pumping messages stalls this call.
async function clearFromAnotherProcess() {
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command',
    'Add-Type -AssemblyName System.Windows.Forms; $watch = [Diagnostics.Stopwatch]::StartNew();'
    + ' [Windows.Forms.Clipboard]::Clear(); $watch.ElapsedMilliseconds'], { windowsHide: true });
  return Number(stdout.trim());
}

let step = 'setup';
app.whenReady().then(async () => {
  const { buildPasteHelper } = await import(pathToFileURL(path.join(appDir, 'scripts/paste-helper-build.js')).href);
  buildPasteHelper();
  const services = path.join(appDir, 'src/main/services');
  const bundle = path.join(root, 'clipboard.cjs');
  await build({
    stdin: {
      contents: "export * from './clipboard'; export { pasteHelper } from './paste-helper';",
      resolveDir: services, loader: 'ts',
    },
    outfile: bundle, bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
    // The bundle must find the helper as the unbundled source does.
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(services, 'paste-helper.ts')).href) },
  });
  const { copyToClipboard, readFromClipboard, pasteHelper } = require(bundle);
  const write = (text, condition) => pasteHelper.writeClipboard(text, condition, Date.now() + 5000);
  try {
    step = 'copy before the helper is ready';
    const marker = 'EVE_ALPHA7_HOSTED_SYNTHETIC_CLIPBOARD';
    assert.equal((await copyToClipboard(marker)).kind, 'copied');
    // Read only after the synthetic write has succeeded; no initial clipboard read.
    assert.equal(await readFromClipboard(), marker);
    assert.ok((await clipboard.read()).some(item => item.types.includes('text/plain')));

    step = 'copy through the helper';
    await pasteHelper.warmUp();
    assert.equal(pasteHelper.pasteWarmup, undefined);
    assert.equal((await copyToClipboard(`${marker}_NATIVE`)).kind, 'copied');
    assert.equal(await readFromClipboard(), `${marker}_NATIVE`);
    const written = await write(`${marker}_WRITE`, 'none');
    assert.equal(written.type, 'written');
    assert.equal(written.sequence, await pasteHelper.clipboardSequence());
    assert.equal(await readFromClipboard(), `${marker}_WRITE`);
    assert.equal((await copyToClipboard('')).kind, 'copied');

    step = 'another process takes the clipboard';
    const before = await write(`${marker}_OWNED`, 'none');
    assert.equal(before.type, 'written');
    assert.ok(await clearFromAnotherProcess() < 1000);

    step = 'a stale sequence is refused';
    // Emptying alone must move the sequence, before any new data is set.
    assert.equal((await write(`${marker}_STALE`, { sequence: before.sequence })).type, 'changed');
    await clipboard.writeText(`${marker}_OTHER`);
    assert.equal((await write(`${marker}_STALE`, { sequence: before.sequence })).type, 'changed');
    assert.equal(await readFromClipboard(), `${marker}_OTHER`);

    step = 'the helper rewrites its own write';
    const first = await write(`${marker}_FIRST`, 'none');
    const started = Date.now();
    const second = await write(`${marker}_SECOND`, 'owned');
    assert.equal(second.type, 'written');
    assert.ok(Date.now() - started < 1000);
    assert.equal(await readFromClipboard(), `${marker}_SECOND`);
    process.stdout.write(`HOSTED_CLIPBOARD_SEQUENCE_DELTA=${second.sequence - first.sequence}\n`);
  } finally {
    pasteHelper.shutdown();
  }
  process.stdout.write('HOSTED_CLIPBOARD_PROOF=passed\n');
  app.quit();
}).catch(() => {
  process.stderr.write(`Hosted synthetic clipboard integration failed: ${step}.\n`);
  app.exit(1);
});
