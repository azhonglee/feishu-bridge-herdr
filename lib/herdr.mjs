// Opens a new Herdr space running an agent, without taking the focus.
// `run` is injected (lib/run.mjs in production). Arguments go as one JSON object, so a task that
// starts with "-" is never read as an option, and nothing passes through a shell.
// herdr-app does not expand "~", so folders are resolved here: "~/x" and relative paths start at
// that machine's home (asked once per remote machine through `hc exec`).
import { homedir } from "node:os";

export function createHerdr(run, { localHome = homedir() } = {}) {
  const remoteHomes = new Map();

  async function homeOf(machine) {
    if (!machine) return localHome;
    if (!remoteHomes.has(machine)) {
      const r = await run("hc", ["exec", "--on", machine, "--", "sh", "-c", 'printf %s "$HOME"'], { timeoutMs: 30_000 });
      const home = r.code === 0 ? r.stdout.trim() : "";
      if (!home.startsWith("/")) {
        throw new Error(`cannot find the home folder on ${machine}: ${(r.stderr || r.stdout || `hc exited with ${r.code}`).trim().slice(0, 200)}`);
      }
      remoteHomes.set(machine, home);
    }
    return remoteHomes.get(machine);
  }

  async function resolveFolder(folder, machine) {
    if (folder.startsWith("/")) return folder;
    const home = await homeOf(machine);
    if (folder === "~") return home;
    return `${home}/${folder.startsWith("~/") ? folder.slice(2) : folder}`;
  }

  return {
    async openAgentSpace({ name, folder, machine, argv, task }) {
      const spec = { name, folder: await resolveFolder(folder, machine), argv, focus: false };
      if (task) spec.task = task; // null when the agent's argv already carries it
      if (machine) spec.machine = machine;
      const r = await run("herdr-app", ["do", "space.new", JSON.stringify(spec)], { timeoutMs: 60_000 });
      let out = null;
      try {
        out = JSON.parse(r.stdout);
      } catch {}
      if (r.code === 0 && out && !out.error && out.terminal) return out.terminal;
      if (out?.error) throw new Error(String(out.error));
      if (r.code === 0 && out) throw new Error("herdr-app did not return a terminal");
      throw new Error((r.stderr || r.stdout || `herdr-app exited with ${r.code}`).trim().slice(0, 300));
    },
  };
}
