import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunnerConfig } from "./config.js";
import { overviewApps, Overviews } from "./overviews.js";
import { Store } from "./store.js";
import { testConfig } from "./testing.js";

const A = "1".repeat(18);
const B = "2".repeat(18);

function setup() {
  const config = testConfig() as RunnerConfig;
  config.repos = {
    "owner/train": { overview: { channelId: A, description: "With a train." }, train: { appId: "1111111", scheme: "T", project: "T.xcodeproj", everyHours: 24, holdMinutes: 60,
      launch: { channelId: "3".repeat(18), name: "Train App", storeUrl: "https://apps.apple.com/app/train" } } },
    "owner/plain": { overview: { channelId: B, appId: "2222222", name: "Plain App" } },
    "owner/none": {},
  } as unknown as RunnerConfig["repos"];
  config.github = { ...config.github, repos: Object.keys(config.repos) } as RunnerConfig["github"];
  const live: Record<string, string[] | Error> = { "1111111": ["1.9", "1.10"], "2222222": [] };
  const calls: { channel: string; text: string; id?: string }[] = [];
  const state = { fail: false };
  let n = 0;
  const store = new Store(":memory:");
  const overviews = new Overviews({
    config, store, canPost: () => true,
    asc: async args => {
      const versions = live[/apps\/(\d+)\//.exec(args[2])![1]];
      if (versions instanceof Error) return { ok: false, stdout: "", stderr: versions.message };
      return { ok: true, stderr: "", stdout: JSON.stringify({ data: versions.map(versionString => ({ attributes: { versionString } })) }) };
    },
    upsert: async (channel, text, id) => {
      if (state.fail) throw new Error("Discord 500");
      calls.push({ channel, text, id });
      return id ?? `m${++n}`;
    },
  });
  const run = async () => { calls.length = 0; const lines = await overviews.tick({ force: true }); return { lines, calls: [...calls] }; };
  return { config, store, live, state, overviews, run };
}

test("an app on the App Store gets its message without waiting for a release, edited only when it changes", async () => {
  const t = setup();
  const first = await t.run();
  assert.equal(first.calls.length, 1, "the app that isn't on sale yet gets none");
  assert.equal(first.calls[0].channel, A);
  assert.match(first.calls[0].text, /^# Train App\nApp Store version: \*\*1\.10\*\*\nWith a train\.\n\n📲 App Store: <https:\/\/apps\.apple\.com\/app\/train>$/);
  assert.match(t.store.cursor("discord-overview:owner/train")!, /1\.10/);
  assert.equal((await t.run()).calls.length, 0);

  // The other app goes on sale: it gets a message, and the first one's list now has it.
  t.live["2222222"] = ["1.0"];
  const both = await t.run();
  assert.deepEqual(both.calls.map(c => [c.channel, c.id]), [[A, "m1"], [B, undefined]]);
  assert.match(both.calls[0].text, /Other apps\*\*\n• Plain App: <https:\/\/apps\.apple\.com\/app\/id2222222>/);

  t.config.repos["owner/plain"].overview!.description = "New words.";
  assert.deepEqual((await t.run()).calls.map(c => [c.channel, c.id]), [[B, "m2"]]);
});

test("a failed read or edit is recorded, tried again, and doesn't drop the app from the others' lists", async () => {
  const t = setup();
  t.live["2222222"] = ["1.0"];
  await t.run();
  t.live["2222222"] = new Error("asc is down");
  assert.equal((await t.run()).calls.length, 0);
  assert.match(t.store.cursor("discord-overview:owner/plain:error")!, /asc is down/);
  t.live["2222222"] = ["1.1"];
  t.state.fail = true;
  assert.match((await t.run()).lines.join("\n"), /Plain App: couldn't update it for 1\.1: Discord 500/);
  t.state.fail = false;
  assert.deepEqual((await t.run()).calls.map(c => c.id), ["m2"]);
  assert.equal(t.store.cursor("discord-overview:owner/plain:error"), null);
});

test("a preview posts nothing, and a switched-off app is left alone", async () => {
  const t = setup();
  assert.match((await t.overviews.tick({ preview: true })).join("\n"), /# Train App/);
  assert.equal(t.store.cursor("overview:owner/train"), null);
  t.config.repos["owner/train"].off = ["discordOverview"];
  assert.deepEqual(overviewApps(t.config).map(a => a.repo), ["owner/plain"]);
});
