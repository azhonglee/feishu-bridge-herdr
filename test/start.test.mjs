// test/start.test.mjs
// start.sh must start the bridge's terminal in the bridge's own folder, wherever it is called from.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

// A stand-in for hc on PATH: writes the folder it was called from and its arguments, one call a
// line. `hc get` fails, as when no feishu-bridge terminal exists yet.
function fakeHc() {
  const dir = mkdtempSync(join(tmpdir(), "fb-hc-"));
  const log = join(dir, "calls.log");
  writeFileSync(join(dir, "hc"), '#!/bin/sh\nprintf \'%s|%s\\n\' "$PWD" "$*" >> "$HC_LOG"\n[ "$1" = get ] && exit 1\nexit 0\n');
  chmodSync(join(dir, "hc"), 0o755);
  return { dir, log };
}

test("start.sh starts the bridge in its own folder, not in the caller's", () => {
  const hc = fakeHc();
  const elsewhere = mkdtempSync(join(tmpdir(), "fb-elsewhere-"));
  const r = spawnSync("sh", [join(REPO, "start.sh")], {
    cwd: elsewhere, encoding: "utf8", env: { ...process.env, PATH: `${hc.dir}:${process.env.PATH}`, HC_LOG: hc.log },
  });
  assert.equal(r.status, 0, r.stderr);
  const calls = readFileSync(hc.log, "utf8").trim().split("\n").map((line) => line.split("|"));
  const [from, args] = calls.find(([, a]) => a.startsWith("run "));
  assert.equal(realpathSync(from), realpathSync(REPO));
  assert.equal(args, `run --bg --outlive-parent --no-parent --name feishu-bridge -- sh ${REPO}/run.sh`);
});
