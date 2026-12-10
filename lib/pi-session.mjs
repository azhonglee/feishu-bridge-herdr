// Reads pi's last answer from its session file. pi tells Herdr only that it is done, with no message,
// and its redraws clear the terminal's history, so a long answer is gone from the terminal. pi keeps
// every message in a JSONL file under ~/.pi/agent/sessions/<folder>/ on the machine it runs on.
import { TAIL_BYTES, entriesFromEnd, machineOf, nearStatus, oneAnswer, parseTails } from "./sessions.mjs";

export { parseTails };

const FILES = 2; // the newest two: enough to notice another pi in the same folder finishing at once

// pi's own rule for a session folder's name (getDefaultSessionDirPath in pi's session-manager.js).
export function sessionDirName(cwd) {
  return `--${String(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

// POSIX sh, run with the folder's name as $1: prints the end of each of the newest session files,
// after a line holding \x1e and the file's name.
export const TAIL_SCRIPT = `cd "$HOME/.pi/agent/sessions/$1" 2>/dev/null || exit 0
ls -t | grep '\\.jsonl$' | head -n ${FILES} | while IFS= read -r f; do printf '\\036%s\\n' "$f"; tail -c ${TAIL_BYTES} -- "$f"; printf '\\n'; done`;

// The text of a file's last assistant message, if pi wrote it when the status changed.
function answerIn(text, statusMs) {
  for (const entry of entriesFromEnd(text)) {
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    if (!nearStatus(entry.timestamp, statusMs)) return null;
    const parts = Array.isArray(entry.message.content) ? entry.message.content : [];
    const said = parts.filter((p) => p?.type === "text" && p.text).map((p) => p.text).join("\n\n").trim();
    return said || entry.message.errorMessage || null;
  }
  return null;
}

export function lastPiAnswer(tails, statusMs) {
  return oneAnswer(tails.map((t) => answerIn(t.text, statusMs)));
}

export async function readPiAnswer(hc, address, statusMs) {
  const info = await hc.get(address);
  const cwd = info?.foreground?.cwd || info?.cwd;
  if (!cwd) return null;
  const out = await hc.exec(machineOf(address), ["sh", "-c", TAIL_SCRIPT, "sh", sessionDirName(cwd)]);
  return lastPiAnswer(parseTails(out), statusMs);
}
