# 飞书提醒桥 Implementation Plan

> 历史文档：这是最初的实现计划，之后的改动没有回写到这里，以代码和 `docs/design.md` 为准。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 本机和远程机器上的 agent 进入 blocked、error 或 done 时，推送到飞书话题群（每个 agent 一个话题）；在飞书卡片上点按钮或输入文字，内容会送回对应的终端。

**Architecture:** 一个 Node 进程，带 3 个子进程：`hc events --json`，以及两个 `lark-cli event consume`。纯逻辑模块（事件解析、通知策略、卡片生成、回调规划）不做任何 I/O，可以直接单测；外部命令通过注入的 `run` 函数调用；执行器把这两部分串起来。

**Tech Stack:** Node（本机 v26，要求 ≥ 22），ESM `.mjs`，不依赖第三方包，测试用 `node:test`；外部命令只有 `hc`（0.1.23）和 `lark-cli`（1.0.100）。

**Spec:** `docs/design.md`

## Global Constraints

- 只改这个项目里的文件。
- 不依赖 npm 包；只用 Node 内置模块。
- lark-cli 一律带 `--as bot`；只认 `ok == true` 或退出码 0 为成功，不看 `code == 0`。
- 永远不要对 `lark-cli event consume` 进程用 `kill -9`，只用 SIGTERM。
- 推送的状态：`blocked`、`error`、`done`。
- 话题群名：`Herdr Agents`，模式 `topic`。
- 按键按钮固定 7 个：`1`、`2`、`3`、`y`、`n`、`enter`（显示“回车”）、`esc`（显示“Esc”）。
- 屏幕内容：`hc read --lines 0` 的可见屏幕，取最后 15 个非空行，每行最多 200 字符。
- 状态目录默认 `~/.local/state/herdr-feishu-bridge/`，环境变量 `FEISHU_BRIDGE_STATE_DIR` 可覆盖；open_id 来自 `lark-cli auth status` 的 `identities.user.openId`，环境变量 `FEISHU_BRIDGE_OWNER` 可覆盖。
- 只接受 owner 本人的卡片操作和消息。
- 飞书里给人看的文字用中文。
- 跑全部测试：`node --test "test/*.test.mjs"`（在仓库根目录执行）。

## 共享的数据结构

后面所有任务都用这些名字，字段名不要改：

```text
persisted（state.json 的内容）
  { version: 1, chat_id: string|null, terminals: { [address]: Topic }, handled_message_ids: string[] }

Topic
  { root_message_id: string|null, title: string, notified_status_ms: number|null,
    latest_card: Card|null, ended: boolean }

Card
  { message_id: string, state: string, msg: string, status_ms: number|null, resolved: boolean }

Status（来自 hc 的 OSC 7501 记录）
  { state: "idle"|"working"|"done"|"blocked"|"error", app: string, msg: string, kind: string|null }

LiveInfo（只在内存里）
  { status: Status|null, statusMs: number|null, where: string|null, name: string|null }

model
  { persisted, live: Map<address, LiveInfo> }

Action（policy.mjs 和 actions.mjs 的输出，executor.mjs 的输入）
  { type: "notify", address, status: Status, statusMs }
  { type: "resolve", address, label }
  { type: "end", address }
  { type: "run", address, replyTo, cmd: { kind: "keys", keys: string[] } | { kind: "send", text, force: boolean } }
  { type: "reject", replyTo, reason }
  { type: "ignore" }
```

## 文件结构

```text
feishu-bridge-herdr/
  bridge.mjs            入口：拉起子进程，排队处理事件
  run.sh                循环跑 bridge.mjs，退出后 5 秒重启
  start.sh              用 hc 启动（或替换）名为 feishu-bridge 的终端
  README.md             配置、启动、日志、测试
  dev/fake-agent.sh     端到端测试用的模拟 agent
  lib/hc-events.mjs     解析 hc events 的每一行（纯函数）
  lib/policy.mjs        状态变化 → 动作（纯函数）
  lib/cards.mjs         生成卡片 JSON（纯函数）
  lib/actions.mjs       卡片回调和话题消息 → 动作（纯函数）
  lib/run.mjs           跑一个命令到结束
  lib/hc.mjs            hc read / keys / send
  lib/lark.mjs          lark-cli 建群、发卡片、回复、改卡片
  lib/store.mjs         state.json 读写
  lib/supervise.mjs     子进程守护和退避
  lib/executor.mjs      执行动作
  test/*.test.mjs       每个 lib 模块一个测试文件
```

---

### Task 1: hc 事件解析

**Files:**
- Create: `lib/hc-events.mjs`
- Test: `test/hc-events.test.mjs`

**Interfaces:**
- Consumes: 无
- Produces: `parseHcLine(line: string) → Event | null`，其中 Event 是
  - `{ kind: "snapshot", terminals: [{ address, live: boolean, status: Status|null, statusMs, where, name }] }`
  - `{ kind: "status", address, status: Status|null, statusMs }`
  - `{ kind: "meta", address, where, name }`
  - `{ kind: "ended", address }`
  - `{ kind: "missed" }`
  - `{ kind: "ignore" }`

背景（已实测）：`hc events --json` 第一行是快照 `{"channel":null,"seq":N,"terminals":[...]}`；之后每行是 `{"jsonrpc":"2.0","method":"event","params":{"type","terminal","seq","data"}}`。status 事件的 `data` 是 `{"records":{},"reported":true,"status":{"app","kind","msg","state"},"status_ms":N}`。

- [ ] **Step 1: 写失败的测试**

```js
// test/hc-events.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { parseHcLine } from "../lib/hc-events.mjs";

const ev = (type, terminal, data) =>
  JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type, terminal, seq: 7, data } });

test("snapshot lines list terminals with their status", () => {
  const line = JSON.stringify({
    channel: null,
    seq: 9,
    terminals: [
      { address: "t1d", state: "live", name: null, labels: { where: "herdr-app / 2 · Fix" },
        status: { app: "antigravity", msg: "ok", state: "done" }, status_ms: 5 },
      { address: "devbox/t2", state: "finished", name: "x", labels: {}, status: null, status_ms: null },
    ],
  });
  assert.deepEqual(parseHcLine(line), {
    kind: "snapshot",
    terminals: [
      { address: "t1d", live: true, status: { state: "done", app: "antigravity", msg: "ok", kind: null },
        statusMs: 5, where: "herdr-app / 2 · Fix", name: null },
      { address: "devbox/t2", live: false, status: null, statusMs: null, where: null, name: "x" },
    ],
  });
});

test("status events carry the 7501 record and its time", () => {
  const line = ev("status", "t3r", {
    records: {}, reported: true,
    status: { app: "fake", kind: "question", msg: "Continue? [y/n]", state: "blocked" },
    status_ms: 1796833040226,
  });
  assert.deepEqual(parseHcLine(line), {
    kind: "status", address: "t3r",
    status: { state: "blocked", app: "fake", msg: "Continue? [y/n]", kind: "question" },
    statusMs: 1796833040226,
  });
});

test("a cleared status is null", () => {
  assert.deepEqual(parseHcLine(ev("status", "t1", { status: null, status_ms: null })), {
    kind: "status", address: "t1", status: null, statusMs: null,
  });
});

test("created and labels events update where and name", () => {
  assert.deepEqual(parseHcLine(ev("created", "t9", { address: "t9", name: "probe", labels: { where: "a / b" } })), {
    kind: "meta", address: "t9", where: "a / b", name: "probe",
  });
  assert.deepEqual(parseHcLine(ev("labels", "devbox/t1", { labels: { where: "myapp / 2" } })), {
    kind: "meta", address: "devbox/t1", where: "myapp / 2", name: null,
  });
});

test("finished and removed both mean the terminal ended", () => {
  assert.deepEqual(parseHcLine(ev("finished", "t3q", { exit_code: 0 })), { kind: "ended", address: "t3q" });
  assert.deepEqual(parseHcLine(ev("removed", "t3q", {})), { kind: "ended", address: "t3q" });
});

test("missed means the subscriber fell behind", () => {
  assert.deepEqual(parseHcLine(ev("missed", null, {})), { kind: "missed" });
});

test("other events are ignored and bad lines are null", () => {
  assert.deepEqual(parseHcLine(ev("foreground", "t1", { name: "zsh" })), { kind: "ignore" });
  assert.deepEqual(parseHcLine(ev("heartbeat", null, {})), { kind: "ignore" });
  assert.equal(parseHcLine("not json"), null);
  assert.equal(parseHcLine(JSON.stringify({ jsonrpc: "2.0", method: "other" })), null);
  assert.equal(parseHcLine("null"), null);
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test test/hc-events.test.mjs`
Expected: FAIL，报 `Cannot find module` …`hc-events.mjs`

- [ ] **Step 3: 写实现**

```js
// lib/hc-events.mjs
// Parses one line of `hc events --json` into a normalized event. No I/O.

function normStatus(s) {
  if (!s || typeof s.state !== "string") return null;
  return { state: s.state, app: s.app ?? "", msg: s.msg ?? "", kind: s.kind ?? null };
}

function metaOf(t) {
  const labels = t?.labels ?? {};
  return { where: labels.where ?? null, name: t?.name ?? null };
}

function terminalInfo(t) {
  return {
    address: t.address,
    live: t.state === "live",
    status: normStatus(t.status),
    statusMs: t.status_ms ?? null,
    ...metaOf(t),
  };
}

export function parseHcLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj.terminals)) {
    return { kind: "snapshot", terminals: obj.terminals.map(terminalInfo) };
  }
  if (obj.method !== "event" || !obj.params || typeof obj.params.type !== "string") return null;
  const { type, terminal: address = null, data = {} } = obj.params;
  switch (type) {
    case "status":
      return { kind: "status", address, status: normStatus(data?.status), statusMs: data?.status_ms ?? null };
    case "created":
    case "labels":
      return { kind: "meta", address, ...metaOf(data) };
    case "finished":
    case "removed":
      return { kind: "ended", address };
    case "missed":
      return { kind: "missed" };
    default:
      return { kind: "ignore" };
  }
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test test/hc-events.test.mjs`
Expected: PASS（7 个测试）

- [ ] **Step 5: 提交**

```bash
git add lib/hc-events.mjs test/hc-events.test.mjs
git commit -m "feat(feishu-bridge): parse hc event lines"
```

---

### Task 2: 通知策略

**Files:**
- Create: `lib/policy.mjs`
- Test: `test/policy.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 Event 结构
- Produces:
  - `NOTIFY_STATES: Set<string>`（`blocked`、`error`、`done`）
  - `createModel(persisted) → model`
  - `topicTitle(info: LiveInfo|null, app: string) → string`
  - `applyEvent(model, event|null) → Action[]`（会修改 `model.live` 和 `model.persisted.terminals`）

规则（来自 spec 的“数据流 1”和“启动和重连”）：
- 快照：重建 `live`，不发任何动作。`missed`：清空 `live`。
- 新状态属于 `NOTIFY_STATES`，并且和上一次相比状态变了或 `msg` 变了，并且 `statusMs` 不等于这个话题的 `notified_status_ms` → 建话题记录（如果没有），写 `notified_status_ms`，发 `notify`。
- 上一个状态属于 `NOTIFY_STATES`，新状态不是，并且话题的 `latest_card` 存在且未 `resolved` → 发 `resolve`，新状态是 `working` 时 label 为“已继续”，其他（idle、状态被清空）为“已查看”。
- `ended`：从 `live` 删除；话题存在、未结束、并且已经有 `root_message_id` → 标记 `ended = true`，发 `end`。

- [ ] **Step 1: 写失败的测试**

```js
// test/policy.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { applyEvent, createModel, topicTitle } from "../lib/policy.mjs";

const fresh = () => createModel({ version: 1, chat_id: "oc_chat", terminals: {}, handled_message_ids: [] });
const st = (address, state, msg = "", statusMs = 1, kind = null) => ({
  kind: "status",
  address,
  status: state ? { state, app: "claude", msg, kind } : null,
  statusMs,
});
const card = (message_id, state, msg, status_ms) => ({ message_id, state, msg, status_ms, resolved: false });

test("snapshot records live terminals and never notifies", () => {
  const m = fresh();
  const actions = applyEvent(m, {
    kind: "snapshot",
    terminals: [
      { address: "t1", live: true, status: { state: "blocked", app: "claude", msg: "q", kind: null }, statusMs: 1, where: "w", name: null },
      { address: "t2", live: false, status: null, statusMs: null, where: null, name: null },
    ],
  });
  assert.deepEqual(actions, []);
  assert.equal(m.live.get("t1").status.state, "blocked");
  assert.equal(m.live.has("t2"), false);
  assert.deepEqual(m.persisted.terminals, {});
});

test("entering blocked notifies once and opens a topic record", () => {
  const m = fresh();
  applyEvent(m, { kind: "meta", address: "devbox/t1s", where: "myapp / fix", name: null });
  applyEvent(m, st("devbox/t1s", "working", "", 1));
  const actions = applyEvent(m, st("devbox/t1s", "blocked", "继续吗？", 2, "question"));
  assert.deepEqual(actions, [{
    type: "notify",
    address: "devbox/t1s",
    status: { state: "blocked", app: "claude", msg: "继续吗？", kind: "question" },
    statusMs: 2,
  }]);
  assert.deepEqual(m.persisted.terminals["devbox/t1s"], {
    root_message_id: null, title: "myapp / fix", notified_status_ms: 2, latest_card: null, ended: false,
  });
  assert.deepEqual(applyEvent(m, st("devbox/t1s", "blocked", "继续吗？", 2, "question")), []);
});

test("a new message in the same state notifies again", () => {
  const m = fresh();
  applyEvent(m, st("t1", "blocked", "first", 1));
  const actions = applyEvent(m, st("t1", "blocked", "second", 2));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, "notify");
  assert.equal(m.persisted.terminals.t1.notified_status_ms, 2);
});

test("the same state and message at a new time does not notify", () => {
  const m = fresh();
  applyEvent(m, st("t1", "blocked", "same", 1));
  assert.deepEqual(applyEvent(m, st("t1", "blocked", "same", 3)), []);
});

test("error and done notify; working and idle alone do not", () => {
  const m = fresh();
  assert.deepEqual(applyEvent(m, st("t1", "working", "", 1)), []);
  assert.equal(applyEvent(m, st("t1", "error", "boom", 2))[0].type, "notify");
  applyEvent(m, st("t2", "working", "", 1));
  assert.equal(applyEvent(m, st("t2", "done", "ok", 2))[0].type, "notify");
  assert.deepEqual(applyEvent(m, st("t3", "idle", "", 1)), []);
});

test("leaving an alerted state resolves the latest unresolved card", () => {
  const m = fresh();
  applyEvent(m, st("t1", "blocked", "q", 1));
  m.persisted.terminals.t1.latest_card = card("om_c", "blocked", "q", 1);
  assert.deepEqual(applyEvent(m, st("t1", "working", "", 2)), [{ type: "resolve", address: "t1", label: "已继续" }]);

  applyEvent(m, st("t1", "done", "ok", 3));
  m.persisted.terminals.t1.latest_card = card("om_d", "done", "ok", 3);
  assert.deepEqual(applyEvent(m, st("t1", "idle", "", 4)), [{ type: "resolve", address: "t1", label: "已查看" }]);

  applyEvent(m, st("t1", "error", "x", 5));
  m.persisted.terminals.t1.latest_card = card("om_e", "error", "x", 5);
  assert.deepEqual(applyEvent(m, st("t1", null, "", null)), [{ type: "resolve", address: "t1", label: "已查看" }]);
});

test("no resolve without an unresolved card", () => {
  const m = fresh();
  applyEvent(m, st("t1", "blocked", "q", 1));
  assert.deepEqual(applyEvent(m, st("t1", "working", "", 2)), []);
  applyEvent(m, st("t1", "blocked", "q2", 3));
  m.persisted.terminals.t1.latest_card = { ...card("om_c", "blocked", "q2", 3), resolved: true };
  assert.deepEqual(applyEvent(m, st("t1", "working", "", 4)), []);
});

test("ended closes a topic once", () => {
  const m = fresh();
  applyEvent(m, st("t1", "done", "ok", 1));
  m.persisted.terminals.t1.root_message_id = "om_root";
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "t1" }), [{ type: "end", address: "t1" }]);
  assert.equal(m.persisted.terminals.t1.ended, true);
  assert.equal(m.live.has("t1"), false);
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "t1" }), []);
});

test("ended without a topic or root message does nothing", () => {
  const m = fresh();
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "t9" }), []);
  applyEvent(m, st("t1", "done", "ok", 1));
  assert.deepEqual(applyEvent(m, { kind: "ended", address: "t1" }), []);
});

test("missed clears live terminals; null and ignore events do nothing", () => {
  const m = fresh();
  applyEvent(m, st("t1", "working", "", 1));
  assert.deepEqual(applyEvent(m, { kind: "missed" }), []);
  assert.equal(m.live.size, 0);
  assert.deepEqual(applyEvent(m, null), []);
  assert.deepEqual(applyEvent(m, { kind: "ignore" }), []);
});

test("topicTitle falls back from where to name to app", () => {
  assert.equal(topicTitle({ where: "a / b", name: "n" }, "claude"), "a / b");
  assert.equal(topicTitle({ where: null, name: "n" }, "claude"), "n");
  assert.equal(topicTitle({ where: null, name: null }, "claude"), "claude");
  assert.equal(topicTitle(null, ""), "agent");
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test test/policy.test.mjs`
Expected: FAIL，报 `Cannot find module` …`policy.mjs`

- [ ] **Step 3: 写实现**

```js
// lib/policy.mjs
// Decides what each hc event means for Feishu. Mutates the model, returns actions. No I/O.

export const NOTIFY_STATES = new Set(["blocked", "error", "done"]);

const EMPTY = { status: null, statusMs: null, where: null, name: null };

export function createModel(persisted) {
  return { persisted, live: new Map() };
}

export function topicTitle(info, app) {
  return info?.where || info?.name || app || "agent";
}

export function applyEvent(model, ev) {
  if (!ev) return [];
  switch (ev.kind) {
    case "snapshot":
      model.live.clear();
      for (const t of ev.terminals) {
        if (t.live) model.live.set(t.address, { status: t.status, statusMs: t.statusMs, where: t.where, name: t.name });
      }
      return [];
    case "missed":
      model.live.clear();
      return [];
    case "meta": {
      const cur = model.live.get(ev.address) ?? EMPTY;
      model.live.set(ev.address, { ...cur, where: ev.where ?? cur.where, name: ev.name ?? cur.name });
      return [];
    }
    case "status":
      return onStatus(model, ev);
    case "ended":
      return onEnded(model, ev);
    default:
      return [];
  }
}

function onStatus(model, ev) {
  const prev = model.live.get(ev.address) ?? EMPTY;
  const next = { ...prev, status: ev.status, statusMs: ev.statusMs };
  model.live.set(ev.address, next);

  const prevState = prev.status?.state ?? null;
  const nextState = ev.status?.state ?? null;
  const topics = model.persisted.terminals;

  if (nextState && NOTIFY_STATES.has(nextState)) {
    const changed = prevState !== nextState || (prev.status?.msg ?? "") !== (ev.status.msg ?? "");
    const already = ev.statusMs != null && topics[ev.address]?.notified_status_ms === ev.statusMs;
    if (!changed || already) return [];
    topics[ev.address] ??= {
      root_message_id: null,
      title: topicTitle(next, ev.status.app),
      notified_status_ms: null,
      latest_card: null,
      ended: false,
    };
    topics[ev.address].notified_status_ms = ev.statusMs;
    return [{ type: "notify", address: ev.address, status: ev.status, statusMs: ev.statusMs }];
  }

  const latest = topics[ev.address]?.latest_card;
  if (prevState && NOTIFY_STATES.has(prevState) && latest && !latest.resolved) {
    return [{ type: "resolve", address: ev.address, label: nextState === "working" ? "已继续" : "已查看" }];
  }
  return [];
}

function onEnded(model, ev) {
  model.live.delete(ev.address);
  const topic = model.persisted.terminals[ev.address];
  if (!topic || topic.ended || !topic.root_message_id) return [];
  topic.ended = true;
  return [{ type: "end", address: ev.address }];
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test test/policy.test.mjs`
Expected: PASS（11 个测试）

- [ ] **Step 5: 提交**

```bash
git add lib/policy.mjs test/policy.test.mjs
git commit -m "feat(feishu-bridge): decide when an agent status becomes a Feishu reminder"
```

---

### Task 3: 卡片

**Files:**
- Create: `lib/cards.mjs`
- Test: `test/cards.test.mjs`

**Interfaces:**
- Consumes: Status 结构
- Produces:
  - `KEY_BUTTONS: { key: string, text: string }[]`（7 个，见 Global Constraints）
  - `REPLY_INPUT = "reply"`（表单输入框的 `name`）
  - `escapeMd(text) → string`、`screenBlock(screen) → string`、`machineOf(address) → string`
  - `rootCard({ address, title, app }) → object`
  - `statusCard({ address, title, status, screen }) → object`
  - `collapsedCard({ address, title, state, msg, label }) → object`

卡片格式依据 飞书卡片 JSON 2.0 的文档：`schema: "2.0"`；按钮回调用 `behaviors: [{type:"callback", value}]`；表单里的提交按钮用 `form_action_type: "submit"` 和 `name`，不写 `behaviors`；`column_set` 的子节点只能是 `column`；`collapsible_panel` 里不能放 `form`。Markdown 特殊字符要转成 HTML 实体（`<` → `&#60;`）。

- [ ] **Step 1: 写失败的测试**

````js
// test/cards.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  KEY_BUTTONS, REPLY_INPUT, collapsedCard, escapeMd, machineOf, rootCard, screenBlock, statusCard,
} from "../lib/cards.mjs";

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) node.forEach((n) => findAll(n, pred, out));
  else if (node && typeof node === "object") {
    if (pred(node)) out.push(node);
    Object.values(node).forEach((v) => findAll(v, pred, out));
  }
  return out;
}
const byTag = (tag) => (n) => n.tag === tag;
const blocked = { state: "blocked", app: "claude", msg: "要继续吗？", kind: "question" };

test("escapeMd turns markdown characters into entities", () => {
  assert.equal(escapeMd("a*b_<c>[d](e)#`|~&\\"), "a&#42;b&#95;&#60;c&#62;&#91;d&#93;&#40;e&#41;&#35;&#96;&#124;&#126;&#38;&#92;");
  assert.equal(escapeMd(null), "");
});

test("screenBlock wraps text in a code block and defuses fences", () => {
  assert.equal(screenBlock("x\n```y"), "```text\nx\nʼʼʼy\n```");
});

test("machineOf names the machine or 本机", () => {
  assert.equal(machineOf("devbox/t1s"), "devbox");
  assert.equal(machineOf("t1d"), "本机");
});

test("blocked card: orange, kind tag, open screen, 7 key buttons and a reply form", () => {
  const c = statusCard({ address: "devbox/t1s", title: "myapp / fix", status: blocked, screen: "line 1\nline 2" });
  assert.equal(c.schema, "2.0");
  assert.equal(c.header.template, "orange");
  assert.equal(c.header.title.content, "需要你处理 · devbox/t1s");
  assert.equal(c.header.subtitle.content, "myapp / fix");
  assert.equal(c.header.text_tag_list[0].text.content, "在提问");
  assert.equal(c.body.elements[0].content, "**要继续吗？**");

  const panel = findAll(c, byTag("collapsible_panel"));
  assert.equal(panel.length, 1);
  assert.equal(panel[0].expanded, true);
  assert.equal(findAll(panel, byTag("markdown"))[0].content, "```text\nline 1\nline 2\n```");

  const keyButtons = findAll(c, (n) => n.tag === "button" && n.behaviors);
  assert.deepEqual(keyButtons.map((b) => b.behaviors[0].value), KEY_BUTTONS.map((b) => ({ op: "key", key: b.key })));
  assert.deepEqual(keyButtons.map((b) => b.text.content), ["1", "2", "3", "y", "n", "回车", "Esc"]);
  assert.equal(keyButtons[0].type, "primary_filled");

  const form = findAll(c, byTag("form"));
  assert.equal(form.length, 1);
  assert.equal(findAll(form, byTag("input"))[0].name, REPLY_INPUT);
  const submit = findAll(form, byTag("button"))[0];
  assert.equal(submit.form_action_type, "submit");
  assert.equal(submit.behaviors, undefined);
});

test("done card: green, no key buttons, primary send button, closed screen", () => {
  const c = statusCard({ address: "t1d", title: "herdr-app / 2", status: { state: "done", app: "claude", msg: "ok", kind: null }, screen: "x" });
  assert.equal(c.header.template, "green");
  assert.equal(c.header.text_tag_list, undefined);
  assert.equal(findAll(c, byTag("column_set")).length, 0);
  assert.equal(findAll(c, byTag("collapsible_panel"))[0].expanded, false);
  assert.equal(findAll(c, byTag("form")).map((f) => findAll(f, byTag("button"))[0].type)[0], "primary_filled");
});

test("error card is red; an empty screen has no panel; the message is escaped", () => {
  const c = statusCard({ address: "t1", title: "x", status: { state: "error", app: "a", msg: "bad *thing*", kind: null }, screen: "" });
  assert.equal(c.header.template, "red");
  assert.equal(findAll(c, byTag("collapsible_panel")).length, 0);
  assert.equal(c.body.elements[0].content, "**bad &#42;thing&#42;**");
});

test("an empty message falls back to the state label", () => {
  const c = statusCard({ address: "t1", title: "x", status: { state: "done", app: "a", msg: "", kind: null }, screen: "" });
  assert.equal(c.body.elements[0].content, "**完成了**");
});

test("collapsed card is grey with a label and no controls", () => {
  const c = collapsedCard({ address: "t1", title: "x", state: "blocked", msg: "q", label: "已继续" });
  assert.equal(c.header.template, "grey");
  assert.equal(c.header.text_tag_list[0].text.content, "已继续");
  assert.equal(findAll(c, (n) => n.tag === "button" || n.tag === "form" || n.tag === "input").length, 0);
});

test("root card is blue and names the agent and machine", () => {
  const c = rootCard({ address: "devbox/t1s", title: "myapp / fix", app: "antigravity" });
  assert.equal(c.header.template, "blue");
  assert.equal(c.header.title.content, "devbox/t1s · myapp / fix");
  assert.equal(c.header.subtitle.content, "antigravity · devbox");
});

test("a full screen stays under the 30 KB patch limit", () => {
  const screen = Array.from({ length: 15 }, () => "长".repeat(200)).join("\n");
  const c = statusCard({ address: "devbox/t1s", title: "t".repeat(60), status: { ...blocked, msg: "m".repeat(500) }, screen });
  assert.ok(Buffer.byteLength(JSON.stringify(c)) < 30 * 1024);
});
````

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test test/cards.test.mjs`
Expected: FAIL，报 `Cannot find module` …`cards.mjs`

- [ ] **Step 3: 写实现**

````js
// lib/cards.mjs
// Builds Feishu Card 2.0 JSON for the bridge. No I/O.

export const KEY_BUTTONS = [
  { key: "1", text: "1" },
  { key: "2", text: "2" },
  { key: "3", text: "3" },
  { key: "y", text: "y" },
  { key: "n", text: "n" },
  { key: "enter", text: "回车" },
  { key: "esc", text: "Esc" },
];
export const REPLY_INPUT = "reply";

const STATE_STYLE = {
  blocked: { label: "需要你处理", template: "orange" },
  error: { label: "出错了", template: "red" },
  done: { label: "完成了", template: "green" },
};
const KIND_LABEL = { permission: "等待授权", question: "在提问", auth: "需要登录" };

export function escapeMd(text) {
  return String(text ?? "").replace(/[&<>*_~`#[\]()\\|]/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function screenBlock(screen) {
  return "```text\n" + String(screen).replace(/```/g, "ʼʼʼ") + "\n```";
}

export function machineOf(address) {
  const i = String(address).indexOf("/");
  return i > 0 ? String(address).slice(0, i) : "本机";
}

function styleOf(state) {
  return STATE_STYLE[state] ?? { label: state || "状态变化", template: "grey" };
}

const plain = (content) => ({ tag: "plain_text", content: String(content) });

function card({ summary, header, elements }) {
  return {
    schema: "2.0",
    config: { update_multi: true, width_mode: "default", summary: { content: summary } },
    header,
    body: { direction: "vertical", padding: "12px 12px 16px 12px", vertical_spacing: "medium", elements },
  };
}

export function rootCard({ address, title, app }) {
  return card({
    summary: `${address} · ${title}`,
    header: {
      title: plain(`${address} · ${title}`),
      subtitle: plain(`${app || "agent"} · ${machineOf(address)}`),
      template: "blue",
    },
    elements: [{
      tag: "markdown",
      content: "这个话题收这个 agent 的提醒。在话题里回复文字，或用卡片上的按钮和输入框，内容会发到它的终端。",
      text_size: "notation",
    }],
  });
}

export function statusCard({ address, title, status, screen }) {
  const style = styleOf(status.state);
  const blocked = status.state === "blocked";
  const header = { title: plain(`${style.label} · ${address}`), subtitle: plain(title), template: style.template };
  if (status.kind && KIND_LABEL[status.kind]) {
    header.text_tag_list = [{ tag: "text_tag", text: plain(KIND_LABEL[status.kind]), color: "orange" }];
  }
  const elements = [{ tag: "markdown", content: `**${escapeMd(status.msg || style.label)}**` }];
  if (screen) {
    elements.push({
      tag: "collapsible_panel",
      expanded: blocked,
      header: { title: plain("屏幕最后几行") },
      elements: [{ tag: "markdown", content: screenBlock(screen), text_size: "notation" }],
    });
  }
  if (blocked) {
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "small",
      columns: KEY_BUTTONS.map((b, i) => ({
        tag: "column",
        width: "auto",
        elements: [{
          tag: "button",
          text: plain(b.text),
          type: i === 0 ? "primary_filled" : "default",
          size: "small",
          behaviors: [{ type: "callback", value: { op: "key", key: b.key } }],
        }],
      })),
    });
  }
  elements.push({
    tag: "form",
    name: "reply_form",
    elements: [
      { tag: "input", name: REPLY_INPUT, placeholder: plain("回复这个 agent…"), max_length: 1000, width: "fill" },
      { tag: "button", name: "reply_submit", text: plain("发送"), type: blocked ? "default" : "primary_filled", form_action_type: "submit" },
    ],
  });
  return card({ summary: `${style.label} · ${address} · ${title}`, header, elements });
}

export function collapsedCard({ address, title, state, msg, label }) {
  const style = styleOf(state);
  return card({
    summary: `${label} · ${address}`,
    header: {
      title: plain(`${style.label} · ${address}`),
      subtitle: plain(title),
      template: "grey",
      text_tag_list: [{ tag: "text_tag", text: plain(label), color: "neutral" }],
    },
    elements: [{ tag: "markdown", content: escapeMd(msg || style.label), text_size: "notation" }],
  });
}
````

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test test/cards.test.mjs`
Expected: PASS（10 个测试）

- [ ] **Step 5: 提交**

```bash
git add lib/cards.mjs test/cards.test.mjs
git commit -m "feat(feishu-bridge): build reminder, topic and collapsed cards"
```

---

### Task 4: 回调和话题消息的规划

**Files:**
- Create: `lib/actions.mjs`
- Test: `test/actions.test.mjs`

**Interfaces:**
- Consumes: Task 2 的 `createModel`（只在测试里），Task 3 的 `KEY_BUTTONS`、`REPLY_INPUT`
- Produces:
  - `MAX_HANDLED = 200`
  - `parseJson(text) → any|null`
  - `stripMentions(content, mentions) → string`
  - `planCardAction(model, ev|null, owner) → Action`（只会往 `persisted.handled_message_ids` 里加 id）
  - `planThreadMessage(model, ev|null, owner) → Action`（同上）

lark-cli 输出的事件字段（已压平）：
- `card.action.trigger`：`event_id`、`operator_id`、`message_id`、`chat_id`、`action_tag`、`action_value`（JSON 字符串）、`action_name`、`form_value`（JSON 字符串，按组件 `name` 映射）。
- `im.message.receive_v1`：`message_id`、`chat_id`、`sender_id`、`message_type`、`content`（文本已渲染，@ 被换成显示名）、`mentions`、`root_id`、`thread_id`。

- [ ] **Step 1: 写失败的测试**

```js
// test/actions.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_HANDLED, planCardAction, planThreadMessage, stripMentions } from "../lib/actions.mjs";
import { createModel } from "../lib/policy.mjs";

const OWNER = "ou_me";

function setup({ state = "blocked", resolved = false, ended = false, live = true } = {}) {
  const m = createModel({
    version: 1,
    chat_id: "oc_chat",
    terminals: {
      "devbox/t1s": {
        root_message_id: "om_root",
        title: "myapp / fix",
        notified_status_ms: 5,
        latest_card: { message_id: "om_card", state, msg: "q", status_ms: 5, resolved },
        ended,
      },
    },
    handled_message_ids: [],
  });
  if (live) m.live.set("devbox/t1s", { status: { state, app: "claude", msg: "q", kind: null }, statusMs: 5, where: null, name: null });
  return m;
}
const click = (extra = {}) => ({ event_id: "ev1", operator_id: OWNER, message_id: "om_card", chat_id: "oc_chat", action_tag: "button", action_value: "", form_value: "", ...extra });
const keyClick = (key, extra = {}) => click({ action_value: JSON.stringify({ op: "key", key }), ...extra });
const formClick = (text, extra = {}) => click({ action_name: "reply_submit", form_value: JSON.stringify({ reply: text }), ...extra });
const message = (extra = {}) => ({ message_id: "om_msg", chat_id: "oc_chat", sender_id: OWNER, message_type: "text", content: "继续", mentions: [], root_id: "om_root", ...extra });

test("clicks from anyone else are ignored", () => {
  assert.deepEqual(planCardAction(setup(), keyClick("y", { operator_id: "ou_other" }), OWNER), { type: "ignore" });
  assert.deepEqual(planCardAction(setup(), null, OWNER), { type: "ignore" });
});

test("a key button becomes hc keys", () => {
  const m = setup();
  assert.deepEqual(planCardAction(m, keyClick("y"), OWNER), {
    type: "run", address: "devbox/t1s", replyTo: "om_card", cmd: { kind: "keys", keys: ["y"] },
  });
  assert.deepEqual(m.persisted.handled_message_ids, ["ev1"]);
});

test("the same event id is handled once", () => {
  const m = setup();
  planCardAction(m, keyClick("y"), OWNER);
  assert.deepEqual(planCardAction(m, keyClick("y"), OWNER), { type: "ignore" });
});

test("unknown keys are ignored", () => {
  assert.deepEqual(planCardAction(setup(), keyClick("rm -rf"), OWNER), { type: "ignore" });
  assert.deepEqual(planCardAction(setup(), click({ action_value: "not json" }), OWNER), { type: "ignore" });
});

test("a form reply becomes hc send, forced only while blocked", () => {
  assert.deepEqual(planCardAction(setup(), formClick("  换个方案  "), OWNER), {
    type: "run", address: "devbox/t1s", replyTo: "om_card", cmd: { kind: "send", text: "换个方案", force: true },
  });
  assert.equal(planCardAction(setup({ state: "done" }), formClick("继续"), OWNER).cmd.force, false);
  assert.deepEqual(planCardAction(setup(), formClick("   "), OWNER), { type: "ignore" });
});

test("old, handled or dead cards are rejected with a reason", () => {
  assert.deepEqual(planCardAction(setup(), keyClick("y", { message_id: "om_old" }), OWNER), {
    type: "reject", replyTo: "om_old", reason: "这张卡片已过期，请用这个话题里最新的一张。",
  });
  assert.equal(planCardAction(setup({ resolved: true }), keyClick("y"), OWNER).reason, "这个提醒已经处理过了。");
  assert.equal(planCardAction(setup({ live: false }), keyClick("y"), OWNER).reason, "devbox/t1s 已结束。");
  assert.equal(planCardAction(setup({ ended: true }), keyClick("y"), OWNER).reason, "devbox/t1s 已结束。");
});

test("a topic message from the owner becomes hc send", () => {
  const m = setup();
  assert.deepEqual(planThreadMessage(m, message(), OWNER), {
    type: "run", address: "devbox/t1s", replyTo: "om_msg", cmd: { kind: "send", text: "继续", force: true },
  });
  assert.deepEqual(m.persisted.handled_message_ids, ["om_msg"]);
  assert.deepEqual(planThreadMessage(m, message(), OWNER), { type: "ignore" });
});

test("topic messages outside the bridge's topics are ignored", () => {
  assert.deepEqual(planThreadMessage(setup(), message({ chat_id: "oc_other" }), OWNER), { type: "ignore" });
  assert.deepEqual(planThreadMessage(setup(), message({ sender_id: "ou_other" }), OWNER), { type: "ignore" });
  assert.deepEqual(planThreadMessage(setup(), message({ root_id: "" }), OWNER), { type: "ignore" });
  assert.deepEqual(planThreadMessage(setup(), message({ root_id: "om_unknown" }), OWNER), { type: "ignore" });
  assert.deepEqual(planThreadMessage(setup(), null, OWNER), { type: "ignore" });
});

test("non-text and dead-terminal messages are rejected", () => {
  assert.equal(planThreadMessage(setup(), message({ message_type: "image" }), OWNER).reason, "只支持文字消息。");
  assert.equal(planThreadMessage(setup({ live: false }), message(), OWNER).reason, "devbox/t1s 已结束。");
});

test("mentions of the bot are stripped", () => {
  assert.equal(stripMentions("@Herdr Bot 继续吧", [{ name: "Herdr Bot" }]), "继续吧");
  assert.equal(stripMentions("继续", undefined), "继续");
  const m = setup();
  assert.equal(planThreadMessage(m, message({ content: "@Herdr Bot y", mentions: [{ name: "Herdr Bot" }] }), OWNER).cmd.text, "y");
});

test("the handled list keeps only the newest ids", () => {
  const m = setup();
  for (let i = 0; i < MAX_HANDLED + 5; i++) planCardAction(m, keyClick("y", { event_id: `ev${i}` }), OWNER);
  assert.equal(m.persisted.handled_message_ids.length, MAX_HANDLED);
  assert.equal(m.persisted.handled_message_ids[0], "ev5");
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test test/actions.test.mjs`
Expected: FAIL，报 `Cannot find module` …`actions.mjs`

- [ ] **Step 3: 写实现**

```js
// lib/actions.mjs
// Turns Feishu card clicks and topic messages into terminal commands.
// Only mutates persisted.handled_message_ids. No I/O.
import { KEY_BUTTONS, REPLY_INPUT } from "./cards.mjs";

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

function remember(persisted, id) {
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
const isGone = (model, address, topic) => topic.ended || !model.live.has(address);

function sendCommand(model, address, raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  return { kind: "send", text, force: model.live.get(address)?.status?.state === "blocked" };
}

export function planCardAction(model, ev, owner) {
  const p = model.persisted;
  if (!ev || ev.operator_id !== owner) return IGNORE;
  if (ev.event_id && p.handled_message_ids.includes(ev.event_id)) return IGNORE;
  remember(p, ev.event_id);

  const replyTo = ev.message_id;
  const hit = findTopic(model, (t) => t.latest_card?.message_id === ev.message_id);
  if (!hit) return reject(replyTo, "这张卡片已过期，请用这个话题里最新的一张。");
  if (hit.topic.latest_card.resolved) return reject(replyTo, "这个提醒已经处理过了。");
  if (isGone(model, hit.address, hit.topic)) return reject(replyTo, `${hit.address} 已结束。`);

  const form = parseJson(ev.form_value);
  if (form && typeof form === "object" && REPLY_INPUT in form) {
    const cmd = sendCommand(model, hit.address, form[REPLY_INPUT]);
    return cmd ? { type: "run", address: hit.address, replyTo, cmd } : IGNORE;
  }
  const value = parseJson(ev.action_value);
  if (value?.op === "key" && ALLOWED_KEYS.has(value.key)) {
    return { type: "run", address: hit.address, replyTo, cmd: { kind: "keys", keys: [value.key] } };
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
  if (ev.message_type !== "text") return reject(replyTo, "只支持文字消息。");
  if (isGone(model, hit.address, hit.topic)) return reject(replyTo, `${hit.address} 已结束。`);
  const cmd = sendCommand(model, hit.address, stripMentions(ev.content, ev.mentions));
  return cmd ? { type: "run", address: hit.address, replyTo, cmd } : IGNORE;
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test test/actions.test.mjs`
Expected: PASS（11 个测试）

- [ ] **Step 5: 提交**

```bash
git add lib/actions.mjs test/actions.test.mjs
git commit -m "feat(feishu-bridge): turn card clicks and topic replies into terminal commands"
```

---

### Task 5: 外部命令：run、hc、lark

**Files:**
- Create: `lib/run.mjs`
- Create: `lib/hc.mjs`
- Create: `lib/lark.mjs`
- Test: `test/run.test.mjs`
- Test: `test/hc.test.mjs`
- Test: `test/lark.test.mjs`

**Interfaces:**
- Consumes: 无
- Produces:
  - `run(cmd, args, { input = "", timeoutMs = 60000 }) → Promise<{ code: number, stdout: string, stderr: string }>`（不会 reject；启动失败或超时时 `code` 为 -1 或非 0）
  - `SCREEN_LINES = 15`、`MAX_LINE = 200`、`lastLines(text, n = 15) → string`
  - `createHc(run) → { readScreen(address) → Promise<string>, keys(address, keys[]) → Promise<void>, send(address, text, { force }) → Promise<void> }`（`keys`、`send` 失败时 throw `Error`，message 来自 hc 的错误信封）
  - `parseEnvelope(result) → data`（失败 throw）
  - `createLark(run, { retries = 3 }) → { ownerOpenId(), createTopicChat(name, owner) → chat_id, sendCard(chatId, card, key?) → message_id, replyCard(messageId, card, key?) → message_id, replyText(messageId, text, key?), patchCard(messageId, card) }`

已核对的 lark-cli 用法：`+messages-send`、`+messages-reply` 的 `--content -` 从 stdin 读；`--idempotency-key` 最多 50 字符；`im messages patch --message-id X --data -` 的 body 是 `{"content": "<卡片 JSON 字符串>"}`；成功时 stdout 是 `{"ok":true,"data":{...}}`，失败时 stderr 是 `{"ok":false,"error":{"type","subtype","message",...}}`；`lark-cli auth status` 直接输出 JSON（不是信封），owner 在 `identities.user.openId`。hc 出错时 stderr 是 `{"error":{"kind","message","hint"}}`。

- [ ] **Step 1: 写失败的测试**

```js
// test/run.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { run } from "../lib/run.mjs";

test("run feeds stdin and collects stdout", async () => {
  const r = await run(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "hi" });
  assert.deepEqual(r, { code: 0, stdout: "hi", stderr: "" });
});

test("run reports a nonzero exit code and stderr", async () => {
  const r = await run(process.execPath, ["-e", "console.error('bad'); process.exit(3)"]);
  assert.equal(r.code, 3);
  assert.equal(r.stderr.trim(), "bad");
});

test("run reports a missing program as code -1", async () => {
  const r = await run("definitely-not-a-program-xyz", []);
  assert.equal(r.code, -1);
});

test("run stops a program that runs past its timeout", async () => {
  const r = await run(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 100 });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /timed out after 100 ms/);
});
```

```js
// test/hc.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_LINE, createHc, lastLines } from "../lib/hc.mjs";

function fakeRun(result) {
  const calls = [];
  const run = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, input: opts.input });
    return result;
  };
  return { run, calls };
}

test("lastLines keeps the last 15 non-empty lines and trims long ones", () => {
  const text = ["", ...Array.from({ length: 20 }, (_, i) => `l${i}   `), "", "x".repeat(MAX_LINE + 5), "   "].join("\n");
  const lines = lastLines(text).split("\n");
  assert.equal(lines.length, 15);
  assert.equal(lines[0], "l6");
  assert.equal(lines[13], "l19");
  assert.equal(lines[14], "x".repeat(MAX_LINE) + "…");
});

test("readScreen reads the visible screen and returns '' on failure", async () => {
  const ok = fakeRun({ code: 0, stdout: "a\n\nb\n", stderr: "" });
  assert.equal(await createHc(ok.run).readScreen("devbox/t1s"), "a\nb");
  assert.deepEqual(ok.calls[0], { cmd: "hc", args: ["read", "--lines", "0", "--", "devbox/t1s"], input: undefined });
  const bad = fakeRun({ code: 3, stdout: "", stderr: "" });
  assert.equal(await createHc(bad.run).readScreen("t1"), "");
});

test("keys and send pass the address after --", async () => {
  const f = fakeRun({ code: 0, stdout: "", stderr: "" });
  const hc = createHc(f.run);
  await hc.keys("t1", ["y"]);
  await hc.send("t1", "-n 继续", { force: true });
  await hc.send("t1", "ok", { force: false });
  assert.deepEqual(f.calls.map((c) => c.args), [
    ["keys", "--", "t1", "y"],
    ["send", "--force", "--", "t1", "-n 继续"],
    ["send", "--", "t1", "ok"],
  ]);
});

test("hc failures throw the hc error message", async () => {
  const f = fakeRun({ code: 9, stdout: "", stderr: JSON.stringify({ error: { kind: "blocked", message: "t1 is blocked" } }) });
  await assert.rejects(createHc(f.run).send("t1", "x"), /blocked: t1 is blocked/);
  const g = fakeRun({ code: 1, stdout: "", stderr: "plain failure" });
  await assert.rejects(createHc(g.run).keys("t1", ["y"]), /plain failure/);
});
```

```js
// test/lark.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createLark, parseEnvelope } from "../lib/lark.mjs";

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

test("calls retry three times, then throw the last error", async () => {
  const f = fakeRun(fail("one"), fail("two"), ok({ message_id: "om_4" }));
  assert.equal(await createLark(f.run).replyCard("om_root", {}), "om_4");
  assert.equal(f.calls.length, 3);
  const g = fakeRun(fail("always"));
  await assert.rejects(createLark(g.run).replyText("om_x", "x"), /always/);
  assert.equal(g.calls.length, 3);
});

test("ownerOpenId reads the user identity from auth status", async () => {
  const status = { code: 0, stdout: JSON.stringify({ identities: { user: { openId: "ou_me" } } }), stderr: "" };
  assert.equal(await createLark(fakeRun(status).run).ownerOpenId(), "ou_me");
  assert.equal(await createLark(fakeRun({ code: 1, stdout: "", stderr: "x" }).run).ownerOpenId(), null);
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test test/run.test.mjs test/hc.test.mjs test/lark.test.mjs`
Expected: FAIL，报 `Cannot find module`

- [ ] **Step 3: 写实现**

```js
// lib/run.mjs
// Runs one command to completion: feeds stdin, collects output, enforces a timeout. Never rejects.
import { spawn } from "node:child_process";

export function run(cmd, args, { input = "", timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    timer = setTimeout(() => {
      stderr += `\n[run] timed out after ${timeoutMs} ms`;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      stderr += String(err);
      finish(-1);
    });
    child.on("close", (code) => finish(code ?? -1));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
```

```js
// lib/hc.mjs
// The three hc calls the bridge needs. `run` is injected (lib/run.mjs in production).

export const SCREEN_LINES = 15;
export const MAX_LINE = 200;

export function lastLines(text, n = SCREEN_LINES) {
  return String(text)
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.length > 0)
    .slice(-n)
    .map((line) => (line.length > MAX_LINE ? line.slice(0, MAX_LINE) + "…" : line))
    .join("\n");
}

function hcError(r) {
  try {
    const e = JSON.parse(r.stderr).error;
    if (e) return `${e.kind}: ${e.message}`;
  } catch {}
  return (r.stderr || `hc exited with ${r.code}`).trim().slice(0, 300);
}

export function createHc(run) {
  return {
    async readScreen(address) {
      const r = await run("hc", ["read", "--lines", "0", "--", address], { timeoutMs: 20_000 });
      return r.code === 0 ? lastLines(r.stdout) : "";
    },
    async keys(address, keys) {
      const r = await run("hc", ["keys", "--", address, ...keys], { timeoutMs: 20_000 });
      if (r.code !== 0) throw new Error(hcError(r));
    },
    async send(address, text, { force = false } = {}) {
      const args = ["send", ...(force ? ["--force"] : []), "--", address, text];
      const r = await run("hc", args, { timeoutMs: 90_000 });
      if (r.code !== 0) throw new Error(hcError(r));
    },
  };
}
```

```js
// lib/lark.mjs
// Feishu calls through lark-cli, always as the bot. Every call is retried.

function larkError(r) {
  try {
    const e = JSON.parse(r.stderr).error;
    if (e) return [e.type, e.subtype, e.message].filter(Boolean).join(": ");
  } catch {}
  return (r.stderr || r.stdout || `lark-cli exited with ${r.code}`).trim().slice(0, 300);
}

export function parseEnvelope(r) {
  let env = null;
  if (r.code === 0) {
    try {
      env = JSON.parse(r.stdout);
    } catch {}
  }
  if (!env || env.ok !== true) throw new Error(larkError(r));
  return env.data ?? {};
}

export function createLark(run, { retries = 3 } = {}) {
  async function call(args, input) {
    let last;
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        return parseEnvelope(await run("lark-cli", args, { input, timeoutMs: 30_000 }));
      } catch (err) {
        last = err;
      }
    }
    throw last;
  }
  const withKey = (args, key) => (key ? [...args, "--idempotency-key", key] : args);

  return {
    async ownerOpenId() {
      const r = await run("lark-cli", ["auth", "status"], { timeoutMs: 15_000 });
      try {
        return JSON.parse(r.stdout).identities?.user?.openId ?? null;
      } catch {
        return null;
      }
    },
    async createTopicChat(name, owner) {
      const data = await call(["im", "+chat-create", "--as", "bot", "--name", name, "--chat-mode", "topic", "--users", owner]);
      return data.chat_id;
    },
    async sendCard(chatId, card, key) {
      const args = ["im", "+messages-send", "--as", "bot", "--chat-id", chatId, "--msg-type", "interactive", "--content", "-"];
      return (await call(withKey(args, key), JSON.stringify(card))).message_id;
    },
    async replyCard(messageId, card, key) {
      const args = ["im", "+messages-reply", "--as", "bot", "--message-id", messageId, "--reply-in-thread", "--msg-type", "interactive", "--content", "-"];
      return (await call(withKey(args, key), JSON.stringify(card))).message_id;
    },
    async replyText(messageId, text, key) {
      const args = ["im", "+messages-reply", "--as", "bot", "--message-id", messageId, "--reply-in-thread", "--text", "-"];
      await call(withKey(args, key), text);
    },
    async patchCard(messageId, card) {
      const args = ["im", "messages", "patch", "--as", "bot", "--message-id", messageId, "--data", "-"];
      await call(args, JSON.stringify({ content: JSON.stringify(card) }));
    },
  };
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test test/run.test.mjs test/hc.test.mjs test/lark.test.mjs`
Expected: PASS（4 + 4 + 7 个测试）

- [ ] **Step 5: 用真实的 hc 核对参数写法**

用 `--` 分隔地址是计划里的推断，要实测一次。在仓库根目录执行：

```bash
hc run --bg --no-notify --name hcargs-probe -- sh -c 'read a; echo "got:$a"; read b'
node -e 'import("./lib/hc.mjs").then(async ({ createHc }) => { const { run } = await import("./lib/run.mjs"); const hc = createHc(run); await hc.keys("hcargs-probe", ["y", "enter"]); console.log(JSON.stringify(await hc.readScreen("hcargs-probe"))); })'
hc kill hcargs-probe; hc rm hcargs-probe
```

Expected: 打印的屏幕里有 `got:y`。如果 hc 不接受 `--`，把 `lib/hc.mjs` 里的 `"--", ` 去掉，同步改 `test/hc.test.mjs` 里的期望参数，重跑测试。

- [ ] **Step 6: 提交**

```bash
git add lib/run.mjs lib/hc.mjs lib/lark.mjs test/run.test.mjs test/hc.test.mjs test/lark.test.mjs
git commit -m "feat(feishu-bridge): wrap hc and lark-cli calls"
```

---

### Task 6: 状态文件和子进程守护

**Files:**
- Create: `lib/store.mjs`
- Create: `lib/supervise.mjs`
- Test: `test/store.test.mjs`
- Test: `test/supervise.test.mjs`

**Interfaces:**
- Consumes: 无
- Produces:
  - `DEFAULT_DIR`（`~/.local/state/herdr-feishu-bridge`）、`emptyState() → persisted`
  - `createStore(dir = DEFAULT_DIR) → { dir, file, load() → Promise<persisted>, save(persisted) → Promise<void> }`（`load` 在文件不存在时返回 `emptyState()`；文件损坏时 throw，不悄悄重建，免得重复建群）
  - `MIN_DELAY_MS = 1000`、`MAX_DELAY_MS = 60000`、`HEALTHY_MS = 300000`、`nextDelay(previousMs, ranMs) → number`
  - `supervise({ name, cmd, args, onLine, log, spawnFn? }) → { stop() }`

`supervise` 必须让子进程的 stdin 保持打开：`lark-cli event consume` 在 stdin 关闭时会自己退出。

- [ ] **Step 1: 写失败的测试**

```js
// test/store.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, emptyState } from "../lib/store.mjs";

test("load returns an empty state when there is no file", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "fb-")), "nested");
  assert.deepEqual(await createStore(dir).load(), emptyState());
});

test("save then load round-trips and leaves no temp files", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "fb-")), "nested");
  const store = createStore(dir);
  const state = { ...emptyState(), chat_id: "oc_1", terminals: { t1: { root_message_id: "om_r" } } };
  await store.save(state);
  assert.deepEqual(await store.load(), state);
  assert.deepEqual(await readdir(dir), ["state.json"]);
});

test("a corrupt file is an error, not a fresh start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fb-"));
  await writeFile(join(dir, "state.json"), "{broken");
  await assert.rejects(createStore(dir).load());
});
```

```js
// test/supervise.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { HEALTHY_MS, MAX_DELAY_MS, MIN_DELAY_MS, nextDelay, supervise } from "../lib/supervise.mjs";

test("nextDelay doubles up to the cap and resets after a healthy run", () => {
  assert.equal(nextDelay(0, 10), MIN_DELAY_MS);
  assert.equal(nextDelay(1_000, 10), 2_000);
  assert.equal(nextDelay(32_000, 10), MAX_DELAY_MS);
  assert.equal(nextDelay(MAX_DELAY_MS, 10), MAX_DELAY_MS);
  assert.equal(nextDelay(8_000, HEALTHY_MS), MIN_DELAY_MS);
});

test("supervise feeds stdout lines to the handler and stops cleanly", async () => {
  const lines = [];
  await new Promise((resolve) => {
    const sup = supervise({
      name: "t",
      cmd: process.execPath,
      args: ["-e", "console.log('a'); console.log('b'); setTimeout(() => {}, 10000)"],
      log: () => {},
      onLine: (line) => {
        lines.push(line);
        if (lines.length === 2) {
          sup.stop();
          resolve();
        }
      },
    });
  });
  assert.deepEqual(lines, ["a", "b"]);
});

test("supervise restarts a child that exits and keeps its stdin open", async () => {
  const lines = [];
  const logs = [];
  await new Promise((resolve) => {
    const sup = supervise({
      name: "t",
      cmd: process.execPath,
      args: ["-e", "process.stdin.resume(); process.stdin.on('end', () => console.log('stdin closed')); console.log('up'); setTimeout(() => process.exit(0), 200)"],
      log: (m) => logs.push(m),
      onLine: (line) => {
        lines.push(line);
        if (lines.filter((l) => l === "up").length === 2) {
          sup.stop();
          resolve();
        }
      },
    });
  });
  assert.equal(lines.includes("stdin closed"), false);
  assert.ok(logs.some((m) => m.includes("restarting in 1000 ms")));
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test test/store.test.mjs test/supervise.test.mjs`
Expected: FAIL，报 `Cannot find module`

- [ ] **Step 3: 写实现**

```js
// lib/store.mjs
// Reads and writes state.json. Writes go to a temp file first, then rename.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_DIR = join(homedir(), ".local", "state", "herdr-feishu-bridge");

export function emptyState() {
  return { version: 1, chat_id: null, terminals: {}, handled_message_ids: [] };
}

export function createStore(dir = DEFAULT_DIR) {
  const file = join(dir, "state.json");
  return {
    dir,
    file,
    async load() {
      let text;
      try {
        text = await readFile(file, "utf8");
      } catch (err) {
        if (err.code === "ENOENT") return emptyState();
        throw err;
      }
      return { ...emptyState(), ...JSON.parse(text) };
    },
    async save(state) {
      await mkdir(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2));
      await rename(tmp, file);
    },
  };
}
```

```js
// lib/supervise.mjs
// Keeps a long-running child alive: restarts it with backoff and hands each stdout line to onLine.
// The child's stdin stays open, because `lark-cli event consume` exits when stdin closes.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export const MIN_DELAY_MS = 1_000;
export const MAX_DELAY_MS = 60_000;
export const HEALTHY_MS = 5 * 60_000;

export function nextDelay(previousMs, ranMs) {
  if (!previousMs || ranMs >= HEALTHY_MS) return MIN_DELAY_MS;
  return Math.min(previousMs * 2, MAX_DELAY_MS);
}

export function supervise({ name, cmd, args, onLine, log, spawnFn = spawn }) {
  let child = null;
  let stopped = false;
  let delay = 0;
  let timer = null;

  function start() {
    const startedAt = Date.now();
    let ended = false;
    child = spawnFn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        onLine(line);
      } catch (err) {
        log(`${name}: handler error: ${err.stack || err}`);
      }
    });
    createInterface({ input: child.stderr }).on("line", (line) => log(`${name}: ${line}`));
    const onEnd = (why) => {
      if (ended) return;
      ended = true;
      child = null;
      if (stopped) return;
      delay = nextDelay(delay, Date.now() - startedAt);
      log(`${name}: ${why}; restarting in ${delay} ms`);
      timer = setTimeout(start, delay);
    };
    child.on("error", (err) => onEnd(`spawn error: ${err.message}`));
    child.on("close", (code, signal) => onEnd(`exited (code ${code}, signal ${signal})`));
  }

  start();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      if (child) child.kill("SIGTERM");
    },
  };
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test test/store.test.mjs test/supervise.test.mjs`
Expected: PASS（3 + 3 个测试；重启那个测试大约要 1 秒）

- [ ] **Step 5: 提交**

```bash
git add lib/store.mjs lib/supervise.mjs test/store.test.mjs test/supervise.test.mjs
git commit -m "feat(feishu-bridge): persist state and supervise long-running children"
```

---

### Task 7: 执行器

**Files:**
- Create: `lib/executor.mjs`
- Test: `test/executor.test.mjs`

**Interfaces:**
- Consumes:
  - Task 2 `createModel`（测试里）
  - Task 3 `rootCard`、`statusCard`、`collapsedCard`
  - Task 5 的 hc 接口（`readScreen`、`keys`、`send`）和 lark 接口（`sendCard`、`replyCard`、`replyText`、`patchCard`）
  - Task 6 的 store 接口（`save`）
- Produces:
  - `idempotencyKey(...parts) → string`（`hb-` 开头，非 `[A-Za-z0-9_-]` 的字符换成 `_`，最多 50 字符）
  - `createExecutor({ model, hc, lark, store, log }) → { perform(action) → Promise<void> }`（永远不 throw；出错写 `log`）

行为（来自 spec 的“数据流”）：
- `notify`：读屏幕；话题没有 `root_message_id` 就先发话题首卡并保存；在话题里回复状态卡片；更新 `latest_card` 并保存；上一张卡片未处理时，改成“已被新提醒取代”。
- `resolve`：最新卡片未处理时标记 `resolved` 并保存，再改成 label 对应的折叠卡片。
- `end`：保存；在话题里回复“<地址> 已结束。”；最新卡片未处理时改成“已结束”。
- `run`：保存（记录已处理的 id）；执行 `hc keys` 或 `hc send`；成功回复“已发送到 <地址>”，失败回复“发送到 <地址> 失败：<原因>”。
- `reject`：保存；回复 reason。
- `ignore` 或 null：什么都不做。

- [ ] **Step 1: 写失败的测试**

```js
// test/executor.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createExecutor, idempotencyKey } from "../lib/executor.mjs";
import { createModel } from "../lib/policy.mjs";

const blocked = { state: "blocked", app: "claude", msg: "继续吗？", kind: "question" };
const done = { state: "done", app: "claude", msg: "好了", kind: null };

function setup(topic) {
  const calls = [];
  const logs = [];
  const model = createModel({
    version: 1,
    chat_id: "oc_chat",
    terminals: { "devbox/t1s": { root_message_id: null, title: "myapp / fix", notified_status_ms: 5, latest_card: null, ended: false, ...topic } },
    handled_message_ids: [],
  });
  let n = 0;
  const lark = {
    async sendCard(chatId, card, key) { calls.push(["sendCard", chatId, card.header.template, key]); return `om_root${++n}`; },
    async replyCard(messageId, card, key) { calls.push(["replyCard", messageId, card.header.template, key]); return `om_card${++n}`; },
    async replyText(messageId, text) { calls.push(["replyText", messageId, text]); },
    async patchCard(messageId, card) { calls.push(["patchCard", messageId, card.header.text_tag_list[0].text.content]); },
  };
  const hc = {
    async readScreen(address) { calls.push(["readScreen", address]); return "line"; },
    async keys(address, keys) { calls.push(["keys", address, keys]); },
    async send(address, text, opts) { calls.push(["send", address, text, opts.force]); },
  };
  const store = { saves: 0, async save() { this.saves += 1; } };
  const executor = createExecutor({ model, hc, lark, store, log: (m) => logs.push(m) });
  return { executor, model, calls, logs, store, lark, hc };
}

test("idempotencyKey is safe and short", () => {
  assert.equal(idempotencyKey("st", "devbox/t1s", "5"), "hb-st-devbox_t1s-5");
  assert.equal(idempotencyKey("x".repeat(80)).length, 50);
});

test("the first notify opens a topic, then replies with the status card", async () => {
  const { executor, model, calls, store } = setup();
  await executor.perform({ type: "notify", address: "devbox/t1s", status: blocked, statusMs: 5 });
  assert.deepEqual(calls, [
    ["readScreen", "devbox/t1s"],
    ["sendCard", "oc_chat", "blue", "hb-root-devbox_t1s"],
    ["replyCard", "om_root1", "orange", "hb-st-devbox_t1s-5"],
  ]);
  const topic = model.persisted.terminals["devbox/t1s"];
  assert.equal(topic.root_message_id, "om_root1");
  assert.deepEqual(topic.latest_card, { message_id: "om_card2", state: "blocked", msg: "继续吗？", status_ms: 5, resolved: false });
  assert.ok(store.saves >= 2);
});

test("a later notify reuses the topic and collapses the previous card", async () => {
  const { executor, calls } = setup({
    root_message_id: "om_root",
    latest_card: { message_id: "om_old", state: "blocked", msg: "q", status_ms: 4, resolved: false },
  });
  await executor.perform({ type: "notify", address: "devbox/t1s", status: done, statusMs: 6 });
  assert.deepEqual(calls, [
    ["readScreen", "devbox/t1s"],
    ["replyCard", "om_root", "green", "hb-st-devbox_t1s-6"],
    ["patchCard", "om_old", "已被新提醒取代"],
  ]);
});

test("resolve collapses the latest card once", async () => {
  const { executor, model, calls } = setup({
    root_message_id: "om_root",
    latest_card: { message_id: "om_card", state: "blocked", msg: "q", status_ms: 5, resolved: false },
  });
  await executor.perform({ type: "resolve", address: "devbox/t1s", label: "已继续" });
  await executor.perform({ type: "resolve", address: "devbox/t1s", label: "已继续" });
  assert.deepEqual(calls, [["patchCard", "om_card", "已继续"]]);
  assert.equal(model.persisted.terminals["devbox/t1s"].latest_card.resolved, true);
});

test("end posts in the topic and collapses the latest card", async () => {
  const { executor, calls } = setup({
    root_message_id: "om_root",
    ended: true,
    latest_card: { message_id: "om_card", state: "done", msg: "好了", status_ms: 5, resolved: false },
  });
  await executor.perform({ type: "end", address: "devbox/t1s" });
  assert.deepEqual(calls, [
    ["replyText", "om_root", "devbox/t1s 已结束。"],
    ["patchCard", "om_card", "已结束"],
  ]);
});

test("run sends keys or text and confirms in the thread", async () => {
  const { executor, calls } = setup();
  await executor.perform({ type: "run", address: "devbox/t1s", replyTo: "om_click", cmd: { kind: "keys", keys: ["y"] } });
  await executor.perform({ type: "run", address: "devbox/t1s", replyTo: "om_msg", cmd: { kind: "send", text: "继续", force: true } });
  assert.deepEqual(calls, [
    ["keys", "devbox/t1s", ["y"]],
    ["replyText", "om_click", "已发送到 devbox/t1s"],
    ["send", "devbox/t1s", "继续", true],
    ["replyText", "om_msg", "已发送到 devbox/t1s"],
  ]);
});

test("a failed hc call is reported back in the thread", async () => {
  const { executor, calls, hc } = setup();
  hc.send = async () => { throw new Error("blocked: t1 is blocked"); };
  await executor.perform({ type: "run", address: "devbox/t1s", replyTo: "om_msg", cmd: { kind: "send", text: "x", force: false } });
  assert.deepEqual(calls, [["replyText", "om_msg", "发送到 devbox/t1s 失败：blocked: t1 is blocked"]]);
});

test("reject replies with the reason; ignore does nothing", async () => {
  const { executor, calls } = setup();
  await executor.perform({ type: "reject", replyTo: "om_old", reason: "这张卡片已过期，请用这个话题里最新的一张。" });
  await executor.perform({ type: "ignore" });
  await executor.perform(null);
  assert.deepEqual(calls, [["replyText", "om_old", "这张卡片已过期，请用这个话题里最新的一张。"]]);
});

test("Feishu errors are logged, not thrown", async () => {
  const { executor, logs, lark } = setup({ root_message_id: "om_root" });
  lark.replyCard = async () => { throw new Error("api: down"); };
  await executor.perform({ type: "notify", address: "devbox/t1s", status: blocked, statusMs: 5 });
  assert.deepEqual(logs, ["notify devbox/t1s failed: api: down"]);
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test test/executor.test.mjs`
Expected: FAIL，报 `Cannot find module` …`executor.mjs`

- [ ] **Step 3: 写实现**

```js
// lib/executor.mjs
// Carries out actions from policy.mjs and actions.mjs against hc and Feishu, and saves state.
import { collapsedCard, rootCard, statusCard } from "./cards.mjs";

export function idempotencyKey(...parts) {
  return ["hb", ...parts].join("-").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 50);
}

export function createExecutor({ model, hc, lark, store, log }) {
  const topics = () => model.persisted.terminals;
  const save = () => store.save(model.persisted);

  async function notify({ address, status, statusMs }) {
    const topic = topics()[address];
    const screen = await hc.readScreen(address);
    if (!topic.root_message_id) {
      topic.root_message_id = await lark.sendCard(
        model.persisted.chat_id,
        rootCard({ address, title: topic.title, app: status.app }),
        idempotencyKey("root", address),
      );
      await save();
    }
    const messageId = await lark.replyCard(
      topic.root_message_id,
      statusCard({ address, title: topic.title, status, screen }),
      idempotencyKey("st", address, String(statusMs)),
    );
    const previous = topic.latest_card;
    topic.latest_card = { message_id: messageId, state: status.state, msg: status.msg, status_ms: statusMs, resolved: false };
    await save();
    if (previous && !previous.resolved) {
      await lark.patchCard(
        previous.message_id,
        collapsedCard({ address, title: topic.title, state: previous.state, msg: previous.msg, label: "已被新提醒取代" }),
      );
    }
  }

  async function collapseLatest(address, label) {
    const topic = topics()[address];
    const card = topic?.latest_card;
    if (!card || card.resolved) return;
    card.resolved = true;
    await save();
    await lark.patchCard(card.message_id, collapsedCard({ address, title: topic.title, state: card.state, msg: card.msg, label }));
  }

  async function end({ address }) {
    const topic = topics()[address];
    await save();
    await lark.replyText(topic.root_message_id, `${address} 已结束。`, idempotencyKey("end", address));
    await collapseLatest(address, "已结束");
  }

  async function runCommand({ address, replyTo, cmd }) {
    await save();
    try {
      if (cmd.kind === "keys") await hc.keys(address, cmd.keys);
      else await hc.send(address, cmd.text, { force: cmd.force });
    } catch (err) {
      await lark.replyText(replyTo, `发送到 ${address} 失败：${err.message}`);
      return;
    }
    await lark.replyText(replyTo, `已发送到 ${address}`);
  }

  async function perform(action) {
    if (!action || action.type === "ignore") return;
    try {
      switch (action.type) {
        case "notify":
          return await notify(action);
        case "resolve":
          return await collapseLatest(action.address, action.label);
        case "end":
          return await end(action);
        case "run":
          return await runCommand(action);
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
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test test/executor.test.mjs`
Expected: PASS（9 个测试）

- [ ] **Step 5: 跑全部测试**

Run: `node --test "test/*.test.mjs"`
Expected: PASS，0 失败

- [ ] **Step 6: 提交**

```bash
git add lib/executor.mjs test/executor.test.mjs
git commit -m "feat(feishu-bridge): carry out reminders, collapses and replies"
```

---

### Task 8: 入口、启动脚本、模拟 agent 和说明

**Files:**
- Create: `bridge.mjs`
- Create: `run.sh`
- Create: `start.sh`
- Create: `dev/fake-agent.sh`
- Create: `README.md`

**Interfaces:**
- Consumes: Task 1–7 的全部导出
- Produces: 可运行的桥；`start.sh` 启动名为 `feishu-bridge` 的 hc 终端；`dev/fake-agent.sh` 是端到端测试用的模拟 agent

- [ ] **Step 1: 写入口**

```js
#!/usr/bin/env node
// bridge.mjs
// Feishu reminder bridge: hc agent status -> Feishu topic chat; Feishu replies -> terminals.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseJson, planCardAction, planThreadMessage } from "./lib/actions.mjs";
import { createExecutor } from "./lib/executor.mjs";
import { createHc } from "./lib/hc.mjs";
import { parseHcLine } from "./lib/hc-events.mjs";
import { createLark } from "./lib/lark.mjs";
import { applyEvent, createModel } from "./lib/policy.mjs";
import { run } from "./lib/run.mjs";
import { createStore } from "./lib/store.mjs";
import { supervise } from "./lib/supervise.mjs";

const CHAT_NAME = "Herdr Agents";
const EX_CONFIG = 78;

async function main() {
  const store = createStore(process.env.FEISHU_BRIDGE_STATE_DIR || undefined);
  mkdirSync(store.dir, { recursive: true });
  const logFile = join(store.dir, "bridge.log");
  const log = (message) => {
    const line = `${new Date().toISOString()} ${message}`;
    console.log(line);
    try {
      appendFileSync(logFile, `${line}\n`);
    } catch {}
  };

  const lark = createLark(run);
  const hc = createHc(run);
  const owner = process.env.FEISHU_BRIDGE_OWNER || (await lark.ownerOpenId());
  if (!owner) {
    log("cannot find your open_id: run `lark-cli auth login` or set FEISHU_BRIDGE_OWNER");
    process.exit(EX_CONFIG);
  }

  const model = createModel(await store.load());
  if (!model.persisted.chat_id) {
    model.persisted.chat_id = await lark.createTopicChat(CHAT_NAME, owner);
    await store.save(model.persisted);
    log(`created topic chat ${model.persisted.chat_id}`);
  }

  const executor = createExecutor({ model, hc, lark, store, log });
  let queue = Promise.resolve();
  const enqueue = (task) => {
    queue = queue.then(task).catch((err) => log(`queue error: ${err.stack || err}`));
  };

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
      args: ["event", "consume", "card.action.trigger", "--as", "bot"],
      log,
      onLine: (line) => enqueue(() => executor.perform(planCardAction(model, parseJson(line), owner))),
    }),
    supervise({
      name: "messages",
      cmd: "lark-cli",
      args: ["event", "consume", "im.message.receive_v1", "--as", "bot"],
      log,
      onLine: (line) => enqueue(() => executor.perform(planThreadMessage(model, parseJson(line), owner))),
    }),
  ];

  const shutdown = (signal) => {
    log(`received ${signal}; stopping`);
    for (const child of children) child.stop();
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  log(`feishu-bridge running; chat ${model.persisted.chat_id}`);
}

main().catch((err) => {
  console.error(err.stack || err);
  process.exit(1);
});
```

- [ ] **Step 2: 写 `run.sh` 和 `start.sh`**

```sh
#!/bin/sh
# run.sh
# Keeps the Feishu bridge running: restarts it 5 seconds after it exits.
# Exit code 78 means a configuration problem; restarting would not help.
DIR=$(cd "$(dirname "$0")" && pwd)
while true; do
  node "$DIR/bridge.mjs"
  code=$?
  if [ "$code" = 78 ]; then
    echo "feishu-bridge: configuration problem (see the log above); not restarting" >&2
    exit 78
  fi
  echo "feishu-bridge exited with $code; restarting in 5 s" >&2
  sleep 5
done
```

```sh
#!/bin/sh
# start.sh
# Starts the Feishu bridge in an hc terminal named feishu-bridge, replacing one that is already there.
set -eu
DIR=$(cd "$(dirname "$0")" && pwd)
if hc get feishu-bridge >/dev/null 2>&1; then
  hc kill feishu-bridge >/dev/null 2>&1 || true
  hc wait feishu-bridge >/dev/null 2>&1 || true
  hc rm feishu-bridge >/dev/null 2>&1 || true
fi
hc run --bg --outlive-parent --no-parent --name feishu-bridge -- sh "$DIR/run.sh"
```

- [ ] **Step 3: 写模拟 agent**

```sh
#!/bin/sh
# dev/fake-agent.sh
# A fake agent for end-to-end tests. It reports blocked through OSC 7501, waits for a line,
# reports done, waits for another line, and starts the next round.
b64() { printf '%s' "$1" | base64 | tr -d '\n'; }
report() { printf '\033]7501;state=%s:app=fake%s:msg=%s\007' "$1" "$2" "$(b64 "$3")"; }
n=1
while true; do
  report blocked ":kind=question" "第 $n 轮：要继续吗？[y/n]"
  printf '第 %s 轮：要继续吗？[y/n] ' "$n"
  read -r answer || exit 0
  echo "收到：$answer"
  report done "" "第 $n 轮收到：$answer"
  printf '输入任意内容开始下一轮… '
  read -r _ || exit 0
  n=$((n + 1))
done
```

- [ ] **Step 4: 写说明**

````markdown
<!-- README.md -->
# 飞书提醒桥

本机和远程机器上的 agent 进入 blocked、error 或 done 时，推送到飞书话题群“Herdr Agents”，每个 agent 一个话题。在卡片上点按钮或输入文字，内容会送回对应的终端。设计见 `docs/design.md`。

## 一次性配置

在飞书开放平台，给 lark-cli 用的应用（`lark-cli auth status` 里的 `appId`）：

1. 打开“事件与回调 → 回调配置”，选长连接方式。不开的话，卡片按钮点了没反应。
2. 订阅“接收消息”事件 `im.message.receive_v1`。
3. （可选）申请“获取群组中所有消息”权限。不申请的话，在话题里打字要 @机器人，或用卡片上的输入框。

## 启动和停止

```sh
sh start.sh
```

桥跑在名为 `feishu-bridge` 的 hc 终端里，崩溃后 5 秒自动重启。Mac 重启后要再运行一次 `start.sh`。停止：`hc kill feishu-bridge`。

第一次启动时，机器人会建一个话题群“Herdr Agents”并把你拉进去。

## 日志和状态

- 日志：`~/.local/state/herdr-feishu-bridge/bridge.log`，也可以 `hc read feishu-bridge`。
- 状态：`~/.local/state/herdr-feishu-bridge/state.json`。删掉它会在下次启动时新建一个群。
- 环境变量：`FEISHU_BRIDGE_STATE_DIR` 换状态目录，`FEISHU_BRIDGE_OWNER` 指定只接受谁的操作（open_id）。

## 测试

```sh
node --test "test/*.test.mjs"
```

端到端：在桥运行时起一个模拟 agent，它会先报 blocked：

```sh
hc run --bg --name fake-agent -- sh dev/fake-agent.sh
```

测完：`hc kill fake-agent; hc rm fake-agent`。
````

- [ ] **Step 5: 检查语法，设置可执行位**

```bash
chmod +x bridge.mjs run.sh start.sh dev/fake-agent.sh
node --check bridge.mjs
sh -n run.sh && sh -n start.sh && sh -n dev/fake-agent.sh
node --test "test/*.test.mjs"
```

Expected: 都没有输出错误；测试全部 PASS。

- [ ] **Step 6: 不连飞书，单独验证模拟 agent**

```bash
hc run --bg --no-notify --name fake-check -- sh dev/fake-agent.sh
hc get fake-check --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(JSON.parse(s).status)))'
hc keys fake-check y enter
hc get fake-check --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(JSON.parse(s).status)))'
hc kill fake-check; hc rm fake-check
```

Expected: 第一次打印 `{"app":"fake","kind":"question","msg":"第 1 轮：要继续吗？[y/n]","state":"blocked"}`；第二次打印 `{"app":"fake","msg":"第 1 轮收到：y","state":"done"}`。如果第一次 `hc get` 时状态还没上报（为 null），先跑一次 `hc wait fake-check` 再看。

- [ ] **Step 7: 提交**

```bash
git add bridge.mjs run.sh start.sh dev/fake-agent.sh README.md
git commit -m "feat(feishu-bridge): add the bridge entry point, start scripts and fake agent"
```

---

### Task 9: 端到端验证（需要你本人参与）

这一步要真的发飞书消息、建群，并且需要你先在飞书开放平台完成 README 里的一次性配置。执行者在开始前要向你确认配置已经做完。

**Files:**
- 不改代码；发现问题就回到对应任务修，再重跑这里。

- [ ] **Step 1: 确认配置**

问你：回调配置（长连接）和 `im.message.receive_v1` 订阅是否已开启。没开就停在这里。

- [ ] **Step 2: 启动桥**

```bash
sh start.sh
hc wait feishu-bridge --output "feishu-bridge running" --timeout 60
hc read feishu-bridge --lines 40
```

Expected: 日志里有 `created topic chat oc_…`（第一次）和 `feishu-bridge running`；两个 lark-cli 子进程的 stderr 里有 `[event] ready event_key=card.action.trigger` 和 `[event] ready event_key=im.message.receive_v1`。如果看到 `232043`（机器人邀请不了你），把这个错误报告给你，不要自己改成别的建群方式。

- [ ] **Step 3: 触发 blocked**

```bash
hc run --bg --name fake-agent -- sh dev/fake-agent.sh
```

Expected（请你在飞书里确认）：“Herdr Agents”群里出现新话题“<地址> · fake”，话题里有一张橙色卡片：“需要你处理 · <地址>”、标签“在提问”、屏幕最后几行（展开）、7 个按键按钮、输入框。手机收到推送。

- [ ] **Step 4: 点按钮**

请你依次点 “y” 和 “回车”。

Expected：每次点击后，话题里回复“已发送到 <地址>”；`hc read fake-agent` 里能看到“收到：y”；接着出现一张绿色“完成了”卡片，前一张橙色卡片变成灰色“已被新提醒取代”。

- [ ] **Step 5: 用输入框和话题消息回复**

请你在绿色卡片的输入框里输入“下一轮”并发送；然后在话题里直接回复（或 @机器人）“n”。

Expected：输入框发送后，话题里回复“已发送到 <地址>”，并出现第 2 轮的橙色卡片；话题消息发送后，`hc read fake-agent` 里能看到“收到：n”。

- [ ] **Step 6: 结束，并验证拒绝路径**

```bash
hc kill fake-agent
```

Expected：话题里出现“<地址> 已结束。”，最新卡片变灰“已结束”。

然后请你在这个话题里再回复一句“还在吗”。Expected：话题里回复“<地址> 已结束。”，没有任何东西发往终端。（过期卡片和已处理卡片的拒绝路径没法手动稳定触发，由 `test/actions.test.mjs` 覆盖。）

- [ ] **Step 7: 重启不补发**

```bash
sh start.sh
hc wait feishu-bridge --output "feishu-bridge running" --timeout 60
hc read feishu-bridge --lines 20
```

Expected：日志里没有 `created topic chat`（沿用原来的群），群里没有新的提醒。

- [ ] **Step 8: 清理并记录结果**

```bash
hc rm fake-agent
```

把每一步的实际结果（包括你在飞书里看到的）记下来，告诉你哪些通过、哪些没有。桥保持运行。
