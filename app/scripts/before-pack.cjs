"use strict";

const { randomUUID } = require("node:crypto");
const { readFile, rename, rm, writeFile } = require("node:fs/promises");
const { dirname, join } = require("node:path");

async function wrapWebPackageDownloads() {
  const template = join(dirname(require.resolve("app-builder-lib/package.json")), "templates/nsis/include/webPackage.nsh");
  const source = await readFile(template, "utf8");
  const marker = "; Eve download UI wrapper (before-pack.cjs)\n";
  if (source.startsWith(marker)) return;

  const calls = /^([ \t]*)(inetc::get[ \t]+[^\r\n]+)\r?$/gm;
  const downloads = [...source.matchAll(calls)];
  if (downloads.length === 0 || downloads.some(([, , call]) => !call.endsWith(" /END"))) {
    throw new Error("Review the Eve download UI wrapper against electron-builder's webPackage.nsh.");
  }

  // Keep the pinned template's options and result handling. Only decorate the interactive calls.
  const wrapped = source.replace(calls, (_, indent, call) => [
    "${If} ${Silent}",
    `  ${call}`,
    "${Else}",
    "  Call eveBeginDownload",
    `  ${call.replace(/^inetc::get[ \t]+/, 'inetc::get /BGCOLOR "${EVE_BG_RGB}" /TEXTCOLOR "${EVE_INK_RGB}" ')}`,
    "  Call eveEndDownload",
    "${EndIf}",
  ].map(line => indent + line).join("\n"));

  // Bun can hardlink dependency files to its cache. Replace only this checkout's directory entry.
  const temp = `${template}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, marker + wrapped);
    await rename(temp, template);
  } finally {
    await rm(temp, { force: true });
  }
}

// Preserve ARM64 helper bytes while avoiding filters unsupported by NSIS.
module.exports = async function beforePack(context) {
  if (context.electronPlatformName === "win32") {
    process.env.ELECTRON_BUILDER_7Z_FILTER = "BCJ";
    if (context.targets?.some(target => target.name === "nsis-web")) await wrapWebPackageDownloads();
  }
};
