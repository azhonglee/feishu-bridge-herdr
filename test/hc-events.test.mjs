import test from "node:test";
import assert from "node:assert/strict";
import { parseHcLine } from "../lib/hc-events.mjs";

const ev = (type, terminal, data) =>
  JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type, terminal, seq: 7, data } });

test("snapshot lines list terminals with their status", () => {
  const line = JSON.stringify({
    channel: null,
    seq: 9,
    terminals: [
      { address: "t1d", state: "live", name: null, labels: { where: "herdr-app / 2 · Fix" }, cwd: "/Users/me/herdr-app",
        foreground: { argv: ["claude"], cwd: "/Users/me/herdr-app/src" },
        status: { app: "antigravity", msg: "ok", state: "done" }, status_ms: 5 },
      { address: "devbox/t2", state: "finished", name: "x", labels: {}, status: null, status_ms: null },
    ],
  });
  assert.deepEqual(parseHcLine(line), {
    kind: "snapshot",
    seq: 9,
    terminals: [
      { address: "t1d", live: true, status: { state: "done", app: "antigravity", msg: "ok", kind: null },
        statusMs: 5, where: "herdr-app / 2 · Fix", name: null, cwd: "/Users/me/herdr-app", fgCwd: "/Users/me/herdr-app/src",
        argv: null, createdMs: null },
      { address: "devbox/t2", live: false, status: null, statusMs: null, where: null, name: "x", cwd: null, fgCwd: null, argv: null, createdMs: null },
    ],
  });
});

test("status events carry the 7501 record and its time", () => {
  const line = ev("status", "t3r", {
    records: {}, reported: true,
    status: { app: "fake", kind: "question", msg: "Continue? [y/n]", state: "blocked" },
    status_ms: 1796833040226,
  });
  assert.deepEqual(parseHcLine(line), {
    kind: "status", address: "t3r", seq: 7,
    status: { state: "blocked", app: "fake", msg: "Continue? [y/n]", kind: "question" },
    statusMs: 1796833040226,
  });
});

test("a cleared status is null", () => {
  assert.deepEqual(parseHcLine(ev("status", "t1", { status: null, status_ms: null })), {
    kind: "status", address: "t1", seq: 7, status: null, statusMs: null,
  });
});

test("created and labels events update where and name", () => {
  assert.deepEqual(parseHcLine(ev("created", "t9", { address: "t9", name: "probe", labels: { where: "a / b" } })), {
    kind: "meta", address: "t9", seq: 7, where: "a / b", name: "probe", cwd: null, fgCwd: null, argv: null, createdMs: null,
  });
  assert.deepEqual(parseHcLine(ev("labels", "devbox/t1", { labels: { where: "myapp / 2" } })), {
    kind: "meta", address: "devbox/t1", seq: 7, where: "myapp / 2", name: null, cwd: null, fgCwd: null,
  });
});

test("created events and snapshots carry how the terminal was started and when", () => {
  const record = { address: "devbox/t2p", state: "live", cwd: "/home/me/ma", argv: ["sh", "-c", "…", "sh", "agy"], created_ms: 1797005920370, labels: {} };
  assert.deepEqual(parseHcLine(ev("created", "devbox/t2p", record)), {
    kind: "meta", address: "devbox/t2p", seq: 7, where: null, name: null, cwd: "/home/me/ma", fgCwd: null,
    argv: ["sh", "-c", "…", "sh", "agy"], createdMs: 1797005920370,
  });
  const [t] = parseHcLine(JSON.stringify({ seq: 3, terminals: [record] })).terminals;
  assert.deepEqual([t.argv, t.createdMs], [["sh", "-c", "…", "sh", "agy"], 1797005920370]);
});

test("finished and removed both mean the terminal ended", () => {
  assert.deepEqual(parseHcLine(ev("finished", "t3q", { exit_code: 0 })), { kind: "ended", address: "t3q", seq: 7 });
  assert.deepEqual(parseHcLine(ev("removed", "t3q", {})), { kind: "ended", address: "t3q", seq: 7 });
});

test("missed means the subscriber fell behind", () => {
  assert.deepEqual(parseHcLine(ev("missed", null, {})), { kind: "missed" });
});

test("a missed event that carries a fresh snapshot is a snapshot", () => {
  const line = ev("missed", null, {
    seq: 12,
    terminals: [{ address: "t1", state: "live", name: "a", labels: {}, status: { app: "pi", state: "working" }, status_ms: 3 }],
  });
  assert.deepEqual(parseHcLine(line), {
    kind: "snapshot",
    seq: 12,
    terminals: [{ address: "t1", live: true, status: { state: "working", app: "pi", msg: "", kind: null }, statusMs: 3, where: null, name: "a", cwd: null, fgCwd: null, argv: null, createdMs: null }],
  });
});

test("events without a seq report seq null", () => {
  const line = JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type: "finished", terminal: "t1", data: {} } });
  assert.deepEqual(parseHcLine(line), { kind: "ended", address: "t1", seq: null });
});

test("other events are ignored and bad lines are null", () => {
  assert.deepEqual(parseHcLine(ev("foreground", "t1", { name: "zsh" })), { kind: "ignore" });
  assert.deepEqual(parseHcLine(ev("heartbeat", null, {})), { kind: "ignore" });
  assert.equal(parseHcLine("not json"), null);
  assert.equal(parseHcLine(JSON.stringify({ jsonrpc: "2.0", method: "other" })), null);
  assert.equal(parseHcLine("null"), null);
});

// As hc 0.1.23 writes them when a machine's line drops and comes back (taken from a real stream):
// `missed` and `heartbeat` are notifications of their own, not kinds of `event`, and `missed`
// carries the fresh snapshot in its params.
test("a missed notification that carries a fresh snapshot is a snapshot", () => {
  const line = '{"jsonrpc":"2.0","method":"missed","params":{"seq":6,"terminals":[{"address":"box/t1","name":"feishu-bridge","state":"live","status":null,"status_ms":null,"labels":{},"cwd":"/home/me"}]}}';
  assert.deepEqual(parseHcLine(line), {
    kind: "snapshot",
    seq: 6,
    terminals: [{ address: "box/t1", live: true, status: null, statusMs: null, where: null, name: "feishu-bridge", cwd: "/home/me", fgCwd: null, argv: null, createdMs: null }],
  });
});

test("a missed notification with no snapshot means the subscriber fell behind", () => {
  assert.deepEqual(parseHcLine('{"jsonrpc":"2.0","method":"missed","params":{"seq":6}}'), { kind: "missed" });
});

test("a heartbeat notification is nothing to act on", () => {
  assert.equal(parseHcLine('{"jsonrpc":"2.0","method":"heartbeat","params":{"seq":6}}'), null);
});
