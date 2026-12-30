import type { AppWeek } from "./appleAds.js";
import type { TrackerState } from "./asoHealth.js";
import { asoApps, configuredRepos, contentRepos, policyFor, type RunnerConfig } from "./config.js";
import type { AiWeek } from "./content.js";
import { nextDailyAt, nextWeeklyAt, WEEKDAYS } from "./dashboard.js";
import type { ExperimentsSnapshot } from "./experiments.js";
import type { Bet } from "./growth.js";
import { I18N_MAX_FAILED_PRS } from "./i18n.js";
import type { JobReviewSnapshot } from "./jobReview.js";
import type { NightlyReport } from "./nightlyE2e.js";
import { activeHold } from "./outcomes.js";
import type { ParitySnapshot } from "./parity.js";
import { pricingApps, type PriceChange } from "./pricing.js";
import { nextSlot, productionSettings } from "./production.js";
import type { AuditSnapshot } from "./security.js";
import type { SiteAuditSnapshot } from "./siteAudit.js";
import type { Store } from "./store.js";
import { cut, visibleWidth } from "./storesView.js";

/**
 * `runner managed`: which apps and sites isobot manages, and in which areas (builds, releases, SEO, AI answers, the
 * website, store listings, prices, security…), for a Rex tab ("isobot: Managed Apps" in runner/rex/isobot.lua).
 *
 * What is managed comes from the config; how it's going comes from the records the duties keep in runner.sqlite. Those
 * are shared cursors (leader.ts), so any Mac shows the same picture whichever runner leads. Nothing here calls out,
 * and nothing here writes.
 *
 * A cell says one of: on (acting, and it ran when it should), running, watch (it measures and reports but changes
 * nothing), you (it waits for the owner), stopped (it gave up, failed or is overdue), new (set up, no run yet).
 *
 * Pure: managedSnapshot, managedView and applyManagedKey are tested; runManagedTui wires them to the terminal.
 */

export type CellState = "on" | "running" | "watch" | "you" | "stopped" | "new";

export interface Cell {
  state: CellState;
  /** What it covers: a host, the stores, the apps. */
  target: string;
  /** What isobot may do there, in words. */
  mode: string;
  /** Its last run: an ISO time, or a local day (YYYY-MM-DD). */
  last: string | null;
  /** The next scheduled run (ISO), when it has a fixed one. */
  next: string | null;
  /** What the last run found. */
  note: string | null;
  /** Why the state is "you" or "stopped", and what to do about it. */
  problem: string | null;
  url: string | null;
}

export interface Area {
  id: string;
  /** Column heading; at most 6 characters. */
  short: string;
  name: string;
  what: string;
}

export const AREAS = [
  { id: "builds", short: "Builds", name: "Builds", what: "approved issues become reviewed, merged PRs" },
  { id: "ios", short: "iOS", name: "App Store releases", what: "merged work goes to TestFlight, then the App Store" },
  { id: "play", short: "Play", name: "Google Play releases", what: "merged work goes to testing, then a staged rollout" },
  { id: "seo", short: "SEO", name: "SEO", what: "researched pages for search, weekly Search Console reports" },
  { id: "aeo", short: "AEO", name: "AEO", what: "how often ChatGPT, Gemini and Google AI Mode name the app or cite its site" },
  { id: "site", short: "Site", name: "Websites", what: "the site checked against the app: prices, plans, platforms, features" },
  { id: "aso", short: "ASO", name: "ASO", what: "store listings: daily ranks, researched keywords and text" },
  { id: "pricing", short: "Price", name: "Pricing", what: "store prices, one measured change at a time" },
  { id: "growth", short: "Growth", name: "Growth", what: "downloads × value per download, as measured bets" },
  { id: "ads", short: "Ads", name: "Apple Ads", what: "campaigns within the weekly cap" },
  { id: "security", short: "Secur", name: "Security", what: "nightly dependency, secret and code review" },
  { id: "crashes", short: "Crash", name: "Crashes", what: "store and TestFlight crashes become fixes" },
  { id: "parity", short: "Parity", name: "iOS/Android parity", what: "features one platform has and the other lacks" },
  { id: "e2e", short: "E2E", name: "Nightly e2e", what: "the recorded tests, run on main every night" },
  { id: "i18n", short: "i18n", name: "Translations", what: "missing strings translated nightly" },
  { id: "tests", short: "A/B", name: "Experiments", what: "A/B tests designed, read and decided" },
  { id: "jobs", short: "Jobs", name: "Job board review", what: "listings published or rejected" },
] as const satisfies readonly Area[];
export type AreaId = (typeof AREAS)[number]["id"];

export interface ManagedThing {
  repo: string;
  name: string;
  /** "iOS", "Android", hosts: what it is, in a few words. */
  is: string[];
  cells: Partial<Record<AreaId, Cell>>;
}

export interface ManagedSnapshot {
  at: string;
  /** Areas something is managed in, in column order. */
  areas: Area[];
  things: ManagedThing[];
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const line = (s: string | null | undefined, max = 400) => {
  // Records hold text models wrote: no control characters may reach the terminal.
  const flat = String(s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
/** A record's time in ms: an ISO time, or a local day (its start). */
const timeOf = (at: string) => Date.parse(at.length === 10 ? `${at}T00:00:00` : at);
const latest = (times: (string | null | undefined)[]) => times.filter((t): t is string => Boolean(t)).sort((a, b) => timeOf(a) - timeOf(b)).at(-1) ?? null;

type ManagedStore = Pick<Store, "cursor" | "cursorsWithPrefix" | "historyInState">;

export function managedSnapshot(config: RunnerConfig, store: ManagedStore, now = new Date()): ManagedSnapshot {
  // One unreadable record must not blank the whole view: it counts as no record.
  const json = <T>(key: string): T | null => {
    try { return JSON.parse(store.cursor(key) || "null") as T | null; } catch { return null; }
  };
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const covers = (list: readonly string[] | undefined, repo: string) => !list || list.some(r => same(r, repo));

  /** Fills in the rest of a cell; a run missing for longer than `overdueMs` makes it "stopped". */
  const cell = (c: Pick<Cell, "target" | "mode"> & Partial<Cell>, overdueMs?: number): Cell => {
    const last = c.last ?? null;
    let state = c.state ?? "on";
    let problem = c.problem ?? null;
    if (state === "on" || state === "watch") {
      if (!last && overdueMs !== undefined) state = "new";
      else if (last && overdueMs !== undefined && now.getTime() - timeOf(last) > overdueMs) {
        state = "stopped";
        problem = `overdue: its last run was ${ago(last, now)} ago`;
      }
    }
    return { state, target: c.target, mode: c.mode, last, next: c.next ?? null, note: c.note ? line(c.note) : null, problem: problem && line(problem), url: c.url ?? null };
  };
  /** Errors a duty keeps until its next good run. */
  const errorsAt = (prefix: string) => store.cursorsWithPrefix(prefix).map(r => r.value).filter(Boolean);

  const jobs = store.historyInState("building", "queued", "failed", "awaiting_ci", "pr_open", "blocked", "merged", "shipped", "released", "closed");
  const ads = config.appleAds;
  const sites = contentRepos(config);
  const listings = asoApps(config);
  const priced = pricingApps(config);
  const tracker = json<TrackerState>("aso:tracker:health");
  const storeApps = Object.entries(config.appStore?.apps ?? {});
  const crashesAt = store.cursor("crashes:synced");
  const pricingPaused = store.cursor("pricing:paused") === "1";

  const things = configuredRepos(config).map(({ owner, repo: short }): ManagedThing => {
    const repo = `${owner}/${short}`;
    const key = repo.toLowerCase();
    const github = `https://github.com/${repo}`;
    const policy = policyFor(config, repo);
    const cells: Partial<Record<AreaId, Cell>> = {};
    const appIds = storeApps.filter(([, r]) => same(r, repo)).map(([id]) => id);
    const mine = listings.filter(a => same(`${a.owner}/${a.repo}`, repo));
    const site = sites.find(s => same(`${s.owner}/${s.repo}`, repo));

    // Builds
    {
      const all = jobs.filter(j => same(`${j.owner}/${j.repo}`, repo));
      const n = (...states: string[]) => all.filter(j => states.includes(j.state)).length;
      const recent = all.filter(j => j.state === "failed" && now.getTime() - Date.parse(j.updatedAt) < 2 * DAY).length;
      const hold = activeHold(store, owner, short, now);
      const parts = [
        n("building") ? `${n("building")} building` : "", n("queued") ? `${n("queued")} queued` : "",
        n("awaiting_ci", "pr_open", "blocked") ? `${n("awaiting_ci", "pr_open", "blocked")} waiting on CI or review` : "", recent ? `${recent} failed in 2 days` : "",
      ].filter(Boolean);
      cells.builds = cell({
        target: "issues and PRs", mode: policy.autonomy === "merge" ? "builds and merges" : "builds PRs; you merge",
        state: hold ? "you" : n("building") ? "running" : "on",
        last: latest(all.map(j => j.updatedAt)), note: parts.join(", ") || "nothing waiting", url: `${github}/issues`,
        problem: hold ? `automatic merges are paused until ${hold.until.slice(0, 10)} after a bad merge; end it with: runner outcomes resume ${repo}` : null,
      });
    }

    // Releases
    const train = policy.train;
    if (train) {
      const releasing = Boolean(store.cursor(`train:${key}:production-pending`));
      const building = json<{ version?: string }>(`train:${key}:pending`);
      const pending = releasing || Boolean(building);
      const released = store.cursor(`train:${key}:production-last`);
      const settings = train.production && train.testflight ? productionSettings(train) : null;
      cells.ios = cell({
        target: train.testflight ? "TestFlight, App Store" : "App Store", state: pending ? "running" : "on",
        mode: `a build at most every ${train.everyHours} h${settings ? `, an App Store release ${WEEKDAYS[settings.weekday]}s` : ""}`,
        last: store.cursor(`train:${key}:last`), next: settings ? nextSlot(now, settings.weekday, settings.hour).toISOString() : null,
        note: [releasing ? "an App Store release is under way" : building ? `build ${building.version ?? ""} is under way`.replace("  ", " ") : "", released ? `last App Store release ${released.slice(0, 10)}` : ""].filter(Boolean).join("; "),
        url: `https://apps.apple.com/app/id${train.appId}`,
      });
    }
    const play = policy.playTrain;
    if (play) {
      const pending = ["pending", "running", "production-pending"].some(k => json(`play:${key}:${k}`));
      const seen = json<{ code: string; fraction: number }>(`rollout:seen:${play.packageName}`);
      const halted = seen && store.cursor(`rollout:halted:${play.packageName}:${seen.code}`);
      cells.play = cell({
        target: play.packageName, state: halted ? "you" : pending ? "running" : "on",
        mode: `a build at most every ${play.everyHours} h${play.production ? `, production ${WEEKDAYS[play.production.weekday ?? 2]}s` : ""}`,
        last: store.cursor(`play:${key}:last`), next: play.production ? nextSlot(now, play.production.weekday ?? 2, play.production.hour ?? 10).toISOString() : null,
        note: [pending ? "a release is under way" : "", seen ? `build ${seen.code} is at ${Math.round(seen.fraction * 100)}% of users` : ""].filter(Boolean).join("; "),
        problem: halted ? `the rollout is halted for crashes; accept them with: runner play rollout resume ${play.packageName}` : null,
        url: `https://play.google.com/store/apps/details?id=${play.packageName}`,
      });
    }

    // Search: the content train, or only the Search Console entry
    const consoleSite = config.searchConsole?.sites?.find(s => same(s.repo, repo));
    if (site) {
      const { content } = site;
      const perWeek = content.perDay ? content.perDay * 7 : content.perWeek ?? 0;
      const weekday = config.content?.reportWeekday === undefined ? 1 : config.content.reportWeekday;
      const reportDay = store.cursor(`content:${key}:report`);
      const search = json<{ last7: { clicks: number; impressions: number; position: number }; previous7?: { clicks: number } }>(
        store.cursorsWithPrefix(`content:${key}:search:`).map(r => r.key).sort().at(-1) ?? "");
      const wrote = store.cursor(`content:${key}:last`);
      cells.seo = cell({
        target: content.site, state: perWeek > 0 ? "on" : "watch",
        mode: perWeek > 0 ? `${plural(perWeek, "piece")} a week${(content.autonomy ?? "merge") === "merge" ? ", published on its own" : "; you merge"}` : "weekly report; new pieces are off",
        last: latest([wrote, reportDay]), next: weekday === null ? null : nextWeeklyAt(now, weekday, (config.content?.hours ?? [6, 22])[0]).toISOString(),
        note: [
          search ? `Google, 7 days: ${plural(search.last7.clicks, "click")}${search.previous7 ? ` (${search.previous7.clicks} the week before)` : ""}, ${search.last7.impressions.toLocaleString("en-US")} impressions` : "",
          wrote ? `last piece researched ${wrote.slice(0, 10)}` : "",
        ].filter(Boolean).join("; "),
        url: `https://${content.site}`,
      }, weekday === null ? undefined : 9 * DAY);

      const aiWeekday = config.content?.aiVisibilityWeekday === undefined ? 1 : config.content.aiVisibilityWeekday;
      if (aiWeekday !== null) {
        const record = store.cursorsWithPrefix(`content:${key}:ai:`).map(r => r.key).filter(k => /:\d{4}-\d\d-\d\d$/.test(k)).sort().at(-1);
        const week = record ? json<AiWeek>(record) : null;
        const day = record?.slice(-10) ?? null;
        // The audit can run and find no answers collected: the reading then stays last week's.
        const audited = store.cursor(`content:${key}:ai`);
        const unread = audited !== null && (!day || audited > day);
        const names: Record<string, string> = { chatgpt: "ChatGPT", gemini: "Gemini", google_ai_mode: "AI Mode" };
        cells.aeo = cell({
          target: content.site, mode: "weekly audit; the gaps steer SEO and ASO", last: audited ?? day,
          state: unread ? "stopped" : "on",
          problem: unread ? `the audit on ${audited} found no collected answers to read; ${day ? `the last reading is from ${day}` : "there is no reading yet"}. Check the site's OpenSEO project` : null,
          next: nextWeeklyAt(now, aiWeekday, (config.content?.hours ?? [6, 22])[0]).toISOString(),
          note: week ? `${unread ? `${day}: ` : ""}named in ${week.engines.map(e => `${names[e.engine] ?? e.engine} ${e.mentioned}/${e.answered}`).join(", ")} answers${week.topCompetitor ? `; most named rival: ${week.topCompetitor}` : ""}` : null,
          url: `https://${content.site}`,
        }, 9 * DAY);
      }
    } else if (consoleSite) {
      const sweep = store.cursor("searchConsole:sweep");
      const done = Boolean(store.cursor(`searchConsole:site:${consoleSite.site}`));
      cells.seo = cell({
        target: hostOf(consoleSite.site), state: "watch", mode: "Search Console and sitemaps only; no pages written", last: done ? sweep : null,
        note: done ? "verified, sitemaps submitted" : "not verified yet", url: urlOf(consoleSite.site),
      }, 3 * DAY);
    }

    if (config.siteAudit && policy.siteAudit && covers(config.siteAudit.repos, repo)) {
      const s = json<SiteAuditSnapshot>(`site-audit:last:${key}`);
      cells.site = cell({
        target: policy.siteAudit.site, mode: config.siteAudit.autoApprove ? "mismatches filed and fixed" : "mismatches filed", last: s?.day,
        next: nextWeeklyAt(now, config.siteAudit.weekday ?? 1, (config.siteAudit.hours ?? [2, 8])[0]).toISOString(),
        note: s ? (s.findings.length ? `${plural(s.findings.length, "mismatch", "mismatches")}, ${s.filed.length} filed: ${s.findings[0].title}` : "site and app agree") : null,
        url: s?.filed[0] ?? `https://${policy.siteAudit.site}`,
      }, 9 * DAY);
    }

    // Store listings, prices, growth, ads
    if (mine.length) {
      const read = mine.map(a => ({
        store: a.store, id: a.aso.appId, autonomy: a.aso.autonomy ?? "propose",
        apply: json<{ state: string; at: string }>(`aso:${a.aso.appId}:apply`),
        proposal: json<{ action: string; at: string; reason?: string }>(`aso:${a.aso.appId}:proposal`),
        report: store.cursor(`aso:${a.aso.appId}:report`),
      }));
      const open = read.filter(r => r.apply?.state === "open");
      const newest = read.filter(r => r.proposal).sort((a, b) => b.proposal!.at.localeCompare(a.proposal!.at))[0];
      const ids = new Set(read.map(r => r.id));
      const broken = (tracker?.problems ?? []).filter(p => p.key === "unreachable" || read.some(r => p.key === `store:${r.store}`) || (p.key.startsWith("app:") && ids.has(p.key.slice(4))));
      const acts = read.some(r => r.autonomy === "apply");
      cells.aso = cell({
        target: stores(read.map(r => r.store)),
        mode: acts ? "writes listings on its own" : read.some(r => r.autonomy === "propose") ? "proposes; you approve" : "reports only",
        state: broken.length ? "stopped" : open.length ? "you" : read.every(r => r.autonomy === "report") ? "watch" : "on",
        last: latest(read.flatMap(r => [r.report, r.proposal?.at])),
        next: config.aso?.reportWeekday === null ? null : nextWeeklyAt(now, config.aso?.reportWeekday ?? 1, (config.aso?.hours ?? [8, 22])[0]).toISOString(),
        note: newest ? `${newest.store === "play" ? "Play" : "App Store"} ${newest.proposal!.action === "propose" ? "change" : "left as is"} ${newest.proposal!.at.slice(0, 10)}: ${newest.proposal!.reason ?? ""}` : null,
        problem: broken.length ? broken[0].text : open.length ? `${stores(open.map(r => r.store))} listing proposal waits for your ✅; approve with: runner aso ${open[0].store === "play" ? open[0].id : repo} approve` : null,
        url: read[0].store === "play" ? `https://play.google.com/store/apps/details?id=${read[0].id}` : `https://apps.apple.com/app/id${read[0].id}`,
      }, 9 * DAY);
    }

    const prices = priced.filter(a => same(`${a.owner}/${a.repo}`, repo));
    if (prices.length) {
      const read = prices.map(a => ({ market: a.market, id: a.appId, snapshot: store.cursor(`pricing:${a.appId}:snapshot`), decided: store.cursor(`pricing:${a.appId}:decided`),
        open: json<{ state: string }>(`pricing:${a.appId}:pending`)?.state === "open", history: json<PriceChange[]>(`pricing:${a.appId}:history`) ?? [] }));
      const autonomy = policy.pricing?.autonomy ?? "propose";
      const change = read.flatMap(r => r.history.filter(h => !h.reverted).map(h => ({ ...h, market: r.market }))).sort((a, b) => a.liveDay.localeCompare(b.liveDay)).at(-1);
      const errors = prices.flatMap(a => errorsAt(`pricing:${a.appId}:error:`));
      const open = read.find(r => r.open);
      cells.pricing = cell({
        target: stores(read.map(r => r.market)), mode: autonomy === "apply" ? "changes prices on its own" : autonomy === "propose" ? "proposes; you approve" : "reports only",
        state: errors.length ? "stopped" : pricingPaused || open ? "you" : autonomy === "report" ? "watch" : "on",
        // The app read longest ago speaks for the cell, so one store going quiet shows.
        last: read.every(r => r.snapshot) ? read.map(r => r.snapshot!).sort()[0] : null,
        note: change ? `last change ${change.liveDay} (${change.by === "isobot" ? "isobot" : change.by === "revert" ? "undone by isobot" : "by hand"}, ${change.market === "play" ? "Play" : "App Store"}): ${change.changes.map(c => `${c.name} $${c.from.toFixed(2)} → $${c.to.toFixed(2)}`).join(", ")}` : "no price change yet",
        problem: errors[0] ?? (pricingPaused ? "decisions are paused; start them with: runner pricing resume" : open ? "a price proposal waits for your ✅" : null),
        url: null,
      }, 2 * DAY);
    }

    if (config.growth && policy.growth && covers(config.growth.repos, repo)) {
      const review = json<{ day: string; summary: string }>(`growth:last:${key}`);
      const bets = json<Bet[]>(`growth:bets:${key}`) ?? [];
      const n = (state: Bet["state"]) => bets.filter(b => b.state === state);
      const errors = errorsAt(`growth:error:${key}:`);
      const waiting = n("waiting");
      cells.growth = cell({
        target: "App Store, Google Play", mode: config.growth.autoApprove ? "bets built on their own unless they need you" : "bets wait for you", last: review?.day,
        state: errors.length ? "stopped" : waiting.length ? "you" : "on",
        next: nextWeeklyAt(now, config.growth.weekday ?? 4, (config.growth.hours ?? [2, 8])[0]).toISOString(),
        note: review ? `${[["open", "being built"], ["live", "being measured"], ["judged", "judged"]].map(([s, t]) => [n(s as Bet["state"]).length, t] as const).filter(([k]) => k).map(([k, t]) => `${plural(k, "bet")} ${t}`).join(", ") || "no bets under way"}. ${review.summary}` : null,
        problem: errors[0] ?? (waiting.length ? `${plural(waiting.length, "bet")} waiting for you: ${waiting[0].title}` : null),
        url: waiting[0]?.url ?? bets.at(-1)?.url ?? null,
      }, 9 * DAY);
    }

    const adIds = ads ? appIds.filter(id => !ads.apps || ads.apps.includes(id)) : [];
    if (ads && adIds.length && (ads.autonomy ?? "report") !== "off") {
      const week = json<AppWeek>(`appleAds:week:${adIds[0]}`);
      // "auto" acts only after its report-only days (appleAds.ts autoFrom).
      const since = Date.parse(store.cursor("appleAds:since") ?? "");
      const acting = ads.autonomy === "auto" && now.getTime() >= since + (ads.reportOnlyDays ?? 7) * DAY;
      cells.ads = cell({
        target: "App Store", mode: acting ? "pauses, bids and budgets on its own" : "reports only; you change campaigns", state: acting ? "on" : "watch", last: store.cursor("appleAds:decided"),
        note: week ? `${plural(week.campaigns, "campaign")}; 7 days to ${week.to}: $${week.spend.toFixed(2)} spent, ${plural(week.installs, "install")}` : null,
        url: "https://app-ads.apple.com",
      }, 3 * DAY);
    }

    // Quality
    if (config.security && covers(config.security.repos, repo)) {
      const s = json<AuditSnapshot>(`security:last:${key}`);
      const errors = errorsAt(`security:error:${key}`);
      const yours = s?.ownerActions ?? [];
      cells.security = cell({
        target: "dependencies, secrets, code", mode: config.security.autoApprove ? "findings filed and fixed" : "findings filed", last: s?.day,
        state: errors.length ? "stopped" : yours.length ? "you" : "on", next: nextDailyAt(now, (config.security.hours ?? [1, 7])[0]).toISOString(),
        // How many, not what: a finding's details are private until it's fixed (`runner security show`).
        note: s ? `${s.findings.length ? `${plural(s.findings.length, "finding")}, ${s.filed.length} filed` : "nothing new"} (${s.mode === "full" ? "full review" : s.mode === "diff" ? "new changes reviewed" : "scanners only"})` : null,
        problem: errors[0] ?? (yours.length ? `${plural(yours.length, "thing")} only you can do: ${yours[0]}` : null),
        url: `${github}/security`,
      }, 3 * DAY);
    }

    const playIds = mine.filter(a => a.store === "play").map(a => a.aso.appId);
    if (config.crashes && (appIds.length || playIds.length)) {
      const errors = store.cursorsWithPrefix("crashes:error:").filter(r => [...appIds, ...playIds].some(id => r.key.includes(id))).map(r => r.value);
      cells.crashes = cell({
        target: stores([...appIds.map(() => "appstore"), ...playIds.map(() => "play")]), mode: config.crashes.autoApprove ? "new crashes filed and fixed" : "new crashes filed",
        last: crashesAt, state: errors.length ? "stopped" : "on", problem: errors[0] ?? null, url: `${github}/issues`,
      }, DAY);
    }

    if (config.parity && policy.parity && covers(config.parity.repos, repo)) {
      const s = json<ParitySnapshot>(`parity:last:${key}`);
      cells.parity = cell({
        target: "iOS against Android", mode: config.parity.autoApprove ? "gaps filed and built" : "gaps filed", last: s?.day,
        next: nextWeeklyAt(now, config.parity.weekday ?? 3, (config.parity.hours ?? [2, 8])[0]).toISOString(),
        note: s ? (s.drifts.length ? `${plural(s.drifts.length, "gap")} in ${plural(s.features, "feature")}, ${s.filed.length} filed: ${s.drifts[0].title}` : `${plural(s.features, "feature")} compared, no gaps`) : null,
        url: s?.filed[0] ?? null,
      }, 9 * DAY);
    }

    if (policy.e2eNightly?.enabled) {
      const s = json<NightlyReport>(`e2e-nightly:last:${key}`);
      cells.e2e = cell({
        target: "main", mode: "runs nightly; failures filed", last: s?.at, next: nextDailyAt(now, policy.e2eNightly.hour ?? 3).toISOString(),
        note: s ? `last night: ${s.status}` : null, state: s?.status === "failing" ? "stopped" : "on", problem: s?.status === "failing" ? "tests failed last night" : null,
      }, 3 * DAY);
    }

    if (config.i18n?.languages?.length && covers(config.i18n.repos, repo)) {
      const s = json<{ at: string; missing: number; translated: number; pr: number | null }>(`i18n:report:${key}`);
      const paused = Number(store.cursor(`i18n:fails:${key}`) ?? 0) >= I18N_MAX_FAILED_PRS;
      cells.i18n = cell({
        target: plural(config.i18n.languages.length, "language"), mode: "translated and merged on its own", last: s?.at, state: paused ? "stopped" : "on",
        next: paused ? null : nextDailyAt(now, (config.i18n.hours ?? [0, 6])[0]).toISOString(),
        note: s ? (s.missing ? `${s.missing.toLocaleString("en-US")} strings were missing, ${s.translated.toLocaleString("en-US")} translated${s.pr ? ` in PR #${s.pr}` : ""}` : "nothing missing") : null,
        problem: paused ? `paused: its last ${I18N_MAX_FAILED_PRS} PRs failed CI; fix the cause, then: runner i18n resume ${repo}` : null,
        url: s?.pr ? `${github}/pull/${s.pr}` : null,
      }, 3 * DAY);
    }

    if (config.experiments && policy.experiments && covers(config.experiments.repos, repo)) {
      const s = json<ExperimentsSnapshot>(`experiments:last:${key}`);
      const error = store.cursor(`experiments:error:${key}`);
      cells.tests = cell({
        target: policy.experiments.site, mode: config.experiments.autoApprove ? "designs and decides on its own" : "proposes; you approve", last: s?.at,
        state: error ? "stopped" : "on", problem: error, note: s?.line.replace(/[*`]/g, ""), url: `https://${policy.experiments.site}`,
      }, (config.experiments.everyHours ?? 6) * HOUR + DAY);
    }

    if (config.jobReview && policy.jobReview && covers(config.jobReview.repos, repo)) {
      const s = json<JobReviewSnapshot>(`job-review:last:${key}`);
      const error = store.cursor(`job-review:error:${key}`);
      const every = config.jobReview.everyHours ?? 12;
      cells.jobs = cell({
        target: policy.jobReview.site, mode: `every ${every} h, decided on its own when sure`, last: s?.at, state: error ? "stopped" : "on", problem: error,
        next: s ? new Date(Date.parse(s.at) + every * HOUR).toISOString() : null,
        note: s ? `${s.queued} in the queue: ${s.applied.length} decided, ${s.held.length} held, ${s.failed.length} failed` : null, url: `https://${policy.jobReview.site}`,
      }, every * HOUR + DAY);
    }

    const host = site?.content.site ?? policy.siteAudit?.site ?? (consoleSite && hostOf(consoleSite.site));
    const is = [
      appIds.length || train || policy.devices?.ios ? "iOS" : "",
      playIds.length || play || policy.devices?.android ? "Android" : "", host ?? "",
    ].filter(Boolean);
    return { repo, name: short, is, cells };
  });

  // The most managed first, so the apps that matter most are at the top.
  things.sort((a, b) => Object.keys(b.cells).length - Object.keys(a.cells).length || a.name.localeCompare(b.name));
  return { at: now.toISOString(), areas: AREAS.filter(a => things.some(t => t.cells[a.id])), things };
}

const hostOf = (site: string) => site.replace(/^sc-domain:|^https?:\/\//, "").replace(/\/.*$/, "");
const urlOf = (site: string) => `https://${hostOf(site)}`;
function stores(markets: string[]): string {
  return [markets.some(m => m === "appstore") ? "App Store" : "", markets.some(m => m === "play") ? "Google Play" : ""].filter(Boolean).join(", ");
}

// ── Formatting ───────────────────────────────────────────────────────────────

/** "3m", "5h", "2d" since a record's time; a plain day counts in days, and "today" for this one. */
export function ago(at: string, now: Date): string {
  if (at.length === 10) {
    const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - timeOf(at)) / DAY);
    return days <= 0 ? "today" : `${days}d`;
  }
  const min = Math.max(0, Math.floor((now.getTime() - Date.parse(at)) / 60_000));
  return min < 60 ? `${min}m` : min < 48 * 60 ? `${Math.floor(min / 60)}h` : `${Math.floor(min / 1440)}d`;
}

export const STATES: Record<CellState, { icon: string; color: string; text: string }> = {
  on: { icon: "●", color: "32", text: "on" },
  running: { icon: "◐", color: "36", text: "running now" },
  watch: { icon: "◌", color: "34", text: "watches only" },
  you: { icon: "!", color: "33", text: "needs you" },
  stopped: { icon: "✕", color: "31", text: "stopped" },
  new: { icon: "…", color: "2", text: "no run yet" },
};

const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visibleWidth(s)));
const clip = (s: string, n: number) => (visibleWidth(s) <= n ? s : `${cut(s, Math.max(0, n - 1))}…`);

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let row = "";
  for (const word of text.split(" ")) {
    if (row && row.length + 1 + word.length > width) { out.push(row); row = word; }
    else row = row ? `${row} ${word}` : word;
  }
  if (row) out.push(row);
  return out;
}

export type ManagedMode = "apps" | "areas";
/** `repo` and `area` name the selected cell; both survive a re-read that reorders or removes things. */
export interface ManagedState { mode: ManagedMode; repo: string; area: string; top: number }
export interface Spot { repo: string; area: string }

/** Every managed cell in the order a view shows it. */
export function managedCells(snap: ManagedSnapshot, mode: ManagedMode): (Spot & { cell: Cell })[] {
  const at = (t: ManagedThing, a: Area) => { const c = t.cells[a.id as AreaId]; return c ? [{ repo: t.repo, area: a.id, cell: c }] : []; };
  return mode === "apps" ? snap.things.flatMap(t => snap.areas.flatMap(a => at(t, a))) : snap.areas.flatMap(a => snap.things.flatMap(t => at(t, a)));
}

const needsLook = (c: Cell) => c.state === "you" || c.state === "stopped";

/** The state with its selection on something that exists: a cell in the areas view, any grid square in the grid. */
export function settle(snap: ManagedSnapshot, state: ManagedState): ManagedState {
  const cells = managedCells(snap, state.mode);
  const repo = snap.things.some(t => t.repo === state.repo) ? state.repo : snap.things[0]?.repo ?? "";
  const area = snap.areas.some(a => a.id === state.area) ? state.area : snap.areas[0]?.id ?? "";
  if (state.mode === "apps" || cells.some(c => c.repo === repo && c.area === area)) return { ...state, repo, area };
  const near = cells.find(c => c.area === area) ?? cells[0];
  return { ...state, repo: near?.repo ?? "", area: near?.area ?? "" };
}

export interface ManagedLayout {
  lines: string[];
  /** The selected cell's line in `lines`. */
  at: number;
  /** What a click on a line, from a column on, selects: the last entry at or left of the click. */
  hits: Map<number, { from: number; pick: Spot }[]>;
}

/** The scrolling part of the view: the grid, or the areas with the apps under each. */
export function managedView(snap: ManagedSnapshot, state: ManagedState, o: { width: number; color: boolean; now?: Date }): ManagedLayout {
  const now = o.now ?? new Date();
  const c = (code: string, s: string) => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const lines: string[] = [];
  const hits: ManagedLayout["hits"] = new Map();
  let at = 0;
  const nameWidth = Math.min(24, Math.max(8, ...snap.things.map(t => t.name.length)) + 2);

  if (state.mode === "apps") {
    const col = Math.max(7, Math.min(9, Math.floor((o.width - nameWidth - 2) / Math.max(1, snap.areas.length))));
    // A narrow pane shows the columns around the selected one.
    const fits = Math.max(1, Math.floor((o.width - nameWidth - 2) / col));
    const selected = Math.max(0, snap.areas.findIndex(a => a.id === state.area));
    const first = Math.max(0, Math.min(snap.areas.length - fits, selected - Math.floor(fits / 2)));
    const areas = snap.areas.slice(first, first + fits);
    lines.push(`  ${" ".repeat(nameWidth)}${areas.map(a => pad(a.id === state.area ? c("1", a.short) : c("2", a.short), col)).join("")}`);
    for (const t of snap.things) {
      const here = t.repo === state.repo;
      if (here) at = lines.length;
      const row: { from: number; pick: Spot }[] = [{ from: 0, pick: { repo: t.repo, area: state.area } }];
      const cells = areas.map((a, i) => {
        row.push({ from: 2 + nameWidth + i * col, pick: { repo: t.repo, area: a.id } });
        const cell = t.cells[a.id as AreaId];
        const text = cell ? `${STATES[cell.state].icon} ${cell.last ? ago(cell.last, now).replace("today", "0d") : "–"}` : "·";
        if (here && a.id === state.area) return `${c("7", pad(text, col - 1))} `;
        return pad(cell ? `${c(STATES[cell.state].color, text.slice(0, 1))}${c("2", text.slice(1))}` : c("2", text), col);
      });
      hits.set(lines.length, row);
      lines.push(`${here ? c("36", "›") : " "} ${pad(here ? c("1", clip(t.name, nameWidth - 1)) : clip(t.name, nameWidth - 1), nameWidth)}${cells.join("")}`);
    }
  } else {
    for (const a of snap.areas) {
      const rows = snap.things.filter(t => t.cells[a.id as AreaId]);
      if (lines.length) lines.push("");
      lines.push(`${c("1;36", a.name)}  ${c("2", `${rows.length} · ${a.what}`)}`);
      for (const t of rows) {
        const cell = t.cells[a.id as AreaId]!;
        const s = STATES[cell.state];
        const here = t.repo === state.repo && a.id === state.area;
        if (here) at = lines.length;
        hits.set(lines.length, [{ from: 0, pick: { repo: t.repo, area: a.id } }]);
        const text = cell.problem ?? cell.note ?? cell.mode;
        const age = pad(cell.last ? ago(cell.last, now) : "–", 7);
        const plain = `  ${pad(clip(t.name, nameWidth - 1), nameWidth)}${s.icon} ${age}${pad(clip(cell.target, 27), 29)}${text}`;
        lines.push(here ? c("7", pad(clip(plain, o.width), o.width))
          : `  ${pad(clip(t.name, nameWidth - 1), nameWidth)}${c(s.color, s.icon)} ${c("2", age)}${pad(clip(cell.target, 27), 29)}${c(cell.problem ? s.color : "2", text)}`);
      }
    }
  }
  return { lines: lines.map(l => clip(l, o.width)), at, hits };
}

/** The selected cell in full, for the bottom of the screen. */
export function managedDetail(snap: ManagedSnapshot, state: ManagedState, o: { width: number; color: boolean; now?: Date }): string[] {
  const now = o.now ?? new Date();
  const c = (code: string, s: string) => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const thing = snap.things.find(t => t.repo === state.repo);
  const area = snap.areas.find(a => a.id === state.area);
  if (!thing || !area) return [];
  const cell = thing.cells[area.id as AreaId];
  const head = `${c("1", thing.name)} ${c("2", "·")} ${c("1", area.name)}  ${c("2", thing.is.join(" · "))}`;
  if (!cell) return [head, c("2", `Not managed here. ${area.name}: ${area.what}.`)];
  const s = STATES[cell.state];
  const when = (iso: string) => new Date(iso).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const facts = [
    cell.last ? `last ${cell.last.length === 10 && ago(cell.last, now) === "today" ? "today" : `${ago(cell.last, now)} ago`}` : "", cell.next ? `next ${when(cell.next)}` : "",
  ].filter(Boolean).join(" · ");
  const long = (text: string, max: number) => {
    const rows = wrap(text, Math.max(20, o.width - 2));
    return rows.length > max ? [...rows.slice(0, max - 1), `${rows[max - 1]} …`] : rows;
  };
  return [
    head,
    `${c(s.color, `${s.icon} ${s.text}`)}  ${cell.target}: ${cell.mode}${facts ? c("2", `  ${facts}`) : ""}`,
    ...(cell.problem ? long(cell.problem, 2).map(l => c(s.color, l)) : []),
    ...(cell.note ? long(cell.note, 3).map(l => c("2", l)) : []),
  ].map(l => clip(l, o.width));
}

export function managedHeader(snap: ManagedSnapshot, color: boolean): string {
  const c = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const cells = managedCells(snap, "apps");
  const n = (state: CellState) => cells.filter(x => x.cell.state === state).length;
  const parts = [`${snap.things.length} apps and sites`, `${snap.areas.length} areas`, n("running") ? `${n("running")} running` : ""].filter(Boolean).join(" · ");
  const you = n("you") ? c("33", ` · ${n("you")} need you`) : "";
  const stopped = n("stopped") ? c("31", ` · ${n("stopped")} stopped`) : "";
  return `${c("1", "Managed by isobot")}  ${c("2", parts)}${you}${stopped}`;
}

/** Everything as plain lines, for a pipe or a quick look without the full-screen view. */
export function managedText(snap: ManagedSnapshot, o: { width: number; color: boolean; now?: Date }): string {
  const none = { repo: "", area: "", top: 0 };
  const width = Math.max(o.width, 100);
  return [managedHeader(snap, o.color), "", ...managedView(snap, { ...none, mode: "apps" }, { ...o, width: Math.max(o.width, 180) }).lines, "",
    ...managedView(snap, { ...none, mode: "areas" }, { ...o, width }).lines, "", legend(o.color)].join("\n");
}

const legend = (color: boolean) => Object.values(STATES).map(s => `${color ? `\x1b[${s.color}m${s.icon}\x1b[0m` : s.icon} ${s.text}`).join("  ") + "  · not managed; times are since its last run";

// ── The full-screen view ─────────────────────────────────────────────────────

export type ManagedKey = "up" | "down" | "left" | "right" | "pageup" | "pagedown" | "home" | "end" | "mode" | "look" | "refresh" | "open" | "board" | "quit" | { click: [x: number, y: number] };

const KEYS: Record<string, ManagedKey> = {
  "\x1b[A": "up", "\x1bOA": "up", k: "up", "\x1b[B": "down", "\x1bOB": "down", j: "down",
  "\x1b[D": "left", "\x1bOD": "left", h: "left", "\x1b[C": "right", "\x1bOC": "right", l: "right",
  "\x1b[5~": "pageup", "\x1b[6~": "pagedown", " ": "pagedown", "\x1b[H": "home", g: "home", "\x1b[F": "end", G: "end",
  "\t": "mode", n: "look", r: "refresh", o: "open", "\r": "open", b: "board", q: "quit", "\x03": "quit",
};

export function parseManagedKeys(data: string): ManagedKey[] {
  const out: ManagedKey[] = [];
  for (const m of data.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])|\x1b(?:\[|O)[\d;]*[A-Za-z~]|[\s\S]/g)) {
    if (m[1] === undefined) { const key = KEYS[m[0]]; if (key) out.push(key); }
    else if (m[1] === "64") out.push("up");
    else if (m[1] === "65") out.push("down");
    else if (m[1] === "0" && m[4] === "M") out.push({ click: [Number(m[2]) - 1, Number(m[3]) - 1] });
  }
  return out;
}

/** Moves the selection for one key (clicks and effects are the terminal's: runManagedTui). */
export function applyManagedKey(snap: ManagedSnapshot, before: ManagedState, key: ManagedKey, page = 10): ManagedState {
  const state = settle(snap, before);
  const by = (list: number, i: number, step: number) => Math.max(0, Math.min(list - 1, i + step));
  const steps: Partial<Record<string, number>> = { up: -1, down: 1, pageup: -page, pagedown: page, home: -Infinity, end: Infinity };
  if (typeof key !== "string") return state;
  if (key === "mode") return settle(snap, { ...state, mode: state.mode === "apps" ? "areas" : "apps", top: 0 });
  if (key === "look") {
    // The next cell that needs a look, in this view's order, round to the first.
    const cells = managedCells(snap, state.mode);
    const order = (p: Spot) => state.mode === "apps"
      ? [snap.things.findIndex(t => t.repo === p.repo), snap.areas.findIndex(a => a.id === p.area)]
      : [snap.areas.findIndex(a => a.id === p.area), snap.things.findIndex(t => t.repo === p.repo)];
    const [y, x] = order(state);
    const look = cells.filter(c => needsLook(c.cell));
    const next = look.find(c => { const [cy, cx] = order(c); return cy > y || (cy === y && cx > x); }) ?? look[0];
    return next ? { ...state, repo: next.repo, area: next.area } : state;
  }
  if (state.mode === "areas") {
    const cells = managedCells(snap, "areas");
    const i = cells.findIndex(c => c.repo === state.repo && c.area === state.area);
    if (key === "left" || key === "right") {
      const a = snap.areas[by(snap.areas.length, snap.areas.findIndex(x => x.id === state.area), key === "left" ? -1 : 1)];
      const first = cells.find(c => c.area === a?.id);
      return first ? { ...state, repo: first.repo, area: first.area } : state;
    }
    const step = steps[key];
    const to = step === undefined ? undefined : cells[by(cells.length, i, step)];
    return to ? { ...state, repo: to.repo, area: to.area } : state;
  }
  if (key === "left" || key === "right") {
    return { ...state, area: snap.areas[by(snap.areas.length, snap.areas.findIndex(a => a.id === state.area), key === "left" ? -1 : 1)]?.id ?? state.area };
  }
  const step = steps[key];
  if (step === undefined) return state;
  return { ...state, repo: snap.things[by(snap.things.length, snap.things.findIndex(t => t.repo === state.repo), step)]?.repo ?? state.repo };
}

export interface ManagedTuiOptions {
  read: () => ManagedSnapshot;
  seconds: number;
  /** Opens a link where the owner is looking (Rex), or on this Mac. */
  open: (url: string) => void;
  board: string;
}

/** Lines kept for the selected cell under the list: a rule, then up to seven lines. */
const DETAIL = 8;

export async function runManagedTui(options: ManagedTuiOptions): Promise<void> {
  const out = process.stdout;
  const input = process.stdin;
  let state: ManagedState = { mode: "apps", repo: "", area: "", top: 0 };
  let snap: ManagedSnapshot | null = null;
  let error: string | null = null;
  let message = "";
  let shown: { hits: ManagedLayout["hits"]; page: number } = { hits: new Map(), page: 1 };
  const TOP = 2;

  const draw = () => {
    const width = out.columns ?? 120;
    const height = out.rows ?? 40;
    if (!snap) return void out.write(`\x1b[H\x1b[2J${error ? `couldn't read what isobot manages: ${line(error)}` : "reading…"}`);
    state = settle(snap, state);
    const view = managedView(snap, state, { width, color: true });
    const page = Math.max(1, height - TOP - DETAIL - 2);
    // Follow the selection; at the first row, show the headings above it too.
    let top = Math.min(state.top, Math.max(0, view.lines.length - page));
    if (view.at < top + 1) top = Math.max(0, view.at - 1);
    if (view.at >= top + page) top = view.at - page + 1;
    state = { ...state, top };
    shown = { hits: view.hits, page };
    const body = view.lines.slice(top, top + page);
    while (body.length < page) body.push("");
    const detail = [`\x1b[2m${"─".repeat(width)}\x1b[0m`, ...managedDetail(snap, state, { width, color: true })].slice(0, DETAIL);
    while (detail.length < DETAIL) detail.push("");
    const more = view.lines.length - top - page;
    const foot = error ? `\x1b[31mread failed, showing the last read: ${line(error)}\x1b[0m` : message ? `\x1b[36m${message}\x1b[0m`
      : `\x1b[2m↑↓←→ select · tab ${state.mode === "apps" ? "by area" : "by app"} · n next to look at · ⏎ open · b board · r refresh · q quit${more > 0 ? ` · ↓ ${more} more` : ""}\x1b[0m`;
    out.write(`\x1b[?2026h\x1b[H${[managedHeader(snap, true), "", ...body, ...detail, legend(true), foot].slice(-height).map(l => `${cut(l, width)}\x1b[K`).join("\r\n")}\x1b[J\x1b[?2026l`);
  };
  const refresh = () => {
    try { snap = options.read(); error = null; } catch (e) { error = (e as Error).message; }
    draw();
  };

  out.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
  let timer: NodeJS.Timeout | undefined;
  await new Promise<void>(resolve => {
    let done = false;
    const quit = () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      out.off("resize", draw);
      out.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
      if (input.isTTY) input.setRawMode(false);
      input.pause();
      resolve();
    };
    if (input.isTTY) {
      input.setRawMode(true);
      input.resume();
      input.on("data", chunk => {
        message = "";
        for (const key of parseManagedKeys(chunk.toString())) {
          if (key === "quit") return quit();
          if (key === "refresh") { refresh(); continue; }
          if (key === "board") { options.open(options.board); message = `opened ${options.board}`; continue; }
          if (!snap) continue;
          if (typeof key === "object") {
            const [x, y] = key.click;
            // Only the list: a click on the detail or the footer selects nothing.
            const hit = y >= TOP && y < TOP + shown.page ? shown.hits.get(y - TOP + state.top)?.filter(h => h.from <= x).at(-1) : undefined;
            if (hit) state = { ...state, ...hit.pick };
          } else if (key === "open") {
            const url = snap.things.find(t => t.repo === state.repo)?.cells[state.area as AreaId]?.url;
            if (url) options.open(url);
            message = url ? `opened ${url}` : "nothing to open for this one";
          } else state = applyManagedKey(snap, state, key, shown.page);
        }
        draw();
      });
    }
    process.once("SIGINT", quit);
    process.once("SIGTERM", quit);
    out.on("resize", draw);
    refresh();
    timer = setInterval(refresh, options.seconds * 1000);
  });
}
