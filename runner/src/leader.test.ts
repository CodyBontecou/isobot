import assert from "node:assert/strict";
import { test } from "node:test";
import { type ClaimReply, type Coordinator, type CoordinatorStatus, httpCoordinator, type Lane, type LaneOptions, type LeaderChange, LEASE_MS, Leadership } from "./leader.js";
import { type SharedRow, sharedCursor, Store } from "./store.js";

/** The watchdog's coordinator (watchdog/src/coord.ts + the Durable Object), in memory, on a fake clock, with lanes. */
type FakeLease = { holder: string; epoch: number; until: number; preferred: boolean; yieldTo: string | null; yieldAt: number };
class FakeCoordinator implements Coordinator {
  leases: Record<Lane, FakeLease | null> = { main: null, cloud: null };
  rows = new Map<string, SharedRow & { version: number; writer: string }>();
  version = 0;
  offline = false;
  constructor(public clock: { now: number }) {}

  /** The `main` lane's lease (what the tests from before lanes look at). */
  get lease(): FakeLease | null {
    return this.leases.main;
  }

  async claim(runnerId: string, preferred: boolean, lane: Lane = "main"): Promise<ClaimReply> {
    if (this.offline) throw new Error("offline");
    const now = this.clock.now;
    const l = this.leases[lane];
    let leading: boolean;
    if (!l || l.until <= now) {
      this.leases[lane] = { holder: runnerId, epoch: (l?.epoch ?? 0) + 1, until: now + LEASE_MS, preferred, yieldTo: null, yieldAt: 0 };
      leading = true;
    } else if (l.holder === runnerId) {
      if (l.yieldTo && now - l.yieldAt >= LEASE_MS) l.yieldTo = null;
      l.until = now + LEASE_MS;
      leading = true;
    } else {
      if (preferred && !l.preferred) Object.assign(l, { yieldTo: runnerId, yieldAt: now });
      leading = false;
    }
    const lease = this.leases[lane]!;
    return { lane, leading, holder: lease.holder, epoch: lease.epoch, until: lease.until, yieldTo: lease.yieldTo, version: this.version };
  }

  async release(runnerId: string, epoch: number, lane: Lane = "main"): Promise<void> {
    const l = this.leases[lane];
    if (!l || l.holder !== runnerId || l.epoch !== epoch) return;
    this.leases[lane] = l.yieldTo
      ? { holder: l.yieldTo, epoch: l.epoch + 1, until: this.clock.now + LEASE_MS, preferred: true, yieldTo: null, yieldAt: 0 }
      : { ...l, until: 0 };
  }

  async push(runnerId: string, epochs: Partial<Record<Lane, number>>, rows: SharedRow[], seed = false) {
    if (this.offline) throw new Error("offline");
    const holds = (lane: Lane) => {
      const l = this.leases[lane];
      return epochs[lane] !== undefined && Boolean(l && l.holder === runnerId && l.epoch === epochs[lane] && l.until > this.clock.now);
    };
    const allowed = seed ? this.version === 0 : holds("main") || holds("cloud");
    if (!allowed) return { ok: false, version: this.version, reason: seed ? "already seeded" : "not the leader" };
    for (const row of rows) this.rows.set(`${row.table}:${row.key}`, { ...row, version: ++this.version, writer: runnerId });
    return { ok: true, version: this.version };
  }

  async pull(since: number, exclude = "") {
    const rows = [...this.rows.values()].filter(r => r.version > since).sort((a, b) => a.version - b.version).slice(0, 2);
    const through = rows.at(-1)?.version ?? Math.max(since, this.version);
    return {
      rows: rows.filter(r => !exclude || r.writer !== exclude).map(({ table, key, value }) => ({ table, key, value })),
      version: through, more: through < this.version,
    };
  }

  async status(): Promise<CoordinatorStatus> {
    return { lease: this.leases.main, leases: this.leases, runners: {}, version: this.version };
  }
}

/** The one change a tick made, or null: the tests from before lanes run one lane. */
const one = (changes: LeaderChange[]): LeaderChange | null => changes[0] ?? null;

function runner(coordinator: Coordinator, clock: { now: number }, runnerId: string, preferred = false, lanes?: LaneOptions[]) {
  const store = new Store(":memory:");
  const lines: string[] = [];
  const leadership = new Leadership({ coordinator, store, runnerId, preferred, lanes, now: () => clock.now, log: line => lines.push(line) });
  return { store, leadership, lines };
}

test("only shared cursors and triage marks are queued to send, and a newer write outlives an older acknowledgement", () => {
  const store = new Store(":memory:");
  store.setCursor("triage:last", "a");
  store.setCursor("discord:codybontecou/vox.md#199", "card");
  store.setCursor("lease:codybontecou/vox.md#199", "x");
  store.setCursor("builds:paused_until", "2026-11-28");
  store.setCursor("shared:version", "3");
  store.markSeen("triage", "github:o/r#5");
  const first = store.sharedChanges();
  assert.deepEqual(first.rows, [
    { table: "cursors", key: "triage:last", value: "a" },
    { table: "seen", key: "triage\u001fgithub:o/r#5", value: first.rows[1].value },
  ]);
  store.setCursor("triage:last", "b");
  store.sharedSent(first.rows, first.seq);
  assert.deepEqual(store.sharedChanges().rows, [{ table: "cursors", key: "triage:last", value: "b" }], "written again after it was read: still to send");

  store.deleteCursor("triage:last");
  const deleted = store.sharedChanges();
  assert.deepEqual(deleted.rows, [{ table: "cursors", key: "triage:last", value: null }], "a deletion goes as null");
  store.sharedSent(deleted.rows, deleted.seq);
  assert.deepEqual(store.sharedChanges().rows, []);

  assert.equal(sharedCursor("train:codybontecou/vox.md:last"), true);
  assert.equal(sharedCursor("content:published:codybontecou/vox.md#3"), false);
});

test("applying the shared copy replaces this Mac's rows and doesn't queue them to send back", () => {
  const store = new Store(":memory:");
  store.setCursor("chat:state", "old");
  store.setCursor("aso:1:report", "mine");
  store.applyShared([
    { table: "cursors", key: "chat:state", value: "new" },
    { table: "cursors", key: "gone", value: null },
    { table: "seen", key: "triage\u001fvox:abc", value: "2026-11-28T00:00:00Z" },
  ]);
  assert.equal(store.cursor("chat:state"), "new");
  assert.equal(store.isSeen("triage", "vox:abc"), true);
  assert.deepEqual(store.sharedChanges().rows.map(r => r.key), ["aso:1:report"], "only the change made here is left to send");
});

test("nobody leads an empty shared copy until the old primary seeds it", async () => {
  const clock = { now: Date.UTC(2026, 10, 28) };
  const coordinator = new FakeCoordinator(clock);
  const laptop = runner(coordinator, clock, "laptop");
  laptop.store.setCursor("triage:github", "42");
  laptop.store.markSeen("triage", "vox:1");

  assert.equal(one(await laptop.leadership.tick()), null);
  assert.equal(laptop.leadership.leading, false);
  assert.match(laptop.lines[0], /shared seed/);
  assert.equal(coordinator.lease!.until, 0, "the lease was given back");

  assert.equal(await Leadership.seed(coordinator, laptop.store, "laptop"), 2);
  await assert.rejects(Leadership.seed(coordinator, laptop.store, "laptop"), /already seeded/);
  const gained = one(await laptop.leadership.tick());
  assert.deepEqual(gained, { kind: "gained", lane: "main", epoch: 2, from: null });
});

test("the preferred Mac takes the lead when the holder is between duties, and starts where it stopped", async () => {
  const clock = { now: Date.UTC(2026, 10, 28) };
  const coordinator = new FakeCoordinator(clock);
  const laptop = runner(coordinator, clock, "laptop");
  laptop.store.setCursor("chat:state", "v1");
  await Leadership.seed(coordinator, laptop.store, "laptop");
  one(await laptop.leadership.tick());
  laptop.store.setCursor("chat:state", "v2");
  laptop.store.setCursor("train:o/r:last", "t");

  const mini = runner(coordinator, clock, "mini", true);
  mini.store.setCursor("chat:state", "stale, from when the mini was a builder");
  assert.equal(one(await mini.leadership.tick()), null);
  assert.equal(mini.leadership.leading, false);

  let busy = true;
  laptop.leadership.idle = () => !busy;
  clock.now += 20_000;
  assert.equal(one(await laptop.leadership.tick()), null, "mid-duty: it keeps the lead");
  assert.equal(laptop.leadership.leading, true);
  busy = false;
  clock.now += 20_000;
  assert.deepEqual(one(await laptop.leadership.tick()), { kind: "yielded", lane: "main", to: "mini" });
  assert.equal(laptop.leadership.leading, false);

  const gained = one(await mini.leadership.tick());
  assert.deepEqual(gained, { kind: "gained", lane: "main", epoch: 2, from: "laptop" });
  assert.equal(mini.store.cursor("chat:state"), "v2", "the laptop's last writes arrived");
  assert.equal(mini.store.cursor("train:o/r:last"), "t");

  assert.equal(one(await laptop.leadership.tick()), null, "the laptop stays a builder while the mini is up");
  assert.equal(laptop.leadership.leading, false);
});

test("when the leader's Mac goes quiet the other takes over after the lease, with what it last sent", async () => {
  const clock = { now: Date.UTC(2026, 10, 28) };
  const coordinator = new FakeCoordinator(clock);
  const mini = runner(coordinator, clock, "mini", true);
  mini.store.setCursor("content:o/site:last", "a");
  await Leadership.seed(coordinator, mini.store, "mini");
  one(await mini.leadership.tick());
  mini.store.setCursor("content:o/site:last", "b");
  await mini.leadership.pushChanges();

  const laptop = runner(coordinator, clock, "laptop");
  assert.equal(one(await laptop.leadership.tick()), null);
  // The mini is switched off: no more renewals.
  clock.now += LEASE_MS + 1;
  const gained = one(await laptop.leadership.tick());
  assert.equal(gained?.kind, "gained");
  assert.equal(laptop.store.cursor("content:o/site:last"), "b");

  // The mini comes back: it asks for the lead and gets it once the laptop is idle.
  assert.equal((one(await mini.leadership.tick()))?.kind, "lost", "it learns it lost the lead");
  laptop.store.setCursor("content:o/site:last", "c");
  assert.equal((one(await laptop.leadership.tick()))?.kind, "yielded");
  assert.equal((one(await mini.leadership.tick()))?.kind, "gained");
  assert.equal(mini.store.cursor("content:o/site:last"), "c");
});

test("a leader that can't reach the watchdog stops before anyone else could take over, and its stale writes are refused", async () => {
  const clock = { now: Date.UTC(2026, 10, 28) };
  const coordinator = new FakeCoordinator(clock);
  const laptop = runner(coordinator, clock, "laptop");
  laptop.store.setCursor("x", "1");
  await Leadership.seed(coordinator, laptop.store, "laptop");
  one(await laptop.leadership.tick());

  coordinator.offline = true;
  clock.now += 40_000;
  assert.equal(one(await laptop.leadership.tick()), null, "still well inside its lease");
  clock.now += 30_000;
  const lost = one(await laptop.leadership.tick());
  assert.equal(lost?.kind, "lost");
  assert.ok(clock.now < coordinator.lease!.until, "stopped while its lease still held, so nobody overlapped it");

  coordinator.offline = false;
  clock.now += LEASE_MS;
  const mini = runner(coordinator, clock, "mini", true);
  assert.equal((one(await mini.leadership.tick()))?.kind, "gained");
  laptop.store.setCursor("x", "late");
  assert.equal(await laptop.leadership.pushChanges(), false, "not leading: nothing sent");
  assert.equal(coordinator.rows.get("cursors:x")?.value, "1");
});

test("stepping down hands the lead on at once", async () => {
  const clock = { now: Date.UTC(2026, 10, 28) };
  const coordinator = new FakeCoordinator(clock);
  const laptop = runner(coordinator, clock, "laptop");
  laptop.store.setCursor("x", "1");
  await Leadership.seed(coordinator, laptop.store, "laptop");
  one(await laptop.leadership.tick());
  laptop.store.setCursor("x", "2");
  await laptop.leadership.stepDown();
  assert.equal(laptop.leadership.leading, false);
  const builder = runner(coordinator, clock, "builder");
  assert.equal((one(await builder.leadership.tick()))?.kind, "gained");
  assert.equal(builder.store.cursor("x"), "2");
});

test("the coordinator lives at the heartbeat's address", async () => {
  const calls: string[] = [];
  const fake = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method} ${url} ${init?.body ?? ""}`);
    return new Response(JSON.stringify({ ok: false, version: 4, reason: "not the leader" }), { status: 409 });
  }) as typeof fetch;
  const coordinator = httpCoordinator("https://isobot-watchdog.example.workers.dev/ping/s3cret", fake);
  assert.deepEqual(await coordinator.push("mini", { main: 2 }, []), { ok: false, version: 4, reason: "not the leader" });
  await coordinator.pull(7);
  await coordinator.pull(8, "mini");
  await coordinator.claim("mini", true, "cloud");
  assert.deepEqual(calls, [
    'POST https://isobot-watchdog.example.workers.dev/shared/s3cret {"runnerId":"mini","epochs":{"main":2},"epoch":2,"rows":[],"seed":false}',
    "GET https://isobot-watchdog.example.workers.dev/shared/s3cret?since=7 ",
    "GET https://isobot-watchdog.example.workers.dev/shared/s3cret?since=8&exclude=mini ",
    'POST https://isobot-watchdog.example.workers.dev/lease/s3cret {"runnerId":"mini","preferred":true,"lane":"cloud"}',
  ]);
  assert.throws(() => httpCoordinator("https://example.com/hook"), /ping/);
});

test("a paused leader hands the lead on once idle, and doesn't ask for it while paused", async () => {
  const clock = { now: Date.UTC(2026, 10, 28) };
  const coordinator = new FakeCoordinator(clock);
  const laptop = runner(coordinator, clock, "laptop");
  laptop.store.setCursor("x", "1");
  await Leadership.seed(coordinator, laptop.store, "laptop");
  one(await laptop.leadership.tick());

  let paused = true;
  let busy = true;
  laptop.leadership.standby = () => paused;
  laptop.leadership.idle = () => !busy;
  laptop.store.setCursor("x", "2");
  assert.equal(one(await laptop.leadership.tick()), null, "a triage pass is running: it keeps the lead for now");
  assert.equal(laptop.leadership.leading, true);
  busy = false;
  assert.deepEqual(one(await laptop.leadership.tick()), { kind: "yielded", lane: "main", to: null });
  assert.equal(coordinator.rows.get("cursors:x")?.value, "2", "everything sent before letting go");

  const mini = runner(coordinator, clock, "mini");
  assert.equal((one(await mini.leadership.tick()))?.kind, "gained");
  clock.now += LEASE_MS * 2;
  assert.equal(one(await laptop.leadership.tick()), null);
  assert.equal(laptop.leadership.leading, false, "still paused: it never took the expired lease");
  paused = false;
  assert.equal((one(await laptop.leadership.tick()))?.kind, "gained", "resumed: it leads again when nobody else does");
});

test("two lanes: the control container leads cloud, a Mac leads main and covers cloud while the container is away", async () => {
  const clock = { now: Date.UTC(2026, 11, 4) };
  const coordinator = new FakeCoordinator(clock);
  const macLanes: LaneOptions[] = [{ lane: "main", preferred: true }, { lane: "cloud", preferred: false }];
  const mini = runner(coordinator, clock, "mini", false, macLanes);
  mini.store.setCursor("triage:github", "1");
  mini.store.setCursor("outcomes:last", "a");
  await Leadership.seed(coordinator, mini.store, "mini");

  // No control container yet: the Mac leads both lanes, as before lanes.
  const first = await mini.leadership.tick();
  assert.deepEqual(first.map(c => `${c.kind}:${c.lane}`), ["gained:main", "gained:cloud"]);
  assert.equal(mini.leadership.leads("main") && mini.leadership.leads("cloud"), true);
  mini.store.setCursor("outcomes:last", "b");
  await mini.leadership.pushChanges();

  // The control container comes up: preferred on cloud only. It waits for the Mac to be between duties.
  const control = runner(coordinator, clock, "control", false, [{ lane: "cloud", preferred: true }]);
  assert.deepEqual(await control.leadership.tick(), []);
  clock.now += 20_000;
  const handed = await mini.leadership.tick();
  assert.deepEqual(handed.map(c => `${c.kind}:${c.lane}:${"to" in c ? c.to : ""}`), ["yielded:cloud:control"]);
  assert.equal(mini.leadership.leads("main"), true, "it keeps main");
  assert.equal(mini.leadership.leads("cloud"), false);
  const took = await control.leadership.tick();
  assert.deepEqual(took.map(c => `${c.kind}:${c.lane}`), ["gained:cloud"]);
  assert.equal(control.store.cursor("outcomes:last"), "b", "it starts where the Mac stopped");
  assert.equal(control.leadership.leads("main"), false, "it never asks for main");

  // Both write their own lane's cursors; each reads the other's on its next tick, and neither overwrites the other.
  control.store.setCursor("outcomes:last", "c");
  mini.store.setCursor("triage:github", "2");
  clock.now += 20_000;
  await control.leadership.tick();
  await mini.leadership.tick();
  await control.leadership.tick();
  assert.equal(mini.store.cursor("outcomes:last"), "c", "the Mac keeps up with the cloud lane");
  assert.equal(control.store.cursor("triage:github"), "2", "and the container with main");
  assert.equal(coordinator.rows.get("cursors:triage:github")?.value, "2");
  assert.equal(coordinator.rows.get("cursors:outcomes:last")?.value, "c");

  // A write the Mac makes to the lane it no longer holds (a duty still finishing when it handed over) loses to
  // the holder's on the next catch-up read.
  mini.store.setCursor("outcomes:last", "stale, from the Mac");
  control.store.setCursor("outcomes:last", "d");
  clock.now += 20_000;
  await control.leadership.tick();
  await mini.leadership.tick();
  assert.equal(mini.store.cursor("outcomes:last"), "d");
  assert.equal(coordinator.rows.get("cursors:outcomes:last")?.value, "d");

  // The container goes away: after the lease the Mac takes cloud back, with the container's last writes.
  clock.now += LEASE_MS + 1;
  const back = await mini.leadership.tick();
  // Its own main lease ran out over the same gap, so it takes main again too, under a new epoch.
  assert.deepEqual(back.map(c => `${c.kind}:${c.lane}`), ["gained:main", "gained:cloud"]);
  assert.equal(mini.store.cursor("outcomes:last"), "d", "a takeover takes the shared copy, as before lanes");
});

test("a push is refused once the runner holds none of the lanes it names", async () => {
  const clock = { now: Date.UTC(2026, 11, 4) };
  const coordinator = new FakeCoordinator(clock);
  const control = runner(coordinator, clock, "control", false, [{ lane: "cloud", preferred: true }]);
  control.store.setCursor("x", "1");
  await Leadership.seed(coordinator, control.store, "control");
  await control.leadership.tick();
  assert.equal(control.leadership.leads("cloud"), true);
  coordinator.offline = true;
  clock.now += LEASE_MS;
  await control.leadership.tick();
  assert.equal(control.leadership.leads("cloud"), false);
  coordinator.offline = false;
  control.store.setCursor("x", "late");
  assert.equal(await control.leadership.pushChanges(), false);
  assert.equal(coordinator.rows.get("cursors:x")?.value, "1");
});

test("no catch-up reads against a watchdog from before lanes (it would echo this runner's own writes)", async () => {
  const clock = { now: Date.UTC(2026, 11, 4) };
  const coordinator = new FakeCoordinator(clock);
  const claim = coordinator.claim.bind(coordinator);
  coordinator.claim = async (...args) => { const { lane: _lane, ...reply } = await claim(...args); return reply; };
  let pulls = 0;
  const pull = coordinator.pull.bind(coordinator);
  coordinator.pull = async (...args) => { pulls++; return pull(...args); };
  const mini = runner(coordinator, clock, "mini", false, [{ lane: "main", preferred: true }, { lane: "cloud", preferred: false }]);
  mini.store.setCursor("x", "1");
  await Leadership.seed(coordinator, mini.store, "mini");
  coordinator.leases.cloud = { holder: "someone", epoch: 1, until: clock.now + LEASE_MS * 10, preferred: false, yieldTo: null, yieldAt: 0 };
  await mini.leadership.tick();
  const afterGain = pulls;
  clock.now += 20_000;
  await mini.leadership.tick();
  assert.equal(pulls, afterGain, "only the takeover's read");
});
