import test from "node:test";
import assert from "node:assert/strict";
import { TAIL_SCRIPT, lastPiAnswer, parseTails, readPiAnswer, sessionDirName } from "../lib/pi-session.mjs";

const AT = Date.parse("2026-12-10T12:41:22.951Z");
const entry = (type, extra) => JSON.stringify({ type, id: "x", parentId: null, ...extra });
const assistant = (timestamp, content, extra = {}) =>
  entry("message", { timestamp, message: { role: "assistant", content, stopReason: "stop", ...extra } });
const SESSION = [
  '"half of a line cut by tail -c"}',
  entry("message", { timestamp: "2026-12-10T12:40:00.000Z", message: { role: "user", content: [{ type: "text", text: "更新文档" }] } }),
  assistant("2026-12-10T12:41:00.000Z", [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }]),
  entry("message", { timestamp: "2026-12-10T12:41:09.635Z", message: { role: "toolResult", content: [{ type: "text", text: "(no output)" }] } }),
  assistant("2026-12-10T12:41:22.946Z", [
    { type: "thinking", thinking: "整理一下" },
    { type: "text", text: "已更新：\n\n### 1. 文档\n- 新增 **A30**" },
  ]),
  entry("custom", { customType: "pi-tidy:turn", data: {} }),
].join("\n");

test("a session folder is named from the working folder the way pi names it", () => {
  assert.equal(sessionDirName("/data/home/me"), "--data-home-me--");
  assert.equal(sessionDirName("/Users/me/.config/herdr-app"), "--Users-me-.config-herdr-app--");
});

test("the tail script lists the two newest session files, each after a \\x1e line with its name", () => {
  assert.match(TAIL_SCRIPT, /cd "\$HOME\/\.pi\/agent\/sessions\/\$1"/);
  assert.match(TAIL_SCRIPT, /head -n 2/);
  assert.match(TAIL_SCRIPT, /printf '\\036%s\\n'/);
});

test("parseTails splits the script's output into files", () => {
  const out = `\x1ea.jsonl\n{"x":1}\n{"x":2}\n\n\x1eb.jsonl\n{"y":1}\n`;
  assert.deepEqual(parseTails(out), [
    { file: "a.jsonl", text: '{"x":1}\n{"x":2}\n\n' },
    { file: "b.jsonl", text: '{"y":1}\n' },
  ]);
  assert.deepEqual(parseTails(""), []);
});

test("the answer is the text of the last assistant message, written when the status changed", () => {
  assert.equal(lastPiAnswer([{ file: "a.jsonl", text: SESSION }], AT), "已更新：\n\n### 1. 文档\n- 新增 **A30**");
});

test("no answer when the last assistant message is from another time", () => {
  assert.equal(lastPiAnswer([{ file: "a.jsonl", text: SESSION }], AT + 60_000), null);
  // the last assistant message only called a tool: the turn is not over
  const toolOnly = [SESSION, assistant("2026-12-10T12:41:23.000Z", [{ type: "toolCall", id: "c2", name: "bash", arguments: {} }])].join("\n");
  assert.equal(lastPiAnswer([{ file: "a.jsonl", text: toolOnly }], AT), null);
});

test("an error turn with no text shows pi's error message", () => {
  const failed = assistant("2026-12-10T12:41:22.900Z", [], { stopReason: "error", errorMessage: "429 rate limited" });
  assert.equal(lastPiAnswer([{ file: "a.jsonl", text: failed }], AT), "429 rate limited");
});

test("no answer when two sessions in the folder finished at that moment", () => {
  const other = assistant("2026-12-10T12:41:20.000Z", [{ type: "text", text: "另一个会话" }]);
  assert.equal(lastPiAnswer([{ file: "a.jsonl", text: SESSION }, { file: "b.jsonl", text: other }], AT), null);
  const old = assistant("2026-12-09T08:00:00.000Z", [{ type: "text", text: "昨天的" }]);
  assert.equal(lastPiAnswer([{ file: "a.jsonl", text: SESSION }, { file: "b.jsonl", text: old }], AT), "已更新：\n\n### 1. 文档\n- 新增 **A30**");
});

test("readPiAnswer runs the script on the terminal's machine, in the folder pi runs in", async () => {
  const calls = [];
  const hc = {
    async get(address) { calls.push(["get", address]); return { cwd: "/home/me", foreground: { argv: ["pi"], cwd: "/data/home/me" } }; },
    async exec(machine, argv) { calls.push(["exec", machine, argv]); return `\x1ea.jsonl\n${SESSION}\n`; },
  };
  assert.equal(await readPiAnswer(hc, "devbox/t2h", AT), "已更新：\n\n### 1. 文档\n- 新增 **A30**");
  assert.deepEqual(calls, [["get", "devbox/t2h"], ["exec", "devbox", ["sh", "-c", TAIL_SCRIPT, "sh", "--data-home-me--"]]]);
  calls.length = 0;
  hc.get = async () => ({ cwd: "/Users/me/code" });
  await readPiAnswer(hc, "t7", AT);
  assert.deepEqual(calls, [["exec", null, ["sh", "-c", TAIL_SCRIPT, "sh", "--Users-me-code--"]]]);
});
