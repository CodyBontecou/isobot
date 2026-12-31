import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_TIMEOUT_MS, grantKey, MAX_SETUP_MS, MAX_TIMEOUT_MS, needsOf, parseGrantRequest, parseCaps, parseFromAgent, parseInput, pickAgent, queueReason, type AgentInfo, relayRoute } from "./relayCore.js";

const sha = (c: string) => c.repeat(40);
const mac = (id: string, caps: AgentInfo["caps"], slots = 1, busy = 0): AgentInfo => ({ id, caps, slots, busy });

test("shell input is validated and its timeout clamped", () => {
  const input = parseInput({ kind: "shell", command: "xcodebuild test", head: sha("a"), base: sha("b"), timeoutMs: 999 * 60_000, platforms: ["ios", "ios", "tv"] });
  assert.deepEqual(input, { kind: "shell", command: "xcodebuild test", head: sha("a"), base: sha("b"), timeoutMs: MAX_TIMEOUT_MS, platforms: ["ios"] });
  assert.equal((parseInput({ kind: "shell", command: "x", head: sha("a"), base: sha("b") }) as { timeoutMs: number }).timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.throws(() => parseInput({ kind: "shell", command: " ", head: sha("a"), base: sha("b") }), /command/);
  assert.throws(() => parseInput({ kind: "shell", command: "x", head: "HEAD", base: sha("b") }), /commit ids/);
  assert.throws(() => parseInput({ kind: "device", platform: "tvos" }), /platform/);
  assert.throws(() => parseInput({ kind: "rm" }), /kind/);
});

test("a shell command needs Xcode plus its devices; a device request needs only its platform", () => {
  assert.deepEqual(needsOf({ kind: "shell", command: "x", head: sha("a"), base: sha("b"), platforms: ["android"] }), ["xcode", "android"]);
  assert.deepEqual(needsOf({ kind: "device", platform: "ios" }), ["ios"]);
  assert.deepEqual(parseCaps("xcode, ios,bogus"), ["xcode", "ios"]);
});

test("tasks go to the least busy Mac that can run them", () => {
  const macs = [mac("mini", ["xcode", "ios", "android"], 2, 1), mac("macbook", ["xcode", "ios"], 1, 0)];
  assert.equal(pickAgent({ needs: ["xcode", "ios"] }, macs, null), "macbook");
  assert.equal(pickAgent({ needs: ["xcode", "android"] }, macs, null), "mini");
  assert.equal(pickAgent({ needs: ["xcode"] }, [mac("mini", ["xcode"], 1, 1)], null), null);
});

test("a job stays on its Mac while that Mac is connected, even when another is free", () => {
  const macs = [mac("mini", ["xcode", "ios"], 1, 1), mac("macbook", ["xcode", "ios"], 1, 0)];
  assert.equal(pickAgent({ needs: ["xcode"] }, macs, "mini"), null);
  assert.equal(pickAgent({ needs: ["xcode"] }, [mac("mini", ["xcode", "ios"], 2, 1), macs[1]], "mini"), "mini");
  // Gone: any Mac will do.
  assert.equal(pickAgent({ needs: ["xcode"] }, [macs[1]], "mini"), "macbook");
});

test("the builder hears why a task waits", () => {
  assert.match(queueReason({ needs: ["xcode"] }, []), /no Mac is connected/);
  assert.match(queueReason({ needs: ["xcode", "android"] }, [mac("macbook", ["xcode", "ios"])]), /offers xcode \+ android/);
  assert.match(queueReason({ needs: ["xcode"] }, [mac("mini", ["xcode"], 1, 1)]), /busy/);
});

test("agent messages are parsed defensively", () => {
  assert.deepEqual(parseFromAgent(JSON.stringify({ t: "hello", running: ["a", 1] })), { t: "hello", running: ["a"] });
  assert.deepEqual(parseFromAgent(JSON.stringify({ t: "done", id: "x", result: { exitCode: 0, output: "ok", notes: ["booted"], extra: 1 } })),
    { t: "done", id: "x", result: { exitCode: 0, timedOut: false, output: "ok", notes: ["booted"] } });
  assert.equal(parseFromAgent("not json"), null);
  assert.equal(parseFromAgent(JSON.stringify({ t: "task" })), null);
});

test("a Mac's setup time is kept, capped, and dropped when it isn't a positive number", () => {
  const setup = (setupMs: unknown) => {
    const message = parseFromAgent(JSON.stringify({ t: "done", id: "x", result: { exitCode: 0, output: "", setupMs } }));
    return message?.t === "done" ? message.result.setupMs : "unparsed";
  };
  assert.equal(setup(606_000.4), 606_000);
  assert.equal(setup(10 * 60 * 60_000), MAX_SETUP_MS);
  assert.equal(setup(-5), undefined);
  assert.equal(setup("600"), undefined);
});

test("relay paths: the Mac's socket and downloads vs the runner's calls (/relay/agents is the runner's)", () => {
  assert.equal(relayRoute("/relay/agent"), "agent");
  assert.equal(relayRoute("/relay/agent/bundles/job/abc"), "agent");
  assert.equal(relayRoute("/relay/agents"), "runner");
  assert.equal(relayRoute("/relay/jobs/app-job"), "runner");
  assert.equal(relayRoute("/tasks"), null);
});

test("a grant request names a path under the owner's home and a reason", () => {
  assert.deepEqual(parseGrantRequest({ path: " ~/dev/designs/logo.sketch ", reason: "the app icon source" }), { path: "~/dev/designs/logo.sketch", reason: "the app icon source" });
  assert.throws(() => parseGrantRequest({ path: "/etc/passwd", reason: "x" }), /under the owner's home/);
  assert.throws(() => parseGrantRequest({ path: "~", reason: "x" }), /under the owner's home/);
  assert.throws(() => parseGrantRequest({ path: "~/dev/../.ssh", reason: "x" }), /\.\./);
  assert.throws(() => parseGrantRequest({ path: "~/dev/a\nb", reason: "x" }), /control characters/);
  assert.throws(() => parseGrantRequest({ path: "~/dev/a", reason: "  " }), /reason/);
  assert.equal(parseGrantRequest({ path: "~/a", reason: "r".repeat(900) }).reason.length, 500);
  assert.equal(grantKey("job-1", "abc"), "grants/job-1/abc.tgz");
});

test("the owner's helper has its own relay routes", () => {
  assert.equal(relayRoute("/relay/owner/grants"), "owner");
  assert.equal(relayRoute("/relay/owner"), "owner");
  assert.equal(relayRoute("/relay/ownership"), "runner");
});
