"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { readFile, rename, rm, writeFile } = require("node:fs/promises");
const { dirname, join } = require("node:path");

const WEB_PACKAGE_TEMPLATE_SHA256 = "2c0c0ab1ce525caf6ef908502d3ec007430986c3022c3987ccfaf021ddabe7b1";

async function wrapWebPackageDownloads() {
  const template = join(dirname(require.resolve("app-builder-lib/package.json")), "templates/nsis/include/webPackage.nsh");
  const source = await readFile(template, "utf8");
  const marker = "; Eve download UI wrapper v3 (before-pack.cjs)\n";
  if (source.startsWith(marker)) return;
  if (source.startsWith("; Eve download UI wrapper")) {
    throw new Error("Reinstall app dependencies to restore the original electron-builder webPackage.nsh before applying the new Eve download UI wrapper.");
  }

  // Pin the exact electron-builder 26.15.3 template. Any upstream change, even to retry options, must be reviewed.
  const sha256 = createHash("sha256").update(source, "utf8").digest("hex");
  if (sha256 !== WEB_PACKAGE_TEMPLATE_SHA256) {
    throw new Error(`Review the Eve download UI wrapper against electron-builder's webPackage.nsh (sha256 ${sha256}).`);
  }
  const calls = /^([ \t]*)(inetc::get[ \t]+[^\r\n]+)\r?$/gm;
  const retryBox = /^([ \t]*Messagebox[ \t]+MB_RETRYCANCEL\|MB_ICONEXCLAMATION[ \t]+"[^"\r\n]+")[ \t]+(IDRETRY[ \t]+download\r?)$/gm;

  // Embedded /TRANSLATE takes eight strings. Progress gets kB then percent; remaining gets time, unit and plural suffix.
  // https://github.com/DigitalMediaServer/NSIS-INetC-plugin/blob/v1.0.5.7/Docs/Inetc/Readme.htm
  const uiOptions = [
    '/BGCOLOR "${EVE_BG_RGB}" /TEXTCOLOR "${EVE_INK_RGB}"',
    '/TRANSLATE "Downloading Eve" "Connecting to download Eve…" second minute hour s',
    '"Downloading Eve · %d kB (%d%%)" " · about %d %s%s left"',
  ].join(" ");

  // Keep the pinned template's silent inetc calls intact; decorate interactive calls and fail closed in silent mode.
  const wrappedCalls = source.replace(calls, (_, indent, call) => [
    "${If} ${Silent}",
    `  ${call}`,
    "${Else}",
    "  Call eveBeginDownload",
    `  ${call.replace(/^inetc::get[ \t]+/, `inetc::get ${uiOptions} `)}`,
    "  Call eveEndDownload",
    "${EndIf}",
  ].map(line => indent + line).join("\n"));
  const wrapped = wrappedCalls.replace(retryBox, "$1 /SD IDCANCEL $2");
  if (wrapped === wrappedCalls) {
    throw new Error("Expected retry Messagebox not found in electron-builder webPackage.nsh.");
  }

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
module.exports.WEB_PACKAGE_TEMPLATE_SHA256 = WEB_PACKAGE_TEMPLATE_SHA256;
