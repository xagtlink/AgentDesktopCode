# Sage Code、TUI 多窗口与用量设计

2026-12-01 · Windows Electron 工作台

[会话与 Git 审阅交互稿](git-review/index.html) · [T3 Code、Happy、Paseo 参考与 Git 实施顺序](git-review/README.md)

[打开可切换的三稿预览](index.html)。三个视图使用同一个示例项目 orbit-web。终端墙可点击任一面板切换焦点，再切换单窗或并排。用量稿可悬停或键盘聚焦每根柱查看数值。PNG 可单独发给评审者，图中会话和统计均为示例。

| 视图 | 用户打开它的时机 | 布局重点 |
| --- | --- | --- |
| [会话工作室](studio.png) | 跟进一项改动，判断是否继续、答复或审阅 | 左栏先选 Agent，再选项目和会话。中央保留对话与相关 diff。右栏仅放本轮进度、关联窗口和一项额度摘要。建议作为日常首页。 |
| [多 Agent 终端墙](terminals.png) | 让一个 Agent 实现，另一个 Agent 审阅，随时切换输入 | 以会话标题识别窗口，用文字、边框和光标标出输入焦点。顶部可切换单窗与并排。底部汇合值得关注的任务事件。 |
| [用量观察台](usage.png) | 核实近期使用、找出主要来源、判断何时恢复额度 | 让请求数、输入和输出 Token 各有单位。日趋势与供应商的订阅窗口各有来源、周期和更新时间。 |

## 已接入桌面版的功能

工作台保留 Windows 默认入口。已运行、支持共享会话的 Agent 打开已有记录后，可通过「在 TUI 窗口打开」进入该会话。每次打开都会创建独立 Electron 窗口与独立伪终端，可跨屏摆放。左栏可以唤回指定窗口。打开至少两个后，「双窗并排」把最近打开的两个窗口放到工作台所在显示器。宽屏左右分布，窄屏上下分布。其他窗口保持原位置。

窗口标题取自打开时的会话。TUI 自带切换和新建会话的快捷键，用这些键切换后，以终端内显示的当前会话为准。窗口提示保留入口会话 ID；同一 Agent 可同时打开多个会话。当前版本每个窗口各有一个 TUI 进程；并排操作调整现有窗口的位置和大小。

桌面主进程从 Host 注册表确定 Agent，调用固定安装的 AgentLink.Tui.exe，分开传入 agentKey、engine 和 sessionId。node-pty 连接 Windows ConPTY，xterm.js 显示 ANSI 输出，转发当前窗口的键盘输入和尺寸变化。每个渲染窗口只能访问本窗口的伪终端。TUI 使用既有 Host 管道继续原会话；Agent 的执行、审批和会话冲突处理仍归 Agent Link。关闭 TUI 窗口会清理对应的本地进程，停止底层 Agent 任务仍使用会话的运行控制。Windows 锁屏、系统睡眠与异常退出后恢复窗口布局属于下一阶段。

## 用量数据

| 入口 | 当前数据与语义 | 缺数据时的显示 |
| --- | --- | --- |
| CC Switch → Host localUsage | 按引擎汇总代理请求、输入 Token、输出 Token。两个周期分别向前滚动 24 小时、7 天。覆盖范围是途经该代理的流量。 | 区分统计库缺失、读取失败，以及统计库可读但时段内请求为零。 |
| Agent Link 网关 → 账户额度 | 调用与 Windows 原生「Agent 账户用量」同一份已安装网关和账户读取入口。展示供应商实际返回的套餐、额度窗口、剩余百分比与本地重置时间。 | 区分未发现账户、读取失败、单账户不可用、已连接但无可显示窗口。 |
| 用量图中的每日柱 | 下一阶段由 Host 增加按本地自然日分桶的只读接口，同时返回时区和分桶边界。 | 现有 24 小时与 7 天两个总量无法还原每日曲线，正式版本只展示可核对的汇总表。 |

额度按需加载，与代理统计并行。Electron 只向渲染层投影展示字段。设计稿中的活动事件和日趋势需要对应的 Host 来源；真实界面已提供用量抽屉、额度窗口和读数失败反馈。

## 下一步开发顺序

1. **把独立窗口停靠回主工作台。** 将 PTY 生命周期迁到独立于窗口的控制器。保留有界输出缓冲、顺序号与一次写入权交接。拖回主窗或弹出时重用已有进程，验收时在未发送的 TUI 输入中途切换容器，确认文字和历史都保留。
2. **让多窗口优先呈现需要人处理的事。** 从 Host 的真实运行状态汇总待答复、待审批和已结束，点击事件回到对应的项目和会话。窗口关闭与任务停止使用独立操作。动效仅用于执行状态、焦点和面板进出，尊重减少动态效果的系统设置。
3. **补全每日趋势与来源覆盖。** 用日分桶接口做周趋势。直连 CLI 的本地用量如需纳入，再单独接入 ccusage 一类的账本来源，并展示来源范围。两个来源可能同时观察到同一请求，只有能可靠匹配时才合并。恢复布局保存项目、会话、显示器与窗口位置，在显示器移除时移回可见区域。

## 参考与复用

- T3 Code 的工作线程组织与 Ghostty 的终端工作流启发了会话入口和独立终端的组合。[T3 Code](https://github.com/pingdotgg/t3code) · [Ghostty](https://github.com/ghostty-org/ghostty)
- 左栏降低对比度，让当前任务获得主要视觉权重。账户额度图借鉴产品仪表盘把总量、趋势和余额分开展示的层次。设计稿的布局与图形在本仓原创。[Linear 设计复盘](https://linear.app/now/behind-the-latest-design-refresh) · [Mobbin 的 Linear 工作区样本](https://mobbin.com/explore/screens/a0193431-e1b3-44c4-b1a2-1d1f4a017ccc) · [Dribbble 用量与额度设计](https://dribbble.com/shots/27892042-Usage-and-Credits-Dashboard)
- 运行时直接采用 MIT 许可的 node-pty 和项目已有的 xterm.js，分发时保留包内许可与版权声明。CC Switch 的聚合结果通过已有 Host 接口读取。ccusage 是直连 CLI 使用报告的候选来源。[node-pty](https://github.com/microsoft/node-pty) · [xterm.js](https://xtermjs.org/) · [CC Switch](https://github.com/farion1231/cc-switch) · [ccusage](https://github.com/ccusage/ccusage)

## 验证入口

在 codeagent-desktop 运行 `npm run build`。已安装 Windows Agent Link TUI 的机器可以运行 `node scripts/link-terminal-e2e.mjs`。测试启动真实 Electron、ConPTY 和 TUI，通过隔离 Host 验证两种引擎、会话级输入、双窗排布、退出与唤回。对本机已运行 Host 执行 `node scripts/link-terminal-e2e.mjs --live-readonly`，会读取两条有正文的会话，将 TUI 文本与 Host 的对应历史核对，同时检查本机代理统计和账户显示。该实机用例需要有两条可读会话、可用的代理统计库和至少一个额度报告。

