// The project aliases a Feishu "/<agent> <project> <task>" command may start an agent in, plus an
// optional default used when the command names no registered project.
// Read again on every command, so edits apply without a restart.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PROJECTS_FILE = join(homedir(), ".config", "herdr-feishu-bridge", "projects.json");
const ALIAS = /^[a-z0-9][a-z0-9_-]*$/;

export function parseProjects(text) {
  const file = JSON.parse(text);
  const list = file?.projects;
  if (!list || typeof list !== "object" || Array.isArray(list)) throw new Error('projects.json needs a "projects" object');
  const projects = {};
  for (const [alias, p] of Object.entries(list)) {
    if (!ALIAS.test(alias)) throw new Error(`bad project name "${alias}": use a-z, 0-9, - and _`);
    if (!p || typeof p.folder !== "string" || !p.folder) throw new Error(`project "${alias}" needs a folder`);
    if (p.machine != null && (typeof p.machine !== "string" || !p.machine)) throw new Error(`project "${alias}" has a bad machine`);
    projects[alias] = { machine: p.machine ?? null, folder: p.folder };
  }
  const def = file.default ?? null;
  if (def != null && (typeof def !== "string" || !def)) throw new Error('"default" must be a project name');
  if (def != null && !Object.hasOwn(projects, def)) throw new Error(`default project "${def}" is not in "projects"`);
  return { projects, default: def };
}

export async function loadProjects(file = DEFAULT_PROJECTS_FILE) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { projects: {}, default: null };
    throw err;
  }
  return parseProjects(text);
}
