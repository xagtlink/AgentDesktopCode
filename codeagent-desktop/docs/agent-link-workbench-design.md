# Sage Code 工作台详细设计

多窗口、额度接入与三套界面设计见[工作台与 TUI 多窗口设计](workbench-concepts/README.md)。

2026-12-01 · Windows 工作台 · Electron、Agent Link Host 与 CLI Bridge

## 1. 产品决策

在现有 Electron 工程内增加独立工作台。用户打开后能看到有哪些 Agent、上次在哪个工作区做到一半、接下来这条消息会交给谁。首版交付从发现托管工作区到打开历史、新建、续聊、恢复草稿的一条完整路径。

沿用窗口安全配置、profile、React、React Query、Markdown 渲染和长列表组件。Sage Code 有独立的页面、preload、IPC 和数据模型。旧 Workbench 的会话、任务、交付和终端围绕 ACS Service 设计；在那棵组件树中增加第三种数据源，会让每次选中、发送和恢复都引入额外的来源判断。另起 Electron 工程则要重复维护已有的窗口、构建和渲染能力。

t3code 的参考点是以会话为中心的工作流程，以及多个客户端访问同一会话的体验。桌面端的设计以本地 Agent Link 实际能返回的数据为准。[T3 Code 项目说明](https://github.com/pingdotgg/t3code#what-you-get)

## 2. 页面与交互

| 区域 | 用户动作 | 行为 |
| --- | --- | --- |
| 左栏 Agent | 选择「全部 Agent」或具体 Agent | 从 Host 登记的引擎生成选项。选中后筛选工作区与会话，恢复该筛选上次打开的目标。 |
| 左栏工作区 | 展开、折叠、点击标题下的会话 | 同一路径的注册项归入同一工作区；名称显示目录末段，悬停可见完整路径。组内按来源时间倒序排列。全部视图在会话标题下标明 Agent。 |
| 新会话 | 点击左栏「新会话」或工作区旁的加号 | 主按钮优先使用当前工作区，组内加号明确指定工作区。唯一可用注册项直接打开空白输入框；有多个候选时选择执行 Agent。首条消息发送前仅创建本地草稿。 |
| 中央时间线 | 打开历史、读取更早消息、查看工具过程 | 使用安全 Markdown 显示正文。工具调用、结果和思考记录按来源类型折叠，文本截断有提示。实时尾部由来源返回。 |
| 输入框 | 编辑、切换、重开、发送 | 按注册项和会话保存草稿。按钮或 Ctrl/Cmd+Enter 发送，中文输入法组合期间快捷键不提交。输入框显示实际执行的 Agent。 |
| 左下连接状态 | 查看连接状态、手动刷新 | 连通性与工作区可用性分别展示。Host 尚未运行时有重连入口，已保存的草稿留在本机。 |

例如，同一工作区同时注册 Codex 和 Claude。点击「Claude Code」可以查看它自己的历史，点击「新会话」会选中该工作区的 Claude 注册项。从「全部 Agent」点开一条已有的 Codex 会话，续聊仍使用该会话绑定的 Codex 注册项。切换左栏是一次导航，跨 Agent 交接应当是以后单独设计的显式操作。

## 3. 运行边界

```text
React 工作台
  ├─ Agent 筛选 / 工作区树 / 会话时间线 / 草稿
  └─ window.agentLink 的具名方法
       ↓ Electron IPC
Electron 主进程
  ├─ 校验发送方、请求字段、游标、消息大小
  ├─ 从 Host 回包投影出工作台需要的字段
  └─ 当前 Windows 用户的 Agent Link 命名管道
       ↓
AgentLink.Host → 已登记的 CLI Bridge / Worker → 原生 Agent 会话
```

- **Electron** 管理用户界面、显示缓存、阅读位置和提交中的请求。窗口沿用沙箱、上下文隔离和 CSP。每个 Link IPC 校验当前窗口、顶层 frame 和完整页面地址。
- **Link Host** 持有注册信息和 Worker 连接，决定工作区能否运行、会话属于哪里。桌面通过命名管道连接，Worker 的端口和认证资料由 Host 管理。
- **Worker 和原生 Agent** 持有执行状态、幂等账本及原始会话记录。渲染器等待来源历史确认消息，不把用户提交或短暂的流式输出自行记为一条永久回复。

实现入口见 [Electron 启动](../electron/main/main.ts)、[preload](../electron/preload/linkPreload.ts)、[接口类型](../electron/shared/link.ts)、[工作台](../src/renderer/link/LinkWorkbench.tsx)。

## 4. 本机协议与能力范围

Windows Host 按当前用户 SID 和规范化的状态目录派生命名管道实例。桌面主进程按同一规则计算实例名。管道帧由 4 字节小端长度和 UTF-8 JSON 组成，正文上限为 131072 字节。读取支持分片，单次交换有 10 秒期限。Host 同时服务一条管道连接；桌面串行发请求，仅对连接阶段的占用做有限重试。

| 渲染器方法 | Host 操作 | 关键绑定与返回值 |
| --- | --- | --- |
| `catalog()` | `managedAgents` | 返回实例标识和注册项的 key、engine、project、enabled、running。 |
| `sessions(agentKey)` | `agentSessionList` | 按注册项取最近会话，包含 ID、标题、时间、活动/暂停标记和可选 taskId。当前 Host 每个注册项最多返回 30 条。 |
| `transcript(request)` | `agentSessionTranscript` | 绑定 agentKey、sessionId；支持 before 或 after，增量读取可携带 liveSeq。校验 schema 和回包 sessionId。来源每页至多 20 条持久消息，另可带实时尾部。 |
| `send(request)` | `agentSessionSend` | 绑定 agentKey、原文、requestKey。续聊还携带 sessionId；创建时省略此字段。成功回包须含 taskId。单次输入上限按 UTF-8 计为 16 KiB。 |
| `capabilities(agentKey)` | `agentWorkbenchCapabilities` | Worker 对当前注册项声明共享会话、模型、每个模型可选的强度、运行控制和轮次变更。 |
| `send(request)` 带模型选项 | `agentWorkbenchSend` | 新会话可选 model 和 effort，Worker 按实时目录校验。模型、强度和正文一起进入幂等请求。 |
| `run(target)` | `agentWorkbenchRun` | 从当前注册项的任务账本和活跃子进程取得运行状态及待答卡片。 |
| `action(request)` | `agentWorkbenchAction` | 按 sessionId、taskId、generation、commandId 核对当前轮次。停止和答复复用 Worker 已有的操作回执。 |
| `review({agentKey, sessionId, turnId?})` | `agentWorkbenchReview` | 返回会话近期原生轮次、选中轮次的文件补丁以及截断标记。 |

注册项须已启用、正在运行且声明共享会话，才能发起对话。旧版 Host 或 Worker 缺少能力接口时，桌面用原有会话列表请求验证能否聊天。新控制项随能力声明出现。

[Host 管道定义](../../agent-link-windows/src/AgentLink.Contracts/LinkProtocol.cs) · [Host 会话实现](../../agent-link-windows/src/AgentLink.Host/ManagedAgents.cs) · [桌面管道传输](../electron/main/link/pipe.ts) · [桌面协议映射](../electron/main/link/operations.ts)

## 5. 状态、身份与持久化

**引擎名用于筛选，注册项 key 用于执行。** 两个目录都能有 Codex，两种 Agent 也可能出现相同的原生会话 ID。展示工作区时按规范化路径分组；读取和写入始终使用 Host 的原始注册项 key。会话身份为 Host 实例、注册项 key、sessionId 的组合。

| 数据 | 来源 | 生命周期 |
| --- | --- | --- |
| Agent 目录、最近会话 | Host | React Query 内存缓存。目录约 12 秒，当前筛选内的可用注册项约 6 秒刷新一次。 |
| 会话正文、实时尾部 | Worker 历史 | 当前会话的内存视图。切换时卸载旧视图，迟到回包不进入新时间线。 |
| 最近选择、各筛选最近会话 | 本地 UI | Electron profile 中的 localStorage，按 Host 实例分区。 |
| 草稿 | 本地 UI | 按实例、注册项、会话保存。每个注册项有一个独立的新会话草稿槽。 |
| 阅读位置 | 本地 UI | 离开底部时记录可见的数字消息 ID；回来时通过来源游标恢复到该消息附近。在底部则打开最新一页。 |
| 待确认请求 | 本地 UI + Host 回执 | 本地保留原始请求及可选 taskId。收到明确结果或用户核对后清除。 |

本地数据使用带版本前缀的键，与旧工作台分开。草稿和待确认原文属于本地用户内容，保存在当前桌面 profile 中；不涉及模型 key、Worker token 或系统凭据。存储不可写时提示草稿风险；无法先保存请求记录时阻止提交，避免崩溃后丢失原请求键。[本地状态与合并](../src/renderer/link/state.ts)

## 6. 三条关键流程

### 打开与跟随会话

从最近一页或阅读书签开始。点击「读取更早的消息」时用 before 向前翻页，并补偿列表高度变化。增量读取向 Host 传最近的数字 ID 和实时序号，不持有长轮询连接。活跃时约 1.2 秒刷新，空闲约 3 秒；收到整页积压时缩短间隔。已持久消息按数字 ID 合并去重，单独的 live 行随来源替换；同一正文落入正式历史后收掉重复尾部。显示使用已有的虚拟消息列表。[会话时间线](../src/renderer/link/Timeline.tsx)

### 新建与续聊

1. 根据工作区和 Agent 选择具体注册项。已有会话沿用它的 sessionId。
2. 生成一次 requestKey，先将目标、原文和键写入本机待确认记录，再向 Host 发送。提交期间锁定该输入槽，切换到其他会话不会改写原目标。
3. 续聊收到回执后清理草稿，正文从来源同步。新建收到 taskId 后保留回执，等待同一注册项的历史列表出现相同 taskId。
4. 匹配成功才切换到正式 sessionId。历史尚未可见时显示等待状态；重启后继续用原记录核对。匹配不依赖标题、时间或列表顺序。

### 断线、重试与人工核对

明确的忙碌或已知请求拒绝返回到可编辑草稿。超时、管道中断或格式异常可能发生在执行之后；界面保留原请求，只在用户点击「用原请求重试」时提交相同的键、目标和正文。若任务一直未进入最近 30 条，用户可先在 Link 核对，再显式清除本机记录。清除只影响桌面，下一次发送生成新键。[发送与恢复](../src/renderer/link/Composer.tsx)

## 7. 启动、兼容与交付

在 Windows 上先打开 Agent Link，启用至少一个支持共享会话的工作区。以下命令在 `codeagent-desktop` 目录执行。

```powershell
npm run build
npm start
```

Windows 无参数启动直接加载 `link.html` 和专用 preload。默认 profile 名为 `link-workbench`，显式指定的 profile 优先。`npm run start:link` 是显式 Link 入口。需要 ACS / Service 时使用 `npm run start:service` 或原有 Service 专项启动器，它们传入 `--service-workbench`。macOS、Linux 无参数启动仍使用 Service 工作台。

Windows 工作台、Host 和 Link 安装包内的 CLI Bridge 共同提供会话能力。Sage Code 现有独立 Windows x64 安装包构建入口，首次运行会检测本机 Link，并提示注册或启用工作区。[安装与验证](../README.md) 开发验证使用独立的状态目录与桌面 profile。各组件按所需能力升级；macOS/Linux 的新 Host 适配另行安排。

## 8. 模型、运行控制与轮次审阅

- **模型与强度**。新会话的输入框列出该注册项的模型。选中模型后才显示其支持的强度。选择值随草稿保存在桌面。会话标题下显示原生历史记录的实际模型和强度，记录不足时省略该字段。空闲 Codex 会话经 Worker 恢复时沿用历史中记录的模型及强度。
- **运行与答复**。会话列表显示已知运行结果。打开会话后，从 Worker 拉取该会话最近受管任务。停止按钮要求 Worker 此刻仍持有活跃子进程。问题卡展示原始题目、允许选项和时间；有结构化工具审阅信息时附工具、目标、完整性与截止时间。提交前保存请求键。点击重试沿用同一请求，过期、已处理或已换轮的卡片会由 Worker 拒绝。来源为桌面的答复记录在 Worker 一侧。
- **文件审阅**。右栏按原生 turn ID 选轮次、按文件分组展示 unified diff。Codex 适配读取成功完成的原生文件事件，保留操作顺序。编辑器手改、其他会话修改和缺少原生文件事件的 shell 写入均不会算入本轮。新增行以新文件行号引用，删除行以原文件行号引用。点击行只写入当前草稿，由用户决定何时发送。
- **读取范围**。Worker 先从原生会话头核对工作区，再读取 JSONL 或 zstd 历史。选轮范围为末尾 4 MiB 内最近 8 轮。单轮返回至多 24 个文件事件、12,000 个补丁字符，截断时在面板提示。压缩记录解压超过 64 MiB 时返回专门提示。运行控制与审阅各有独立能力声明，本轮文件审阅当前由 Codex CLI 提供。

## 9. 验证与验收

| 检查 | 验收观察 |
| --- | --- |
| 筛选与路由 | 两个 Agent 共享项目路径和同名会话 ID 时，各自只展示、续聊对应注册项。 |
| 草稿与恢复 | 在 A 输入未发送文字，切到 B 再切回 A，恢复原草稿；恢复待确认请求时不触发自动重发。 |
| 创建/续聊 | 新建先拿 taskId，再定位到对应的 sessionId；下一次发送携带该 sessionId。 |
| 幂等与失败 | 在 Host 接受首发后主动断开管道；重启 Electron，人工重试的注册项、原文和键与第一次完全一致。 |
| 阅读 | 可以向前翻页；数字 ID 重复时只显示一次，实时尾部在正式正文到达后消失。 |
| 真实 Host 只读 | 从真实 Electron 窗口发现当前注册项，打开一条已有 Codex 会话并显示正文；独立 preload 中只有 Link 客户端。 |
| 真实 CLI 与桌面双向续聊 | 2026-12-01 在本机完成。CLI 建立会话，桌面从该会话回忆 CLI 标记，CLI 按原 UUID 恢复并回忆桌面标记。保持打开的 Electron 窗口收到最后的 CLI 回复。 |

本次联验使用 `gpt-5.6-sol`，推理强度为 `medium`。原生会话 ID 为 `01a23185-abfa-7e60-9dae-35c05310e1d4`。桌面回复 `RIVER-MX4NQR3F`，CLI 恢复后回复 `MAPLE-O5Z84KDA`。每轮提问只要求回忆对端提供的标记，未在本轮问题中提供预期答案。核验依据为 CLI 的 `thread.started`、Host 回传的 `sessionId/actualModel/actualEffort` 和窗口中实际渲染的回复。

2026-12-01 在隔离的真实 Link Host 和 Worker 上，从桌面选择 `gpt-5.6-sol / medium` 创建会话。桌面确认 Agent 发出的请求后，Agent 新建 `review-note.txt`。点击第 1 行加入草稿，继续发送后文件从 `RIVER-29` 改为 `MAPLE-42`。同一会话的后续测试中，Worker 拒绝旧轮次的停止请求，接受当前轮次的停止。最后用本机 Codex CLI 按桌面原生 UUID 恢复，在要求只根据对话作答的提问中按顺序回忆两个标记。验证对象为演示工作区内的测试文件。

随后在桌面看到 CLI 的两个标记，并对 Agent 发起的 `item/requestApproval` 选择「拒绝」。Worker 保存了 `decision=拒绝` 和 `reviewedBy=desktop`。原生记录中五次 turn_context 均为 `gpt-5.6-sol / medium`。这次审批验证覆盖 Agent 发起的问题卡。

可复现命令如下。第二条使用一次性 profile、隔离的本机命名管道和合成历史，第三条连接已安装 Host 并只读访问。Worker 仓库另有 `node --test cli-bridge/test/turn-review.test.mjs`，覆盖明文、压缩历史、失败补丁、越界路径和轮次归属。

```powershell
node node_modules/vitest/vitest.mjs run tests/unit/link-workbench.test.ts
node scripts/link-workbench-e2e.mjs
node scripts/link-workbench-e2e.mjs --live-readonly
```

本次构建、渲染器类型检查、Link 单元测试、隔离 Electron 端到端和真实 Host 只读检查通过。全量 Vitest 有 2 项失败，分别是旧个人任务面板的轮询时序和旧设置页标题的 CSS 断言；在未改动的基线 `c3eecd2` 上均能复现。项目级 `npm run typecheck` 的测试类型配置也在同一基线复现 8 条旧错误，位于 `ManagedModelPanel.tsx` 和 `native-conversation-paging.test.tsx`。
