// Turns "@机器人 /<agent> <project> <task>" posted outside any agent topic, or "/<agent> ..." in the
// owner's private chat with the bot, into a spawn action.
// The agent comes from a fixed list and the folder from registered projects; the task is only the
// agent's first message, never a shell command. With a default project, a first word that is not a
// registered project is part of the task. Only mutates persisted.handled_message_ids. No I/O.
import { isGone, noAgent, remember, stripMentions } from "./actions.mjs";

export const AGENTS = {
  codex: ["codex", "--no-daemon"],
  claude: ["claude"],
  pi: ["pi"],
  agy: ["agy", "--dangerously-skip-permissions"],
};
// agy reads a first prompt only from --prompt-interactive; the others take it as a positional
// argument, which herdr-app adds from `task`.
const TASK_FLAGS = { agy: "--prompt-interactive" };
const IGNORE = { type: "ignore" };

// What herdr-app gets for an agent and its task: argv, plus `task` when herdr-app should add it.
export function launchArgs(agent, prompt) {
  const flag = TASK_FLAGS[agent];
  return flag ? { argv: [...AGENTS[agent], flag, prompt], task: null } : { argv: [...AGENTS[agent]], task: prompt };
}
const reply = (replyTo, reason) => ({ type: "reject", replyTo, reason });

// rest is everything after the command name; project and task split it at the first whitespace.
export function parseCommand(text) {
  const m = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(String(text ?? "").trim());
  if (!m) return null;
  const rest = (m[2] ?? "").trim();
  const words = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
  return { name: m[1], project: words?.[1] ?? null, task: (words?.[2] ?? "").trim(), rest };
}

export function usage(projects, defaultProject = null) {
  const names = Object.keys(projects ?? {});
  return [
    `用法：@机器人 /<agent> ${defaultProject ? "[项目]" : "<项目>"} <任务>（私聊里不用 @机器人）`,
    `agent：${Object.keys(AGENTS).map((a) => `/${a}`).join("、")}`,
    names.length ? `项目：${names.join("、")}` : "还没有登记项目：在 ~/.config/herdr-feishu-bridge/projects.json 里添加。",
    ...(defaultProject ? [`不写项目时用默认项目 ${defaultProject}。`] : []),
    "例：@机器人 /codex myapp 修一下登录页的 bug",
  ].join("\n");
}

const insideAgentTopic = (persisted, ev) =>
  Boolean(ev.root_id) && ev.root_id !== ev.message_id &&
  Object.values(persisted.terminals).some((t) => t.root_message_id === ev.root_id);

export function planCommand(model, ev, owner, catalog) {
  const p = model.persisted;
  if (!ev || ev.sender_id !== owner || !ev.message_id) return IGNORE;
  const p2p = ev.chat_type === "p2p";
  if (!p2p && ev.chat_id !== p.chat_id) return IGNORE;
  if (!p2p && insideAgentTopic(p, ev)) return IGNORE; // a reply to that agent, handled by planThreadMessage
  if (ev.message_type !== "text" && ev.message_type !== "post") return IGNORE;
  const cmd = parseCommand(stripMentions(ev.content, ev.mentions));
  if ((!cmd && !p2p) || p.handled_message_ids.includes(ev.message_id)) return IGNORE;
  remember(p, ev.message_id);

  const replyTo = ev.message_id;
  if (catalog?.error) return reply(replyTo, `项目配置有误：${catalog.error}`);
  const projects = catalog?.projects ?? {};
  const fallback = catalog?.default && Object.hasOwn(projects, catalog.default) ? catalog.default : null;
  const help = usage(projects, fallback);
  if (!cmd) return reply(replyTo, `私聊里只认命令。要和已经开着的 agent 说话，请在群里它的话题里回复。\n${help}`);
  if (cmd.name === "help") return reply(replyTo, help);
  if (!Object.hasOwn(AGENTS, cmd.name)) return reply(replyTo, `不认识的命令 /${cmd.name}。\n${help}`);
  if (!cmd.project) return reply(replyTo, help);
  const named = Object.hasOwn(projects, cmd.project);
  if (!named && !fallback) return reply(replyTo, `没有登记项目 ${cmd.project}。\n${help}`);
  const project = named ? cmd.project : fallback;
  const task = named ? cmd.task : cmd.rest;
  if (!task) return reply(replyTo, `请写上任务。\n${help}`);
  const { machine, folder } = projects[project];
  return {
    type: "spawn", replyTo, agent: cmd.name, ...launchArgs(cmd.name, task),
    project, machine, folder, prompt: task, defaulted: !named, p2p,
  };
}

// "/<agent> [more words]" in a topic whose agent has exited or ended starts a new one that takes the
// topic over. While the agent runs, the same text goes to it (planThreadMessage), e.g. its own /compact.
export function planTopicRestart(model, ev, owner) {
  const p = model.persisted;
  if (!ev || ev.chat_id !== p.chat_id || ev.sender_id !== owner || !ev.root_id || !ev.message_id) return IGNORE;
  if (ev.message_type !== "text" && ev.message_type !== "post") return IGNORE;
  if (p.handled_message_ids.includes(ev.message_id)) return IGNORE;
  const hit = Object.entries(p.terminals).find(([, t]) => t.root_message_id === ev.root_id);
  if (!hit) return IGNORE;
  const [address, topic] = hit;
  if (!isGone(model, address, topic) && !noAgent(model, address)) return IGNORE;
  const cmd = parseCommand(stripMentions(ev.content, ev.mentions));
  if (!cmd || !Object.hasOwn(AGENTS, cmd.name)) return IGNORE;
  remember(p, ev.message_id);
  return { type: "restart", address, replyTo: ev.message_id, agent: cmd.name, extra: cmd.rest };
}
