# AgentDesktopCode 工作约定

本仓是 [xagtlink/AgentDesktopCode](https://github.com/xagtlink/AgentDesktopCode) 的公开桌面端。先沿用户操作找到入口、请求、执行端和界面结果。只改授权范围。涉及启动、导航、Agent 列表或其他核心流程与页面时，先说明原因和行为变化并取得授权，演示、测试构建同样适用。

## 按任务找入口

- 配对、Relay、审批和手机请求从 `device-gateway/src/gateway-main.ts` 与 `/personal/v1` 追踪。共享网关逻辑在 `packages/personal-gateway-core/`。保留身份校验、配对范围与拒绝路径，不能用实际会员数据当测试样本。
- 桌面工作台在 `codeagent-desktop/`，管理界面在 `control-plane-web/`。服务协议以 `service-dependency.lock.json` 和 `contracts/` 为准。更新快照后在工作台执行 `pnpm gen:protocol` 并检查差异，不手改生成文件。
- `client-access/` 提供客户端请求和合同样例。请求超时后用原 `requestKey` 查结果，避免重复执行。改动 Worker 识别、审批、任务状态或消息格式时，同步核对 [AgentWorkersCode 工作约定](https://github.com/xagtlink/AgentWorkersCode/blob/main/AGENTS.md) 和双方的合同测试。
- `agent-link-linux/`、`agent-link-windows/` 负责本机宿主、进程和安装包，更新工具在 `packages/agent-link-update/`。需要桥接源码时将两仓并列检出，或显式指定 Linux 的 `WORKERS_REPO`、Windows 的 `-CliBridge`。核对两份源码版本、清单和可选组件是否实际装入。

## 数据和配置

- 凭据从环境或项目外的用户配置读取。Windows 新授权按用户存放，保留显式 `LINK_PROFILE_FILE` 和旧授权的读取、检查、撤销。禁止提交会话数据库、账本、文件访问密钥、签名材料、真实日志及开发机路径。
- 需要模型时读取 `MODEL_BASE_URL`、`MODEL_NAME`、`MODEL_API_KEY`。缺少绑定要明确提示，禁止静默切到其他端点。只在明确授权的场景运行真实模型和真机测试，报告时区分直连与 Relay。

## 按改动范围验证

使用 Node 24.18 以上的 24.x。各目录独立安装依赖，保留各自锁文件。命令从所列目录执行。

| 目录 | 本地验证 |
| --- | --- |
| `device-gateway/` | `npm ci`、`npm run typecheck`、`npm test`、`npm run build`。两仓同时检出时核对桥接测试是否实际运行 |
| `codeagent-desktop/`、`control-plane-web/` | 分别运行 `pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm test`，构建改动再跑 `pnpm build` |
| `client-access/` | `node --test client-access.test.mjs` |
| `conversation-assets/` | `uv run --frozen --extra test pytest`，只用隔离测试数据 |
| `agent-link-linux/` | `sh packaging/build.sh`，核对包内清单和依赖许可 |
| `agent-link-windows/` | `dotnet build tests/AgentLink.Contracts.Smoke -c Release`，在 Windows 实测对应合同。交叉编译不能验证 ACL、安装和进程行为 |

## 提交和合入

- 仓库归 `xagtlink`。日常维护使用协作者 `wuzhangf`，维护者提交用 `git -c user.name=wuzf -c user.email=wuzhangf@gmail.com commit`，不改全局配置，不附 AI 署名。外部贡献者使用自己的身份。
- 先核对 Git 根、`origin`、当前改动和工作树。以最新 `origin/main` 为基线，只推本次的 `feature/*`、`fix/*` 或 `hotfix/*`。保留未合并工作，不向历史备份推送，不镜像旧分支。
- `main` 是唯一长期分支。所有账号（包括所有者）都走 PR，等 GitHub Actions 的 Gitleaks `scan` 通过。禁止直推、强推、删除主干。合后核对提交已进入远端主干、没有其他工作树占用，再清理任务分支。
- 提交前检查暂存差异，推送前运行 `gitleaks git . --log-opts=HEAD --config .gitleaks.toml --redact=100`。只为逐条核实的历史误报保留精确指纹。发现真凭据按 [安全报告](SECURITY.md) 处理。
- PR 写清受影响的入口、协议兼容性、实测命令、跳过项和回退方法。公开仓只维护源码与通用构建。合并不会发布官方安装包，禁止加入签名、分发凭据或官方发布任务。
