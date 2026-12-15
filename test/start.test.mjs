// test/start.test.mjs
// start.sh must start the bridge's terminal in the bridge's own folder, wherever it is called from.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

// A stand-in for hc on PATH: writes the folder it was called from and its arguments, one call a
// line. `hc get` fails, as when no feishu-bridge terminal exists yet.
function fakeHc() {
  const dir = mkdtempSync(join(tmpdir(), "fb-hc-"));
  const log = join(dir, "calls.log");
  writeFileSync(join(dir, "hc"), '#!/bin/sh\nprintf \'%s|%s\\n\' "$PWD" "$*" >> "$HC_LOG"\n[ "$1" = get ] && exit 1\nexit 0\n');
  chmodSync(join(dir, "hc"), 0o755);
  return { dir, log };
}

test("start.sh starts the bridge in its own folder, not in the caller's", () => {
  const hc = fakeHc();
  const elsewhere = mkdtempSync(join(tmpdir(), "fb-elsewhere-"));
  const r = spawnSync("sh", [join(REPO, "start.sh")], {
    cwd: elsewhere, encoding: "utf8", env: { ...process.env, PATH: `${hc.dir}:${process.env.PATH}`, HC_LOG: hc.log },
  });
  assert.equal(r.status, 0, r.stderr);
  const calls = readFileSync(hc.log, "utf8").trim().split("\n").map((line) => line.split("|"));
  const [from, args] = calls.find(([, a]) => a.startsWith("run "));
  assert.equal(realpathSync(from), realpathSync(REPO));
  assert.equal(args, `run --bg --outlive-parent --no-parent --name feishu-bridge -- sh ${REPO}/run.sh`);
});

test("start.sh --name starts the bridge knowing which machine it is", () => {
  const hc = fakeHc();
  const r = spawnSync("sh", [join(REPO, "start.sh"), "--name", "sgbox"], {
    encoding: "utf8", env: { ...process.env, PATH: `${hc.dir}:${process.env.PATH}`, HC_LOG: hc.log },
  });
  assert.equal(r.status, 0, r.stderr);
  const runs = readFileSync(hc.log, "utf8").trim().split("\n").map((line) => line.split("|")[1]).filter((a) => a.startsWith("run "));
  assert.deepEqual(runs, [`run --bg --outlive-parent --no-parent --name feishu-bridge -- env FEISHU_BRIDGE_MACHINE=sgbox sh ${REPO}/run.sh`]);
});

test("start.sh refuses a machine name that is not one, and an option it does not know, and starts nothing", () => {
  const refused = [
    ["--name", "a b"], ["--name", "x;y"], ["--name"], ["--nope"], ["--name", ""], ["--on", ""], ["--on", "sgbox", "--dir", ""],
    ["--on", "sgbox", "--name", "other"], ["--dir", "~/x"],
  ];
  for (const args of refused) {
    const hc = fakeHc();
    writeFileSync(hc.log, "");
    const r = spawnSync("sh", [join(REPO, "start.sh"), ...args], {
      encoding: "utf8", env: { ...process.env, PATH: `${hc.dir}:${process.env.PATH}`, HC_LOG: hc.log },
    });
    assert.notEqual(r.status, 0, args.join(" "));
    assert.equal(readFileSync(hc.log, "utf8"), "", args.join(" "));
  }
});

// --- start.sh --on <machine> -------------------------------------------------------------------
// Everything below runs the real start.sh and the real git. Only the machine is made up: `hc exec
// --on` runs its command here, in a folder that stands for the machine's home, and lark-cli is a
// stand-in that lists the profiles named in LARK_PROFILES.

const TMP = realpathSync(tmpdir());
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

// A bridge repository to clone from (`origin`), this computer's clone of it (`local`, with the
// start.sh under test), the machine's home, and stand-ins for hc and lark-cli on PATH.
function remoteSetup({ startSh = readFileSync(join(REPO, "start.sh"), "utf8") } = {}) {
  const root = mkdtempSync(join(TMP, "fb-remote-"));
  const origin = join(root, "origin");
  const home = join(root, "machine-home");
  const bin = join(root, "bin");
  for (const dir of [origin, home, bin]) mkdirSync(dir);
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(join(origin, "start.sh"), startSh);
  for (const name of ["run.sh", "user-path.sh"]) writeFileSync(join(origin, name), readFileSync(join(REPO, name), "utf8"));
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "bridge");
  const local = join(root, "local");
  git(root, "clone", "-q", origin, local);
  writeFileSync(join(local, "start.sh"), readFileSync(join(REPO, "start.sh"), "utf8"));
  const log = join(root, "calls.log");
  writeFileSync(log, "");
  writeFileSync(join(bin, "hc"), `#!/bin/sh
if [ "$1" = exec ]; then
  head=
  while [ "$1" != "--" ]; do head="$head $1"; shift; done
  shift
  printf '%s|%s\\n' "$PWD" "\${head# }" >> "$HC_LOG"
  cd "$MACHINE_HOME" && HOME="$MACHINE_HOME" exec "$@"
fi
printf '%s|%s\\n' "$PWD" "$*" >> "$HC_LOG"
[ "$1" = get ] && exit 1
exit 0
`);
  // lark-cli lists the profiles in LARK_PROFILES, and says who is logged in to the bridge's own
  // profile (LARK_USER=no: nobody), in the real lark-cli's pretty-printed JSON.
  writeFileSync(join(bin, "lark-cli"), `#!/bin/sh
if [ "$1 $2" = "profile list" ]; then
  echo "["
  for name in $LARK_PROFILES; do printf '  {\\n    "name": "%s",\\n    "appId": "cli_x"\\n  },\\n' "$name"; done
  echo "]"
elif [ "$*" = "--profile herdr-bridge auth status" ]; then
  printf '{\\n  "identities": {\\n    "bot": {\\n      "available": true\\n    },\\n    "user": {\\n'
  [ "\${LARK_USER:-yes}" = no ] || printf '      "openId": "ou_me",\\n'
  printf '      "available": true\\n    }\\n  }\\n}\\n'
else
  exit 2
fi
`);
  // A stand-in node too: with all three programs found, user-path.sh does not start anyone's shell.
  writeFileSync(join(bin, "node"), "#!/bin/sh\nexit 0\n");
  for (const name of ["hc", "lark-cli", "node"]) chmodSync(join(bin, name), 0o755);
  const start = (args, { profiles = "cli_avatar herdr-bridge", user = "yes", path = `${bin}:${process.env.PATH}` } = {}) => spawnSync("sh", [join(local, "start.sh"), ...args], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, ...GIT_ENV, SHELL: "/bin/sh", PATH: path, HC_LOG: log, MACHINE_HOME: home, LARK_PROFILES: profiles, LARK_USER: user },
  });
  const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => line.split("|"));
  return { root, origin, local, home, bin, start, calls };
}

test("start.sh --on clones the bridge on the machine and starts it there under the machine's name", () => {
  const s = remoteSetup();
  const r = s.start(["--on", "sgbox"]);
  assert.equal(r.status, 0, r.stderr);
  const there = join(s.home, "feishu-bridge-herdr");
  assert.equal(git(there, "rev-parse", "HEAD"), git(s.origin, "rev-parse", "HEAD"));
  const calls = s.calls();
  assert.deepEqual(calls[0], [s.root, "exec --on sgbox --timeout 300"]);
  assert.deepEqual(calls.filter(([, a]) => a.startsWith("run ")), [
    [there, `run --bg --outlive-parent --no-parent --name feishu-bridge -- env FEISHU_BRIDGE_MACHINE=sgbox sh ${there}/run.sh`],
  ]);
});

test("start.sh --on leaves this computer's own bridge alone", () => {
  const s = remoteSetup();
  s.start(["--on", "sgbox"]);
  const there = join(s.home, "feishu-bridge-herdr");
  assert.deepEqual(s.calls().slice(1).filter(([from]) => from !== there), []);
});

test("start.sh --on --dir puts the bridge in the folder asked for, under the machine's home for ~", () => {
  const s = remoteSetup();
  const r = s.start(["--on", "sgbox", "--dir", "~/code/bridge"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.calls().find(([, a]) => a.startsWith("run "))[0], join(s.home, "code/bridge"));
});

test("start.sh --on a second time brings the machine's bridge up to date before it starts", () => {
  const s = remoteSetup();
  s.start(["--on", "sgbox"]);
  writeFileSync(join(s.origin, "NEW"), "x");
  git(s.origin, "add", ".");
  git(s.origin, "commit", "-q", "-m", "newer");
  const r = s.start(["--on", "sgbox"]);
  assert.equal(r.status, 0, r.stderr);
  const there = join(s.home, "feishu-bridge-herdr");
  assert.equal(git(there, "rev-parse", "HEAD"), git(s.origin, "rev-parse", "HEAD"));
  assert.equal(s.calls().filter(([, a]) => a.startsWith("run ")).length, 2);
});

test("start.sh --on stops, and starts nothing, when the machine's bridge cannot be brought up to date", () => {
  const s = remoteSetup();
  s.start(["--on", "sgbox"]);
  const there = join(s.home, "feishu-bridge-herdr");
  writeFileSync(join(there, "LOCAL"), "x");
  git(there, "add", ".");
  git(there, "commit", "-q", "-m", "local only");
  writeFileSync(join(s.origin, "NEW"), "x");
  git(s.origin, "add", ".");
  git(s.origin, "commit", "-q", "-m", "newer");
  const r = s.start(["--on", "sgbox"]);
  assert.notEqual(r.status, 0);
  assert.equal(s.calls().filter(([, a]) => a.startsWith("run ")).length, 1);
});

test("start.sh --on stops, and starts nothing, on a machine with no Feishu app for the bridge", () => {
  const s = remoteSetup();
  const r = s.start(["--on", "sgbox"], { profiles: "cli_avatar" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /lark-cli profile add --name herdr-bridge/);
  assert.deepEqual(s.calls().filter(([, a]) => a.startsWith("run ")), []);
});

test("start.sh --on stops, and starts nothing, when the machine's bridge is too old to take a machine name", () => {
  const old = '#!/bin/sh\nDIR=$(cd "$(dirname "$0")" && pwd)\ncd "$DIR"\nhc run --bg --outlive-parent --no-parent --name feishu-bridge -- sh "$DIR/run.sh"\n';
  const s = remoteSetup({ startSh: old });
  const r = s.start(["--on", "sgbox"]);
  assert.notEqual(r.status, 0);
  assert.deepEqual(s.calls().filter(([, a]) => a.startsWith("run ")), []);
});

test("start.sh --on stops, and starts nothing, when nobody is logged in to the bridge's Feishu app on the machine", () => {
  const s = remoteSetup();
  const r = s.start(["--on", "sgbox"], { user: "no" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /lark-cli --profile herdr-bridge auth login/);
  assert.deepEqual(s.calls().filter(([, a]) => a.startsWith("run ")), []);
});
