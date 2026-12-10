import test from "node:test";
import assert from "node:assert/strict";
import { AGY_SCRIPT, agyAnswer, readAgyAnswer } from "../lib/agy-session.mjs";
import { bytes, int, msg } from "./pb-helpers.mjs";

const AT = 1796891555628; // the status came 25 s after agy finished its reply
const DONE = 1796891530;
const step = ({ type = 15, text = "结论：不是代码问题\n\n下一步", done = DONE } = {}) => msg(
  int(1, type),
  int(4, 3),
  bytes(5, msg(bytes(1, int(1, done - 5)), bytes(6, int(1, done)))),
  ...(text == null ? [] : [bytes(20, msg(bytes(1, text), bytes(3, "thinking summary")))]),
);
const row = (buf, type = 15) => ({ idx: 89, type, payload: type === 15 ? buf.toString("base64") : null });
const ID = "0f1e2d3c-4b5a-4968-8778-a6b5c4d3e2f1";

test("the script reads the conversation's last step from agy's database, read-only", () => {
  assert.match(AGY_SCRIPT, /\.gemini.*antigravity-cli.*conversations/s);
  assert.match(AGY_SCRIPT, /mode=ro/);
  assert.match(AGY_SCRIPT, /order by idx desc limit 1/);
});

test("the answer is the text of the last step when it is agy's reply", () => {
  assert.equal(agyAnswer(row(step()), AT), "结论：不是代码问题\n\n下一步");
});

test("the reply must have finished within 2 minutes before the status, never later", () => {
  assert.equal(agyAnswer(row(step({ done: DONE - 150 })), AT), null);
  assert.equal(agyAnswer(row(step({ done: Math.floor(AT / 1000) + 30 })), AT), null);
  assert.equal(agyAnswer(row(step({ done: Math.floor(AT / 1000) + 10 })), AT), "结论：不是代码问题\n\n下一步");
});

test("no answer when the conversation ended on something other than a reply with text", () => {
  assert.equal(agyAnswer(row(step({ type: 132 }), 132), AT), null);
  assert.equal(agyAnswer(row(step({ text: null })), AT), null);
  assert.equal(agyAnswer({}, AT), null);
  assert.equal(agyAnswer(null, AT), null);
});

test("readAgyAnswer opens the conversation named by the terminal's label, on its machine", async () => {
  const calls = [];
  const hc = {
    async get(address) { calls.push(["get", address]); return { labels: { "herdr.agy_conversation": ID } }; },
    async exec(machine, argv) { calls.push(["exec", machine, argv]); return JSON.stringify(row(step())); },
  };
  assert.equal(await readAgyAnswer(hc, "devbox/t2g", AT), "结论：不是代码问题\n\n下一步");
  assert.deepEqual(calls, [["get", "devbox/t2g"], ["exec", "devbox", ["python3", "-c", AGY_SCRIPT, ID]]]);
});

test("without a conversation label, or with a strange one, nothing is run", async () => {
  const calls = [];
  const hc = { async get() { return { labels: {} }; }, async exec(...a) { calls.push(a); return "{}"; } };
  assert.equal(await readAgyAnswer(hc, "t1d", AT), null);
  hc.get = async () => ({ labels: { "herdr.agy_conversation": "../../etc/passwd" } });
  assert.equal(await readAgyAnswer(hc, "t1d", AT), null);
  assert.deepEqual(calls, []);
});
