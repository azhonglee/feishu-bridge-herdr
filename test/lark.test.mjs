import test from "node:test";
import assert from "node:assert/strict";
import { bridgeProfile, createLark, parseEnvelope, withProfile } from "../lib/lark.mjs";

const ok = (data) => ({ code: 0, stdout: JSON.stringify({ ok: true, identity: "bot", data }), stderr: "" });
const fail = (message) => ({ code: 1, stdout: "", stderr: JSON.stringify({ ok: false, error: { type: "api", message } }) });

function fakeRun(...results) {
  const calls = [];
  const run = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, input: opts.input });
    return results.length > 1 ? results.shift() : results[0];
  };
  return { run, calls };
}

test("parseEnvelope returns data and throws on errors", () => {
  assert.deepEqual(parseEnvelope(ok({ a: 1 })), { a: 1 });
  assert.throws(() => parseEnvelope(fail("nope")), /api: nope/);
  assert.throws(() => parseEnvelope({ code: 0, stdout: "not json", stderr: "" }), /not json/);
});

test("sendCard sends the card on stdin as the bot with an idempotency key", async () => {
  const f = fakeRun(ok({ message_id: "om_1" }));
  const id = await createLark(f.run).sendCard("oc_chat", { schema: "2.0" }, "hb-root-t1");
  assert.equal(id, "om_1");
  assert.equal(f.calls[0].cmd, "lark-cli");
  assert.deepEqual(f.calls[0].args, [
    "im", "+messages-send", "--as", "bot", "--chat-id", "oc_chat", "--msg-type", "interactive", "--content", "-",
    "--idempotency-key", "hb-root-t1",
  ]);
  assert.equal(f.calls[0].input, '{"schema":"2.0"}');
});

test("replyCard and replyText reply inside the thread", async () => {
  const f = fakeRun(ok({ message_id: "om_2" }));
  const lark = createLark(f.run);
  assert.equal(await lark.replyCard("om_root", { schema: "2.0" }), "om_2");
  await lark.replyText("om_x", "已发送到 t1");
  assert.deepEqual(f.calls[0].args, [
    "im", "+messages-reply", "--as", "bot", "--message-id", "om_root", "--reply-in-thread", "--msg-type", "interactive", "--content", "-",
  ]);
  assert.deepEqual(f.calls[1].args, ["im", "+messages-reply", "--as", "bot", "--message-id", "om_x", "--reply-in-thread", "--text", "-"]);
  assert.equal(f.calls[1].input, "已发送到 t1");
});

test("patchCard sends the card as a JSON string in content", async () => {
  const f = fakeRun(ok({}));
  await createLark(f.run).patchCard("om_3", { schema: "2.0" });
  assert.deepEqual(f.calls[0].args, ["im", "messages", "patch", "--as", "bot", "--message-id", "om_3", "--data", "-"]);
  assert.deepEqual(JSON.parse(f.calls[0].input), { content: '{"schema":"2.0"}' });
});

test("createTopicChat makes a topic chat with the owner", async () => {
  const f = fakeRun(ok({ chat_id: "oc_new" }));
  assert.equal(await createLark(f.run).createTopicChat("Herdr Agents", "ou_me"), "oc_new");
  assert.deepEqual(f.calls[0].args, [
    "im", "+chat-create", "--as", "bot", "--name", "Herdr Agents", "--chat-mode", "topic", "--users", "ou_me",
  ]);
});

const noWait = { sleep: async () => {} };

test("calls retry three times, then throw the last error", async () => {
  const f = fakeRun(fail("one"), fail("two"), ok({ message_id: "om_4" }));
  assert.equal(await createLark(f.run, noWait).replyCard("om_root", {}), "om_4");
  assert.equal(f.calls.length, 3);
  const g = fakeRun(fail("always"));
  await assert.rejects(createLark(g.run, noWait).replyText("om_x", "x"), /always/);
  assert.equal(g.calls.length, 3);
});

test("a failed call waits before each new try, longer the second time, and not after the last", async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  await assert.rejects(createLark(fakeRun(fail("always")).run, { sleep }).replyText("om_x", "x"), /always/);
  assert.equal(waits.length, 2);
  assert.ok(waits[0] > 0 && waits[0] < waits[1]);
  waits.length = 0;
  await createLark(fakeRun(ok({})).run, { sleep }).replyText("om_x", "x");
  assert.deepEqual(waits, []);
});

test("an error lark-cli wrote after a timeout note is still read", () => {
  const stderr = '\n[run] timed out after 30000 ms{\n  "ok": false,\n  "error": { "type": "authentication", "subtype": "dpop_clock_sync_failed", "message": "clock" }\n}';
  assert.throws(() => parseEnvelope({ code: -1, stdout: "", stderr }), { message: "authentication: dpop_clock_sync_failed: clock" });
});

test("ownerOpenId reads the user identity from auth status", async () => {
  const status = { code: 0, stdout: JSON.stringify({ identities: { user: { openId: "ou_me" } } }), stderr: "" };
  assert.equal(await createLark(fakeRun(status).run).ownerOpenId(), "ou_me");
  assert.equal(await createLark(fakeRun({ code: 1, stdout: "", stderr: "x" }).run).ownerOpenId(), null);
});

test("react adds one reaction as the bot, and a refusal is not tried again", async () => {
  const f = fakeRun(ok({ reaction_id: "r1" }));
  await createLark(f.run).react("om_x", "OK");
  assert.deepEqual(f.calls[0].args, [
    "im", "reactions", "create", "--as", "bot", "--params", '{"message_id":"om_x"}', "--data", '{"reaction_type":{"emoji_type":"OK"}}',
  ]);
  const g = fakeRun(fail("no scope"));
  await assert.rejects(createLark(g.run).react("om_x", "OK"), /no scope/);
  assert.equal(g.calls.length, 1);
});

test("with a profile, every kind of call names it before the command", async () => {
  const f = fakeRun(ok({ message_id: "om_1" }));
  const lark = createLark(f.run, { profile: "herdr-bridge" });
  await lark.sendCard("oc_chat", { schema: "2.0" });
  await lark.react("om_x", "OK");
  await lark.ownerOpenId();
  assert.deepEqual(f.calls[0].args.slice(0, 4), ["--profile", "herdr-bridge", "im", "+messages-send"]);
  assert.deepEqual(f.calls[1].args.slice(0, 5), ["--profile", "herdr-bridge", "im", "reactions", "create"]);
  assert.deepEqual(f.calls[2].args, ["--profile", "herdr-bridge", "auth", "status"]);
});

const profiles = (...names) => ({ code: 0, stdout: JSON.stringify(names.map((name) => ({ name, appId: `cli_${name}`, active: name === names[0] }))), stderr: "" });

test("the bridge's own profile is used when this computer has one, the default otherwise", async () => {
  const f = fakeRun(profiles("cli_avatar", "herdr-bridge"));
  assert.equal(await bridgeProfile(f.run), "herdr-bridge");
  assert.deepEqual(f.calls[0].args, ["profile", "list"]);
  assert.equal(await bridgeProfile(fakeRun(profiles("cli_avatar")).run), null);
});

test("a profile named in the environment is used as given, without asking lark-cli", async () => {
  const f = fakeRun(profiles("cli_avatar", "herdr-bridge"));
  assert.equal(await bridgeProfile(f.run, { named: "other", machine: "sgbox" }), "other");
  assert.equal(f.calls.length, 0);
});

test("a bridge with a machine name always uses its own profile and never the default, whatever lark-cli lists", async () => {
  for (const listing of [profiles("cli_avatar"), { code: 1, stdout: "", stderr: "boom" }, { code: 0, stdout: "not json", stderr: "" }]) {
    assert.equal(await bridgeProfile(fakeRun(listing).run, { machine: "sgbox" }), "herdr-bridge");
  }
});

test("profiles that cannot be listed mean the default profile", async () => {
  assert.equal(await bridgeProfile(fakeRun({ code: 1, stdout: "", stderr: "boom" }).run), null);
  assert.equal(await bridgeProfile(fakeRun({ code: 0, stdout: "not json", stderr: "" }).run), null);
});

test("withProfile puts the profile before a command's arguments, and leaves them alone without one", () => {
  assert.deepEqual(withProfile("herdr-bridge", ["event", "consume", "x"]), ["--profile", "herdr-bridge", "event", "consume", "x"]);
  assert.deepEqual(withProfile(null, ["event", "consume", "x"]), ["event", "consume", "x"]);
});
