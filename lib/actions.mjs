// Turns Feishu card clicks and topic messages into terminal commands.
// Only mutates persisted.handled_message_ids. No I/O.
import { ENTER_KEYS, KEY_BUTTONS, REPLY_INPUT, addressLabel, endedText, restartHint } from "./cards.mjs";

export const MAX_HANDLED = 200;
const ALLOWED_KEYS = new Set(KEY_BUTTONS.map((b) => b.key));
const IGNORE = { type: "ignore" };

export function parseJson(text) {
  if (typeof text !== "string" || text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function stripMentions(content, mentions) {
  let text = String(content ?? "");
  for (const m of Array.isArray(mentions) ? mentions : []) {
    if (m && m.name) text = text.split(`@${m.name}`).join(" ");
  }
  return text.trim();
}

export function remember(persisted, id) {
  if (!id) return;
  const ids = persisted.handled_message_ids;
  ids.push(id);
  if (ids.length > MAX_HANDLED) ids.splice(0, ids.length - MAX_HANDLED);
}

function findTopic(model, pred) {
  for (const [address, topic] of Object.entries(model.persisted.terminals)) {
    if (pred(topic)) return { address, topic };
  }
  return null;
}

const reject = (replyTo, reason) => ({ type: "reject", replyTo, reason });
export const isGone = (model, address, topic) => topic.ended || !model.live.has(address);
const noAgentText = (address) => `终端里现在没有 agent 在运行（${addressLabel(address)}）。`;
// In a topic the way on is to start a new agent there.
const withRestart = (text, topic) => `${text}\n${restartHint(Boolean(topic.launch?.prompt))}`;

function sendCommand(model, address, raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  return { kind: "send", text, force: model.live.get(address)?.status?.state === "blocked" };
}

const PERMISSION_REASON = "这是授权请求，请用卡片上的按钮回答。";
const isPermission = (model, address) => {
  const st = model.live.get(address)?.status;
  return st?.state === "blocked" && st?.kind === "permission";
};
export const noAgent = (model, address) => model.live.get(address)?.status == null;

export function planCardAction(model, ev, owner) {
  const p = model.persisted;
  if (!ev || ev.operator_id !== owner) return IGNORE;
  if (ev.chat_id !== p.chat_id) return IGNORE;
  if (!ev.message_id) return IGNORE;
  if (ev.event_id && p.handled_message_ids.includes(ev.event_id)) return IGNORE;
  remember(p, ev.event_id);

  const replyTo = ev.message_id;
  const hit = findTopic(model, (t) => t.latest_card?.message_id === ev.message_id);
  if (!hit) return reject(replyTo, "这张卡片已过期，请用这个话题里最新的一张。");
  if (hit.topic.latest_card.resolved) return reject(replyTo, "这个提醒已经处理过了。");
  if (isGone(model, hit.address, hit.topic)) return reject(replyTo, endedText(hit.address));
  if (noAgent(model, hit.address)) return reject(replyTo, noAgentText(hit.address));

  // `card` tells the executor to confirm on the card itself.
  const form = parseJson(ev.form_value);
  if (form && typeof form === "object" && REPLY_INPUT in form) {
    if (isPermission(model, hit.address)) return reject(replyTo, PERMISSION_REASON);
    const cmd = sendCommand(model, hit.address, form[REPLY_INPUT]);
    return cmd ? { type: "run", address: hit.address, replyTo, card: true, cmd } : IGNORE;
  }
  const value = parseJson(ev.action_value);
  if (value?.op === "key" && ALLOWED_KEYS.has(value.key)) {
    // Check the live prompt again: Enter must never reach a permission menu, even from an older card.
    const enter = value.enter === true && ENTER_KEYS.has(value.key) && !isPermission(model, hit.address);
    const keys = enter ? [value.key, "enter"] : [value.key];
    return { type: "run", address: hit.address, replyTo, card: true, cmd: { kind: "keys", keys } };
  }
  return IGNORE;
}

export function planThreadMessage(model, ev, owner) {
  const p = model.persisted;
  if (!ev || ev.chat_id !== p.chat_id || ev.sender_id !== owner || !ev.root_id) return IGNORE;
  if (p.handled_message_ids.includes(ev.message_id)) return IGNORE;
  const hit = findTopic(model, (t) => t.root_message_id === ev.root_id);
  if (!hit) return IGNORE;
  remember(p, ev.message_id);

  const replyTo = ev.message_id;
  if (ev.message_type !== "text" && ev.message_type !== "post") return reject(replyTo, "只支持文字消息。");
  if (isGone(model, hit.address, hit.topic)) return reject(replyTo, withRestart(endedText(hit.address), hit.topic));
  if (noAgent(model, hit.address)) return reject(replyTo, withRestart(noAgentText(hit.address), hit.topic));
  if (isPermission(model, hit.address)) return reject(replyTo, PERMISSION_REASON);
  const cmd = sendCommand(model, hit.address, stripMentions(ev.content, ev.mentions));
  return cmd ? { type: "run", address: hit.address, replyTo, cmd } : IGNORE;
}
