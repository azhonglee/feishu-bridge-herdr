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
