// Finds an agent's last answer in its terminal text (screen plus history), so a done or error card can
// show all of it. The status message is how the answer starts; the answer runs down to the agent's
// input area, which sits between full-width rules at the bottom of the screen. No I/O.

export const MAX_REPLY_BYTES = 18 * 1024; // the whole card must stay under Feishu's 30 KB
const HEAD_BYTES = 6 * 1024;
const KEY_CHARS = 12; // how much of the message must match a line
const MIN_KEY = 6; // shorter messages ("ok", "完成") match too much
const BOTTOM_LINES = 10; // where the input area's rules can be

const normalize = (s) => String(s ?? "").replace(/[\s*`_#>]/g, "");
const isRule = (line) => /^─{20,}$/.test(line.trim());
const indentOf = (line) => line.match(/^ */)[0].length;

export function extractReply(text, msg) {
  const key = normalize(msg).slice(0, KEY_CHARS);
  if (key.length < MIN_KEY) return null;
  const lines = String(text ?? "")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => !line.startsWith("[hc] "));

  let start = -1;
  for (let i = lines.length - 1; i >= 0 && start < 0; i--) if (normalize(lines[i]).includes(key)) start = i;
  if (start < 0) return null;
  let end = lines.length;
  for (let i = lines.length - 1; i > start && i >= lines.length - BOTTOM_LINES; i--) if (isRule(lines[i])) end = i;

  const body = lines.slice(start, end);
  const indent = Math.min(...body.filter((line) => line).map(indentOf));
  const out = body
    .map((line) => line.slice(Math.min(indent, indentOf(line))))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return shorten(out, "完整内容在终端里");
}

// An answer the agent wrote as markdown (read from its own record, not the screen), ready for a
// card's markdown element: Feishu tags such as <at id=all> are made plain text outside code.
export function markdownReply(text, source) {
  const safe = String(text ?? "")
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/</g, "&lt;")))
    .join("");
  return shorten(safe, `完整内容在 ${source} 的会话记录里`, { markdown: true });
}

const isFence = (line) => /^\s*```/.test(line);

// The fence line of the code block still open after these lines, or null.
function openFence(lines) {
  let open = null;
  for (const line of lines) if (isFence(line)) open = open ? null : line.trim();
  return open;
}

// Keeps whole lines from the start and the end when the answer is too long for a card. In markdown,
// a code block cut in two is closed before the gap and opened again after it.
function shorten(text, where, { markdown = false } = {}) {
  if (Buffer.byteLength(text) <= MAX_REPLY_BYTES) return text;
  const lines = text.split("\n");
  const head = [];
  let size = 0;
  while (head.length < lines.length && size + Buffer.byteLength(lines[head.length]) + 1 <= HEAD_BYTES) {
    size += Buffer.byteLength(lines[head.length]) + 1;
    head.push(lines[head.length]);
  }
  const tail = [];
  size = 0;
  for (let i = lines.length - 1; i >= head.length; i--) {
    const bytes = Buffer.byteLength(lines[i]) + 1;
    if (size + bytes > MAX_REPLY_BYTES - HEAD_BYTES) break;
    size += bytes;
    tail.unshift(lines[i]);
  }
  const skipped = lines.length - head.length - tail.length;
  const note = `…（中间省略 ${skipped} 行，${where}）…`;
  if (!markdown) return [...head, note, ...tail].join("\n");
  const open = openFence(lines.slice(0, lines.length - tail.length));
  const closeHead = openFence(head) ? ["```"] : [];
  return [...head, ...closeHead, note, ...(open ? [open] : []), ...tail].join("\n");
}
