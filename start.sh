#!/bin/sh
# start.sh
# Starts the Feishu bridge in an hc terminal named feishu-bridge, replacing one that is already there.
set -eu
DIR=$(cd "$(dirname "$0")" && pwd)
if hc get feishu-bridge >/dev/null 2>&1; then
  hc kill feishu-bridge >/dev/null 2>&1 || true
  hc wait feishu-bridge >/dev/null 2>&1 || true
  hc rm feishu-bridge >/dev/null 2>&1 || true
fi
hc run --bg --outlive-parent --no-parent --name feishu-bridge -- sh "$DIR/run.sh"
