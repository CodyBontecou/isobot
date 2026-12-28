import type { BoardMetrics, MetricsApp } from "./metrics.js";

/**
 * `runner stores`: the App Store and Google Play numbers isobot already keeps (metrics.ts, the board's Growth view),
 * summed into one money-first view for a Rex tab ("isobot: Store Numbers" in runner/rex/isobot.lua).
 *
 * Nothing here calls a store: the runner's hourly reads (analytics.ts, sales.ts, playAnalytics.ts) fill runner.sqlite,
 * and this only reads what they stored. All money is USD proceeds after the stores' cut: Apple's Sales and Trends
 * reports converted at ECB rates, Play's sales report estimated as price before tax × 0.85 (playAnalytics.ts).
 *
 * Each store's windows end on its own newest report day (Apple is usually a day ahead of Play), so a "7 days" total is
 * each store's last 7 reported days. The header names those days.
 *
 * Pure: storesSnapshot and storesLines are tested; runStoresTui wires them to the terminal.
 */

export const PERIODS = [7, 30, 90] as const;
export type Period = (typeof PERIODS)[number];

/** `prev` is null when the stored days don't reach back over the whole earlier window. */
export interface Window { now: number; prev: number | null }

export interface StoreRow {
  store: "appstore" | "play";
  id: string;
  /** The newest day with a sales report. */
  through: string | null;
  proceeds: Record<Period, Window>;
  /** First-time downloads (Apple's sales reports) or new installs (Play's installs report, which lags days). */
  downloads: Record<Period, Window>;
  /** The newest day `downloads` covers. */
  downloadsThrough: string | null;
  /** Apple: paid, in trial, in billing retry; Play: active (paid and trial together). */
  subs: { paid: number; trials: number; retry: number; at: string | null } | null;
  /** Apple's monthly proceeds of the active paid subscriptions (its subscription summary report). */
  mrr: number | null;
  plans: { name: string; period: string; paid: number; trial: number; retry: number; monthly: number }[];
  /** Funnel sums over each period (Apple's analytics, Play's store performance and installs reports). */
  funnel: Record<Period, Record<string, number>>;
  /** Apple's subscription events over the last 28 days. */
  events: { from: string; to: string; trialStarts: number; converted: number; trialCancels: number; paidCancels: number; renewals: number; newPaid: number; refunds: number } | null;
  /** Daily proceeds, oldest first. */
  daily: { day: string; proceeds: number; downloads: number }[];
}

export interface AppGroup { name: string; repo: string; rows: StoreRow[] }

export interface StoresSnapshot {
  at: string;
  checks: BoardMetrics["checks"] | null;
  apple: string | null;
  play: string | null;
  apps: AppGroup[];
  /** Calendar days, apple + play proceeds, the last 90. */
  daily: { day: string; apple: number; play: number }[];
  months: { month: string; apple: number; play: number; partial: boolean }[];
  totals: {
    proceeds: Record<Period, Window>;
    downloads: Record<Period, Window>;
    /** The newest Apple day, and that day's proceeds across both stores. */
    lastDay: { day: string; total: number } | null;
    /** This month so far, against the same days of last month. */
    month: { label: string; now: number; prev: number; days: number } | null;
    year: { label: string; total: number } | null;
    mrr: number;
    paid: number;
    trials: number;
    playActive: number;
  };
}

const round = (n: number) => Math.round(n * 100) / 100;
/** The app's own name, without the store title's tagline: "Health.md: Export", "Health.md — Health Data Export". */
export const shortName = (name: string) => name.split(/:|\s[-–—|·]\s/)[0].trim() || name.trim();

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Sums `value` over the `period` days ending on `end`, and the `period` days before those. `first` is the first day the
 * rows cover (the board keeps METRICS_DAYS); an earlier window starting before it has no `prev`.
 */
export function windowOf<T extends { day: string }>(rows: T[], end: string | null, period: number, value: (r: T) => number, first: string | null = null): Window {
  if (!end) return { now: 0, prev: null };
  const from = addDays(end, -(period - 1));
  const prevFrom = addDays(from, -period);
  let now = 0;
  let prev = 0;
  for (const r of rows) {
    if (r.day >= from && r.day <= end) now += value(r);
    else if (r.day >= prevFrom && r.day < from) prev += value(r);
  }
  return { now: round(now), prev: first && prevFrom < first ? null : round(prev) };
}

const windows = <T extends { day: string }>(rows: T[], end: string | null, value: (r: T) => number, first: string | null) =>
  Object.fromEntries(PERIODS.map(p => [p, windowOf(rows, end, p, value, first)])) as Record<Period, Window>;

function funnelSums(app: MetricsApp): Record<Period, Record<string, number>> {
  const end = app.funnel.at(-1)?.day ?? null;
  const out = {} as Record<Period, Record<string, number>>;
  for (const p of PERIODS) {
    const sums: Record<string, number> = {};
    if (end) {
      const from = addDays(end, -(p - 1));
      for (const d of app.funnel) {
        if (d.day < from) continue;
        for (const [k, v] of Object.entries(d.v)) {
          // Levels, not flows: the newest reading, not a sum.
          if (k === "activeDevices" || k === "ratingTotal") sums[k] = v;
          else if (k !== "ratingDaily") sums[k] = round((sums[k] ?? 0) + v);
        }
      }
    }
    out[p] = sums;
  }
  return out;
}

function appleRow(app: MetricsApp, first: string): StoreRow {
  const s = app.sales;
  const days = (s?.days ?? []).map(d => ({ day: d.day, proceeds: d.total, downloads: d.downloads }));
  const sub = s?.subs.at(-1);
  const ev = s?.recentEvents ?? null;
  return {
    store: "appstore", id: app.id, through: s?.through ?? null,
    proceeds: windows(days, s?.through ?? null, d => d.proceeds, first),
    downloads: windows(days, s?.through ?? null, d => d.downloads, first),
    downloadsThrough: s?.through ?? null,
    subs: sub ? { paid: sub.paid, trials: sub.trials, retry: sub.retry, at: sub.day } : null,
    mrr: sub ? round(sub.monthly) : null,
    plans: (s?.plans ?? []).map(p => ({ name: p.name, period: p.period, paid: p.paid, trial: p.trial, retry: p.retry + p.grace, monthly: round(p.monthly) })),
    funnel: funnelSums(app),
    events: ev ? { from: ev.from, to: ev.to, trialStarts: ev.trialStarts, converted: ev.converted, trialCancels: ev.trialCancels, paidCancels: ev.paidCancels, renewals: ev.renewals, newPaid: ev.newPaid, refunds: ev.refunds } : null,
    daily: days,
  };
}

function playRow(app: MetricsApp, first: string): StoreRow {
  const s = app.playSales;
  const sold = (s?.days ?? []).map(d => ({ day: d.day, proceeds: d.proceeds }));
  const installs = app.funnel.filter(d => d.v.userInstalls !== undefined).map(d => ({ day: d.day, n: d.v.userInstalls }));
  const installsThrough = installs.at(-1)?.day ?? null;
  const byDay = new Map<string, { day: string; proceeds: number; downloads: number }>();
  for (const d of sold) byDay.set(d.day, { day: d.day, proceeds: d.proceeds, downloads: 0 });
  for (const d of installs) byDay.set(d.day, { day: d.day, proceeds: byDay.get(d.day)?.proceeds ?? 0, downloads: d.n });
  const sub = s?.subs.at(-1);
  return {
    store: "play", id: app.id, through: s?.through ?? null,
    proceeds: windows(sold, s?.through ?? null, d => d.proceeds, first),
    downloads: windows(installs, installsThrough, d => d.n, first),
    downloadsThrough: installsThrough,
    subs: sub ? { paid: sub.active, trials: 0, retry: 0, at: sub.day } : null,
    mrr: null,
    plans: (s?.products ?? []).map(p => ({ name: p.id, period: "", paid: p.active, trial: 0, retry: 0, monthly: 0 })),
    funnel: funnelSums(app),
    events: null,
    daily: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
  };
}

const sumWindows = (rows: Record<Period, Window>[]) =>
  Object.fromEntries(PERIODS.map(p => [p, {
    now: round(rows.reduce((a, r) => a + r[p].now, 0)),
    prev: rows.some(r => r[p].prev === null) ? null : round(rows.reduce((a, r) => a + (r[p].prev ?? 0), 0)),
  }])) as Record<Period, Window>;

export function storesSnapshot(m: BoardMetrics): StoresSnapshot {
  // The board's series start METRICS_DAYS back (metrics.ts); the first daily row of any app tells where.
  const first = m.apps.flatMap(a => [a.sales?.days[0]?.day, a.funnel[0]?.day]).filter((d): d is string => Boolean(d)).sort()[0] ?? m.at.slice(0, 10);
  const groups = new Map<string, AppGroup>();
  for (const app of m.apps) {
    const key = app.repo.toLowerCase();
    const group = groups.get(key) ?? { name: shortName(app.name), repo: app.repo, rows: [] };
    group.rows.push(app.store === "appstore" ? appleRow(app, first) : playRow(app, first));
    groups.set(key, group);
  }
  const rows = [...groups.values()].flatMap(g => g.rows);
  const latest = (store: StoreRow["store"]) => rows.filter(r => r.store === store && r.through).map(r => r.through!).sort().at(-1) ?? null;
  const apple = latest("appstore");
  const play = latest("play");
  const total = (r: StoreRow) => r.proceeds[30].now;
  const apps = [...groups.values()]
    .map(g => ({ ...g, rows: g.rows.sort((a, b) => a.store.localeCompare(b.store)) }))
    .sort((a, b) => b.rows.reduce((s, r) => s + total(r), 0) - a.rows.reduce((s, r) => s + total(r), 0));

  // Calendar days across both stores.
  const end = [apple, play].filter(Boolean).sort().at(-1) ?? null;
  const daily: StoresSnapshot["daily"] = [];
  if (end) {
    const sums = new Map<string, { apple: number; play: number }>();
    for (const r of rows) {
      for (const d of r.daily) {
        const s = sums.get(d.day) ?? { apple: 0, play: 0 };
        s[r.store === "appstore" ? "apple" : "play"] += d.proceeds;
        sums.set(d.day, s);
      }
    }
    for (let i = 89; i >= 0; i--) {
      const day = addDays(end, -i);
      const s = sums.get(day) ?? { apple: 0, play: 0 };
      daily.push({ day, apple: round(s.apple), play: round(s.play) });
    }
  }

  const months = new Map<string, { month: string; apple: number; play: number; partial: boolean }>();
  for (const app of m.apps) {
    for (const mo of app.sales?.months ?? []) {
      const e = months.get(mo.month) ?? { month: mo.month, apple: 0, play: 0, partial: false };
      e.apple = round(e.apple + mo.total);
      e.partial ||= mo.partial;
      months.set(mo.month, e);
    }
    for (const mo of app.playSales?.months ?? []) {
      const e = months.get(mo.month) ?? { month: mo.month, apple: 0, play: 0, partial: false };
      e.play = round(e.play + mo.proceeds);
      e.partial ||= mo.partial;
      months.set(mo.month, e);
    }
  }
  const monthList = [...months.values()].sort((a, b) => a.month.localeCompare(b.month));

  // The month so far, against the same days of last month (both stores' daily rows).
  let month: StoresSnapshot["totals"]["month"] = null;
  if (end) {
    const label = end.slice(0, 7);
    const dayOfMonth = Number(end.slice(8, 10));
    const prevStart = addDays(`${label}-01`, -1).slice(0, 7) + "-01";
    const prevEnd = `${prevStart.slice(0, 8)}${String(dayOfMonth).padStart(2, "0")}`;
    let now = 0;
    let prev = 0;
    for (const r of rows) {
      for (const d of r.daily) {
        if (d.day.startsWith(label) && d.day <= end) now += d.proceeds;
        else if (d.day >= prevStart && d.day <= prevEnd && d.day.slice(0, 7) === prevStart.slice(0, 7)) prev += d.proceeds;
      }
    }
    month = { label, now: round(now), prev: round(prev), days: dayOfMonth };
  }

  const yearLabel = (end ?? m.at).slice(0, 4);
  const yearTotal = monthList.filter(mo => mo.month.startsWith(yearLabel)).reduce((a, mo) => a + mo.apple + mo.play, 0);
  const lastDay = apple ? { day: apple, total: round(rows.reduce((a, r) => a + (r.daily.find(d => d.day === apple)?.proceeds ?? 0), 0)) } : null;
  const appleRows = rows.filter(r => r.store === "appstore");

  return {
    at: m.at, checks: m.checks ?? null, apple, play, apps, daily, months: monthList,
    totals: {
      proceeds: sumWindows(rows.map(r => r.proceeds)),
      downloads: sumWindows(rows.map(r => r.downloads)),
      lastDay, month,
      year: monthList.length ? { label: yearLabel, total: round(yearTotal) } : null,
      mrr: round(appleRows.reduce((a, r) => a + (r.mrr ?? 0), 0)),
      paid: appleRows.reduce((a, r) => a + (r.subs?.paid ?? 0), 0),
      trials: appleRows.reduce((a, r) => a + (r.subs?.trials ?? 0), 0),
      playActive: rows.filter(r => r.store === "play").reduce((a, r) => a + (r.subs?.paid ?? 0), 0),
    },
  };
}

// ── Formatting ───────────────────────────────────────────────────────────────

export function money(n: number): string {
  const sign = n < 0 ? "-" : "";
  const a = Math.abs(n);
  if (a >= 1000) return `${sign}$${Math.round(a).toLocaleString("en-US")}`;
  if (a >= 100) return `${sign}$${Math.round(a)}`;
  return `${sign}$${a.toFixed(2)}`;
}

/** The change from `prev` to `now`: "+12%", "-4%", "new", or "" when both are zero. */
export function change(w: Window): string {
  if (w.prev === null || (!w.prev && !w.now)) return "";
  if (!w.prev) return "new";
  const pct = Math.round(((w.now - w.prev) / w.prev) * 100);
  return `${pct > 0 ? "+" : ""}${pct}%`;
}

const BARS = "▁▂▃▄▅▆▇█";
export function sparkline(values: number[]): string {
  const max = Math.max(...values, 0);
  if (max <= 0) return values.map(() => " ").join("");
  return values.map(v => (v <= 0 ? " " : BARS[Math.min(BARS.length - 1, Math.floor((v / max) * (BARS.length - 1) + 0.5))])).join("");
}

export function visibleWidth(s: string): number {
  return [...s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "")].length;
}

/** Cuts a styled line to `width` visible columns. */
export function cut(s: string, width: number): string {
  let out = "";
  let seen = 0;
  for (let i = 0; i < s.length;) {
    const esc = /^\x1b\[[0-9;]*m/.exec(s.slice(i));
    if (esc) { out += esc[0]; i += esc[0].length; continue; }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    if (seen >= width) break;
    out += ch;
    seen++;
    i += ch.length;
  }
  return out + (s.includes("\x1b[") ? "\x1b[0m" : "");
}

const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visibleWidth(s)));
/** A plain name that fits its column with a space after it, so a long one can't push the row's numbers right. */
const fit = (s: string, n: number) => (visibleWidth(s) < n ? s : `${cut(s, n - 2).trimEnd()}…`);
const lpad = (s: string, n: number) => " ".repeat(Math.max(0, n - visibleWidth(s))) + s;

function shortDay(day: string | null): string {
  if (!day) return "–";
  return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function ago(iso: string | null | undefined, now: Date): string {
  if (!iso) return "never";
  const min = Math.round((now.getTime() - Date.parse(iso)) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} d ago`;
}

export const SECTIONS = ["Money", "By app", "Downloads", "Subscriptions", "Months"] as const;

export interface ViewOptions {
  width: number;
  period: Period;
  color: boolean;
  now?: Date;
}

/** The whole report, one string per line; `starts` gives each section's first line. */
export function storesLines(snap: StoresSnapshot, o: ViewOptions): { lines: string[]; starts: number[] } {
  const c = (code: string) => (s: string) => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const bold = c("1");
  const dim = c("2");
  const green = c("32");
  const red = c("31");
  const cyan = c("36");
  const yellow = c("33");
  const delta = (w: Window, invert = false) => {
    const t = change(w);
    if (!t || t === "new") return dim(t);
    const up = t.startsWith("+");
    return (up !== invert ? green : t === "0%" ? dim : red)(t);
  };
  const now = o.now ?? new Date();
  const p = o.period;
  const lines: string[] = [];
  const starts: number[] = [];
  const section = (title: string, note = "") => {
    if (lines.length) lines.push("");
    starts.push(lines.length);
    lines.push(`${bold(cyan(title.toUpperCase()))}${note ? `  ${dim(note)}` : ""}`);
  };
  const t = snap.totals;

  section("Money", "USD proceeds after the stores' cut");
  const kpis: string[] = [];
  if (t.lastDay) kpis.push(`${dim(shortDay(t.lastDay.day))} ${bold(money(t.lastDay.total))}`);
  for (const per of PERIODS) kpis.push(`${dim(`${per}d`)} ${bold(money(t.proceeds[per].now))} ${delta(t.proceeds[per])}`);
  lines.push(`  ${kpis.join("    ")}`);
  const more: string[] = [];
  if (t.month) {
    const monthName = new Date(`${t.month.label}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
    more.push(`${dim(`${monthName} so far`)} ${bold(money(t.month.now))} ${delta({ now: t.month.now, prev: t.month.prev })} ${dim(`(${money(t.month.prev)} by day ${t.month.days} last month)`)}`);
  }
  if (t.year) more.push(`${dim(t.year.label)} ${bold(money(t.year.total))}`);
  lines.push(`  ${more.join("    ")}`);
  lines.push(`  ${dim("Apple MRR")} ${bold(money(t.mrr))} ${dim(`(${t.paid} paid, ${t.trials} in trial)`)}    ${dim("Play active subs")} ${bold(String(t.playActive))}    ${dim(`${p}d downloads`)} ${bold(String(t.downloads[p].now))} ${delta(t.downloads[p])}`);
  const days = snap.daily.slice(-Math.min(snap.daily.length, Math.max(14, Math.min(90, o.width - 32))));
  if (days.length) {
    const totals = days.map(d => d.apple + d.play);
    const peak = Math.max(...totals);
    lines.push(`  ${dim(`daily, ${days.length}d`)}  ${yellow(sparkline(totals))}  ${dim(`peak ${money(peak)}`)}`);
    lines.push(`  ${dim(" ".repeat(`daily, ${days.length}d`.length))}  ${dim(pad(shortDay(days[0].day), days.length - 6) + shortDay(days.at(-1)!.day))}`);
  }

  // By app: proceeds and downloads over the period, subscriptions now.
  section("By app", `last ${p} days, against the ${p} before · p: 7/30/90 days`);
  // Narrow panes (a split, a phone) drop the downloads change and the report days.
  const wide = o.width >= 112;
  const dl = (count: string, d: string) => `${lpad(count, 11)}${wide ? lpad(d, 9) : ""}`;
  const head = `  ${pad("App", 14)}${pad("Store", 7)}${lpad("Proceeds", 10)}${lpad("vs prev", 9)}${dl("Downloads", "vs prev")}${lpad("Subs", 7)}${lpad("Trials", 8)}${lpad("MRR", 9)}${wide ? `  ${dim("through")}` : ""}`;
  lines.push(dim(head));
  for (const g of snap.apps) {
    g.rows.forEach((r, i) => {
      const subs = r.subs ? String(r.subs.paid) : dim("–");
      const trials = r.store === "appstore" && r.subs ? String(r.subs.trials) : dim("–");
      lines.push(`  ${pad(i === 0 ? bold(fit(g.name, 14)) : "", 14)}${pad(r.store === "appstore" ? "iOS" : "Play", 7)}${lpad(money(r.proceeds[p].now), 10)}${lpad(delta(r.proceeds[p]), 9)}${dl(String(r.downloads[p].now), delta(r.downloads[p]))}${lpad(subs, 7)}${lpad(trials, 8)}${lpad(r.mrr !== null ? money(r.mrr) : dim("–"), 9)}${wide ? `  ${dim(r.store === "play" && r.downloadsThrough !== r.through ? `${shortDay(r.through)}, installs ${shortDay(r.downloadsThrough)}` : shortDay(r.through))}` : ""}`);
    });
  }
  lines.push(`  ${pad(bold("Total"), 21)}${lpad(bold(money(t.proceeds[p].now)), 10)}${lpad(delta(t.proceeds[p]), 9)}${dl(bold(String(t.downloads[p].now)), delta(t.downloads[p]))}${lpad(String(t.paid + t.playActive), 7)}${lpad(String(t.trials), 8)}${lpad(money(t.mrr), 9)}`);

  // Downloads and use: Apple's analytics funnel, Play's store performance and installs.
  section("Downloads", `last ${p} days of each store's analytics · daily downloads, last 30`);
  lines.push(dim(`  ${pad("App", 14)}${pad("Store", 7)}${lpad("Views", 8)}${lpad("Downl.", 8)}${lpad("Conv", 7)}${lpad("Installs", 10)}${lpad("Removed", 9)}${lpad("Sessions", 10)}${lpad("Devices", 9)}  trend`));
  for (const g of snap.apps) {
    g.rows.forEach((r, i) => {
      const f = r.funnel[p];
      const ios = r.store === "appstore";
      const views = ios ? f.pageViews : f.visitors;
      const downloads = ios ? f.firstDownloads : f.acquisitions;
      const conv = views && downloads !== undefined ? `${Math.round((downloads / views) * 100)}%` : "";
      const n = (v: number | undefined) => (v === undefined ? dim("–") : String(Math.round(v)));
      const trend = sparkline(r.daily.slice(-30).map(d => d.downloads));
      lines.push(`  ${pad(i === 0 ? bold(fit(g.name, 14)) : "", 14)}${pad(ios ? "iOS" : "Play", 7)}${lpad(n(views), 8)}${lpad(n(downloads), 8)}${lpad(dim(conv), 7)}${lpad(n(ios ? f.installs : f.userInstalls), 10)}${lpad(n(ios ? f.deletions : f.userUninstalls), 9)}${lpad(n(f.sessions), 10)}${lpad(n(f.activeDevices), 9)}  ${yellow(trend)}`);
    });
  }
  lines.push(dim("  iOS: Apple's analytics (page views, first downloads, installs, deletions, sessions). Play: store visitors, acquisitions, installs, uninstalls, active devices."));

  section("Subscriptions", "active now, by plan · Apple trial events over the last 28 days");
  for (const g of snap.apps) {
    for (const r of g.rows) {
      if (!r.plans.length && !r.events) continue;
      lines.push(`  ${bold(g.name)} ${dim(r.store === "appstore" ? "iOS" : "Play")}${r.subs?.at ? dim(` · ${shortDay(r.subs.at)}`) : ""}`);
      for (const pl of r.plans) {
        const parts = [`${pl.paid} paid`];
        if (pl.trial) parts.push(`${pl.trial} trial`);
        if (pl.retry) parts.push(yellow(`${pl.retry} billing retry`));
        lines.push(`    ${pad(pl.name, 30)} ${pad(dim(pl.period), 9)} ${pad(parts.join(", "), 30)}${pl.monthly ? lpad(`${money(pl.monthly)}/mo`, 12) : ""}`);
      }
      const e = r.events;
      if (e && (e.trialStarts || e.converted || e.renewals || e.paidCancels)) {
        const decided = e.converted + e.trialCancels;
        const rate = decided ? ` (${Math.round((e.converted / decided) * 100)}% of decided)` : "";
        lines.push(`    ${dim(`${shortDay(e.from)}–${shortDay(e.to)}:`)} ${e.trialStarts} trials started, ${green(`${e.converted} converted`)}${dim(rate)}, ${e.trialCancels} trials cancelled, ${e.renewals} renewals, ${e.paidCancels ? red(`${e.paidCancels} paid cancels`) : "0 paid cancels"}${e.refunds ? `, ${red(`${e.refunds} refunds`)}` : ""}`);
      }
    }
  }

  section("Months", "both stores, USD");
  const recent = snap.months.slice(-12);
  const peak = Math.max(...recent.map(mo => mo.apple + mo.play), 1);
  const barWidth = Math.max(10, Math.min(40, o.width - 50));
  lines.push(dim(`  ${pad("Month", 9)}${lpad("iOS", 9)}${lpad("Play", 9)}${lpad("Total", 10)}`));
  for (const mo of recent.reverse()) {
    const total = mo.apple + mo.play;
    const a = Math.round((mo.apple / peak) * barWidth);
    const b = Math.round((mo.play / peak) * barWidth);
    lines.push(`  ${pad(mo.month + (mo.partial ? dim("*") : ""), 9)}${lpad(money(mo.apple), 9)}${lpad(money(mo.play), 9)}${lpad(bold(money(total)), 10)}  ${cyan("█".repeat(a))}${green("█".repeat(b))}`);
  }
  lines.push(dim(`  ${cyan("█")} iOS  ${green("█")} Play  · * not every day reported yet`));

  lines.push("");
  const ch = snap.checks;
  lines.push(dim(`  Stores last read: Apple analytics ${ago(ch?.appleAnalytics, now)}, Apple sales ${ago(ch?.appleSales, now)}, Play ${ago(ch?.play, now)}. Play proceeds are estimates; Play installs lag days.`));
  if (ch?.playError) lines.push(`  ${red(`Play read failed: ${ch.playError}`)}`);
  return { lines, starts };
}

export function header(snap: StoresSnapshot, o: { period: Period; color: boolean; now?: Date }): string {
  const now = o.now ?? new Date();
  const b = (s: string) => (o.color ? `\x1b[1m${s}\x1b[0m` : s);
  const d = (s: string) => (o.color ? `\x1b[2m${s}\x1b[0m` : s);
  return `${b("App stores")} ${d(`· Apple sales through ${shortDay(snap.apple)} · Play sales through ${shortDay(snap.play)} · read ${ago(snap.checks?.appleSales ?? snap.at, now)} · ${now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`)}`;
}

// ── The full-screen view ─────────────────────────────────────────────────────

export interface StoresState { top: number; period: Period }

export type StoresKey = "up" | "down" | "pageup" | "pagedown" | "home" | "end" | "next" | "prev" | "period" | "refresh" | "open" | "quit" | `section${number}`;

export function parseKeys(data: string): StoresKey[] {
  const out: StoresKey[] = [];
  for (let i = 0; i < data.length;) {
    const rest = data.slice(i);
    const mouse = /^\x1b\[<(\d+);\d+;\d+[Mm]/.exec(rest);
    if (mouse) {
      const button = Number(mouse[1]);
      if ((button & 64) === 64) out.push((button & 1) ? "down" : "up", (button & 1) ? "down" : "up", (button & 1) ? "down" : "up");
      i += mouse[0].length;
      continue;
    }
    const csi = /^\x1b(?:\[|O)([\d;]*)([A-Za-z~])/.exec(rest);
    if (csi) {
      const [, params, final] = csi;
      if (final === "A") out.push("up");
      else if (final === "B") out.push("down");
      else if (final === "Z") out.push("prev");
      else if (final === "H" || (final === "~" && (params === "1" || params === "7"))) out.push("home");
      else if (final === "F" || (final === "~" && (params === "4" || params === "8"))) out.push("end");
      else if (final === "~" && params === "5") out.push("pageup");
      else if (final === "~" && params === "6") out.push("pagedown");
      i += csi[0].length;
      continue;
    }
    const ch = data[i];
    if (ch === "k") out.push("up");
    else if (ch === "j") out.push("down");
    else if (ch === " ") out.push("pagedown");
    else if (ch === "b") out.push("pageup");
    else if (ch === "g") out.push("home");
    else if (ch === "G") out.push("end");
    else if (ch === "\t") out.push("next");
    else if (ch === "p") out.push("period");
    else if (ch === "r") out.push("refresh");
    else if (ch === "o") out.push("open");
    else if (ch === "q" || ch === "\x03") out.push("quit");
    else if (ch >= "1" && ch <= "9") out.push(`section${Number(ch) - 1}`);
    i++;
  }
  return out;
}

/** Moves the view for one key; returns the effect for the keys the view itself can't do. */
export function applyKey(state: StoresState, key: StoresKey, layout: { lines: number; page: number; starts: number[] }): { state: StoresState; effect?: "refresh" | "open" | "quit" } {
  const max = Math.max(0, layout.lines - layout.page);
  const at = (top: number) => ({ ...state, top: Math.max(0, Math.min(max, top)) });
  switch (key) {
    case "up": return { state: at(state.top - 1) };
    case "down": return { state: at(state.top + 1) };
    case "pageup": return { state: at(state.top - layout.page) };
    case "pagedown": return { state: at(state.top + layout.page) };
    case "home": return { state: at(0) };
    case "end": return { state: at(max) };
    case "next": return { state: at(layout.starts.find(s => s > state.top) ?? 0) };
    case "prev": return { state: at([...layout.starts].reverse().find(s => s < state.top) ?? 0) };
    case "period": return { state: { ...state, period: PERIODS[(PERIODS.indexOf(state.period) + 1) % PERIODS.length] } };
    case "refresh": case "open": case "quit": return { state, effect: key };
    default: {
      const n = Number(key.slice("section".length));
      return { state: layout.starts[n] !== undefined ? at(layout.starts[n]) : state };
    }
  }
}

export interface StoresTuiOptions {
  read: () => Promise<StoresSnapshot> | StoresSnapshot;
  seconds: number;
  /** Opens the board's Growth view (`o`). */
  open?: () => Promise<void>;
}

export async function runStoresTui(options: StoresTuiOptions): Promise<void> {
  const out = process.stdout;
  const input = process.stdin;
  let state: StoresState = { top: 0, period: 30 };
  let snap: StoresSnapshot | null = null;
  let error: string | null = null;
  let readMs = 0;
  let layout = { lines: 0, page: 1, starts: [] as number[] };
  const footer = () => `↑↓/wheel scroll · tab or 1–5 sections · p ${state.period}d→${PERIODS[(PERIODS.indexOf(state.period) + 1) % PERIODS.length]}d · r re-read · o board · q quit · every ${options.seconds}s · read ${readMs} ms`;

  const draw = () => {
    const width = out.columns ?? 120;
    const height = out.rows ?? 40;
    if (!snap) {
      out.write(`\x1b[H\x1b[2J${error ? `couldn't read the store numbers: ${error}` : "reading the store numbers…"}`);
      return;
    }
    const { lines, starts } = storesLines(snap, { width, period: state.period, color: true });
    const page = Math.max(1, height - 3);
    layout = { lines: lines.length, page, starts };
    state = { ...state, top: Math.max(0, Math.min(state.top, Math.max(0, lines.length - page))) };
    const body = lines.slice(state.top, state.top + page);
    while (body.length < page) body.push("");
    const more = state.top + page < lines.length ? `  ↓ ${lines.length - state.top - page} more` : "";
    const top = header(snap, { period: state.period, color: true });
    const foot = `\x1b[2m${error ? `read failed, showing the last read: ${error}` : footer()}${more}\x1b[0m`;
    out.write(`\x1b[H${[top, "", ...body, foot].map(l => `${cut(l, width)}\x1b[K`).join("\r\n")}\x1b[J`);
  };
  let reading = false;
  const refresh = async () => {
    if (reading) return;
    reading = true;
    const started = Date.now();
    try {
      snap = await options.read();
      readMs = Date.now() - started;
      error = null;
    } catch (e) {
      error = (e as Error).message;
    } finally {
      reading = false;
    }
    draw();
  };

  out.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
  let timer: NodeJS.Timeout | undefined;
  await new Promise<void>(resolve => {
    const quit = () => {
      clearInterval(timer);
      out.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
      if (input.isTTY) input.setRawMode(false);
      input.pause();
      resolve();
    };
    if (input.isTTY) {
      input.setRawMode(true);
      input.resume();
      input.on("data", chunk => {
        for (const key of parseKeys(chunk.toString())) {
          const result = applyKey(state, key, layout);
          state = result.state;
          if (result.effect === "quit") return quit();
          if (result.effect === "refresh") void refresh();
          if (result.effect === "open") void options.open?.().catch(() => undefined);
        }
        draw();
      });
    }
    process.once("SIGINT", quit);
    process.once("SIGTERM", quit);
    out.on("resize", draw);
    draw();
    void refresh();
    timer = setInterval(() => void refresh(), options.seconds * 1000);
  });
}
