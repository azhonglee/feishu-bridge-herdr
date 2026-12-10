// What the session-record readers (pi, codex, agy) share. No I/O.

export const TAIL_BYTES = 256 * 1024; // the last answer is near the end of a file that can be many MB
export const TOLERANCE_MS = 15_000; // between an agent writing its answer and Herdr seeing it done
const SEP = "\x1e";

// The machine a terminal runs on, for `hc exec --on`; null for this one.
export function machineOf(address) {
  const slash = String(address).indexOf("/");
  return slash > 0 ? String(address).slice(0, slash) : null;
}

// Splits the output of a script that prints each file after a line holding \x1e and its name.
export function parseTails(stdout) {
  return String(stdout ?? "")
    .split(SEP)
    .slice(1)
    .map((chunk) => {
      const nl = chunk.indexOf("\n");
      return nl < 0 ? { file: chunk, text: "" } : { file: chunk.slice(0, nl), text: chunk.slice(nl + 1) };
    });
}

// The JSON lines of a file's end, last first; lines that do not parse (the first one, cut by tail -c) are skipped.
export function* entriesFromEnd(text) {
  const lines = String(text ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      yield JSON.parse(lines[i]);
    } catch {}
  }
}

export const nearStatus = (timestamp, statusMs) => Math.abs(Date.parse(timestamp) - statusMs) <= TOLERANCE_MS;

// One answer, or null when none or more than one session finished at that moment.
export function oneAnswer(answers) {
  const found = answers.filter(Boolean);
  return found.length === 1 ? found[0] : null;
}
