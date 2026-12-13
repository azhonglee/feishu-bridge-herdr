// test/bridge.test.mjs
// The bridge's entry point, run for real. Only hc and lark-cli are stand-ins on PATH: they write down
// how they were called, answer what the bridge asks at its start, and keep the event streams open.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

// Starts the bridge on a computer whose lark-cli has these profiles, waits until it listens for
// both kinds of Feishu events, stops it, and returns every lark-cli call it made.
async function larkCalls({ profiles, env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "fb-bridge-"));
  const calls = join(dir, "calls.log");
  writeFileSync(calls, "");
  writeFileSync(join(dir, "hc"), `#!/bin/sh
if [ "$1" = events ]; then echo '{"seq":1,"terminals":[]}'; exec sleep 30; fi
exit 0
`);
  writeFileSync(join(dir, "lark-cli"), `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  "profile list") echo '${JSON.stringify(profiles.map((name) => ({ name, appId: `cli_${name}` })))}' ;;
  *"auth status") echo '{"identities":{"user":{"openId":"ou_me"}}}' ;;
  *"+chat-create"*) echo '{"ok":true,"data":{"chat_id":"oc_new"}}' ;;
  *"event consume"*) exec sleep 30 ;;
  *) echo '{"ok":true,"data":{}}' ;;
esac
`);
  for (const name of ["hc", "lark-cli"]) chmodSync(join(dir, name), 0o755);
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) if (key.startsWith("FEISHU_BRIDGE_")) delete clean[key];
  const bridge = spawn(process.execPath, [join(REPO, "bridge.mjs")], {
    stdio: "ignore",
    env: { ...clean, PATH: `${dir}:${process.env.PATH}`, CALLS: calls, FEISHU_BRIDGE_STATE_DIR: join(dir, "state"), ...env },
  });
  const exited = new Promise((resolve) => bridge.on("exit", resolve));
  const read = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
  try {
    for (let i = 0; i < 100 && read().filter((c) => c.includes("event consume")).length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return read();
  } finally {
    bridge.kill("SIGTERM");
    await exited;
  }
}

test("on a machine that keeps a profile for the bridge, every Feishu call and both event streams use it, and the group is named after the machine", async () => {
  const calls = await larkCalls({ profiles: ["cli_avatar", "herdr-bridge"], env: { FEISHU_BRIDGE_MACHINE: "sgbox" } });
  assert.deepEqual(calls, [
    "profile list",
    "--profile herdr-bridge auth status",
    "--profile herdr-bridge im +chat-create --as bot --name Herdr Agents · sgbox --chat-mode topic --users ou_me",
    ...calls.slice(3),
  ]);
  assert.deepEqual(calls.slice(3).sort(), [
    "--profile herdr-bridge event consume card.action.trigger --as bot",
    "--profile herdr-bridge event consume im.message.receive_v1 --as bot",
  ]);
});

test("on a computer with no profile for the bridge, it uses lark-cli's default app and the plain group name", async () => {
  const calls = await larkCalls({ profiles: ["cli_mine"] });
  assert.deepEqual(calls.filter((c) => c !== "profile list").sort(), [
    "auth status",
    "event consume card.action.trigger --as bot",
    "event consume im.message.receive_v1 --as bot",
    "im +chat-create --as bot --name Herdr Agents --chat-mode topic --users ou_me",
  ]);
});

test("a profile named in FEISHU_BRIDGE_LARK_PROFILE is used instead", async () => {
  const calls = await larkCalls({ profiles: ["cli_mine", "herdr-bridge"], env: { FEISHU_BRIDGE_LARK_PROFILE: "other" } });
  assert.equal(calls.includes("--profile other event consume card.action.trigger --as bot"), true, calls.join("\n"));
  assert.deepEqual(calls.filter((c) => !c.startsWith("--profile other ")), []);
});
