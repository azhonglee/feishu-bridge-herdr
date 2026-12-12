import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_LOG_BYTES, createLog } from "../lib/log.mjs";

const fixedNow = () => new Date("2026-12-10T00:00:00.000Z");

test("log appends timestamped lines and echoes them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fb-log-"));
  const file = join(dir, "bridge.log");
  const echoed = [];
  const log = createLog(file, { echo: (l) => echoed.push(l), now: fixedNow });
  log("hello");
  log("world");
  assert.equal(await readFile(file, "utf8"), "2026-12-10T00:00:00.000Z hello\n2026-12-10T00:00:00.000Z world\n");
  assert.deepEqual(echoed, ["2026-12-10T00:00:00.000Z hello", "2026-12-10T00:00:00.000Z world"]);
});

test("log rotates to .1 when the file would pass the limit, keeping one old file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fb-log-"));
  const file = join(dir, "bridge.log");
  const line = "2026-12-10T00:00:00.000Z " + "x".repeat(20) + "\n"; // 46 bytes
  const log = createLog(file, { maxBytes: 100, echo: () => {}, now: fixedNow });
  log("x".repeat(20));
  log("x".repeat(20));
  log("x".repeat(20)); // 138 > 100: rotate first
  assert.deepEqual((await readdir(dir)).sort(), ["bridge.log", "bridge.log.1"]);
  assert.equal(await readFile(join(dir, "bridge.log.1"), "utf8"), line + line);
  assert.equal(await readFile(file, "utf8"), line);
  log("x".repeat(20));
  log("x".repeat(20)); // rotates again, replacing the old .1
  assert.equal(await readFile(join(dir, "bridge.log.1"), "utf8"), line + line);
  assert.equal(await readFile(file, "utf8"), line);
});

test("log counts an existing file's size when it starts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fb-log-"));
  const file = join(dir, "bridge.log");
  await writeFile(file, "y".repeat(90));
  const log = createLog(file, { maxBytes: 100, echo: () => {}, now: fixedNow });
  log("z");
  assert.equal(await readFile(join(dir, "bridge.log.1"), "utf8"), "y".repeat(90));
  assert.equal(await readFile(file, "utf8"), "2026-12-10T00:00:00.000Z z\n");
});

test("log never throws when the file cannot be written", () => {
  const log = createLog("/nonexistent-dir-xyz/bridge.log", { echo: () => {}, now: fixedNow });
  assert.doesNotThrow(() => log("still fine"));
});

test("the default limit is 5 MB", () => {
  assert.equal(MAX_LOG_BYTES, 5 * 1024 * 1024);
});

test("a message with line breaks is written on one line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fb-log-"));
  const file = join(dir, "bridge.log");
  const echoed = [];
  const log = createLog(file, { echo: (l) => echoed.push(l), now: fixedNow });
  log("notify t1 failed: {\n  \"ok\": false\r\n}");
  assert.equal(await readFile(file, "utf8"), '2026-12-10T00:00:00.000Z notify t1 failed: {\\n  "ok": false\\n}\n');
  assert.equal(echoed.length, 1);
  assert.equal(echoed[0].includes("\n"), false);
});
