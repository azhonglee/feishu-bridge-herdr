// Parses one line of `hc events --json` into a normalized event. No I/O.

function normStatus(s) {
  if (!s || typeof s.state !== "string") return null;
  return { state: s.state, app: s.app ?? "", msg: s.msg ?? "", kind: s.kind ?? null };
}

// A terminal carrying this label with the value "off" is never reported to Feishu: another program
// (the review bot, say) looks after it. Set by hand with `hc label <terminal> feishu-bridge.notify=off`.
export const MUTE_LABEL = "feishu-bridge.notify";

// `muted` is null when the record carries no labels: it says nothing about them.
function metaOf(t) {
  const labels = t?.labels ?? {};
  return {
    where: labels.where ?? null, name: t?.name ?? null, cwd: t?.cwd ?? null, fgCwd: t?.foreground?.cwd ?? null,
    muted: t?.labels ? labels[MUTE_LABEL] === "off" : null,
  };
}

// How and when a terminal was started, from its full record: lets a late launch find its terminal.
function startOf(t) {
  return { argv: Array.isArray(t?.argv) ? t.argv : null, createdMs: t?.created_ms ?? null };
}

function terminalInfo(t) {
  return {
    address: t.address,
    live: t.state === "live",
    status: normStatus(t.status),
    statusMs: t.status_ms ?? null,
    ...metaOf(t),
    ...startOf(t),
  };
}

export function parseHcLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj.terminals)) return snapshotOf(obj);
  if (obj.method !== "event" || !obj.params || typeof obj.params.type !== "string") return null;
  const { type, terminal: address = null, data = {} } = obj.params;
  const seq = obj.params.seq ?? null;
  switch (type) {
    case "status":
      return { kind: "status", address, seq, status: normStatus(data?.status), statusMs: data?.status_ms ?? null };
    case "created":
      return { kind: "meta", address, seq, ...metaOf(data), ...startOf(data) };
    case "labels":
      return { kind: "meta", address, seq, ...metaOf(data) };
    case "finished":
    case "removed":
      return { kind: "ended", address, seq };
    case "missed":
      // hc sends `missed` + a fresh snapshot; take the snapshot when it rides along.
      return Array.isArray(data?.terminals) ? snapshotOf(data) : { kind: "missed" };
    default:
      return { kind: "ignore" };
  }
}

function snapshotOf(obj) {
  return { kind: "snapshot", seq: obj.seq ?? null, terminals: obj.terminals.map(terminalInfo) };
}
