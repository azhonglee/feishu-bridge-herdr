// test/executor.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createExecutor, idempotencyKey } from "../lib/executor.mjs";
import { planThreadMessage } from "../lib/actions.mjs";
import { planCommand } from "../lib/commands.mjs";
import { LATE_LAUNCH_MS, applyEvent, createModel } from "../lib/policy.mjs";

const blocked = { state: "blocked", app: "claude", msg: "继续吗？", kind: "question" };
const done = { state: "done", app: "claude", msg: "好了", kind: null };

const NOW = 1_000_000;

function setup(topic) {
  const calls = [];
  const logs = [];
  const model = createModel({
    version: 1,
    chat_id: "oc_chat",
    terminals: { "devbox/t1s": { root_message_id: null, title: "myapp / fix", notified_status_ms: 5, latest_card: null, ended: false, ...topic } },
    handled_message_ids: [],
  });
  let n = 0;
  const lark = {
    async sendCard(chatId, card, key) { calls.push(["sendCard", chatId, card.header.template, key]); return `om_root${++n}`; },
    async replyCard(messageId, card, key) { calls.push(["replyCard", messageId, card.header.template, key]); return `om_card${++n}`; },
    async replyText(messageId, text) { calls.push(["replyText", messageId, text]); },
    async patchCard(messageId, card) { calls.push(["patchCard", messageId, card.header.text_tag_list?.[0].text.content ?? card.header.title.content]); },
    async react(messageId, emoji) { calls.push(["react", messageId, emoji]); },
  };
  const hc = {
    text: "line",
    async readText(address) { calls.push(["readText", address]); return this.text; },
    async keys(address, keys) { calls.push(["keys", address, keys]); },
    async send(address, text, opts) { calls.push(["send", address, text, opts.force]); },
    async cwd(address) { calls.push(["cwd", address]); return "/home/me/myapp"; },
  };
  const store = { saves: 0, async save() { this.saves += 1; } };
  const herdr = {
    terminal: "devbox/t50",
    async openAgentSpace(spec) { calls.push(["openAgentSpace", spec]); return this.terminal; },
  };
  const scheduled = [];
  const later = (ms, task) => scheduled.push({ ms, task });
  const sleep = async (ms) => { calls.push(["sleep", ms]); };
  const executor = createExecutor({ model, hc, lark, store, herdr, later, sleep, log: (m) => logs.push(m), now: () => NOW });
  return { executor, model, calls, logs, store, lark, hc, herdr, scheduled };
}

test("idempotencyKey is safe and short", () => {
  assert.equal(idempotencyKey("st", "devbox/t1s", "5"), "hb-st-devbox_t1s-5");
  assert.equal(idempotencyKey("x".repeat(80)).length, 50);
});

test("long idempotency keys stay unique and within 50 characters", () => {
  const a = idempotencyKey("st", "a-very-long-machine-name-here-xx/t1s", "1796833040226");
  const b = idempotencyKey("st", "a-very-long-machine-name-here-xx/t1s", "1796833040227");
  assert.notEqual(a, b);
  assert.equal(a.length, 50);
  assert.equal(b.length, 50);
});

test("the first notify opens a topic, then replies with the status card", async () => {
  const { executor, model, calls, store } = setup();
  await executor.perform({ type: "notify", address: "devbox/t1s", status: blocked, statusMs: 5 });
  assert.deepEqual(calls, [
    ["readText", "devbox/t1s"],
    ["sendCard", "oc_chat", "orange", "hb-root-oc_chat-devbox_t1s"],
    ["replyCard", "om_root1", "orange", "hb-st-devbox_t1s-5"],
  ]);
  const topic = model.persisted.terminals["devbox/t1s"];
  assert.equal(topic.root_message_id, "om_root1");
  assert.deepEqual(topic.latest_card, {
    message_id: "om_card2", state: "blocked", msg: "继续吗？", kind: "question", preview: null, status_ms: 5, resolved: false, screen: "line", reply: null,
  });
  assert.ok(store.saves >= 2);
});

test("a later notify reuses the topic and collapses the previous card", async () => {
  const { executor, calls } = setup({
    root_message_id: "om_root",
    latest_card: { message_id: "om_old", state: "blocked", msg: "q", status_ms: 4, resolved: false },
  });
  await executor.perform({ type: "notify", address: "devbox/t1s", status: done, statusMs: 6 });
  assert.deepEqual(calls, [
    ["readText", "devbox/t1s"],
    ["replyCard", "om_root", "green", "hb-st-devbox_t1s-6"],
    ["patchCard", "om_old", "已被新提醒取代"],
    ["patchCard", "om_root", "myapp / fix"],
  ]);
});

test("a collapsed card keeps the reminder's answer, which then leaves state.json", async () => {
  const sent = [];
  const reply = { text: "改好了，见 PR", markdown: true };
  const { executor, model, lark } = setup({
    root_message_id: "om_root",
    latest_card: { message_id: "om_card", state: "done", msg: "", preview: "改好了", status_ms: 5, resolved: false, screen: null, reply },
  });
  lark.patchCard = async (id, card) => { sent.push([id, card]); };
  await executor.perform({ type: "resolve", address: "devbox/t1s", label: "已继续", state: "working" });
  const [id, card] = sent[0];
  assert.equal(id, "om_card");
  assert.equal(card.header.text_tag_list[0].text.content, "已继续");
  assert.equal(card.body.elements[0].elements[0].content, "改好了，见 PR");
  const latest = model.persisted.terminals["devbox/t1s"].latest_card;
  assert.equal("reply" in latest || "screen" in latest, false);
  assert.equal(latest.preview, "改好了");
});

test("a newer reminder collapses the earlier one with its screen still on it", async () => {
  const sent = [];
  const { executor, lark } = setup({
    root_message_id: "om_root",
    latest_card: { message_id: "om_old", state: "blocked", msg: "q", status_ms: 4, resolved: false, screen: "1. 是", reply: null },
  });
  lark.patchCard = async (id, card) => { sent.push([id, card]); };
  await executor.perform({ type: "notify", address: "devbox/t1s", status: done, statusMs: 6 });
  const [id, card] = sent.find(([i]) => i === "om_old");
  assert.equal(card.header.text_tag_list[0].text.content, "已被新提醒取代");
  assert.match(card.body.elements[1].elements[0].content, /1\. 是/);
});

test("resolve collapses the latest card once", async () => {
  const { executor, model, calls } = setup({
    root_message_id: "om_root",
    latest_card: { message_id: "om_card", state: "blocked", msg: "q", status_ms: 5, resolved: false },
  });
  await executor.perform({ type: "resolve", address: "devbox/t1s", label: "已继续" });
  await executor.perform({ type: "resolve", address: "devbox/t1s", label: "已继续" });
  assert.deepEqual(calls, [["patchCard", "om_card", "已继续"], ["patchCard", "om_root", "myapp / fix"]]);
  assert.equal(model.persisted.terminals["devbox/t1s"].latest_card.resolved, true);
});

test("end posts in the topic and collapses the latest card", async () => {
  const { executor, calls } = setup({
    root_message_id: "om_root",
    ended: true,
    latest_card: { message_id: "om_card", state: "done", msg: "好了", status_ms: 5, resolved: false },
  });
  await executor.perform({ type: "end", address: "devbox/t1s" });
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [
    ["patchCard", "om_card"],
    ["patchCard", "om_root"],
    ["replyText", "om_root"],
  ]);
  assert.match(calls.at(-1)[2], /^终端已结束（devbox\/t1s）。/);
});

test("the latest card loses its buttons even when the end cannot be posted", async () => {
  const { executor, calls, lark, logs } = setup({
    root_message_id: "om_root",
    ended: true,
    latest_card: { message_id: "om_card", state: "blocked", msg: "q", status_ms: 5, resolved: false },
  });
  lark.replyText = async () => { throw new Error("api: down"); };
  await executor.perform({ type: "end", address: "devbox/t1s" });
  assert.deepEqual(calls, [["patchCard", "om_card", "已结束"], ["patchCard", "om_root", "myapp / fix"]]);
  assert.deepEqual(logs, ["end devbox/t1s failed: api: down"]);
});

test("the end of a topic started from Feishu says its task comes back with a bare command", async () => {
  const withTask = setup({ root_message_id: "om_root", ended: true, launch: { agent: "codex", prompt: "修 bug" } });
  await withTask.executor.perform({ type: "end", address: "devbox/t1s" });
  assert.match(withTask.calls.at(-1)[2], /后面可加补充说明/);
  const bare = setup({ root_message_id: "om_root", ended: true });
  await bare.executor.perform({ type: "end", address: "devbox/t1s" });
  assert.match(bare.calls.at(-1)[2], /加上任务/);
});

test("end with no open reminder still shows the end on the topic card, once", async () => {
  const { executor, calls } = setup({ root_message_id: "om_root", ended: true });
  await executor.perform({ type: "end", address: "devbox/t1s" });
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [["patchCard", "om_root"], ["replyText", "om_root"]]);
});

test("the topic card is not changed when the topic starts with someone's command", async () => {
  const { executor, calls } = setup({
    root_message_id: "om_cmd", root_card: false, launch: { agent: "claude", prompt: "修复登录" },
    latest_card: { message_id: "om_card", state: "blocked", msg: "q", status_ms: 5, resolved: false },
  });
  await executor.perform({ type: "resolve", address: "devbox/t1s", label: "已继续" });
  assert.deepEqual(calls, [["patchCard", "om_card", "已继续"]]);
});

test("the topic card shows the topic's folder, and for a reminder without a message the agent's answer", async () => {
  const cards = [];
  const { executor, model, lark, hc } = setup({ root_message_id: "om_root", folder: "/home/me/myapp" });
  lark.patchCard = async (id, card) => { cards.push([id, card]); };
  const at = Date.parse("2026-12-11T13:34:00.000Z");
  hc.get = async () => ({ cwd: "/home/me/myapp" });
  hc.exec = async () => "\x1es.jsonl\n" + JSON.stringify({
    type: "message", timestamp: new Date(at).toISOString(),
    message: { role: "assistant", content: [{ type: "text", text: "## 结论\n登录页**修好了**" }] },
  }) + "\n";
  await executor.perform({ type: "notify", address: "devbox/t1s", status: { state: "done", app: "pi", msg: "", kind: null }, statusMs: at });
  const topic = model.persisted.terminals["devbox/t1s"];
  assert.equal(topic.latest_card.preview, "结论 登录页修好了");
  // Only the card's own answer is saved, never the untruncated `raw`, and no screen beside it.
  assert.deepEqual(topic.latest_card.reply, { text: "## 结论\n登录页**修好了**", markdown: true });
  assert.equal(topic.latest_card.screen, null);
  const [id, root] = cards.at(-1);
  assert.equal(id, "om_root");
  assert.equal(root.header.template, "green");
  assert.match(root.body.elements[0].content, /^\*\*完成了\*\* · 结论 登录页修好了\n.*目录<\/font>　devbox &#126;\/myapp/);
});

test("a reminder without a message or a readable answer has no preview", async () => {
  const { executor, model } = setup({ root_message_id: "om_root" });
  await executor.perform({ type: "notify", address: "devbox/t1s", status: { state: "done", app: "x", msg: "", kind: null }, statusMs: 6 });
  assert.equal(model.persisted.terminals["devbox/t1s"].latest_card.preview, null);
});

test("an earlier card that cannot be changed does not stop the topic card", async () => {
  const { executor, calls, lark, logs } = setup({
    root_message_id: "om_root",
    latest_card: { message_id: "om_gone", state: "blocked", msg: "q", status_ms: 4, resolved: false },
  });
  const patch = lark.patchCard;
  lark.patchCard = async (id, card) => {
    if (id === "om_gone") throw new Error("message deleted");
    return patch.call(lark, id, card);
  };
  await executor.perform({ type: "notify", address: "devbox/t1s", status: done, statusMs: 6 });
  assert.deepEqual(calls.at(-1), ["patchCard", "om_root", "myapp / fix"]);
  assert.deepEqual(logs, ["earlier card of devbox/t1s not updated: message deleted"]);
});

test("a reminder card that cannot be collapsed still lets the topic card show the end", async () => {
  const { executor, model, calls, lark, logs } = setup({
    root_message_id: "om_root",
    ended: true,
    latest_card: { message_id: "om_gone", state: "blocked", msg: "q", status_ms: 4, resolved: false },
  });
  const patch = lark.patchCard;
  lark.patchCard = async (id, card) => {
    if (id === "om_gone") throw new Error("too old");
    return patch.call(lark, id, card);
  };
  await executor.perform({ type: "end", address: "devbox/t1s" });
  assert.deepEqual(calls.filter((c) => c[0] === "patchCard").at(-1), ["patchCard", "om_root", "myapp / fix"]);
  assert.equal(model.persisted.terminals["devbox/t1s"].latest_card.resolved, true);
  assert.deepEqual(logs, ["card of devbox/t1s not updated: too old"]);
});

test("a topic card that cannot be changed is logged, not thrown", async () => {
  const { executor, lark, logs } = setup({ root_message_id: "om_root" });
  lark.patchCard = async () => { throw new Error("Feishu down"); };
  await executor.perform({ type: "retitle", address: "devbox/t1s" });
  assert.deepEqual(logs, ["topic card of devbox/t1s not updated: Feishu down"]);
});

test("resolve keeps what the agent does now, for the topic card's color", async () => {
  const roots = [];
  const { executor, model, lark } = setup({
    root_message_id: "om_root",
    latest_card: { message_id: "om_card", state: "blocked", msg: "q", status_ms: 5, resolved: false },
  });
  lark.patchCard = async (id, card) => { if (id === "om_root") roots.push(card.header.template); };
  await executor.perform({ type: "resolve", address: "devbox/t1s", label: "agent 已退出", state: null });
  assert.equal(model.persisted.terminals["devbox/t1s"].latest_card.resolved_state, null);
  assert.deepEqual(roots, ["grey"]);
});

test("the folder the policy keeps is saved, and an ended topic's card still shows it", async () => {
  const saved = [];
  const { model, lark } = setup({ root_message_id: "om_root" });
  const roots = [];
  lark.patchCard = async (id, card) => { if (id === "om_root") roots.push(card.body.elements[0].content); };
  // A store that keeps copies of what was saved, as state.json would.
  const store = { async save(p) { saved.push(JSON.parse(JSON.stringify(p))); } };
  const ex = createExecutor({ model, hc: {}, lark, store, herdr: {}, log: () => {} });
  applyEvent(model, { kind: "meta", address: "devbox/t1s", where: null, name: null, cwd: "/home/me/myapp", fgCwd: null });
  for (const action of applyEvent(model, { kind: "ended", address: "devbox/t1s", seq: null })) await ex.perform(action);
  assert.equal(saved.at(-1).terminals["devbox/t1s"].folder, "/home/me/myapp");
  assert.match(roots.at(-1), /^\*\*已结束\*\*\n.*目录<\/font>　devbox &#126;\/myapp/);
});

test("words typed in the topic are confirmed with a reaction on them, not with a reply", async () => {
  const { executor, calls } = setup();
  await executor.perform({ type: "run", address: "devbox/t1s", replyTo: "om_msg", cmd: { kind: "send", text: "继续", force: true } });
  assert.deepEqual(calls, [["send", "devbox/t1s", "继续", true], ["react", "om_msg", "OK"]]);
});

test("when the reaction cannot be added the confirmation is a reply", async () => {
  const { executor, calls, lark } = setup();
  lark.react = async () => { throw new Error("network: timeout"); };
  const typed = { type: "run", address: "devbox/t1s", replyTo: "om_msg", cmd: { kind: "send", text: "继续", force: false } };
  await executor.perform(typed);
  assert.deepEqual(calls, [["send", "devbox/t1s", "继续", false], ["replyText", "om_msg", "已发送到 devbox/t1s"]]);
});

test("a bot that may not react is not asked to again", async () => {
  const { executor, calls, lark, logs } = setup();
  let tries = 0;
  lark.react = async () => { tries += 1; throw new Error("permission: Access denied. One of the following scopes is required: [im:message.reactions:write_only]"); };
  const typed = { type: "run", address: "devbox/t1s", replyTo: "om_msg", cmd: { kind: "send", text: "继续", force: false } };
  await executor.perform(typed);
  await executor.perform({ ...typed, replyTo: "om_msg2" });
  assert.equal(tries, 1);
  assert.deepEqual(calls.filter((c) => c[0] === "replyText"), [
    ["replyText", "om_msg", "已发送到 devbox/t1s"], ["replyText", "om_msg2", "已发送到 devbox/t1s"],
  ]);
  assert.equal(logs.length, 1);
});

const OPEN_CARD = { message_id: "om_card", state: "blocked", msg: "继续吗？", kind: "question", status_ms: 5, resolved: false, screen: "❯ 1. 是\n  2. 否", reply: null };
const press = (keys) => ({ type: "run", address: "devbox/t1s", replyTo: "om_card", card: true, cmd: { kind: "keys", keys } });
const noteOf = (card) => card.body.elements.at(-1).content;
function patched(lark) {
  const sent = [];
  lark.patchCard = async (id, card) => { sent.push([id, card]); };
  return sent;
}

test("a key pressed on a card is noted on that card, with nothing posted", async () => {
  const { executor, model, calls, lark } = setup({ root_message_id: "om_root", latest_card: { ...OPEN_CARD } });
  const sent = patched(lark);
  await executor.perform(press(["y", "enter"]));
  assert.deepEqual(calls, [["keys", "devbox/t1s", ["y", "enter"]]]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], "om_card");
  assert.match(noteOf(sent[0][1]), /已发送　y ⏎ · /);
  assert.equal(sent[0][1].header.template, "orange");
  assert.ok(sent[0][1].body.elements.some((e) => e.tag === "form"));
  assert.deepEqual(model.persisted.terminals["devbox/t1s"].latest_card.sent, [{ text: "y ⏎", at: NOW }]);
});

test("presses on a card are listed in the order they were made", async () => {
  const { executor, lark } = setup({ root_message_id: "om_root", latest_card: { ...OPEN_CARD } });
  const sent = patched(lark);
  await executor.perform(press(["2"]));
  await executor.perform(press(["enter"]));
  assert.match(noteOf(sent.at(-1)[1]), /已发送　2 回车 · /);
});

test("an arrow key shows the screen as it is after the press; other keys leave the question as asked", async () => {
  const { executor, model, calls, lark, hc } = setup({ root_message_id: "om_root", latest_card: { ...OPEN_CARD } });
  const sent = patched(lark);
  hc.text = "  1. 是\n❯ 2. 否";
  await executor.perform(press(["down"]));
  assert.deepEqual(calls.map((c) => c[0]), ["keys", "sleep", "readText"]);
  assert.equal(model.persisted.terminals["devbox/t1s"].latest_card.screen, "  1. 是\n❯ 2. 否");
  assert.match(JSON.stringify(sent[0][1]), /❯ 2\. 否/);
  calls.length = 0;
  hc.text = "working…";
  await executor.perform(press(["enter"]));
  assert.deepEqual(calls.map((c) => c[0]), ["keys"]);
  assert.equal(model.persisted.terminals["devbox/t1s"].latest_card.screen, "  1. 是\n❯ 2. 否");
});

test("words sent from a card's box are noted on the card too", async () => {
  const { executor, calls, lark } = setup({ root_message_id: "om_root", latest_card: { ...OPEN_CARD } });
  const sent = patched(lark);
  await executor.perform({ type: "run", address: "devbox/t1s", replyTo: "om_card", card: true, cmd: { kind: "send", text: "换个方案\n先看日志", force: true } });
  assert.deepEqual(calls, [["send", "devbox/t1s", "换个方案\n先看日志", true]]);
  assert.match(noteOf(sent[0][1]), /已发送　「换个方案 先看日志」 · /);
});

test("a permission card is drawn again as one: buttons only", async () => {
  const { executor, lark } = setup({ root_message_id: "om_root", latest_card: { ...OPEN_CARD, kind: "permission" } });
  const sent = patched(lark);
  await executor.perform(press(["1"]));
  assert.equal(sent[0][1].body.elements.some((e) => e.tag === "form"), false);
});

test("a card saved before its kind was kept takes it from the agent's status", async () => {
  const { kind, ...old } = OPEN_CARD;
  const { executor, model, lark } = setup({ root_message_id: "om_root", latest_card: old });
  model.live.set("devbox/t1s", { status: { ...blocked, kind: "permission" }, statusMs: 5, where: null, name: null });
  const sent = patched(lark);
  await executor.perform(press(["1"]));
  assert.equal(sent[0][1].body.elements.some((e) => e.tag === "form"), false);
});

test("when the note cannot be written the press is confirmed with a reply", async () => {
  const { executor, calls, lark, logs } = setup({ root_message_id: "om_root", latest_card: { ...OPEN_CARD } });
  lark.patchCard = async () => { throw new Error("too old"); };
  await executor.perform(press(["y"]));
  assert.deepEqual(calls, [["keys", "devbox/t1s", ["y"]], ["replyText", "om_card", "已发送到 devbox/t1s"]]);
  assert.deepEqual(logs, ["card of devbox/t1s not updated: too old"]);
});

test("what was sent from a card stays on it once it is collapsed, and leaves state.json", async () => {
  const { executor, model, lark } = setup({ root_message_id: "om_root", latest_card: { ...OPEN_CARD } });
  const sent = patched(lark);
  await executor.perform(press(["y", "enter"]));
  await executor.perform({ type: "resolve", address: "devbox/t1s", label: "已继续", state: "working" });
  const folded = sent.find(([id, card]) => id === "om_card" && card.header.template === "grey")[1];
  assert.match(noteOf(folded), /已发送　y ⏎ · /);
  assert.equal("sent" in model.persisted.terminals["devbox/t1s"].latest_card, false);
});

test("a newer reminder collapses the earlier card with what was sent from it", async () => {
  const { executor, lark } = setup({ root_message_id: "om_root", latest_card: { ...OPEN_CARD, sent: [{ text: "y ⏎", at: NOW }] } });
  const sent = patched(lark);
  await executor.perform({ type: "notify", address: "devbox/t1s", status: done, statusMs: 6 });
  assert.match(noteOf(sent.find(([id]) => id === "om_card")[1]), /已发送　y ⏎ · /);
});

test("a failed hc call is reported back in the thread", async () => {
  const { executor, calls, hc } = setup();
  hc.send = async () => { throw new Error("blocked: t1 is blocked"); };
  await executor.perform({ type: "run", address: "devbox/t1s", replyTo: "om_msg", cmd: { kind: "send", text: "x", force: false } });
  assert.deepEqual(calls, [["replyText", "om_msg", "发送到 devbox/t1s 失败：blocked: t1 is blocked"]]);
});

test("reject replies with the reason; ignore does nothing", async () => {
  const { executor, calls } = setup();
  await executor.perform({ type: "reject", replyTo: "om_old", reason: "这张卡片已过期，请用这个话题里最新的一张。" });
  await executor.perform({ type: "ignore" });
  await executor.perform(null);
  assert.deepEqual(calls, [["replyText", "om_old", "这张卡片已过期，请用这个话题里最新的一张。"]]);
});

test("a reminder is still sent when the screen cannot be read", async () => {
  const { executor, calls, logs, hc } = setup({ root_message_id: "om_root" });
  hc.readText = async () => { throw new Error("hc: no screen"); };
  await executor.perform({ type: "notify", address: "devbox/t1s", status: blocked, statusMs: 5 });
  assert.deepEqual(calls.filter((c) => c[0] === "replyCard"), [["replyCard", "om_root", "orange", "hb-st-devbox_t1s-5"]]);
  assert.deepEqual(logs, []);
});

test("Feishu errors are logged, not thrown", async () => {
  const { executor, logs, lark } = setup({ root_message_id: "om_root" });
  lark.replyCard = async () => { throw new Error("api: down"); };
  await executor.perform({ type: "notify", address: "devbox/t1s", status: blocked, statusMs: 5 });
  assert.deepEqual(logs, ["notify devbox/t1s failed: api: down; trying again in 30 s"]);
});

const stillBlocked = (model) => model.live.set("devbox/t1s", { status: blocked, statusMs: 5, where: null, name: null });

test("a reminder that could not be sent is sent again later", async () => {
  const { executor, model, calls, lark, scheduled } = setup({ root_message_id: "om_root" });
  stillBlocked(model);
  const replyCard = lark.replyCard;
  lark.replyCard = async () => { throw new Error("api: down"); };
  await executor.perform({ type: "notify", address: "devbox/t1s", status: blocked, statusMs: 5 });
  assert.equal(scheduled.length, 1);
  assert.equal(model.persisted.terminals["devbox/t1s"].latest_card, null);

  lark.replyCard = replyCard;
  await scheduled[0].task();
  assert.deepEqual(calls.filter((c) => c[0] === "replyCard"), [["replyCard", "om_root", "orange", "hb-st-devbox_t1s-5"]]);
  const topic = model.persisted.terminals["devbox/t1s"];
  assert.equal(topic.latest_card.status_ms, 5);
  assert.equal(topic.notified_status_ms, 5);
  assert.equal(scheduled.length, 1);
});

test("a reminder that could not be sent does not count as sent, so a restart's snapshot sends it", async () => {
  const { executor, model, lark } = setup({ root_message_id: "om_root" });
  lark.replyCard = async () => { throw new Error("api: down"); };
  await executor.perform({ type: "notify", address: "devbox/t1s", status: blocked, statusMs: 5 });
  assert.equal(model.persisted.terminals["devbox/t1s"].notified_status_ms, null);
  const actions = applyEvent(model, { kind: "snapshot", seq: 1, terminals: [{ address: "devbox/t1s", live: true, status: blocked, statusMs: 5 }] });
  assert.deepEqual(actions.filter((a) => a.type === "notify").map((a) => a.statusMs), [5]);
});

test("a failed reminder is dropped once the agent has moved on, or once it got out another way", async () => {
  const moved = setup({ root_message_id: "om_root" });
  moved.lark.replyCard = async () => { throw new Error("api: down"); };
  await moved.executor.perform({ type: "notify", address: "devbox/t1s", status: blocked, statusMs: 5 });
  moved.model.live.set("devbox/t1s", { status: { state: "working", app: "claude", msg: "", kind: null }, statusMs: 9, where: null, name: null });
  moved.calls.length = 0;
  await moved.scheduled[0].task();
  assert.deepEqual(moved.calls, []);
  assert.equal(moved.scheduled.length, 1);

  const sent = setup({ root_message_id: "om_root" });
  stillBlocked(sent.model);
  sent.lark.replyCard = async () => { throw new Error("api: down"); };
  await sent.executor.perform({ type: "notify", address: "devbox/t1s", status: blocked, statusMs: 5 });
  sent.model.persisted.terminals["devbox/t1s"].latest_card = { message_id: "om_other", state: "blocked", msg: "继续吗？", status_ms: 5, resolved: false };
  sent.calls.length = 0;
  await sent.scheduled[0].task();
  assert.deepEqual(sent.calls, []);
});

test("a reminder is tried three more times, each after a longer wait, and then given up", async () => {
  const { executor, model, lark, logs, scheduled } = setup({ root_message_id: "om_root" });
  stillBlocked(model);
  lark.replyCard = async () => { throw new Error("api: down"); };
  await executor.perform({ type: "notify", address: "devbox/t1s", status: blocked, statusMs: 5 });
  for (let i = 0; i < 3; i++) await scheduled[i].task();
  assert.equal(scheduled.length, 3);
  assert.ok(scheduled[0].ms < scheduled[1].ms && scheduled[1].ms < scheduled[2].ms);
  assert.match(logs.at(-1), /giving up$/);
});

const spawn = (extra = {}) => ({
  type: "spawn", replyTo: "om_cmd", agent: "codex", argv: ["codex", "--no-daemon"],
  project: "myapp", machine: "devbox", folder: "~/code/myapp", task: "修 bug", prompt: "修 bug", ...extra,
});

test("spawn opens a space, makes the command message the agent's topic, and confirms", async () => {
  const { executor, model, calls, store } = setup();
  await executor.perform(spawn());
  assert.deepEqual(calls, [
    ["openAgentSpace", { name: "myapp · codex", folder: "~/code/myapp", machine: "devbox", argv: ["codex", "--no-daemon"], task: "修 bug" }],
    ["replyText", "om_cmd", "已在 devbox:~/code/myapp 启动 codex（devbox/t50），之后的提醒会发在这个话题里。"],
  ]);
  assert.deepEqual(model.persisted.terminals["devbox/t50"], {
    root_message_id: "om_cmd", root_card: false, title: "修 bug", detail: "codex · myapp", app: "codex",
    notified_status_ms: null, latest_card: null, ended: false,
    launch: { project: "myapp", agent: "codex", machine: "devbox", folder: "~/code/myapp", prompt: "修 bug" },
  });
  assert.ok(store.saves >= 2);
});

test("a command posted inside a thread makes the thread, not the reply, the agent's topic", async () => {
  const { executor, model, calls } = setup();
  await executor.perform(spawn({ replyTo: "om_retry", root: "om_thread" }));
  assert.equal(model.persisted.terminals["devbox/t50"].root_message_id, "om_thread");
  assert.equal(calls.at(-1)[1], "om_retry");
});

test("after a command retried inside its thread starts an agent, words typed in that thread reach it", async () => {
  const { executor, model, calls } = setup();
  const catalog = { projects: { myapp: { machine: "devbox", folder: "~/code/myapp" } }, default: null };
  const typed = (id, content) => ({
    message_id: id, chat_id: "oc_chat", chat_type: "group", sender_id: "ou_me", message_type: "text", content, mentions: [], root_id: "om_thread",
  });
  await executor.perform(planCommand(model, typed("om_retry", "/codex myapp 修 bug"), "ou_me", catalog));
  model.live.set("devbox/t50", { status: { state: "working", app: "codex", msg: "", kind: null }, statusMs: 9, where: null, name: null });
  const next = planThreadMessage(model, typed("om_more", "先看日志"), "ou_me");
  assert.equal(next.type, "run");
  assert.equal(next.address, "devbox/t50");
  await executor.perform(next);
  assert.deepEqual(calls.find((c) => c[0] === "send"), ["send", "devbox/t50", "先看日志", false]);
});

test("a local spawn says 本机", async () => {
  const { executor, calls, herdr } = setup();
  herdr.terminal = "t50";
  await executor.perform(spawn({ agent: "pi", argv: ["pi"], project: "herdr", machine: null, folder: "~/.config/herdr-app" }));
  assert.equal(calls[1][2], "已在本机 ~/.config/herdr-app 启动 pi（t50），之后的提醒会发在这个话题里。");
});

// Runs `body` as a bridge started with a machine name (start.sh --name).
async function asMachine(name, body) {
  const before = process.env.FEISHU_BRIDGE_MACHINE;
  process.env.FEISHU_BRIDGE_MACHINE = name;
  try {
    return await body();
  } finally {
    if (before === undefined) delete process.env.FEISHU_BRIDGE_MACHINE;
    else process.env.FEISHU_BRIDGE_MACHINE = before;
  }
}

test("a named bridge confirms a start on its own machine with the place and address the other computer uses", () => asMachine("sgbox", async () => {
  const { executor, calls, herdr } = setup();
  herdr.terminal = "t50";
  await executor.perform(spawn({ agent: "pi", argv: ["pi"], project: "herdr", machine: null, folder: "~/code/herdr" }));
  assert.equal(calls[1][2], "已在 sgbox:~/code/herdr 启动 pi（sgbox/t50），之后的提醒会发在这个话题里。");
}));

test("a named bridge confirms words sent to its own terminal with the address the other computer uses", () => asMachine("sgbox", async () => {
  const { executor, calls, lark, model } = setup();
  model.persisted.terminals.t9 = { root_message_id: "om_local", title: "herdr", notified_status_ms: null, latest_card: null, ended: false };
  lark.react = async () => { throw new Error("network: timeout"); };
  await executor.perform({ type: "run", address: "t9", replyTo: "om_msg", cmd: { kind: "send", text: "继续", force: false } });
  assert.deepEqual(calls, [["send", "t9", "继续", false], ["replyText", "om_msg", "已发送到 sgbox/t9"]]);
}));

test("a spawn in the default project says so", async () => {
  const { executor, calls } = setup();
  await executor.perform(spawn({ defaulted: true }));
  assert.equal(calls[1][2], "已在默认项目 myapp（devbox:~/code/myapp）启动 codex（devbox/t50），之后的提醒会发在这个话题里。");
  const local = setup();
  local.herdr.terminal = "t50";
  await local.executor.perform(spawn({ defaulted: true, agent: "pi", argv: ["pi"], project: "herdr", machine: null, folder: "~/.config/herdr-app" }));
  assert.equal(local.calls[1][2], "已在默认项目 herdr（本机 ~/.config/herdr-app）启动 pi（t50），之后的提醒会发在这个话题里。");
});

test("a spawn from a private chat opens its topic in the group and says where", async () => {
  const { executor, model, calls } = setup();
  await executor.perform(spawn({ p2p: true }));
  assert.deepEqual(calls, [
    ["openAgentSpace", { name: "myapp · codex", folder: "~/code/myapp", machine: "devbox", argv: ["codex", "--no-daemon"], task: "修 bug" }],
    ["sendCard", "oc_chat", "blue", "hb-root-oc_chat-devbox_t50"],
    ["replyText", "om_cmd", "已在 devbox:~/code/myapp 启动 codex（devbox/t50），提醒会发在群里的「修 bug」话题。"],
  ]);
  assert.equal(model.persisted.terminals["devbox/t50"].root_message_id, "om_root1");
  assert.equal(model.persisted.terminals["devbox/t50"].root_card, true);
});

test("a private-chat spawn still confirms when the group topic cannot be opened yet", async () => {
  const { executor, model, calls, lark, logs } = setup();
  lark.sendCard = async () => { throw new Error("rate limited"); };
  await executor.perform(spawn({ p2p: true }));
  assert.equal(model.persisted.terminals["devbox/t50"].root_message_id, null);
  assert.deepEqual(calls.at(-1), ["replyText", "om_cmd", "已在 devbox:~/code/myapp 启动 codex（devbox/t50），提醒会发在群里的「修 bug」话题。"]);
  assert.match(logs.join("\n"), /topic for devbox\/t50 not opened yet: rate limited/);
});

test("a failed spawn is reported and opens no topic", async () => {
  const { executor, model, calls, herdr } = setup();
  herdr.openAgentSpace = async () => { throw new Error("no window"); };
  await executor.perform(spawn());
  assert.deepEqual(calls, [["replyText", "om_cmd", "启动 codex 失败：no window"]]);
  assert.equal(model.persisted.terminals["devbox/t50"], undefined);
});

const restart = (extra = {}) => ({ type: "restart", address: "devbox/t1s", replyTo: "om_msg", agent: "agy", extra: "重新看一下", ...extra });
const LAUNCH = { project: "myapp", agent: "agy", machine: "devbox", folder: "~/myapp", prompt: "看一下这个问题" };
const OLD_CARD = { message_id: "om_old", state: "error", msg: "崩了", status_ms: 5, resolved: false };

test("restart opens a new agent with the original task plus the new words and hands it the topic", async () => {
  const { executor, model, calls } = setup({ root_message_id: "om_root", launch: LAUNCH, latest_card: OLD_CARD });
  await executor.perform(restart());
  assert.deepEqual(calls, [
    ["openAgentSpace", {
      name: "myapp · agy", folder: "~/myapp", machine: "devbox",
      argv: ["agy", "--dangerously-skip-permissions", "--prompt-interactive", "看一下这个问题\n\n重新看一下"], task: null,
    }],
    ["patchCard", "om_old", "已换成 devbox/t50"],
    ["replyText", "om_msg", "已在 devbox:~/myapp 重新启动 agy（devbox/t50），之后的提醒接着发在这个话题里。"],
  ]);
  assert.equal(model.persisted.terminals["devbox/t1s"], undefined);
  assert.deepEqual(model.persisted.terminals["devbox/t50"], {
    root_message_id: "om_root", root_card: false, title: "myapp / fix", detail: "agy · myapp", app: "agy",
    notified_status_ms: null, latest_card: null, ended: false,
    launch: { ...LAUNCH, agent: "agy" },
  });
});

test("restart without new words reuses the original task, and keeps it for the next restart", async () => {
  const { executor, model, calls } = setup({ root_message_id: "om_root", launch: { ...LAUNCH, agent: "codex" } });
  await executor.perform(restart({ extra: "" }));
  assert.deepEqual(calls[0][1].argv, ["agy", "--dangerously-skip-permissions", "--prompt-interactive", "看一下这个问题"]);
  assert.equal(model.persisted.terminals["devbox/t50"].launch.prompt, "看一下这个问题");
});

test("a topic with no saved launch restarts in the terminal's own folder", async () => {
  const { executor, model, calls } = setup({ root_message_id: "om_root" });
  await executor.perform(restart({ agent: "codex" }));
  assert.deepEqual(calls.slice(0, 2), [
    ["cwd", "devbox/t1s"],
    ["openAgentSpace", { name: "myapp / fix · codex", folder: "/home/me/myapp", machine: "devbox", argv: ["codex", "--no-daemon"], task: "重新看一下" }],
  ]);
  assert.equal(calls.at(-1)[2], "已在 devbox:/home/me/myapp 重新启动 codex（devbox/t50），之后的提醒接着发在这个话题里。");
  assert.deepEqual(model.persisted.terminals["devbox/t50"].launch, { project: null, agent: "codex", machine: "devbox", folder: "/home/me/myapp", prompt: "重新看一下" });
});

test("a local topic restarts on this computer", async () => {
  const { executor, model, calls, herdr } = setup();
  model.persisted.terminals.t9 = { root_message_id: "om_local", title: "herdr", notified_status_ms: null, latest_card: null, ended: false };
  herdr.terminal = "t50";
  await executor.perform(restart({ address: "t9", agent: "pi" }));
  assert.deepEqual(calls[1], ["openAgentSpace", { name: "herdr · pi", folder: "/home/me/myapp", machine: null, argv: ["pi"], task: "重新看一下" }]);
  assert.equal(calls.at(-1)[2], "已在本机 /home/me/myapp 重新启动 pi（t50），之后的提醒接着发在这个话题里。");
});

test("restart refuses when there is no task or no folder, and leaves the topic alone", async () => {
  const noTask = setup({ root_message_id: "om_root" });
  await noTask.executor.perform(restart({ extra: "" }));
  assert.deepEqual(noTask.calls, [["replyText", "om_msg", "这个话题没有记下原来的任务，请在命令后面写上任务，比如 /agy 接着排查。"]]);
  const noFolder = setup({ root_message_id: "om_root" });
  noFolder.hc.cwd = async () => { throw new Error("not_found: no terminal devbox/t1s"); };
  await noFolder.executor.perform(restart());
  assert.deepEqual(noFolder.calls, [["replyText", "om_msg", "找不到 devbox/t1s 原来的目录（not_found: no terminal devbox/t1s），请在群里或私聊里新发一条命令。"]]);
  assert.ok(noFolder.model.persisted.terminals["devbox/t1s"]);
});

test("a failed restart is reported and the topic stays with the old terminal", async () => {
  const { executor, model, calls, herdr } = setup({ root_message_id: "om_root", launch: LAUNCH });
  herdr.openAgentSpace = async () => { throw new Error("no window"); };
  await executor.perform(restart());
  assert.deepEqual(calls, [["replyText", "om_msg", "重新启动 agy 失败：no window"]]);
  assert.ok(model.persisted.terminals["devbox/t1s"]);
  assert.equal(model.persisted.terminals["devbox/t50"], undefined);
});

// The window did not answer in time, but Herdr may still open the space.
const lateError = (argv, folder) =>
  Object.assign(new Error("the window did not answer"), { late: { machine: "devbox", folder, argv } });
// The `created` event of the terminal Herdr opened late.
const appeared = (address, argv, cwd) => ({ kind: "meta", address, seq: null, where: null, name: null, cwd, fgCwd: null, argv, createdMs: NOW + 500 });

test("a spawn whose window answers too late says so, opens no topic, and waits for the agent", async () => {
  const { executor, model, calls, herdr } = setup();
  herdr.openAgentSpace = async () => { throw lateError(["codex", "--no-daemon", "修 bug"], "/home/me/code/myapp"); };
  await executor.perform(spawn());
  assert.deepEqual(calls, [["replyText", "om_cmd", "启动 codex 时 Herdr 窗口没有及时应答（the window did not answer），它可能还在打开；开出来后会在这里回复。"]]);
  assert.equal(model.persisted.terminals["devbox/t50"], undefined);
  assert.deepEqual(model.launches, [{
    kind: "spawn", action: spawn(), machine: "devbox", folder: "/home/me/code/myapp",
    argv: ["codex", "--no-daemon", "修 bug"], sinceMs: NOW, untilMs: NOW + LATE_LAUNCH_MS,
  }]);
});

test("the late spawn's agent, once it appears, gets the command's topic and is confirmed", async () => {
  const { executor, model, calls, herdr } = setup();
  herdr.openAgentSpace = async () => { throw lateError(["codex", "--no-daemon", "修 bug"], "/home/me/code/myapp"); };
  await executor.perform(spawn());
  calls.length = 0;
  for (const action of applyEvent(model, appeared("devbox/t2p", ["sh", "-c", "…", "sh", "codex", "--no-daemon", "修 bug"], "/home/me/code/myapp"), NOW + 1000)) {
    await executor.perform(action);
  }
  assert.deepEqual(calls, [["replyText", "om_cmd", "已在 devbox:~/code/myapp 启动 codex（devbox/t2p），之后的提醒会发在这个话题里。"]]);
  assert.deepEqual(model.persisted.terminals["devbox/t2p"], {
    root_message_id: "om_cmd", root_card: false, title: "修 bug", detail: "codex · myapp", app: "codex",
    notified_status_ms: null, latest_card: null, ended: false,
    launch: { project: "myapp", agent: "codex", machine: "devbox", folder: "~/code/myapp", prompt: "修 bug" },
  });
  assert.deepEqual(model.launches, []);
});

test("a late spawn adopted from a snapshot while blocked is reminded once, in the command's topic", async () => {
  const { executor, model, calls, herdr } = setup();
  herdr.openAgentSpace = async () => { throw lateError(["codex", "--no-daemon", "修 bug"], "/home/me/code/myapp"); };
  await executor.perform(spawn());
  calls.length = 0;
  const t = {
    address: "devbox/t2p", live: true, status: blocked, statusMs: 7, where: null, name: null, cwd: "/home/me/code/myapp", fgCwd: null,
    argv: ["sh", "-c", "…", "sh", "codex", "--no-daemon", "修 bug"], createdMs: NOW + 500,
  };
  const snapshot = (seq) => ({ kind: "snapshot", seq, terminals: [t, { address: "devbox/t1s", live: true, status: null, statusMs: null }] });
  for (const action of applyEvent(model, snapshot(1), NOW + 1000)) await executor.perform(action);
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [["replyText", "om_cmd"], ["readText", "devbox/t2p"], ["replyCard", "om_cmd"]]);
  assert.equal(model.persisted.terminals["devbox/t2p"].notified_status_ms, 7);
  assert.deepEqual(applyEvent(model, snapshot(2), NOW + 2000).filter((a) => a.type === "notify"), []);
});

test("a late restart keeps the old topic until its agent appears, then hands it over", async () => {
  const latest_card = { message_id: "om_old", state: "error", msg: "崩了", status_ms: 5, resolved: false };
  const { executor, model, calls, herdr } = setup({ root_message_id: "om_root", launch: LAUNCH, latest_card });
  const argv = ["agy", "--dangerously-skip-permissions", "--prompt-interactive", "看一下这个问题\n\n重新看一下"];
  herdr.openAgentSpace = async () => { throw lateError(argv, "/home/me/myapp"); };
  await executor.perform(restart());
  assert.deepEqual(calls, [["replyText", "om_msg", "重新启动 agy 时 Herdr 窗口没有及时应答（the window did not answer），它可能还在打开；开出来后会在这里回复。"]]);
  assert.ok(model.persisted.terminals["devbox/t1s"]);
  calls.length = 0;
  for (const action of applyEvent(model, appeared("devbox/t50", ["sh", "-c", "…", "sh", ...argv], "/home/me/myapp"), NOW + 1000)) {
    await executor.perform(action);
  }
  assert.deepEqual(calls, [
    ["patchCard", "om_old", "已换成 devbox/t50"],
    ["replyText", "om_msg", "已在 devbox:~/myapp 重新启动 agy（devbox/t50），之后的提醒接着发在这个话题里。"],
  ]);
  assert.equal(model.persisted.terminals["devbox/t1s"], undefined);
  assert.deepEqual(model.persisted.terminals["devbox/t50"], {
    root_message_id: "om_root", root_card: false, title: "myapp / fix", detail: "agy · myapp", app: "agy",
    notified_status_ms: null, latest_card: null, ended: false,
    launch: { ...LAUNCH, agent: "agy" },
  });
});

test("a done card carries the agent's whole answer from the terminal; a blocked card does not", async () => {
  const { executor, lark, hc } = setup();
  const cards = [];
  lark.replyCard = async (messageId, card) => { cards.push(card); return `om_c${cards.length}`; };
  hc.text = ["> 任务", "  结论：配置还没发布到 stg 集群", "  下一步：要发布吗？", "─".repeat(80), "> input", "─".repeat(80)].join("\n");
  const panelOf = (card) => card.body.elements.find((e) => e.tag === "collapsible_panel");
  await executor.perform({ type: "notify", address: "devbox/t1s", status: { state: "done", app: "agy", msg: "结论：**配置还没发布到 stg 集群**", kind: null }, statusMs: 6 });
  assert.equal(panelOf(cards[0]).header.title.content, "回复全文");
  assert.match(panelOf(cards[0]).elements[0].content, /结论：配置还没发布到 stg 集群\n下一步：要发布吗？\n```$/);
  await executor.perform({ type: "notify", address: "devbox/t1s", status: { state: "blocked", app: "agy", msg: "结论：配置还没发布到 stg 集群", kind: "question" }, statusMs: 7 });
  assert.equal(panelOf(cards[1]).header.title.content, "屏幕最后几行");
});

test("a pi done card carries pi's last answer from its session file, as markdown", async () => {
  const { executor, lark, hc, calls } = setup();
  const cards = [];
  lark.replyCard = async (messageId, card) => { cards.push(card); return `om_c${cards.length}`; };
  const at = Date.parse("2026-12-10T12:41:22.951Z");
  const answer = JSON.stringify({ type: "message", timestamp: "2026-12-10T12:41:22.946Z", message: { role: "assistant", content: [{ type: "text", text: "已更新：\n\n### 1. 文档" }] } });
  hc.get = async (address) => { calls.push(["get", address]); return { cwd: "/data/home/me", foreground: { cwd: "/data/home/me" } }; };
  hc.exec = async (machine) => { calls.push(["exec", machine]); return `\x1ea.jsonl\n${answer}\n`; };
  const panelOf = (card) => card.body.elements.find((e) => e.tag === "collapsible_panel");
  await executor.perform({ type: "notify", address: "devbox/t1s", status: { state: "done", app: "pi" }, statusMs: at });
  assert.deepEqual(panelOf(cards[0]).elements[0].content, "已更新：\n\n### 1. 文档");
  assert.deepEqual(calls.filter((c) => c[0] === "get" || c[0] === "exec"), [["get", "devbox/t1s"], ["exec", "devbox"]]);

  // when the session file cannot be read, the card falls back to the screen
  hc.exec = async () => { throw new Error("exec: no machine"); };
  await executor.perform({ type: "notify", address: "devbox/t1s", status: { state: "done", app: "pi" }, statusMs: at + 1 });
  assert.equal(panelOf(cards[1]).header.title.content, "屏幕最后几行");
});

test("the first reminder opens the topic with a card of its own; retitle updates that card", async () => {
  const { executor, model, calls, lark } = setup({ title: "myapp / 2 · pi", detail: null });
  const roots = [];
  lark.sendCard = async (chatId, card) => { roots.push(card); return "om_root1"; };
  await executor.perform({ type: "notify", address: "devbox/t1s", status: { state: "blocked", app: "pi", msg: "继续吗？", kind: "question" }, statusMs: 6 });
  assert.equal(roots[0].header.title.content, "myapp / 2 · pi");
  assert.equal(roots[0].header.subtitle.content, "devbox/t1s");
  assert.equal(model.persisted.terminals["devbox/t1s"].root_card, true);
  model.persisted.terminals["devbox/t1s"].title = "修复登录";
  model.persisted.terminals["devbox/t1s"].detail = "pi · myapp / 2";
  calls.length = 0;
  await executor.perform({ type: "retitle", address: "devbox/t1s" });
  assert.deepEqual(calls, [["patchCard", "om_root1", "修复登录"]]);
});

test("retitle leaves alone a topic whose first message is someone's command", async () => {
  const { executor, calls, store } = setup({ root_message_id: "om_cmd", root_card: false, launch: LAUNCH });
  await executor.perform({ type: "retitle", address: "devbox/t1s" });
  const legacy = setup({ root_message_id: "om_cmd", launch: LAUNCH }); // before root_card was recorded
  await legacy.executor.perform({ type: "retitle", address: "devbox/t1s" });
  assert.deepEqual([...calls, ...legacy.calls], []);
  assert.ok(store.saves >= 1);
});

test("restart moves the topic card of a reminder-opened topic to the new address", async () => {
  const { executor, model, calls } = setup({ root_message_id: "om_root", root_card: true, title: "修复登录", detail: "pi · myapp / 2", latest_card: { ...OLD_CARD, resolved: false } });
  await executor.perform(restart({ agent: "codex", extra: "接着修" }));
  assert.deepEqual(calls.filter((c) => c[0] === "patchCard"), [["patchCard", "om_old", "已换成 devbox/t50"], ["patchCard", "om_root", "修复登录"]]);
  const fresh = model.persisted.terminals["devbox/t50"];
  assert.deepEqual([fresh.title, fresh.detail, fresh.root_card], ["修复登录", "codex", true]);
});

test("codex and agy done cards carry the answer from their own session records", async () => {
  const { executor, lark, hc, calls } = setup();
  const cards = [];
  lark.replyCard = async (messageId, card) => { cards.push(card); return `om_c${cards.length}`; };
  const at = Date.parse("2026-12-08T19:08:13.816Z");
  const done = JSON.stringify({ timestamp: "2026-12-08T19:08:13.811Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "codex 的回复" } });
  hc.get = async () => ({ cwd: "/w/app", labels: { "herdr.agy_conversation": "0f1e2d3c-4b5a-4968-8778-a6b5c4d3e2f1" } });
  hc.exec = async (machine, argv) => {
    calls.push(["exec", machine, argv[0]]);
    return argv[0] === "sh" ? `\x1e./rollout-a.jsonl\n${done}\n` : "{}";
  };
  const panelOf = (card) => card.body.elements.find((e) => e.tag === "collapsible_panel");
  await executor.perform({ type: "notify", address: "devbox/t1s", status: { state: "done", app: "codex" }, statusMs: at });
  assert.equal(panelOf(cards[0]).elements[0].content, "codex 的回复");
  // agy's record has nothing usable here, so its card falls back to the terminal
  hc.text = ["  结论：配置还没发布到测试集群", "─".repeat(80), "> input", "─".repeat(80)].join("\n");
  await executor.perform({ type: "notify", address: "devbox/t1s", status: { state: "done", app: "antigravity", msg: "结论：配置还没发布到测试集群" }, statusMs: at + 1 });
  assert.match(panelOf(cards[1]).elements[0].content, /^```text\n结论：配置还没发布到测试集群\n```$/);
  assert.deepEqual(calls.filter((c) => c[0] === "exec"), [["exec", "devbox", "sh"], ["exec", "devbox", "python3"]]);
});

// A topic policy.mjs has just dropped from the state because its machine's own bridge took over.
const handedTopic = (extra = {}) => ({
  root_message_id: "om_root", title: "myapp / fix", detail: null, app: "claude", notified_status_ms: 5, ended: false,
  latest_card: { message_id: "om_card", state: "blocked", msg: "继续吗？", status_ms: 5, resolved: false }, ...extra,
});

test("a handover takes the buttons off the topic's latest card, says on both cards who has it now, and posts nothing", async () => {
  const { executor, calls, lark } = setup();
  const patched = [];
  lark.patchCard = async (messageId, card) => { patched.push([messageId, card]); };
  await executor.perform({ type: "handover", address: "box/t1", machine: "box", topic: handedTopic() });
  assert.deepEqual(patched.map(([id]) => id), ["om_card", "om_root"]);
  const [[, last], [, first]] = patched;
  assert.equal(last.header.text_tag_list[0].text.content, "已由 box 上的桥接管");
  assert.equal(JSON.stringify(last).includes('"tag":"button"'), false);
  assert.match(first.body.elements[0].content, /^\*\*已由 box 上的桥接管\*\*/);
  assert.equal(JSON.stringify(first).includes("重新开一个 agent"), false);
  assert.deepEqual(calls, []);
});

test("a handover leaves a topic's first message alone when it is the command that started the agent", async () => {
  const { executor, calls } = setup();
  await executor.perform({ type: "handover", address: "box/t1", machine: "box", topic: handedTopic({ root_card: false }) });
  assert.deepEqual(calls, [["patchCard", "om_card", "已由 box 上的桥接管"]]);
});

test("a handover does not touch a latest card that was already collapsed", async () => {
  const { executor, calls } = setup();
  const topic = handedTopic({ latest_card: { message_id: "om_card", state: "done", msg: "好了", status_ms: 5, resolved: true, label: "已查看" } });
  await executor.perform({ type: "handover", address: "box/t1", machine: "box", topic });
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [["patchCard", "om_root"]]);
});

test("an agent started on a machine with its own bridge is confirmed with where its reminders go, and gets no topic here", async () => {
  const { executor, model, calls } = setup();
  model.bridges.add("devbox/t9");
  await executor.perform(spawn());
  assert.equal(calls.at(-1)[2], "已在 devbox:~/code/myapp 启动 codex（devbox/t50）。devbox 上有自己的桥，它的提醒会发在那边的群里。");
  assert.equal("devbox/t50" in model.persisted.terminals, false);
});

test("a private-chat start on a machine with its own bridge opens no topic in this bridge's group", async () => {
  const { executor, model, calls } = setup();
  model.bridges.add("devbox/t9");
  await executor.perform(spawn({ p2p: true }));
  assert.deepEqual(calls.filter((c) => c[0] === "sendCard"), []);
  assert.match(calls.at(-1)[2], /devbox 上有自己的桥/);
});

test("a restart on a machine with its own bridge starts the agent, leaves the old topic as it was, and says where its reminders go", async () => {
  const { executor, model, calls } = setup({ root_message_id: "om_root", launch: LAUNCH, latest_card: { ...OLD_CARD, resolved: true }, ended: true });
  model.bridges.add("devbox/t9");
  await executor.perform(restart());
  assert.equal(calls.at(-1)[2], "已在 devbox:~/myapp 重新启动 agy（devbox/t50）。devbox 上有自己的桥，它的提醒会发在那边的群里。");
  assert.equal("devbox/t50" in model.persisted.terminals, false);
  assert.equal(model.persisted.terminals["devbox/t1s"].root_message_id, "om_root");
  assert.deepEqual(calls.filter((c) => c[0] === "patchCard"), []);
});

test("a machine is taken back only after a wait: then its blocked agents are reminded of", async () => {
  const { executor, model, calls, scheduled } = setup();
  model.live.set("box/t1", { status: blocked, statusMs: 7, where: null, name: null, cwd: null, fgCwd: null });
  await executor.perform({ type: "takeback", machine: "box" });
  assert.deepEqual(calls, []);
  assert.equal(scheduled.length, 1);
  assert.ok(scheduled[0].ms >= 10_000);
  await scheduled[0].task();
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [["readText", "box/t1"], ["sendCard", "oc_chat"], ["replyCard", "om_root1"]]);
});

test("a machine whose bridge is back before the wait is over is not taken back", async () => {
  const { executor, model, calls, scheduled } = setup();
  model.live.set("box/t1", { status: blocked, statusMs: 7, where: null, name: null, cwd: null, fgCwd: null });
  await executor.perform({ type: "takeback", machine: "box" });
  model.bridges.add("box/t10");
  await scheduled[0].task();
  assert.deepEqual(calls, []);
});

test("a handover of a topic that has its own first card but no reminder yet says on that card who has it now", async () => {
  const { executor, lark } = setup();
  const patched = [];
  lark.patchCard = async (messageId, card) => { patched.push([messageId, card]); };
  await executor.perform({ type: "handover", address: "box/t1", machine: "box", topic: handedTopic({ latest_card: null, root_card: true }) });
  assert.deepEqual(patched.map(([id]) => id), ["om_root"]);
  assert.match(patched[0][1].body.elements[0].content, /^\*\*已由 box 上的桥接管\*\*/);
});
