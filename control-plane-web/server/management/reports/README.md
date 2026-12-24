# 个人管理台报告服务

通过[管理网关](../README.md)接入报告服务。`LocalReportProvider` 使用有界作业执行器生成本地报告。

## 接口

| 方法+路径 | handler |
|---|---|
| `GET /api/personal/v1/reports` | `service.listReports`（可选 `?requestKey=&state=&limit=`，server-side 附加过滤） |
| `POST /api/personal/v1/reports` | `service.createReport`（body 白名单=REPORT_CREATE 键） |
| `GET /api/personal/v1/reports/{id}` | `service.getReport` |
| `GET /api/personal/v1/reports/{id}/files` | `service.listReportFiles` |

响应 `{meta,data}`；错误 `{error:{code,message,retryable,requestId}}`。
`meta.supportedActions` 携带 `REPORT_PROVIDER:<ref>` 标识已配置的 provider；
`meta.reasonCodes` 携带 `REPORT_PROVIDER_NOT_CONFIGURED` 表示存在已声明未配置的
provider。

## 数据与恢复

- state：`QUEUED|RUNNING|READY|FAILED|UNKNOWN`。
- sourceRef scheme：`data:<name>`（数据目录登记的 .csv/.json，只 basename+
  扩展名、防穿越、有界读取）、`project:|delivery:|run:|session:`（经
  ReportSourceGateway → ServiceClient 公开接口）。
- outputFormat：`markdown+json`（默认）|`markdown`|`json`。
- reportProfileRef：`local/summary`（本版唯一本地 profile）。
- dataScope 已识别 token：`SUMMARY_ONLY`（默认行为）、`SAMPLE_ROWS`（输出含
  有界行样例）、`INCLUDE_SCHEMA`。其他 token 原样记录进报告，不拒绝。
- 报告产物：`<outputDir>/<reportId>/report.md|report.json`（tmp+fsync+rename
  原子写）；`result_digest`=canonical report.json 的 sha256。
- 重启：QUEUED/RUNNING 且 provider `deterministic:true` → 重排执行；否则
  →`UNKNOWN`+`EFFECT_UNKNOWN`（不重复外部效果）。
- 订阅草稿：`report_subscription_draft.enabled` 恒 0（CHECK 约束兜底），
  不创建任何调度/系统任务；UI 显示"未启用"。
- 凭据：合同与持久化只有 ref/digest，无秘密值；不读 env.properties。

在 `control-plane-web/` 下运行 `pnpm test tests/reports` 检查报告生成、持久化与恢复。
