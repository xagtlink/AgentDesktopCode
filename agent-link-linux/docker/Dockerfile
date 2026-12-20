# Sage Pi link stack — pi worker + device-gateway under one supervisor.
# Build context is staged by build-image.sh (the artifacts live in two repos).
#
#   sh agent-link-linux/docker/build-image.sh
#   docker run -d --name sage-pi -p 8443:8443 -v sage-pi-data:/data \
#     -e DEVICE_GATEWAY_ORIGIN=https://<vps-host>:8443 \
#     -e MODEL_BASE_URL=... -e MODEL_API_KEY=... -e MODEL_DEFAULT_MODEL=... \
#     sage-pi-link:latest
#
# File-transfer worker: pure-Dart port compiled ahead of time. Sources are
# staged from agent-control-mobile (link_file_client + cipher) so the
# container ships the same E2E implementation the phones run.
FROM dart:stable AS files-worker
WORKDIR /files
COPY agent-link-files/pubspec.yaml /files/
COPY agent-link-files/bin /files/bin
COPY agent-link-files/lib /files/lib
RUN dart pub get && dart compile exe bin/agent_link_files.dart -o /files/agent-link-files

# Node is pinned to the worker's qualified range (>=24.16 <25).
FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=files-worker /files/agent-link-files /app/agent-link-files

# Self-contained esbuild bundle of the device gateway.
COPY device-gateway.mjs /app/device-gateway.mjs

# pi worker: prod deps installed for linux (koffi ships native prebuilds),
# dist is the tsc output committed to the build context.
COPY pi/package.json pi/package-lock.json /app/pi/
RUN cd /app/pi && npm ci --omit=dev
COPY pi/dist /app/pi/dist

COPY supervisor.mjs mint-invite.mjs pair-chatgpt.mjs /app/

ENV NODE_ENV=production \
    DATA_DIR=/data \
    GATEWAY_PORT=8443
EXPOSE 8443
VOLUME /data

# Any HTTP response (incl. 401) proves the phone listener is serving.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "const s=require('node:tls').connect({host:'127.0.0.1',port:Number(process.env.GATEWAY_PORT||8443),rejectUnauthorized:false},()=>{s.write('GET /personal/v1/host HTTP/1.0\r\n\r\n')});let n=0;s.on('data',()=>process.exit(0));s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),4000)"

ENTRYPOINT ["node", "/app/supervisor.mjs"]
