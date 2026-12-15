import test from "node:test";
import assert from "node:assert/strict";
import { run } from "../lib/run.mjs";

test("run feeds stdin and collects stdout", async () => {
  const r = await run(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "hi" });
  assert.deepEqual(r, { code: 0, stdout: "hi", stderr: "" });
});

test("run reports a nonzero exit code and stderr", async () => {
  const r = await run(process.execPath, ["-e", "console.error('bad'); process.exit(3)"]);
  assert.equal(r.code, 3);
  assert.equal(r.stderr.trim(), "bad");
});

test("run reports a missing program as code -1", async () => {
  const r = await run("definitely-not-a-program-xyz", []);
  assert.equal(r.code, -1);
});

test("run stops a program that runs past its timeout", async () => {
  const r = await run(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 100 });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /timed out after 100 ms/);
});

// lib/herdr.mjs tells a computer with no Herdr window by this.
test("a program that is not installed is reported as code -1 with spawn <program> ENOENT", async () => {
  const r = await run("herdr-app-that-is-not-installed", ["do", "x"]);
  assert.equal(r.code, -1);
  assert.match(r.stderr, /spawn herdr-app-that-is-not-installed ENOENT/);
});
