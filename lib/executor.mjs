// lib/executor.mjs
// Carries out actions from policy.mjs and actions.mjs against hc and Feishu, and saves state.
import { createHash } from "node:crypto";
import { collapsedCard, endedText, keysLabel, oneLine, restartHint, rootCard, statusCard } from "./cards.mjs";
import { launchArgs, placeOf } from "./commands.mjs";
import { lastLines } from "./hc.mjs";
import { shownAddress } from "./here.mjs";
import { LATE_LAUNCH_MS, bridgeOf, launchTitle, takeBack } from "./policy.mjs";
import { readAgyAnswer } from "./agy-session.mjs";
import { readCodexAnswer } from "./codex-session.mjs";
import { readPiAnswer } from "./pi-session.mjs";
import { extractReply, markdownReply } from "./reply.mjs";
import { machineOf } from "./sessions.mjs";

const REPLY_STATES = new Set(["done", "error"]); // a blocked card shows the screen, where the choices are
// How long after a reminder could not be sent it is tried again; after the last, it is given up.
const RETRY_AFTER_MS = [30_000, 120_000, 600_000];
const DELIVERED = "OK"; // the reaction on words that reached the terminal
const NO_REACTIONS = /permission|scope|access denied|forbidden/i;
const SENT_KEPT = 8; // how many presses and replies a card lists
const SENT_CHARS = 40;
const ARROWS = new Set(["up", "down"]);
const REDRAW_MS = 300; // for the agent to draw its menu again after an arrow key

// Agents whose answers are read from their own session records, by the app name they report to Herdr.
// Their records hold the answer as written, in full; the terminal is the fallback.
const SESSION_READERS = {
  pi: { read: readPiAnswer, name: "pi" },
  codex: { read: readCodexAnswer, name: "codex" },
  antigravity: { read: readAgyAnswer, name: "agy" },
};

export function idempotencyKey(...parts) {
  const key = ["hb", ...parts].join("-").replace(/[^A-Za-z0-9_-]/g, "_");
  if (key.length <= 50) return key;
  const digest = createHash("sha1").update(key).digest("hex").slice(0, 16);
  return `${key.slice(0, 33)}-${digest}`;
}

// Whether a topic starts with the bridge's own card, which can be changed. A topic started by a
// command in the group starts with that command. Topics saved before root_card: only Feishu-started
// ones began with a command.
const ownRoot = (topic) => topic.root_card ?? !topic.launch;

// A place inside a sentence: "本机 ~/x" follows the words before it directly, "devbox:~/x" after a space.
const spaced = (place) => (place.startsWith("本机") ? `${place} ` : ` ${place} `);

// How long after a machine's own bridge ended this bridge waits before it reminds of that machine's
// agents: a bridge that is only being restarted is back by then, and a machine that is shutting
// down has ended its agents, so neither gets a burst of reminders.
export const TAKE_BACK_AFTER_MS = 30_000;

// What a start on a machine with a bridge of its own is told: that bridge sends the reminders.
const elsewhere = (machine) => `${machine} 上有自己的桥，它的提醒会发在那边的群里。`;

// `later(ms, task)` runs a task after a wait; the bridge puts it on its queue, behind what is running.
const timer = (ms, task) => setTimeout(task, ms).unref();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createExecutor({ model, hc, lark, store, herdr, log, now = Date.now, later = timer, sleep = wait }) {
  const topics = () => model.persisted.terminals;
  const save = () => store.save(model.persisted);
  // The topic's first card. `topic.folder` is kept by policy.mjs from the terminal's live folder.
  const topicCard = (address, topic, latest = topic.latest_card, handed = null) => rootCard({
    address, title: topic.title, detail: topic.detail, latest, ended: topic.ended, handed,
    task: topic.launch?.prompt, folder: topic.folder || topic.launch?.folder,
  });

  // Changes a card that was already sent. A card that cannot be changed (deleted, too old, Feishu
  // down) is logged, so it never stops the changes after it.
  async function patchQuietly(messageId, card, what) {
    try {
      await lark.patchCard(messageId, card);
    } catch (err) {
      log(`${what} not updated: ${err.message}`);
    }
  }

  // Shows the topic's state on its first card, when the bridge sent that card.
  async function refreshRoot(address) {
    const topic = topics()[address];
    if (!topic?.root_message_id || !ownRoot(topic)) return;
    await patchQuietly(topic.root_message_id, topicCard(address, topic), `topic card of ${address}`);
  }

  // The agent's whole answer for a done or error card: from its session record when it has a reader,
  // otherwise (or when that fails) from the terminal, found by the status message.
  async function answerOf(address, status, statusMs, text) {
    const reader = SESSION_READERS[status.app];
    if (reader) {
      const answer = await reader.read(hc, address, statusMs).catch((err) => {
        log(`no ${reader.name} answer for ${address}: ${err?.message || err}`);
        return null;
      });
      if (answer) return { text: markdownReply(answer, reader.name), markdown: true, raw: answer };
    }
    const said = extractReply(text, status.msg);
    return said ? { text: said, markdown: false, raw: said } : null;
  }

  async function notify({ address, status, statusMs }) {
    const topic = topics()[address];
    const text = await hc.readText(address).catch(() => "");
    const screen = lastLines(text);
    const reply = REPLY_STATES.has(status.state) ? await answerOf(address, status, statusMs, text) : null;
    // What the agent said, for the topic card, when its status has no message (pi, codex).
    const preview = !status.msg && reply ? oneLine(reply.raw) || null : null;
    // The card's screen and answer are kept until it is collapsed, so its collapsed form still shows
    // them; its kind, so the card can be drawn again when something is sent from it.
    const latest = {
      state: status.state, msg: status.msg, kind: status.kind ?? null, preview, status_ms: statusMs, resolved: false,
      screen: reply ? null : screen || null, reply: reply ? { text: reply.text, markdown: reply.markdown } : null,
    };
    let opened = false;
    if (!topic.root_message_id) {
      topic.root_message_id = await lark.sendCard(
        model.persisted.chat_id,
        topicCard(address, topic, latest),
        idempotencyKey("root", model.persisted.chat_id, address),
      );
      topic.root_card = true;
      opened = true;
      await save();
    }
    const messageId = await lark.replyCard(
      topic.root_message_id,
      statusCard({ address, title: topic.title, status, screen, reply }),
      idempotencyKey("st", address, String(statusMs)),
    );
    const previous = topic.latest_card;
    topic.latest_card = { message_id: messageId, ...latest };
    await save();
    if (previous && !previous.resolved) {
      await patchQuietly(
        previous.message_id,
        collapsedCard({
          title: topic.title, state: previous.state, msg: previous.msg, label: "已被新提醒取代",
          screen: previous.screen, reply: previous.reply, sent: previous.sent,
        }),
        `earlier card of ${address}`,
      );
    }
    if (!opened) await refreshRoot(address);
  }

  // Sends a reminder; one that Feishu did not take is tried again later. Until it is out it does not
  // count as sent, so a snapshot (after a restart, say) sends it too.
  async function remind(action, attempt = 0) {
    const { address, statusMs } = action;
    try {
      await notify(action);
    } catch (err) {
      const topic = topics()[address];
      if (topic && topic.notified_status_ms === statusMs) topic.notified_status_ms = topic.latest_card?.status_ms ?? null;
      const after = RETRY_AFTER_MS[attempt];
      if (after == null) {
        log(`notify ${address} failed: ${err.message}; giving up`);
      } else {
        log(`notify ${address} failed: ${err.message}; trying again in ${after / 1000} s`);
        later(after, () => retry(action, attempt + 1));
      }
      await save();
    }
  }

  // Nothing to send when the agent has moved on, or the reminder got out another way meanwhile.
  async function retry(action, attempt) {
    const { address, statusMs } = action;
    const topic = topics()[address];
    if (!topic || topic.ended || model.live.get(address)?.statusMs !== statusMs || topic.latest_card?.status_ms === statusMs) return;
    topic.notified_status_ms = statusMs;
    await remind(action, attempt);
  }

  // `state` is what the agent is doing now (null: it exited), for the topic card's color.
  async function collapseLatest(address, label, { root = true, state } = {}) {
    const topic = topics()[address];
    const card = topic?.latest_card;
    if (!card || card.resolved) return;
    const { screen = null, reply = null, sent = null } = card;
    delete card.screen; // shown on the collapsed card; no longer needed in state.json
    delete card.reply;
    delete card.sent;
    card.resolved = true;
    card.label = label;
    if (state !== undefined) card.resolved_state = state;
    await save();
    await patchQuietly(
      card.message_id,
      collapsedCard({ title: topic.title, state: card.state, msg: card.msg, label, screen, reply, sent }),
      `card of ${address}`,
    );
    if (root) await refreshRoot(address);
  }

  // Shows a topic's new name on its first card.
  async function retitle({ address }) {
    await save();
    await refreshRoot(address);
  }

  // The cards first: they must lose their buttons even when the words cannot be posted.
  async function end({ address }) {
    const topic = topics()[address];
    await save();
    await collapseLatest(address, "已结束", { root: false });
    await refreshRoot(address);
    const text = `${endedText(address)}${restartHint(Boolean(topic.launch?.prompt))}`;
    await lark.replyText(topic.root_message_id, text, idempotencyKey("end", address));
  }

  // A machine's own bridge took this topic over, and policy.mjs has dropped it from the state: its
  // latest card loses its buttons, and both it and the topic's first card say who has the agent now.
  // Nothing is posted: a machine hands over all its topics at once.
  async function handover({ address, machine, topic }) {
    await save();
    const label = `已由 ${machine} 上的桥接管`;
    const card = topic.latest_card;
    if (card && !card.resolved) {
      const { state, msg, screen = null, reply = null, sent = null } = card;
      await patchQuietly(card.message_id, collapsedCard({ title: topic.title, state, msg, label, screen, reply, sent }), `card of ${address}`);
    }
    if (!ownRoot(topic)) return;
    await patchQuietly(topic.root_message_id, topicCard(address, topic, card, label), `topic card of ${address}`);
  }

  // Confirms words typed in a topic with a reaction on them: nothing new to read, no notification.
  // A bot that may not react is not asked again.
  let reactions = true;
  async function react(messageId) {
    if (!reactions) return false;
    try {
      await lark.react(messageId, DELIVERED);
      return true;
    } catch (err) {
      if (NO_REACTIONS.test(err.message)) {
        reactions = false;
        log(`the bot may not add reactions (${err.message}); confirming with replies instead`);
      }
      return false;
    }
  }

  // Confirms a press or a reply made on a card on that card: what was sent and when, so the topic
  // keeps what you answered without a message for it. After an arrow key the card also shows the
  // screen as it is now, where the choice has moved.
  async function noteOnCard(address, messageId, cmd) {
    const topic = topics()[address];
    const card = topic?.latest_card;
    if (!card || card.resolved || card.message_id !== messageId) return false;
    const text = cmd.kind === "keys" ? keysLabel(cmd.keys) : `「${oneLine(cmd.text, SENT_CHARS)}」`;
    card.sent = [...(card.sent ?? []), { text, at: now() }].slice(-SENT_KEPT);
    if (card.screen && cmd.kind === "keys" && cmd.keys.every((key) => ARROWS.has(key))) {
      await sleep(REDRAW_MS);
      card.screen = lastLines(await hc.readText(address).catch(() => "")) || card.screen;
    }
    await save();
    // Cards saved before their kind was kept: the agent is still at the same prompt.
    const kind = card.kind !== undefined ? card.kind : model.live.get(address)?.status?.kind ?? null;
    try {
      await lark.patchCard(messageId, statusCard({
        title: topic.title, status: { state: card.state, msg: card.msg, kind }, screen: card.screen, reply: card.reply, sent: card.sent,
      }));
      return true;
    } catch (err) {
      log(`card of ${address} not updated: ${err.message}`);
      return false;
    }
  }

  // `card`: the command came from a card's button or box, not from words typed in the topic.
  async function runCommand({ address, replyTo, cmd, card = false }) {
    await save();
    try {
      if (cmd.kind === "keys") await hc.keys(address, cmd.keys);
      else await hc.send(address, cmd.text, { force: cmd.force });
    } catch (err) {
      await lark.replyText(replyTo, `发送到 ${shownAddress(address)} 失败：${err.message}`);
      return;
    }
    const confirmed = card ? await noteOnCard(address, replyTo, cmd) : await react(replyTo);
    if (!confirmed) await lark.replyText(replyTo, `已发送到 ${shownAddress(address)}`);
  }

  // A late launch's terminal may already have a bare topic from policy.mjs, opened for a reminder
  // that is about to be sent: the new topic keeps that reminder's time, so it is not sent twice.
  const remindedAt = (address) => topics()[address]?.notified_status_ms ?? null;

  // The window gave up before the space opened, but it may still open: policy.mjs adopts the
  // terminal when it appears (an "adopt" action), and the launch finishes then.
  async function waitForLate(replyTo, what, err, launch) {
    model.launches.push({ ...launch, ...err.late, untilMs: launch.sinceMs + LATE_LAUNCH_MS });
    log(`${what}: ${err.message}; waiting for its terminal`);
    await lark.replyText(replyTo, `${what} 时 Herdr 窗口没有及时应答（${err.message}），它可能还在打开；开出来后会在这里回复。`);
  }

  // A command posted in the group becomes the new agent's topic (the thread it was posted in, when it
  // was a reply): its reminders are replies there. A command from the private chat gets a fresh topic
  // in the group instead.
  async function spawn(action) {
    const { replyTo, agent, argv, project, machine, folder, task } = action;
    await save();
    const sinceMs = now();
    let address;
    try {
      address = await herdr.openAgentSpace({ name: `${project} · ${agent}`, folder, machine, argv, task });
    } catch (err) {
      if (err.late) return waitForLate(replyTo, `启动 ${agent}`, err, { kind: "spawn", action, sinceMs });
      await lark.replyText(replyTo, `启动 ${agent} 失败：${err.message}`);
      return;
    }
    await finishSpawn(address, action);
  }

  async function finishSpawn(address, { replyTo, root = replyTo, agent, project, machine, folder, prompt, defaulted = false, p2p = false }) {
    const place = placeOf({ machine, folder });
    const where = defaulted ? `默认项目 ${project}（${place}）` : spaced(place);
    const theirs = bridgeOf(model, address);
    if (theirs) {
      await lark.replyText(replyTo, `已在${where}启动 ${agent}（${shownAddress(address)}）。${elsewhere(theirs)}`);
      return;
    }
    const launch = { project, agent, machine, folder, prompt };
    const { title, detail } = launchTitle(launch);
    const topic = {
      root_message_id: p2p ? null : root, root_card: p2p, title, detail, app: agent,
      notified_status_ms: remindedAt(address), latest_card: null, ended: false, launch,
    };
    topics()[address] = topic;
    await save();
    if (p2p) {
      const chatId = model.persisted.chat_id;
      try {
        topic.root_message_id = await lark.sendCard(chatId, topicCard(address, topic), idempotencyKey("root", chatId, address));
        await save();
      } catch (err) {
        log(`topic for ${address} not opened yet: ${err.message}`); // the first reminder opens it
      }
    }
    const next = p2p ? `提醒会发在群里的「${title}」话题。` : "之后的提醒会发在这个话题里。";
    await lark.replyText(replyTo, `已在${where}启动 ${agent}（${shownAddress(address)}），${next}`);
  }

  // A new agent takes over a topic whose agent has exited: same folder, the topic's original task
  // (when it was started from Feishu) followed by the new words.
  async function restart({ address, replyTo, agent, extra }) {
    const old = topics()[address];
    if (!old) return;
    await save();
    const launch = old.launch ?? null;
    const prompt = [launch?.prompt, extra].filter(Boolean).join("\n\n");
    if (!prompt) {
      await lark.replyText(replyTo, `这个话题没有记下原来的任务，请在命令后面写上任务，比如 /${agent} 接着排查。`);
      return;
    }
    const machine = launch ? launch.machine : machineOf(address);
    let folder = launch?.folder;
    if (!folder) {
      try {
        folder = await hc.cwd(address);
      } catch (err) {
        await lark.replyText(replyTo, `找不到 ${shownAddress(address)} 原来的目录（${err.message}），请在群里或私聊里新发一条命令。`);
        return;
      }
    }
    const name = `${launch?.project ?? old.title} · ${agent}`;
    const handover = { address, replyTo, agent, machine, folder, prompt, launch, old };
    const sinceMs = now();
    let fresh;
    try {
      fresh = await herdr.openAgentSpace({ name, folder, machine, ...launchArgs(agent, prompt) });
    } catch (err) {
      if (err.late) return waitForLate(replyTo, `重新启动 ${agent}`, err, { kind: "restart", action: handover, sinceMs });
      await lark.replyText(replyTo, `重新启动 ${agent} 失败：${err.message}`);
      return;
    }
    await finishRestart(fresh, handover);
  }

  async function finishRestart(fresh, { address, replyTo, agent, machine, folder, prompt, launch, old }) {
    const where = spaced(placeOf({ machine, folder }));
    const theirs = bridgeOf(model, fresh);
    if (theirs) {
      await lark.replyText(replyTo, `已在${where}重新启动 ${agent}（${shownAddress(fresh)}）。${elsewhere(theirs)}`);
      return;
    }
    if (topics()[address] === old) {
      await collapseLatest(address, `已换成 ${shownAddress(fresh)}`, { root: false }); // retitle below shows the new agent
      delete topics()[address];
    }
    const project = launch?.project ?? null;
    topics()[fresh] = {
      root_message_id: old.root_message_id, root_card: ownRoot(old), title: old.title,
      detail: [agent, project].filter(Boolean).join(" · "), app: agent,
      notified_status_ms: remindedAt(fresh), latest_card: null, ended: false,
      launch: { project, agent, machine, folder, prompt: launch?.prompt || prompt },
    };
    await save();
    await retitle({ address: fresh }); // the topic card shows the new address
    await lark.replyText(replyTo, `已在${where}重新启动 ${agent}（${shownAddress(fresh)}），之后的提醒接着发在这个话题里。`);
  }

  async function perform(action) {
    if (!action || action.type === "ignore") return;
    try {
      switch (action.type) {
        case "notify":
          return await remind(action);
        case "resolve":
          return await collapseLatest(action.address, action.label, { state: action.state });
        case "end":
          return await end(action);
        case "handover":
          return await handover(action);
        case "takeback":
          later(TAKE_BACK_AFTER_MS, async () => {
            for (const next of takeBack(model, action.machine)) await perform(next);
          });
          return;
        case "run":
          return await runCommand(action);
        case "spawn":
          return await spawn(action);
        case "restart":
          return await restart(action);
        case "adopt": {
          const { kind, action: launch } = action.launch;
          log(`adopted ${action.address} for ${launch.replyTo}`);
          return kind === "restart" ? await finishRestart(action.address, launch) : await finishSpawn(action.address, launch);
        }
        case "retitle":
          return await retitle(action);
        case "reject":
          await save();
          return await lark.replyText(action.replyTo, action.reason);
        default:
          log(`unknown action ${action.type}`);
      }
    } catch (err) {
      log(`${action.type} ${action.address ?? action.replyTo ?? ""} failed: ${err.message}`);
    }
  }

  return { perform };
}
