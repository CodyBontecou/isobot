import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExecFn } from "./builder.js";
import { spawnSync } from "node:child_process";
import { codexArgs, CodexBuilder, parseCodexEvents, strictSchema } from "./codex.js";
import { UsageLimitError } from "./errors.js";
import { sandboxProfile } from "./sandbox.js";
import { testConfig } from "./testing.js";

const events = (...lines: object[]) => lines.map(l => JSON.stringify(l)).join("\n");
const ok = (text: string, thread = "thread-1") => events(
  { type: "thread.started", thread_id: thread }, { type: "turn.started" },
  { type: "item.completed", item: { id: "item_0", type: "command_execution", command: "ls" } },
  { type: "item.completed", item: { id: "item_1", type: "agent_message", text } },
  { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
);

/** A remote exec that records each call and answers from a queue. */
function fakeExec(answers: { stdout?: string; stderr?: string; code?: number }[]) {
  const calls: { command: string; args: string[]; cwd: string; input?: string }[] = [];
  const exec: ExecFn = async (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, input: options.input });
    const next = answers.shift() ?? {};
    return { code: next.code ?? 0, stdout: next.stdout ?? "", stderr: next.stderr ?? "", timedOut: false };
  };
  return { exec, calls };
}

test("codex exec args: rules as developer instructions, no user config, the sandbox left to isobot", () => {
  const build = codexArgs({ cwd: "/w", prompt: "p", rules: 'Be "careful"\nalways', access: "build", timeoutMs: 1, persist: true, mcp: { command: "node", args: ["/mcp.mjs", "/c.json"] } }, { model: "gpt-5.5", effort: "high" });
  assert.deepEqual(build.slice(0, 5), ["exec", "--json", "--ignore-user-config", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"]);
  assert.ok(build.includes('developer_instructions="Be \\"careful\\"\\nalways"'));
  assert.ok(build.includes('mcp_servers.isobot.args=["/mcp.mjs","/c.json"]'));
  assert.ok(build.includes('model_reasoning_effort="high"'));
  assert.deepEqual(build.slice(build.indexOf("-m"), build.indexOf("-m") + 2), ["-m", "gpt-5.5"]);
  assert.ok(!build.includes("--ephemeral"));
  assert.equal(build.at(-1), "-");

  const resume = codexArgs({ cwd: "/w", prompt: "p", rules: "r", access: "build", timeoutMs: 1, persist: true, resume: "thread-9" }, {});
  assert.deepEqual(resume.slice(0, 2), ["exec", "resume"]);
  assert.deepEqual(resume.slice(-2), ["thread-9", "-"]);

  // Reviewers read with the shell but get no MCP tools; data-only runs get no shell at all.
  const review = codexArgs({ cwd: "/w", prompt: "p", rules: "r", access: "read", timeoutMs: 1, web: true, mcp: { command: "x", args: [] } }, {}, "/tmp/s.json");
  assert.ok(!review.some(a => a.startsWith("mcp_servers")));
  assert.ok(review.includes('web_search="live"'));
  assert.deepEqual(review.slice(review.indexOf("--output-schema"), review.indexOf("--output-schema") + 2), ["--output-schema", "/tmp/s.json"]);
  assert.ok(review.includes("--ephemeral"));
  const none = codexArgs({ cwd: "/w", prompt: "p", rules: "r", access: "none", timeoutMs: 1 }, {});
  assert.deepEqual(none.slice(none.indexOf("--disable"), none.indexOf("--disable") + 2), ["--disable", "shell_tool"]);
  assert.ok(none.includes('web_search="disabled"'));
});

test("Codex events give the thread, the last message, a rough turn count and failures", () => {
  assert.deepEqual(parseCodexEvents(`noise\n${ok('{"a":1}')}`, true), { threadId: "thread-1", text: '{"a":1}', items: 2, structured: { a: 1 } });
  const failed = parseCodexEvents(events({ type: "thread.started", thread_id: "t" }, { type: "turn.failed", error: { message: "boom" } }), false);
  assert.equal(failed.error, "boom");
  assert.equal(parseCodexEvents(ok("not json"), true).structured, undefined);
});

test("in the cloud, Codex gets the prompt on stdin and the schema as an argument, never the runner's environment", async () => {
  const { exec, calls } = fakeExec([{ stdout: ok(JSON.stringify({ verdict: "approve", confidence: 0.9, risk: "low", summary: "fine", concerns: [], blockers: [], nits: [], preExisting: [] })) }]);
  const builder = new CodexBuilder(testConfig().builder, { exec });
  const review = await builder.review({ cwd: "/workspace/job", task: "t", diff: "d", checks: "c" });
  assert.equal(review.verdict, "approve");
  const [call] = calls;
  assert.equal(call.command, "/bin/sh");
  assert.equal(call.cwd, "/workspace/job");
  assert.match(call.input!, /## Diff|d/);
  const schemaAt = call.args.indexOf("codex-run");
  assert.match(call.args[schemaAt + 1], /^\/tmp\/isobot-codex-schema-[\w-]+\.json$/);
  assert.equal(JSON.parse(call.args[schemaAt + 2]).type, "object");
  assert.equal(call.args[schemaAt + 3], "codex");
});

test("a builder session's thread id becomes the job's session; a lost session starts over with the whole task", async () => {
  const { exec, calls } = fakeExec([
    { stdout: ok("Implemented it.", "thread-A") },
    { stdout: "", stderr: "Error: thread/resume: thread/resume failed: no rollout found for thread id thread-A (code -32600)" },
    { stdout: ok("Fixed it.", "thread-B") },
  ]);
  const builder = new CodexBuilder(testConfig().builder, { exec });
  const first = await builder.implement({ cwd: "/workspace/job", task: "Add a button", sessionId: "claude-style-uuid" });
  assert.deepEqual([first.ok, first.sessionId, first.summary], [true, "thread-A", "Implemented it."]);
  const second = await builder.revise({ cwd: "/workspace/job", sessionId: "thread-A", task: "Add a button", feedback: "Tests fail" });
  assert.equal(second.sessionId, "thread-B");
  const codexArgsOf = (call: { args: string[] }) => call.args.slice(call.args.indexOf("codex") + 1);
  assert.deepEqual(codexArgsOf(calls[1]).slice(0, 2), ["exec", "resume"]);
  assert.equal(codexArgsOf(calls[2])[1], "--json", "the retry is a fresh session");
  assert.match(calls[2].input!, /Add a button[\s\S]*Tests fail/);
});

test("Codex usage limits and sign-in trouble are transient and say they're Codex's", async () => {
  const { exec } = fakeExec([
    { stdout: events({ type: "thread.started", thread_id: "t" }, { type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } }) },
    { code: 1, stderr: "Not logged in. Please run codex login" },
  ]);
  const builder = new CodexBuilder(testConfig().builder, { exec });
  await assert.rejects(builder.implement({ cwd: "/workspace/job", task: "t" }), (error: Error) => error instanceof UsageLimitError && /^Codex usage limit/.test(error.message));
  await assert.rejects(builder.implement({ cwd: "/workspace/job", task: "t" }), /Codex is not signed in/);
});

test("on a Mac, Codex runs inside the check sandbox with its own CODEX_HOME: runner secrets stay unreadable", { skip: process.platform !== "darwin" }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "isobot-codex-local-"));
  const workspace = path.join(root, "work");
  const codexHome = path.join(root, "codex");
  const secret = path.join(root, "runner.env");
  // The home folder is outside everything the check sandbox lets a build write (workspace, temp, caches).
  const outside = path.join(homedir(), `.isobot-codex-probe-${process.pid}`);
  mkdirSync(workspace);
  mkdirSync(codexHome);
  writeFileSync(secret, "ISOBOT_GITHUB_TOKEN=ghp_secret\n");
  // A stand-in `codex`: reports what it could reach, then answers like codex exec --json.
  const bin = path.join(root, "fake-codex");
  writeFileSync(bin, `#!/bin/sh
cat > /dev/null
if cat "${secret}" >/dev/null 2>&1; then r=secret-readable; else r=secret-blocked; fi
if touch "$CODEX_HOME/session" 2>/dev/null; then h=home-writable; else h=home-blocked; fi
if touch "${outside}" 2>/dev/null; then o=outside-writable; rm -f "${outside}"; else o=outside-blocked; fi
echo '{"type":"thread.started","thread_id":"t-local"}'
printf '{"type":"item.completed","item":{"type":"agent_message","text":"%s %s %s"}}\\n' "$r" "$h" "$o"
`);
  chmodSync(bin, 0o755);
  const builder = new CodexBuilder(testConfig().builder, {
    bin,
    local: { codexHome, profileFor: (cwd, home) => sandboxProfile({ workspace: cwd, secrets: [secret], allowWrite: [home] }) },
  });
  const run = await builder.implement({ cwd: workspace, task: "t" });
  assert.equal(run.summary, "secret-blocked home-writable outside-blocked");
  assert.equal(readFileSync(path.join(codexHome, "session"), "utf8"), "");
});

test("schemas are made strict for OpenAI: closed objects, every key required, optional ones nullable", () => {
  const strict = strictSchema({
    type: "object",
    properties: { a: { type: "string" }, b: { type: "string", enum: ["x"] }, items: { type: "array", items: { type: "object", properties: { c: { type: "number" } } } } },
    required: ["a", "items"],
  }) as Record<string, any>;
  assert.equal(strict.additionalProperties, false);
  assert.deepEqual(strict.required, ["a", "b", "items"]);
  assert.deepEqual(strict.properties.b, { type: ["string", "null"], enum: ["x", null] });
  assert.deepEqual(strict.properties.items.items, { type: "object", properties: { c: { type: ["number", "null"] } }, required: ["c"], additionalProperties: false });
});

test("in a Container with the Worker's ChatGPT login, Codex gets the placeholder login and the plain-HTTPS ChatGPT provider", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "isobot-codex-wrapper-"));
  const bin = path.join(root, "fake-codex");
  // Reports its arguments, the auth.json it found and the schema file, then answers like codex exec --json.
  writeFileSync(bin, `#!/bin/sh
cat > /dev/null
schema=""; for a in "$@"; do [ "$prev" = "--output-schema" ] && schema="$a"; prev="$a"; done
printf '%s\\n' "$@" > "${root}/args"
cat "$CODEX_HOME/auth.json" > "${root}/auth" 2>/dev/null
[ -n "$schema" ] && cat "$schema" > "${root}/schema"
echo '{"type":"thread.started","thread_id":"t"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"verdict\\":\\"approve\\"}"}}'
`);
  chmodSync(bin, 0o755);
  // A real shell stands in for the Container: the Worker's environment, and the runner's argv as is.
  const exec = (env: Record<string, string>): ExecFn => async (command, args, options) => {
    const run = spawnSync(command, args, { cwd: options.cwd, input: options.input, env: { PATH: process.env.PATH!, ...env }, encoding: "utf8" });
    return { code: run.status, stdout: run.stdout, stderr: run.stderr, timedOut: false };
  };
  const placeholder = JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acct-1" } });
  const withLogin = new CodexBuilder(testConfig().builder, { bin, exec: exec({ ISOBOT_CODEX_AUTH: placeholder, CODEX_HOME: path.join(root, "home") }) });
  await withLogin.review({ cwd: root, task: "t", diff: "d", checks: "c" });
  const args = readFileSync(path.join(root, "args"), "utf8").trim().split("\n");
  assert.deepEqual(args.slice(0, 4), ["-c", 'model_provider="isobot"', "-c", args[3]]);
  assert.match(args[3], /base_url="https:\/\/chatgpt\.com\/backend-api\/codex".*supports_websockets=false/);
  assert.equal(args[4], "exec");
  assert.equal(readFileSync(path.join(root, "auth"), "utf8"), placeholder);
  assert.equal(JSON.parse(readFileSync(path.join(root, "schema"), "utf8")).additionalProperties, false);

  // Without a login (API-key mode, or none): Codex as it is.
  const plain = new CodexBuilder(testConfig().builder, { bin, exec: exec({}) });
  await plain.implement({ cwd: root, task: "t" });
  assert.equal(readFileSync(path.join(root, "args"), "utf8").split("\n")[0], "exec");
});
