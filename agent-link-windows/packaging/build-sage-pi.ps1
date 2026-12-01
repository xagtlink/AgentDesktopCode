param(
    [Parameter(Mandatory=$true)][string]$Worker,
    [Parameter(Mandatory=$true)][string]$NodeArchive,
    [Parameter(Mandatory=$true)][string]$MinGitArchive,
    [Parameter(Mandatory=$true)][string]$Output
)
$ErrorActionPreference = 'Stop'
if (Test-Path -LiteralPath $Output) { throw 'Choose a fresh output ZIP path.' }
if ((Get-FileHash -LiteralPath $NodeArchive).Hash -ne '0AE68406B42D7725661DA979B1403EC9926DA205C6770827F33AAC9D8F26E821' -or
    (Get-FileHash -LiteralPath $MinGitArchive).Hash -ne 'E9A9CAD9BE796C049D2BF709AADB728D85615011675B8E0C67548BDA66F30D28') {
    throw 'Expected official Node v24.18.0 Windows x64 and MinGit 2.56.1.2 x64 archives.'
}
$Output = [IO.Path]::GetFullPath($Output)
$build = New-Item -ItemType Directory -Path (Join-Path (Split-Path $Output) ('pi-build-' + [Guid]::NewGuid().ToString('N')))
$bundle = New-Item -ItemType Directory -Path (Join-Path $build 'bundle')
$pi = New-Item -ItemType Directory -Path (Join-Path $bundle 'worker')
foreach ($name in @('package.json','package-lock.json','tsconfig.json','UPSTREAM.lock.json','src')) {
    Copy-Item -LiteralPath (Join-Path $Worker $name) -Destination $pi -Recurse
}
Copy-Item -LiteralPath (Join-Path $Worker '../LICENSE') -Destination (Join-Path $pi 'LICENSE')
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::ExtractToDirectory($NodeArchive, (Join-Path $build 'node'))
[IO.Compression.ZipFile]::ExtractToDirectory($MinGitArchive, (Join-Path $bundle 'git'))
$node = Join-Path $build 'node/node-v24.18.0-win-x64'
Copy-Item -LiteralPath (Join-Path $node 'node.exe') -Destination $bundle
Copy-Item -LiteralPath (Join-Path $node 'LICENSE') -Destination (Join-Path $bundle 'NODE-LICENSE.txt')
$npm = Join-Path $node 'node_modules/npm/bin/npm-cli.js'
Push-Location $pi
try {
    & "$node/node.exe" $npm ci --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'Sage Pi lockfile install failed.' }
    & "$node/node.exe" node_modules/typescript/bin/tsc -p tsconfig.json
    if ($LASTEXITCODE) { throw 'Sage Pi build failed.' }
    & "$node/node.exe" $npm prune --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'Sage Pi dependency pruning failed.' }
} finally { Pop-Location }
if (!(Test-Path (Join-Path $bundle 'git/cmd/git.exe'))) { throw 'MinGit layout changed.' }
[IO.Compression.ZipFile]::CreateFromDirectory($bundle.FullName, $Output)
Get-FileHash -LiteralPath $Output -Algorithm SHA256
