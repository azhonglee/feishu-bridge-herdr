// Decides what each hc event means for Feishu. Mutates the model, returns actions. No I/O.

export const NOTIFY_STATES = new Set(["blocked", "error", "done"]);
// A snapshot (start, reconnect, `missed`) backfills only these; a backlog of "done" would flood the chat.
export const BACKFILL_STATES = new Set(["blocked", "error"]);
export const ENDED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// How long a launch whose window answered too late waits for its terminal to appear.
export const LATE_LAUNCH_MS = 10 * 60 * 1000;
// A remote terminal's start time comes from that machine's clock.
const CLOCK_SKEW_MS = 2 * 60 * 1000;

const EMPTY = { status: null, statusMs: null, where: null, name: null, cwd: null, fgCwd: null, muted: false };
const TASK_CHARS = 30;
const RESOLVE_LABEL = { working: "已继续", idle: "已查看", done: "已完成" };

// `launches` (not saved) are spawns and restarts whose window answered too late; see adoptLate.
export function createModel(persisted) {
  return { persisted, live: new Map(), snapshotSeq: null, launches: [] };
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
        muted: ev.muted ?? cur.muted,
      };
      model.live.set(ev.address, next);
      noteFolder(model, ev.address, next);
      if (next.muted) return mute(model, ev.address, next, now);
      if (cur.muted) unmute(model, ev.address);
      return [...adoptLate(model, ev.address, ev, now), ...retitle(model, ev.address, next)];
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
  const machine = address.includes("/") ? address.slice(0, address.indexOf("/")) : null;
  const i = model.launches.findIndex((l) =>
    l.machine === machine && trimSlash(l.folder) === trimSlash(info.cwd) &&
    info.createdMs >= l.sinceMs - CLOCK_SKEW_MS && endsWith(info.argv, l.argv));
  if (i < 0) return [];
  const [launch] = model.launches.splice(i, 1);
  return [{ type: "adopt", address, launch }];
}

// A muted terminal (hc-events.mjs: MUTE_LABEL) is someone else's to report. One that already has a
// topic, because it was muted late, has its card closed and its topic ended; nothing more is sent.
function mute(model, address, live, now) {
  const topic = model.persisted.terminals[address];
  if (!topic || topic.ended) return [];
  topic.ended = true;
  topic.ended_at = now;
  topic.muted = true;
  const card = topic.latest_card;
  if (!topic.root_message_id || !card || card.resolved) return [];
  return [{ type: "resolve", address, label: "已屏蔽", state: live.status?.state ?? null }];
}

// The label came off: a topic that muting ended is open again, and later reminders go there.
function unmute(model, address) {
  const topic = model.persisted.terminals[address];
  if (!topic?.muted) return;
  topic.ended = false;
  delete topic.ended_at;
  delete topic.muted;
}

// Keeps the folder a topic's agent works in, so its card still shows it once the terminal is gone.
function noteFolder(model, address, live) {
  const topic = model.persisted.terminals[address];
  const folder = live?.fgCwd || live?.cwd;
  if (topic && folder) topic.folder = folder;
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
      const live = { status: t.status, statusMs: t.statusMs, where: t.where, name: t.name, cwd: t.cwd, fgCwd: t.fgCwd, muted: t.muted === true };
      model.live.set(t.address, live);
      noteFolder(model, t.address, live);
      if (live.muted) actions.push(...mute(model, t.address, live, now));
      else unmute(model, t.address);
    } else finished.add(t.address);
  }

  const topics = model.persisted.terminals;
  for (const address of Object.keys(topics)) actions.push(...retitle(model, address, model.live.get(address) ?? null));
  const needsBackfill = (address, live) =>
    BACKFILL_STATES.has(live?.status?.state) && live.statusMs != null && topics[address]?.notified_status_ms !== live.statusMs;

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
    if (needsBackfill(address, live)) continue; // the backfilled card below replaces it
    actions.push({ type: "resolve", address, label: resolveLabel(state), state });
  }

  for (const [address, live] of model.live) {
    if (live.muted || !needsBackfill(address, live) || topics[address]?.ended) continue;
    openTopic(model, address, live, live.status.app).notified_status_ms = live.statusMs;
    actions.push({ type: "notify", address, status: live.status, statusMs: live.statusMs });
  }
  return actions;
}

function onStatus(model, ev) {
  const prev = model.live.get(ev.address) ?? EMPTY;
  const next = { ...prev, status: ev.status, statusMs: ev.statusMs };
  model.live.set(ev.address, next);
  if (next.muted) return [];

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
  const topic = model.persisted.terminals[ev.address];
  if (!topic || topic.ended) return [];
  topic.ended = true;
  topic.ended_at = now;
  return topic.root_message_id ? [{ type: "end", address: ev.address }] : [];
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
