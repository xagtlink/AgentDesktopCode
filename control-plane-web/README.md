# Agent Operations Console (control-plane-web)

React + TypeScript + ECharts operations console over the existing SQLite
observation store. All reads go through a local read-only Node API
(`server/`, `/api/v2`); the observation database is never modified and
registration semantics are unchanged.

## Worker Lab and personal console

To connect `/worker.html` to an existing ACS, supply `WORKER_CONTROL_API_URL`
and `WORKER_CONTROL_API_TOKEN` in the server environment. After installing dependencies,
run `pnpm worker:build` and `pnpm worker:serve`. Open the loopback URL printed by the
server. Available operations depend on the selected session. Use an isolated project
when testing actions that run tools or apply changes.

For `/personal.html`, see the [gateway](server/management/README.md),
[report service](server/management/reports/README.md) and [page operations](src/personal/README.md).
Optional integration tests require a [native Worker](verification/native-worker/README.md),
[a local service stack](verification/personal-web/README.md) or a [Mac Host](tests/real-mac/README.md).

## Commands

```bash
pnpm install --frozen-lockfile
pnpm dev:all          # API (:8788) + Vite dev server (:5190)
pnpm dev:server       # API only; also serves dist/ when built
pnpm dev              # Vite only (proxies /api -> :8788)
pnpm build            # production build -> dist/
pnpm typecheck        # tsc --noEmit
pnpm test             # vitest run (server metric/lib fixture tests)
pnpm check-source     # baseline audit of configured observation DBs
pnpm generate-demo    # rebuild demo-data/agent-operations-demo.db
```

## 个人管理台浏览器测试

`tests/e2e/` 是 Playwright 端到端套件：真浏览器 × 进程内管理 BFF × node 假守护进程。
不需要 java、不需要封存发行树，也不读写 `.local/personal-console/`。

```bash
pnpm build                    # 必跑：fixture 打的是 dist 构建产物，不是 dev server
pnpm e2e:install              # 首次：安装 chromium（内网用 PLAYWRIGHT_DOWNLOAD_HOST）
pnpm e2e                      # 全部用例
pnpm e2e --grep "E2E-UI-04"   # 按用例 ID 过滤
pnpm e2e:report               # 打开上次的 HTML 报告
```

- 每个用例一个 `mkdtemp` 状态根 + 随机端口（`tests/e2e/fixtures/console.ts`），可并行；
  默认 4 workers，`PW_WORKERS` 可覆盖（受管探测每次要起 PowerShell 查命令行，机器弱时下调）。
- 受管 Worker 经 `lifecycleDeps.planSpawn` 注入 `tests/e2e/fixtures/bin/fake-daemon.mjs`；
  它的 `POST /__ctl` 可在运行中翻转 `ready/draining/attemptId`（封装在 `fixtures/seed.ts` 的 `setStub`）。
- 用例标题带 `E2E-UI-NNN`；API 矩阵在 `tests/management-api.test.ts`，随 `pnpm test` 跑（vitest）。
- trace/video/report 落在 `.local/`（已 gitignore）。fixture 起服务前会校验 `dist/index.html` 存在。

## Data sources

Configured in `server/config/sources.mjs` — clients select by alias only,
arbitrary paths are never accepted:

| alias               | mode     | path                                   |
|---------------------|----------|----------------------------------------|
| `specified-snapshot` (default) | SNAPSHOT | `data/observations.db`          |
| `local-state`       | LIVE     | live observation DB (polled; pauses when tab hidden) |
| `demo`              | DEMO     | `demo-data/agent-operations-demo.db` (generated, clearly synthetic) |
| GUI sessions        | —        | `data/gui-sessions.db`                 |

`SNAPSHOT` treats the file as immutable; `LIVE` re-reads and carries
`dataAsOf`; `DEMO` marks every response `mode: "DEMO"` and CSV exports carry
a `# DEMO DATA` banner.

## API

`/api/v2` — see `server/routes/index.mjs`. Highlights:

- `meta/sources` `meta/capabilities` `meta/dimensions`
- `analytics/overview|models|context|tools|efficiency|quality|collaboration`
- `runs`, `tasks/:id`, `runs/:id/summary|timeline|facts`
- `model-attempts`, `model-attempts/:id`
- `entities`, `events`, `events/:id`, `issues`, `artifacts/:id`, `sessions`
- `exports/analytics.csv?metricId=runs.created|models.attempts|tools.table`

Every response carries a `meta` envelope (apiVersion, metricVersion,
sourceEpoch, mode, scope, schemaVersion, snapshotId, dataAsOf, window,
filtersApplied, warnings, queryDurationMs). Metrics distinguish
`AVAILABLE` / `PARTIAL` / `UNAVAILABLE` / `UNSUPPORTED`, keep `null`
unknowns separate from zero, and expose coverage + reason codes.

## Layout

```
server/    Node read-only API (worker threads, short transactions)
  config/    source whitelist, authority policies
  db/        read-only sqlite, worker pool
  lib/       validation, cursors, buckets, csv, dto, errors
  metrics/   cohorts, duration, cost, usage, hierarchy semantics
  repositories/  v1 schema queries
  routes/    route table
shared/contracts/  enums + DTO types shared with the frontend
src/       React app (TanStack Query, React Router, ECharts, Motion)
scripts/   check-source, generate-demo, dev-all
tests/     vitest fixture tests for metric/lib semantics
```

## Notes

- Windows shell: use `./node_modules/.bin/vitest run` if `npx`/`pnpm exec`
  resolves through WSL.
- Demo DB is generated (`pnpm generate-demo`) and git-ignored.
- Host allow-list: the API only answers `localhost/127.0.0.1/[::1]`.
