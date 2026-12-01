// Builds the unsigned nsis-web installer for installer visual capture.
//
// Run from app/ after `bun run build`. Usage:
//   node ../scripts/installer-visual-build.cjs <payload-url-base> <defines-out.jsonl>
//
// The only change from the release configuration is nsisWeb.appPackageUrl, so
// the stub downloads its payload from a local throttled server and the capture
// can see the download. The NSIS defines of every makensis pass are written to
// <defines-out.jsonl> so the identity (GUID, appId, registry keys, install
// directory) can be compared with the release configuration.
'use strict';

const { createHash } = require('node:crypto');
const { appendFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const [payloadBase, definesOut] = process.argv.slice(2);
if (!payloadBase || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(payloadBase) || !definesOut) {
  console.error('usage: installer-visual-build.cjs http://127.0.0.1:<port>/ <defines-out.jsonl>');
  process.exit(2);
}

const appRequire = createRequire(path.join(process.cwd(), 'package.json'));
const pkg = appRequire('./package.json');
if (pkg.name !== 'murmur' || !pkg.build || pkg.build.win.target !== 'nsis-web') {
  console.error('Run this from the Eve app directory.');
  process.exit(2);
}
// electron-builder first: loading NsisTarget on its own trips a circular import.
const builder = appRequire('electron-builder');
const { NsisTarget } = appRequire('app-builder-lib/out/targets/nsis/NsisTarget');

writeFileSync(definesOut, '');
const executeMakensis = NsisTarget.prototype.executeMakensis;
NsisTarget.prototype.executeMakensis = function recordDefines(defines, commands, script, opts) {
  appendFileSync(definesOut, `${JSON.stringify({
    pass: 'BUILD_UNINSTALLER' in defines ? 'uninstaller' : 'installer',
    defines,
    scriptSha256: createHash('sha256').update(script).digest('hex'),
  })}\n`);
  return executeMakensis.call(this, defines, commands, script, opts);
};

const payloadName = `murmur-${pkg.version}-x64.nsis.7z`;
builder
  .build({
    win: ['nsis-web'],
    publish: 'never',
    config: {
      win: { signExecutable: false },
      nsisWeb: { appPackageUrl: `${payloadBase}${payloadName}` },
    },
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
