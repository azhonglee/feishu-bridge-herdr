import test from "node:test";
import assert from "node:assert/strict";
import { MAX_LINE, createHc, lastLines } from "../lib/hc.mjs";

function fakeRun(result) {
  const calls = [];
  const run = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, input: opts.input });
    return result;
  };
  return { run, calls };
}

test("lastLines keeps the last 15 non-empty lines and trims long ones", () => {
  const text = ["", ...Array.from({ length: 20 }, (_, i) => `l${i}   `), "", "x".repeat(MAX_LINE + 5), "   "].join("\n");
  const lines = lastLines(text).split("\n");
  assert.equal(lines.length, 15);
  assert.equal(lines[0], "l6");
  assert.equal(lines[13], "l19");
  assert.equal(lines[14], "x".repeat(MAX_LINE) + "…");
});

test("keys and send pass the address after --", async () => {
  const f = fakeRun({ code: 0, stdout: "", stderr: "" });
  const hc = createHc(f.run);
  await hc.keys("t1", ["y"]);
  await hc.send("t1", "-n 继续", { force: true });
  await hc.send("t1", "ok", { force: false });
  assert.deepEqual(f.calls.map((c) => c.args), [
    ["keys", "--", "t1", "y"],
    ["send", "--force", "--", "t1", "-n 继续"],
    ["send", "--", "t1", "ok"],
  ]);
});

test("hc failures throw the hc error message", async () => {
  const f = fakeRun({ code: 9, stdout: "", stderr: JSON.stringify({ error: { kind: "blocked", message: "t1 is blocked" } }) });
  await assert.rejects(createHc(f.run).send("t1", "x"), /blocked: t1 is blocked/);
  const g = fakeRun({ code: 1, stdout: "", stderr: "plain failure" });
  await assert.rejects(createHc(g.run).keys("t1", ["y"]), /plain failure/);
});

test("cwd asks hc for the terminal's folder", async () => {
  const ok = fakeRun({ code: 0, stdout: '{"address":"devbox/t2d","cwd":"/home/me/myapp","state":"live"}\n', stderr: "" });
  assert.equal(await createHc(ok.run).cwd("devbox/t2d"), "/home/me/myapp");
  assert.deepEqual(ok.calls[0].args, ["get", "--", "devbox/t2d"]);
  const gone = fakeRun({ code: 4, stdout: "", stderr: '{"error":{"kind":"not_found","message":"no terminal devbox/t2d"}}' });
  await assert.rejects(createHc(gone.run).cwd("devbox/t2d"), /not_found: no terminal devbox\/t2d/);
  const empty = fakeRun({ code: 0, stdout: '{"address":"t1"}', stderr: "" });
  await assert.rejects(createHc(empty.run).cwd("t1"), /no folder/);
});

test("readText reads the screen with 200 lines of history, without hc's notes or trailing spaces", async () => {
  const ok = fakeRun({ code: 0, stdout: "a   \n\nb\n[hc] incomplete: older output may be missing\n", stderr: "" });
  assert.equal(await createHc(ok.run).readText("devbox/t1s"), "a\n\nb");
  assert.deepEqual(ok.calls[0].args, ["read", "--lines", "200", "--", "devbox/t1s"]);
  const bad = fakeRun({ code: 3, stdout: "", stderr: "" });
  assert.equal(await createHc(bad.run).readText("t1"), "");
});

test("get returns hc's record of a terminal", async () => {
  const ok = fakeRun({ code: 0, stdout: '{"address":"t1","cwd":"/a","foreground":{"cwd":"/b"}}', stderr: "" });
  assert.deepEqual(await createHc(ok.run).get("t1"), { address: "t1", cwd: "/a", foreground: { cwd: "/b" } });
  assert.deepEqual(ok.calls[0].args, ["get", "--", "t1"]);
  const gone = fakeRun({ code: 4, stdout: "", stderr: '{"error":{"kind":"not_found","message":"no terminal t1"}}' });
  await assert.rejects(createHc(gone.run).get("t1"), /not_found: no terminal t1/);
});

test("exec runs a program here or on a machine and returns what it wrote", async () => {
  const ok = fakeRun({ code: 0, stdout: "out\n", stderr: "" });
  const hc = createHc(ok.run);
  assert.equal(await hc.exec("devbox", ["sh", "-c", "echo out"]), "out\n");
  await hc.exec(null, ["true"]);
  assert.deepEqual(ok.calls.map((c) => c.args), [
    ["exec", "--on", "devbox", "--timeout", "30", "--", "sh", "-c", "echo out"],
    ["exec", "--timeout", "30", "--", "true"],
  ]);
  const bad = fakeRun({ code: 2, stdout: "", stderr: "no such machine" });
  await assert.rejects(createHc(bad.run).exec("nope", ["true"]), /no such machine/);
});
