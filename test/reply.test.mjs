import test from "node:test";
import assert from "node:assert/strict";
import { MAX_REPLY_BYTES, extractReply, markdownReply } from "../lib/reply.mjs";

// Laid out like agy's screen plus history: banner, prompt echo, steps, the answer (indented),
// then the input area between full-width rules, then hc's own note.
const AGY = [
  "      ▄▀▀▄        Antigravity CLI 1.5.27",
  "─".repeat(60),
  "> 看一下这个问题：",
  "  请求 req-1 还是失败",
  "○ Thought for 14.3s (…)",
  "● Ran 6 commands (ls ×2)",
  "▸ Thought for 18s",
  "  结论：不是代码问题，而是 FEATURE_X 的测试配置还没发布到",
  "  staging 集群。   ",
  "",
  "  │ 注：截图没法直接读取。",
  "  ──────",
  "  1. 为什么还是失败",
  "      • 请求 req-1 在 14:19 被拒绝，返回 HTTP 409",
  "",
  "",
  "",
  "  下一步",
  "  需要我发布到 staging 吗？",
  "",
  "─".repeat(150),
  "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
  "─".repeat(150),
  "? for shortcuts",
  "Ctx 17.9% (in 187.4k / out 31.1k)",
  "[hc] incomplete: older output may be missing",
].join("\n");
const MSG = "结论：**不是代码问题，而是 `FEATURE_X` 的测试配置还没发布到 `staging` 集群**。";

test("the answer runs from the status message's first words down to the input area", () => {
  assert.equal(extractReply(AGY, MSG), [
    "结论：不是代码问题，而是 FEATURE_X 的测试配置还没发布到",
    "staging 集群。",
    "",
    "│ 注：截图没法直接读取。",
    "──────",
    "1. 为什么还是失败",
    "    • 请求 req-1 在 14:19 被拒绝，返回 HTTP 409",
    "",
    "下一步",
    "需要我发布到 staging 吗？",
  ].join("\n"));
});

test("no answer without a usable message or when the message is not on screen", () => {
  assert.equal(extractReply(AGY, "ok"), null);
  assert.equal(extractReply(AGY, ""), null);
  assert.equal(extractReply(AGY, null), null);
  assert.equal(extractReply(AGY, "这句话不在屏幕上，所以找不到开头"), null);
  assert.equal(extractReply("", MSG), null);
});

test("the last match wins, so an echoed prompt with the same words is skipped", () => {
  const text = ["> 结论：不是代码问题，而是 FEATURE_X 的测试配置", "  结论：不是代码问题，而是 FEATURE_X 的测试配置", "  就这样"].join("\n");
  assert.equal(extractReply(text, MSG), "结论：不是代码问题，而是 FEATURE_X 的测试配置\n就这样");
});

test("without rules at the bottom the answer runs to the end, minus hc's notes", () => {
  const text = ["• 结论：不是代码问题，而是 FEATURE_X 的测试", "  第二行", "[hc] incomplete: older output may be missing"].join("\n");
  assert.equal(extractReply(text, MSG), "• 结论：不是代码问题，而是 FEATURE_X 的测试\n  第二行");
});

test("a long rule inside a long answer is kept; only rules near the bottom end it", () => {
  const body = ["结论：不是代码问题，而是 FEATURE_X 的测试", "─".repeat(40), ...Array.from({ length: 12 }, (_, i) => `第 ${i} 行`)];
  const text = [...body, "─".repeat(80), "> input", "─".repeat(80)].join("\n");
  assert.equal(extractReply(text, MSG), body.join("\n"));
});

test("a very long answer keeps its start and end and stays under the size limit", () => {
  const lines = ["结论：不是代码问题，而是 FEATURE_X 的测试", ...Array.from({ length: 2000 }, (_, i) => `${i} ${"长".repeat(60)}`), "最后一行"];
  const out = extractReply(lines.join("\n"), MSG);
  assert.ok(Buffer.byteLength(out) <= MAX_REPLY_BYTES + 200);
  assert.ok(out.startsWith("结论：不是代码问题"));
  assert.ok(out.endsWith("最后一行"));
  assert.match(out, /…（中间省略 \d+ 行，完整内容在终端里）…/);
});

test("a markdown answer keeps its markdown but not Feishu tags outside code", () => {
  const text = "用 `Vec<T>` 存，<at id=all></at> 不要 @ 所有人\n```go\nif a < b {}\n```\n结束";
  assert.equal(markdownReply(text, "pi"), "用 `Vec<T>` 存，&lt;at id=all>&lt;/at> 不要 @ 所有人\n```go\nif a < b {}\n```\n结束");
});

test("a long markdown answer is cut between lines and its code blocks stay closed", () => {
  const code = Array.from({ length: 1500 }, (_, i) => `line ${i} ${"x".repeat(40)}`);
  const out = markdownReply(["开头", "```text", ...code, "```", "结尾"].join("\n"), "pi");
  assert.ok(Buffer.byteLength(out) <= MAX_REPLY_BYTES + 200);
  const lines = out.split("\n");
  const cut = lines.findIndex((l) => /…（中间省略 \d+ 行，完整内容在 pi 的会话记录里）…/.test(l));
  assert.ok(cut > 0);
  assert.equal(lines[cut - 1], "```");
  assert.equal(lines[cut + 1], "```text");
  assert.equal(lines.filter((l) => l.startsWith("```")).length % 2, 0);
  assert.equal(lines.at(-1), "结尾");
});
