import test from "node:test";
import assert from "node:assert/strict";
import { MAX_HANDLED, planCardAction, planThreadMessage, stripMentions, RESTART_HINT } from "../lib/actions.mjs";
import { createModel } from "../lib/policy.mjs";

const OWNER = "ou_me";

function setup({ state = "blocked", resolved = false, ended = false, live = true, kind = null, bare = false, latest = true } = {}) {
  const m = createModel({
    version: 1,
    chat_id: "oc_chat",
    terminals: {
      "devbox/t1s": {
        root_message_id: "om_root",
        title: "myapp / fix",
        notified_status_ms: 5,
        latest_card: latest ? { message_id: "om_card", state, msg: "q", status_ms: 5, resolved } : null,
        ended,
      },
    },
    handled_message_ids: [],
  });
  if (live) m.live.set("devbox/t1s", { status: bare ? null : { state, app: "claude", msg: "q", kind }, statusMs: 5, where: null, name: null });
  return m;
}
const click = (extra = {}) => ({ event_id: "ev1", operator_id: OWNER, message_id: "om_card", chat_id: "oc_chat", action_tag: "button", action_value: "", form_value: "", ...extra });
const keyClick = (key, extra = {}) => click({ action_value: JSON.stringify({ op: "key", key }), ...extra });
const enterClick = (key, extra = {}) => click({ action_value: JSON.stringify({ op: "key", key, enter: true }), ...extra });
const formClick = (text, extra = {}) => click({ action_name: "reply_submit", form_value: JSON.stringify({ reply: text }), ...extra });
const message = (extra = {}) => ({ message_id: "om_msg", chat_id: "oc_chat", sender_id: OWNER, message_type: "text", content: "继续", mentions: [], root_id: "om_root", ...extra });

test("clicks from anyone else are ignored", () => {
  assert.deepEqual(planCardAction(setup(), keyClick("y", { operator_id: "ou_other" }), OWNER), { type: "ignore" });
  assert.deepEqual(planCardAction(setup(), null, OWNER), { type: "ignore" });
});

test("a key button becomes hc keys", () => {
  const m = setup();
  assert.deepEqual(planCardAction(m, keyClick("y"), OWNER), {
    type: "run", address: "devbox/t1s", replyTo: "om_card", cmd: { kind: "keys", keys: ["y"] },
  });
  assert.deepEqual(m.persisted.handled_message_ids, ["ev1"]);
});

test("the same event id is handled once", () => {
  const m = setup();
  planCardAction(m, keyClick("y"), OWNER);
  assert.deepEqual(planCardAction(m, keyClick("y"), OWNER), { type: "ignore" });
});

test("y and n buttons that carry enter also press Enter", () => {
  assert.deepEqual(planCardAction(setup({ kind: "question" }), enterClick("y"), OWNER).cmd, { kind: "keys", keys: ["y", "enter"] });
  assert.deepEqual(planCardAction(setup({ kind: "question" }), enterClick("n"), OWNER).cmd, { kind: "keys", keys: ["n", "enter"] });
});

test("enter is never added on a permission prompt or to other keys", () => {
  assert.deepEqual(planCardAction(setup({ kind: "permission" }), enterClick("y"), OWNER).cmd, { kind: "keys", keys: ["y"] });
  assert.deepEqual(planCardAction(setup({ kind: "question" }), enterClick("1"), OWNER).cmd, { kind: "keys", keys: ["1"] });
  assert.deepEqual(planCardAction(setup({ kind: "question" }), click({ action_value: JSON.stringify({ op: "key", key: "y", enter: "yes" }) }), OWNER).cmd, { kind: "keys", keys: ["y"] });
});

test("unknown keys are ignored", () => {
  assert.deepEqual(planCardAction(setup(), keyClick("rm -rf"), OWNER), { type: "ignore" });
  assert.deepEqual(planCardAction(setup(), click({ action_value: "not json" }), OWNER), { type: "ignore" });
});

test("a form reply becomes hc send, forced only while blocked", () => {
  assert.deepEqual(planCardAction(setup(), formClick("  换个方案  "), OWNER), {
    type: "run", address: "devbox/t1s", replyTo: "om_card", cmd: { kind: "send", text: "换个方案", force: true },
  });
  assert.equal(planCardAction(setup({ state: "done" }), formClick("继续"), OWNER).cmd.force, false);
  assert.deepEqual(planCardAction(setup(), formClick("   "), OWNER), { type: "ignore" });
});

test("old, handled or dead cards are rejected with a reason", () => {
  assert.deepEqual(planCardAction(setup(), keyClick("y", { message_id: "om_old" }), OWNER), {
    type: "reject", replyTo: "om_old", reason: "这张卡片已过期，请用这个话题里最新的一张。",
  });
  assert.equal(planCardAction(setup({ resolved: true }), keyClick("y"), OWNER).reason, "这个提醒已经处理过了。");
  assert.equal(planCardAction(setup({ live: false }), keyClick("y"), OWNER).reason, "devbox/t1s 已结束。");
  assert.equal(planCardAction(setup({ ended: true }), keyClick("y"), OWNER).reason, "devbox/t1s 已结束。");
});

test("a topic message from the owner becomes hc send", () => {
  const m = setup();
  assert.deepEqual(planThreadMessage(m, message(), OWNER), {
    type: "run", address: "devbox/t1s", replyTo: "om_msg", cmd: { kind: "send", text: "继续", force: true },
  });
  assert.deepEqual(m.persisted.handled_message_ids, ["om_msg"]);
  assert.deepEqual(planThreadMessage(m, message(), OWNER), { type: "ignore" });
});

test("topic messages outside the bridge's topics are ignored", () => {
  assert.deepEqual(planThreadMessage(setup(), message({ chat_id: "oc_other" }), OWNER), { type: "ignore" });
  assert.deepEqual(planThreadMessage(setup(), message({ sender_id: "ou_other" }), OWNER), { type: "ignore" });
  assert.deepEqual(planThreadMessage(setup(), message({ root_id: "" }), OWNER), { type: "ignore" });
  assert.deepEqual(planThreadMessage(setup(), message({ root_id: "om_unknown" }), OWNER), { type: "ignore" });
  assert.deepEqual(planThreadMessage(setup(), null, OWNER), { type: "ignore" });
});

test("non-text and dead-terminal messages are rejected", () => {
  assert.equal(planThreadMessage(setup(), message({ message_type: "image" }), OWNER).reason, "只支持文字消息。");
  assert.equal(planThreadMessage(setup({ live: false }), message(), OWNER).reason, `devbox/t1s 已结束。\n${RESTART_HINT}`);
});

test("mentions of the bot are stripped", () => {
  assert.equal(stripMentions("@Herdr Bot 继续吧", [{ name: "Herdr Bot" }]), "继续吧");
  assert.equal(stripMentions("继续", undefined), "继续");
  const m = setup();
  assert.equal(planThreadMessage(m, message({ content: "@Herdr Bot y", mentions: [{ name: "Herdr Bot" }] }), OWNER).cmd.text, "y");
});

test("the handled list keeps only the newest ids", () => {
  const m = setup();
  for (let i = 0; i < MAX_HANDLED + 5; i++) planCardAction(m, keyClick("y", { event_id: `ev${i}` }), OWNER);
  assert.equal(m.persisted.handled_message_ids.length, MAX_HANDLED);
  assert.equal(m.persisted.handled_message_ids[0], "ev5");
});

test("C1: text never answers a permission prompt, keys still work", () => {
  const reason = "这是授权请求，请用卡片上的按钮回答。";
  assert.deepEqual(planCardAction(setup({ kind: "permission" }), formClick("n"), OWNER), { type: "reject", replyTo: "om_card", reason });
  assert.deepEqual(planThreadMessage(setup({ kind: "permission" }), message({ content: "n" }), OWNER), { type: "reject", replyTo: "om_msg", reason });
  assert.deepEqual(planCardAction(setup({ kind: "permission" }), keyClick("y"), OWNER).cmd, { kind: "keys", keys: ["y"] });
});

test("I2: clicks from another chat are ignored and not remembered", () => {
  const m = setup();
  assert.deepEqual(planCardAction(m, keyClick("y", { chat_id: "oc_other" }), OWNER), { type: "ignore" });
  assert.deepEqual(m.persisted.handled_message_ids, []);
});

test("I3: nothing is typed into a bare shell", () => {
  const reason = "devbox/t1s 现在没有 agent 在运行。";
  assert.deepEqual(planCardAction(setup({ bare: true }), keyClick("y"), OWNER), { type: "reject", replyTo: "om_card", reason });
  assert.deepEqual(planThreadMessage(setup({ bare: true }), message(), OWNER), { type: "reject", replyTo: "om_msg", reason: `${reason}\n${RESTART_HINT}` });
});

test("the restart hint names the four agents", () => {
  assert.match(RESTART_HINT, /\/codex、\/claude、\/pi 或 \/agy/);
});

test("M3: a click without message_id is ignored even if a topic has no latest card", () => {
  const m = setup({ latest: false });
  assert.deepEqual(planCardAction(m, keyClick("y", { message_id: undefined }), OWNER), { type: "ignore" });
});

test("M6: rich-text (post) topic messages are accepted", () => {
  assert.equal(planThreadMessage(setup(), message({ message_type: "post", content: "继续吧" }), OWNER).cmd.text, "继续吧");
});
