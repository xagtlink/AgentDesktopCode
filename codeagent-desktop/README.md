# Sage Code

## 本机 Sage Pi 直连工作台

Windows 上双击 **Sage Code**，选择已有提交的 Git 仓库，输入要解决的问题并点击「开始任务」。工作台自动启动或连接随包安装的 Sage Pi，从所选仓库的 HEAD 建立独立副本。工具调用和测试过程在时间线上实时显示。运行中可以「发送纠偏」「排入下一轮」或「停止运行」。右侧按轮审阅 Diff 和测试结果。重开窗口会恢复会话、草稿与审阅位置。

本机需要 Git，以及在中央配置中设置的 `MODEL_NAME`、`MODEL_BASE_URL`、`MODEL_API_KEY` 和 `WORKER_LOCAL_TOKEN`。开发时先在相邻的 `AgentWorkersCode/pi` 执行 `npm ci` 和 `npm run build`，再在本目录构建并执行 `npm start`。可用 `SAGE_PI_WORKER_ROOT` 指向另一个 Worker 检出；Windows 打包也使用该目录，安装后的用户无需检出源码。用 `SAGE_CODE_TEST_EXECUTABLE` 指向打包后的 exe，执行 `node scripts/sage-pi-desktop-start-e2e.mjs` 可以从空首页验证完整修复流程。

显式连接另一个 Pi Host 时，设置其回环地址 `SAGE_PI_URL` 和对应的 `WORKER_LOCAL_TOKEN`。如果 CLI 的任务返回值已存为 `$task`，可用以下命令直接打开。

```powershell
npm run start:pi -- --pi-task=$($task.taskId) --pi-store=$($task.storeId)
```

工作台左栏选任务，中栏看实时工具记录、补充当前轮和答复 Pi 的问题，右栏在任务完成后显示该轮的文件补丁与本轮实际执行的测试。关闭窗口后，独立启动的 Pi Host 继续运行。

要复验真实修复，先构建桌面端和 Pi Worker，在本目录加载中央模型环境，设置 `SAGE_PI_WORKER_ROOT` 指向 Worker 仓库中已构建的 `pi` 目录，然后运行 `node scripts/sage-pi-direct-repair-e2e.mjs --keep-open`。脚本在独立检出中复现游标缺口，通过真实 Electron 窗口补充兼容要求，独立执行回归测试，再关窗重开核对结果。输出中的 `REPAIR_DIRECTORY` 是本次截图、补丁和测试日志的位置。

点击回复下方的变更摘要或文件名可审阅该轮，右栏显示文件列表、该轮测试、增删行号。点行号旁的符号可把带轮次和路径的引用放进输入框。回看时新一轮继续运行，重开窗口会恢复所选轮次和文件。「跟随最新」恢复自动跟随。「工作区」按任务起点比较当前磁盘内容。

要实测两轮连续修改同一文件，运行 `node scripts/sage-pi-direct-repair-e2e.mjs --two-turns --keep-open`。验收会核对补丁应用后的源码（统一换行符）、各次测试的实际执行记录、流式运行时的历史选择和重开后的文件定位。

## Agent Link 工作台（Windows）

运行 `Sage Code.exe --agent-link` 或开发命令 `npm run start:link` 打开此入口。

使用包含 Sage Pi 的 Windows Agent Link 时，在空工作台点击「启用本机 Sage Pi」，然后选择「新会话」发送消息。第一次启动会准备本机 Worker 和它的 Git 工作区。Link 进程从环境读取模型配置，配置变更后需要重新打开 Link。

侧栏「待处理」按问题列出审批。点击问题会定位到对应工作区、会话、任务和原请求。已获授权的手机处理后，桌面会自动读取源端结果。由手机或控制端负责的审批在桌面只显示进度。

Windows x64 预览包名为 `Sage Code Setup <版本>.exe`。安装后从开始菜单打开 **Sage Code**。未发现本机 Agent Link 时，工作台提供[官方下载页](https://steercrew.com/downloads)。已有 Agent Link 的用户可以直接打开它，在「配置管理」选择「注册工作区」，选好引擎和目录后应用配置。返回 Sage Code 将重新读取工作区。新会话的第一条消息发送给所选工作区的 Agent；原生历史仍由 Link 读取。

从源码运行使用锁定版本的 pnpm，在本目录执行 `pnpm install --frozen-lockfile`、`pnpm build`、`pnpm start`。Windows 上执行 `pnpm package:windows` 可生成当前用户安装包，产物位于 `release/`。Sage Code 和 Agent Link 分别安装。安装包更新沿用 Sage Code 的用户数据目录；开发版使用独立的 dev profile。

验证发行包时，将 `SAGE_CODE_TEST_EXECUTABLE` 设为 `release/win-unpacked/Sage Code.exe` 的绝对路径，再执行 `node scripts/link-workbench-e2e.mjs`。测试使用独立 profile 和模拟 Host，依次覆盖首次连接、注册工作区、打开历史与发送恢复。增加 `--live-readonly` 可核对真实 Link 会话列表和正文。

联验真实首条回复时，设置 `SAGE_CODE_TEST_EXECUTABLE`、`SAGE_LINK_TEST_HOST` 和模型环境，使用支持 `node:sqlite` 的 Node 运行 `node scripts/sage-pi-first-reply-e2e.mjs`。它用独立测试身份启用内置 Worker，发送随机标记，关闭并重新打开桌面，然后核对 Worker 的回复与任务 ID。可用 `SAGE_CODE_EVIDENCE_DIR` 指定截图与结果目录。

跨端审批联验复用这个入口。先设置 `SAGE_APPROVAL_TEST_CONFIG` 为本机临时目录下一个尚未存在的 JSON 文件路径。桌面准备好后会创建短期测试配置。在 AgentMobileCode 的 `agent-control-mobile` 中运行 `flutter test -d <Android设备> --dart-define-from-file=<测试配置路径> integration_test/sage_code_approval_test.dart`，并事先用 `adb reverse tcp:<测试端口> tcp:<测试端口>` 将同一台设备接入桌面输出的回环测试端口。Control 使用正常配对、任务授权和 HTTPS 接口，测试配置只用于协调两端点击顺序。两端通过后核对 `approval-evidence.json` 的运行平台、原请求 ID 和决定。

Android 联验设置环境变量 `PAC_ANDROID_ACCEPTANCE=true` 使用独立验收包名。也可以在 Windows 开发机运行 `flutter test --dart-define-from-file=<测试配置路径> test/sage_code_approval_host_test.dart` 执行同一套 Control 页面和协议。此时证据的平台字段为 `windows`。
左栏可以按 Agent 筛选会话，查看待答复和暂停的任务。按 Ctrl+K 搜索会话或操作。回复生成时可上翻、选择文字，也可打开「执行记录」并排查看工具输出。
点击右上角「变更」审阅本轮记录或当前工作树，支持按文件、差异块暂存并提交，获取远端、快进拉取、推送、查看提交历史和切换工作树。打开 TUI 后，可从左栏停靠或弹出同一终端。用量面板显示 CC Switch 每日请求和账户可用额度。[查看工作台界面](docs/workbench-concepts/git-review/desktop.png)
此入口直接连接当前用户的 Link Host，使用独立的默认桌面 profile。
接口、草稿与请求恢复、验证命令和真实 CLI 双向联验结果见[详细设计](docs/agent-link-workbench-design.md)。

## Service 工作台

显式启动命令为 `npm run start:service`。原有 Service 专项启动脚本同样进入此工作台。

Electron 桌面端是 Service 的客户端。默认连接模式是 `SHARED_ATTACH`：先连接已经运行的本地
Service；它不会因为 attach 失败而偷偷启动第二个 Service。`OWNED_PRIVATE` 只能由显式配置选择，
并且只允许 supervisor 停止自己实际 spawn 且仍持有句柄的子进程。

## 快速启动

在 BusinessAgentCode 根目录已有 Service 和有效 bearer token 时：

```powershell
Set-Location D:\project\codex-workspace\BusinessAgentCode\apps\codeagent-desktop
.\start-with-service.ps1 -CheckOnly
.\start-with-service.ps1 -Build
```

`-CheckOnly` 只检查 loopback `/health/live` 和带 token 的 `/api/v2/capabilities`，不启动 Electron，
也不写入 token。脚本会把 endpoint/token 仅注入本次 PowerShell 子进程；PowerShell 不使用 Unix
`export`。开发环境需要重新构建时使用 `-Build`，已有构建则省略。

显式 profile：

```powershell
$env:CODEAGENT_DESKTOP_PROFILE = 'operator-a'
.\start-with-service.ps1 -CheckOnly
```

更完整的安装/升级/回滚顺序见
[docs/mc-wu13-operations.md](docs/mc-wu13-operations.md)，故障诊断和取证见
[docs/mc-wu13-debug.md](docs/mc-wu13-debug.md)。

## Profile 与秘密边界

默认 profile 根是 `%USERPROFILE%\.codeagent\desktop-profiles`；打包运行时目录为
`<root>\<channel>\<profileId>`，通常是 `stable\<profileId>`；开发运行时 channel 为 `dev`。
`--desktop-profile <id>` 优先于 `CODEAGENT_DESKTOP_PROFILE`；两者冲突会 fail closed。profile id
必须是小写安全标识（最多 48 个字符），profile root 不能与仓库 `.git` 或 Service `stateDir`
重叠，也不能通过 symlink/junction 穿越。

profile 目录下由 Main 管理：

```text
profile-manifest.json       稳定 clientId、当前 processInstanceId、schema/channel
user-data/config.json       attachEndpoint、非秘密 bundledService、上次 serviceInstanceId
user-data/token.enc         仅在 OS safeStorage 可用时保存的加密 bearer token
user-data/preferences.json  版本化非秘密 UI preferences
session-data/ logs/ crash-dumps/ diagnostics/
```

旧 `config.json` 中的 endpoint、bundled service 元数据和 UI preference 可以作为非秘密配置导入；
`preferences.notificationsEnabled` 只有在同一 profile 的 `preferences.json` 尚不存在时自动迁移。
bearer token、model API key 等秘密必须重新配置或通过一次性环境变量提供；不要把明文秘密写入
`config.json`、命令行、备份清单或诊断包。safeStorage 不可用时 token 只留在本次进程内。

## 当前实现的运维事实

- `SHARED_ATTACH` attach 失败不会 fallback 到本地 child；`OWNED_PRIVATE` 启动 child 时使用随机端口、
  随机 token 和启动 nonce，并在 capability handshake 成功前保持失败态。
- Service 返回不兼容协议、无效 capabilities、401/404 或 schema mismatch 时，桌面保持降级/失败，
  不猜测协议，也不把旧 Service 当成新 Service。
- 多客户端 Service 为 Electron 注册短期 client-session；session token 只在 Main 内存中，后续请求和
  durable event stream 使用 `X-CodeAgent-Client-Token`。heartbeat 失败会清掉旧 session 并重新注册。
- event stream 遇到 cursor 过期或严格 cursor gap 时，先读取有界、固定 high-water mark 的 snapshot，
  只有 `complete=true` 后才从 snapshot cursor 续流；不会用 `restart(0)` 冒充恢复。
- mutation 的网络超时、断连或 5xx 不代表未执行。保留原 idempotency key，查 operation receipt；状态为
  `UNKNOWN` 时禁止新建 key 盲重放。

## 个人接入（`client-access/1`）

桌面端在 Service 连接之外提供一条独立的个人接入通道：直接连个人访问服务（PAC），
按 `client-access/1` 工作，不经过 Service，也不因为 Service 不可用而改指向。

- 入口：左侧导航「个人接入」。首次使用填写服务地址、基础路径、可选 CA 证书路径与访问令牌，
  `保存并连接` 后 `CONFIGURE` + `CONNECT`。
- 令牌只经 `CONFIGURE` 写入一次，由主进程保存（safeStorage 可用时加密落盘，否则仅本次进程内有效），
  渲染端拿不到令牌，也不会回显。
- 自签证书的 PAC 用 `caPemPath` 指定 PEM；证书校验始终开启，不会降级为跳过校验。
- 面板只提交有界操作（`STATUS/CONFIGURE/CONNECT/DISCONNECT/AGENTS/CONVERSATIONS/CONVERSATION/REPLIES/CONTENT/SEND/ACTION/LOOKUP`），
  URL、方法、消息 binding、动作 binding 与幂等键都由主进程决定。
- 回复是 POLL；`TEXT_SNAPSHOT` 整体替换，`unchanged` 轮询不会清掉正在阅读的正文。
- 发信或动作失败时保留原 requestId 并给「查询回执」，不会自动重发；不可用动作保留在界面上并显示原因码。
- 审批类动作在提交前展示完整问题上下文。

实现位置：`packages/client-access/src/`（端口、操作白名单、状态类型）、
`electron/main/personal-access/`（绑定、令牌、CA 钉扎 fetch、持久 pending）、
`electron/main/ipc/personalAccess.ts`、`src/renderer/app/PersonalAccessPanel.tsx`。
确定性测试：`tests/unit/client-access-port.test.ts`、`personal-access-session.test.ts`、
`personal-access-ipc.test.ts`、`personal-access-loopback.test.ts`（回环 HTTP 线路，非真实 ACS）、
`tests/renderer/personal-access-panel.test.tsx`。

本节的通过范围仅限上述本机测试/构建；真实 PAC 配对、真实模型旅程与其它前端采用不在本节范围内。

## 证据边界

本目录的 `pnpm test`、`pnpm build` 和 `-CheckOnly` 只能证明对应的本地测试/构建/握手结果。除非另有
完整运行记录，不得据此宣称真实跨进程多客户端 E2E、升级回滚 E2E、故障注入、Provider 或 GA 已通过。

## 本机个人 Mac 任务入口

显式设置 `CODEAGENT_PERSONAL_ENDPOINT=http://127.0.0.1:<管理网关端口>` 后启动桌面，
显示独立的 Mac 任务界面。此模式连接生产 `/api/personal/v1`，不要求或宣称 ACS
`/api/v2` 握手资格。未设置时继续使用原 Workbench 连接流程。

endpoint 仅在 main 读取，必须是无路径、凭据或查询的本机 HTTP origin。main 持有生产
个人网关的 cookie/tab 会话，通过原 preload/IPC 的固定操作白名单代理；renderer 不持有
endpoint、cookie、bearer 或任意 HTTP 权限。该网关采用本机 owner 会话，无需另造 bearer。

界面只创建已登记 `macos` / `MAC_MANAGED` 任务。预检未支持的操作不启用。
创建请求的五字段正文及原请求键保存在本 profile 的本机界面存储中；重启后可只读恢复原请求，
回执未确认时仅允许按服务端读回的原正文和原键继续核对。STOP 保存完整 guard 和原键，
后续按钮只读取原回执。任务状态、公开输出、活动与成果来自原来源；成果核对实际 bytes 的
SHA-256，STOP 的请求受理、remoteStopConfirmed、localQuiescent、quiescent 分别呈现。

`pnpm e2e:mac` 需由 EDC `distribution/macos/verify-web-electron.py --lane electron`
注入独立真实 Host/管理网关环境；同时传入 `--drop-create-reply` 验证回执丢失后的原键恢复。
runner 使用真实 Electron 窗口点击、进程重启、preload/IPC 与 main HTTP，不装假 bridge 或路由响应。
输出 `MAC_E2E_OUTPUT_DIR/result.json`（`mac-electron-e2e/1`）及过程截图；真实资格仍需核对
外层 runtime 的 Host 账本、Apple 验收报告和 STOP 事实，客户端退出码不能单独授予整链资格。
