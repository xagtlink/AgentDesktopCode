# Sage Pi link — Docker image

pi worker + device-gateway under one supervisor for headless Linux (VPS).
The phone pairs once via the minted invitation JSON, then sees a `Sage Pi`
launch scope — sessions keep running while the member's PC is off.

## Build

```sh
# rebuild the inputs first when they changed:
#   cd device-gateway && npm run build
#   cd ../AgentWorkersCode/pi && npm run build
sh agent-link-linux/docker/build-image.sh
```

The default `core` target uses only the gateway and Pi builds from these
two repositories. It does not advertise a file-transfer worker. Set
`WORKERS_ROOT` if the Workers checkout is not adjacent. To include the
optional Dart worker, explicitly supply `MOBILE_ROOT` pointing at a compatible
source tree containing `bin/agent_link_files.dart` and `lib/member/`. This
selects `with-files`. The temporary build context is removed on exit.

The build downloads signed Debian packages over HTTPS from `deb.debian.org`.
If that host is unavailable, set `DEBIAN_MIRROR` to a trusted mirror hostname
serving both `/debian` and `/debian-security`. Omit the scheme, path and
credentials. Debian archive signature verification remains enabled.

## Local verification (fixture model, no real key)

```sh
docker run -d --name sage-pi -p 127.0.0.1:8443:8443 -e FIXTURE_MODEL=1 \
  -v sage-pi-data:/data sage-pi-link:latest
CONTAINER=sage-pi node agent-link-linux/docker/verify.mjs
```

`verify.mjs` plays the phone: pairing-request → redeem → device token →
launch scope → preflight → task launch → poll to SUCCEEDED → output read.
A PASS means the full device contract works end-to-end in-container.

## VPS deployment

```sh
docker run -d --name sage-pi --restart unless-stopped \
  -p 8443:8443 -v sage-pi-data:/data \
  -e DEVICE_GATEWAY_ORIGIN=https://<vps-ip-or-dns>:8443 \
  -e MODEL_BASE_URL=<openai-compatible endpoint> \
  -e MODEL_API_KEY=<member model-pool key> \
  -e MODEL_NAME=<model id> \
  sage-pi-link:latest
docker exec sage-pi cat /data/invite.json
```

- `DEVICE_GATEWAY_ORIGIN` is the address the phone will dial — its host goes
  into the self-signed cert SANs and the invitation's `origin` field.
- Paste `invite.json` into the app's manual pairing field ("完整配对资料").
  App-scan pairings self-approve; the invite is single-use and ~24h-lived.
  The supervisor re-mints a fresh invite when the file ages past
  `INVITE_REFRESH_HOURS` (default 23).
- `MODEL_*` vars are forwarded to the pi worker verbatim — point them at the
  member model pool (or any OpenAI-compatible endpoint).
- All durable state lives in the `/data` volume: workspace git, worker
  ledger/sessions, gateway pairings, TLS material, secrets
  (`worker-token`, `owner-token` — mode 600).

## Member-hosted cloud sessions

Use a dedicated instance and private persistent volume per member. Start the
image with `DEVICE_GATEWAY_HOSTED_PI=1` and a `MODEL_NAME` present
in the membership service rate card. Leave `MODEL_BASE_URL`, `MODEL_API_KEY`
and `FIXTURE_MODEL` unset in this mode. The gateway supplies a loopback model
endpoint to Pi. Only the membership service holds the upstream credential
and it uses its existing `MEMBER_GATEWAY_PROFILE=openai`, pricing, credit
reservation, usage settlement and reconciliation. The model response is
delivered to Pi after settlement, with tools and chat context preserved.

1. Use the authenticated loopback owner API to start member-device enrollment
   (`POST /api/v2/personal-access/member-session/login` with the member-service
   HTTPS origin, approve the code using the member's account, then
   `POST /api/v2/personal-access/member-session/poll`). Enroll under hosted mode
   so the session requests `model:invoke`. Bind the same member and workspace
   that Android uses.
2. On the membership service, include the returned agent instance ID in
   `DAILY_LINK_CLOUD_INSTANCE_IDS` and grant the intended entitlement plan
   `cloud_sessions` on top of `service.connections`.
3. Read and update the loopback `cloud-launch-grant` with its current scope and
   revision. Select the Sage Pi workspace and enable `controls: true` to
   publish it as a cloud-session target and enable follow-ups. The phone
   discovers it in the membership directory without a direct pairing invite.

The two launch profiles use different volumes. The legacy direct-pairing
profile uses its own configured provider and remains available.

## Environment

| var | default | meaning |
|---|---|---|
| `DEVICE_GATEWAY_ORIGIN` | `https://127.0.0.1:8443` | public https origin in invites + TLS SANs |
| `GATEWAY_PORT` | `8443` | phone listener port inside the container |
| `DEVICE_GATEWAY_PROFILE` | unset | Set `LOCAL_CLI` for local owner-managed scheduling. Per-device schedule grants are still required. |
| `PI_EXTRA_MODEL_NAMES` | empty | Up to 16 comma-separated additional model names on the same local provider. Hosted and fixture modes reject this option. |
| `MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_NAME` | — | worker model pool binding |
| `PI_PROJECT_ID` | `pi-workspace` | launch-scope project id |
| `INVITE_ACTIONS` | `OBSERVE,CONTROL,INTERACT,LAUNCH` | granted phone actions |
| `INVITE_REFRESH_HOURS` | `23` | re-mint invite when file is older |
| `FIXTURE_MODEL` | unset | `1` = deterministic loopback model (verification only) |
| `DATA_DIR` | `/data` | state root |

## Topology

```
phone ──TLS(8443, self-signed)──► device-gateway ──loopback──► pi worker ──► MODEL_BASE_URL
                                   │                             │
                              owner API (loopback)        workspace git + ledger
                                   │
                              supervisor (pid 1): init → serve → mint invite → watch
```
