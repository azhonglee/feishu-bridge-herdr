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
// Keys whose button also presses Enter on cards that are not permission prompts.
export const ENTER_KEYS = new Set(["y", "n"]);

const STATE_STYLE = {
  blocked: { label: "需要你处理", template: "orange" },
  error: { label: "出错了", template: "red" },
  done: { label: "完成了", template: "green" },
};
const KIND_LABEL = { permission: "等待授权", question: "在提问", auth: "需要登录" };

export function escapeMd(text) {
  return String(text ?? "").replace(/[&<>*_~`#[\]()\\|]/g, (c) => `&#${c.charCodeAt(0)};`);
}

// Agents often put **bold** and `code` in their status message; the card shows it as plain text.
export function cleanMsg(msg) {
  return String(msg ?? "").replace(/\*\*|`/g, "");
}

export function screenBlock(screen) {
  return "```text\n" + String(screen).replace(/```/g, "ʼʼʼ") + "\n```";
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

// A local terminal's address is bare ("t7"); say where it is.
const addressLabel = (address) => (String(address).includes("/") ? String(address) : `本机 ${address}`);

// One line of at most `max` characters: markdown marks and runs of space dropped.
export function oneLine(text, max = 80) {
  const flat = cleanMsg(text).replace(/^\s*(?:#+|[-*>]|\d+\.)\s+/gm, "").replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : flat;
}

// "12-11 21:34", in the bridge's own time zone. Always with the date: the card keeps showing it for
// days, so "21:34" alone would come to look like today.
export function timeLabel(ms) {
  if (ms == null) return null;
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// A folder under a home folder starts with "~"; the machine goes first.
export function folderLabel(address, folder) {
  if (!folder) return null;
  const short = String(folder).replace(/^(?:\/Users|\/home)\/[^/]+(?=\/|$)|^\/root(?=\/|$)/, "~");
  const at = String(address).includes("/") ? String(address).split("/")[0] : "本机";
  return `${at} ${short}`;
}

// The topic card's color once its reminder is collapsed, by what the agent does now. Cards collapsed
// before `resolved_state` was kept have none: blue, as then.
const RESOLVED_TEMPLATE = { working: "blue", idle: "blue", done: "green" };
const resolvedTemplate = (state) => (state === undefined ? "blue" : RESOLVED_TEMPLATE[state] ?? "grey");

// Where the agent is now, from its topic's latest reminder card (see executor.mjs): its label,
// header color and what it last said.
function rootStatus(latest, ended) {
  if (ended) return { label: "已结束", template: "grey", said: latest ? oneLine(latest.msg || latest.preview) : "" };
  if (!latest) return { label: "运行中", template: "blue", said: "" };
  const style = styleOf(latest.state);
  const said = oneLine(latest.msg || latest.preview);
  if (!latest.resolved) return { label: style.label, template: style.template, said };
  return {
    label: latest.label || "运行中",
    template: resolvedTemplate(latest.resolved_state),
    said: said ? `上次${style.label}：${said}` : `上次${style.label}`,
  };
}

const field = (name, value) => `<font color='grey'>${name}</font>　${escapeMd(value)}`;

// The topic's first card: what the agent is doing (see topicTitle in policy.mjs), the agent, its place
// and address; then where it is now, its task, its folder and when it last sent a reminder. It is
// changed with every reminder, so the group's list of topics says which agents need you.
export function rootCard({ address, title, detail = null, latest = null, ended = false, task = null, folder = null }) {
  const status = rootStatus(latest, ended);
  const lines = [`**${escapeMd(status.label)}**${status.said ? ` · ${escapeMd(status.said)}` : ""}`];
  const doing = oneLine(task, 120);
  if (doing) lines.push(field("任务", doing));
  const where = folderLabel(address, folder);
  if (where) lines.push(field("目录", where));
  const at = timeLabel(latest?.status_ms);
  if (at) lines.push(field("提醒", at));
  return card({
    summary: `${status.label} · ${title}`,
    header: {
      title: plain(title),
      subtitle: plain([detail, addressLabel(address)].filter(Boolean).join(" · ")),
      template: status.template,
    },
    elements: [
      { tag: "markdown", content: lines.join("\n") },
      { tag: "markdown", content: "在话题里回复，或用提醒卡片上的按钮和输入框，内容会发到它的终端。", text_size: "notation" },
    ],
  });
}

// What a reminder says: the agent's message, then its whole answer or the end of its screen. The
// reminder card and its collapsed form show the same. `reply` is the agent's whole last answer,
// { text, markdown } (see reply.mjs); when given it replaces the screen. Screen text goes in a code
// block; markdown (already made safe by markdownReply) as is.
function reminderBody({ state, msg, screen, reply }) {
  const elements = [{ tag: "markdown", content: `**${escapeMd(cleanMsg(msg) || styleOf(state).label)}**` }];
  if (reply) {
    elements.push({
      tag: "collapsible_panel",
      expanded: true,
      header: { title: plain("回复全文") },
      elements: [{ tag: "markdown", content: reply.markdown ? reply.text : screenBlock(reply.text) }],
    });
  } else if (screen) {
    elements.push({
      tag: "collapsible_panel",
      expanded: state === "blocked",
      header: { title: plain("屏幕最后几行") },
      elements: [{ tag: "markdown", content: screenBlock(screen), text_size: "notation" }],
    });
  }
  return elements;
}

export function statusCard({ title, status, screen, reply = null }) {
  const style = styleOf(status.state);
  const blocked = status.state === "blocked";
  const permission = blocked && status.kind === "permission";
  const header = { title: plain(style.label), subtitle: plain(title), template: style.template };
  if (status.kind && KIND_LABEL[status.kind]) {
    header.text_tag_list = [{ tag: "text_tag", text: plain(KIND_LABEL[status.kind]), color: "orange" }];
  }
  const elements = reminderBody({ state: status.state, msg: status.msg, screen, reply });
  if (blocked) {
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "small",
      columns: KEY_BUTTONS.map((b, i) => {
        // y/n also press Enter, for [y/n] line prompts; never on a permission prompt,
        // where Enter would confirm the highlighted option.
        const enter = !permission && ENTER_KEYS.has(b.key);
        return {
          tag: "column",
          width: "auto",
          elements: [{
            tag: "button",
            text: plain(enter ? `${b.text} ⏎` : b.text),
            type: i === 0 && !permission ? "primary_filled" : "default",
            size: "small",
            behaviors: [{ type: "callback", value: enter ? { op: "key", key: b.key, enter: true } : { op: "key", key: b.key } }],
          }],
        };
      }),
    });
  }
  if (!permission) elements.push({
    tag: "form",
    name: "reply_form",
    elements: [
      { tag: "input", name: REPLY_INPUT, placeholder: plain("回复这个 agent…"), max_length: 1000, width: "fill", required: true },
      { tag: "button", name: "reply_submit", text: plain("发送"), type: blocked ? "default" : "primary_filled", form_action_type: "submit" },
    ],
  });
  return card({ summary: `${style.label} · ${title}`, header, elements });
}

// A reminder the agent has moved past: grey, with why, and without the buttons and the reply box,
// which would now act on something else. It keeps what the reminder said, so the topic still shows
// how the work went; reminders saved before their screen and answer were kept show only the message.
export function collapsedCard({ title, state, msg, label, screen = null, reply = null }) {
  const style = styleOf(state);
  return card({
    summary: `${label} · ${title}`,
    header: {
      title: plain(style.label),
      subtitle: plain(title),
      template: "grey",
      text_tag_list: [{ tag: "text_tag", text: plain(label), color: "neutral" }],
    },
    elements: reminderBody({ state, msg, screen, reply }),
  });
}
