import { test } from "node:test";
import assert from "node:assert/strict";
import { dependabotBumps, fastLandVerdict, isMinorOrPatch } from "./fastLand.js";

test("patch and minor updates are small; majors, 0.x minors, downgrades, pre-releases and SHAs aren't", () => {
  assert.equal(isMinorOrPatch("8.3.4", "8.4.4"), true);
  assert.equal(isMinorOrPatch("4.13.13", "4.13.23"), true);
  assert.equal(isMinorOrPatch("v4.4.0", "v4.5.1"), true);
  assert.equal(isMinorOrPatch("0.35.5", "0.35.6"), true);
  assert.equal(isMinorOrPatch("1.1.0-alpha06", "1.1.0"), true);
  assert.equal(isMinorOrPatch("5.9.3", "7.0.2"), false, "major");
  assert.equal(isMinorOrPatch("0.22.1", "0.23.1"), false, "0.x minor breaks");
  assert.equal(isMinorOrPatch("0.0.3", "0.0.4"), false, "0.0.x patch breaks");
  assert.equal(isMinorOrPatch("2.1.0", "2.0.9"), false, "downgrade");
  assert.equal(isMinorOrPatch("1.2.0", "1.3.0-rc.1"), false, "pre-release target");
  assert.equal(isMinorOrPatch("4.20260630.1", "5.20261216.1"), false, "date-style major");
  assert.equal(isMinorOrPatch("5845f98", "1e69be9"), false, "commit SHAs");
});

test("reads a single update from the title", () => {
  assert.deepEqual(dependabotBumps("Bump vite from 8.3.4 to 8.4.4 in /apps/practice", ""), [{ name: "vite", from: "8.3.4", to: "8.4.4" }]);
  assert.deepEqual(dependabotBumps("Build(deps): Bump base64 from 0.22.1 to 0.23.1 in /apps/cli", ""), [{ name: "base64", from: "0.22.1", to: "0.23.1" }]);
  assert.deepEqual(dependabotBumps("chore(deps): bump log from 0.4.34 to 0.4.35", ""), [{ name: "log", from: "0.4.34", to: "0.4.35" }]);
});

const GROUP_BODY = [
  "Bumps the npm group with 2 updates in the /scripts directory: [sharp](https://github.com/lovell/sharp) and [tsx](https://github.com/privatenumber/tsx).",
  "",
  "| Package | From | To |",
  "| --- | --- | --- |",
  "| [sharp](https://github.com/lovell/sharp) | `0.35.5` | `0.35.6` |",
  "| [tsx](https://github.com/privatenumber/tsx) | `4.22.4` | `4.23.15` |",
  "",
  "Updates `sharp` from 0.35.5 to 0.35.6",
  "<details>…</details>",
  "",
  "Updates `tsx` from 4.22.4 to 4.23.15",
].join("\n");

test("a group of patch/minor updates takes the fast path", () => {
  const verdict = fastLandVerdict("Bump the npm group across 1 directory with 2 updates", GROUP_BODY);
  assert.equal(verdict.ok, true);
  assert.deepEqual(new Set(verdict.ok ? verdict.bumps.map(b => b.name) : []), new Set(["sharp", "tsx"]));
});

test("a group with one major update, or a cut-short list, takes the full path", () => {
  const major = fastLandVerdict("Bump the npm group with 2 updates", GROUP_BODY.replace("`4.23.15`", "`5.0.0`").replace("to 4.23.15", "to 5.0.0"));
  assert.equal(major.ok, false);
  assert.match(major.ok ? "" : major.why, /tsx 4\.22\.4 → 5\.0\.0/);
  const cut = fastLandVerdict("Bump the npm group with 8 updates", GROUP_BODY);
  assert.equal(cut.ok, false);
  assert.match(cut.ok ? "" : cut.why, /lists 2 of its 8 updates/);
});

test("a PR it can't read takes the full path", () => {
  const verdict = fastLandVerdict("chore: bump nixpkgs from `5845f98` to `1e69be9`", "");
  assert.equal(verdict.ok, false);
  assert.equal(fastLandVerdict("Update dependencies", "Some text").ok, false);
});
