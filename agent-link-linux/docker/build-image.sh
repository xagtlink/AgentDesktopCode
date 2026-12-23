#!/bin/sh
# Stages the cross-repo build context and builds the sage-pi link image.
# Run from anywhere; paths resolve relative to this script.
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DESKTOP=$(CDPATH= cd -- "$HERE/../.." && pwd)
WORKERS=${WORKERS_ROOT:-"$DESKTOP/../AgentWorkersCode"}
CONTEXT=$(mktemp -d "${TMPDIR:-/tmp}/agent-link-docker.XXXXXXXX")
trap 'rm -rf "$CONTEXT"' EXIT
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

mkdir -p "$CONTEXT/pi"
cp "$DESKTOP/device-gateway/dist/device-gateway.mjs" "$CONTEXT/"
cp "$WORKERS/pi/package.json" "$WORKERS/pi/package-lock.json" "$CONTEXT/pi/"
cp -R "$WORKERS/pi/dist" "$CONTEXT/pi/dist"
cp "$HERE/supervisor.mjs" "$HERE/mint-invite.mjs" "$HERE/pair-chatgpt.mjs" "$HERE/Dockerfile" "$CONTEXT/"

cp "$DESKTOP/LICENSE" "$CONTEXT/LICENSE-desktop"
cp "$WORKERS/LICENSE" "$CONTEXT/LICENSE-workers"

# The default target uses only the two public source trees.
target=core
if [ -n "${MOBILE_ROOT:-}" ]; then
  target=with-files
  MOBILE=$MOBILE_ROOT
  [ -f "$MOBILE/bin/agent_link_files.dart" ] || {
    echo "missing agent_link_files.dart (mobile repo at $MOBILE)" >&2
    exit 1
  }
  mkdir -p "$CONTEXT/agent-link-files/bin" "$CONTEXT/agent-link-files/lib/member"
  cp "$MOBILE/lib/member/link_file_client.dart" "$MOBILE/lib/member/link_file_cipher.dart" \
    "$CONTEXT/agent-link-files/lib/member/"
  sed 's|package:agent_control_mobile/|package:agent_link_files/|' \
    "$MOBILE/bin/agent_link_files.dart" > "$CONTEXT/agent-link-files/bin/agent_link_files.dart"
  cp "$HERE/agent-link-files/pubspec.yaml" "$CONTEXT/agent-link-files/"
fi

mirror=${DEBIAN_MIRROR:-deb.debian.org}
case "$mirror" in
  *[!a-zA-Z0-9.-]*) echo 'DEBIAN_MIRROR must be a hostname without credentials or a path' >&2; exit 2 ;;
esac
docker build --target "$target" --build-arg "DEBIAN_MIRROR=$mirror" -t "$IMAGE" "$CONTEXT"
echo "built $IMAGE ($target)"
