// Reads pi's last answer from its session file. pi tells Herdr only that it is done, with no message,
// and its redraws clear the terminal's history, so a long answer is gone from the terminal. pi keeps
// every message in a JSONL file under ~/.pi/agent/sessions/<folder>/ on the machine it runs on.

export const TAIL_BYTES = 256 * 1024; // the last answer is near the end of a file that can be many MB
const FILES = 2; // the newest two: enough to notice another pi in the same folder finishing at once
const TOLERANCE_MS = 15_000; // between pi writing the answer and Herdr seeing it done
const SEP = "\x1e";

// pi's own rule for a session folder's name (getDefaultSessionDirPath in pi's session-manager.js).
export function sessionDirName(cwd) {
  return `--${String(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

// POSIX sh, run with the folder's name as $1: prints the end of each of the newest session files,
// after a line holding \x1e and the file's name.
export const TAIL_SCRIPT = `cd "$HOME/.pi/agent/sessions/$1" 2>/dev/null || exit 0
ls -t | grep '\\.jsonl$' | head -n ${FILES} | while IFS= read -r f; do printf '\\036%s\\n' "$f"; tail -c ${TAIL_BYTES} -- "$f"; printf '\\n'; done`;

export function parseTails(stdout) {
  return String(stdout ?? "")
    .split(SEP)
    .slice(1)
    .map((chunk) => {
      const nl = chunk.indexOf("\n");
      return nl < 0 ? { file: chunk, text: "" } : { file: chunk.slice(0, nl), text: chunk.slice(nl + 1) };
    });
}

// The text of a file's last assistant message, if pi wrote it when the status changed.
function answerIn(text, statusMs) {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      continue; // blank, or the first line, cut by tail -c
    }
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    if (!(Math.abs(Date.parse(entry.timestamp) - statusMs) <= TOLERANCE_MS)) return null;
    const parts = Array.isArray(entry.message.content) ? entry.message.content : [];
    const said = parts.filter((p) => p?.type === "text" && p.text).map((p) => p.text).join("\n\n").trim();
    return said || entry.message.errorMessage || null;
  }
  return null;
}

// One answer, or null when none or more than one session finished at that moment.
export function lastPiAnswer(tails, statusMs) {
  const answers = tails.map((t) => answerIn(t.text, statusMs)).filter(Boolean);
  return answers.length === 1 ? answers[0] : null;
}

export async function readPiAnswer(hc, address, statusMs) {
  const info = await hc.get(address);
  const cwd = info?.foreground?.cwd || info?.cwd;
  if (!cwd) return null;
  const slash = address.indexOf("/");
  const machine = slash > 0 ? address.slice(0, slash) : null;
  const out = await hc.exec(machine, ["sh", "-c", TAIL_SCRIPT, "sh", sessionDirName(cwd)]);
  return lastPiAnswer(parseTails(out), statusMs);
}
