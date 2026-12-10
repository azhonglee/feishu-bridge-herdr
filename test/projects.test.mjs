import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProjects, parseProjects } from "../lib/projects.mjs";

test("parseProjects reads aliases with an optional machine", () => {
  assert.deepEqual(parseProjects(JSON.stringify({
    projects: { myapp: { machine: "devbox", folder: "~/code/myapp" }, "herdr-app": { folder: "~/.config/herdr-app" } },
  })), {
    projects: {
      myapp: { machine: "devbox", folder: "~/code/myapp" },
      "herdr-app": { machine: null, folder: "~/.config/herdr-app" },
    },
    default: null,
  });
});

test("parseProjects reads an optional default project, which must be registered", () => {
  const projects = { myapp: { machine: "devbox", folder: "~/code/myapp" } };
  assert.equal(parseProjects(JSON.stringify({ default: "myapp", projects })).default, "myapp");
  assert.throws(() => parseProjects(JSON.stringify({ default: "nope", projects })), /default project "nope" is not in "projects"/);
  assert.throws(() => parseProjects(JSON.stringify({ default: "constructor", projects })), /default project "constructor" is not in "projects"/);
  assert.throws(() => parseProjects(JSON.stringify({ default: 3, projects })), /"default" must be a project name/);
});

test("parseProjects rejects bad files with a clear message", () => {
  assert.throws(() => parseProjects("{"), SyntaxError);
  assert.throws(() => parseProjects(JSON.stringify({})), /needs a "projects" object/);
  assert.throws(() => parseProjects(JSON.stringify({ projects: [] })), /needs a "projects" object/);
  assert.throws(() => parseProjects(JSON.stringify({ projects: { "Bad Name": { folder: "~" } } })), /bad project name "Bad Name"/);
  assert.throws(() => parseProjects(JSON.stringify({ projects: { myapp: {} } })), /project "myapp" needs a folder/);
  assert.throws(() => parseProjects(JSON.stringify({ projects: { myapp: { folder: "~", machine: 3 } } })), /project "myapp" has a bad machine/);
});

test("loadProjects treats a missing file as no projects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fb-proj-"));
  assert.deepEqual(await loadProjects(join(dir, "projects.json")), { projects: {}, default: null });
});

test("loadProjects reads the file each time it is called", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fb-proj-"));
  const file = join(dir, "projects.json");
  await writeFile(file, JSON.stringify({ projects: { a: { folder: "~/a" } } }));
  assert.deepEqual(Object.keys((await loadProjects(file)).projects), ["a"]);
  await writeFile(file, JSON.stringify({ projects: { b: { folder: "~/b" } } }));
  assert.deepEqual(Object.keys((await loadProjects(file)).projects), ["b"]);
});
