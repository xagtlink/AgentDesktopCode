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

`build-image.sh` stages `device-gateway/dist/device-gateway.mjs` +
`AgentWorkersCode/pi/{package.json,package-lock.json,dist}` +
`supervisor.mjs` into `docker/context/` and runs `docker build`.

## Local verification (fixture model, no real key)

```sh
docker run -d --name sage-pi -p 8443:8443 -e FIXTURE_MODEL=1 \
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
  -e MODEL_DEFAULT_MODEL=<model id> \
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

## Environment

| var | default | meaning |
|---|---|---|
| `DEVICE_GATEWAY_ORIGIN` | `https://127.0.0.1:8443` | public https origin in invites + TLS SANs |
| `GATEWAY_PORT` | `8443` | phone listener port inside the container |
| `MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_DEFAULT_MODEL` | — | worker model pool binding |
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
