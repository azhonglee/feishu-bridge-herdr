import test from "node:test";
import assert from "node:assert/strict";
import { CODEX_SCRIPT, lastCodexAnswer, readCodexAnswer } from "../lib/codex-session.mjs";

const AT = Date.parse("2026-12-08T19:08:13.816Z");
const ev = (timestamp, payload) => JSON.stringify({ timestamp, type: "event_msg", payload });
const SESSION = [
  '"half of a line cut by tail -c"}',
  ev("2026-12-08T19:05:00.000Z", { type: "task_complete", last_agent_message: "上一轮的回复" }),
  JSON.stringify({ timestamp: "2026-12-08T19:08:10.000Z", type: "response_item", payload: { type: "message", role: "assistant" } }),
  ev("2026-12-08T19:08:13.811Z", { type: "task_complete", turn_id: "t", last_agent_message: "**High：无。**\n\n- 一条建议" }),
  ev("2026-12-08T19:08:14.000Z", { type: "token_count" }),
].join("\n");
const file = (text) => ({ file: "./2026/12/09/rollout-a.jsonl", text });

test("the script prints the newest rollout files started in the agent's folder", () => {
  assert.match(CODEX_SCRIPT, /cd "\$HOME\/\.codex\/sessions"/);
  assert.match(CODEX_SCRIPT, /-name 'rollout-\*\.jsonl'/);
  assert.match(CODEX_SCRIPT, /"\\"cwd\\":\\"\$1\\""\|"\\"cwd\\":\\"\$2\\""/);
  assert.match(CODEX_SCRIPT, /printf '\\036%s\\n'/);
});

test("the answer is the last finished turn's message, when it finished as the status changed", () => {
  assert.equal(lastCodexAnswer([file(SESSION)], AT), "**High：无。**\n\n- 一条建议");
  assert.equal(lastCodexAnswer([file(SESSION)], AT + 60_000), null); // an older turn is never used
});

test("an error ending shows codex's message; a turn without a message gives nothing", () => {
  const failed = [SESSION, ev("2026-12-08T19:08:13.900Z", { type: "error", message: "stream disconnected" })].join("\n");
  assert.equal(lastCodexAnswer([file(failed)], AT), "stream disconnected");
  const silent = [SESSION, ev("2026-12-08T19:08:13.900Z", { type: "task_complete", last_agent_message: null })].join("\n");
  assert.equal(lastCodexAnswer([file(silent)], AT), null);
});

test("no answer when two sessions in the folder finished at that moment", () => {
  const other = ev("2026-12-08T19:08:12.000Z", { type: "task_complete", last_agent_message: "另一个会话" });
  assert.equal(lastCodexAnswer([file(SESSION), file(other)], AT), null);
  const old = ev("2026-12-08T18:00:00.000Z", { type: "task_complete", last_agent_message: "早就结束的会话" });
  assert.equal(lastCodexAnswer([file(SESSION), file(old)], AT), "**High：无。**\n\n- 一条建议");
});

test("readCodexAnswer runs the script on the terminal's machine with both of its folders", async () => {
  const calls = [];
  const hc = {
    async get(address) { calls.push(["get", address]); return { cwd: "/home/me/app", foreground: { cwd: "/data/home/me/app" } }; },
    async exec(machine, argv) { calls.push(["exec", machine, argv]); return `\x1e./rollout-a.jsonl\n${SESSION}\n`; },
  };
  assert.equal(await readCodexAnswer(hc, "devbox/t5", AT), "**High：无。**\n\n- 一条建议");
  assert.deepEqual(calls, [
    ["get", "devbox/t5"],
    ["exec", "devbox", ["sh", "-c", CODEX_SCRIPT, "sh", "/data/home/me/app", "/home/me/app"]],
  ]);
  calls.length = 0;
  hc.get = async () => ({ cwd: "/Users/me/app" });
  await readCodexAnswer(hc, "t30", AT);
  assert.deepEqual(calls, [["exec", null, ["sh", "-c", CODEX_SCRIPT, "sh", "/Users/me/app", "/Users/me/app"]]]);
});
