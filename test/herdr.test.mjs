import test from "node:test";
import assert from "node:assert/strict";
import { createHerdr } from "../lib/herdr.mjs";

const OPENED = { code: 0, stdout: '{ "space": "sp1", "tab": "tb1", "terminal": "devbox/t50" }\n', stderr: "" };
const DEVBOX_HOME = { code: 0, stdout: "/home/me", stderr: "" };

// Answers `hc exec` (remote home) and `herdr-app do` (open space) separately.
function fakeRun({ home = DEVBOX_HOME, opened = OPENED } = {}) {
  const calls = [];
  const run = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    return cmd === "hc" ? home : opened;
  };
  return { run, calls, spec: (i = calls.length - 1) => JSON.parse(calls[i].args[2]) };
}
const space = { name: "myapp · codex", folder: "~/code/myapp", machine: "devbox", argv: ["codex", "--no-daemon"], task: "--help 修 bug" };

test("openAgentSpace opens an unfocused space with one JSON argument and returns the terminal", async () => {
  const f = fakeRun();
  assert.equal(await createHerdr(f.run).openAgentSpace(space), "devbox/t50");
  const open = f.calls.at(-1);
  assert.equal(open.cmd, "herdr-app");
  assert.deepEqual(open.args.slice(0, 2), ["do", "space.new"]);
  assert.equal(open.args.length, 3);
  assert.deepEqual(f.spec(), {
    name: "myapp · codex", folder: "/home/me/code/myapp", argv: ["codex", "--no-daemon"], task: "--help 修 bug", focus: false, machine: "devbox",
  });
});

test("an agent whose task is already in argv opens with no task field", async () => {
  const f = fakeRun();
  const argv = ["agy", "--dangerously-skip-permissions", "--prompt-interactive", "修 bug"];
  await createHerdr(f.run).openAgentSpace({ ...space, argv, task: null });
  assert.deepEqual(f.spec().argv, argv);
  assert.equal("task" in f.spec(), false);
});

test("a remote home is asked for once per machine through hc", async () => {
  const f = fakeRun();
  const herdr = createHerdr(f.run);
  await herdr.openAgentSpace(space);
  await herdr.openAgentSpace({ ...space, folder: "~" });
  const asks = f.calls.filter((c) => c.cmd === "hc");
  assert.equal(asks.length, 1);
  assert.deepEqual(asks[0].args, ["exec", "--on", "devbox", "--", "sh", "-c", 'printf %s "$HOME"']);
  assert.equal(f.spec().folder, "/home/me");
});

test("local folders use this computer's home; absolute and relative folders resolve too", async () => {
  const f = fakeRun();
  const herdr = createHerdr(f.run, { localHome: "/Users/me" });
  await herdr.openAgentSpace({ ...space, machine: null });
  assert.equal(f.spec().folder, "/Users/me/code/myapp");
  assert.equal("machine" in f.spec(), false);
  await herdr.openAgentSpace({ ...space, machine: null, folder: "/srv/app" });
  assert.equal(f.spec().folder, "/srv/app");
  await herdr.openAgentSpace({ ...space, machine: null, folder: "code/x" });
  assert.equal(f.spec().folder, "/Users/me/code/x");
  assert.equal(f.calls.filter((c) => c.cmd === "hc").length, 0);
});

test("an unreachable remote home is an error, and nothing is opened", async () => {
  const f = fakeRun({ home: { code: 3, stdout: "", stderr: "machine devbox is not connected" } });
  await assert.rejects(createHerdr(f.run).openAgentSpace(space), /cannot find the home folder on devbox: machine devbox is not connected/);
  assert.equal(f.calls.filter((c) => c.cmd === "herdr-app").length, 0);
});

test("errors from herdr-app are thrown with its message", async () => {
  const local = { ...space, machine: null };
  const fail = (opened) => createHerdr(fakeRun({ opened }).run, { localHome: "/Users/me" }).openAgentSpace(local);
  await assert.rejects(fail({ code: 1, stdout: '{ "error": "no window" }', stderr: "" }), /no window/);
  await assert.rejects(fail({ code: 0, stdout: "{}", stderr: "" }), /herdr-app did not return a terminal/);
  await assert.rejects(fail({ code: -1, stdout: "", stderr: "spawn herdr-app ENOENT" }), /ENOENT/);
});

test("a window that answers too late may still open the space: the error says what to look for", async () => {
  const f = fakeRun({ opened: { code: 1, stdout: '{ "error": "the window did not answer" }', stderr: "" } });
  const err = await createHerdr(f.run).openAgentSpace(space).catch((e) => e);
  assert.match(err.message, /the window did not answer/);
  assert.deepEqual(err.late, { machine: "devbox", folder: "/home/me/code/myapp", argv: ["codex", "--no-daemon", "--help 修 bug"] });
});

test("herdr-app running out of time is late too; an agent with its task in argv is looked for by argv alone", async () => {
  const f = fakeRun({ opened: { code: -1, stdout: "", stderr: "\n[run] timed out after 60000 ms" } });
  const argv = ["agy", "--dangerously-skip-permissions", "--prompt-interactive", "修 bug"];
  const err = await createHerdr(f.run, { localHome: "/Users/me" }).openAgentSpace({ ...space, machine: null, argv, task: null }).catch((e) => e);
  assert.match(err.message, /timed out/);
  assert.deepEqual(err.late, { machine: null, folder: "/Users/me/code/myapp", argv });
});

test("other herdr-app errors are not late", async () => {
  const f = fakeRun({ opened: { code: 1, stdout: '{ "error": "no window" }', stderr: "" } });
  const err = await createHerdr(f.run).openAgentSpace(space).catch((e) => e);
  assert.equal(err.late, undefined);
});
