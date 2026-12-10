import test from "node:test";
import assert from "node:assert/strict";
import { HEALTHY_MS, MAX_DELAY_MS, MIN_DELAY_MS, nextDelay, supervise } from "../lib/supervise.mjs";

test("nextDelay doubles up to the cap and resets after a healthy run", () => {
  assert.equal(nextDelay(0, 10), MIN_DELAY_MS);
  assert.equal(nextDelay(1_000, 10), 2_000);
  assert.equal(nextDelay(32_000, 10), MAX_DELAY_MS);
  assert.equal(nextDelay(MAX_DELAY_MS, 10), MAX_DELAY_MS);
  assert.equal(nextDelay(8_000, HEALTHY_MS), MIN_DELAY_MS);
});

test("supervise feeds stdout lines to the handler and stops cleanly", async () => {
  const lines = [];
  await new Promise((resolve) => {
    const sup = supervise({
      name: "t",
      cmd: process.execPath,
      args: ["-e", "console.log('a'); console.log('b'); setTimeout(() => {}, 10000)"],
      log: () => {},
      onLine: (line) => {
        lines.push(line);
        if (lines.length === 2) {
          sup.stop();
          resolve();
        }
      },
    });
  });
  assert.deepEqual(lines, ["a", "b"]);
});

test("supervise restarts a child that exits and keeps its stdin open", async () => {
  const lines = [];
  const logs = [];
  await new Promise((resolve) => {
    const sup = supervise({
      name: "t",
      cmd: process.execPath,
      args: ["-e", "process.stdin.resume(); process.stdin.on('end', () => console.log('stdin closed')); console.log('up'); setTimeout(() => process.exit(0), 200)"],
      log: (m) => logs.push(m),
      onLine: (line) => {
        lines.push(line);
        if (lines.filter((l) => l === "up").length === 2) {
          sup.stop();
          resolve();
        }
      },
    });
  });
  assert.equal(lines.includes("stdin closed"), false);
  assert.ok(logs.some((m) => m.includes("restarting in 1000 ms")));
});
