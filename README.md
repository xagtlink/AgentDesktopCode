# AgentDesktopCode

用 **Sage Code** 在电脑上选择 Git 仓库、发起编程任务、查看工具调用和逐轮审阅改动。需要从手机连接这台电脑时，另装 **Agent Link**，由它管理配对、工作区和授权。

本仓提供桌面界面、Web 管理台和设备网关。[AgentWorkersCode](https://github.com/xagtlink/AgentWorkersCode) 提供实际执行任务的 Worker，以及连接本机 CLI 的适配器。

| 我想做什么 | 从哪里开始 | 需要哪些源码 |
|---|---|---|
| 在 Windows 上完成第一个编程任务 | [Sage Code + Pi](#sage-code) | 两仓，先编译 Pi |
| 先看看管理界面，暂时没有模型密钥 | [Web 只读示例](#web-demo) | 仅本仓 |
| 在 Windows 或 Linux 上连接手机、管理已安装的 CLI | [安装 Agent Link](#agent-link) | 两仓，打包时读取 `cli-bridge/` |
| 用桌面 Agent 只读查询其他电脑的会话和文件名 | [接入说明](device-gateway/LINK-QUERY.zh-CN.md) | 已安装支持跨机查询的 Link 时无需源码 |
| 在终端提交任务，或自己接入 Worker API | [Worker 快速开始](https://github.com/xagtlink/AgentWorkersCode#quickstart) | 仅 AgentWorkersCode |

<details>
<summary>English quick start</summary>

This repository contains the Sage Code desktop workbench, Agent Link gateway and web console. [AgentWorkersCode](https://github.com/xagtlink/AgentWorkersCode) runs tasks. For a local Windows setup, clone the two repositories side by side and run the [build commands](#sage-code) below with Git, Node.js 24.x (24.18 or newer), npm and pnpm. Set `MODEL_BASE_URL` (a Chat Completions compatible API base), `MODEL_NAME`, `MODEL_API_KEY` and a separate random `WORKER_LOCAL_TOKEN` of at least 24 characters in the launching shell.

Run `pnpm start:pi` in `codeagent-desktop/`. Choose a test Git repository with a commit, enter a prompt and select **开始任务**. Review the changes in the task copy. Only committed files from HEAD are used. Agent Link is optional for this workflow. For a no-key preview, open the [read-only web demo](#web-demo).

</details>

<a id="sage-code"></a>
## 在 Windows 上运行 Sage Code

第一次使用建议直接运行 Sage Code 和内置 Pi。桌面端会启动或复用本机 Pi 进程，通过 `127.0.0.1` 提交任务。无需手机、Agent Link、独立后端服务或另装 Pi CLI。

### 1. 下载并编译

准备 Git、**Node.js 24.x（至少 24.18）** 和 npm。桌面端使用 `pnpm@11.24.0`，可通过 `corepack enable pnpm` 启用。首次安装依赖和下载 Electron 需要联网。

从同一个父目录打开 PowerShell。下面的命令会在两个目录中分别安装依赖，最后停在 `AgentDesktopCode/codeagent-desktop`。

```powershell
git clone https://github.com/xagtlink/AgentDesktopCode.git
git clone https://github.com/xagtlink/AgentWorkersCode.git

cd AgentWorkersCode/pi
npm ci
npm run build

cd ../../AgentDesktopCode/codeagent-desktop
pnpm install --frozen-lockfile
pnpm build
```

编译后应能找到 `AgentWorkersCode/pi/dist/host/main.js` 和桌面端的 `dist-electron/`、`dist/renderer/`。如果两个仓库没有并排放置，请用实际路径切换目录，并把 `SAGE_PI_WORKER_ROOT` 设为 **`AgentWorkersCode/pi` 的绝对路径**。

### 2. 配置模型并启动

在启动桌面的同一个终端中提供以下环境变量。已有配置可直接使用。不要把密钥写入源码、命令历史或截图。

| 变量 | 填什么 |
|---|---|
| `MODEL_BASE_URL` | 支持工具调用的 Chat Completions 兼容 API 基址，通常以 `/v1` 结尾，省略 `/chat/completions` |
| `MODEL_NAME` | 该服务实际提供的模型 ID |
| `MODEL_API_KEY` | 该服务的访问密钥 |
| `WORKER_LOCAL_TOKEN` | 桌面端和本机 Worker 共享的随机令牌，至少 24 个字符，单独生成并妥善保存 |

初次试用可在 PowerShell 中交互输入。以下命令仅设置当前终端的环境变量，并为本次试用生成一个随机令牌。若要复用已有 Pi 实例，先设置原令牌。

```powershell
$env:MODEL_BASE_URL = Read-Host 'API base URL'
$env:MODEL_NAME = Read-Host 'Model ID'
$env:MODEL_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'API key' -AsSecureString)).Password
if (-not $env:WORKER_LOCAL_TOKEN) {
  $env:WORKER_LOCAL_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('hex')"
}
pnpm start:pi
```

使用 OpenCode Go 时还需设置 `LLM_HEADER_x_opencode_session`。提交真实任务会将相关上下文发给所选模型服务，可能产生费用。请先选一个不含敏感数据的测试项目。

### 3. 跑通第一个任务

1. 在「新建任务」中点击「选择 Git 仓库」，选择一个**至少有一次提交**的本地项目根目录。
2. 输入「阅读 README，说明这个项目如何运行测试。只做分析，不修改文件。」确认模型来源后点击「开始任务」。
3. 在时间线查看模型回复和工具调用。需要你决定时，核对请求再答复。若界面显示「核对创建回执」，先核对原请求，避免重复执行。
4. 想试修改时，可继续要求「给 README 加一个最小使用示例」。在右侧查看本轮差异和测试结果，确认后再采纳需要的改动。

Pi 从所选仓库的 `HEAD` 创建任务副本。未提交的本地改动不会进入副本，任务中的编辑也不会自动写回原目录。关闭窗口后本机 Pi 可能继续运行，需要中止任务时先点「停止运行」。

### 4. 可选安装包

在 Windows x64 上使用 **x64 Node.js**，从 `codeagent-desktop/` 运行 `pnpm package:windows`。完成后双击 `release/` 下的 `Sage Code Setup <版本>.exe`，按当前用户安装。安装包包含 Pi 和 Node 运行时。目标电脑仍需 Git 和模型配置。

从开始菜单启动的应用不会继承另一个 PowerShell 窗口里临时设置的变量。首次验证可从已配置的终端启动安装后的程序。长期使用请通过本机凭据管理工具提供稳定的令牌和模型配置。更多操作见 [Sage Code 指南](codeagent-desktop/README.md)。

<a id="web-demo"></a>
## 无需模型的 Web 只读示例

只需本仓。从 `AgentDesktopCode` 根目录运行以下命令。

```sh
cd control-plane-web
pnpm install --frozen-lockfile
pnpm dev
```

打开 [个人管理台示例](http://localhost:5190/personal.html?demo=1&readonly=1)。若 Vite 改用了其他端口，请用终端打印的地址加上 `/personal.html?demo=1&readonly=1`。看到「示例数据」横幅即可浏览项目和任务，页面不会提交真实任务。

`pnpm build` 生成 `dist/`。接入真实服务前请参阅 [Web 管理台](control-plane-web/README.md) 和 [个人管理网关](control-plane-web/server/management/README.md)。

<a id="agent-link"></a>
## 安装 Agent Link

Agent Link 在电脑上运行设备网关，向已配对的手机提供控制入口。它也能通过另一仓的 [CLI 桥](https://github.com/xagtlink/AgentWorkersCode#cli-bridge) 使用本机已安装并登录的 CLI。移动客户端和第三方 CLI 需另行准备。以下命令均从 `AgentDesktopCode` 根目录执行，假设两仓并排检出。

### Windows x64

安装 .NET 10 SDK 和 WiX 6，按 [Windows 构建说明](agent-link-windows/README.md#build) 准备指定版本的 Windows x64 Node.js ZIP，将 `node.exe` 与 `LICENSE` 解压到同一目录。这里的 `-Node` 指向**打入 Link 安装包的 Node.js 26.13.1 运行时**，开发环境仍用上文的 Node 24.x。

```powershell
npm --prefix device-gateway ci
$runtime = Read-Host 'Full path to the extracted node.exe'
.\agent-link-windows\packaging\build.ps1 -Dotnet (Get-Command dotnet.exe).Source -Wix (Get-Command wix.exe).Source -Node $runtime
```

运行 `.local/agent-link-windows-release/` 下的 MSI。打开托盘中的 Agent Link，注册工作区并选择引擎，按需在「连接手机」中配对。重复打包时使用 `-OutputRoot` 指定新的输出目录。要从 Sage Code 查看 Link 会话，可在 `codeagent-desktop/` 执行 `pnpm start:link`。基础构建支持直连，会员中继和文件组件需要额外的打包输入。

连接异常时先看 [Windows VPN 分流与连接测试指南](agent-link-windows/docs/vpn-routing.zh-CN.md)。Windows 新授权默认保存在当前用户的 `%LOCALAPPDATA%\Steercrew\AgentLink\env.properties`。显式指定的绝对路径 `LINK_PROFILE_FILE` 优先，旧授权仍可按标识读取。通知配置可单独设置 `DEVICE_GATEWAY_NOTICE_PROPERTIES_FILE`。

### Ubuntu 24.04 x86_64

目标机需有 `systemd --user` 会话。构建脚本使用 Git、curl、tar 和 xz，下载并校验随包的 Node 运行时。若默认输出目录已存在，请给脚本传入 `--out 新目录`。

```sh
npm --prefix device-gateway ci
sh agent-link-linux/packaging/build.sh
```

将 `.local/agent-link-linux-release/agent-link-*-linux.tar.gz` 复制到目标机的空目录。在该目录中以普通用户执行以下命令。首次安装会启动用户服务，默认允许局域网连接，请在可信网络操作。

```sh
tar -xzf agent-link-*-linux.tar.gz
sh install.sh
systemctl --user status agent-link.service
sh install.sh pair
```

在手机端选择这台电脑并输入一次性配对码。只向可信设备发放授权。配置绑定地址、选择 CLI 工作区、升级和卸载见 [Linux 指南](agent-link-linux/README.md)。

## 常见问题

| 现象 | 先检查 |
|---|---|
| 找不到 Sage Pi 运行时 | 在 `AgentWorkersCode/pi` 运行 `npm ci` 和 `npm run build`，核对 `SAGE_PI_WORKER_ROOT` |
| 桌面连不上已启动的 Pi | 将 `SAGE_PI_URL` 设为 Worker 打印的 `http://127.0.0.1:端口`，使用相同的 `WORKER_LOCAL_TOKEN`。恢复自动启动时取消 `SAGE_PI_URL` |
| 打包找不到 `cli-bridge/host.mjs` | 检查两仓相对位置。Linux 可设置 `WORKERS_REPO`，Windows 可用 `-CliBridge` 指向该文件 |
| 想测试网关或写自己的客户端 | 查看 [网关入口及启动参数](device-gateway/src/gateway-main.ts)、[客户端示例](client-access/README.md) 和 [协议快照](contracts/) |

[开发与测试](AGENTS.md) · [会话存储与恢复](conversation-assets/RECOVERY.md) · [安全报告](SECURITY.md) · [MIT 许可证](LICENSE)

源码构建不包含官方签名和发布凭据。
