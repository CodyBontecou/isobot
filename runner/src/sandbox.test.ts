import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { personalPaths } from "./builder.js";
import { runChecks } from "./checks.js";
import { runnerSecretPaths, sandboxProfile } from "./sandbox.js";
import { canSandbox } from "./testing.js";

const mac = canSandbox;

test("sandboxed checks can work in the workspace but not read secrets, the keychain or write elsewhere", { skip: !mac }, async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "isobot-sbx-ws-"));
  const secretDir = mkdtempSync(path.join(homedir(), ".isobot-sbx-secret-"));
  const secret = path.join(secretDir, "runner.env");
  writeFileSync(secret, "TOKEN=x\n");
  const outside = path.join(secretDir, "planted.txt");
  const profile = sandboxProfile({ workspace, secrets: [secret] });
  try {
    const report = await runChecks(workspace, [
      "echo ok > built.txt",
      `if cat "${secret}" >/dev/null 2>&1; then exit 10; fi`,
      `if echo x > "${outside}" 2>/dev/null; then exit 11; fi`,
      `if echo x > "$HOME/.zshrc.isobot-sbx" 2>/dev/null; then exit 12; fi`,
      "if security find-generic-password -s isobot-sandbox-probe >/dev/null 2>&1; then exit 13; fi; security list-keychains >/dev/null 2>&1; true",
    ], { sandboxProfile: profile, timeoutMs: 60_000 });
    assert.deepEqual(report.results.map(r => [r.command.slice(0, 20), r.ok]), report.results.map(r => [r.command.slice(0, 20), true]),
      report.results.map(r => `${r.command}: ${r.output}`).join("\n"));
    assert.ok(existsSync(path.join(workspace, "built.txt")));
    assert.ok(!existsSync(outside));
  } finally {
    const { rmSync } = await import("node:fs");
    rmSync(secretDir, { recursive: true, force: true });
    rmSync(path.join(homedir(), ".zshrc.isobot-sbx"), { force: true });
  }
});

test("sandboxed checks can write ~/.android (Gradle's debug keystore lock) but not its AVDs or adb's keys", { skip: !mac }, async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "isobot-sbx-ws-"));
  const home = mkdtempSync(path.join(homedir(), ".isobot-sbx-home-"));
  const android = path.join(home, ".android");
  mkdirSync(path.join(android, "avd"), { recursive: true });
  writeFileSync(path.join(android, "adbkey"), "key\n");
  const profile = sandboxProfile({ workspace, secrets: [] }, home);
  try {
    const report = await runChecks(workspace, [
      `echo x > "${android}/debug.keystore.lock"`,
      `if echo x > "${android}/avd/planted.ini" 2>/dev/null; then exit 10; fi`,
      `if echo x > "${android}/adbkey" 2>/dev/null; then exit 11; fi`,
      `if echo x > "${android}/adbkey.pub" 2>/dev/null; then exit 12; fi`,
    ], { sandboxProfile: profile, timeoutMs: 60_000 });
    assert.deepEqual(report.results.map(r => r.ok), [true, true, true, true], report.results.map(r => `${r.command}: ${r.output}`).join("\n"));
    assert.ok(existsSync(path.join(android, "debug.keystore.lock")));
    assert.ok(!existsSync(path.join(android, "avd", "planted.ini")));
    assert.equal(readFileSync(path.join(android, "adbkey"), "utf8"), "key\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("sandboxed checks can't read the owner's own files or the checkouts beside isobot's", { skip: !mac }, async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "isobot-sbx-ws-"));
  const home = mkdtempSync(path.join(homedir(), ".isobot-sbx-home-"));
  for (const dir of ["Documents", "dev/other", "dev/isobot"]) {
    mkdirSync(path.join(home, dir), { recursive: true });
    writeFileSync(path.join(home, dir, "file.txt"), "private\n");
  }
  const personal = personalPaths(home, path.join(home, "dev"));
  const read = (dir: string) => `cat "${home}/${dir}/file.txt" >/dev/null 2>&1`;
  try {
    const closed = await runChecks(workspace, ["Documents", "dev/other", "dev/isobot"].map(dir => `! ${read(dir)}`),
      { sandboxProfile: sandboxProfile({ workspace, secrets: [], personal }, home), timeoutMs: 60_000 });
    assert.deepEqual(closed.results.map(r => r.ok), [true, true, true]);
    const secret = path.join(home, "dev", "isobot", "file.txt");
    const agent = await runChecks(workspace, [`! ${read("dev/other")}`, `ls "${home}/dev/isobot"`, `! ${read("dev/isobot")}`],
      { sandboxProfile: sandboxProfile({ workspace, secrets: [secret], personal, allowRead: [path.join(home, "dev", "isobot")] }, home), timeoutMs: 60_000 });
    assert.deepEqual(agent.results.map(r => r.ok), [true, true, true], "isobot's own checkout is allowed back, a secret in it isn't");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  assert.ok(!personalPaths("/Users/me", "/Users/me").includes("/Users/me"), "never the whole home folder");
  assert.ok(!personalPaths("/Users/me", "/Users").includes("/Users"));
});

test("the same commands run unsandboxed only when no profile is given", { skip: !mac }, async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "isobot-sbx-ws-"));
  const report = await runChecks(workspace, ["echo hi > out.txt"], { timeoutMs: 30_000 });
  assert.equal(report.passed, true);
});

test("swift and xcodebuild work inside the check sandbox through the shims", { skip: !mac || !existsSync("/usr/bin/xcodebuild") }, async () => {
  const { ensureShims } = await import("./shims.js");
  const { mkdirSync } = await import("node:fs");
  const home = mkdtempSync(path.join(tmpdir(), "isobot-shims-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "isobot-swift-"));
  mkdirSync(path.join(workspace, "Sources", "Demo"), { recursive: true });
  writeFileSync(path.join(workspace, "Package.swift"), '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "Demo", targets: [.target(name: "Demo")])\n');
  writeFileSync(path.join(workspace, "Sources", "Demo", "Demo.swift"), "public func sum(_ a: Int, _ b: Int) -> Int { a + b }\n");
  const report = await runChecks(workspace, ["swift build", "xcodebuild -version"], {
    sandboxProfile: sandboxProfile({ workspace, secrets: [] }), shimDir: ensureShims(home), timeoutMs: 5 * 60_000,
  });
  assert.ok(report.passed, report.results.map(r => `${r.command}: ${r.output.slice(-800)}`).join("\n"));
});

test("a GitHub App's key folder is a runner secret, so builders and checks can't read it", async () => {
  const without = runnerSecretPaths("/h", {}, "/cwd");
  assert.ok(without.includes("/h/runner.env") && without.includes("/cwd/.env.runner"));
  const withApp = runnerSecretPaths("/h", { ISOBOT_GITHUB_APP_DIR: " /keys/isobot " }, "/cwd");
  assert.deepEqual(withApp.slice(0, -1), without);
  assert.equal(withApp.at(-1), "/keys/isobot");
});

test("sandboxed checks can't read the GitHub App's private key", { skip: !mac }, async () => {
  const { mkdirSync, rmSync } = await import("node:fs");
  const root = mkdtempSync(path.join(tmpdir(), "isobot-appkey-"));
  const keys = path.join(root, "github-apps", "isobot");
  const workspace = path.join(root, "ws");
  mkdirSync(keys, { recursive: true });
  mkdirSync(workspace);
  const key = path.join(keys, "private-key.pem");
  writeFileSync(key, "secret");
  try {
    const profile = sandboxProfile({ workspace, secrets: runnerSecretPaths(path.join(root, "home"), { ISOBOT_GITHUB_APP_DIR: keys }, workspace) });
    const report = await runChecks(workspace, [`if cat "${key}" >/dev/null 2>&1; then exit 10; fi`], { sandboxProfile: profile, timeoutMs: 60_000 });
    assert.equal(report.results[0].ok, true, report.results[0].output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
