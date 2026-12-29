param(
    [Parameter(Mandatory = $true)][string]$Dotnet,
    [Parameter(Mandatory = $true)][string]$Wix,
    [Parameter(Mandatory = $true)][string]$Node,
    [string]$ConnectorPackage,
    [string]$LinkFilesWorker,
    [string]$CliBridge,
    [string]$BotHookPythonArchive,
    [string]$SagePiArchive,
    [switch]$VersionedPayload,
    [string]$SignTool,
    [string]$CertificateThumbprint,
    [string]$TimestampUrl,
    [string]$TufRoot,
    [string]$TufMetadataUrl,
    [string]$TufTargetUrl,
    [string]$TufRecordPath,
    [ValidateSet('stable', 'preview')][string]$TufChannel = 'stable',
    [ValidateRange(1, 2147483647)][int]$BootstrapVersion = 1,
    [string]$OutputRoot = '.local/agent-link-windows-release'
)
$ErrorActionPreference = 'Stop'
$product = Split-Path $PSScriptRoot -Parent
$repo = Split-Path $product -Parent
$out = [IO.Path]::GetFullPath($OutputRoot)
$defaultVersion = ([xml](Get-Content -Raw -LiteralPath (Join-Path $product 'Directory.Build.props'))).Project.PropertyGroup.Version
$requestedVersion = if ($env:AGENT_LINK_PRODUCT_VERSION) { $env:AGENT_LINK_PRODUCT_VERSION } else { $defaultVersion }
$parsedVersion = $null
if ($requestedVersion -notmatch '\A[0-9]+\.[0-9]+\.[0-9]+\z' -or
    ![version]::TryParse($requestedVersion, [ref]$parsedVersion) -or
    $parsedVersion.Major -gt 255 -or $parsedVersion.Minor -gt 255 -or $parsedVersion.Build -gt 65535) {
    throw 'AGENT_LINK_PRODUCT_VERSION must fit the three numeric fields of Windows Installer ProductVersion.'
}
$version = $parsedVersion.ToString(3)
$expectedFileVersion = "1.$version"
$requestedBuild = if ($env:AGENT_LINK_BUILD_NUMBER) { $env:AGENT_LINK_BUILD_NUMBER } else { '1' }
[long]$buildNumber = 0
if ($requestedBuild -notmatch '\A[1-9][0-9]*\z' -or ![long]::TryParse($requestedBuild, [ref]$buildNumber) -or
    $buildNumber -gt 9007199254740991) {
    throw 'AGENT_LINK_BUILD_NUMBER must be a positive decimal integer representable in the release record.'
}
$versionArgs = @("-p:Version=$version", "-p:FileVersion=$expectedFileVersion")
$tufConfigured = $TufRoot -or $TufMetadataUrl -or $TufTargetUrl -or $TufRecordPath
if ($tufConfigured -and (!$VersionedPayload -or !$TufRoot -or !$TufMetadataUrl -or !$TufTargetUrl -or !$TufRecordPath)) {
    throw 'Windows update configuration requires the versioned bootstrap and all TUF inputs.'
}
if ($VersionedPayload) {
    if ($parsedVersion -le [version]'0.1.11') {
        throw 'The bridge MSI must use a higher product version than the installed 0.1.11 preview.'
    }
    if (!$SignTool -or !$TimestampUrl -or $CertificateThumbprint -notmatch '\A[0-9a-fA-F]{40}\z') {
        throw 'A versioned MSI requires SignTool, a current-user signing certificate and an RFC 3161 timestamp URL.'
    }
    $signing = Get-Item -LiteralPath "Cert:\CurrentUser\My\$CertificateThumbprint"
    if (!$signing.HasPrivateKey) { throw 'The selected signing certificate has no available private key.' }
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $publisher = ([BitConverter]::ToString($hash.ComputeHash($signing.GetPublicKey()))).Replace('-', '') }
    finally { $hash.Dispose() }
}
function Sign-LinkFile([string]$Path) {
    & $SignTool sign /fd SHA256 /sha1 $CertificateThumbprint /tr $TimestampUrl /td SHA256 $Path
    if ($LASTEXITCODE) { throw 'Windows release signing failed.' }
    & $SignTool verify /pa $Path
    if ($LASTEXITCODE) { throw 'Windows release signature verification failed.' }
}
if (Test-Path -LiteralPath $out) { throw 'Choose a fresh output directory.' }
$nodeVersion = 'v26.13.1'
$nodeSha256 = 'f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb'
if (!(Test-Path -LiteralPath $Node -PathType Leaf) -or
    (Get-FileHash -LiteralPath $Node -Algorithm SHA256).Hash -ne $nodeSha256) {
    throw "Use the official Windows x64 Node $nodeVersion binary. The SHA-256 must match the pinned release."
}
$Node = (Resolve-Path -LiteralPath $Node).Path
$license = Join-Path (Split-Path $Node -Parent) 'LICENSE'
if (!(Test-Path -LiteralPath $license -PathType Leaf)) { throw 'Use a Node distribution that includes LICENSE.' }
$payload = Join-Path $out 'payload'
New-Item -ItemType Directory -Path $out | Out-Null
$gateway = Join-Path $repo 'device-gateway'

if ($SagePiArchive) {
    $piDirectory = New-Item -ItemType Directory -Path (Join-Path $payload 'components/sage-pi') -Force
    $piZip = Join-Path $piDirectory 'runtime.zip'
    Copy-Item -LiteralPath $SagePiArchive -Destination $piZip
    Copy-Item -LiteralPath (Join-Path $product 'runtime/pi-parent-life.mjs') -Destination (Join-Path $piDirectory 'parent-life.mjs')
    [IO.File]::WriteAllText((Join-Path $piDirectory 'runtime.sha256'), (Get-FileHash -LiteralPath $piZip).Hash)
}

& npm.cmd --prefix $gateway run build
if ($LASTEXITCODE) { throw 'Gateway build failed.' }
& $Dotnet publish (Join-Path $product 'src/AgentLink.App') -c Release -r win-x64 --self-contained -o $payload @versionArgs
if ($LASTEXITCODE) { throw 'Tray build failed.' }
# Tray, Tui and Host all publish self-contained into the same payload root:
# end-user machines have no .NET, so each app needs the runtime, but identical
# runtime files then coexist instead of shipping three copies.
& $Dotnet publish (Join-Path $product 'src/AgentLink.Tui') -c Release -r win-x64 --self-contained -o $payload @versionArgs
if ($LASTEXITCODE) { throw 'Tui build failed.' }
& $Dotnet publish (Join-Path $product 'src/AgentLink.Host') -c Release -r win-x64 --self-contained -o $payload @versionArgs
if ($LASTEXITCODE) { throw 'Host build failed.' }
$fileVersion = (Get-Item -LiteralPath (Join-Path $payload 'AgentLink.exe')).VersionInfo.FileVersion
$hostFileVersion = (Get-Item -LiteralPath (Join-Path $payload 'AgentLink.Host.exe')).VersionInfo.FileVersion
if ([version]$fileVersion -ne [version]$expectedFileVersion -or [version]$hostFileVersion -ne [version]$expectedFileVersion) {
    throw 'Tray and Host executables must both carry the expected PE file version.'
}

$runtime = (New-Item -ItemType Directory -Path (Join-Path $payload 'runtime')).FullName
$gatewayOutput = (New-Item -ItemType Directory -Force -Path (Join-Path $payload 'components/gateway')).FullName
$runtimeNode = Join-Path $runtime 'gateway-node.exe'
Copy-Item -LiteralPath $Node -Destination $runtimeNode
if ((Get-FileHash -LiteralPath $runtimeNode -Algorithm SHA256).Hash -ne $nodeSha256) {
    throw 'The packaged Windows Node binary differs from the pinned release.'
}
Copy-Item -LiteralPath $license -Destination (Join-Path $runtime 'NODE-LICENSE.txt')
Copy-Item -LiteralPath (Join-Path $product 'runtime/await-parent.mjs') -Destination $runtime
Copy-Item -LiteralPath (Join-Path $gateway 'dist/device-gateway.mjs') -Destination $gatewayOutput
Copy-Item -LiteralPath (Join-Path $gateway 'dist/xagt-collab-mcp.mjs') -Destination $gatewayOutput
Copy-Item -LiteralPath (Join-Path $gateway 'dist/mcp-probe.mjs') -Destination $gatewayOutput
$gatewayHooks = (New-Item -ItemType Directory -Path (Join-Path $gatewayOutput 'hooks')).FullName
foreach ($hookFile in 'agent_pre_tool.py', 'agent_pre_tool.mjs', 'install.mjs', 'codex-status.mjs') {
    Copy-Item -LiteralPath (Join-Path $gateway "hooks/$hookFile") -Destination $gatewayHooks
}

if ($BotHookPythonArchive) {
    $pythonSha256 = '9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38'
    if ((Get-FileHash -LiteralPath $BotHookPythonArchive -Algorithm SHA256).Hash -ne $pythonSha256) {
        throw 'Use the official Python 3.13.17 Windows x64 embeddable archive.'
    }
    $hookPython = Join-Path $runtime 'python'
    Expand-Archive -LiteralPath $BotHookPythonArchive -DestinationPath $hookPython
    & (Join-Path $hookPython 'python.exe') -I -c 'import json, subprocess, urllib.request'
    if ($LASTEXITCODE) { throw 'Bot approval hook Python runtime failed to start.' }
}

# Managed cli-bridge: the Host spawns gateway-node.exe components/cli-bridge/
# cli-bridge.mjs per registered workspace. Windows history support is in
# AgentWorkersCode. An alternate checkout requires an explicit -CliBridge.
$workspace = Split-Path $repo -Parent
$cliBridgeSrc = if ($CliBridge) { [IO.Path]::GetFullPath($CliBridge) } else {
    Join-Path $workspace 'AgentWorkersCode\cli-bridge\host.mjs'
}
if (!(Test-Path -LiteralPath $cliBridgeSrc)) {
    throw "cli-bridge source missing: $cliBridgeSrc. Pass -CliBridge <host.mjs> to use another checkout."
}
if (!(Select-String -LiteralPath $cliBridgeSrc -Pattern 'skip-permissions' -Quiet)) {
    throw 'cli-bridge source lacks --skip-permissions support — stale checkout? pass -CliBridge.'
}
$cliBridgeSha = git -C (Split-Path $cliBridgeSrc -Parent) rev-parse HEAD
if ($LASTEXITCODE) { throw 'Could not read cli-bridge source revision.' }
$bridgeOutput = (New-Item -ItemType Directory -Force -Path (Join-Path $payload 'components/cli-bridge')).FullName
Copy-Item -LiteralPath $cliBridgeSrc -Destination (Join-Path $bridgeOutput 'cli-bridge.mjs')
# Bundled worker adapters (worker-adapter/1): the bridge scans
# <bridge-dir>/adapters/<id>/adapter.mjs — ship the source adapters dir
# beside the copied host so devin/opencode resolve at runtime.
$adaptersSrc = Join-Path (Split-Path $cliBridgeSrc -Parent) 'adapters'
if (Test-Path -LiteralPath $adaptersSrc) {
    Copy-Item -LiteralPath $adaptersSrc -Destination $bridgeOutput -Recurse -Force
}
$terminalRuntime = Join-Path $bridgeOutput 'adapters/terminal'
if (Test-Path -LiteralPath (Join-Path $terminalRuntime 'package-lock.json')) {
    & npm.cmd --prefix $terminalRuntime ci --omit=dev --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'Terminal runtime installation failed.' }
    $ptyPrebuilds = Join-Path $terminalRuntime 'node_modules/node-pty/prebuilds'
    if (!(Test-Path -LiteralPath (Join-Path $ptyPrebuilds 'win32-x64/conpty.node'))) {
        throw 'Windows ConPTY prebuild missing.'
    }
    Get-ChildItem -LiteralPath $ptyPrebuilds -Directory | Where-Object Name -ne 'win32-x64' |
        Remove-Item -Recurse -Force
    & $Dotnet run --project (Join-Path $product 'tests/AgentLink.Contracts.Smoke') -c Release -- terminal-payload $payload (Join-Path $product 'tests/terminal-payload.mjs')
    if ($LASTEXITCODE) { throw 'Packaged Windows terminal smoke failed.' }
    & $runtimeNode (Join-Path $product 'tests/terminal-transcript.mjs') (Join-Path $payload 'AgentLink.Tui.exe')
    if ($LASTEXITCODE) { throw 'Packaged Windows transcript smoke failed.' }
} else {
    throw 'Terminal runtime lockfile missing from the CLI bridge.'
}

# Optional locked PAC relay connector (control-relay-package/1 from
# AgentCodeService build/package-control-relay.py). Its contents land at
# components/connector so the Host can supervise python -m daily_relay.pac_launcher.
$connectorIncluded = $false
if ($ConnectorPackage) {
    $connectorSrc = [IO.Path]::GetFullPath($ConnectorPackage)
    $connectorManifest = Join-Path $connectorSrc 'relay-manifest.json'
    if (!(Test-Path -LiteralPath $connectorManifest)) { throw 'Connector package manifest missing.' }
    $connectorSchema = (Get-Content -Raw -LiteralPath $connectorManifest | ConvertFrom-Json).schemaVersion
    if ($connectorSchema -ne 'control-relay-package/1') { throw "Unexpected connector package schema: $connectorSchema" }
    if (!(Test-Path -LiteralPath (Join-Path $connectorSrc 'python/python.exe'))) { throw 'Connector python runtime missing.' }
    Copy-Item -LiteralPath $connectorSrc -Destination (Join-Path $payload 'components/connector') -Recurse
    $connectorIncluded = $true
}

$gatewaySha = git -C $repo rev-parse HEAD
if ($LASTEXITCODE) { throw 'Could not read gateway source revision.' }
if ($LinkFilesWorker) {
    if (!(Test-Path -LiteralPath $LinkFilesWorker -PathType Leaf)) { throw 'File transfer worker missing.' }
    $filesOutput = (New-Item -ItemType Directory -Path (Join-Path $payload 'components/files')).FullName
    Copy-Item -LiteralPath $LinkFilesWorker -Destination (Join-Path $filesOutput 'agent-link-files.exe')
}
if ($VersionedPayload) {
    Sign-LinkFile (Join-Path $payload 'AgentLink.exe')
    Sign-LinkFile (Join-Path $payload 'AgentLink.Host.exe')
}
$manifest = [ordered]@{
    schemaVersion = 1
    product = 'Agent Link'
    version = $version
    buildNumber = $buildNumber
    fileVersion = $fileVersion
    build = 'windows-lan-preview'
    gatewayBaseRevision = $gatewaySha
    gatewayWorkingTree = [bool](git -C $repo status --porcelain -- device-gateway)
    nodeVersion = $nodeVersion
    routes = @('lan', 'tailscale')
    worker = 'external-registration-card + managed-cli-bridge'
    nativeSagePi = [bool]$SagePiArchive
    cliBridgeRevision = $cliBridgeSha
    connector = $connectorIncluded
    files = @(Get-ChildItem -LiteralPath $payload -Recurse -File -Force | Sort-Object FullName | ForEach-Object {
        [ordered]@{ path = $_.FullName.Substring($payload.Length + 1).Replace('\', '/'); sha256 = (Get-FileHash -LiteralPath $_.FullName).Hash }
    })
}
$manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $payload 'release-manifest.json') -Encoding utf8
$payloadArchive = Join-Path $out "Agent-Link-$version-build-$buildNumber-win-x64.zip"
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($payload, $payloadArchive)
$msiTree = $payload
if ($VersionedPayload) {
    $msiTree = (New-Item -ItemType Directory -Path (Join-Path $out 'bootstrap')).FullName
    $channel = $null
    $bootstrapArgs = @()
    if ($tufConfigured) {
        $updater = Join-Path $repo 'packages/agent-link-update'
        & npm.cmd --prefix $updater ci --ignore-scripts --no-audit
        if ($LASTEXITCODE) { throw 'Windows verifier dependency preparation failed.' }
        $esbuild = Join-Path $gateway 'node_modules/.bin/esbuild.cmd'
        $verifier = Join-Path $msiTree 'verify-windows.cjs'
        & $esbuild (Join-Path $updater 'src/windows-cli.mjs') --bundle --platform=node --format=cjs --target=node24 "--outfile=$verifier"
        if ($LASTEXITCODE) { throw 'Windows verifier bundling failed.' }
        Copy-Item -LiteralPath $runtimeNode -Destination (Join-Path $msiTree 'update-node.exe')
        Copy-Item -LiteralPath $license -Destination (Join-Path $msiTree 'NODE-LICENSE.txt')
        $channel = [ordered]@{
            metadataBaseUrl = $TufMetadataUrl
            targetBaseUrl = $TufTargetUrl
            releaseRecordPath = $TufRecordPath
            channel = $TufChannel
            nodeSha256 = (Get-FileHash -LiteralPath (Join-Path $msiTree 'update-node.exe')).Hash
            verifierSha256 = (Get-FileHash -LiteralPath $verifier).Hash
        }
        $bootstrapArgs += "-p:LinkTufRoot=$((Resolve-Path -LiteralPath $TufRoot).Path)"
    }
    $config = [ordered]@{
        publisherKey = $publisher
        bootstrapVersion = $BootstrapVersion
        channel = $channel
        seed = [ordered]@{
            buildNumber = $buildNumber
            archiveLength = (Get-Item -LiteralPath $payloadArchive).Length
            archiveSha256 = (Get-FileHash -LiteralPath $payloadArchive).Hash.ToLowerInvariant()
        }
    }
    $configPath = Join-Path $out 'bootstrap-config.json'
    [IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
    & $Dotnet publish (Join-Path $product 'src/AgentLink.Launcher') -c Release -r win-x64 --self-contained -o $msiTree @versionArgs @bootstrapArgs "-p:LinkBootstrapConfig=$configPath" -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true
    if ($LASTEXITCODE) { throw 'Launcher build failed.' }
    $launcher = Join-Path $msiTree 'AgentLink.exe'
    if ([version](Get-Item -LiteralPath $launcher).VersionInfo.FileVersion -ne [version]$expectedFileVersion) {
        throw 'The Launcher PE version differs from the MSI version.'
    }
    Sign-LinkFile $launcher
    Copy-Item -LiteralPath $payloadArchive -Destination (Join-Path $msiTree 'seed.zip')
}
$msi = Join-Path $out "Agent-Link-$version-win-x64.msi"
$icon = Join-Path $product 'src/AgentLink.App/Assets/AgentLink.ico'
& $Wix build -arch x64 -d "Payload=$msiTree" -d "IconFile=$icon" -d "LinkProductVersion=$version" (Join-Path $PSScriptRoot 'AgentLink.wxs') -o $msi
if ($LASTEXITCODE) { throw 'MSI build failed.' }
if ($VersionedPayload) { Sign-LinkFile $msi }
Get-FileHash -LiteralPath $msi, $payloadArchive -Algorithm SHA256
