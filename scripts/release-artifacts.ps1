[CmdletBinding()]
param(
  [ValidateSet('Create','Verify','VerifyRelease')][string]$Mode = 'Verify',
  [Parameter(Mandatory=$true)][string]$ArtifactDir,
  [string]$ExpectedTag,
  [string]$ExpectedCommit,
  [string]$ExpectedManifestSha256,
  [string]$ExpectedChecksumsSha256,
  [switch]$AllowUnsigned
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$dir = (Resolve-Path $ArtifactDir).Path
if ($ExpectedTag -cnotmatch '^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$') {
  throw 'ExpectedTag must be an exact v-prefixed semantic version.'
}
$version = $Matches[1]
if ($Mode -ne 'VerifyRelease' -and $ExpectedCommit -cnotmatch '^[0-9a-f]{40}$') {
  throw 'ExpectedCommit must be a lowercase 40-character SHA.'
}
if ($Mode -eq 'Verify' -and $ExpectedManifestSha256 -notmatch '^[0-9a-fA-F]{64}$') {
  throw 'ExpectedManifestSha256 must be 64 hex characters.'
}
if ($Mode -eq 'VerifyRelease' -and $ExpectedChecksumsSha256 -notmatch '^[0-9a-fA-F]{64}$') {
  throw 'ExpectedChecksumsSha256 must be 64 hex characters.'
}

$binaryNames = @("Eve.Web.Setup.$version.exe", "murmur-$version-x64.nsis.7z")
$releaseNames = @($binaryNames + 'SHA256SUMS.txt')
$manifest = Join-Path $dir "eve-v$version-artifact-manifest.json"
$manifestLeaf = Split-Path $manifest -Leaf
$requiredNames = if ($Mode -eq 'Verify') { @($releaseNames + $manifestLeaf) } else { $releaseNames }

$files = @(Get-ChildItem $dir -File)
$actual = @($files.Name | Sort-Object -CaseSensitive)
$expected = @($requiredNames | Sort-Object -CaseSensitive)
if ((Compare-Object $actual $expected -CaseSensitive)) {
  throw "Release asset allowlist mismatch. Expected exactly: $($requiredNames -join ', ')"
}
foreach ($file in $files) {
  if ($file.Length -ge 2100000000) { throw "Asset exceeds 2.10 GB safety ceiling: $($file.Name)" }
}
$payload = Get-Item (Join-Path $dir "murmur-$version-x64.nsis.7z")
if ($payload.Length -ge 2050000000) {
  throw "NSIS-web payload exceeds 2.05 GB release target: $($payload.Name)"
}

function Assert-ChecksumsFile {
  $checksumsPath = Join-Path $dir 'SHA256SUMS.txt'
  $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
  $parsed = @{}
  foreach ($line in @(Get-Content -LiteralPath $checksumsPath)) {
    if ($line -notmatch '^([0-9a-fA-F]{64}) \*?(.+)$') {
      throw 'Malformed SHA256 checksum line.'
    }
    $hash = $Matches[1].ToLowerInvariant()
    $name = $Matches[2]
    if ($name -cnotin $binaryNames -or -not $seen.Add($name)) {
      throw "Unexpected or duplicate SHA256 checksum entry: $name"
    }
    $actualHash = (Get-FileHash -LiteralPath (Join-Path $dir $name) -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $hash) {
      throw "SHA256 checksum mismatch: $name"
    }
    $parsed[$name] = $hash
  }
  if ($seen.Count -ne $binaryNames.Count) {
    throw 'SHA256SUMS.txt is missing one or more required release files.'
  }
  return $parsed
}

function Assert-WrapperSignature {
  $wrapper = Join-Path $dir "Eve.Web.Setup.$version.exe"
  $signature = Get-AuthenticodeSignature $wrapper
  if ($AllowUnsigned) {
    if ($signature.Status -ne 'NotSigned') {
      throw "Expected intentionally unsigned wrapper, got $($signature.Status)."
    }
  } elseif ($signature.Status -ne 'Valid') {
    throw "Authenticode must be Valid when allow_unsigned=false; got $($signature.Status)."
  }
}

if ($Mode -eq 'Create') {
  $null = Assert-ChecksumsFile
  $entries = @(foreach ($name in $releaseNames) {
    $f = Get-Item (Join-Path $dir $name)
    [ordered]@{
      name = $f.Name
      bytes = $f.Length
      sha256 = (Get-FileHash $f -Algorithm SHA256).Hash.ToLowerInvariant()
    }
  })
  [ordered]@{
    schema = 1
    tag = $ExpectedTag
    commit = $ExpectedCommit
    version = $version
    assets = $entries
  } | ConvertTo-Json -Depth 5 | Set-Content $manifest -Encoding utf8
  return
}

if ($Mode -eq 'VerifyRelease') {
  $checksumsHash = (Get-FileHash -LiteralPath (Join-Path $dir 'SHA256SUMS.txt') -Algorithm SHA256).Hash
  if ($checksumsHash -ne $ExpectedChecksumsSha256.ToUpperInvariant()) {
    throw 'SHA256SUMS.txt SHA-256 mismatch.'
  }
  $null = Assert-ChecksumsFile
  Assert-WrapperSignature
  return
}

if (!(Test-Path $manifest)) { throw 'Manifest is missing.' }
if ((Get-FileHash $manifest -Algorithm SHA256).Hash -ne $ExpectedManifestSha256.ToUpperInvariant()) {
  throw 'Manifest SHA-256 mismatch.'
}
$data = Get-Content $manifest -Raw | ConvertFrom-Json
if ($data.schema -ne 1 -or $data.tag -cnotmatch '^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$' -or
    $data.commit -cnotmatch '^[0-9a-f]{40}$' -or $data.version -cnotmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$' -or
    $data.tag -cne $ExpectedTag -or $data.commit -cne $ExpectedCommit -or $data.version -cne $version) {
  throw 'Manifest schema, format, tag, commit, or version mismatch.'
}
$manifestNames = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
foreach ($entry in $data.assets) {
  if (-not $manifestNames.Add([string]$entry.name) -or $entry.name -cnotin $releaseNames -or
      [string]$entry.sha256 -cnotmatch '^[0-9a-f]{64}$' -or [int64]$entry.bytes -lt 0) {
    throw 'Manifest asset entry is malformed.'
  }
  $f = Get-Item (Join-Path $dir $entry.name)
  if ($f.Length -ne $entry.bytes -or (Get-FileHash $f -Algorithm SHA256).Hash.ToLowerInvariant() -ne $entry.sha256) {
    throw "Hash or byte mismatch: $($entry.name)"
  }
}
if ($manifestNames.Count -ne $releaseNames.Count) {
  throw 'Manifest asset count mismatch.'
}
$checksums = Assert-ChecksumsFile
foreach ($name in $binaryNames) {
  $entry = $data.assets | Where-Object name -ceq $name
  if ($checksums[$name] -ne [string]$entry.sha256) {
    throw 'SHA256 checksum does not match manifest.'
  }
}
Assert-WrapperSignature
