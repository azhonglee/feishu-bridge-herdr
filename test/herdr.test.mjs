import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAUNCHER, createHerdr } from "../lib/herdr.mjs";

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

// A computer with no Herdr window (herdr-app is not installed): `herdr-app` cannot be started, and
// `hc run` answers with the new terminal's record, as hc 0.1.23 prints it.
const NO_APP = { code: -1, stdout: "", stderr: "Error: spawn herdr-app ENOENT" };
const started = (address, cwd) => ({ code: 0, stdout: `${JSON.stringify({ address, agent: "sh", cwd, state: "live", turn: 0 })}\n`, stderr: "" });

function windowless(ran = started("t9", "/Users/me/code/myapp")) {
  const calls = [];
  const run = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    if (cmd === "herdr-app") return NO_APP;
    return args[0] === "run" ? ran : DEVBOX_HOME;
  };
  // The `hc run` call, split at "--": hc's own options, then the command it starts.
  const hcRun = () => {
    const { args } = calls.find((c) => c.cmd === "hc" && c.args[0] === "run");
    return { options: args.slice(0, args.indexOf("--")), command: args.slice(args.indexOf("--") + 1) };
  };
  return { run, calls, hcRun };
}

test("where there is no Herdr window, the agent starts in an hc terminal that does not end with the bridge", async () => {
  const f = windowless();
  const address = await createHerdr(f.run, { localHome: "/Users/me" }).openAgentSpace({ ...space, machine: null });
  assert.equal(address, "t9");
  assert.deepEqual(f.hcRun().options, ["run", "--bg", "--no-parent", "--json", "--cwd", "/Users/me/code/myapp"]);
  assert.deepEqual(f.hcRun().command.slice(-3), ["codex", "--no-daemon", "--help 修 bug"]);
});

test("without a window, an agent on another machine starts there, in that machine's folder", async () => {
  const f = windowless(started("devbox/t9", "/home/me/code/myapp"));
  assert.equal(await createHerdr(f.run).openAgentSpace(space), "devbox/t9");
  assert.deepEqual(f.hcRun().options, ["run", "--bg", "--no-parent", "--json", "--cwd", "/home/me/code/myapp", "--on", "devbox"]);
});

test("without a window, an agent whose task is already in argv starts with that argv alone", async () => {
  const f = windowless();
  const argv = ["agy", "--dangerously-skip-permissions", "--prompt-interactive", "修 bug"];
  await createHerdr(f.run, { localHome: "/Users/me" }).openAgentSpace({ ...space, machine: null, argv, task: null });
  assert.deepEqual(f.hcRun().command.slice(-4), argv);
});

test("without a window, a start hc refuses is an error with hc's reason, and nothing to wait for", async () => {
  const refused = { code: 1, stdout: "", stderr: '{"error":{"hint":"check the program name and cwd","kind":"spawn_failed","message":"cannot start \\"sh\\": No such file or directory (os error 2)"}}' };
  const err = await createHerdr(windowless(refused).run, { localHome: "/Users/me" }).openAgentSpace({ ...space, machine: null }).catch((e) => e);
  assert.match(err.message, /spawn_failed: cannot start "sh"/);
  assert.equal(err.late, undefined);
});

test("without a window, a start that names no terminal is an error", async () => {
  const f = windowless({ code: 0, stdout: "{}\n", stderr: "" });
  await assert.rejects(createHerdr(f.run, { localHome: "/Users/me" }).openAgentSpace({ ...space, machine: null }), /hc run did not return a terminal/);
});

// The launcher is the command `hc run` starts; here it runs for real, with a home folder of its own.
function launch(argv, { shell = "/bin/sh", profile = "" } = {}) {
  const home = mkdtempSync(join(tmpdir(), "fb-home-"));
  writeFileSync(join(home, ".profile"), profile);
  return spawnSync("sh", ["-c", LAUNCHER, "sh", ...argv], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, SHELL: shell } });
}

test("the launcher hands the agent its arguments as they are: a task is never read as shell", () => {
  const r = launch(["printf", "%s|", "--help 修 bug", "a b", "$HOME; echo no", "it's"]);
  assert.equal(r.stdout, "--help 修 bug|a b|$HOME; echo no|it's|");
});

test("the launcher starts the agent from the user's login shell, so it has what their profile sets", () => {
  const r = launch(["sh", "-c", 'printf %s "$FB_FROM_PROFILE"'], { profile: "export FB_FROM_PROFILE=yes\n" });
  assert.equal(r.stdout, "yes");
});

test("the launcher starts the agent directly when it does not know the user's shell", () => {
  const r = launch(["printf", "%s|", "a b"], { shell: "/opt/odd/nu" });
  assert.equal(r.stdout, "a b|");
});

test("starting without a window is written to the log, once", async () => {
  const f = windowless();
  const logs = [];
  const herdr = createHerdr(f.run, { localHome: "/Users/me", log: (line) => logs.push(line) });
  await herdr.openAgentSpace({ ...space, machine: null });
  await herdr.openAgentSpace({ ...space, machine: null });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /herdr-app is not installed/);
});

test("a herdr-app that ran and failed for another reason is an error, not a start without a window", async () => {
  const f = fakeRun({ opened: { code: -1, stdout: "", stderr: "open ENOENT: no such file ~/x\n[run] timed out after 60000 ms" } });
  const err = await createHerdr(f.run, { localHome: "/Users/me" }).openAgentSpace({ ...space, machine: null }).catch((e) => e);
  assert.match(err.message, /timed out/);
  assert.equal(f.calls.filter((c) => c.cmd === "hc").length, 0);
});

for (const shell of ["/bin/bash", "/bin/zsh", "/bin/dash", "/bin/ksh"]) {
  test(`the launcher hands the agent its arguments as they are through ${shell}`, { skip: !existsSync(shell) }, () => {
    const r = launch(["printf", "%s|", "--help 修 bug", "a b", "$HOME; echo no", "it's"], { shell });
    assert.equal(r.stdout, "--help 修 bug|a b|$HOME; echo no|it's|");
  });
}
