#!/bin/sh
# Stages the cross-repo build context and builds the sage-pi link image.
# Run from anywhere; paths resolve relative to this script.
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DESKTOP=$(CDPATH= cd -- "$HERE/../.." && pwd)
WORKERS=${WORKERS_ROOT:-"$DESKTOP/../AgentWorkersCode"}
CONTEXT="$HERE/context"
IMAGE=${IMAGE:-sage-pi-link:latest}

echo "desktop repo : $DESKTOP"
echo "workers repo : $WORKERS"

[ -f "$DESKTOP/device-gateway/dist/device-gateway.mjs" ] || {
  echo "missing device-gateway bundle — run: cd device-gateway && npm run build" >&2
  exit 1
}
[ -f "$WORKERS/pi/dist/host/main.js" ] || {
  echo "missing pi dist — run: cd AgentWorkersCode/pi && npm run build" >&2
  exit 1
}

rm -rf "$CONTEXT"
mkdir -p "$CONTEXT/pi"
cp "$DESKTOP/device-gateway/dist/device-gateway.mjs" "$CONTEXT/"
cp "$WORKERS/pi/package.json" "$WORKERS/pi/package-lock.json" "$CONTEXT/pi/"
cp -R "$WORKERS/pi/dist" "$CONTEXT/pi/dist"
cp "$HERE/supervisor.mjs" "$HERE/mint-invite.mjs" "$HERE/Dockerfile" "$CONTEXT/"

docker build -t "$IMAGE" "$CONTEXT"
echo "built $IMAGE"
