# AgentDesktopCode 工作约定

## AI 开发与交付

- 本仓唯一开发远端为 `origin`（[GitHub · xagtlink/AgentDesktopCode](https://github.com/xagtlink/AgentDesktopCode)）。`main` 是唯一长期开发主干。先核对 Git 根、推送地址、工作树及未提交内容，获取最新 `origin/main`。并行任务用独立工作树，不覆盖他人修改。
- 用户委托开发且未另限范围时，AI 负责实现、测试、提交、合并、推送及清理本次分支。仅咨询、评审或明确只做本地修改时遵守该范围。按任务从最新主干建立 `feature/*`、`fix/*` 或 `hotfix/*` 短期分支。跨仓分别提交并验证生产者和消费者。
- 只暂存本次文件，审查暂存差异，运行相关测试和构建。维护者提交用 `git -c user.name=wuzf -c user.email=wuzhangf@gmail.com commit`，不改全局配置，不附 AI 署名。外部贡献者使用自己的身份。
- 仓库由 `xagtlink` 持有，日常使用 `wuzhangf` 协作者身份。只向 `origin` 推送本次同名任务分支，由 AI 创建面向 `main` 的 PR，等待 Gitleaks `scan` 和所有必需检查通过后按保护规则合入。所有账号均禁止直推、强推或删除主干。历史备份只读，禁止镜像旧引用或合入旧历史。
- 检查失败、冲突或权限不足时先排查，无法安全继续时保留工作并说明阻塞。核对远端主干已包含提交或 PR 合并结果，且无工作树占用后，只清理本次已合入的本地和远端任务分支。保留未合并工作、恢复引用和发布标签。交付时报告提交、测试、未验证项和实际发布状态。
- 代码合入与安装包发布分开。公开仓不放私有源码、运维入口、签名或分发凭据。

本仓是 [xagtlink/AgentDesktopCode](https://github.com/xagtlink/AgentDesktopCode) 的公开桌面端。先沿用户操作找到入口、请求、执行端和界面结果。只改授权范围。涉及启动、导航、Agent 列表或其他核心流程与页面时，先说明原因和行为变化并取得授权，演示、测试构建同样适用。

## 按任务找入口

- 配对、Relay、审批和手机请求从 `device-gateway/src/gateway-main.ts` 与 `/personal/v1` 追踪。共享网关逻辑在 `packages/personal-gateway-core/`。保留身份校验、配对范围与拒绝路径，不能用实际会员数据当测试样本。
- 桌面工作台在 `codeagent-desktop/`，管理界面在 `control-plane-web/`。服务协议以 `service-dependency.lock.json` 和 `contracts/` 为准。更新快照后在工作台执行 `pnpm gen:protocol` 并检查差异，不手改生成文件。
- `client-access/` 提供客户端请求和合同样例。请求超时后用原 `requestKey` 查结果，避免重复执行。改动 Worker 识别、审批、任务状态或消息格式时，同步核对 [AgentWorkersCode 工作约定](https://github.com/xagtlink/AgentWorkersCode/blob/main/AGENTS.md) 和双方的合同测试。
- `agent-link-linux/`、`agent-link-windows/` 负责本机宿主、进程和安装包，更新工具在 `packages/agent-link-update/`。需要桥接源码时将两仓并列检出，或显式指定 Linux 的 `WORKERS_REPO`、Windows 的 `-CliBridge`。核对两份源码版本、清单和可选组件是否实际装入。

## 数据和配置

- 凭据从环境或项目外的用户配置读取。Windows 新授权按用户存放，保留显式 `LINK_PROFILE_FILE` 和旧授权的读取、检查、撤销。禁止提交会话数据库、账本、文件访问密钥、签名材料、真实日志及开发机路径。
- 需要模型时读取 `MODEL_BASE_URL`、`MODEL_NAME`、`MODEL_API_KEY`。缺少绑定要明确提示，禁止静默切到其他端点。只在明确授权的场景运行真实模型和真机测试，报告时区分直连与 Relay。

## 应急测试与正式修复

- 服务器所有者明确授权应急测试后，AI 可在授权范围内直接连接相关 VPS 排障，无需先申请发布或重复确认。仓库访问权本身不授予服务器访问权。
- 核对目标和运行基线，先观察，再按需临时修改测试代码或配置。确保改动可撤销，保护在用数据，保留现有鉴权与审批。测试不切换版本，不改发布记录。正常发布可覆盖临时改动。结束后撤销临时改动并复测，避免覆盖并发变更。
- 正式修复按本仓流程提交、测试并通过 PR 合入，发布另走正常流程。只公开脱敏后的最小复现，主机信息、凭据和现场记录留在仓外。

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

## 公开合入检查

- 设计讨论、原型、分期计划、交接和历史运行结果归独立文档仓。随包用户指南（包括 Windows VPN 指南）、恢复说明、构建输入、示例和公开协议留在本仓。拆分混合文档前先核对代码、打包和测试引用，公开说明保持可独立使用。

- 提交前检查暂存差异，推送前运行 `gitleaks git . --log-opts=HEAD --config .gitleaks.toml --redact=100`。只为逐条核实的历史误报保留精确指纹。发现真凭据按 [安全报告](SECURITY.md) 处理。
- PR 写清受影响的入口、协议兼容性、实测命令、跳过项和回退方法。公开仓只维护源码与通用构建。合并不会发布官方安装包，禁止加入签名、分发凭据或官方发布任务。
