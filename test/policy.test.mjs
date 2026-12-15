import test from "node:test";
import assert from "node:assert/strict";
import { ENDED_TTL_MS, LATE_LAUNCH_MS, applyEvent, bridgeOf, createModel, launchTitle, pruneTopics, takeBack, taskHead, topicTitle } from "../lib/policy.mjs";

const fresh = () => createModel({ version: 1, chat_id: "oc_chat", terminals: {}, handled_message_ids: [] });
const st = (address, state, msg = "", statusMs = 1, kind = null) => ({
  kind: "status",
  address,
  status: state ? { state, app: "claude", msg, kind } : null,
  statusMs,
});
const card = (message_id, state, msg, status_ms) => ({ message_id, state, msg, status_ms, resolved: false });

const term = (address, state, statusMs = 1, extra = {}) => ({
  address,
  live: true,
  status: state ? { state, app: "claude", msg: `${state} msg`, kind: null } : null,
  statusMs,
  where: null,
  name: null,
  ...extra,
});
const snap = (terminals, seq = 1) => ({ kind: "snapshot", seq, terminals });
const topic = (extra = {}) => ({
  root_message_id: "om_root", title: "claude", detail: null, app: "claude", notified_status_ms: 5, latest_card: null, ended: false, ...extra,
});

test("snapshot rebuilds live terminals; working, idle and done agents get no reminder", () => {
  const m = fresh();
  const actions = applyEvent(m, snap([
    term("t1", "working"),
    term("t2", "idle"),
    term("t3", "done"),
    { ...term("t4", null), live: false },
  ]));
  assert.deepEqual(actions, []);
  assert.equal(m.live.get("t1").status.state, "working");
  assert.equal(m.live.has("t4"), false);
  assert.deepEqual(m.persisted.terminals, {});
});

test("snapshot backfills blocked and error agents that were never notified", () => {
  const m = fresh();
  const actions = applyEvent(m, snap([term("t1", "blocked", 5, { where: "myapp / fix" }), term("t2", "error", 6), term("t3", "done", 7)]));
  assert.deepEqual(actions.map((a) => [a.type, a.address, a.statusMs]), [["notify", "t1", 5], ["notify", "t2", 6]]);
  assert.equal(m.persisted.terminals.t1.title, "myapp / fix · claude");
  assert.equal(m.persisted.terminals.t1.notified_status_ms, 5);
  assert.equal(m.persisted.terminals.t3, undefined);
});

test("snapshot never re-sends a reminder that was already sent", () => {
  const m = fresh();
  m.persisted.terminals.t1 = topic({ latest_card: card("om_c", "blocked", "blocked msg", 5) });
  assert.deepEqual(applyEvent(m, snap([term("t1", "blocked", 5)])), []);
});

test("snapshot skips backfill when the status has no time", () => {
  const m = fresh();
  assert.deepEqual(applyEvent(m, snap([term("t1", "blocked", null)])), []);
});

test("snapshot resolves cards the agent has moved past", () => {
  const m = fresh();
  m.persisted.terminals.t1 = topic({ latest_card: card("om_1", "blocked", "q", 5) });
  m.persisted.terminals.t2 = topic({ latest_card: card("om_2", "done", "ok", 5) });
  m.persisted.terminals.t3 = topic({ latest_card: card("om_3", "blocked", "q", 5) });
  m.persisted.terminals.t4 = topic({ latest_card: card("om_4", "blocked", "q", 5) });
  m.persisted.terminals.t5 = topic({ latest_card: { ...card("om_5", "blocked", "q", 5), resolved: true } });
  const actions = applyEvent(m, snap([
    term("t1", "working", 6),
    term("t2", "idle", 6),
    term("t3", null, null),
    term("t4", "done", 6),
    term("t5", "working", 6),
  ]));
  assert.deepEqual(actions, [
    { type: "resolve", address: "t1", label: "已继续", state: "working" },
    { type: "resolve", address: "t2", label: "已查看", state: "idle" },
    { type: "resolve", address: "t3", label: "agent 已退出", state: null },
    { type: "resolve", address: "t4", label: "已完成", state: "done" },
  ]);
});

test("a newer blocked status in a snapshot is backfilled instead of resolving the old card", () => {
  const m = fresh();
  m.persisted.terminals.t1 = topic({ latest_card: card("om_1", "blocked", "q", 5) });
  assert.deepEqual(applyEvent(m, snap([term("t1", "blocked", 8)])).map((a) => a.type), ["notify"]);
  assert.equal(m.persisted.terminals.t1.notified_status_ms, 8);
});

test("snapshot ends topics whose terminal finished and leaves absent ones alone", () => {
  const m = fresh();
  m.persisted.terminals.t1 = topic({ latest_card: card("om_1", "blocked", "q", 5) });
  m.persisted.terminals.t2 = topic({ latest_card: card("om_2", "blocked", "q", 5) });
  const actions = applyEvent(m, snap([{ ...term("t1", null), live: false }]), 1_000);
  assert.deepEqual(actions, [{ type: "end", address: "t1" }]);
  assert.equal(m.persisted.terminals.t1.ended, true);
  assert.equal(m.persisted.terminals.t1.ended_at, 1_000);
  assert.equal(m.persisted.terminals.t2.ended, false);
});

test("events at or below the latest snapshot's seq are ignored", () => {
  const m = fresh();
  applyEvent(m, snap([term("t1", "working", 1)], 10));
  assert.deepEqual(applyEvent(m, { ...st("t1", "blocked", "q", 2), seq: 10 }), []);
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "t1", seq: 9 }), []);
  assert.equal(m.live.has("t1"), true);
  assert.equal(applyEvent(m, { ...st("t1", "blocked", "q", 3), seq: 11 })[0].type, "notify");
});

test("a snapshot is never dropped by seq, even when a core restart lowers it", () => {
  const m = fresh();
  applyEvent(m, snap([term("t1", "working", 1)], 500));
  applyEvent(m, snap([term("t2", "working", 1)], 3));
  assert.equal(m.snapshotSeq, 3);
  assert.deepEqual([...m.live.keys()], ["t2"]);
  assert.equal(applyEvent(m, { ...st("t2", "blocked", "q", 2), seq: 4 })[0].type, "notify");
});

test("ended records when the topic ended, even without a root message", () => {
  const m = fresh();
  applyEvent(m, st("t1", "done", "ok", 1));
  m.persisted.terminals.t1.root_message_id = "om_root";
  applyEvent(m, { kind: "ended", address: "t1" }, 2_000);
  assert.equal(m.persisted.terminals.t1.ended_at, 2_000);
  applyEvent(m, st("t2", "done", "ok", 1));
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "t2" }, 3_000), []);
  assert.equal(m.persisted.terminals.t2.ended, true);
  assert.equal(m.persisted.terminals.t2.ended_at, 3_000);
});

test("pruneTopics drops topics ended long ago and dates undated ones", () => {
  const now = 10 * ENDED_TTL_MS;
  const persisted = {
    terminals: {
      old: topic({ ended: true, ended_at: now - ENDED_TTL_MS - 1 }),
      recent: topic({ ended: true, ended_at: now - 1_000 }),
      undated: topic({ ended: true }),
      open: topic(),
    },
  };
  assert.equal(pruneTopics(persisted, now), 1);
  assert.deepEqual(Object.keys(persisted.terminals), ["recent", "undated", "open"]);
  assert.equal(persisted.terminals.undated.ended_at, now);
  assert.equal(pruneTopics(persisted, now), 0);
});

test("entering blocked notifies once and opens a topic record", () => {
  const m = fresh();
  applyEvent(m, { kind: "meta", address: "devbox/t1s", where: "myapp / fix", name: null });
  applyEvent(m, st("devbox/t1s", "working", "", 1));
  const actions = applyEvent(m, st("devbox/t1s", "blocked", "继续吗？", 2, "question"));
  assert.deepEqual(actions, [{
    type: "notify",
    address: "devbox/t1s",
    status: { state: "blocked", app: "claude", msg: "继续吗？", kind: "question" },
    statusMs: 2,
  }]);
  assert.deepEqual(m.persisted.terminals["devbox/t1s"], {
    root_message_id: null, title: "myapp / fix · claude", detail: null, app: "claude", notified_status_ms: 2, latest_card: null, ended: false,
  });
  assert.deepEqual(applyEvent(m, st("devbox/t1s", "blocked", "继续吗？", 2, "question")), []);
});

test("a new message in the same state notifies again", () => {
  const m = fresh();
  applyEvent(m, st("t1", "blocked", "first", 1));
  const actions = applyEvent(m, st("t1", "blocked", "second", 2));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, "notify");
  assert.equal(m.persisted.terminals.t1.notified_status_ms, 2);
});

test("the same state and message at a new time does not notify", () => {
  const m = fresh();
  applyEvent(m, st("t1", "blocked", "same", 1));
  assert.deepEqual(applyEvent(m, st("t1", "blocked", "same", 3)), []);
});

test("error and done notify; working and idle alone do not", () => {
  const m = fresh();
  assert.deepEqual(applyEvent(m, st("t1", "working", "", 1)), []);
  assert.equal(applyEvent(m, st("t1", "error", "boom", 2))[0].type, "notify");
  applyEvent(m, st("t2", "working", "", 1));
  assert.equal(applyEvent(m, st("t2", "done", "ok", 2))[0].type, "notify");
  assert.deepEqual(applyEvent(m, st("t3", "idle", "", 1)), []);
});

test("leaving an alerted state resolves the latest unresolved card", () => {
  const m = fresh();
  applyEvent(m, st("t1", "blocked", "q", 1));
  m.persisted.terminals.t1.latest_card = card("om_c", "blocked", "q", 1);
  assert.deepEqual(applyEvent(m, st("t1", "working", "", 2)), [{ type: "resolve", address: "t1", label: "已继续", state: "working" }]);

  applyEvent(m, st("t1", "done", "ok", 3));
  m.persisted.terminals.t1.latest_card = card("om_d", "done", "ok", 3);
  assert.deepEqual(applyEvent(m, st("t1", "idle", "", 4)), [{ type: "resolve", address: "t1", label: "已查看", state: "idle" }]);

  applyEvent(m, st("t1", "error", "x", 5));
  m.persisted.terminals.t1.latest_card = card("om_e", "error", "x", 5);
  assert.deepEqual(applyEvent(m, st("t1", null, "", null)), [{ type: "resolve", address: "t1", label: "agent 已退出", state: null }]);
});

test("a topic keeps its agent's folder: on opening, on a move, and from just before the terminal ends", () => {
  const m = fresh();
  applyEvent(m, { kind: "meta", address: "t1", where: null, name: null, cwd: "/home/me/app", fgCwd: null });
  applyEvent(m, st("t1", "blocked", "q", 1));
  assert.equal(m.persisted.terminals.t1.folder, "/home/me/app");
  applyEvent(m, { kind: "meta", address: "t1", where: null, name: null, cwd: null, fgCwd: "/home/me/app/web" });
  assert.equal(m.persisted.terminals.t1.folder, "/home/me/app/web");

  const ended = fresh();
  ended.persisted.terminals.t2 = topic();
  applyEvent(ended, snap([term("t2", "working", 1, { cwd: "/srv/x", fgCwd: null })]));
  assert.equal(ended.persisted.terminals.t2.folder, "/srv/x");
  delete ended.persisted.terminals.t2.folder; // a topic saved before folders were kept
  assert.deepEqual(applyEvent(ended, { kind: "ended", address: "t2", seq: null }), [{ type: "end", address: "t2" }]);
  assert.equal(ended.persisted.terminals.t2.folder, "/srv/x");
  assert.equal(ended.live.has("t2"), false);
});

test("no resolve without an unresolved card", () => {
  const m = fresh();
  applyEvent(m, st("t1", "blocked", "q", 1));
  assert.deepEqual(applyEvent(m, st("t1", "working", "", 2)), []);
  applyEvent(m, st("t1", "blocked", "q2", 3));
  m.persisted.terminals.t1.latest_card = { ...card("om_c", "blocked", "q2", 3), resolved: true };
  assert.deepEqual(applyEvent(m, st("t1", "working", "", 4)), []);
});

test("ended closes a topic once", () => {
  const m = fresh();
  applyEvent(m, st("t1", "done", "ok", 1));
  m.persisted.terminals.t1.root_message_id = "om_root";
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "t1" }), [{ type: "end", address: "t1" }]);
  assert.equal(m.persisted.terminals.t1.ended, true);
  assert.equal(m.live.has("t1"), false);
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "t1" }), []);
});

test("ended without a topic or root message does nothing", () => {
  const m = fresh();
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "t9" }), []);
  applyEvent(m, st("t1", "done", "ok", 1));
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "t1" }), []);
});

test("missed clears live terminals; null and ignore events do nothing", () => {
  const m = fresh();
  applyEvent(m, st("t1", "working", "", 1));
  assert.deepEqual(applyEvent(m, { kind: "missed" }), []);
  assert.equal(m.live.size, 0);
  assert.deepEqual(applyEvent(m, null), []);
  assert.deepEqual(applyEvent(m, { kind: "ignore" }), []);
});

test("a topic is called by its conversation's name when Herdr shows one", () => {
  assert.deepEqual(topicTitle({ where: "myapp / 9 · 修复登录页的 bug", cwd: "/home/me/myapp" }, "antigravity"), {
    title: "修复登录页的 bug", detail: "agy · myapp / 9",
  });
});

test("agy goes by the name it is started with, whatever it reports to Herdr", () => {
  assert.deepEqual(topicTitle({ where: "ma / 4 · antigravity", cwd: "/x" }, "antigravity"), { title: "ma / 4 · agy", detail: null });
  assert.deepEqual(topicTitle({ where: "ma / 4 · agy", cwd: "/x" }, "antigravity"), { title: "ma / 4 · agy", detail: null });
  assert.deepEqual(topicTitle({ where: null, name: null }, "antigravity"), { title: "agy", detail: null });
});

test("a pane named after the agent's folder or the agent is not a name: place and agent instead", () => {
  assert.deepEqual(topicTitle({ where: "myapp / 2 · me", cwd: "/data/home/me" }, "pi"), { title: "myapp / 2 · pi", detail: null });
  assert.deepEqual(topicTitle({ where: "myapp / 3 · myapp", cwd: "/home/me", fgCwd: "/data/me/myapp/" }, "pi"), { title: "myapp / 3 · pi", detail: null });
  assert.deepEqual(topicTitle({ where: "myapp / 4 · codex", cwd: "/x" }, "codex"), { title: "myapp / 4 · codex", detail: null });
  assert.deepEqual(topicTitle({ where: "herdr-app / 2", cwd: "/x" }, "claude"), { title: "herdr-app / 2 · claude", detail: null });
});

test("without a place the terminal's name or just the agent", () => {
  assert.deepEqual(topicTitle({ where: null, name: "probe" }, "claude"), { title: "probe · claude", detail: null });
  assert.deepEqual(topicTitle({ where: null, name: null }, "claude"), { title: "claude", detail: null });
  assert.deepEqual(topicTitle(null, ""), { title: "agent", detail: null });
});

test("an agent started from Feishu is called by the start of its task", () => {
  assert.equal(taskHead("修 bug"), "修 bug");
  assert.equal(
    taskHead("看一下这个问题：\n用户反馈：\n登录页打不开   请求id：req-17f83f85"),
    "看一下这个问题：用户反馈：登录页打不开 请求id：req-1…",
  );
  assert.deepEqual(launchTitle({ project: "myapp", agent: "agy", prompt: "看一下这个问题" }), { title: "看一下这个问题", detail: "agy · myapp" });
  assert.deepEqual(launchTitle({ project: null, agent: "codex", prompt: "" }), { title: "codex", detail: "codex" });
});

const piTerm = (extra = {}) => term("devbox/t2h", "done", 5, { where: "myapp / 2 · me", cwd: "/data/home/me", ...extra });

test("a snapshot renames topics whose name changed, and old records", () => {
  const m = fresh();
  m.persisted.terminals["devbox/t2h"] = topic({ title: "myapp / 2 · me", detail: undefined, app: undefined });
  const actions = applyEvent(m, snap([piTerm({ status: { state: "done", app: "pi", msg: "", kind: null } })]));
  assert.deepEqual(actions, [{ type: "retitle", address: "devbox/t2h" }]);
  assert.deepEqual(
    [m.persisted.terminals["devbox/t2h"].title, m.persisted.terminals["devbox/t2h"].detail, m.persisted.terminals["devbox/t2h"].app],
    ["myapp / 2 · pi", null, "pi"],
  );
  assert.deepEqual(applyEvent(m, snap([piTerm({ status: { state: "done", app: "pi", msg: "", kind: null } })])), []);
});

test("a topic is renamed when Herdr's names for it change", () => {
  const m = fresh();
  m.persisted.terminals["devbox/t2h"] = topic({ title: "myapp / 2 · claude" });
  applyEvent(m, snap([piTerm()]));
  assert.deepEqual(applyEvent(m, { kind: "meta", address: "devbox/t2h", where: "myapp / 2 · 修复登录", name: null, cwd: null, fgCwd: null }), [
    { type: "retitle", address: "devbox/t2h" },
  ]);
  assert.equal(m.persisted.terminals["devbox/t2h"].title, "修复登录");
  assert.equal(m.persisted.terminals["devbox/t2h"].detail, "claude · myapp / 2");
  assert.deepEqual(applyEvent(m, { kind: "meta", address: "devbox/t2h", where: "myapp / 2 · 修复登录", name: null }), []);
  assert.deepEqual(applyEvent(m, { kind: "meta", address: "devbox/t9", where: "x / 1 · y", name: null }), []);
});

test("topics started from Feishu keep their task as name; old records get it once", () => {
  const m = fresh();
  const launch = { project: "myapp", agent: "agy", machine: "devbox", folder: "~/myapp", prompt: "看一下这个问题" };
  m.persisted.terminals["devbox/t2g"] = topic({ title: "myapp · agy", detail: undefined, launch });
  const actions = applyEvent(m, snap([term("devbox/t2g", "done", 5, { where: "myapp · agy / 1 · 别的", cwd: "/home/me/myapp" })]));
  assert.deepEqual(actions, [{ type: "retitle", address: "devbox/t2g" }]);
  assert.equal(m.persisted.terminals["devbox/t2g"].title, "看一下这个问题");
  assert.equal(m.persisted.terminals["devbox/t2g"].detail, "agy · myapp");
  assert.deepEqual(applyEvent(m, { kind: "meta", address: "devbox/t2g", where: "myapp · agy / 1 · 又一个", name: null }), []);
});

test("ended topics and agents of unknown type are not renamed", () => {
  const m = fresh();
  m.persisted.terminals.t1 = topic({ title: "old", ended: true });
  m.persisted.terminals.t2 = topic({ title: "old", app: undefined });
  assert.deepEqual(applyEvent(m, snap([term("t1", "working", 1, { where: "a / 1 · 名字" }), term("t2", null, 1, { where: "a / 1 · 名字" })])), []);
});

// A launch whose window answered too late, and the terminal Herdr opened for it.
const SINCE = 1_000_000;
const late = (extra = {}) => ({
  kind: "spawn", action: { replyTo: "om_cmd" }, machine: "devbox", folder: "/home/me/ma",
  argv: ["agy", "--prompt-interactive", "线上还有问题吗"], sinceMs: SINCE, untilMs: SINCE + LATE_LAUNCH_MS, ...extra,
});
const created = (address, extra = {}) => ({
  kind: "meta", address, seq: null, where: "ma · agy / 1 · ma", name: null, cwd: "/home/me/ma", fgCwd: null,
  argv: ["sh", "-c", "…", "sh", "agy", "--prompt-interactive", "线上还有问题吗"], createdMs: SINCE + 500, ...extra,
});

test("a late launch is adopted when its terminal appears", () => {
  const m = fresh();
  const launch = late();
  m.launches.push(launch);
  assert.deepEqual(applyEvent(m, created("devbox/t2p"), SINCE + 1000), [{ type: "adopt", address: "devbox/t2p", launch }]);
  assert.deepEqual(m.launches, []);
});

test("a local late launch is adopted by a terminal on this computer", () => {
  const m = fresh();
  m.launches.push(late({ machine: null }));
  assert.deepEqual(applyEvent(m, created("t50"), SINCE + 1000).map((a) => a.type), ["adopt"]);
});

test("a terminal that is not the late launch's is left alone", () => {
  const others = [
    created("cnbox/t2p"),
    created("t2p"),
    created("devbox/t2p", { cwd: "/home/me/other" }),
    created("devbox/t2p", { argv: ["sh", "-c", "…", "sh", "agy", "--prompt-interactive", "别的任务"] }),
    created("devbox/t2p", { createdMs: SINCE - 10 * 60_000 }),
    created("devbox/t2p", { createdMs: null }),
  ];
  for (const ev of others) {
    const m = fresh();
    m.launches.push(late());
    assert.deepEqual(applyEvent(m, ev, SINCE + 1000), [], JSON.stringify(ev));
    assert.equal(m.launches.length, 1);
  }
  const m = fresh();
  m.launches.push(late());
  m.persisted.terminals["devbox/t2p"] = topic();
  assert.deepEqual(applyEvent(m, created("devbox/t2p"), SINCE + 1000).filter((a) => a.type === "adopt"), []);
  assert.equal(m.launches.length, 1);
});

test("a late launch is forgotten once its wait is over", () => {
  const m = fresh();
  m.launches.push(late());
  assert.deepEqual(applyEvent(m, created("devbox/t2p"), SINCE + LATE_LAUNCH_MS + 1), []);
  assert.deepEqual(m.launches, []);
});

test("a snapshot adopts a late launch's terminal too", () => {
  const m = fresh();
  const launch = late();
  m.launches.push(launch);
  const t = term("devbox/t2p", "working", 1, { cwd: "/home/me/ma", fgCwd: null, argv: created("x").argv, createdMs: SINCE + 500 });
  assert.deepEqual(applyEvent(m, snap([t]), SINCE + 1000), [{ type: "adopt", address: "devbox/t2p", launch }]);
  assert.deepEqual(m.launches, []);
});

// A machine that runs a bridge of its own: a live terminal named feishu-bridge there (start.sh).
const ownBridge = (address) => term(address, null, 1, { name: "feishu-bridge" });

test("agents on a machine with a bridge of its own get no reminder from this one", () => {
  const m = fresh();
  const actions = applyEvent(m, snap([ownBridge("box/t9"), term("box/t1", "blocked", 7), term("t2", "blocked", 8), term("other/t3", "error", 9)]));
  assert.deepEqual(actions.map((a) => [a.type, a.address]), [["notify", "t2"], ["notify", "other/t3"]]);
  assert.deepEqual(applyEvent(m, st("box/t1", "error", "boom", 10), 0), []);
  assert.deepEqual(Object.keys(m.persisted.terminals).sort(), ["other/t3", "t2"]);
});

test("this computer's own bridge terminal does not take its agents away", () => {
  const m = fresh();
  const actions = applyEvent(m, snap([ownBridge("t9"), term("t1", "blocked", 7)]));
  assert.deepEqual(actions.map((a) => [a.type, a.address]), [["notify", "t1"]]);
});

test("when a machine's own bridge starts, its open topics are handed over and forgotten here", () => {
  const m = fresh();
  const open = topic({ latest_card: card("om_c", "blocked", "继续吗？", 5) });
  Object.assign(m.persisted.terminals, { "box/t1": open, "box/t2": topic({ ended: true, ended_at: 1 }), t3: topic(), "other/t4": topic() });
  applyEvent(m, snap([term("box/t1", "blocked", 5), term("t3", "working"), term("other/t4", "working")]));
  const actions = applyEvent(m, created("box/t9", { name: "feishu-bridge" }));
  assert.deepEqual(actions, [{ type: "handover", address: "box/t1", machine: "box", topic: open }]);
  assert.deepEqual(Object.keys(m.persisted.terminals).sort(), ["box/t2", "other/t4", "t3"]);
  assert.deepEqual(applyEvent(m, st("box/t1", "error", "boom", 9)), []);
});

test("a topic that was never posted is forgotten without a word when its machine's bridge starts", () => {
  const m = fresh();
  m.persisted.terminals["box/t1"] = topic({ root_message_id: null });
  assert.deepEqual(applyEvent(m, created("box/t9", { name: "feishu-bridge" })), []);
  assert.deepEqual(m.persisted.terminals, {});
});

test("a bridge that was already running takes its machine's topics at this bridge's first snapshot", () => {
  const m = fresh();
  const open = topic({ latest_card: card("om_c", "blocked", "继续吗？", 5) });
  m.persisted.terminals["box/t1"] = open;
  const actions = applyEvent(m, snap([ownBridge("box/t9"), term("box/t1", "error", 8)]));
  assert.deepEqual(actions, [{ type: "handover", address: "box/t1", machine: "box", topic: open }]);
  assert.deepEqual(m.persisted.terminals, {});
});

test("another terminal starting on a machine does not hand its topics over", () => {
  const m = fresh();
  m.persisted.terminals["box/t1"] = topic();
  assert.deepEqual(applyEvent(m, created("box/t9", { name: "web" })).filter((a) => a.type === "handover"), []);
  assert.equal(applyEvent(m, st("box/t1", "blocked", "继续吗？", 9)).length, 1);
});

test("once the machine's bridge has ended, this bridge looks after its agents again, and is told to take the machine back", () => {
  const m = fresh();
  applyEvent(m, snap([ownBridge("box/t9"), term("box/t1", "working")]));
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "box/t9" }), [{ type: "takeback", machine: "box" }]);
  const actions = applyEvent(m, st("box/t1", "blocked", "继续吗？", 9));
  assert.deepEqual(actions.map((a) => [a.type, a.address]), [["notify", "box/t1"]]);
});

test("another terminal ending on the machine takes nothing back", () => {
  const m = fresh();
  applyEvent(m, snap([ownBridge("box/t9"), term("box/t1", "working")]));
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "box/t1" }), []);
  assert.equal(bridgeOf(m, "box/t2"), "box");
});

test("taking a machine back reminds of its agents that are blocked or in error, and of no others", () => {
  const m = fresh();
  applyEvent(m, snap([
    ownBridge("box/t9"), term("box/t1", "blocked", 7), term("box/t2", "error", 8), term("box/t3", "done", 9), term("box/t4", "working"),
    term("other/t5", "working"),
  ]));
  applyEvent(m, { kind: "ended", address: "box/t9" });
  m.live.get("other/t5").status.state = "blocked";
  const actions = takeBack(m, "box");
  assert.deepEqual(actions.map((a) => [a.type, a.address, a.statusMs]), [["notify", "box/t1", 7], ["notify", "box/t2", 8]]);
  assert.deepEqual(Object.keys(m.persisted.terminals).sort(), ["box/t1", "box/t2"]);
});

test("taking a machine back does not repeat a reminder sent while waiting", () => {
  const m = fresh();
  applyEvent(m, snap([ownBridge("box/t9"), term("box/t1", "working")]));
  applyEvent(m, { kind: "ended", address: "box/t9" });
  assert.equal(applyEvent(m, st("box/t1", "blocked", "继续吗？", 9)).length, 1);
  assert.deepEqual(takeBack(m, "box"), []);
});

test("nothing is taken back when the machine's bridge was only replaced", () => {
  const m = fresh();
  applyEvent(m, snap([ownBridge("box/t9"), term("box/t1", "blocked", 7)]));
  applyEvent(m, { kind: "ended", address: "box/t9" });
  applyEvent(m, created("box/t10", { name: "feishu-bridge" }));
  assert.deepEqual(takeBack(m, "box"), []);
  assert.deepEqual(m.persisted.terminals, {});
});

test("a topic opened while a machine's bridge was being replaced is handed to the new bridge", () => {
  const m = fresh();
  applyEvent(m, snap([ownBridge("box/t9"), term("box/t1", "working")]));
  applyEvent(m, { kind: "ended", address: "box/t9" });
  applyEvent(m, st("box/t1", "blocked", "继续吗？", 9));
  m.persisted.terminals["box/t1"].root_message_id = "om_root";
  const actions = applyEvent(m, created("box/t10", { name: "feishu-bridge" }));
  assert.deepEqual(actions.map((a) => [a.type, a.address, a.machine]), [["handover", "box/t1", "box"]]);
  assert.deepEqual(m.persisted.terminals, {});
});

// A machine whose line dropped is missing from snapshots until it is back, and hc then sends a fresh
// snapshot with its terminals. Its bridge is not kept in mind meanwhile: one that never came back
// (the machine was restarted) would leave the machine's agents with no reminders from either bridge.
test("a snapshot without the machine forgets its bridge", () => {
  const m = fresh();
  applyEvent(m, snap([ownBridge("box/t9"), term("box/t1", "working")], 1));
  applyEvent(m, snap([term("t2", "working")], 2));
  assert.equal(bridgeOf(m, "box/t1"), null);
  assert.equal(applyEvent(m, st("box/t1", "blocked", "继续吗？", 9)).length, 1);
});

test("the snapshot sent when the machine is back brings its bridge again, with no reminder for its agents", () => {
  const m = fresh();
  applyEvent(m, snap([ownBridge("box/t9"), term("box/t1", "working")], 1));
  applyEvent(m, snap([term("t2", "working")], 2));
  assert.deepEqual(applyEvent(m, snap([ownBridge("box/t9"), term("box/t1", "blocked", 9), term("t2", "working")], 3)), []);
  assert.equal(bridgeOf(m, "box/t1"), "box");
});

test("a snapshot that shows the machine without its bridge gives its agents back to this one", () => {
  const m = fresh();
  applyEvent(m, snap([ownBridge("box/t9"), term("box/t1", "working")], 1));
  const actions = applyEvent(m, snap([term("box/t1", "blocked", 9)], 2));
  assert.deepEqual(actions.map((a) => [a.type, a.address]), [["notify", "box/t1"]]);
});

test("bridgeOf names the machine whose own bridge has a terminal, and nothing for this bridge's terminals", () => {
  const m = fresh();
  applyEvent(m, snap([ownBridge("box/t9"), ownBridge("t8")]));
  assert.equal(bridgeOf(m, "box/t1"), "box");
  assert.equal(bridgeOf(m, "other/t1"), null);
  assert.equal(bridgeOf(m, "t1"), null);
});
