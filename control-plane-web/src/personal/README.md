# 个人管理台

`personal.html` 是独立 Vite 入口，使用[个人管理网关](../../server/management/README.md)。

- `resolvePersonalSurface()`（`port.ts`）按序解析宿主：
  1. `?demo=1` → `createDemoTransport()` 示例数据（App 持续显示「示例数据」横幅）；
  2. `window.codeAgentDesktop.personalOperation` 存在 → Desktop IPC 窄桥；
  3. 其余 → 同源 `fetch /api/personal/v1`。
  `?readonly=1` / `?surface=mobile` → 只读面：所有写按钮隐藏（手机式窄接口预留，
  未实现的远程写权限不显示按钮）。
- `window.codeAgentDesktop` 只在 `port.ts` 一处做结构探测；页面只见到
  `PersonalGateway` typed port，浏览器组件不直接访问桌面桥。

## 页面与操作

| 路由 | 页面 | 消费操作 |
|---|---|---|
| `#/overview` | 总览/待处理 | OVERVIEW + OPERATION(+EVENTS/CANCEL 抽屉) |
| `#/projects` | 项目列表/登记 | PROJECTS + REGISTER_PROJECT |
| `#/projects/:id` | 项目详情→运行环境 | PROJECT + PROJECT_ENVIRONMENT + ENVIRONMENT_PLAN + ENVIRONMENT_OPERATION + OPERATION* |
| `#/tasks` | 名称选择、真实启动、持久列表 | PROJECTS_AVAILABLE + REGISTER_PROJECT + TASK_OPTIONS + TASK_CREATE + TASKS + TASK_REQUEST |
| `#/tasks/:taskId` | 真实执行详情、活动、输出与用量 | TASK + TASK_ACTIVITY + TASK_OUTPUT + TASK_METRICS；原 key 续接 TASK_CREATE |
| `#/workers` | 我的 Workers | WORKERS + WORKER（抽屉详情） |
| `#/reports` | 报告 | REPORTS + REPORT_CREATE + REPORT + REPORT_FILES |
| `#/settings` | 设置/用量 | OVERVIEW（meta 展示） |

## 请求和状态

- **写按钮门禁**：`canWrite(meta, action, readonly)` —— `meta.supportedActions`
  是服务端权威名单；缺失/为空/不含该动作一律不显示。只读面隐藏全部写动作。
- **需要/已有/缺少**：`needs`/`have`/`missing` 三栏；`have` 只放实测
  readinessFacts，未实测不显示为已有。版本选择把 `needs` 中工具项做成
  可编辑版本输入，进入 `toolchainSelections`（非秘密版本选择）。
- **一键准备**：`PREPARE` 写操作带 `requestKey`（生成并镜像到
  `Idempotency-Key` 头）+ `expectedRevision`+`planDigest`；提交后登记到
  `localStorage[pae.p6.pendingOp.<projectId>]`，刷新/重启后按原
  operationId 恢复查询（关 App/刷 Web 不取消后台准备）。
- **原操作恢复**：`OperationView` 按 operationId 直达——状态/进度
  （progress 为 null 显示「进度未知」）/有界事件页（nextCursor 不透明）/
  取消（仅 QUEUED|RUNNING|UNKNOWN 显示）。UNKNOWN 慢轮询核对，不重放；
  NEEDS_INPUT 显示等待用户输入的状态。
- **版本冲突**：错误 `code` 含 `CONFLICT` → 提示并自动刷新视图；
  不用最后写覆盖先前运行绑定。
- **常用动作**：试跑（`:run` → ActionTrialReceiptView：exitStatus +
  evidenceVerdict + 时间 + 输出/报告引用数）与保存（`:save` → descriptor）
  分离呈现；保存失败只显示保存错误，不触发再次执行。
- **任务启动**：按项目名称选择，自动读取 TASK_OPTIONS；默认 ACS 真实执行，
  高级选项只来自当前画像/模型目录。必需条件通过才允许启动；原请求不明时按原 key 核对。
- **Workers**：`ACS_DIRECT` →「外部连接·仅观察与已授权动作」；
  `DAEMON`/`CORE_LOCAL` →「本人受管实例」。停止/改镜像/重启不在可用路由，
  不伪造按钮。联合能力缺件显示 OFF。
- **报告**：列表/详情/真实文件（name/size/digest/mediaType）；新建只提交
  已登记 sourceRef 与显式选择的 dataScope；服务未配置显示未配置；
  订阅/调度未启用如实标注。
- **设置/用量**：默认策略与用量汇总不在可用路由——显示「未提供/未知」；
  主题/动效为本机偏好（复用 `lib/motion`），不冒充服务端策略。

## 当前任务页

任务列表来自服务端，按创建时间降序分页；旧索引明确显示“历史索引”。详情分节读取
原 Run、公开活动/输出和精确观测。等待/失败/完成取源状态，不从正文推断。源不可读
保留带时间的上次观察；活动/输出/用量故障不会覆盖 Run。token、费用不把未知当成零，
不相加可能重叠的费用来源或币种。

在 `control-plane-web/` 下运行 `pnpm test tests/personal-pages.test.tsx tests/personal-native-page.test.tsx` 检查页面及原生任务入口。
