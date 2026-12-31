# Agent Link for Windows

This preview installs a WPF tray app, a per-user host and the existing PAC device gateway on Windows x64. The host manages the gateway with a Windows Job Object. Gateway identity and pairing state live under the current user's local application data. Closing the panel leaves the host running.

Left-click the Agent Link icon in the Windows notification area to restore the main window. Right-click for recent sessions, **连接手机**, new session, configuration shortcuts and exit. Windows may initially put the icon in notification overflow. Minimizing sends the window to the tray. The close button does the same when enabled in **通用设置**.

The main window lists each Agent's own projects or workspaces, with recent sessions available as a separate view. Codex Desktop and Codex CLI use distinct origins in the Codex index. Claude Desktop reads its Code session metadata and Claude Code CLI reads the CLI project headers. Clicking a desktop session uses its native protocol handler. CLI sessions resume by ID in their working directory. Source indexes and the applications' own workspace configuration are read-only.

Open **配置与连接 → 手机列表 → 可查询目录** for a paired phone. Link manages a separate **Sessions** folder for each phone. With an available Agent and no project selected, new sessions use separate subfolders. Follow-ups stay in their original folder. No custom search folder is required.

Add a parent folder once, optionally name it and exclude subfolders. The phone can browse and search that tree, select a project, and change the working directory for the new session without changing the project's primary workspace. An already launchable Agent can use a listed folder without task control or interaction permissions. A manually entered path outside the list retains the existing authorization checks. Adding a folder does not grant file access or change command approval settings.

Removing a search folder leaves files and saved projects intact. Removing a legacy folder can also revoke legacy workspace grants. Bot requests and scheduling are managed separately. **高级配置** retains manual Worker registration, executable and provider settings, cloud grants, handoff and schedules.

The same **配置** navigation contains paired phones, member devices and sign-in, CC Switch usage, and **MCP 连接**. MCP supports listing, adding and removing servers from Codex and Claude Code CLI configuration and managing local stdio servers in Claude Desktop. The connection test performs an MCP handshake and reads the tools that the endpoint exposes.

**配置 → Agent 接入** lists each client separately and shows the first readable local configuration or session index. Right-click a row or use its **···** button to reveal the source in Explorer, open client settings, or jump to a paired phone. With several phones, choose one in **当前手机**. Identically named phones include a short grant ID. **允许此手机控制** applies to that pairing and engine across its granted workspaces. Turning it off keeps the pairing and its read access to existing tasks. Workspace synchronization and restarting the Host preserve the choice. Planned integrations and unavailable data have separate states.

For Hosted v2 cloud tasks, connect a member account through **手机连接** and choose **云任务授权** in the configuration window. Select the workspaces and engines to publish for cloud launch. The local gateway checks the selected project and engine against its current directory and saves the grant for the current member, workspace and device. The optional control checkbox permits follow-up and stop requests on tasks created through the same grant when the source exposes those actions. Clear the selection and save to withdraw the grant. The grant file keeps its existing format across upgrades and rollbacks. An installation connected with the older relay profile needs to connect again before this page can grant cloud access. The current Windows consumer accepts native tasks with a text instruction and publishes a reference to the source result in Hosted.

Use **接入 Worker 注册卡…** to attach a trusted local external Worker. Pi normally writes its registration card under `%USERPROFILE%\.agent-gateway\workers.d` while it runs. As a Worker becomes available, Agent Link updates launch choices for paired phones while preserving their existing task access. Open **通用设置** for login startup.

Open **连接手机** from the main header or the tray. The download QR opens the published Control Android installer. When signed out, use Control to scan the one-time computer QR over the local network. Scanning approves the invitation. **自动批准配对** defaults to on and applies to nearby connection requests using the computer's pairing code. Turn it off to review the phone and its verification code on this PC. **待批准的请求** in the tray jumps directly to those decisions.

Use **会员信息 → 登录会员** to register the computer with the member account. Compatible Control clients discover computers through the same account and pair through the built-in gateway using member authentication. Member pairing uses automatic approval and the phone does not need a computer pairing QR.

The preview uses the Mac gateway's existing listener switch. Turning off **允许手机连接** closes the phone listener. Windows network policy determines whether a phone can reach the listener. Tailscale addresses are advertised when a running Tailscale client reports them.

For a Windows Host launched with a configured local ACS, set `DEVICE_GATEWAY_ACS_URL` to the loopback ACS origin and load `ACS_TOKEN` from the central environment before starting the Host. In **连接手机**, select **允许这部手机创建和交接 ACS 会话** to generate an invitation with ACS permissions. This grants creation, assignment, collaboration and handoff actions. Session operations remain scoped to the device's authorized sessions. Changing the session model requires `INTERACT`. Enable personal access on ACS to expose same-host ACS handoff through Windows Link. Remote ACS writes use the commercial authorization lane and need `DEVICE_GATEWAY_DAILY_ORIGIN`. Hosts without an ACS URL start in the existing CLI profile.

**跨设备文件** opens the signed-in member's device and transfer lists. Choose a recipient before selecting a file, or choose a received file and save it to a location you control. File transfers use the member service and its encrypted object storage. Windows protects the device identity with DPAPI. The file window can resume an admitted upload and manage hosted retention.

## Windows connection test

[Windows VPN 分流与连接测试指南（中文）](docs/vpn-routing.zh-CN.md)

**查看配置** shows the current paths, TUN status and any active rules managed by Link. **优化配置** lists seven clients. Verge and Party can apply a verified plan after confirmation. FlClash, Clash Nyanpasu and v2rayN use a profile script, merge YAML and routing JSON respectively. Hiddify requires an existing routing JSON export because importing a new list replaces saved rules. Link creates a new file and keeps the source intact. Import and enable the new rules in the client, then use **返回并重测**. Detection alone never changes a profile.

Open **连接手机 → 连接测试**. In **会员信息**, use **连接测试** while signed out or **跨设备连接 → 中继节点与测速** while signed in. All three entries open the same test directly. Opening the dialog starts a read-only check against the public relay catalog and service endpoints of the current environment, even in a standard build. It does not sign in, assign a relay, edit the VPN, or add persistent routes. Use **切换中继** separately to choose an eligible node for the signed-in account.

Opening the window or pressing **刷新** probes the default WebSocket route once per catalog node and checks the current environment's service readiness endpoint. Tailscale details appear only when online. The lower **测试连接** button separately runs two checks per node, one physical IPv4 and one system HTTPS proxy check, for every node with a valid WSS endpoint in the current catalog. Signed-out and signed-in entries use the same catalog; node codes, endpoints and the active node come from the local Host. The `selectable` flag only controls **切换中继**, not diagnostics. Each group keeps its own timestamp. If HTTPS bypasses the proxy or none is configured, that row reports **无适用代理** and no substitute socket is opened.

**默认** marks the comparison row corresponding to the observed default path type when known. A TUN connection can exit via a DIRECT rule. Where available, Link matches its test socket to a local Clash connection by protocol, source address and port, destination host and port. An unverified tunnel is labeled **VPN** without a default badge. A confirmed DIRECT exit through a system proxy is labeled **代理 → 直连**. Each connection uses three matched PING/PONG messages with the `service-relay-1` protocol. Setup time and median round trip are separate.

The physical comparison uses Windows [IP_UNICAST_IF](https://learn.microsoft.com/en-us/windows/win32/winsock/ipproto-ip-socket-options) only on the test socket. It requires one eligible Ethernet or Wi-Fi interface. If system DNS returns a synthetic address, the probe asks the loopback Mihomo controller for a public IPv4 address. The original hostname still determines SNI and certificate validation.

After changing networks, use **刷新** and then **测试连接** to update both groups. Use **返回并重测** in the optimization window to run both in sequence. Differences up to 10 ms or 10% of the smaller median, whichever is larger, count as similar. Test the same computer from Control to verify the phone path. A local listener alone cannot establish phone reachability.

### Optional Clash Verge Rev and Clash Party optimization

**优化配置 → 预览优化** offers [DIRECT rules](https://wiki.metacubex.one/config/rules/) for destinations in the current environment's relay catalog only when they have a complete direct sample and a clear improvement or an unavailable default path. Hostname endpoints use `DOMAIN,<host>,DIRECT`; IPv4 endpoints use `IP-CIDR,<ip>/32,DIRECT,no-resolve`; IPv6 endpoints use `IP-CIDR6,<ip>/128,DIRECT,no-resolve`. The catalog includes the service node shared with current-environment sign-in and all relay nodes, including production catalogs with several relays. These rules apply to all apps contacting those hosts or IP addresses. Check the preview before confirming. Reloading Clash can reconnect existing sessions.

Run only one supported client in Rule mode during a test. Link checks the running client in the Windows session, the active profile, the live TUN setting and the loaded rules. With TUN on, Link compares default tunnel traffic and direct measurements. With TUN off, it compares system proxy results only when both hosts use this client’s loopback HTTP or mixed port. Changes in this mode affect traffic through that proxy. If the client or configuration cannot be verified, the test stays read-only.

- **Clash Verge Rev** uses the local loopback controller and the active subscription’s unshared rules extension. Backups from 0.1.34 remain available.
- **Clash Party 2.0** uses its [per-session named pipe](https://github.com/mihomo-party-org/clash-party/blob/v2.0.0/src/main/core/manager.ts) and [per-profile rule file](https://github.com/mihomo-party-org/clash-party/blob/v2.0.0/src/main/core/factory.ts). The client may use a shared work directory or a separate one per subscription. If no rules file existed, restoring removes the file created by Link.

**预览优化** shows the exact rules before confirmation. Link backs up only the rules extension, with separate storage per client. It adds the selected entries to the extension and live configuration, requests a [local reload](https://wiki.metacubex.one/api/) and rechecks the affected path and service readiness endpoint. A failed check triggers a rollback attempt. Link leaves the proxy selection, Windows route table, subscription source and TUN switch alone.

Use **优化配置 → 预览恢复** with the same Link edition, client and profile. A changed profile, edited overlay or conflicting controller state stops the operation. Keep the backup if recovery cannot be confirmed.

Run `dotnet run --project agent-link-windows/tests/AgentLink.Network.Smoke` for offline checks, including apply, rollback and restoration using temporary profiles for both clients. Add `-- --live` for a read-only preview and live probes. No member credentials are required.

## Local scheduled tasks

In the configuration window, choose **迁移定时规则…** to hand off a Native text schedule between this Link and Hosted. A pending handoff keeps its original request after restarting the app. Reopen the panel and choose **重试原请求** to finish checking it.

In **连接**, choose **定时授权** on a paired phone to let it create and manage local recurring tasks. Select from the phone's existing launch scopes and save. Clearing the selection and saving withdraws its schedule permission while keeping ordinary launches. When the grant changes during editing, the dialog reloads the current selection for review. Each phone has its own local grant and can use it without a member account.

The Windows Host exposes the native Worker scheduler at the authenticated
loopback owner path `/api/v2/personal-access/local-schedules`. It works in
the CLI profile and with a configured ACS when a native Worker is available.
Choose the native target from the owner capabilities catalog. Configure
daily, weekly or interval rules and read their `/occurrences` for task IDs
and states. Rules run locally while the Host is running, without member
sign-in. ACS sessions use the existing ACS execution flow.

## Build

Install gateway build dependencies with `npm --prefix device-gateway ci` at the repository root. Use the .NET 10 SDK, WiX 6, and the official [Node.js 26.13.1 Windows x64 ZIP](https://nodejs.org/dist/v26.13.1/node-v26.13.1-win-x64.zip). Extract `node.exe` and `LICENSE` to the same directory. The packaging script verifies the binary against the pinned SHA-256 before copying it into the gateway and versioned update bootstrap.

```powershell
.\agent-link-windows\packaging\build.ps1 -Dotnet <dotnet.exe> -Wix <wix.exe> -Node <node.exe> [-ConnectorPackage <dir>] [-CliBridge <host.mjs>] [-LinkFilesWorker <exe>] [-BotHookPythonArchive <zip>]
```

The build uses `cli-bridge/host.mjs` from the sibling `AgentWorkersCode` checkout, which includes Windows session history. Use `-CliBridge` to select another checkout explicitly. The bridge installs under `components/cli-bridge` and must support the `--skip-permissions` switch.

For a self-contained build with Bot approvals, pass the official `python-3.13.17-embed-amd64.zip` to `-BotHookPythonArchive`. The packaging script verifies its SHA-256 and bundles Python under `runtime/python` for the Bot approval hook.

**cc-switch routing:** when `~/.cc-switch` is present, each managed workspace follows that engine's app route. `direct` mode injects nothing — the CLI's own config (`~/.claude/settings.json`, `~/.codex/auth.json`) rules. `proxy` mode (app attached to a route) injects `ANTHROPIC_BASE_URL`/`OPENAI_BASE_URL` pointing at cc-switch's local gateway plus its gateway token, so spawned runs keep the user's provider metering and failover. The card detail shows `cc:<route>` while proxied.

`-ConnectorPackage` accepts the locked `control-relay-package/1` artifact; its contents install under `components/connector` and enable the member relay. Omitting it produces a direct-connectivity-only build where the member card reports the component as unavailable.

If you have a compatible `agent-link-files.exe`, pass it to `-LinkFilesWorker` together with the member connector. The Windows Host and the worker exchange requests over process pipes, and the tray uses the current-user-only file pipe.

The output directory contains the MSI, the full payload ZIP, and a manifest of the packaged files. The ZIP and MSI use the same payload tree. The build prints both SHA-256 values. The supplied build script produces an unsigned internal preview. The MSI installs the application and its runtimes in the current user's Programs folder. For a preview upgrade or uninstall, exit through the tray first. Removing the package preserves the user's local state.

### Member coordination MCP

Run `runtime/gateway-node.exe components/gateway/xagt-collab-mcp.mjs` from the installed Agent Link directory. Configure `XAGT_GATEWAY_URL` with the local owner listener's loopback origin and `XAGT_READER_FILE` with an owner-issued scoped reader credential. Enable an individual write lane only with its separate owner-approved credential. The MCP process does not need the local owner API token.

For an approved cross-host handoff, use `XAGT_HANDOFF_FILE` and `XAGT_HANDOFF_URL`. If a paired Device access token expires during work, refresh it using that Device's normal session flow and submit the replacement through the local owner API `PUT /api/v2/personal-access/mcp-handoff-actions/{credentialRef}/credentials`. Supply `sourceDeviceToken`, `targetDeviceToken`, or both. A changed target address can be supplied as `targetOrigin` with a replacement target token. Agent Link checks the original signed target, Device identity, certificate pin and source grant revision before keeping the same handoff action and request key.

For an individual Sage Pi action, the local owner can create a scoped capability at `POST /api/v2/personal-access/mcp-controls`. Include the paired `deviceToken`, `backendStoreId`, `operation`, `requestKey`, and ISO `expiresAt`. Launch also binds `projectId`, `engineId` (`sage-pi`), and the approved `instruction`. Stop binds `taskId`. Approval binds `taskId`, `inputRequestId`, and the owner's `response` (`confirmed` or a declared `value`). Configure the resulting credential with `XAGT_CONTROL_FILE`, `XAGT_CONTROL_OPERATION` and the loopback `XAGT_CONTROL_URL`. After a lost reply, use `xagt_get_control` to check the original receipt. A normal Device refresh can be carried over to the same grant with owner `PUT /api/v2/personal-access/mcp-controls/{credentialRef}/credentials` and `deviceToken`.

A successor can continue a delegation using its `delegationRef` and `parentHandoffRef` in the next owner-approved handoff. To read extra material from an earlier host, select a verified ancestor with `sourceHandoffId` when issuing the local origin grant and authorize the matching peer separately. A lost connection to the ancestor leaves the already imported frozen material available.

To let the original Agent record a verdict, the owner enables `allowAcceptance` on its original delegation source grant. Set `XAGT_DELEGATION_ACCEPTANCE=1` alongside the original source credential to expose `xagt_record_acceptance`. Pass the original delegation key, the completion or takeover event ID from its inbox, and an acceptance request key. Reuse that same key for a retry of the same verdict.

The brand vector master is `src/AgentLink.App/Assets/Brand.xaml`. After editing it, run `powershell.exe -NoProfile -STA -File agent-link-windows/packaging/export-icon.ps1` from the repository root and commit the exported ICO. Its nine native sizes (16–256 px) are shared by the tray, executable, Start shortcut and installed-app entry. Normal builds consume the checked-in ICO and require no image tools.

Release builds read `AGENT_LINK_PRODUCT_VERSION` and `AGENT_LINK_BUILD_NUMBER`. The product version has three numeric fields and is shared by the MSI and the managed projects. When unset, the product version comes from `Directory.Build.props` and the build number is 1. The build number is recorded in the release manifest. Change the three-part product version for each MSI upgrade. PE file versions use `1.<product version>` because the first preview shipped `1.0.0.0`. The packaging script verifies the tray and Host file versions before assembling the MSI.

State-root startup regression checks run without opening a UI or touching user data:

```powershell
dotnet build agent-link-windows/tests/AgentLink.Contracts.Smoke
foreach ($case in 'absent','empty','whitespace','explicit','contract-relay-lines','contract-relay-invite','contract-launch-scopes','contract-local-schedule-grant','contract-schedule-transfer','contract-member-logout') {
    dotnet run --no-build --project agent-link-windows/tests/AgentLink.Contracts.Smoke -- $case
    if ($LASTEXITCODE) { throw "Smoke case failed: $case" }
}
```

The contract cases cover the connector's `pac-relay/1` route and approval lines, the invite relay-injection guard (host/store/certificate match), availability-filtered launch scopes, and retrying interrupted member logout cleanup.

Use `contract-large-workspaces` to check catalog replies, phone-specific launch grants and the unchanged request frame limit. For an end-to-end check, use an isolated, direct-only Windows preview payload with the pooled bridge. Run on a Windows test account where Link has initialized the unmanaged CLI skip markers and there are no managed approval hooks. The Host can maintain user-level hooks outside its state directory, so the check stops if this setup is missing.

```powershell
dotnet run -c Release --project agent-link-windows/tests/AgentLink.Contracts.Smoke -- worker-payload <payload-directory> 1000
```

The test uses temporary projects, a synthetic transcript and a disabled phone listener. One workspace belongs to a revoked phone. It checks the named pipe, directory and storage identities, reader wake and exit, restart, and update shutdown receipt. No real model or member login is required.

The versioned payload contract runs separately with `dotnet run --project agent-link-windows/tests/AgentLink.Payload.Smoke`. It exercises archive and manifest verification, busy deferral, version selection after the health callback, and recovery after termination of the selecting process.

The Host exposes `prepare-update` on its local owner pipe. The launcher must hold `LinkUpdateTransition.Acquire(operationId)` throughout the transaction. The Host keeps file operations and connector changes out of the shutdown window and confirms the same operation and gateway boot after the gateway reserves its Workers. The reply identifies the stopping processes. The launcher must also wait for the Host to exit and match the completed `update-stopped.json` receipt before copying state.

The launcher supplies a private copy of `identity.dpapi` and the `gateway` directory under `LinkUpdateTransition.SnapshotPath(operationId)`. The candidate Host's `--probe-update <operationId>` starts only its bundled gateway and verifies the previous host identity, store and device count. The gateway stays fenced until shutdown. The launcher and signed release channel still need to connect this contract to MSI migration and automatic installation.

Run the Host update protocol smoke suite with `dotnet run --project agent-link-windows/tests/AgentLink.Update.Smoke -- <node> <bundled-gateway.mjs> <await-parent.mjs>`. It uses local synthetic state and an actual gateway process.

### Versioned Windows 11 x64 MSI

For the signed bridge layout, use the same build script with `-VersionedPayload -SignTool <signtool.exe> -CertificateThumbprint <current-user thumbprint> -TimestampUrl <RFC3161 URL>`. Use a product version higher than preview 0.1.11. The MSI installs the signed launcher and a seed ZIP. The launcher checks its own publisher, the seed digest, and the payload executables. Exit the old preview before installing the bridge. Its identity and gateway directory are read from the same per-user state root.

Add `-TufRoot <root.json> -TufMetadataUrl <url> -TufTargetUrl <url> -TufRecordPath <target>` to enable the signed update channel. Optional `-TufChannel preview` selects preview. The tray then offers **检查 Agent Link 更新**. The launcher also accepts `--check-update`. It verifies the release twice, coordinates shutdown, probes the isolated snapshot and resumes the selected payload. The launch status records the bootstrap version and active build separately.

While the tray is running, a signed update channel also checks daily with jitter. Under **设置**, users can turn automatic updates off, set an installation window in local time or choose whether to pause on metered networks. A verified download can wait for the window or for active tasks to finish. The tray check is still available for an immediate request, and the launcher applies the same task and signature checks.

If the committed build is withdrawn or its payload is damaged, the launcher can repair it from the configured channel. Open Agent Link again or run the installed launcher with `--repair`. Repair requires a higher eligible signed build, and checks a copy of the local state before selecting it. If no eligible repair is available, the launch status shows `repair-required`. The launcher retains the current and previous trusted payloads and cleans abandoned extraction directories. Pairings, projects and gateway data stay in the per-user state root.

The preview supports an explicitly attached Worker, direct connectivity, and — in connector builds — the member relay lane. Managed CLI configuration, firewall setup, and release signing are tracked in the Windows Agent Link design and handoff in EnterpriseDevopsAI.
### Bundled Sage Pi for Windows

Build the native worker archive with `packaging/build-sage-pi.ps1 -Worker <AgentWorkersCode/pi> -NodeArchive <node-v24.18.0-win-x64.zip> -MinGitArchive <MinGit-2.56.1.2-64-bit.zip> -Output <new-archive.zip>`. Pass that archive to the existing Windows build as `-SagePiArchive`. Pass `-CliBridge <AgentWorkersCode/cli-bridge/host.mjs>` from the matching Worker revision to include approval receipts for vendor sessions.

On a fresh installation Sage Code offers **会员额度** and **自己的模型**. Member setup uses the Link device authorization, the member service's local model catalog and its metered completion endpoint. An existing device authorization without `model:invoke` needs a fresh sign-in. For a custom provider, enter an OpenAI-compatible chat endpoint, its model ID and API key. OpenCode also requires a session identifier. Link protects the saved configuration with current-user DPAPI. Reopen **工作区工具 → 配置 Sage Pi 模型** to change the model for new sessions.

For existing managed installs, Link still accepts `MODEL_BASE_URL`, `MODEL_NAME`, `MODEL_API_KEY` and optionally `LLM_HEADER_x_opencode_session` until the user saves an explicit choice. Link verifies the runtime archive, initializes a private workspace and manages the worker process.
