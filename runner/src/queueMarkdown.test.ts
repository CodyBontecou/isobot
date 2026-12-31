import { test } from "node:test";
import assert from "node:assert/strict";
import { inline, markdownLines, shortUrl } from "./queueMarkdown.js";
import { jobDetails, wrap } from "./queueTui.js";

const strip = (s: string) => s.replace(/\u00a0/g, " ").replace(/\x1b\]8;[^\x1b]*\x1b\\/g, "").replace(/\x1b\[[0-9;]*m/g, "");
const ADVISORY = "https://osv.dev/vulnerability/GHSA-965c-763c-88jm";

test("shortUrl names GitHub issues and PRs by repo and number, and cuts the rest", () => {
  assert.equal(shortUrl("https://github.com/codybontecou/isolated-tech-website/issues/10"), "isolated-tech-website#10");
  assert.equal(shortUrl("https://github.com/CodyBontecou/isobot/pull/191"), "isobot#191");
  assert.equal(shortUrl("https://example.com/a/"), "example.com/a");
  assert.equal(shortUrl(`https://www.${"x".repeat(60)}.com`).length, 40);
});

test("inline marks become styles, and links show their text", () => {
  const out = inline(`**bold** \`code\` *em* ~~gone~~ [GHSA-965c](${ADVISORY}) see https://github.com/me/app/pull/9.`, true);
  assert.equal(strip(out), "bold code em gone GHSA-965c see app#9.");
  assert.ok(out.includes("\x1b[1mbold\x1b[22m") && out.includes("\x1b[36mcode\x1b[39m") && out.includes("\x1b[3mem\x1b[23m"));
  assert.ok(out.includes(`\x1b]8;;${ADVISORY}\x1b\\\x1b[4mGHSA-965c\x1b[24m\x1b]8;;\x1b\\`));
  assert.ok(out.includes("\x1b]8;;https://github.com/me/app/pull/9\x1b\\"), "a bare link stops before the full stop");
  assert.equal(inline("snake_case_name and 2*3*4 stay", true), "snake_case_name and 2*3*4 stay");
  assert.equal(inline(`**bold** [text](${ADVISORY}) \`x\``, false), `bold text (${ADVISORY}) \`x\``, "without colour, links keep their URL");
});

test("a table becomes one line per row, named by its first cell", () => {
  const source = [
    "osv-scanner found 2 packages with high-or-worse advisories in `package-lock.json` (npm):",
    "| Package | Locked | Advisories | Fixed in |",
    "| --- | --- | --- | --- |",
    `| better-auth | 1.4.19 | [GHSA-965c-763c-88jm](${ADVISORY}) (critical) | 1.4.20 |`,
    "| next | 16.2.1 | `a\\|b` | — |",
  ];
  const lines = markdownLines(source, true).map(strip);
  assert.deepEqual(lines, [
    "osv-scanner found 2 packages with high-or-worse advisories in package-lock.json (npm):",
    "• better-auth  locked 1.4.19 · advisories GHSA-965c-763c-88jm (critical) · fixed in 1.4.20",
    "• next  locked 16.2.1 · advisories a|b",
  ]);
  assert.deepEqual(markdownLines(["| a | b |", "| c | d |"], false), ["• a  b", "• c  d"], "a table without a header row");
});

test("headings, lists, quotes, tasks and code fences", () => {
  const lines = markdownLines(["## Why", "- one", "  * two", "> quoted", "- [x] done", "```", "| not a table |", "```", "1. first"], false);
  assert.deepEqual(lines, ["Why", "• one", "  • two", "│ quoted", "☑ done", "| not a table |", "1. first"]);
  assert.ok(markdownLines(["# Title"], true)[0].startsWith("\x1b[1m"));
});

test("an open job shows its issue as markdown, with links that wrap whole", () => {
  const job = {
    id: "me/app#10", repo: "me/app", number: 10, title: "Update deps", state: "pr_open", origin: "security", runner: null,
    issueUrl: "https://github.com/me/app/issues/10", prUrl: "https://github.com/me/app/pull/11", prNumber: 11,
    openedAt: "2026-12-04T10:00:00Z", updatedAt: "2026-12-04T11:00:00Z", severity: null, kind: "issue",
  } as unknown as Parameters<typeof jobDetails>[0];
  const details = jobDetails(job, {
    now: new Date("2026-12-04T12:00:00Z"), attempts: 1, lastError: null, followUps: [], events: [],
    issue: ["| Package | Advisories |", "| --- | --- |", `| next | [GHSA-2464-fhr4-w9xw](${ADVISORY}) (critical), [GHSA-2xp9-vwfh-vxw4](${ADVISORY}) (high), [GHSA-xqc2-xf4c-x3h3](${ADVISORY}) (critical) |`],
  });
  const text = details.map(d => strip(typeof d === "string" ? d : d.text));
  assert.ok(text.some(l => l.endsWith("app#10")) && text.some(l => l.endsWith("app#11")), "issue and PR show as repo#n");
  const row = details.find(d => typeof d !== "string" && strip(d.text).includes("• next"));
  assert.ok(row && typeof row !== "string" && row.lines! > 3, "a table row may wrap past three lines");
  const pieces = wrap((row as { text: string }).text, 40, 6);
  assert.ok(pieces.length > 2);
  for (const p of pieces) assert.equal((p.match(/\x1b\]8;;/g) ?? []).length % 2, 0, "no link is split");
  assert.ok(!pieces.at(-1)!.endsWith("…"), "the whole row fits in its lines");
});
