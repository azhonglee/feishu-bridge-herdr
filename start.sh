#!/bin/sh
# start.sh
# Starts the Feishu bridge in an hc terminal named feishu-bridge, replacing one that is already there.
#
#   sh start.sh                          on this computer
#   sh start.sh --name sgbox             on this computer, which says in Feishu that it is sgbox
#   sh start.sh --on sgbox [--dir DIR]   on a machine hc knows (hc machine ls), from here: clones the
#                                        bridge there (DIR, ~/feishu-bridge-herdr unless given) or
#                                        brings it up to date, then starts it there as --name sgbox
#
# A bridge on another machine is one more bridge, not this one moved: it has a Feishu app and a group
# of its own, and this computer's bridge then leaves that machine's agents to it.
set -eu
DIR=$(cd "$(dirname "$0")" && pwd)

usage() {
  echo "usage: sh start.sh [--name MACHINE] | --on MACHINE [--dir DIR]" >&2
  exit 64
}

NAME=
ON=
THERE='~/feishu-bridge-herdr'
DIR_GIVEN=
while [ $# -gt 0 ]; do
  # Every option takes a value, and an empty one is a mistake (an unset variable, say): --on ""
  # must not quietly start the bridge here instead.
  [ $# -ge 2 ] && [ -n "$2" ] || usage
  case "$1" in
    --name) NAME=$2 ;;
    --on) ON=$2 ;;
    --dir) THERE=$2; DIR_GIVEN=1 ;;
    *) usage ;;
  esac
  shift 2
done
# --on names the machine itself, and --dir is where the bridge goes on it.
[ -z "$ON" ] || [ -z "$NAME" ] || usage
[ -n "$ON" ] || [ -z "$DIR_GIVEN" ] || usage
# A machine's name as hc writes it: it goes into an environment variable and into Feishu messages.
for name in "$NAME" "$ON"; do
  case "$name" in
    *[!A-Za-z0-9._-]*) echo "start.sh: \"$name\" is not a machine name" >&2; exit 64 ;;
  esac
done

# Runs on the machine, with the folder, the machine's name and the repository as $1, $2 and $3.
# It stops before starting anything when the bridge there cannot be brought up to date, is too old
# to take a machine name (it would start as if it were this computer's), or has no Feishu app of its
# own that you are logged in to. (The bridge itself never uses the machine's default app once it
# has a machine name; these checks say what is missing before a terminal is started for it.)
ON_MACHINE='set -eu
dir=$1
case "$dir" in
  "~") dir=$HOME ;;
  "~/"*) dir=$HOME/${dir#"~/"} ;;
esac
[ -d "$dir/.git" ] || git clone "$3" "$dir"
git -C "$dir" pull --ff-only
if ! grep -q FEISHU_BRIDGE_MACHINE "$dir/start.sh"; then
  echo "start.sh: the bridge in $dir is too old to be started as $2; bring it up to date first" >&2
  exit 1
fi
. "$dir/user-path.sh"
if ! command -v lark-cli >/dev/null 2>&1; then
  echo "start.sh: lark-cli is not installed on $2, or not on the PATH of your shell there" >&2
  exit 78
fi
if ! lark-cli profile list 2>/dev/null | grep -q "\"name\": *\"herdr-bridge\""; then
  echo "start.sh: $2 has no lark-cli profile named herdr-bridge. The bridge needs a Feishu app of its own there; on $2 run:" >&2
  echo "  lark-cli profile add --name herdr-bridge --app-id <App ID> --app-secret-stdin" >&2
  echo "  lark-cli --profile herdr-bridge auth login" >&2
  exit 78
fi
if ! lark-cli --profile herdr-bridge auth status 2>/dev/null | grep -q "\"openId\""; then
  echo "start.sh: nobody is logged in to the herdr-bridge profile on $2, so the bridge cannot tell whose messages to take; on $2 run:" >&2
  echo "  lark-cli --profile herdr-bridge auth login" >&2
  exit 78
fi
exec sh "$dir/start.sh" --name "$2"'

if [ -n "$ON" ]; then
  REPO=$(git -C "$DIR" remote get-url origin)
  exec hc exec --on "$ON" --timeout 300 -- sh -c "$ON_MACHINE" sh "$THERE" "$ON" "$REPO"
fi

# The terminal starts in the folder this is called from. It must be the bridge's own: started from
# a folder that is removed later (a worktree, say), the bridge could no longer start hc or lark-cli.
cd "$DIR"
if hc get feishu-bridge >/dev/null 2>&1; then
  hc kill feishu-bridge >/dev/null 2>&1 || true
  hc wait feishu-bridge >/dev/null 2>&1 || true
  hc rm feishu-bridge >/dev/null 2>&1 || true
fi
if [ -n "$NAME" ]; then
  hc run --bg --outlive-parent --no-parent --name feishu-bridge -- env "FEISHU_BRIDGE_MACHINE=$NAME" sh "$DIR/run.sh"
else
  hc run --bg --outlive-parent --no-parent --name feishu-bridge -- sh "$DIR/run.sh"
fi
