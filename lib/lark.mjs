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
