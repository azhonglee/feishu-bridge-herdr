// The bridge's log: timestamped lines appended to a file and echoed to stdout. Each message is one
// line: line breaks inside it (an error's JSON, a stack) are written as "\n".
// When the file would grow past maxBytes it becomes `<file>.1` (replacing an older one). Never throws.
import { appendFileSync, renameSync, statSync } from "node:fs";

export const MAX_LOG_BYTES = 5 * 1024 * 1024;

export function createLog(file, { maxBytes = MAX_LOG_BYTES, echo = console.log, now = () => new Date() } = {}) {
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {}
  return (message) => {
    const line = `${now().toISOString()} ${String(message).replace(/\r?\n/g, "\\n")}`;
    echo(line);
    const bytes = Buffer.byteLength(line) + 1;
    try {
      if (size > 0 && size + bytes > maxBytes) {
        renameSync(file, `${file}.1`);
        size = 0;
      }
      appendFileSync(file, `${line}\n`);
      size += bytes;
    } catch {}
  };
}
