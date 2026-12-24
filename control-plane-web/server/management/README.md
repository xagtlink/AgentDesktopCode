# Personal management gateway (`/api/personal/v1`)

This directory implements the personal management BFF for Desktop/Web. It is
the **third channel** beside read-only `/api/v2` observation and the
`/api/worker` lab BFF; it never wildcard-proxies either of them.

## Files

| File | Role |
|---|---|
| `personal-control.ts` | `createPersonalGateway(options)` — loopback HTTP server, Host allow-list, `x-personal-control`/`x-personal-tab`/`personal_control` cookie session guards, 8-tab/20-min sessions, ≤1 MiB bodies, static `dist` serving. Returns `{server, store, hub, service, controlPlaneId, instanceId, setReportProvider, setActionRunner, registerTask, close}`. |
| `personal-install.ts` | Install-side connections and optional report/observation wiring, mounted once by `management-main.ts`. |
| `tasks.ts` / `task-metrics.ts` | Ordinary ACS task launch/reconciliation/read projections; optional exact-run observation reader. |
| `service.ts` | Route handlers for personal operations including the `POST /environment-operations/{id}/inputs` continuation. Envelope `{meta:{source,instance,controlPlaneId,observedAt,revision,supportedActions,reasonCodes}, data}` on success; `{error:{code,message,retryable,requestId}}` on failure. |
| `upstream.ts` | Fixed leaf adapters: `ServiceClient` for `CORE_LOCAL`/`ACS_DIRECT` connections (projects, session-preflight, build-plan, environment features, MCP, attention, deliveries, client-sessions); `WorkerEnvClient` for the `DAEMON` `/env/v1` channel. `connectionCapabilities` keeps the per-kind honesty rule — prepare/bound-execution are advertised only when the managed channel is actually configured. |
| `registry-store.ts` | `ManagementStore` over `node:sqlite` `DatabaseSync` (writable, WAL). Tables: `management_meta`, `connections`, `projects`, `project_environments`, `tasks`, `task_actions`, `request_ledger`, `env_operations`, `operation_events`, `readiness_facts`, `action_trials`, `management_schema_migrations`. `observations.db` is never opened here. |
| `migrations.ts` | Migration runner + `registerManagementMigration` registry seam. |
| `canonical.ts` | Canonical JSON (code-point key order, no whitespace) + `sha256:` digests. |
| `errors.ts` | `ManagementError` → frozen `{error}` body encoding. |

## Idempotency

Every write carries `requestKey` (+ `expectedRevision?`). `request_ledger`
rows are inserted **before** any external dispatch; replayed key+body returns
the recorded response verbatim, same key + different body is
`409 IDEMPOTENCY_CONFLICT`. A `PENDING` row (crash mid-flight) resumes the
original dispatch — the upstream `/env/v1` channel dedups on the same
forwarded `requestKey`, so a browser refresh/retry can never double-create an
operation.

## Connection capabilities

- `CORE_LOCAL`: ordinary ACS sessions and reads; no managed-environment rights.
- `ACS_DIRECT`: ordinary ACS sessions and reads; no Docker install right.
- `DAEMON`: `/env/v1` managed channel — real prepare/cleanup/retire,
  `inspect`, environment list. Only this kind can advertise
  `projectEnvironmentPrepareV1` / `environmentBoundExecutionV1`;
  `adaptiveActionV1` additionally requires a registered `AdaptiveActionRunner`.

## Offline rule

Observations persist as `readiness_facts` rows with `observed_at` + `source`.
When an upstream call fails, stored facts are re-served with their original
timestamps and `meta.reasonCodes` carries `BACKEND_UNAVAILABLE`; nothing is
auto-marked FAILED. Operation FAILED/CANCELED states are written only when
the upstream writer reports them or the gateway proved the stop locally.

## Running the gateway

From `control-plane-web/` run `pnpm management:build` and `pnpm management:serve`.
A single loopback listener serves the console and management API. Send
`x-personal-control: 1` and a stable per-tab `x-personal-tab` value with each call.
Keep the `personal_control` session cookie returned by the server.

Configure credentials via `env:VAR_NAME` references resolved by the server.
Register the optional [report provider](reports/README.md) with
`gateway.setReportProvider(...)`. Without a configured provider, clients should
display the reported availability state.

## Mobile remote inbox owner controls

The desktop owner surface exposes the fixed ntfy controls below through the
same `/api/personal/v1/device-access/:connection` guard. ACS is authoritative
for provider configuration, device routes, grant revisions and delivery state;
the gateway does not create a second provider registry or accept an
ntfy URL, topic, publish token, or credential reference from the browser.

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/notification-provider` | Safe provider state (`providerRef`, state, endpoint origin, configured flag and redacted errors). |
| `PUT` | `/notification-provider` | Owner-only enable/disable with `{requestKey, enabled, expectedRevision?}`. |
| `GET` | `/notification-routes` | Per-device route state projection from ACS. |
| `GET` / `PUT` | `/devices/:device/notification-route` | Read or toggle one active device route; PUT accepts only `{requestKey, enabled, expectedGrantRevision?}`. |
| `GET` | `/devices/:device/notification-subscription` | Protected subscription instructions/material for an already active device. It can contain a read credential needed by the ntfy client, never a publish credential. |

The subscription response is displayed only after the owner has enabled that
device route and is not persisted by the browser. If ACS cannot generate a
subscription credential it returns an explicit unavailable/configuration state
and instructions; the owner page does not invent a topic or fall back to a
secret-bearing deep link. Existing HTTPS origin, certificate SAN, validity and
loopback diagnostics remain independent of notification availability.

## Personal Web task execution

`personal.html#/tasks` selects an ACS project by name, automatically registers its reference,
checks the real source preflight, creates an isolated `CLEAN_HEAD` session and sends the first
message. Source Session/Run remains authoritative. New fixed operations are declared in
`protocol/src/personal.ts`; task DTOs are in `personal-task.ts`.

`tasks.launch_json` / `request_key` are migration 2 (`p5-core`); existing rows remain readable.
The task and PENDING request are committed together before source mutation. Frozen create and
message bodies use stable child keys. A lost reply leaves PENDING; POST the same body/key to
reconcile. GET reads never create sessions or send messages. Errors after possible dispatch
are not proof of rejection. The detail page retains timestamped observations during an outage.

Set `PERSONAL_ACS_URL` and `PERSONAL_ACS_TOKEN` in the server environment. Keep credentials out of project files.
`PERSONAL_CONSOLE_PORT/ROOT/DIST` configure the single listener and Worker management root.
`PERSONAL_DATA_DIR` defaults to `<root>/personal`; point it to the old personal data directory
when continuing an existing registry. Do not run two listeners on one registry.

Observation is optional. `PERSONAL_OBSERVATION_SOURCE_ID` must explicitly name a LIVE source
in the existing source whitelist (`OBS_DB` override uses `env-obs-db`), with optional
`PERSONAL_OBSERVATION_SCOPE_ID` (default `local`). Binding identity is frozen per task.
Snapshot/demo/default analysis sources are never used implicitly. Query failure or missing
binding yields null metrics, not zero. Reported and estimated tokens and cost source/currency
facets remain separate. No model catalog process-wide counters are used as task usage.
`PERSONAL_REPORTS_ENABLED=0` disables the optional reports mount; Docker/daemon/reports/
observation do not gate ordinary ACS execution.

See [Personal Web integration tests](../../verification/personal-web/README.md).
