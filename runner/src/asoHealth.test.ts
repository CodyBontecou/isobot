import assert from "node:assert/strict";
import { test } from "node:test";
import { nextTrackerState, trackerLine, trackerProblems, type TrackerHealth } from "./asoHealth.js";

const NOW = new Date("2026-12-21T12:00:00Z");
const watched = [{ id: "6761960794", store: "appstore" as const }, { id: "com.bontecou.whereday", store: "play" as const }];

/** The tracker as it was on Dec 21 2026: App Store blocked since Dec 14, Play fine. */
function blocked(): TrackerHealth {
  return {
    at: NOW.toISOString(),
    stores: {
      appstore: { pausedUntil: "2026-12-21T13:00:00Z", blockStreak: 3, lastSuccessAt: "2026-12-14T23:10:00Z",
        lastFailure: { at: "2026-12-21T11:00:00Z", error: "The App Store is rate-limiting this computer. Try again in a few minutes." },
        last24h: { ok: 0, failed: 384, skipped: 178071 } },
      play: { pausedUntil: null, blockStreak: 0, lastSuccessAt: "2026-12-21T11:40:00Z", lastFailure: null, last24h: { ok: 798, failed: 0, skipped: 0 } },
    },
    apps: [
      { id: "6761960794", name: "Whereday", store: "appstore", autoCheck: "daily", lastCheckDoneAt: "2026-12-14T23:30:00Z",
        lastCheckFailed: { at: "2026-12-21T11:00:00Z", error: "The App Store is rate-limiting this computer." } },
      { id: "com.bontecou.whereday", name: "Whereday", store: "play", autoCheck: "daily", lastCheckDoneAt: "2026-12-21T09:00:00Z", lastCheckFailed: null },
      { id: "6826421489", name: "Not followed", store: "appstore", autoCheck: "daily", lastCheckDoneAt: null, lastCheckFailed: null },
    ],
    databaseBytes: 1.4 * 1024 ** 3,
    warnings: [],
  };
}

/** All well as of `at`: searches an hour ago, checks this morning. */
function healthy(at = NOW): TrackerHealth {
  const h = blocked();
  const ago = (hours: number) => new Date(at.getTime() - hours * 3_600_000).toISOString();
  h.stores.appstore = { pausedUntil: null, blockStreak: 0, lastSuccessAt: ago(1), lastFailure: null, last24h: { ok: 1500, failed: 3, skipped: 0 } };
  h.stores.play = { ...h.stores.play!, lastSuccessAt: ago(0.5) };
  h.apps[0] = { ...h.apps[0], lastCheckDoneAt: ago(4), lastCheckFailed: null };
  h.apps[1] = { ...h.apps[1], lastCheckDoneAt: ago(3) };
  return h;
}

test("a blocked store and an app with no finished check are problems; a healthy store, an unfollowed app and a 1.4 GB database aren't", () => {
  const problems = trackerProblems(blocked(), NOW, watched);
  assert.deepEqual(problems.map(p => p.key), ["store:appstore", "app:6761960794"]);
  assert.match(problems[0].text, /App Store searches haven't gone through since 2026-12-14 23:10 UTC \(last 24 h: 0 ok, 384 failed, 178,071 skipped\)/);
  assert.match(problems[0].text, /paused until 2026-12-21 13:00 UTC after 3 blocks in a row · last error: The App Store is rate-limiting/);
  assert.match(problems[1].text, /^Whereday: no daily rank check has finished since 2026-12-14 23:30 UTC · last failure/);
  assert.deepEqual(trackerProblems(healthy(), NOW, watched), []);
});

test("most searches refused is a problem even with a recent success; a big database is one too", () => {
  const h = healthy();
  h.stores.appstore!.last24h = { ok: 20, failed: 384, skipped: 0 };
  h.databaseBytes = 4 * 1024 ** 3;
  assert.deepEqual(trackerProblems(h, NOW, watched).map(p => [p.key, p.text.slice(0, 40)]), [
    ["store:appstore", "Most App Store searches are refused (las"],
    ["db", "The tracker's database is 4.0 GB"],
  ]);
});

test("the owner hears once when it breaks, again daily, once when it changes, and once when it clears", () => {
  let r = nextTrackerState(null, { health: blocked() }, NOW, watched);
  assert.match(r.post!, /^⚠️ \*\*ASO Tracker\*\*: ranks aren't being measured[\s\S]*• App Store searches[\s\S]*• Whereday: no daily/);
  r = nextTrackerState(r.state, { health: blocked() }, new Date(NOW.getTime() + 3_600_000), watched);
  assert.equal(r.post, null, "an hour later, same problems: quiet");
  r = nextTrackerState(r.state, { health: blocked() }, new Date(NOW.getTime() + 24 * 3_600_000), watched);
  assert.ok(r.post, "a day later: reminded");
  const changed = blocked();
  changed.apps[0].lastCheckDoneAt = new Date(NOW.getTime() + 24 * 3_600_000).toISOString();
  r = nextTrackerState(r.state, { health: changed }, new Date(NOW.getTime() + 25 * 3_600_000), watched);
  assert.ok(r.post, "the set of problems changed: posted");
  const later = new Date(NOW.getTime() + 26 * 3_600_000);
  r = nextTrackerState(r.state, { health: healthy(later) }, later, watched);
  assert.match(r.post!, /^✅ \*\*ASO Tracker\*\* is measuring again \(App Store: last search 2026-12-22 13:00 UTC · Google Play: last search 2026-12-22 13:30 UTC\)\.$/);
  assert.equal(r.state.alerted, null);
  const after = new Date(NOW.getTime() + 27 * 3_600_000);
  r = nextTrackerState(r.state, { health: healthy(after) }, after, watched);
  assert.equal(r.post, null);
});

test("a tracker that doesn't answer is a problem from the second hour, and keeps the problems it last had", () => {
  let r = nextTrackerState(null, { error: "ASO request timed out" }, NOW, watched);
  assert.equal(r.post, null, "one miss is a restart or a busy tracker");
  assert.equal(r.state.failures, 1);
  r = nextTrackerState(r.state, { error: "ASO request timed out" }, new Date(NOW.getTime() + 3_600_000), watched);
  assert.match(r.post!, /hasn't answered a health read 2 hours in a row: ASO request timed out/);
  const back = new Date(NOW.getTime() + 2 * 3_600_000);
  r = nextTrackerState(r.state, { health: healthy(back) }, back, watched);
  assert.equal(r.state.failures, 0);
  assert.match(r.post!, /measuring again/);

  const broken = nextTrackerState(null, { health: blocked() }, NOW, watched).state;
  const silent = nextTrackerState(broken, { error: "down" }, new Date(NOW.getTime() + 3_600_000), watched);
  assert.deepEqual(silent.state.problems.map(p => p.key), ["store:appstore", "app:6761960794"], "not cleared by silence");
  assert.equal(silent.post, null);
});

test("the board line says OK with the day's searches, or names the problems", () => {
  assert.equal(trackerLine(null), "tracker: not checked yet");
  assert.equal(trackerLine(nextTrackerState(null, { health: healthy() }, NOW, watched).state), "tracker OK (App Store: 1,500 searches in 24 h)");
  assert.equal(trackerLine(nextTrackerState(null, { health: blocked() }, NOW, watched).state),
    "tracker ⚠️ App Store searches haven't gone through since 2026-12-14 23:10 UTC; Whereday: no daily rank check has finished since 2026-12-14 23:30 UTC · last failure 2026-12-21 11:00 UTC: The App Store is rate-limiting this computer.");
});
