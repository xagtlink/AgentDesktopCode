# AgentDesktopCode

Computer-side Agent control products (open source).

- `device-gateway/` — lightweight gateway that exposes the personal-agent control
  surface (`/personal/v1`) to paired phones, hosts the worker catalog, relay
  connector, pairing and authorization.
- `codeagent-desktop/` — Electron desktop workbench (Windows primary): sessions,
  approvals, personal-access panel, and the shell that can embed the gateway.
- `control-plane-web/` — web control plane / management UI.
- `client-access/` — client-access contract CLI and fixtures.
- `packages/personal-gateway-core/` — shared gateway core used by control-plane-web.
- `contracts/` — protocol contract snapshots (`agent-code`, `personal-agent-access`).
- `service-dependency.lock.json` — pinned service artifact coordinates consumed by
  `codeagent-desktop/scripts/generate-protocol.mjs`.

- `agent-link-linux/` and `agent-link-windows/` — native host and packaging tools.
- `conversation-assets/` — standalone conversation storage service.

See [AGENTS.md](AGENTS.md) for per-component builds and tests. Check out
[AgentWorkersCode](https://github.com/xagtlink/AgentWorkersCode) next to this
repository for integration tests and Link packages. The gateway's contract
fixtures ship in `client-access/contracts/`. A separate service checkout is
optional. Source builds do not include official signing or distribution.

Secrets: none belong in this repo. Provide `MODEL_*` / `WORKER_LOCAL_TOKEN` and
service credentials via environment or your local credential store.

On Windows, new ChatGPT profiles use the current user's Agent Link state
directory (`%LOCALAPPDATA%\Steercrew\AgentLink\env.properties` by default).
An absolute `LINK_PROFILE_FILE` takes precedence. Existing profiles are
resolved by identifier without copying credentials. Set
`DEVICE_GATEWAY_NOTICE_PROPERTIES_FILE` independently to override the notice
configuration. Previously configured agent permissions are retained.

See the [MIT license](LICENSE) and [security reporting instructions](SECURITY.md).
