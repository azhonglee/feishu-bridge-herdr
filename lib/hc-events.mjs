// Parses one line of `hc events --json` into a normalized event. No I/O.

function normStatus(s) {
  if (!s || typeof s.state !== "string") return null;
  return { state: s.state, app: s.app ?? "", msg: s.msg ?? "", kind: s.kind ?? null };
}

function metaOf(t) {
  const labels = t?.labels ?? {};
  return { where: labels.where ?? null, name: t?.name ?? null, cwd: t?.cwd ?? null, fgCwd: t?.foreground?.cwd ?? null };
}

function terminalInfo(t) {
  return {
    address: t.address,
    live: t.state === "live",
    status: normStatus(t.status),
    statusMs: t.status_ms ?? null,
    ...metaOf(t),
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
