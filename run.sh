#!/bin/sh
# run.sh
# Keeps the Feishu bridge running: restarts it 5 seconds after it exits.
# Exit code 78 means a configuration problem; restarting would not help.
DIR=$(cd "$(dirname "$0")" && pwd)
. "$DIR/user-path.sh"
while true; do
  node "$DIR/bridge.mjs"
  code=$?
  if [ "$code" = 78 ]; then
    echo "feishu-bridge: configuration problem (see the log above); not restarting" >&2
    exit 78
  fi
  echo "feishu-bridge exited with $code; restarting in 5 s" >&2
  sleep 5
done
