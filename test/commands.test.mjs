import test from "node:test";
import assert from "node:assert/strict";
import { AGENTS, launchArgs, parseCommand, planCommand, planTopicRestart, usage } from "../lib/commands.mjs";
import { createModel } from "../lib/policy.mjs";

const OWNER = "ou_me";
const catalog = { projects: { myapp: { machine: "devbox", folder: "~/code/myapp" }, herdr: { machine: null, folder: "~/.config/herdr-app" } }, default: null };
const withDefault = { ...catalog, default: "myapp" };

function setup() {
  return createModel({
    version: 1,
    chat_id: "oc_chat",
    terminals: { "devbox/t1s": { root_message_id: "om_root", title: "x", notified_status_ms: 5, latest_card: null, ended: false } },
    handled_message_ids: [],
  });
}
const post = (content, extra = {}) => ({
  message_id: "om_new", chat_id: "oc_chat", chat_type: "group", sender_id: OWNER, message_type: "text",
  content, mentions: [{ name: "Herdr Bot" }], root_id: "", ...extra,
});
const dm = (content, extra = {}) => post(content, { chat_id: "oc_dm", chat_type: "p2p", mentions: [], ...extra });

test("parseCommand splits agent, project and task", () => {
  assert.deepEqual(parseCommand("/codex myapp 修一下登录页\n再跑测试"), {
    name: "codex", project: "myapp", task: "修一下登录页\n再跑测试", rest: "myapp 修一下登录页\n再跑测试",
  });
  assert.deepEqual(parseCommand("  /help "), { name: "help", project: null, task: "", rest: "" });
  assert.deepEqual(parseCommand("/pi myapp"), { name: "pi", project: "myapp", task: "", rest: "myapp" });
  assert.deepEqual(parseCommand("/pi\nmyapp\n  看看"), { name: "pi", project: "myapp", task: "看看", rest: "myapp\n  看看" });
  assert.equal(parseCommand("帮我看看"), null);
  assert.equal(parseCommand("/"), null);
});

test("the four agents start with fixed commands", () => {
  assert.deepEqual(AGENTS, {
    codex: ["codex", "--no-daemon"], claude: ["claude"], pi: ["pi"], agy: ["agy", "--dangerously-skip-permissions"],
  });
});

test("a command posted outside any agent topic becomes a spawn", () => {
  const m = setup();
  assert.deepEqual(planCommand(m, post("@Herdr Bot /codex myapp 修一下登录页的 bug"), OWNER, catalog), {
    type: "spawn", replyTo: "om_new", agent: "codex", argv: ["codex", "--no-daemon"],
    project: "myapp", machine: "devbox", folder: "~/code/myapp", task: "修一下登录页的 bug", prompt: "修一下登录页的 bug", defaulted: false, p2p: false,
  });
  assert.deepEqual(m.persisted.handled_message_ids, ["om_new"]);
  assert.deepEqual(planCommand(m, post("@Herdr Bot /codex myapp 修一下登录页的 bug"), OWNER, catalog), { type: "ignore" });
});

test("a local project spawns with machine null; rich-text posts work too", () => {
  const a = planCommand(setup(), post("/pi herdr 看看日志", { message_type: "post" }), OWNER, catalog);
  assert.equal(a.type, "spawn");
  assert.equal(a.machine, null);
  assert.deepEqual(a.argv, ["pi"]);
});

test("/agy starts agy without permission prompts and hands it the task with --prompt-interactive", () => {
  const a = planCommand(setup(), post("/agy myapp 看一下这个问题：\n请求 id: req-1"), OWNER, catalog);
  assert.deepEqual(a.argv, ["agy", "--dangerously-skip-permissions", "--prompt-interactive", "看一下这个问题：\n请求 id: req-1"]);
  assert.equal(a.task, null);
});

test("codex, claude and pi get the task as their first message", () => {
  for (const name of ["codex", "claude", "pi"]) {
    const a = planCommand(setup(), post(`/${name} myapp 看看日志`), OWNER, catalog);
    assert.deepEqual(a.argv, AGENTS[name]);
    assert.equal(a.task, "看看日志");
  }
});

test("help, unknown agents, unknown projects and missing tasks reply with usage", () => {
  const help = planCommand(setup(), post("/help"), OWNER, catalog);
  assert.equal(help.type, "reject");
  assert.equal(help.reason, usage(catalog.projects, null));
  assert.match(planCommand(setup(), post("/bash myapp ls"), OWNER, catalog).reason, /^不认识的命令 \/bash。/);
  assert.match(planCommand(setup(), post("/codex nope 做点事"), OWNER, catalog).reason, /^没有登记项目 nope。/);
  assert.match(planCommand(setup(), post("/codex constructor 做点事"), OWNER, catalog).reason, /^没有登记项目 constructor。/);
  assert.match(planCommand(setup(), post("/codex myapp"), OWNER, catalog).reason, /^请写上任务。/);
  assert.equal(planCommand(setup(), post("/codex"), OWNER, catalog).reason, usage(catalog.projects, null));
});

test("with a default project, a command without a registered project starts there with the whole text as the task", () => {
  assert.deepEqual(planCommand(setup(), post("@Herdr Bot /codex 修一下登录页的 bug"), OWNER, withDefault), {
    type: "spawn", replyTo: "om_new", agent: "codex", argv: ["codex", "--no-daemon"],
    project: "myapp", machine: "devbox", folder: "~/code/myapp", task: "修一下登录页的 bug", prompt: "修一下登录页的 bug", defaulted: true, p2p: false,
  });
  const multi = planCommand(setup(), post("/codex fix the login\npage"), OWNER, withDefault);
  assert.equal(multi.task, "fix the login\npage");
  assert.equal(multi.defaulted, true);
  assert.equal(planCommand(setup(), post("/codex constructor 做点事"), OWNER, withDefault).task, "constructor 做点事");
});

test("with a default project, a registered project still wins and a bare command still needs a task", () => {
  const named = planCommand(setup(), post("/pi herdr 看看日志"), OWNER, withDefault);
  assert.equal(named.project, "herdr");
  assert.equal(named.task, "看看日志");
  assert.equal(named.defaulted, false);
  assert.match(planCommand(setup(), post("/codex myapp"), OWNER, withDefault).reason, /^请写上任务。/);
  assert.equal(planCommand(setup(), post("/codex"), OWNER, withDefault).reason, usage(withDefault.projects, "myapp"));
  assert.equal(planCommand(setup(), post("/help"), OWNER, withDefault).reason, usage(withDefault.projects, "myapp"));
});

test("a broken project file is reported instead of starting anything", () => {
  assert.deepEqual(planCommand(setup(), post("/codex myapp 做点事"), OWNER, { projects: {}, error: "bad json" }), {
    type: "reject", replyTo: "om_new", reason: "项目配置有误：bad json",
  });
});

test("usage lists agents and projects, or says how to add projects", () => {
  assert.match(usage(catalog.projects), /\/codex、\/claude、\/pi、\/agy/);
  assert.match(usage(catalog.projects), /项目：myapp、herdr/);
  assert.match(usage({}), /还没有登记项目/);
  assert.match(usage(catalog.projects), /^用法：@机器人 \/<agent> <项目> <任务>/);
  assert.doesNotMatch(usage(catalog.projects), /默认项目/);
});

test("usage marks the project optional and names the default when there is one", () => {
  const text = usage(catalog.projects, "myapp");
  assert.match(text, /^用法：@机器人 \/<agent> \[项目\] <任务>/);
  assert.match(text, /不写项目时用默认项目 myapp。/);
});

test("usage says the mention is not needed in a private chat", () => {
  assert.match(usage(catalog.projects), /私聊里不用 @机器人/);
});

test("non-commands, other people, other chats and replies inside agent topics are ignored", () => {
  const m = setup();
  assert.deepEqual(planCommand(m, post("帮我看看"), OWNER, catalog), { type: "ignore" });
  assert.deepEqual(planCommand(m, post("/codex myapp x", { sender_id: "ou_other" }), OWNER, catalog), { type: "ignore" });
  assert.deepEqual(planCommand(m, post("/codex myapp x", { chat_id: "oc_other" }), OWNER, catalog), { type: "ignore" });
  assert.deepEqual(planCommand(m, post("/codex myapp x", { root_id: "om_root" }), OWNER, catalog), { type: "ignore" });
  assert.deepEqual(planCommand(m, post("/codex myapp x", { message_type: "image" }), OWNER, catalog), { type: "ignore" });
  assert.deepEqual(planCommand(m, null, OWNER, catalog), { type: "ignore" });
  assert.deepEqual(m.persisted.handled_message_ids, []);
});

test("a command in a private chat with the bot starts an agent too", () => {
  const m = setup();
  assert.deepEqual(planCommand(m, dm("/agy myapp 看看日志"), OWNER, catalog), {
    type: "spawn", replyTo: "om_new", agent: "agy", argv: ["agy", "--dangerously-skip-permissions", "--prompt-interactive", "看看日志"],
    project: "myapp", machine: "devbox", folder: "~/code/myapp", task: null, prompt: "看看日志", defaulted: false, p2p: true,
  });
  assert.deepEqual(m.persisted.handled_message_ids, ["om_new"]);
  assert.deepEqual(planCommand(m, dm("/agy myapp 看看日志"), OWNER, catalog), { type: "ignore" });
  const mentioned = planCommand(setup(), dm("@Bot /codex 你的工作空间是什么", { mentions: [{ name: "Bot" }] }), OWNER, withDefault);
  assert.equal(mentioned.type, "spawn");
  assert.equal(mentioned.task, "你的工作空间是什么");
  assert.equal(mentioned.p2p, true);
});

test("plain text in a private chat gets a hint; other people and other groups are still ignored", () => {
  const m = setup();
  const hint = planCommand(m, dm("你好"), OWNER, withDefault);
  assert.equal(hint.type, "reject");
  assert.equal(hint.replyTo, "om_new");
  assert.match(hint.reason, /^私聊里只认命令。要和已经开着的 agent 说话，请在群里它的话题里回复。\n用法：/);
  assert.deepEqual(planCommand(m, dm("你好"), OWNER, withDefault), { type: "ignore" });
  assert.deepEqual(planCommand(setup(), dm("/codex myapp x", { sender_id: "ou_other" }), OWNER, catalog), { type: "ignore" });
  assert.deepEqual(planCommand(setup(), dm("你好", { sender_id: "ou_other" }), OWNER, catalog), { type: "ignore" });
  assert.deepEqual(planCommand(setup(), post("/codex myapp x", { chat_id: "oc_other_group" }), OWNER, catalog), { type: "ignore" });
  assert.deepEqual(planCommand(setup(), post("你好"), OWNER, catalog), { type: "ignore" });
});

test("a command whose root is itself (a new topic) is still a command", () => {
  assert.equal(planCommand(setup(), post("/codex myapp x", { root_id: "om_new" }), OWNER, catalog).type, "spawn");
});

test("launchArgs puts agy's task behind --prompt-interactive and leaves the others' to herdr-app", () => {
  assert.deepEqual(launchArgs("agy", "x"), { argv: ["agy", "--dangerously-skip-permissions", "--prompt-interactive", "x"], task: null });
  assert.deepEqual(launchArgs("codex", "x"), { argv: ["codex", "--no-daemon"], task: "x" });
});

const inTopic = (content, extra = {}) => post(content, { message_id: "om_again", root_id: "om_root", ...extra });
const running = (m, status = { state: "working", app: "agy", msg: "", kind: null }) => {
  m.live.set("devbox/t1s", { status, statusMs: 9, where: null, name: null });
  return m;
};

test("in a topic whose agent is gone, /<agent> restarts it there with the rest as extra words", () => {
  const m = setup();
  assert.deepEqual(planTopicRestart(m, inTopic("@Bot /agy 重新看一下", { mentions: [{ name: "Bot" }] }), OWNER), {
    type: "restart", address: "devbox/t1s", replyTo: "om_again", agent: "agy", extra: "重新看一下",
  });
  assert.deepEqual(m.persisted.handled_message_ids, ["om_again"]);
  assert.deepEqual(planTopicRestart(m, inTopic("/agy 重新看一下"), OWNER), { type: "ignore" });
  assert.equal(planTopicRestart(setup(), inTopic("/codex"), OWNER).extra, "");
  assert.equal(planTopicRestart(running(setup(), null), inTopic("/pi 接着做"), OWNER).type, "restart"); // a bare shell
  const ended = setup();
  ended.persisted.terminals["devbox/t1s"].ended = true;
  running(ended);
  assert.equal(planTopicRestart(ended, inTopic("/pi 接着做"), OWNER).type, "restart");
});

test("while the topic's agent runs, /<agent> and other slash text go to it as before", () => {
  const m = running(setup());
  assert.deepEqual(planTopicRestart(m, inTopic("/agy 重新看一下"), OWNER), { type: "ignore" });
  assert.deepEqual(m.persisted.handled_message_ids, []);
  assert.deepEqual(planTopicRestart(setup(), inTopic("/compact"), OWNER), { type: "ignore" });
  assert.deepEqual(planTopicRestart(setup(), inTopic("重新看一下"), OWNER), { type: "ignore" });
});

test("restarts only come from the owner, in the group, inside a known topic", () => {
  assert.deepEqual(planTopicRestart(setup(), inTopic("/agy x", { sender_id: "ou_other" }), OWNER), { type: "ignore" });
  assert.deepEqual(planTopicRestart(setup(), inTopic("/agy x", { chat_id: "oc_other" }), OWNER), { type: "ignore" });
  assert.deepEqual(planTopicRestart(setup(), inTopic("/agy x", { root_id: "om_unknown" }), OWNER), { type: "ignore" });
  assert.deepEqual(planTopicRestart(setup(), inTopic("/agy x", { message_type: "image" }), OWNER), { type: "ignore" });
  assert.deepEqual(planTopicRestart(setup(), null, OWNER), { type: "ignore" });
});
