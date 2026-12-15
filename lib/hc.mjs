// The hc calls the bridge needs. `run` is injected (lib/run.mjs in production).

export const SCREEN_LINES = 15;
export const HISTORY_LINES = 200;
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

// Why an hc call failed: its error object on stderr, else what it wrote.
export function hcError(r) {
  try {
    const e = JSON.parse(r.stderr).error;
    if (e) return `${e.kind}: ${e.message}`;
  } catch {}
  return (r.stderr || `hc exited with ${r.code}`).trim().slice(0, 300);
}

export function createHc(run) {
  // hc's record of a terminal: cwd, foreground program, status and so on.
  async function get(address) {
    const r = await run("hc", ["get", "--", address], { timeoutMs: 20_000 });
    if (r.code !== 0) throw new Error(hcError(r));
    try {
      return JSON.parse(r.stdout);
    } catch {
      throw new Error(`hc get ${address} gave no record`);
    }
  }
  return {
    // The screen with history above it, as text; hc's own "[hc] …" notes are dropped. "" on failure.
    async readText(address) {
      const r = await run("hc", ["read", "--lines", String(HISTORY_LINES), "--", address], { timeoutMs: 20_000 });
      if (r.code !== 0) return "";
      return r.stdout
        .split("\n")
        .filter((line) => !line.startsWith("[hc] "))
        .map((line) => line.replace(/\s+$/, ""))
        .join("\n")
        .replace(/\n+$/, "");
    },
    async keys(address, keys) {
      const r = await run("hc", ["keys", "--", address, ...keys], { timeoutMs: 20_000 });
      if (r.code !== 0) throw new Error(hcError(r));
    },
    get,
    async cwd(address) {
      const cwd = (await get(address)).cwd;
      if (typeof cwd !== "string" || !cwd) throw new Error(`hc get ${address} gave no folder`);
      return cwd;
    },
    // Runs a program without a terminal, here (machine null) or on a machine; returns what it wrote.
    async exec(machine, argv) {
      const on = machine ? ["--on", machine] : [];
      const r = await run("hc", ["exec", ...on, "--timeout", "30", "--", ...argv], { timeoutMs: 40_000 });
      if (r.code !== 0) throw new Error(hcError(r));
      return r.stdout;
    },
    async send(address, text, { force = false } = {}) {
      const args = ["send", ...(force ? ["--force"] : []), "--", address, text];
      const r = await run("hc", args, { timeoutMs: 90_000 });
      if (r.code !== 0) throw new Error(hcError(r));
    },
  };
}
