# Syncs the shared transcript page (Mac agent-link WebTranscript build output)
# into src/AgentLink.App/Transcript and stamps provenance in source.json.
#
#   sync-transcript.ps1              sync when drifted, verify integrity always
#   sync-transcript.ps1 -Check       verify only; exits 1 on drift or corruption
#   sync-transcript.ps1 -Source <dir>  override the source Conversation/ dir
#                                     (or set AGENT_LINK_TRANSCRIPT_SRC)
#
# The Mac build writes resource-manifest.json with per-file SHA-256s for every
# bundle output — this script uses it as the integrity anchor: the embedded
# copy must hash-match the manifest, and (when the sibling checkout is present)
# the manifest + files must hash-match the source. Drift then fails loudly at
# build time instead of silently shipping a stale renderer.
[CmdletBinding()]
param(
    [string]$Source,
    [switch]$Check
)
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path $PSScriptRoot -Parent
$dest = Join-Path $repoRoot 'src/AgentLink.App/Transcript'
if (!$Source) {
    $Source = if ($env:AGENT_LINK_TRANSCRIPT_SRC) { $env:AGENT_LINK_TRANSCRIPT_SRC } else {
        Join-Path $repoRoot '..\..\AgentMobileCode\agent-link\Sources\AgentLink\Conversation' }
}
$Source = [IO.Path]::GetFullPath($Source)

# The page files the csproj embeds, plus the manifest itself (the provenance
# anchor that lets -Check verify the committed copy without the source checkout).
$bundleFiles = @('index.html', 'transcript.js', 'transcript.css',
    'THIRD-PARTY-NOTICES.txt', 'LICENSE.markdown-it.txt', 'LICENSE.highlight-js.txt',
    'resource-manifest.json')
$recordFile = 'source.json'

function Get-Sha256([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Test-Bundle([string]$Dir, [string]$Label) {
    # Every manifest output must exist and hash-match — catches a copy that was
    # hand-edited or partially overwritten after the Mac build produced it.
    $manifestPath = Join-Path $Dir 'resource-manifest.json'
    if (!(Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw "$Label lacks resource-manifest.json"
    }
    $manifest = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json
    foreach ($o in $manifest.outputs) {
        $p = Join-Path $Dir $o.path
        if (!(Test-Path -LiteralPath $p -PathType Leaf)) { throw "$Label missing $($o.path)" }
        if ((Get-Sha256 $p) -ne $o.sha256.ToLowerInvariant()) {
            throw "$Label hash mismatch on $($o.path) — the bundle no longer matches its build manifest"
        }
    }
    return $manifest
}

$srcPresent = Test-Path -LiteralPath (Join-Path $Source 'resource-manifest.json') -PathType Leaf

if (!$srcPresent) {
    # Without the sibling checkout the committed copy is all there is — verify
    # it is internally consistent so a corrupt bundle still fails the build.
    # (With a source present the drift comparison below covers this: any
    # mismatch just gets re-copied from the authoritative checkout.)
    if (!$(Test-Path -LiteralPath (Join-Path $dest 'resource-manifest.json') -PathType Leaf)) {
        throw 'embedded bundle lacks resource-manifest.json — sync once on a machine with the Mac checkout'
    }
    $null = Test-Bundle $dest 'embedded bundle'
    foreach ($f in $bundleFiles) {
        if (!(Test-Path -LiteralPath (Join-Path $dest $f) -PathType Leaf)) {
            throw "embedded bundle missing $f"
        }
    }
    Write-Host 'transcript: source checkout not found; embedded bundle integrity OK'
    exit 0
}

$null = Test-Bundle $Source 'source bundle'

$drifted = @()
foreach ($f in $bundleFiles) {
    $s = Join-Path $Source $f
    if (!(Test-Path -LiteralPath $s -PathType Leaf)) { throw "source bundle missing $f" }
    $d = Join-Path $dest $f
    if (!(Test-Path -LiteralPath $d -PathType Leaf) -or (Get-Sha256 $s) -ne (Get-Sha256 $d)) {
        $drifted += $f
    }
}

if ($drifted.Count -eq 0) {
    Write-Host 'transcript: embedded bundle is up to date'
    exit 0
}

if ($Check) {
    Write-Host "transcript: bundle is stale ($($drifted -join ', ')) — run tools/sync-transcript.ps1"
    exit 1
}

New-Item -ItemType Directory -Force -Path $dest | Out-Null
foreach ($f in $bundleFiles) {
    Copy-Item -LiteralPath (Join-Path $Source $f) -Destination (Join-Path $dest $f) -Force
}

# Provenance: which Mac commit (and whether it had uncommitted page changes)
# produced this copy, with the copied hashes for later verification.
$gitSha = ''
$dirty = $false
try {
    $gitSha = (& git -C $Source rev-parse HEAD 2>$null | Select-Object -First 1)
    $dirty = [bool](& git -C $Source status --porcelain -- . 2>$null)
} catch { }
$record = [ordered]@{
    source = $Source
    sourceGitSha = $gitSha
    sourceDirty = $dirty
    manifestSha256 = Get-Sha256 (Join-Path $Source 'resource-manifest.json')
    copiedAt = (Get-Date).ToUniversalTime().ToString('o')
    files = @($bundleFiles | ForEach-Object {
        [ordered]@{ path = $_; sha256 = Get-Sha256 (Join-Path $dest $_) } })
}
[IO.File]::WriteAllText((Join-Path $dest 'source.json'),
    ($record | ConvertTo-Json -Depth 4) + "`n", [Text.UTF8Encoding]::new($false))
$short = if ($gitSha.Length -gt 7) { $gitSha.Substring(0, 7) } else { $gitSha }
Write-Host "transcript: synchronized $($drifted.Count) file(s) from $Source ($short)"
exit 0
