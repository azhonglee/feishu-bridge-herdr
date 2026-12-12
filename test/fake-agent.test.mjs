// test/fake-agent.test.mjs
// The fake agent of the end-to-end test must always get its status to hc, whatever is typed at it.
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { run } from "../lib/run.mjs";

const SCRIPT = fileURLToPath(new URL("../dev/fake-agent.sh", import.meta.url));

// The OSC 7501 reports in a terminal's output: [{ state, msg }], msg decoded.
function reports(stdout) {
  return [...stdout.matchAll(/\x1b\]7501;([^\x07]*)\x07/g)].map(([, body]) => {
    const fields = Object.fromEntries(body.split(":").map((part) => part.split(/=(.*)/s).slice(0, 2)));
    return { state: fields.state, msg: Buffer.from(fields.msg ?? "", "base64").toString("utf8") };
  });
}

test("the fake agent reports blocked, then done with the answer, then the next round", async () => {
  const r = await run("sh", [SCRIPT], { input: "y\nnext\n", timeoutMs: 10_000 });
  assert.deepEqual(reports(r.stdout), [
    { state: "blocked", msg: "第 1 轮：要继续吗？[y/n]" },
    { state: "done", msg: "第 1 轮收到：y" },
    { state: "blocked", msg: "第 2 轮：要继续吗？[y/n]" },
  ]);
});

// hc drops a report whose message holds a control character, and the agent would look stuck.
test("an arrow key typed before the answer does not keep the fake agent's report from hc", async () => {
  const r = await run("sh", [SCRIPT], { input: "\x1b[By\n", timeoutMs: 10_000 });
  const sent = reports(r.stdout);
  assert.deepEqual(sent.map((s) => s.state), ["blocked", "done"]);
  assert.equal(sent[1].msg, "第 1 轮收到：[By");
  assert.ok(sent.every((s) => !/[\x00-\x1f\x7f]/.test(s.msg)));
});
