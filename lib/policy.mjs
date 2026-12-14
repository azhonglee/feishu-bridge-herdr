// Decides what each hc event means for Feishu. Mutates the model, returns actions. No I/O.
import { machineOf } from "./sessions.mjs";

export const NOTIFY_STATES = new Set(["blocked", "error", "done"]);
// A snapshot (start, reconnect, `missed`) backfills only these; a backlog of "done" would flood the chat.
export const BACKFILL_STATES = new Set(["blocked", "error"]);
export const ENDED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// How long a launch whose window answered too late waits for its terminal to appear.
export const LATE_LAUNCH_MS = 10 * 60 * 1000;
// A remote terminal's start time comes from that machine's clock.
const CLOCK_SKEW_MS = 2 * 60 * 1000;

const EMPTY = { status: null, statusMs: null, where: null, name: null, cwd: null, fgCwd: null };
const TASK_CHARS = 30;
const RESOLVE_LABEL = { working: "已继续", idle: "已查看", done: "已完成" };

// The name start.sh gives the bridge's terminal. A live one on another machine means that machine
// runs a bridge of its own, with its own Feishu group: its agents are that bridge's, not this one's.
export const BRIDGE_TERMINAL = "feishu-bridge";

// `launches` (not saved) are spawns and restarts whose window answered too late; see adoptLate.
// `bridges` (not saved) are the addresses of other machines' own bridge terminals, as the latest
// snapshot and the events since show them.
export function createModel(persisted) {
  return { persisted, live: new Map(), snapshotSeq: null, launches: [], bridges: new Set() };
}

// The machine whose own bridge looks after this terminal, or null when it is this bridge's.
export function bridgeOf(model, address) {
  const machine = machineOf(address);
  if (!machine) return null;
  for (const bridge of model.bridges) if (machineOf(bridge) === machine) return machine;
  return null;
}

const isOwnBridge = (address, name) => name === BRIDGE_TERMINAL && machineOf(address) != null;

// A machine's own bridge has taken over: its open topics are forgotten here, and those that were
// posted get a last word on their cards (a "handover" action carries the topic, now gone from the
// state). Ended topics stay until they are pruned.
function handOver(model, machine) {
  const topics = model.persisted.terminals;
  const actions = [];
  for (const [address, topic] of Object.entries(topics)) {
    if (topic.ended || machineOf(address) !== machine) continue;
    delete topics[address];
    if (topic.root_message_id) actions.push({ type: "handover", address, machine, topic });
  }
  return actions;
}

const folderName = (path) => String(path ?? "").replace(/\/+$/, "").split("/").pop();

// What an agent is called in Feishu, where it differs from what it reports to Herdr: the command
// that starts it.
const AGENT_NAMES = { antigravity: "agy" };
export const agentName = (app) => AGENT_NAMES[app] ?? app;

// What a topic is called, from Herdr's names for the terminal. `where` is "space / tab · pane"; the
// pane is the conversation's name unless it is just the agent's folder or the agent. `detail` goes
// before the address in the topic card's subtitle.
export function topicTitle(info, app) {
  const agent = agentName(app) || "agent";
  const where = info?.where || "";
  const cut = where.lastIndexOf(" · ");
  const place = cut >= 0 ? where.slice(0, cut) : where;
  const pane = cut >= 0 ? where.slice(cut + 3).trim() : "";
  const plain = new Set([agent, app, folderName(info?.cwd), folderName(info?.fgCwd)]);
  if (pane && !plain.has(pane)) return { title: pane, detail: place ? `${agent} · ${place}` : agent };
  const head = place || info?.name;
  return { title: head ? `${head} · ${agent}` : agent, detail: null };
}

// The start of a task, on one line.
export function taskHead(prompt) {
  const flat = String(prompt ?? "").replace(/([：，。；！？、）])\s+/g, "$1").replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > TASK_CHARS ? `${chars.slice(0, TASK_CHARS).join("")}…` : flat;
}

// What a topic started from Feishu is called: its task, then the agent and the project.
export function launchTitle(launch) {
  const detail = [launch?.agent, launch?.project].filter(Boolean).join(" · ");
  return { title: taskHead(launch?.prompt) || launch?.agent || "agent", detail: detail || null };
}

// Renames a topic when Herdr's names for it changed, or when it was saved before topics had a
// `detail`. A topic started from Feishu keeps its task as name.
function retitle(model, address, info) {
  const topic = model.persisted.terminals[address];
  if (!topic || topic.ended) return [];
  let next = null;
  if (topic.launch) {
    if (topic.detail === undefined) next = launchTitle(topic.launch);
  } else {
    const app = topic.app || info?.status?.app;
    if (info && app) {
      topic.app = app;
      next = topicTitle(info, app);
    }
  }
  if (!next || (next.title === topic.title && next.detail === (topic.detail ?? null) && topic.detail !== undefined)) return [];
  topic.title = next.title;
  topic.detail = next.detail;
  return [{ type: "retitle", address }];
}

function resolveLabel(state) {
  if (state == null) return "agent 已退出";
  return RESOLVE_LABEL[state] ?? "已过期";
}

export function applyEvent(model, ev, now = Date.now()) {
  if (!ev) return [];
  // hc: after a snapshot, ignore events whose seq is not above the snapshot's. A snapshot itself
  // always applies: a restarted core may start counting again from a lower seq.
  if (ev.kind !== "snapshot" && ev.seq != null && model.snapshotSeq != null && ev.seq <= model.snapshotSeq) return [];
  switch (ev.kind) {
    case "snapshot":
      return onSnapshot(model, ev, now);
    case "missed":
      model.live.clear();
      return [];
    case "meta": {
      const cur = model.live.get(ev.address) ?? EMPTY;
      const next = {
        ...cur, where: ev.where ?? cur.where, name: ev.name ?? cur.name, cwd: ev.cwd ?? cur.cwd, fgCwd: ev.fgCwd ?? cur.fgCwd,
      };
      model.live.set(ev.address, next);
      const handed = [];
      if (isOwnBridge(ev.address, ev.name) && !model.bridges.has(ev.address)) {
        model.bridges.add(ev.address);
        handed.push(...handOver(model, machineOf(ev.address)));
      }
      noteFolder(model, ev.address, next);
      return [...handed, ...adoptLate(model, ev.address, ev, now), ...retitle(model, ev.address, next)];
    }
    case "status":
      return onStatus(model, ev);
    case "ended":
      return onEnded(model, ev, now);
    default:
      return [];
  }
}

const trimSlash = (path) => String(path ?? "").replace(/(.)\/+$/, "$1");
const endsWith = (list, tail) => list.length >= tail.length && tail.every((x, i) => list[list.length - tail.length + i] === x);

// A launch whose window answered too late is the first new terminal, not yet a topic, on its machine
// and in its folder, started after it (give or take the machine's clock) with an argv that ends like
// its own. Launches that waited too long are forgotten.
function adoptLate(model, address, info, now) {
  model.launches = model.launches.filter((l) => now <= l.untilMs);
  if (!Array.isArray(info?.argv) || info.createdMs == null || model.persisted.terminals[address]) return [];
  const machine = machineOf(address);
  const i = model.launches.findIndex((l) =>
    l.machine === machine && trimSlash(l.folder) === trimSlash(info.cwd) &&
    info.createdMs >= l.sinceMs - CLOCK_SKEW_MS && endsWith(info.argv, l.argv));
  if (i < 0) return [];
  const [launch] = model.launches.splice(i, 1);
  return [{ type: "adopt", address, launch }];
}

// Keeps the folder a topic's agent works in, so its card still shows it once the terminal is gone.
function noteFolder(model, address, live) {
  const topic = model.persisted.terminals[address];
  const folder = live?.fgCwd || live?.cwd;
  if (topic && folder) topic.folder = folder;
}

// An agent that is blocked or in error and has not been reminded of that.
const needsBackfill = (model, address, live) =>
  BACKFILL_STATES.has(live?.status?.state) && live.statusMs != null &&
  model.persisted.terminals[address]?.notified_status_ms !== live.statusMs;

// Reminders for the live agents among `mine` that need one (see needsBackfill) and are this bridge's.
function backfill(model, mine) {
  const topics = model.persisted.terminals;
  const actions = [];
  for (const [address, live] of model.live) {
    if (!mine(address) || !needsBackfill(model, address, live) || topics[address]?.ended || bridgeOf(model, address)) continue;
    openTopic(model, address, live, live.status.app).notified_status_ms = live.statusMs;
    actions.push({ type: "notify", address, status: live.status, statusMs: live.statusMs });
  }
  return actions;
}

// A machine's own bridge ended a while ago (the "takeback" action, which the executor holds back:
// a bridge that was only being restarted is running again by now, and a machine that was shutting
// down has ended its agents). If the machine is still without a bridge, its agents are this bridge's
// again, and those that are waiting for someone get their reminder.
export function takeBack(model, machine) {
  for (const bridge of model.bridges) if (machineOf(bridge) === machine) return [];
  return backfill(model, (address) => machineOf(address) === machine);
}

function openTopic(model, address, info, app) {
  const topic = (model.persisted.terminals[address] ??= {
    root_message_id: null,
    ...topicTitle(info, app),
    app,
    notified_status_ms: null,
    latest_card: null,
    ended: false,
  });
  noteFolder(model, address, info);
  return topic;
}

function onSnapshot(model, ev, now) {
  model.snapshotSeq = ev.seq ?? null;
  model.live.clear();
  const finished = new Set();
  const actions = [];
  for (const t of ev.terminals) {
    if (t.live) {
      actions.push(...adoptLate(model, t.address, t, now));
      const live = { status: t.status, statusMs: t.statusMs, where: t.where, name: t.name, cwd: t.cwd, fgCwd: t.fgCwd };
      model.live.set(t.address, live);
      noteFolder(model, t.address, live);
    } else finished.add(t.address);
  }

  // Which machines run a bridge of their own, from this snapshot alone. A machine whose line has
  // dropped is missing from it, and its bridge is forgotten with it: hc sends a fresh snapshot when
  // the machine is back, and a bridge kept in mind that never came back would leave the machine's
  // agents with no reminders at all.
  model.bridges = new Set();
  for (const t of ev.terminals) if (t.live && isOwnBridge(t.address, t.name)) model.bridges.add(t.address);
  for (const machine of new Set([...model.bridges].map(machineOf))) actions.push(...handOver(model, machine));

  const topics = model.persisted.terminals;
  for (const address of Object.keys(topics)) actions.push(...retitle(model, address, model.live.get(address) ?? null));

  // Reconcile cards with what the terminals are doing now. Absent terminals are left alone:
  // their machine may only be disconnected.
  for (const [address, topic] of Object.entries(topics)) {
    if (topic.ended || !topic.root_message_id) continue;
    if (finished.has(address)) {
      topic.ended = true;
      topic.ended_at = now;
      actions.push({ type: "end", address });
      continue;
    }
    const live = model.live.get(address);
    const card = topic.latest_card;
    if (!live || !card || card.resolved) continue;
    const state = live.status?.state ?? null;
    if (state === card.state && live.statusMs === card.status_ms) continue;
    if (needsBackfill(model, address, live)) continue; // the backfilled card below replaces it
    actions.push({ type: "resolve", address, label: resolveLabel(state), state });
  }

  actions.push(...backfill(model, () => true));
  return actions;
}

function onStatus(model, ev) {
  const prev = model.live.get(ev.address) ?? EMPTY;
  const next = { ...prev, status: ev.status, statusMs: ev.statusMs };
  model.live.set(ev.address, next);
  if (bridgeOf(model, ev.address)) return [];

  const prevState = prev.status?.state ?? null;
  const nextState = ev.status?.state ?? null;
  const topics = model.persisted.terminals;

  if (nextState && NOTIFY_STATES.has(nextState)) {
    const changed = prevState !== nextState || (prev.status?.msg ?? "") !== (ev.status.msg ?? "");
    const already = ev.statusMs != null && topics[ev.address]?.notified_status_ms === ev.statusMs;
    if (!changed || already) return [];
    openTopic(model, ev.address, next, ev.status.app).notified_status_ms = ev.statusMs;
    return [{ type: "notify", address: ev.address, status: ev.status, statusMs: ev.statusMs }];
  }

  const latest = topics[ev.address]?.latest_card;
  if (prevState && NOTIFY_STATES.has(prevState) && latest && !latest.resolved) {
    return [{ type: "resolve", address: ev.address, label: resolveLabel(nextState), state: nextState }];
  }
  return [];
}

function onEnded(model, ev, now) {
  noteFolder(model, ev.address, model.live.get(ev.address));
  model.live.delete(ev.address);
  // A machine's own bridge ended, and no other is left there: the machine comes back to this bridge.
  const back = model.bridges.delete(ev.address) && !bridgeOf(model, ev.address) ? [{ type: "takeback", machine: machineOf(ev.address) }] : [];
  const topic = model.persisted.terminals[ev.address];
  if (!topic || topic.ended) return back;
  topic.ended = true;
  topic.ended_at = now;
  return topic.root_message_id ? [...back, { type: "end", address: ev.address }] : back;
}

// Drops topics that ended more than ENDED_TTL_MS ago; dates ended topics that predate ended_at.
// Returns how many were dropped.
export function pruneTopics(persisted, now = Date.now(), ttlMs = ENDED_TTL_MS) {
  let dropped = 0;
  for (const [address, topic] of Object.entries(persisted.terminals)) {
    if (!topic.ended) continue;
    if (topic.ended_at == null) {
      topic.ended_at = now;
    } else if (now - topic.ended_at > ttlMs) {
      delete persisted.terminals[address];
      dropped += 1;
    }
  }
  return dropped;
}
