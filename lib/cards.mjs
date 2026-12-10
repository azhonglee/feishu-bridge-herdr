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

// The topic's first card: what the agent is doing (see topicTitle in policy.mjs), then the agent, its
// place and its address.
export function rootCard({ address, title, detail = null }) {
  return card({
    summary: title,
    header: {
      title: plain(title),
      subtitle: plain([detail, addressLabel(address)].filter(Boolean).join(" · ")),
      template: "blue",
    },
    elements: [{
      tag: "markdown",
      content: "这个话题收这个 agent 的提醒。在话题里回复文字，或用卡片上的按钮和输入框，内容会发到它的终端。",
      text_size: "notation",
    }],
  });
}

// `reply` is the agent's whole last answer, { text, markdown } (see reply.mjs); when given it replaces
// the screen. Screen text goes in a code block; markdown (already made safe by markdownReply) as is.
export function statusCard({ title, status, screen, reply = null }) {
  const style = styleOf(status.state);
  const blocked = status.state === "blocked";
  const permission = blocked && status.kind === "permission";
  const header = { title: plain(style.label), subtitle: plain(title), template: style.template };
  if (status.kind && KIND_LABEL[status.kind]) {
    header.text_tag_list = [{ tag: "text_tag", text: plain(KIND_LABEL[status.kind]), color: "orange" }];
  }
  const elements = [{ tag: "markdown", content: `**${escapeMd(cleanMsg(status.msg) || style.label)}**` }];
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

export function collapsedCard({ title, state, msg, label }) {
  const style = styleOf(state);
  return card({
    summary: `${label} · ${title}`,
    header: {
      title: plain(style.label),
      subtitle: plain(title),
      template: "grey",
      text_tag_list: [{ tag: "text_tag", text: plain(label), color: "neutral" }],
    },
    elements: [{ tag: "markdown", content: escapeMd(cleanMsg(msg) || style.label), text_size: "notation" }],
  });
}
