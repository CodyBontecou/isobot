import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AppRescan, candidates, factsKey, type RescanResult } from "./appRescan.js";
import type { AppFacts } from "./appScan.js";
import type { RunnerConfig } from "./config.js";
import { editConfig, type ManagedEdit } from "./managedEdit.js";
import { managedDetail, managedHeader, managedSnapshot, managedView, toggleEdit, withEdits } from "./managedView.js";
import { Store } from "./store.js";

const real = readFileSync(new URL("../config/isobot.json", import.meta.url), "utf8");
const ME = "me/nova";
const text = editConfig(real, [{ kind: "add", repo: ME, checks: ["swift test"] }]);
const parse = (s: string) => JSON.parse(s) as RunnerConfig;
const bare: AppFacts = { repo: ME, ios: null, android: null, sites: [], storekit: [], e2e: 0, workflows: [], discord: null, checks: [], code: { ios: [], android: [] }, problems: [] };
const ios = { project: "project.yml", ids: ["com.me.nova"], app: { id: "1234567890", name: "Nova", bundle: "com.me.nova" } };
const android = { project: "android/app/build.gradle.kts", ids: ["com.me.nova"], app: { id: "com.me.nova", name: "Nova", bundle: "com.me.nova" } };
const now = new Date("2027-01-02T02:00:00");
const snap = (facts: AppFacts, config = parse(text)) => {
  const store = new Store(":memory:");
  store.setCursor(factsKey(ME), JSON.stringify(facts));
  return managedSnapshot(config, store, now);
};
const nova = (s: ReturnType<typeof snap>) => s.things.find(t => t.repo === ME)!;

test("a new listing suggests its areas, and every ready one saves as a valid config on its own", () => {
  const facts = { ...bare, ios, android, sites: [{ host: "nova.app", path: "website/public/" }], code: { ios: ["App"], android: ["android"] }, discord: { name: "Nova", updates: "111111111111111111", overview: "222222222222222222" } };
  const { found } = nova(snap(facts));
  assert.deepEqual(Object.keys(found).filter(a => found[a as keyof typeof found]!.fill).sort(), ["crashes", "discordPosts", "parity", "pricing", "site"]);
  assert.deepEqual([found.play!.text, found.ios!.text, found.seo!.text, found.aeo], ["com.me.nova", "1234567890", "nova.app", undefined]);
  for (const f of Object.values(found)) if (f.fill) {
    const area = Object.keys(f.fill.modes)[0] as keyof typeof found;
    const next = parse(editConfig(text, [f.fill]));
    assert.equal(nova(snap(facts, next)).found[area], undefined, `${area} isn't suggested once it's set up`);
    assert.ok(nova(snap(facts, next)).cells[area], `${area} is managed once saved`);
  }
  const all = Object.values(found).flatMap(f => f.fill ?? []) as ManagedEdit[];
  assert.doesNotThrow(() => editConfig(text, all), "picked together they save too");
});

test("what the owner switched off or ruled out isn't suggested, nor another app's listing", () => {
  const config = parse(text);
  Object.assign(config.repos[ME], { off: ["pricing"], never: ["crashes", "play"] });
  const { found } = nova(snap({ ...bare, ios, android }, config));
  assert.deepEqual([found.pricing, found.crashes, found.play], [undefined, undefined, undefined]);
  const taken = parse(text);
  taken.appStore!.apps["1234567890"] = "me/other";
  assert.deepEqual([candidates({ ...bare, ios }, taken).ios, candidates({ ...bare, ios }, taken).crashes], [undefined, undefined]);
  delete config.appScan;
  assert.deepEqual(nova(snap({ ...bare, ios }, config)).found, {}, "off without the block");
});

test("the grid shows a suggestion, and Space goes through its modes and back", () => {
  const s = snap({ ...bare, ios });
  const at = (area: string) => ({ mode: "apps" as const, repo: ME, area, top: 0 });
  assert.match(managedView(s, at("builds"), { width: 260, color: false }).lines.find(l => l.includes("nova"))!, /\+ add/);
  assert.match(managedHeader(s, false), /\d+ to add/);
  assert.match(managedDetail(s, at("crashes"), { width: 120, color: false }).join(" "), /Found App Store Nova.*Space adds it/);
  const modes = (area: "crashes" | "pricing") => {
    let edits: ManagedEdit[] = [];
    const seen: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++) {
      edits = toggleEdit(s, edits, { repo: ME, area }).edits;
      seen.push(nova(withEdits(s, edits)).cells[area]?.staged);
    }
    return seen;
  };
  assert.deepEqual(modes("crashes"), ["on", "off", undefined, "on"]);
  assert.deepEqual(modes("pricing"), ["watch", "on", "off", undefined]);
  assert.deepEqual(toggleEdit(s, [], { repo: ME, area: "ios" }).ask?.text, "1234567890", "a setup's answer is filled in");
  const both = toggleEdit(s, toggleEdit(s, [], { repo: ME, area: "crashes" }).edits, { repo: ME, area: "pricing" }).edits;
  assert.equal(both.length, 2, "areas are picked one by one");
});

function night(config = parse(text)) {
  const store = new Store(":memory:");
  const said: string[] = [];
  const state = { facts: bare, at: now, lists: true, readable: true };
  const scan = new AppRescan({
    config, store, now: () => state.at, areaName: a => a,
    lists: async () => { if (!state.lists) throw new Error("asc: 401"); return { apple: [], google: [] }; },
    scan: async repo => { if (repo === ME && !state.readable) throw new Error("404"); return repo === ME ? state.facts : { ...bare, repo }; },
    found: () => managedSnapshot(config, store, state.at).things,
    notify: async t => said.push(t),
  });
  const next = async (facts: AppFacts = state.facts): Promise<RescanResult | null> => {
    state.facts = facts;
    state.at = new Date(state.at.getTime() + 86_400_000);
    return scan.tick();
  };
  return { scan, store, said, state, next };
}

test("the first night is the baseline; later finds are posted once", async () => {
  const n = night();
  assert.ok(await n.scan.tick());
  assert.equal(await n.scan.tick(), null, "once a night");
  await n.next({ ...bare, ios });
  assert.equal(n.said.length, 1);
  assert.match(n.said[0], /\*\*nova\*\*: .*crashes \(App Store Nova\)/);
  await n.next();
  await n.next(bare);
  await n.next({ ...bare, ios });
  assert.equal(n.said.length, 1, "gone and back again isn't news");
  const first = night();
  first.state.facts = { ...bare, ios };
  await first.scan.tick();
  assert.deepEqual(first.said, []);
});

test("it waits for its hours, and a failed read loses nothing", async () => {
  const n = night();
  n.state.at = new Date("2027-01-02T12:00:00");
  assert.equal(await n.scan.tick(), null);
  n.state.at = now;
  n.state.lists = false;
  await assert.rejects(n.scan.tick(), /401/);
  n.state.lists = true;
  n.state.facts = { ...bare, ios };
  assert.ok(await n.scan.tick(), "the night is still due");
  n.state.readable = false;
  const r = (await n.next())!;
  assert.deepEqual(r.failed.map(f => f.repo), [ME]);
  assert.ok(r.scanned.length > 5, "the others were scanned");
  assert.equal((JSON.parse(n.store.cursor(factsKey(ME))!) as AppFacts).ios?.app?.name, "Nova");
  await assert.rejects(n.scan.tick(true, "me/unknown"), /isn't managed/);
});
