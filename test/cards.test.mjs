// test/cards.test.mjs
import test from "node:test";
import { MAX_REPLY_BYTES } from "../lib/reply.mjs";
import assert from "node:assert/strict";
import {
  ENTER_KEYS, KEY_BUTTONS, REPLY_INPUT, collapsedCard, escapeMd, folderLabel, keysLabel, oneLine, rootCard, screenBlock,
  statusCard, timeLabel,
} from "../lib/cards.mjs";

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) node.forEach((n) => findAll(n, pred, out));
  else if (node && typeof node === "object") {
    if (pred(node)) out.push(node);
    Object.values(node).forEach((v) => findAll(v, pred, out));
  }
  return out;
}
const byTag = (tag) => (n) => n.tag === tag;
const blocked = { state: "blocked", app: "claude", msg: "要继续吗？", kind: "question" };

test("escapeMd turns markdown characters into entities", () => {
  assert.equal(escapeMd("a*b_<c>[d](e)#`|~&\\"), "a&#42;b&#95;&#60;c&#62;&#91;d&#93;&#40;e&#41;&#35;&#96;&#124;&#126;&#38;&#92;");
  assert.equal(escapeMd(null), "");
});

test("screenBlock wraps text in a code block and defuses fences", () => {
  assert.equal(screenBlock("x\n```y"), "```text\nx\nʼʼʼy\n```");
});


test("blocked card: orange, kind tag, open screen, two rows of keys and a reply form", () => {
  const c = statusCard({ address: "devbox/t1s", title: "myapp / fix", status: blocked, screen: "line 1\nline 2" });
  assert.equal(c.schema, "2.0");
  assert.equal(c.header.template, "orange");
  assert.equal(c.header.title.content, "需要你处理");
  assert.equal(c.header.subtitle.content, "myapp / fix");
  assert.equal(c.config.summary.content, "需要你处理 · myapp / fix");
  assert.equal(c.header.text_tag_list[0].text.content, "在提问");
  assert.equal(c.body.elements[0].content, "**要继续吗？**");

  const panel = findAll(c, byTag("collapsible_panel"));
  assert.equal(panel.length, 1);
  assert.equal(panel[0].expanded, true);
  assert.equal(findAll(panel, byTag("markdown"))[0].content, "```text\nline 1\nline 2\n```");

  const keyButtons = findAll(c, (n) => n.tag === "button" && n.behaviors);
  assert.deepEqual(keyButtons.map((b) => b.behaviors[0].value), KEY_BUTTONS.map((b) =>
    ENTER_KEYS.has(b.key) ? { op: "key", key: b.key, enter: true } : { op: "key", key: b.key }));
  assert.deepEqual(keyButtons.map((b) => b.text.content), ["1", "2", "3", "4", "y ⏎", "n ⏎", "↑", "↓", "回车", "Esc"]);
  const rows = findAll(c, byTag("column_set"));
  assert.deepEqual(rows.map((r) => r.columns.map((col) => col.elements[0].text.content)), [
    ["1", "2", "3", "4", "y ⏎", "n ⏎"], ["↑", "↓", "回车", "Esc"],
  ]);

  const form = findAll(c, byTag("form"));
  assert.equal(form.length, 1);
  assert.equal(findAll(form, byTag("input"))[0].name, REPLY_INPUT);
  const submit = findAll(form, byTag("button"))[0];
  assert.equal(submit.form_action_type, "submit");
  assert.equal(submit.behaviors, undefined);
});

test("done card: green, no key buttons, primary send button, closed screen", () => {
  const c = statusCard({ address: "t1d", title: "herdr-app / 2", status: { state: "done", app: "claude", msg: "ok", kind: null }, screen: "x" });
  assert.equal(c.header.template, "green");
  assert.equal(c.header.text_tag_list, undefined);
  assert.equal(findAll(c, byTag("column_set")).length, 0);
  assert.equal(findAll(c, byTag("collapsible_panel"))[0].expanded, false);
  assert.equal(findAll(c, byTag("form")).map((f) => findAll(f, byTag("button"))[0].type)[0], "primary_filled");
});

test("error card is red; an empty screen has no panel; the message is escaped", () => {
  const c = statusCard({ address: "t1", title: "x", status: { state: "error", app: "a", msg: "bad *thing*", kind: null }, screen: "" });
  assert.equal(c.header.template, "red");
  assert.equal(findAll(c, byTag("collapsible_panel")).length, 0);
  assert.equal(c.body.elements[0].content, "**bad &#42;thing&#42;**");
});

test("a card with nothing else to show falls back to the state label", () => {
  const c = statusCard({ address: "t1", title: "x", status: { state: "done", app: "a", msg: "", kind: null }, screen: "" });
  assert.equal(c.body.elements[0].content, "**完成了**");
});

test("collapsed card is grey with a label and no controls", () => {
  const c = collapsedCard({ address: "t1", title: "x", state: "blocked", msg: "q", label: "已继续" });
  assert.equal(c.header.template, "grey");
  assert.equal(c.header.title.content, "需要你处理");
  assert.equal(c.header.subtitle.content, "x");
  assert.equal(c.config.summary.content, "已继续 · x");
  assert.equal(c.header.text_tag_list[0].text.content, "已继续");
  assert.equal(findAll(c, (n) => n.tag === "button" || n.tag === "form" || n.tag === "input").length, 0);
});

test("collapsed card keeps what the reminder said: the answer, or the screen", () => {
  const reply = { text: "## 结论\n改好了", markdown: true };
  const live = statusCard({ title: "x", status: { state: "done", app: "pi", msg: "", kind: null }, screen: "s", reply });
  const folded = collapsedCard({ title: "x", state: "done", msg: "", label: "已继续", reply });
  assert.equal(folded.header.template, "grey");
  assert.equal(folded.header.title.content, "完成了");
  const notControls = (els) => els.filter((e) => e.tag !== "form" && e.tag !== "column_set");
  assert.deepEqual(folded.body.elements, notControls(live.body.elements));
  assert.equal(findAll(folded, byTag("collapsible_panel"))[0].header.title.content, "回复全文");

  const asked = collapsedCard({ title: "x", state: "blocked", msg: "要继续吗？", label: "已继续", screen: "1. 是\n2. 否" });
  const panel = findAll(asked, byTag("collapsible_panel"));
  assert.equal(panel.length, 1);
  assert.equal(panel[0].header.title.content, "屏幕最后几行");
  assert.equal(findAll(asked, (n) => n.tag === "button" || n.tag === "form" || n.tag === "input").length, 0);

  const old = collapsedCard({ title: "x", state: "done", msg: "好了", label: "已结束" });
  assert.deepEqual(old.body.elements, [{ tag: "markdown", content: "**好了**" }]);
});

test("root card without a reminder yet: blue, running, the agent, its place and its address", () => {
  const c = rootCard({ address: "devbox/t21", title: "修复登录页的 bug", detail: "antigravity · myapp / 9" });
  assert.equal(c.header.template, "blue");
  assert.equal(c.header.title.content, "修复登录页的 bug");
  assert.equal(c.header.subtitle.content, "antigravity · myapp / 9 · devbox/t21");
  assert.equal(c.config.summary.content, "运行中 · 修复登录页的 bug");
  assert.equal(c.body.elements[0].content, "**运行中**");
  const local = rootCard({ address: "t7", title: "herdr-app / 2 · pi", detail: null });
  assert.equal(local.header.subtitle.content, "本机 t7");
});

test("root card shows the latest reminder, the task, the folder and the time", () => {
  const c = rootCard({
    address: "sgbox/t2n", title: "ma / 3 · pi", detail: null,
    latest: { state: "blocked", msg: "要运行 **rm** 吗？", status_ms: new Date(2026, 11, 11, 21, 34).getTime(), resolved: false },
    task: "排查登录\n然后修好", folder: "/home/me/code/ma",
  });
  assert.equal(c.header.template, "orange");
  assert.equal(c.config.summary.content, "需要你处理 · ma / 3 · pi");
  assert.equal(c.body.elements[0].content, [
    "**需要你处理** · 要运行 rm 吗？",
    "<font color='grey'>任务</font>　排查登录 然后修好",
    "<font color='grey'>目录</font>　sgbox &#126;/code/ma",
    "<font color='grey'>提醒</font>　12-11 21:34",
  ].join("\n"));
});

test("root card: a done reminder without a message shows the answer's start; resolved and ended ones go back", () => {
  const latest = { state: "done", msg: "", preview: "改好了", status_ms: null, resolved: false };
  const done = rootCard({ address: "t7", title: "x", latest });
  assert.equal(done.header.template, "green");
  assert.equal(done.body.elements[0].content, "**完成了** · 改好了");
  const seen = rootCard({ address: "t7", title: "x", latest: { ...latest, resolved: true, label: "已继续" } });
  assert.equal(seen.header.template, "blue");
  assert.equal(seen.body.elements[0].content, "**已继续** · 上次完成了：改好了");
  const finished = rootCard({ address: "t7", title: "x", latest: { ...latest, state: "blocked", resolved: true, label: "已完成", resolved_state: "done" } });
  assert.equal(finished.header.template, "green");
  const exited = rootCard({ address: "t7", title: "x", latest: { ...latest, resolved: true, label: "agent 已退出", resolved_state: null } });
  assert.equal(exited.header.template, "grey");
  assert.equal(exited.body.elements[0].content, "**agent 已退出** · 上次完成了：改好了");
  const ended = rootCard({ address: "t7", title: "x", latest, ended: true });
  assert.equal(ended.header.template, "grey");
  assert.equal(ended.body.elements[0].content, "**已结束** · 改好了");
});

test("a running topic's card carries no instructions; an ended one says how to start an agent there again", () => {
  const running = rootCard({ address: "t7", title: "x" });
  assert.equal(running.body.elements.length, 1);
  const ended = rootCard({ address: "t7", title: "x", ended: true, task: "修 bug" });
  assert.equal(ended.body.elements.length, 2);
  assert.match(ended.body.elements[1].content, /\/codex、\/claude、\/pi 或 \/agy（后面可加补充说明）/);
  const noTask = rootCard({ address: "t7", title: "x", ended: true });
  assert.match(noTask.body.elements[1].content, /\/codex、\/claude、\/pi 或 \/agy 加上任务/);
  assert.doesNotMatch(ended.body.elements[1].content, /会发到它的终端/);
});

test("root card leaves out a task that is only markdown marks or space", () => {
  const c = rootCard({ address: "t7", title: "x", task: " ** \n `` " });
  assert.equal(c.body.elements[0].content, "**运行中**");
});

test("oneLine, timeLabel and folderLabel", () => {
  assert.equal(oneLine("## 结论\n- **a** `b`\n\nc"), "结论 a b c");
  assert.equal(oneLine("一二三四五", 3), "一二三…");
  assert.equal(timeLabel(new Date(2026, 11, 11, 9, 5).getTime()), "12-11 09:05");
  assert.equal(timeLabel(new Date(2027, 0, 2, 23, 59).getTime()), "01-02 23:59");
  assert.equal(timeLabel(null), null);
  assert.equal(timeLabel(Number.NaN), null);
  assert.equal(folderLabel("t7", "/Users/me/x"), "本机 ~/x");
  assert.equal(folderLabel("box/t7", "/root"), "box ~");
  assert.equal(folderLabel("box/t7", "/srv/app"), "box /srv/app");
  assert.equal(folderLabel("t7", null), null);
});

test("a full screen stays under the 30 KB patch limit", () => {
  const screen = Array.from({ length: 15 }, () => "长".repeat(200)).join("\n");
  const c = statusCard({ address: "devbox/t1s", title: "t".repeat(60), status: { ...blocked, msg: "m".repeat(500) }, screen });
  assert.ok(Buffer.byteLength(JSON.stringify(c)) < 30 * 1024);
});

test("C1: a permission card has no form or input and no primary_filled button", () => {
  const c = statusCard({ address: "t1", title: "x", status: { ...blocked, kind: "permission" }, screen: "" });
  assert.equal(findAll(c, (n) => n.tag === "form" || n.tag === "input").length, 0);
  const buttons = findAll(c, byTag("button"));
  assert.equal(buttons.length, 10);
  assert.ok(buttons.every((b) => b.type === "default"));
  assert.deepEqual(buttons.map((b) => b.text.content), ["1", "2", "3", "4", "y", "n", "↑", "↓", "回车", "Esc"]);
  assert.ok(buttons.every((b) => b.behaviors[0].value.enter === undefined));
});

test("a question card keeps the form, and no key is picked out as the one to press", () => {
  const c = statusCard({ address: "t1", title: "x", status: blocked, screen: "" });
  assert.equal(findAll(c, byTag("form")).length, 1);
  assert.ok(findAll(c, byTag("button")).every((b) => b.type === "default"));
});

test("a done or error card takes several lines of reply; a question's box stays one line", () => {
  const done = statusCard({ title: "x", status: { state: "done", app: "a", msg: "好了", kind: null }, screen: "" });
  assert.equal(findAll(done, byTag("input"))[0].input_type, "multiline_text");
  const failed = statusCard({ title: "x", status: { state: "error", app: "a", msg: "坏了", kind: null }, screen: "" });
  assert.equal(findAll(failed, byTag("input"))[0].input_type, "multiline_text");
  const asked = statusCard({ title: "x", status: blocked, screen: "" });
  assert.equal(findAll(asked, byTag("input"))[0].input_type, undefined);
});

test("a message the answer starts with is not shown twice", () => {
  const status = { state: "done", app: "claude", msg: "结论：**不是** `FEATURE_X` 的问题", kind: null };
  const c = statusCard({ title: "x", status, screen: "x", reply: { text: "结论：不是 FEATURE_X 的问题\n\n下一步：发布", markdown: false } });
  assert.deepEqual(c.body.elements.map((e) => e.tag), ["collapsible_panel", "form"]);
  const md = statusCard({ title: "x", status, screen: "x", reply: { text: "结论：**不是** `FEATURE_X` 的问题\n\n下一步", markdown: true } });
  assert.equal(md.body.elements[0].tag, "collapsible_panel");
});

test("a message that is not how the answer starts stays above it", () => {
  const c = statusCard({ title: "x", status: { state: "done", app: "agy", msg: "已合并 PR", kind: null }, screen: "x", reply: { text: "## 总结\n改了三处", markdown: true } });
  assert.equal(c.body.elements[0].content, "**已合并 PR**");
  assert.equal(c.body.elements[1].tag, "collapsible_panel");
});

test("a card whose screen is all it has to show opens it", () => {
  const c = statusCard({ title: "x", status: { state: "done", app: "pi", msg: "", kind: null }, screen: "last line" });
  assert.deepEqual(c.body.elements.map((e) => e.tag), ["collapsible_panel", "form"]);
  assert.equal(c.body.elements[0].expanded, true);
});

test("M7: the reply input is required", () => {
  const c = statusCard({ address: "t1", title: "x", status: blocked, screen: "" });
  assert.equal(findAll(c, byTag("input"))[0].required, true);
});

test("a done card with the agent's answer shows it in full, open", () => {
  const reply = "结论：不是代码问题\n\n下一步\n要发布吗？";
  const c = statusCard({ address: "devbox/t2g", title: "myapp · agy", status: { state: "done", app: "agy", msg: "结论：不是代码问题", kind: null }, screen: "x", reply: { text: reply, markdown: false } });
  const panels = findAll(c, byTag("collapsible_panel"));
  assert.equal(panels.length, 1);
  assert.equal(panels[0].header.title.content, "回复全文");
  assert.equal(panels[0].expanded, true);
  assert.equal(panels[0].elements[0].content, screenBlock(reply));
});

test("an answer read from the agent's own record is shown as markdown, not as screen text", () => {
  const reply = { text: "已更新：\n\n### 1. 文档\n- 新增 **A30**", markdown: true };
  const c = statusCard({ address: "devbox/t2h", title: "myapp / 2", status: { state: "done", app: "pi", kind: null }, screen: "x", reply });
  const panels = findAll(c, byTag("collapsible_panel"));
  assert.equal(panels[0].header.title.content, "回复全文");
  assert.equal(panels[0].elements[0].content, reply.text);
  assert.equal(c.body.elements[0].tag, "collapsible_panel");
});

test("markdown bold and code marks in the message are dropped instead of shown", () => {
  const c = statusCard({ address: "t1", title: "x", status: { state: "done", app: "a", msg: "结论：**不是** `FEATURE_X` 的问题", kind: null }, screen: "" });
  assert.equal(c.body.elements[0].content, "**结论：不是 FEATURE&#95;X 的问题**");
  const folded = collapsedCard({ title: "x", state: "done", msg: "**粗体** `x`", label: "已结束" });
  assert.equal(folded.body.elements[0].content, "**粗体 x**");
});

test("a card with the longest allowed answer stays under the 30 KB limit", () => {
  const reply = "长".repeat(Math.floor(MAX_REPLY_BYTES / 3));
  const c = statusCard({ address: "devbox/t1s", title: "t".repeat(60), status: { state: "done", app: "a", msg: "m".repeat(500), kind: null }, screen: "x", reply: { text: reply, markdown: false } });
  assert.ok(Buffer.byteLength(JSON.stringify(c)) < 30 * 1024);
});

const at = new Date(2026, 11, 12, 21, 34).getTime();

test("a reminder card ends with what was sent from it, in order, and when", () => {
  const sent = [{ text: "↓", at: at - 60_000 }, { text: "回车", at }];
  const c = statusCard({ title: "x", status: blocked, screen: "1. 是", sent });
  assert.deepEqual(c.body.elements.at(-1), {
    tag: "markdown", content: "<font color='grey'>已发送　↓ 回车 · 12-12 21:34</font>", text_size: "notation",
  });
  const untouched = statusCard({ title: "x", status: blocked, screen: "1. 是" });
  assert.equal(untouched.body.elements.at(-1).tag, "form");
  assert.equal(statusCard({ title: "x", status: blocked, screen: "1. 是", sent: [] }).body.elements.at(-1).tag, "form");
});

test("words sent from a card are shown as plain text", () => {
  const c = statusCard({ title: "x", status: blocked, screen: "", sent: [{ text: "「换个 *方案*」", at }] });
  assert.equal(c.body.elements.at(-1).content, "<font color='grey'>已发送　「换个 &#42;方案&#42;」 · 12-12 21:34</font>");
});

test("a collapsed card keeps what was sent from it", () => {
  const c = collapsedCard({ title: "x", state: "blocked", msg: "q", label: "已继续", screen: "1. 是", sent: [{ text: "y ⏎", at }] });
  assert.equal(c.body.elements.at(-1).content, "<font color='grey'>已发送　y ⏎ · 12-12 21:34</font>");
  assert.equal(findAll(c, (n) => n.tag === "button" || n.tag === "form").length, 0);
});

test("keysLabel names presses the way their buttons do", () => {
  assert.equal(keysLabel(["y", "enter"]), "y ⏎");
  assert.equal(keysLabel(["y"]), "y");
  assert.equal(keysLabel(["enter"]), "回车");
  assert.equal(keysLabel(["esc"]), "Esc");
  assert.equal(keysLabel(["1"]), "1");
  assert.equal(keysLabel(["4"]), "4");
  assert.equal(keysLabel(["up"]), "↑");
  assert.equal(keysLabel(["down"]), "↓");
});
