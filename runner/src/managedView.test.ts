import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunnerConfig } from "./config.js";
import type { ManagedEdit } from "./managedEdit.js";
import { ago, applyManagedKey, AREAS, managedCells, managedDetail, managedFoot, managedSnapshot, managedTapFoot, managedText, managedView, parseManagedKeys, repoFrom, settle, toggleEdit, typeInto, withEdits, type ManagedState } from "./managedView.js";
import { Store } from "./store.js";
import { visibleWidth } from "./storesView.js";
import { loadSetup } from "./testing.js";

const now = new Date("2026-12-30T15:00:00");
const APP = "codybontecou/app";
const SITE = "codybontecou/site";

/** Two repositories on the real defaults: an app with most areas, and a site with only builds and security. */
function config(): RunnerConfig {
  const base = loadSetup();
  return {
    ...base,
    repos: {
      [SITE]: { notes: "" },
      [APP]: {
        notes: "",
        content: { site: "app.example", openseoProjectId: "p", perWeek: 1, allowedPaths: [], checks: [], notes: "" },
        aso: { appId: "1", autonomy: "apply", play: { packageName: "com.app" } },
        siteAudit: { site: "app.example", paths: [] },
        growth: {},
      },
    } as RunnerConfig["repos"],
    appStore: { ...base.appStore, apps: { "1": APP } },
    security: { autoApprove: true },
    i18n: { languages: ["de", "fr"], repos: [APP] },
    searchConsole: undefined, appleAds: undefined, parity: undefined, experiments: undefined, jobReview: undefined, pricing: undefined,
  } as RunnerConfig;
}

const snapshot = (fill: (s: Store) => void = () => {}) => {
  const store = new Store(":memory:");
  fill(store);
  return managedSnapshot(config(), store, now);
};
const thing = (snap: ReturnType<typeof snapshot>, repo = APP) => snap.things.find(t => t.repo === repo)!;

test("each repository gets a cell only in the areas its config turns on, the most managed first", () => {
  const snap = snapshot();
  assert.deepEqual(snap.things.map(t => t.repo), [APP, SITE]);
  assert.deepEqual(Object.keys(thing(snap, SITE).cells).sort(), ["builds", "security"]);
  assert.deepEqual(Object.keys(thing(snap).cells).sort(), ["aeo", "aso", "builds", "crashes", "growth", "i18n", "security", "seo", "site"]);
  assert.deepEqual(snap.areas.map(a => a.id), AREAS.map(a => a.id), "an area nothing is managed in still has its column, to turn it on from");
  assert.equal(thing(snap).cells.seo!.state, "new", "set up, but no run recorded");
  assert.ok(AREAS.every(a => a.short.length <= 6), "headings fit the narrowest column");
});

test("the real config gives every configured repository a row", () => {
  const snap = managedSnapshot(loadSetup(), new Store(":memory:"), now);
  assert.ok(snap.things.length > 5);
  assert.ok(snap.things.every(t => t.cells.builds));
});

test("a run on time is on, a missed one is stopped", () => {
  const audit = (day: string) => JSON.stringify({ day, sha: "", summary: "", findings: [], filed: [] });
  assert.equal(thing(snapshot(s => s.setCursor(`site-audit:last:${APP}`, audit("2026-12-28")))).cells.site!.state, "on");
  const late = thing(snapshot(s => s.setCursor(`site-audit:last:${APP}`, audit("2026-12-10")))).cells.site!;
  assert.equal(late.state, "stopped");
  assert.match(late.problem!, /overdue: its last run was 20d ago/);
});

test("what waits for the owner and what gave up say what to do", () => {
  const snap = snapshot(s => {
    s.setCursor("aso:com.app:apply", JSON.stringify({ state: "open", at: "2026-12-28T10:00:00Z" }));
    s.setCursor(`i18n:fails:${APP}`, "2");
    s.setCursor(`security:last:${SITE}`, JSON.stringify({ day: "2026-12-30", mode: "diff", findings: [{ title: "secret hole" }], filed: [], ownerActions: ["rotate the key"] }));
    s.setCursor(`breaker:${SITE}`, JSON.stringify({ until: "2027-01-04T00:00:00Z" }));
  });
  const app = thing(snap).cells;
  assert.equal(app.aso!.state, "you");
  assert.match(app.aso!.problem!, /Google Play listing proposal .*runner aso com\.app approve/);
  assert.equal(app.i18n!.state, "stopped");
  assert.match(app.i18n!.problem!, /runner i18n resume codybontecou\/app/);
  const site = thing(snap, SITE).cells;
  assert.equal(site.security!.state, "you");
  assert.match(site.security!.problem!, /rotate the key/);
  assert.ok(!JSON.stringify(snap).includes("secret hole"), "a finding's title stays private");
  assert.equal(site.builds!.state, "you");
});

test("AEO shows the newest reading, and says when the last audit had nothing to read", () => {
  const week = JSON.stringify({ runId: "r", engines: [{ engine: "chatgpt", answered: 12, mentioned: 3, cited: 1 }], topCompetitor: "Rival" });
  const read = (audited: string) => thing(snapshot(s => { s.setCursor(`content:${APP}:ai:2026-12-21`, week); s.setCursor(`content:${APP}:ai`, audited); })).cells.aeo!;
  assert.equal(read("2026-12-21").state, "stopped", "nine days without an audit");
  const unread = read("2026-12-28");
  assert.equal(unread.state, "stopped");
  assert.match(unread.problem!, /audit on 2026-12-28 found no collected answers.*2026-12-21/);
  assert.match(unread.note!, /^2026-12-21: named in ChatGPT 3\/12 answers; most named rival: Rival/);
});

test("an unreadable record and control characters don't break the view", () => {
  const snap = snapshot(s => {
    s.setCursor(`site-audit:last:${APP}`, "{");
    s.setCursor(`growth:last:${APP}`, JSON.stringify({ day: "2026-12-30", summary: "up\x1b[2J 5%\nnext" }));
  });
  assert.equal(thing(snap).cells.site!.state, "new");
  assert.ok(!/[\x00-\x1f]/.test(thing(snap).cells.growth!.note!));
});

test("ago counts days for plain days", () => {
  assert.equal(ago("2026-12-30", now), "today");
  assert.equal(ago("2026-12-28", now), "2d");
  assert.equal(ago(new Date(now.getTime() - 5 * 60_000).toISOString(), now), "5m");
  assert.equal(ago(new Date(now.getTime() - 30 * 3_600_000).toISOString(), now), "30h");
});

const start: ManagedState = { mode: "apps", repo: "", area: "", top: 0 };

test("every line fits its pane, and the selection stays in it", () => {
  const snap = snapshot();
  for (const width of [40, 80, 200]) {
    for (const mode of ["apps", "areas"] as const) {
      for (const area of snap.areas) {
        const state = settle(snap, { ...start, mode, repo: APP, area: area.id });
        const view = managedView(snap, state, { width, color: true, now });
        assert.ok([...view.lines, ...managedDetail(snap, state, { width, color: true, now })].every(l => visibleWidth(l) <= width), `${mode} at ${width}`);
        assert.ok(view.lines[view.at].includes("\x1b[7m"), `${mode} ${area.id} at ${width}: the selected cell is on screen`);
      }
    }
  }
});

test("arrows move in the grid and through the areas; tab keeps the selection", () => {
  const snap = snapshot();
  let s = settle(snap, start);
  assert.deepEqual([s.repo, s.area], [APP, "builds"]);
  for (const key of ["right", "right", "right", "down"] as const) s = applyManagedKey(snap, s, key);
  assert.deepEqual([s.repo, s.area], [SITE, "seo"]);
  assert.match(managedDetail(snap, s, { width: 100, color: false, now })[1], /^○ Off: not set up yet/);
  s = applyManagedKey(snap, s, "mode");
  assert.deepEqual([s.mode, s.repo, s.area], ["areas", APP, "seo"], "the areas view has only managed cells");
  assert.equal(applyManagedKey(snap, s, "right").area, "aeo");
  s = applyManagedKey(snap, s, "end");
  assert.deepEqual(s.area, managedCells(snap, "areas").at(-1)!.area);
});

test("n goes round everything that needs a look", () => {
  const snap = snapshot(s => {
    s.setCursor(`i18n:fails:${APP}`, "2");
    s.setCursor(`breaker:${SITE}`, JSON.stringify({ until: "2027-01-04T00:00:00Z" }));
  });
  const a = applyManagedKey(snap, start, "look");
  const b = applyManagedKey(snap, a, "look");
  assert.deepEqual([[a.repo, a.area], [b.repo, b.area]], [[APP, "i18n"], [SITE, "builds"]]);
  assert.deepEqual(applyManagedKey(snap, b, "look"), a);
});

test("a click on a grid square selects that app and area", () => {
  const snap = snapshot();
  const view = managedView(snap, settle(snap, start), { width: 120, color: false, now });
  const x = view.lines[0].indexOf("AEO");
  const row = view.lines.findIndex(l => l.includes("site"));
  assert.deepEqual(view.hits.get(row)!.filter(h => h.from <= x).at(-1)!.pick, { repo: SITE, area: "aeo" });
  assert.deepEqual(parseManagedKeys("\x1b[<0;5;3M\x1b[<0;5;3m\x1b[A\tq"), [{ click: [4, 2] }, "up", "mode", "quit"]);
});

test("the plain text lists the grid and every area", () => {
  const text = managedText(snapshot(), { width: 80, color: false, now });
  for (const word of ["Managed by isobot", "SEO", "Websites", "Security", "app.example"]) assert.ok(text.includes(word), word);
  assert.ok(!text.includes("\x1b"));
});

test("a switched-off area stays in the grid as off, without its old alarm", () => {
  const c = config();
  c.repos[APP].off = ["site", "seo"];
  const store = new Store(":memory:");
  store.setCursor(`site-audit:last:${APP}`, JSON.stringify({ day: "2026-12-01", sha: "", summary: "", findings: [], filed: [] }));
  const snap = managedSnapshot(c, store, now);
  const { site, seo, aeo } = snap.things.find(t => t.repo === APP)!.cells;
  assert.deepEqual([site!.state, site!.problem, seo!.state, aeo!.state], ["off", null, "off", "new"]);
  assert.match(managedText(snap, { width: 200, color: false, now }), /○ off/);
});

test("Space goes through an area's modes and back to the saved one", () => {
  const snap = managedSnapshot(config(), new Store(":memory:"), now);
  const seen: string[] = [];
  let edits: ManagedEdit[] = [];
  for (let i = 0; i < 3; i++) {
    edits = toggleEdit(snap, edits, { repo: APP, area: "seo" }).edits;
    seen.push(withEdits(snap, edits).things.find(t => t.repo === APP)!.cells.seo!.staged ?? "saved");
  }
  assert.deepEqual(seen, ["watch", "off", "saved"]);
  assert.deepEqual(toggleEdit(snap, [], { repo: APP, area: "security" }).edits, [{ kind: "set", repo: APP, area: "security", mode: "off" }]);
  assert.deepEqual(toggleEdit(snap, [], { repo: SITE, area: "i18n" }).edits, [{ kind: "set", repo: SITE, area: "i18n", mode: "on" }]);
  assert.match(toggleEdit(snap, [], { repo: APP, area: "builds" }).message, /can't be switched off/);
  assert.equal(snap.things.find(t => t.repo === APP)!.cells.seo!.staged, undefined, "the read snapshot isn't changed");
});

test("Space on an area that was never set up asks, stages a setup, and shows one under way", () => {
  const snap = managedSnapshot(config(), new Store(":memory:"), now);
  const spot = { repo: SITE, area: "seo" };
  const asked = toggleEdit(snap, [], spot);
  assert.deepEqual([asked.edits, asked.ask!.area], [[], "seo"]);
  assert.match(asked.ask!.label, /example\.com/);
  const edits: ManagedEdit[] = [{ kind: "setup", repo: SITE, area: "seo", details: "site.example" }];
  assert.equal(withEdits(snap, edits).things.find(t => t.repo === SITE)!.cells.seo!.staged, "add");
  assert.deepEqual(toggleEdit(snap, edits, spot).edits, []);
  const setups = [{ repo: SITE, area: "seo" as const, url: "https://x/1" }];
  assert.match(managedText(withEdits(snap, [], setups), { width: 200, color: false, now }), /… add/);
  assert.match(toggleEdit(snap, [], spot, setups).message, /already setting up/);
});

test("Space reaches on for an area whose setup only watches, by way of a setup", () => {
  const snap = managedSnapshot(config(), new Store(":memory:"), now);
  const thing = snap.things.find(t => t.repo === SITE)!;
  thing.modes.seo = { now: "watch", can: ["watch", "off"] };
  thing.cells.seo = { state: "watch", target: "site.example", mode: "Search Console", last: null, next: null, note: null, problem: null, url: null };
  const spot = { repo: SITE, area: "seo" };
  const off = toggleEdit(snap, [], spot);
  assert.deepEqual(off.edits, [{ kind: "set", repo: SITE, area: "seo", mode: "off" }]);
  assert.match(off.message, /Space again for on/);
  const asked = toggleEdit(snap, off.edits, spot);
  assert.deepEqual([asked.edits, asked.ask!.on], [[], true], "Esc on the question leaves it watching");
  const edits: ManagedEdit[] = [{ kind: "setup", repo: SITE, area: "seo", details: "", on: true }];
  const cell = withEdits(snap, edits).things.find(t => t.repo === SITE)!.cells.seo!;
  assert.deepEqual([cell.staged, cell.target], ["on", "site.example"]);
  assert.deepEqual(toggleEdit(snap, edits, spot).edits, [], "and round to watching again");
  const setups = [{ repo: SITE, area: "seo" as const, url: "https://x/1" }];
  const waiting = toggleEdit(snap, off.edits, spot, setups);
  assert.deepEqual([waiting.edits, waiting.ask], [[], undefined]);
  assert.match(waiting.message, /already setting up/);
  assert.match(withEdits(snap, [], setups).things.find(t => t.repo === SITE)!.cells.seo!.note!, /https:\/\/x\/1/);
});

test("every square can be used, or shows - and says why", () => {
  const c = config();
  c.repos[SITE].never = ["play"];
  const snap = managedSnapshot(c, new Store(":memory:"), now);
  const site = snap.things.find(t => t.repo === SITE)!;
  assert.deepEqual(Object.keys(site.never).filter(a => a !== "tests" && a !== "jobs"), ["play"]);
  const no = toggleEdit(snap, [], { repo: SITE, area: "play" });
  assert.deepEqual([no.edits, no.ask], [[], undefined]);
  assert.match(no.message, /can't be turned on/);
  assert.match(managedDetail(snap, { repo: SITE, area: "play", mode: "apps", top: 0 }, { width: 100, color: false, now })[1], /^- Can't be turned on here/);
  for (const t of snap.things) for (const a of snap.areas) {
    if (a.id === "builds" || a.id === "discord") continue;
    const r = toggleEdit(snap, [], { repo: t.repo, area: a.id });
    assert.equal(Boolean(r.edits.length || r.ask), !t.never[a.id as keyof typeof t.never], `${t.name} ${a.id}`);
  }
});

const LAYOUT = JSON.stringify({ at: "2026-12-30T14:50:00", guild: "9", sections: [
  { name: "APP", channels: [{ id: "111111111111111111", name: "updates" }, { id: "111111111111111112", name: "overview" }, { id: "111111111111111113", name: "help" }] },
] });
const discordCells = (change: (c: RunnerConfig) => void, fill: (s: Store) => void = () => {}) => {
  const c = config();
  c.discordCategories = { app: APP };
  change(c);
  const store = new Store(":memory:");
  store.setCursor("discord-layout", LAYOUT);
  fill(store);
  const snap = managedSnapshot(c, store, now);
  return { snap, ...thing(snap).cells };
};

test("the Discord columns show the app's channels, when they were read and the last post", () => {
  const at = "2026-12-30T14:50:00";
  const { discord, discordRead, discordPosts } = discordCells(c => { c.betas = {}; c.repos[APP].betas = { channelId: "111111111111111111" }; }, s => {
    s.setCursor(`discord-read:${APP}`, JSON.stringify({ at, newest: "2026-12-28T14:00:00", failed: [] }));
    s.setCursor(`discord-post:${APP}`, JSON.stringify({ at, what: "1.2 beta on TestFlight (build 7)" }));
  });
  assert.deepEqual([discord!.state, discord!.note], ["on", "#updates, #overview, #help"]);
  assert.deepEqual([discordRead!.state, discordRead!.url], ["on", "https://discord.com/channels/9/111111111111111113"]);
  assert.match(discordRead!.note!, /newest message 2d ago/);
  assert.deepEqual([discordPosts!.state, discordPosts!.target], ["on", "#updates"]);
  assert.match(discordPosts!.note!, /1\.2 beta on TestFlight/);
});

test("Discord trouble says what's wrong", () => {
  const { discordRead, discordPosts } = discordCells(c => { c.betas = {}; c.repos[APP].betas = { channelId: "333333333333333333" }; },
    s => s.setCursor(`discord-read:${APP}`, JSON.stringify({ at: "2026-12-30T14:50:00", newest: null, failed: ["help"] })));
  assert.match(discordRead!.problem!, /couldn't read #help/);
  assert.match(discordPosts!.problem!, /isn't on the server/);
  const late = discordCells(() => {}, s => s.setCursor(`discord-read:${APP}`, JSON.stringify({ at: "2026-12-27T14:50:00", newest: null, failed: [] })));
  assert.equal(late.discordRead!.state, "stopped");
});

test("a category isobot doesn't know is flagged, and Space on reading starts from its name", () => {
  const { snap, discord, discordRead } = discordCells(c => { c.discordCategories = { "old name": APP }; });
  assert.equal(discord!.state, "you");
  assert.match(discord!.problem!, /old name, not APP/);
  assert.equal(discordRead, undefined, "nothing is read there, so it isn't on");
  assert.equal(toggleEdit(snap, [], { repo: APP, area: "discordRead" }).ask!.text, "APP");
  assert.equal(toggleEdit(snap, [], { repo: APP, area: "discordOverview" }).ask!.text, "#overview 111111111111111112");
  assert.match(toggleEdit(snap, [], { repo: APP, area: "discord" }).message, /managed on Discord/);
  const gone = discordCells(c => { c.discordCategories = { elsewhere: SITE }; });
  assert.match(thing(gone.snap, SITE).cells.discord!.problem!, /no category named elsewhere/);
});

test("an app being added has its own row, and staged views fit every pane", () => {
  const snap = snapshot();
  const edits: ManagedEdit[] = [{ kind: "add", repo: "me/new-app", checks: ["npm test"] }, { kind: "set", repo: APP, area: "aso", mode: "watch" }];
  const shown = withEdits(snap, edits);
  assert.equal(shown.things.at(-1)!.repo, "me/new-app");
  assert.match(toggleEdit(snap, edits, { repo: "me/new-app", area: "security" }).message, /save this app first/);
  assert.deepEqual(toggleEdit(snap, edits, { repo: "me/new-app", area: "builds" }).edits, [edits[1]], "Space on its row takes the app back");
  for (const width of [40, 100]) for (const mode of ["apps", "areas"] as const) for (const repo of [APP, "me/new-app"]) for (const area of ["builds", "aso"]) {
    const state = settle(shown, { mode, repo, area, top: 0 });
    assert.ok([...managedView(shown, state, { width, color: true, now }).lines, ...managedDetail(shown, state, { width, color: true, now })].every(l => visibleWidth(l) <= width));
  }
});

test("the prompt takes typing, pasting and links", () => {
  assert.deepEqual(typeInto("ab", "c\x7f\x1b[Ad\r"), { text: "abd", end: "enter" });
  assert.deepEqual(typeInto("", "\x1b[200~owner/repo\x1b[201~"), { text: "owner/repo" });
  assert.equal(typeInto("x", "\x1b").end, "cancel");
  assert.equal(repoFrom(" https://github.com/me/my.app.git "), "me/my.app");
  assert.equal(repoFrom("https://github.com/me/app/pulls"), "me/app");
  assert.equal(repoFrom("just-a-name"), null);
  assert.equal(repoFrom("me/../x"), null);
});

test("messages have their own line and never cover the keys", () => {
  const plain = (o: Parameters<typeof managedFoot>[0]) => managedFoot(o, 120).map(l => l.replace(/\x1b\[[\d;]*m/g, ""));
  const keys = plain({ mode: "apps" })[1];
  assert.match(keys, /Space on\/watch\/off · a add app .* q quit$/);
  assert.deepEqual(plain({ mode: "apps", progress: "#7 merges when CI passes" }), ["#7 merges when CI passes", keys]);
  assert.equal(plain({ mode: "apps", error: "locked" })[1], keys);
  assert.deepEqual(plain({ mode: "apps", staged: 2, message: "SEO: off" }), ["2 changes not saved · SEO: off", `s save · u undo all · ${keys}`]);
  assert.match(plain({ mode: "apps", prompt: { label: "Add app:", text: "me/app" } }).join("|"), /^Add app: me\/app \|⏎ done · esc cancel/);
});

test("on a phone the grid scrolls sideways and the selection comes along", () => {
  const snap = snapshot();
  const o = { width: 49, color: false, now };
  let s = settle(snap, start);
  const { across } = managedView(snap, s, o);
  assert.ok(across >= 5, `${across} columns`);
  const seen = new Set<string>();
  for (let i = 0; i < snap.areas.length; i += across) {
    const view = managedView(snap, s, o);
    for (const a of snap.areas.slice(view.left, view.left + across)) { assert.ok(view.lines[0].includes(a.short)); seen.add(a.id); }
    s = applyManagedKey(snap, s, "pageright", 10, across);
  }
  assert.equal(seen.size, snap.areas.length, "every column can be reached");
  assert.deepEqual(parseManagedKeys("\x1b[<66;5;3M\x1b[<67;5;3M"), ["panleft", "panright"]);
  s = applyManagedKey(snap, settle(snap, start), "panright", 10, across);
  assert.deepEqual([s.left, s.area], [1, snap.areas[1].id]);
  assert.equal(managedView(snap, s, o).left, 1);
  // Selecting a column that's on screen doesn't move the others under the finger.
  assert.equal(managedView(snap, { ...s, area: snap.areas[across].id }, o).left, 1);
  const corner = managedView(snap, s, o).hits.get(0)!;
  assert.deepEqual(corner.slice(0, 2).map(h => h.send), ["[", "]"]);
});

test("the phone's buttons fit, and each tap is its key", () => {
  const plain = (l: string) => l.replace(/\x1b\[[\d;]*m/g, "");
  for (const width of [30, 40, 49]) for (const mode of ["apps", "areas"] as const) for (const staged of [0, 2]) {
    const foot = managedTapFoot({ mode, staged, message: "a long message that says what happened and what to do about it next" }, width);
    assert.ok(foot.lines.every(l => visibleWidth(l) <= width), `${width}`);
    const tap = (label: string) => {
      const y = foot.lines.findIndex(l => plain(l).includes(` ${label} `) && l.includes("\x1b[7m"));
      return foot.hits.get(y)!.filter(h => h.from <= plain(foot.lines[y]).indexOf(` ${label} `) + 1).at(-1)!.send!;
    };
    assert.deepEqual(parseManagedKeys(["›", "next !", "on/off", "add app", mode === "apps" ? "by area" : "by app"].map(tap).join("")), ["pageright", "look", "toggle", "add", "mode"]);
    if (staged) assert.deepEqual(parseManagedKeys(tap("save") + tap("undo")), ["save", "undo"]);
  }
  const prompt = managedTapFoot({ mode: "apps", prompt: { label: "Add app:", text: "me/app" } }, 49);
  assert.deepEqual(typeInto("me/app", prompt.hits.get(2)![0].send!), { text: "me/app", end: "enter" });
});
