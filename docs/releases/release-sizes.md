# Release sizes

Measured download and unpacked sizes of published Eve releases. MB means
1,000,000 bytes. Speech models and the optional NVIDIA GPU pack are separate and
not included.

| Release | Web installer (`.exe`) | App payload (`.nsis.7z`) | Unpacked payload | Files | Change from previous row: payload / unpacked |
| --- | ---: | ---: | ---: | ---: | --- |
| [v0.9.0-beta.1](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.1) | 654,631 bytes (0.65 MB) | 212,329,448 bytes (212 MB) | 762,083,598 bytes (762 MB) | 5,229 | First recorded row |
| [v0.9.0-beta.2](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.2) | 654,608 bytes (0.65 MB) | 212,329,965 bytes (212 MB) | 762,087,989 bytes (762 MB) | 5,229 | +517 bytes (under 0.01%) / +4,391 bytes (under 0.01%) |
| [v0.9.0-beta.3](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.3) | 654,634 bytes (0.65 MB) | 212,350,370 bytes (212 MB) | 762,177,017 bytes (762 MB) | 5,229 | +20,405 bytes (under 0.01%) / +89,028 bytes (about 0.01%) |
| [v0.9.0-beta.4](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.4) | 683,199 bytes (0.68 MB) | 212,344,307 bytes (212 MB) | 762,119,746 bytes (762 MB) | 5,230 | -6,063 bytes (under 0.01%) / -57,271 bytes (under 0.01%) |
| [v0.9.0-beta.5](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v0.9.0-beta.5) | 683,651 bytes (0.68 MB) | 211,984,864 bytes (212 MB) | 760,273,726 bytes (760 MB) | 5,190 | −359,443 bytes (about −0.17%) / −1,846,020 bytes (about −0.24%) |

The README, website, and installer dependency reference quote the latest
published row.

The unpacked figure is the sum of the uncompressed file sizes in the app payload. It
is not a measurement of an installed copy: it leaves out anything setup creates,
cluster overhead, temporary space used during setup, and user data.

An earlier September 2026 local build candidate measured 178,040,192 bytes of
payload and 685,812,939 bytes unpacked
([CPU first-run decision](../architecture/eve-cpu-first-run-decision.md)). It was
not a published release, so it is not a row here. beta.2 is about 19% larger as a
download and 11% larger unpacked. The cause of that difference has not been
analyzed.

## Growth review

For each new release, add a row. If the app payload or the unpacked payload grows
by **more than 5%** over the previous release, the growth needs review before
publication. Record the cause and the decision in that release's plan or pull
request. This is a manual check; no CI job enforces it.

## How these were measured

The published assets were downloaded and never run. The `.exe` and `.7z` files
matched each release's `SHA256SUMS.txt`. For beta.5, the unpacked size and file
count come from summing file sizes and counting files in `7z l -slt` output for
`murmur-0.9.0-beta.5-x64.nsis.7z`. For the earlier rows, each payload was extracted
with 7-Zip 25.01 into a new, empty folder. 7-Zip warns that the payload has data after the
end of the archive; extraction succeeded, and for beta.2 and beta.3 `7z t`
reported `Everything is Ok` with the same file count and unpacked size.

[`scripts/measure-package-footprint.ps1`](../../scripts/measure-package-footprint.ps1)
then summed the files. It only reads file sizes; it does not install or launch
anything. From Windows PowerShell at the repository root:

```powershell
$tag = "v0.9.0-beta.5"
$work = Join-Path $env:TEMP "eve-size-$tag"
if (Test-Path -LiteralPath $work) { throw "Use a new, empty folder: $work" }
$assets = New-Item -ItemType Directory (Join-Path $work "assets")
$unpacked = New-Item -ItemType Directory (Join-Path $work "unpacked")

gh release download $tag --dir $assets --pattern "*.nsis.7z" --pattern "*.exe" --pattern "SHA256SUMS.txt"
Get-FileHash -Algorithm SHA256 (Join-Path $assets "*.exe"), (Join-Path $assets "*.7z")
Get-Content (Join-Path $assets "SHA256SUMS.txt")   # the hashes must match

$payload = (Get-ChildItem -LiteralPath $assets -Filter "*.nsis.7z").FullName
& "$env:ProgramFiles\7-Zip\7z.exe" x $payload "-o$unpacked"

./scripts/measure-package-footprint.ps1 -ArtifactDir $assets -InstalledDir $unpacked -AsJson
```

Read `installerArtifacts` for the download sizes and `installed` for the unpacked
bytes and file count. The script calls the second value `installed` because it
measures whatever folder `-InstalledDir` names. Its `totals` section describes
the local source tree and is not part of this record.
