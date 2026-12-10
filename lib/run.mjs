// Runs one command to completion: feeds stdin, collects output, enforces a timeout. Never rejects.
import { spawn } from "node:child_process";

export function run(cmd, args, { input = "", timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    timer = setTimeout(() => {
      stderr += `\n[run] timed out after ${timeoutMs} ms`;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      stderr += String(err);
      finish(-1);
    });
    child.on("close", (code) => finish(code ?? -1));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
