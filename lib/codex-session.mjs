// Reads codex's last answer from its session file. codex tells Herdr only that it is done, with no
// message, so the terminal has nothing to find the answer by. codex keeps each session in
// ~/.codex/sessions/<year>/<month>/<day>/rollout-*.jsonl on the machine it runs on; the first line
// names the folder it was started in, and every finished turn is a task_complete event that carries
// the turn's last message.
import { TAIL_BYTES, entriesFromEnd, machineOf, nearStatus, oneAnswer, parseTails } from "./sessions.mjs";

const FILES = 3; // the newest few started in the folder: enough to notice two finishing at once

// POSIX sh, run with the agent's folder as $1 and $2 (the terminal's and its program's, which can
// differ through a symlink): prints the end of each matching file after a \x1e line with its name.
export const CODEX_SCRIPT = `cd "$HOME/.codex/sessions" 2>/dev/null || exit 0
n=0
find . -name 'rollout-*.jsonl' -mtime -3 -exec ls -t {} + 2>/dev/null | while IFS= read -r f; do
  cwd=$(head -n 1 "$f" | grep -o '"cwd":"[^"]*"' | head -n 1)
  case "$cwd" in "\\"cwd\\":\\"$1\\""|"\\"cwd\\":\\"$2\\"") ;; *) continue ;; esac
  printf '\\036%s\\n' "$f"; tail -c ${TAIL_BYTES} -- "$f"; printf '\\n'
  n=$((n + 1)); [ "$n" -ge ${FILES} ] && break
done`;

// The message of a file's last finished turn, if it finished when the status changed.
function answerIn(text, statusMs) {
  for (const entry of entriesFromEnd(text)) {
    const type = entry?.type === "event_msg" ? entry.payload?.type : null;
    if (type !== "task_complete" && type !== "error") continue;
    if (!nearStatus(entry.timestamp, statusMs)) return null;
    const said = type === "error" ? entry.payload.message : entry.payload.last_agent_message;
    return typeof said === "string" && said.trim() ? said.trim() : null;
  }
  return null;
}

export function lastCodexAnswer(tails, statusMs) {
  return oneAnswer(tails.map((t) => answerIn(t.text, statusMs)));
}

export async function readCodexAnswer(hc, address, statusMs) {
  const info = await hc.get(address);
  const own = info?.foreground?.cwd || info?.cwd;
  if (!own) return null;
  const out = await hc.exec(machineOf(address), ["sh", "-c", CODEX_SCRIPT, "sh", own, info?.cwd || own]);
  return lastCodexAnswer(parseTails(out), statusMs);
}
