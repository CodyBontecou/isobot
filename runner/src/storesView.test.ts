import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardMetrics, MetricsApp } from "./metrics.js";
import { addDays, applyKey, change, money, parseKeys, shortName, sparkline, storesLines, storesSnapshot, visibleWidth, windowOf } from "./storesView.js";

const point = (total: number, downloads = 0) => ({
  downloads, lifetime: 0, subscriptions: 0, trials: 0, refunds: 0,
  proceeds: { lifetime: 0, subscriptions: total, paidDownloads: 0, other: 0 }, total,
});

function days(end: string, n: number, f: (i: number) => number): string[] {
  return Array.from({ length: n }, (_, i) => addDays(end, -(n - 1 - i))).map((d, i) => (f(i), d));
}

function apple(id: string, repo: string, name: string, end: string, n: number, perDay: number): MetricsApp {
  return {
    repo, store: "appstore", id, name, funnel: days(end, n, () => 0).map(day => ({ day, v: { pageViews: 10, firstDownloads: 2, sessions: 5 } })),
    storefront: "us", ranks: [], phrases: [], compare: { d7: null, d28: null, latest: null }, changes: [],
    sales: {
      through: end,
      days: days(end, n, () => 0).map(day => ({ day, ...point(perDay, 1) })),
      months: [{ month: end.slice(0, 7), partial: true, ...point(100) }, { month: "2026-11", partial: false, ...point(300) }],
      years: [],
      subs: [{ day: end, paid: 4, trials: 2, retry: 1, monthly: 12.5 }],
      plans: [{ name: "Yearly", period: "1 Year", paid: 4, trial: 2, offer: 0, retry: 1, grace: 0, monthly: 12.5 }],
      events: [],
      recentEvents: null,
    },
  } as MetricsApp;
}

function play(id: string, repo: string, name: string, end: string, n: number, perDay: number): MetricsApp {
  return {
    repo, store: "play", id, name, funnel: days(end, n, () => 0).map(day => ({ day, v: { userInstalls: 3, activeDevices: 40 } })),
    storefront: "us", ranks: [], phrases: [], compare: { d7: null, d28: null, latest: null }, changes: [],
    playSales: {
      through: end, subsThrough: end,
      days: days(end, n, () => 0).map(day => ({ day, orders: 1, newOrders: 1, lifetime: 0, subscriptions: 1, refunds: 0, proceeds: perDay, subscriptionProceeds: perDay })),
      months: [{ month: "2026-11", partial: false, orders: 1, newOrders: 1, lifetime: 0, subscriptions: 1, refunds: 0, proceeds: 50, subscriptionProceeds: 50 }],
      subs: [{ day: end, active: 5, new: 0, cancelled: 0 }],
      products: [{ id: "yearly", active: 5 }],
      approx: false, salesUpdatedAt: null,
    },
  } as MetricsApp;
}

const metrics = (apps: MetricsApp[]): BoardMetrics => ({ at: "2026-12-08T12:00:00.000Z", apps, sites: [], credits: { days: [], balance: null } });

test("windowOf sums the period and the one before, and leaves out a comparison the data doesn't reach", () => {
  const rows = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"].map((day, i) => ({ day, v: i + 1 }));
  assert.deepEqual(windowOf(rows, "2026-12-04", 2, r => r.v), { now: 7, prev: 3 });
  assert.deepEqual(windowOf(rows, "2026-12-04", 2, r => r.v, "2026-12-02"), { now: 7, prev: null });
  assert.deepEqual(windowOf(rows, null, 2, r => r.v), { now: 0, prev: null });
});

test("change, money and sparkline", () => {
  assert.equal(change({ now: 120, prev: 100 }), "+20%");
  assert.equal(change({ now: 50, prev: 100 }), "-50%");
  assert.equal(change({ now: 5, prev: 0 }), "new");
  assert.equal(change({ now: 0, prev: 0 }), "");
  assert.equal(change({ now: 5, prev: null }), "");
  assert.equal(money(1234.5), "$1,235");
  assert.equal(money(150.4), "$150");
  assert.equal(money(9.5), "$9.50");
  assert.equal(sparkline([0, 1, 2]), " ▅█");
});

test("storesSnapshot groups an app's two stores and sums both", () => {
  const snap = storesSnapshot(metrics([
    apple("1", "o/health", "Health.md: Export", "2026-12-07", 120, 10),
    play("com.health", "o/health", "Health.md", "2026-12-06", 120, 2),
    apple("2", "o/vox", "Vox.md", "2026-12-07", 120, 1),
  ]));
  assert.deepEqual(snap.apps.map(a => [a.name, a.rows.map(r => r.store)]), [["Health.md", ["appstore", "play"]], ["Vox.md", ["appstore"]]]);
  assert.equal(snap.apple, "2026-12-07");
  assert.equal(snap.play, "2026-12-06");
  // Each store's window ends on its own newest day: 7 × 10 + 7 × 2 + 7 × 1.
  assert.deepEqual(snap.totals.proceeds[7], { now: 91, prev: 91 });
  // 120 days don't reach back over the 90 before the last 90.
  assert.equal(snap.totals.proceeds[90].prev, null);
  assert.equal(snap.totals.mrr, 25);
  assert.equal(snap.totals.paid, 8);
  assert.equal(snap.totals.playActive, 5);
  assert.deepEqual(snap.totals.lastDay, { day: "2026-12-07", total: 11 });
  // December 1–7 against November 1–7, both stores.
  assert.deepEqual(snap.totals.month, { label: "2026-12", now: 7 * 11 + 6 * 2, prev: 7 * 13, days: 7 });
  assert.deepEqual(snap.months.find(m => m.month === "2026-11"), { month: "2026-11", apple: 600, play: 50, partial: false });
  assert.equal(snap.daily.length, 90);
  assert.deepEqual(snap.daily.at(-1), { day: "2026-12-07", apple: 11, play: 0 });
});

test("storesLines renders every section and stays plain without color", () => {
  const snap = storesSnapshot(metrics([apple("1", "o/health", "Health.md", "2026-12-07", 60, 10), play("com.health", "o/health", "Health.md", "2026-12-07", 60, 2)]));
  const { lines, starts } = storesLines(snap, { width: 120, period: 30, color: false, now: new Date("2026-12-08T12:00:00Z") });
  assert.deepEqual(starts.map(i => lines[i].split(/\s{2}/)[0]), ["MONEY", "BY APP", "DOWNLOADS", "SUBSCRIPTIONS", "MONTHS"]);
  assert.ok(lines.every(l => !l.includes("\x1b")));
  assert.ok(lines.some(l => /^\s+Total\s+\$360\s+0%/.test(l)), lines.join("\n"));
  assert.ok(lines.some(l => l.includes("Yearly") && l.includes("4 paid, 2 trial") && l.includes("1 billing retry")));
  assert.equal(visibleWidth("\x1b[1mab\x1b[0m"), 2);
});

test("shortName drops a store title's tagline, whatever separates it", () => {
  for (const title of ["Health.md", "Health.md: Export", "Health.md — Health Data Export", "Health.md – Export", "Health.md - Export", "Health.md | Export"]) {
    assert.equal(shortName(title), "Health.md");
  }
  assert.equal(shortName("Check-in"), "Check-in");
});

test("a long app name is cut to its column, so its row lines up with the others", () => {
  const snap = storesSnapshot(metrics([apple("1", "o/long", "A Very Long App Name", "2026-12-07", 60, 10), apple("2", "o/vox", "Vox.md", "2026-12-07", 60, 10)]));
  const { lines } = storesLines(snap, { width: 120, period: 30, color: false, now: new Date("2026-12-08T12:00:00Z") });
  const long = lines.filter(l => l.startsWith("  A Very Long…  iOS"));
  const vox = lines.filter(l => /^  Vox\.md\s+iOS\s+\S*\d/.test(l));
  assert.equal(long.length, 2, lines.join("\n"));
  assert.deepEqual(long.map(l => l.slice(16)), vox.map(l => l.slice(16)));
});

test("keys scroll, jump to sections and cycle the period", () => {
  assert.deepEqual(parseKeys("jk\x1b[B\tpq3"), ["down", "up", "down", "next", "period", "quit", "section2"]);
  const layout = { lines: 100, page: 20, starts: [0, 10, 40, 70] };
  let state = { top: 0, period: 30 as const } as { top: number; period: 7 | 30 | 90 };
  state = applyKey(state, "next", layout).state;
  assert.equal(state.top, 10);
  state = applyKey(state, "end", layout).state;
  assert.equal(state.top, 80);
  state = applyKey(state, "section1", layout).state;
  assert.equal(state.top, 10);
  state = applyKey(state, "period", layout).state;
  assert.equal(state.period, 90);
  assert.equal(applyKey(state, "period", layout).state.period, 7);
  assert.equal(applyKey(state, "quit", layout).effect, "quit");
});
