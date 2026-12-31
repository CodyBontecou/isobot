import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionOfArgs, summarizeTranscript, transcriptPath } from "./buildTimeline.js";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 7, 19, 0) + minute * 60_000).toISOString();
const use = (minute: number, id: string, name: string, input: object) =>
  JSON.stringify({ type: "assistant", timestamp: at(minute), message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (minute: number, id: string) =>
  JSON.stringify({ type: "user", timestamp: at(minute), message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

test("transcript paths follow Claude Code's project folder names", () => {
  assert.equal(transcriptPath("/root", "/workspace/vox-md-isobot-414/repo", "abc"), "/root/.claude/projects/-workspace-vox-md-isobot-414-repo/abc.jsonl");
  assert.equal(sessionOfArgs(["-p", "--session-id", "s1"]), "s1");
  assert.equal(sessionOfArgs(["--resume", "s2"]), "s2");
  assert.equal(sessionOfArgs(["-p"]), null);
});

test("a timed-out session's breakdown names the longest steps and the one still running", () => {
  const jsonl = [
    JSON.stringify({ type: "user", timestamp: at(0), message: { content: "task" } }),
    use(1, "a", "Read", { file_path: "/w/App.swift" }),
    result(1.5, "a"),
    use(2, "b", "mcp__isobot__shell", { command: "xcodebuild test -scheme Whereday -destination id=$ISOBOT_IOS_SIMULATOR" }),
    result(32, "b"),
    use(33, "c", "mcp__isobot__device", { action: "ensure", platform: "ios" }),
    result(40, "c"),
    "not json",
    use(41, "d", "mcp__isobot__shell", { command: "argent e2e run .argent/e2e/map.yaml --platform ios" }),
  ].join("\n");
  const text = summarizeTranscript(jsonl, Date.parse(at(60)))!;
  assert.match(text, /^Where the time went \(60\.0 min over 4 tool calls\): tools 56\.5 min, model 3\.5 min\./);
  assert.match(text, /- 30\.0 min: isobot shell: xcodebuild test -scheme Whereday/);
  assert.match(text, /- 19\.0 min \(still running\): isobot shell: argent e2e run/);
  assert.match(text, /- 7\.0 min: isobot device ensure/);
  assert.match(text, /By tool: isobot shell: xcodebuild ×1 30\.0 min; isobot shell: argent ×1 19\.0 min;/);
  assert.match(text, /Running when it stopped: isobot shell: argent e2e run/);
});

test("no timed tool calls, no breakdown", () => {
  assert.equal(summarizeTranscript(""), null);
  assert.equal(summarizeTranscript(JSON.stringify({ type: "user", timestamp: at(0), message: { content: "task" } })), null);
});
