#!/bin/sh
# dev/fake-agent.sh
# A fake agent for end-to-end tests. It reports blocked through OSC 7501, waits for a line,
# reports done, waits for another line, and starts the next round.
b64() { printf '%s' "$1" | base64 | tr -d '\n'; }
report() { printf '\033]7501;state=%s:app=fake%s:msg=%s\007' "$1" "$2" "$(b64 "$3")"; }
# hc drops a report whose message holds a control character, and an arrow key typed at the prompt
# leaves one in the answer: without this the agent would look stuck at its question.
clean() { printf '%s' "$1" | LC_ALL=C tr -d '\000-\037\177'; }
n=1
while true; do
  report blocked ":kind=question" "第 $n 轮：要继续吗？[y/n]"
  printf '第 %s 轮：要继续吗？[y/n] ' "$n"
  read -r answer || exit 0
  answer=$(clean "$answer")
  echo "收到：$answer"
  report done "" "第 $n 轮收到：$answer"
  printf '输入任意内容开始下一轮… '
  read -r _ || exit 0
  n=$((n + 1))
done
