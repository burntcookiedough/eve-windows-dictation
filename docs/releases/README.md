# Release notes format

See [release gates](../development/release-gates.md) for the tiered beta, RC, and stable acceptance gates. Record each release's download and unpacked sizes in [release sizes](release-sizes.md). Growth above 5% over the previous release needs review.

Release notes from `v0.9.0-beta.2` forward separate plain-language user changes from technical verification evidence. Older published release notes (`v0.9.0-beta.1` and earlier) are retained as published historical records.

## Guidelines

- **`## What's new`**: Up to five short, plain-language, user-facing bullets summarizing fixes and changes users will notice. Avoid internal gate IDs, test-harness jargon, and raw metric tables here, and end with a link to `[Verification](#verification)`.
- **`## Upgrade`**: Plain-language upgrade steps, required internet access, model/GPU-pack reuse notes, and compatibility boundaries when applicable.
- **`## Unsigned <channel> and Windows SmartScreen`**: Checksum verification steps (`Get-FileHash` against `SHA256SUMS.txt`) while the installer remains unsigned.
- **`## Verification`**: Acceptance evidence (installer lifecycle, History retention, simulated/physical runs, checksum/manifest checks, post-publication upgrade checks) and known limitations or pending live checks.

## Template

```markdown
# Eve v<version> release notes

**Channel:** Published Windows <alpha|beta|stable> <pre-release|release>.

[Download the Windows web installer](https://github.com/burntcookiedough/eve-windows-dictation/releases/download/v<version>/Eve.Web.Setup.<version>.exe) · [GitHub <pre-release|release>](https://github.com/burntcookiedough/eve-windows-dictation/releases/tag/v<version>)

## What's new

- <Plain-language, user-facing change 1 (up to 5 bullets total).>
- <Plain-language, user-facing change 2.>

See [Verification](#verification) for acceptance evidence and known limitations.

## Upgrade from v<previous-version>

Run the Windows x64 web installer in the same Windows account to keep your settings
and History. Eve can reuse a compatible NVIDIA GPU pack. The web installer needs
internet access; model weights and the optional NVIDIA GPU pack are separate
downloads on a fresh install.

## Unsigned <channel> and Windows SmartScreen

The web installer is unsigned. Windows SmartScreen may show “Windows protected
your PC” and ask for confirmation.

Download the installer and `SHA256SUMS.txt` from the official GitHub release. In
PowerShell, from the download folder, run
`Get-FileHash -Algorithm SHA256 -LiteralPath '.\Eve.Web.Setup.<version>.exe'`.
Compare the hash with the entry for that installer in `SHA256SUMS.txt`. If they
match and SmartScreen shows the warning, select **More info** → **Run anyway**.
[Eve releases](https://github.com/burntcookiedough/eve-windows-dictation/releases)

## Verification

### Acceptance evidence

- <Exact installer lifecycle, History retention, and simulated/physical check summaries.>
- <Artifact and checksum verification summary for the three release assets.>

### Known limitations

- <Measured target misses with scope and context.>
- <Pending live or hardware checks.>
```
