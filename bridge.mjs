#!/usr/bin/env node
// bridge.mjs
// Feishu reminder bridge: hc agent status -> Feishu topic chat; Feishu replies -> terminals.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseJson, planCardAction, planThreadMessage } from "./lib/actions.mjs";
import { planCommand, planTopicRestart } from "./lib/commands.mjs";
import { createExecutor } from "./lib/executor.mjs";
import { createHc } from "./lib/hc.mjs";
import { parseHcLine } from "./lib/hc-events.mjs";
import { chatName, machineName } from "./lib/here.mjs";
import { createHerdr } from "./lib/herdr.mjs";
import { bridgeProfile, createLark, withProfile } from "./lib/lark.mjs";
import { createLog } from "./lib/log.mjs";
import { applyEvent, createModel, pruneTopics } from "./lib/policy.mjs";
import { loadProjects } from "./lib/projects.mjs";
import { run } from "./lib/run.mjs";
import { createStore } from "./lib/store.mjs";
import { supervise } from "./lib/supervise.mjs";

const EX_CONFIG = 78;
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;

async function main() {
  const store = createStore(process.env.FEISHU_BRIDGE_STATE_DIR || undefined);
  mkdirSync(store.dir, { recursive: true });
  const log = createLog(join(store.dir, "bridge.log"));

  // The Feishu app: the bridge's own lark-cli profile on a machine it was started on by name, or
  // where this computer keeps one; else lark-cli's default.
  const profile = await bridgeProfile(run, { named: process.env.FEISHU_BRIDGE_LARK_PROFILE || null, machine: machineName() });
  const lark = createLark(run, { profile });
  const hc = createHc(run);
  const owner = process.env.FEISHU_BRIDGE_OWNER || (await lark.ownerOpenId());
  if (!owner) {
    log(`cannot find your open_id: run \`lark-cli ${withProfile(profile, ["auth", "login"]).join(" ")}\` or set FEISHU_BRIDGE_OWNER`);
    process.exit(EX_CONFIG);
  }

  const model = createModel(await store.load());
  if (!model.persisted.chat_id) {
    try {
      model.persisted.chat_id = await lark.createTopicChat(chatName(), owner);
    } catch (err) {
      log(`cannot create the Feishu topic chat: ${err?.message || err}; fix it and run start.sh again`);
      process.exit(EX_CONFIG);
    }
    await store.save(model.persisted);
    log(`created topic chat ${model.persisted.chat_id}`);
  }

  const herdr = createHerdr(run, { log });
  const projectsFile = process.env.FEISHU_BRIDGE_PROJECTS || undefined;
  // Everything that changes the model runs one at a time, in order.
  let queue = Promise.resolve();
  const enqueue = (task) => {
    queue = queue.then(task).catch((err) => log(`queue error: ${err.stack || err}`));
  };
  const later = (ms, task) => setTimeout(() => enqueue(task), ms).unref();
  const executor = createExecutor({ model, hc, lark, store, herdr, log, later });

  // A message is first a reply to an agent's topic; otherwise it may be a /<agent> command, in the
  // group or in the owner's private chat with the bot.
  const onMessage = async (ev) => {
    const restart = planTopicRestart(model, ev, owner);
    if (restart.type !== "ignore") return executor.perform(restart);
    const replyAction = planThreadMessage(model, ev, owner);
    if (replyAction.type !== "ignore") return executor.perform(replyAction);
    let catalog;
    try {
      catalog = await loadProjects(projectsFile);
    } catch (err) {
      catalog = { projects: {}, default: null, error: err?.message || String(err) };
    }
    const action = planCommand(model, ev, owner, catalog);
    if (action.type === "ignore") log(`message ${ev?.message_id ?? "?"} (${ev?.chat_type ?? "?"} ${ev?.chat_id ?? "?"}) ignored`);
    return executor.perform(action);
  };
  const prune = async () => {
    const dropped = pruneTopics(model.persisted);
    await store.save(model.persisted);
    if (dropped) log(`pruned ${dropped} topic(s) that ended over a week ago`);
  };
  await prune();
  setInterval(() => enqueue(prune), PRUNE_EVERY_MS);

  const children = [
    supervise({
      name: "hc-events",
      cmd: "hc",
      args: ["events", "--json"],
      log,
      onLine: (line) =>
        enqueue(async () => {
          for (const action of applyEvent(model, parseHcLine(line))) await executor.perform(action);
        }),
    }),
    supervise({
      name: "card-actions",
      cmd: "lark-cli",
      args: withProfile(profile, ["event", "consume", "card.action.trigger", "--as", "bot"]),
      log,
      onLine: (line) => enqueue(() => executor.perform(planCardAction(model, parseJson(line), owner))),
    }),
    supervise({
      name: "messages",
      cmd: "lark-cli",
      args: withProfile(profile, ["event", "consume", "im.message.receive_v1", "--as", "bot"]),
      log,
      onLine: (line) => enqueue(() => onMessage(parseJson(line))),
    }),
  ];

  const shutdown = (signal) => {
    log(`received ${signal}; stopping`);
    for (const child of children) child.stop();
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  log(`feishu-bridge running; chat ${model.persisted.chat_id}; Feishu app: ${profile ? `lark-cli profile ${profile}` : "lark-cli's default"}`);
}

main().catch((err) => {
  console.error(err.stack || err);
  process.exit(1);
});
