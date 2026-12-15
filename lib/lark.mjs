// Feishu calls through lark-cli, always as the bot. A call that fails is tried twice more, after a
// short wait and then a longer one: trying again at once only meets the same rate limit or outage.
// The Feishu app is lark-cli's default profile, or the bridge's own profile where this computer's
// default may belong to another program (see bridgeProfile).

// The profile a computer keeps for the bridge when its default app is used by something else.
export const BRIDGE_PROFILE = "herdr-bridge";

// A lark-cli command's arguments, for a profile (null: lark-cli's default).
export const withProfile = (profile, args) => (profile ? ["--profile", profile, ...args] : args);

// Which profile the bridge uses:
// - the one named (FEISHU_BRIDGE_LARK_PROFILE);
// - else, for a bridge with a machine name (one more bridge, on a remote machine), always its own.
//   Such a machine's default app may be another program's, so this never falls back to it, whatever
//   lark-cli lists: without the profile every call fails, and the bridge stops at its first one;
// - else its own when this computer has one, else null for the default. Profiles that cannot be
//   listed mean the default.
export async function bridgeProfile(run, { named = null, machine = null } = {}) {
  if (named) return named;
  if (machine) return BRIDGE_PROFILE;
  const r = await run("lark-cli", ["profile", "list"], { timeoutMs: 15_000 });
  try {
    return r.code === 0 && JSON.parse(r.stdout).some((p) => p?.name === BRIDGE_PROFILE) ? BRIDGE_PROFILE : null;
  } catch {
    return null;
  }
}

const RETRY_WAIT_MS = [500, 2_000];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// lark-cli's error object on stderr; other text (run.mjs's timeout note) may come before or after it.
function larkError(r) {
  const text = r.stderr || "";
  const from = text.indexOf("{");
  if (from >= 0) {
    try {
      const e = JSON.parse(text.slice(from, text.lastIndexOf("}") + 1)).error;
      if (e) return [e.type, e.subtype, e.message].filter(Boolean).join(": ");
    } catch {}
  }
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

export function createLark(run, { retries = 3, sleep = wait, profile = null } = {}) {
  const cli = (args, opts) => run("lark-cli", withProfile(profile, args), opts);
  async function call(args, input) {
    let last;
    for (let attempt = 0; attempt < retries; attempt++) {
      if (attempt > 0) await sleep(RETRY_WAIT_MS[Math.min(attempt, RETRY_WAIT_MS.length) - 1]);
      try {
        return parseEnvelope(await cli(args, { input, timeoutMs: 30_000 }));
      } catch (err) {
        last = err;
      }
    }
    throw last;
  }
  const withKey = (args, key) => (key ? [...args, "--idempotency-key", key] : args);

  return {
    async ownerOpenId() {
      const r = await cli(["auth", "status"], { timeoutMs: 15_000 });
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
    // One try: a bot without the permission is refused every time, and the caller has a fallback.
    async react(messageId, emoji) {
      const args = ["im", "reactions", "create", "--as", "bot", "--params", JSON.stringify({ message_id: messageId }), "--data", JSON.stringify({ reaction_type: { emoji_type: emoji } })];
      parseEnvelope(await cli(args, { timeoutMs: 30_000 }));
    },
    async patchCard(messageId, card) {
      const args = ["im", "messages", "patch", "--as", "bot", "--message-id", messageId, "--data", "-"];
      await call(args, JSON.stringify({ content: JSON.stringify(card) }));
    },
  };
}
