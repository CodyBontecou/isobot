import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SWITCH = fileURLToPath(new URL("../launchd/switch.sh", import.meta.url));

/** Runs `switch.sh off` with a stub launchctl whose bootout returns 2 s before the "runner" exits, and a stub node. */
function switchOff(drainExit: number) {
  const dir = mkdtempSync(path.join(tmpdir(), "isobot-switch-"));
  const stub = (name: string, body: string) => writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  try {
    stub("launchctl", `case "$1" in
  print) exit 0 ;;
  bootout) echo bootout >> "$ISOBOT_HOME/calls" ;;
esac`);
    // $1 is dist/main.js. Like the real one, handback refuses while the lock's process is alive.
    stub("node", `echo "$2" >> "$ISOBOT_HOME/calls"
case "$2" in
  drain) sleep 2 >/dev/null 2>&1 & echo $! > "$ISOBOT_HOME/runner.lock"; exit ${drainExit} ;;
  handback) pid="$(cat "$ISOBOT_HOME/runner.lock")"
    # A zombie (exited, not yet reaped; nothing reaps orphans in a container) is gone for this purpose.
    if kill -0 "$pid" 2>/dev/null && case "$(ps -o stat= -p "$pid" 2>/dev/null)" in Z*) false ;; *) true ;; esac; then echo "already running" >&2; exit 1; fi ;;
esac`);
    const result = spawnSync("/bin/sh", [SWITCH, "off", "1"], {
      encoding: "utf8",
      env: { ...process.env, HOME: dir, ISOBOT_HOME: dir, PATH: `${dir}:/usr/bin:/bin` },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls: readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("switch.sh off waits for the runner to exit before handing its builds back", () => {
  const off = switchOff(1);
  assert.equal(off.status, 0, off.stderr);
  assert.deepEqual(off.calls, ["drain", "bootout", "handback"]);
  assert.match(off.stdout, /isobot runner off/);
});

test("switch.sh off hands nothing back when the builds finished", () => {
  const off = switchOff(0);
  assert.equal(off.status, 0, off.stderr);
  assert.deepEqual(off.calls, ["drain", "bootout"]);
});
