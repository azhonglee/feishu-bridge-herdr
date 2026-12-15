// test/run-sh.test.mjs
// run.sh, run for real. hc starts terminals with the login environment, which on some machines
// (a Linux box whose shell adds ~/.local/bin only when interactive) has no hc or lark-cli on PATH.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

// A home folder whose shell profile adds a folder of tools to PATH and notes that it was read.
// `node` there is a stand-in: it writes down the PATH it was started with, then reports a
// configuration problem (78), which makes run.sh stop instead of starting it again.
function home() {
  const dir = mkdtempSync(join(tmpdir(), "fb-run-"));
  const tools = join(dir, "tools");
  mkdirSync(tools);
  for (const name of ["hc", "lark-cli"]) writeFileSync(join(tools, name), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(tools, "node"), `#!/bin/sh\nprintf '%s' "$PATH" > "${dir}/node-path"\nexit 78\n`);
  for (const name of ["hc", "lark-cli", "node"]) chmodSync(join(tools, name), 0o755);
  writeFileSync(join(dir, ".profile"), `touch "${dir}/profile-read"\nPATH="${tools}:$PATH"\nexport PATH\n`);
  return { dir, tools, nodePath: () => (existsSync(join(dir, "node-path")) ? readFileSync(join(dir, "node-path"), "utf8") : null) };
}
const runSh = (env) => spawnSync("sh", [join(REPO, "run.sh")], { encoding: "utf8", timeout: 4_000, env: { SHELL: "/bin/sh", ...env } });

test("run.sh finds hc, lark-cli and node through the user's shell when the terminal's own PATH lacks them", () => {
  const h = home();
  const r = runSh({ HOME: h.dir, PATH: "/usr/bin:/bin" });
  assert.equal(r.status, 78, `${r.error ?? ""}${r.stderr}`);
  assert.equal(h.nodePath().split(":").includes(h.tools), true);
});

test("run.sh leaves PATH alone, and does not start the user's shell, when everything is found", () => {
  const h = home();
  const r = runSh({ HOME: h.dir, PATH: `${h.tools}:/usr/bin:/bin` });
  assert.equal(r.status, 78, `${r.error ?? ""}${r.stderr}`);
  assert.equal(h.nodePath(), `${h.tools}:/usr/bin:/bin`);
  assert.equal(existsSync(join(h.dir, "profile-read")), false);
});

test("run.sh adds ~/.local/bin, where hc installs itself, after what the user's shell gives", () => {
  const h = home();
  const local = join(h.dir, ".local", "bin");
  mkdirSync(local, { recursive: true });
  for (const name of ["hc", "lark-cli"]) renameSync(join(h.tools, name), join(local, name));
  const r = runSh({ HOME: h.dir, PATH: "/usr/bin:/bin" });
  assert.equal(r.status, 78, `${r.error ?? ""}${r.stderr}`);
  assert.equal(h.nodePath().split(":").at(-1), local);
});

test("user-path.sh can be sourced where unset variables are errors and SHELL is not set", () => {
  const h = home();
  // dash, where there is one: bash sets SHELL by itself when it is missing.
  const sh = existsSync("/bin/dash") ? "/bin/dash" : "sh";
  const r = spawnSync(sh, ["-c", 'set -eu; . "$1"; printf %s "$PATH"', "sh", join(REPO, "user-path.sh")], {
    encoding: "utf8", env: { HOME: h.dir, PATH: "/usr/bin:/bin" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split(":").at(-1), join(h.dir, ".local", "bin"));
});
