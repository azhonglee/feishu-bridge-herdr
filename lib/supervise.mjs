// Keeps a long-running child alive: restarts it with backoff and hands each stdout line to onLine.
// The child's stdin stays open, because `lark-cli event consume` exits when stdin closes.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export const MIN_DELAY_MS = 1_000;
export const MAX_DELAY_MS = 60_000;
export const HEALTHY_MS = 5 * 60_000;

export function nextDelay(previousMs, ranMs) {
  if (!previousMs || ranMs >= HEALTHY_MS) return MIN_DELAY_MS;
  return Math.min(previousMs * 2, MAX_DELAY_MS);
}

export function supervise({ name, cmd, args, onLine, log, spawnFn = spawn }) {
  let child = null;
  let stopped = false;
  let delay = 0;
  let timer = null;

  function start() {
    const startedAt = Date.now();
    let ended = false;
    child = spawnFn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        onLine(line);
      } catch (err) {
        log(`${name}: handler error: ${err.stack || err}`);
      }
    });
    createInterface({ input: child.stderr }).on("line", (line) => log(`${name}: ${line}`));
    const onEnd = (why) => {
      if (ended) return;
      ended = true;
      child = null;
      if (stopped) return;
      delay = nextDelay(delay, Date.now() - startedAt);
      log(`${name}: ${why}; restarting in ${delay} ms`);
      timer = setTimeout(start, delay);
    };
    child.on("error", (err) => onEnd(`spawn error: ${err.message}`));
    child.on("close", (code, signal) => onEnd(`exited (code ${code}, signal ${signal})`));
  }

  start();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      if (child) child.kill("SIGTERM");
    },
  };
}
