# Sage Code 桌面工作台 · 会话与 Git 审阅

建议沿用「正文优先」首页。左边找 Agent 和会话，中间读写，右边按需审阅。点开变更后，仍然可以继续读回复、选中文字或起草追问。此提案只涉及 Electron 桌面工程。

[打开离线交互稿](index.html) · [日常会话](conversation.png) · [Git 审阅](review.png)

## Electron 实现

当前 Windows 首页已接入流式会话、工作区 Git 和轮次审阅。工作区按钮读取本机 Git 状态，同一文件可同时出现在未暂存和已暂存两组中。文件或单个差异块可加入暂存区。提交、获取、普通推送、快进拉取、分支操作、已有 worktree 和最近提交都从面板进入。轮次记录按 Agent 和会话读取；引用一行会写入当前草稿。

终端使用同一 WebContentsView 在工作台和独立窗口之间移交，保留当前 PTY 和输入。左栏汇总当前筛选范围内需要答复或已暂停的会话。用量面板根据本地 CC Switch 统计库读取最近七个自然日的请求数和 Token 汇总。

[真实 Electron 界面截图，使用示例会话和临时 Git 仓库](desktop.png)

## 从五个参考里各取一件事

| 参考 | 产品或作品里能看到什么 | Sage Code 的取舍 |
| --- | --- | --- |
| T3 Code | 右侧 diff 可切换轮次、工作区、分支和提交等来源，行评论可以回到输入框。 | 第一版先呈现最容易混淆的两个来源「本轮变更」和「工作区 Git」。用户在本轮记录里选行追问，在工作区里决定提交范围。[Diff 文档](https://github.com/pingdotgg/t3code/blob/main/docs/user/diffs.md) · [Git 工作流](https://github.com/pingdotgg/t3code/blob/main/docs/user/source-control.md) |
| Happy | 不同客户端进入同一条会话，桌面能够管理项目、会话、改动文件和终端。 | 在工作台和 TUI 使用相同的会话标题和 Agent 标识，切回工作台后继续编辑该会话的草稿。左栏直接露出 Agent 名称。[Happy Desktop](https://github.com/slopus/happy-desktop) · [客户端说明](https://happy.engineering/how-it-works/) |
| Paseo | 一个工作区可以同时拥有多个 Agent 会话、终端和 diff，同一 worktree 可以被复用。 | 两个 Agent 指向同一 worktree 时，共享同一份 Git 状态。每次行引用进入当前选中的会话。接入并行工作时，先支持识别已有 worktree。[工作区设计](https://github.com/getpaseo/paseo/blob/main/public-docs/workspaces.md) |
| Linear / Mobbin | Linear 调低了非活动导航的对比度，重新安排标题栏。Mobbin 收录的命令菜单用快捷键组织动作。 | 左栏只突出选中会话。分支和变更入口固定在右上，后续将低频动作和快捷键放入命令菜单。[Linear 设计回顾](https://linear.app/now/behind-the-latest-design-refresh) · [Mobbin 命令菜单实例](https://mobbin.com/explore/screens/6f97cc9a-49ce-44ee-9a99-0a2a86ea97b5) |
| Dribbble 上 Nicolas Solerieu 的 GitHub Desktop 概念稿 | 作者用更少的分隔线和更轻的差异色来提升可读性。 | 文件列表用留白分组，只给差异行加浅底色，行号旁保留加减号。红绿色觉差异不影响辨认。[作者原稿](https://dribbble.com/shots/24111681-GitHub-Desktop) |

## 页面与操作

| 位置 | 日常状态 | 用户操作后 |
| --- | --- | --- |
| 左边 | 项目下展示 Agent 名、会话标题和需要处理的状态。终端与用量固定在下方。 | 切 Agent 恢复其会话与草稿。终端入口沿用现有 Electron 窗口管理。 |
| 顶部 | 展示当前仓库、分支和「变更 N」。N 是当前 worktree 的不重复改动路径数，同一文件同时有暂存和未暂存修改时计一次。 | 点击变更打开审阅。工作树干净时显示 0。首次读取中、权限错误和非 Git 目录各有独立状态。 |
| 中间 | 流式正文占主要宽度，工具记录折叠在回复里。常规更新只改变正文尾部与必要状态。 | 开关审阅面板保留组件实例、输入法组合、选区和阅读锚点。用户上翻时，新输出只更新「回到最新」。 |
| 右边 | 默认收起，用户打开后保留所选来源。宽屏并排，窄窗覆盖在正文上；关闭后焦点回到触发按钮。 | 「本轮变更」展示历史记录、轮次选择和行引用。「工作区 Git」显示未暂存、已暂存和实际 diff；选一行可带路径、行号和原文回到当前草稿。 |
| 右下 | 工作区视图里提供提交说明和「提交已暂存的 N 个文件」。 | 提交成功后显示回执与本地领先数，用户可单独推送到已配置的上游。暂存集合被其他窗口改动时，先刷新范围并提示重新核对。 |

## 桌面工程落点

- [ThreadTools.tsx](../../../src/renderer/link/ThreadTools.tsx) 已有轮次选择、部分历史提示、逐行引用和草稿回调。把 Review 提取成独立组件，嵌进新的审阅面板，保留当前的能力探测、运行控制和待答复请求。继续用 [统一 diff 解析器](../../../src/renderer/app/diff/diffParse.ts) 处理行号、重命名后的路径及增删行。
- [LinkWorkbench.tsx](../../../src/renderer/link/LinkWorkbench.tsx) 管面板显隐、Agent 与会话选择。[Timeline.tsx](../../../src/renderer/link/Timeline.tsx) 管正文阅读体验。Git 查询有独立的缓存和刷新节奏；正文到达时只更新会话。Git 面板关闭时只保留廉价的状态摘要。会话身份使用实例、Agent、会话 ID；Git 缓存与写操作按仓库的实际 worktree 标识隔离。
- 工作台已接入的是轮次记录。旧协议包含 workspace-lane 的 Git status、commit 声明，但其标识与 Link 工作区的身份不同。新首页对可验证的本地目录，由 Electron 主进程解析当前 Agent 项目到本地仓库及 worktree，通过具名 IPC 调用系统 Git。renderer 传仓库句柄、选中的文件和动作。逐文件读取 diff、单仓串行写入，操作前重新核对 HEAD、分支和暂存快照。已有外部改动时更新视图。远程目录、本机缺少 Git、无上游、分离 HEAD 均显示对应状态。这里不需要更改 Agent Link、手机端或 TUI 协议。

## 交付次序

1. **先让用户看清。** 显示当前分支、worktree、不重复的改动文件数；读工作区和暂存区 diff，支持未跟踪、重命名、二进制与超大文件摘要；把现有轮次审阅接到相邻标签。已知上游时展示相对于本地远程跟踪引用的领先／落后数，并显示最近获取时间。
2. **打通一次提交。** 按文件暂存与取消暂存、提交已暂存内容、查看最新提交、获取远端、普通推送。没有上游时显式选择发布的目标。失败保留草稿和文件选择；远端领先时展示原因和下一步。对同一文件部分暂存的情形，在两个分组分别展示对应差异，提交以 Git index 为准。[GitHub Desktop 的提交范围与审阅流程](https://docs.github.com/en/desktop/making-changes-in-a-branch/committing-and-reviewing-changes-to-your-project-in-github-desktop)
3. **再补多 Agent 的分支操作。** 分支列表、新建与切换、干净工作树的快进拉取、已有 worktree 切换、按块暂存、最近提交 diff 与打开 PR 页面。切分支会影响共享该目录的会话，先展示受影响的窗口。新建 worktree 并启动 Agent 的入口只在已有工作区绑定能力能定位新目录时开放。合并冲突先展示冲突文件与处理入口。

## 原型试走与上线验收

原型采用本地内存样例。Codex 本轮涉及两个文件，README 属于同一工作区的其他改动；Claude 的当前轮次没有改文件。模拟暂存、提交及推送只改变页面状态。刷新页面恢复样例。日常会话嵌入上一版流式回放，TUI 与用量入口打开对应设计图。

- 一边播放正文，一边打开 Git，切换两个来源、引用一行、收起面板。源会话、引用归属和已有草稿应始终正确。上线前用真实中文输入法、鼠标选区、上翻锚点覆盖开合和窗口缩放。
- 只暂存并提交目标文件，其他工作区改动继续保留。双窗在同一个 worktree 暂存同一文件、外部 CLI 修改 index、部分暂存后继续编辑、切到另一个 worktree，均要按各自的真实 Git 状态更新。
- 用真实长回复在 Git 面板关闭、打开和加载大 diff 时分别测量「收到正文至绘制」的 P95，沿用 ≤100 ms 的目标。另外记录发送至首段可见，避免把轮询等待算成渲染延迟。
