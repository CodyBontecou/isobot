import type { AppWeek } from "./appleAds.js";
import type { TrackerState } from "./asoHealth.js";
import { whyFailed } from "./checks.js";
import { asoApps, configuredRepos, contentRepos, policyFor, WATCHABLE, type RunnerConfig, type SwitchArea } from "./config.js";
import { candidates, factsKey, type Found } from "./appRescan.js";
import type { AppFacts } from "./appScan.js";
import { betaApps } from "./betas.js";
import { START } from "./appFill.js";
import type { AiWeek } from "./content.js";
import { nextDailyAt, nextWeeklyAt, WEEKDAYS } from "./dashboard.js";
import { doneKey, failedKey, LAYOUT_KEY, readKey, type DiscordDone, type DiscordLayout, type DiscordRead } from "./discordRecords.js";
import type { ExperimentsSnapshot } from "./experiments.js";
import type { Bet } from "./growth.js";
import { I18N_MAX_FAILED_PRS } from "./i18n.js";
import type { JobReviewSnapshot } from "./jobReview.js";
import { areaModes, ASKS, canSwitchOn, describeEdit, isSwitchable, NEEDS, onNeedsSetup, whyNever, BUILT_IN, REPO, type AreaMode, type EditProgress, type FillEdit, type ManagedEdit, type OpenSetup, type SavedEdit } from "./managedEdit.js";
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
 * are shared cursors (leader.ts), so any Mac shows the same picture whichever runner leads. Reading calls nothing and
 * writes nothing. Changes (Space, `a`) are staged here and saved as one pull request to the config (managedEdit.ts).
 *
 * A cell says one of: on (acting, and it ran when it should), running, watch (it measures and reports but changes
 * nothing), you (it waits for the owner), stopped (it gave up, failed or is overdue), new (set up, no run yet), off
 * (switched off by the owner; its setup is kept).
 *
 * Pure: managedSnapshot, managedView and applyManagedKey are tested; runManagedTui wires them to the terminal.
 */

export type CellState = "on" | "running" | "watch" | "you" | "stopped" | "new" | "off";

export interface Cell {
  /** A change made in this view and not saved yet. */
  staged?: AreaMode | "add";
  /** isobot is writing its setup: the open issue is `url`. */
  settingUp?: boolean;
  /** Staged on, by way of a task for isobot. */
  setup?: boolean;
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
  // "#" marks the Discord columns.
  { id: "discord", short: "#chan", name: "Discord channels", what: "the app's own section on the Discord server" },
  { id: "discordRead", short: "#read", name: "Discord reading", what: "messages in the app's channels become issues" },
  { id: "discordPosts", short: "#posts", name: "Discord updates", what: "new betas and App Store versions posted in the app's updates channel" },
  { id: "discordOverview", short: "#about", name: "Discord overview", what: "one message about the app, kept current in its overview channel" },
] as const satisfies readonly Area[];
export type AreaId = (typeof AREAS)[number]["id"];

export interface ManagedThing {
  repo: string;
  name: string;
  /** "iOS", "Android", hosts: what it is, in a few words. */
  is: string[];
  cells: Partial<Record<AreaId, Cell>>;
  /** Areas not managed here that only need switching on. */
  canAdd: SwitchArea[];
  /** Areas not managed here that can't be, each with why. The rest are off until Space sets them up. */
  never: Partial<Record<AreaId, string>>;
  /** For each switchable cell: its mode, and those Space goes through. */
  modes: Partial<Record<AreaId, { now: AreaMode; can: AreaMode[] }>>;
  /** What's already known for setting an area up, to start the answer with. */
  hints: Partial<Record<AreaId, string>>;
  /** Areas not managed here that the nightly scan found something for. */
  found: Partial<Record<SwitchArea, Found>>;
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

export function managedSnapshot(live: RunnerConfig, store: ManagedStore, now = new Date()): ManagedSnapshot {
  // Cells are worked out as if nothing were off, then marked: a switched-off area still shows what it covers.
  const config: RunnerConfig = { ...live, repos: Object.fromEntries(Object.entries(live.repos).map(([name, policy]) => [name, { ...policy, off: undefined }])) };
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
  const discord = json<DiscordLayout>(LAYOUT_KEY);
  const posting = config.betas ? betaApps(config) : [];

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

    // Discord
    const hints: ManagedThing["hints"] = {};
    {
      const link = (id: string | undefined) => (discord?.guild && id ? `https://discord.com/channels/${discord.guild}/${id}` : null);
      const channelName = (id: string) => { const c = discord?.sections.flatMap(s => s.channels).find(x => x.id === id); return c ? `#${c.name}` : null; };
      const gone = (id: string) => (discord && !channelName(id) ? `its channel (${id}) isn't on the server any more` : null);
      const mapped = Object.entries(config.discordCategories ?? {}).filter(([, r]) => same(r, repo)).map(([name]) => name);
      const sections = discord?.sections.filter(s => mapped.some(m => same(m, s.name))) ?? [];
      // A category named after the app that discordCategories doesn't have: new, or renamed on the server.
      const unknown = sections.length ? undefined : discord?.sections.find(s => same(s.name, short));
      const own = sections.length ? sections : unknown ? [unknown] : [];
      const channels = own.flatMap(s => s.channels);
      const names = channels.map(c => `#${c.name}`).join(", ");
      if (mapped.length || unknown) {
        cells.discord = cell({
          target: own.map(s => s.name).join(", ") || mapped.join(", "), mode: "its category on the server",
          state: !discord ? "new" : sections.length ? "on" : "you", last: discord?.at, note: names || null, url: link(channels[0]?.id),
          problem: !discord || sections.length ? null
            : unknown ? `isobot reads nothing there: discordCategories ${mapped.length ? `has it as ${mapped.join(", ")}, not ${unknown.name}` : `doesn't have ${unknown.name}`}. Space on #read sets it up`
            : `the server has no category named ${mapped.join(" or ")}`,
        });
      }
      if (mapped.length && (!discord || sections.length)) {
        const read = json<DiscordRead>(readKey(repo));
        const builds = Boolean(config.autoApprove?.sources.includes("discord"));
        cells.discordRead = cell({
          target: names || mapped.join(", "), mode: `read every ${config.triageMinutes} min; reports become issues${builds ? ", clear ones built" : " you approve"}`,
          last: read?.at, state: read?.failed.length ? "stopped" : "on", url: link(channels.find(c => c.name === "help")?.id ?? channels[0]?.id),
          note: read ? (read.newest ? `newest message ${ago(read.newest, now)} ago` : "no messages from people yet") : null,
          problem: read?.failed.length ? `couldn't read ${read.failed.map(n => `#${n}`).join(", ")} on the last pass` : null,
        }, DAY);
      }
      const beta = posting.find(a => same(`${a.owner}/${a.repo}`, repo));
      const postsIn = train?.launch?.channelId ?? beta?.channelId;
      if (postsIn) {
        const done = json<DiscordDone>(doneKey("post", repo));
        const readError = beta && [beta.appId && `betapost:testflight:${beta.appId}:${beta.platform}:error`, beta.packageName && `betapost:play:${beta.packageName}:error`,
          beta.storeAppId && `betapost:appstore:${beta.storeAppId}:${beta.platform}:error`]
          .map(k => (k ? store.cursor(k) : null)).find(Boolean);
        const problem = gone(postsIn) ?? store.cursor(failedKey("post", repo)) ?? (readError ? `couldn't read the store for new versions: ${readError}` : null);
        const what = [train?.launch || beta?.storeAppId ? "App Store versions" : "", beta?.appId || train?.launch && train.testflight ? "TestFlight betas" : "", beta?.packageName ? "Google Play betas" : ""].filter(Boolean);
        const waiting = ["launch-appstore", "launch"].map(k => json<{ version: string; build?: string }>(`train:${key}:${k}`)).find(Boolean);
        cells.discordPosts = cell({
          target: channelName(postsIn) ?? "its updates channel", mode: `posts ${what.join(", ")}`, state: problem ? "stopped" : done ? "on" : "new",
          last: done?.at, problem, url: link(postsIn),
          note: [done ? `last post: ${done.what}` : "no post recorded yet", waiting ? `${waiting.version} is posted once ${waiting.build ? "testers can install it" : "it's on the App Store"}` : ""].filter(Boolean).join("; "),
        });
      }
      const overview = policy.overview;
      if (overview) {
        const done = json<DiscordDone>(doneKey("overview", repo));
        const problem = gone(overview.channelId) ?? store.cursor(failedKey("overview", repo));
        cells.discordOverview = cell({
          target: channelName(overview.channelId) ?? "its overview channel", mode: "kept current with the App Store version", state: problem ? "stopped" : done ? "on" : "new",
          last: done?.at, problem, url: link(overview.channelId), note: done ? `shows ${done.what}` : "its first message goes out once the app is on the App Store",
        });
      }
      const suggest = (name: string) => { const c = channels.find(x => x.name === name); return c ? `#${c.name} ${c.id}` : undefined; };
      if (unknown) hints.discordRead = unknown.name;
      hints.discordPosts = suggest("updates");
      hints.discordOverview = suggest("overview");
    }

    const host = site?.content.site ?? policy.siteAudit?.site ?? (consoleSite && hostOf(consoleSite.site));
    const is = [
      appIds.length || train || policy.devices?.ios ? "iOS" : "",
      playIds.length || play || policy.devices?.android ? "Android" : "", host ?? "",
    ].filter(Boolean);
    for (const area of live.repos[Object.keys(live.repos).find(r => same(r, repo))!].off ?? []) {
      const was = cells[area];
      if (was) cells[area] = { ...was, state: "off", mode: "switched off; its setup is kept", next: null, problem: null };
    }
    const modes: ManagedThing["modes"] = {};
    for (const area of Object.keys(cells)) if (isSwitchable(area)) modes[area] = areaModes(live, repo, area);
    const never: ManagedThing["never"] = {};
    for (const { id } of AREAS) {
      const why = !cells[id] && isSwitchable(id) ? whyNever(policy, id) : null;
      if (why) never[id] = why;
    }
    const found: ManagedThing["found"] = {};
    const facts = config.appScan && json<AppFacts>(factsKey(repo));
    if (facts) {
      for (const [area, f] of Object.entries(candidates({ ...facts, repo }, live)) as [SwitchArea, Found][]) {
        if (!cells[area] && !never[area]) found[area] = { ...f, why: line(f.why, 120), ...(f.text ? { text: line(f.text, 120) } : {}) };
      }
      // One setup (the content block) covers both.
      if (found.seo) delete found.aeo;
    }
    return { repo, name: short, is, cells, canAdd: canSwitchOn(live, repo).filter(a => !never[a]), modes, never, hints, found };
  });

  // The most managed first, so the apps that matter most are at the top.
  things.sort((a, b) => Object.keys(b.cells).length - Object.keys(a.cells).length || a.name.localeCompare(b.name));
  return { at: now.toISOString(), areas: [...AREAS], things };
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
  stopped: { icon: "✕", color: "31", text: "failed" },
  new: { icon: "…", color: "2", text: "no run yet" },
  off: { icon: "○", color: "2", text: "off" },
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
export interface ManagedState { mode: ManagedMode; repo: string; area: string; top: number; /** The grid's first column on screen. */ left?: number }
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

/** What a click from a column on does: selects a cell, or stands for a key (`send`, as the terminal would send it). */
export interface Hit { from: number; pick?: Spot; send?: string }

export interface ManagedLayout {
  lines: string[];
  /** The selected cell's line in `lines`. */
  at: number;
  /** The clickable parts of a line: the last entry at or left of the click counts. */
  hits: Map<number, Hit[]>;
  /** The grid's first column on screen, and how many fit. */
  left: number;
  across: number;
}

/** Under this many columns (a phone in portrait has about 49) the view drops what doesn't fit and its keys become buttons. */
const NARROW = 80;

/** The scrolling part of the view: the grid, or the areas with the apps under each. */
export function managedView(snap: ManagedSnapshot, state: ManagedState, o: { width: number; color: boolean; now?: Date }): ManagedLayout {
  const now = o.now ?? new Date();
  const c = (code: string, s: string) => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const lines: string[] = [];
  const hits: ManagedLayout["hits"] = new Map();
  let at = 0;
  let left = 0;
  let across = snap.areas.length;
  const narrow = o.width < NARROW;
  const nameWidth = Math.min(narrow ? 12 : 24, Math.max(8, ...snap.things.map(t => t.name.length)) + 2);

  if (state.mode === "apps") {
    const col = Math.max(7, Math.min(9, Math.floor((o.width - nameWidth - 2) / Math.max(1, snap.areas.length))));
    // A pane too narrow for every column scrolls sideways, no further than it takes to show the selected one.
    across = Math.max(1, Math.min(snap.areas.length, Math.floor((o.width - nameWidth - 2) / col)));
    const selected = Math.max(0, snap.areas.findIndex(a => a.id === state.area));
    left = Math.max(0, Math.min(snap.areas.length - across, Math.max(selected - across + 1, Math.min(selected, state.left ?? 0))));
    const areas = snap.areas.slice(left, left + across);
    const pager = across < snap.areas.length;
    const corner = pager ? `${pad(clip(`‹ ${left + 1}–${left + across}/${snap.areas.length}`, nameWidth), nameWidth)}› ` : " ".repeat(nameWidth + 2);
    hits.set(0, [
      ...(pager ? [{ from: 0, send: "[" }, { from: Math.ceil(nameWidth / 2) + 1, send: "]" }] : []),
      ...areas.map((a, i) => ({ from: 2 + nameWidth + i * col, pick: { repo: state.repo, area: a.id } })),
    ]);
    lines.push(`${c("36", corner)}${areas.map(a => pad(a.id === state.area ? c("1", a.short) : c("2", a.short), col)).join("")}`);
    for (const t of snap.things) {
      const here = t.repo === state.repo;
      if (here) at = lines.length;
      const row: Hit[] = [{ from: 0, pick: { repo: t.repo, area: state.area } }];
      const cells = areas.map((a, i) => {
        row.push({ from: 2 + nameWidth + i * col, pick: { repo: t.repo, area: a.id } });
        const cell = t.cells[a.id as AreaId];
        const text = !cell ? (t.never[a.id as AreaId] ? "-" : t.found[a.id as SwitchArea] ? "+ add" : `${STATES.off.icon} off`) : cell.staged ? `→ ${cell.staged}` : `${STATES[cell.state].icon} ${cell.state === "off" ? "off" : cell.settingUp ? "add" : cell.last ? ago(cell.last, now).replace("today", "0d") : "–"}`;
        if (here && a.id === state.area) return `${c("7", pad(text, col - 1))} `;
        if (cell?.staged) return pad(c("1;35", text), col);
        if (!cell && text.startsWith("+")) return pad(c("36", text), col);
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
        const text = cell.staged ? `→ ${cell.staged} (not saved)` : cell.state === "off" ? cell.mode : cell.problem ?? cell.note ?? cell.mode;
        const age = pad(cell.last ? ago(cell.last, now) : "–", 7);
        const target = narrow ? "" : pad(clip(cell.target, 27), 29);
        const plain = `  ${pad(clip(t.name, nameWidth - 1), nameWidth)}${s.icon} ${age}${target}${text}`;
        lines.push(here ? c("7", pad(clip(plain, o.width), o.width))
          : `  ${pad(clip(t.name, nameWidth - 1), nameWidth)}${c(s.color, s.icon)} ${c("2", age)}${target}${c(cell.problem ? s.color : "2", text)}`);
      }
    }
  }
  return { lines: lines.map(l => clip(l, o.width)), at, hits, left, across };
}

/** The selected cell in full, for the bottom of the screen. */
export function managedDetail(snap: ManagedSnapshot, state: ManagedState, o: { width: number; color: boolean; now?: Date }): string[] {
  const now = o.now ?? new Date();
  const c = (code: string, s: string) => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const thing = snap.things.find(t => t.repo === state.repo);
  const area = snap.areas.find(a => a.id === state.area);
  if (!thing || !area) return [];
  const cell = thing.cells[area.id as AreaId];
  const narrow = o.width < NARROW;
  const head = `${c("1", thing.name)} ${c("2", "·")} ${c("1", area.name)}${narrow ? "" : `  ${c("2", thing.is.join(" · "))}`}`;
  if (!cell) {
    const never = thing.never[area.id as AreaId];
    if (never) return [head, ...wrap(`- Can't be turned on here: ${never}. ${area.name}: ${area.what}.`, Math.max(20, o.width - 2)).map(l => c("2", l))].map(l => clip(l, o.width));
    const found = thing.found[area.id as SwitchArea];
    if (found) {
      const how = found.fill ? "Space adds it" : `Space has isobot set it up: it needs ${NEEDS[area.id as SwitchArea]}`;
      return [head, ...wrap(`+ Found ${found.why}. ${area.name}: ${area.what}. ${how}.`, Math.max(20, o.width - 2)).map(l => c("36", l))].map(l => clip(l, o.width));
    }
    const how = isSwitchable(area.id) ? (thing.canAdd.includes(area.id) ? "Space switches it on." : `Space has isobot set it up: it needs ${NEEDS[area.id]}.`) : area.id === "discord" ? "Ask isobot in the staff chat to create its category." : "";
    return [head, ...wrap(`○ Off: not set up yet. ${area.name}: ${area.what}. ${how}`.trim(), Math.max(20, o.width - 2)).map(l => c("2", l))].map(l => clip(l, o.width));
  }
  const s = STATES[cell.state];
  const when = (iso: string) => new Date(iso).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const facts = [
    cell.last ? `last ${cell.last.length === 10 && ago(cell.last, now) === "today" ? "today" : `${ago(cell.last, now)} ago`}` : "", cell.next ? `next ${when(cell.next)}` : "",
  ].filter(Boolean).join(" · ");
  const long = (text: string, max: number) => {
    const rows = wrap(text, Math.max(20, o.width - 2));
    return rows.length > max ? [...rows.slice(0, max - 1), `${rows[max - 1]} …`] : rows;
  };
  if (narrow) {
    const staged = cell.staged === "add" || cell.setup ? "→ isobot sets it up once you save" : `→ ${cell.staged} once you save`;
    return [
      head,
      ...(cell.staged ? long(staged, 2).map(l => c("1;35", l)) : []),
      `${c(s.color, `${s.icon} ${s.text}`)}${facts ? c("2", `  ${facts}`) : ""}`,
      ...long(`${cell.target}: ${cell.mode}`, 3),
      ...(cell.problem ? long(cell.problem, 5).map(l => c(s.color, l)) : []),
      ...(cell.note ? long(cell.note, 4).map(l => c("2", l)) : []),
    ].map(l => clip(l, o.width));
  }
  return [
    head,
    ...(cell.staged ? [c("1;35", cell.staged === "add" || cell.setup ? "→ isobot sets it up once you save (s); Space takes it back" : `→ ${cell.staged} once you save (s); Space goes on to the next, u takes everything back`)] : []),
    `${c(s.color, `${s.icon} ${s.text}`)}  ${cell.target}: ${cell.mode}${facts ? c("2", `  ${facts}`) : ""}`,
    ...(cell.problem ? long(cell.problem, 2).map(l => c(s.color, l)) : []),
    ...(cell.note ? long(cell.note, 3).map(l => c("2", l)) : []),
  ].map(l => clip(l, o.width));
}

export function managedHeader(snap: ManagedSnapshot, color: boolean, width = Infinity): string {
  const c = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const cells = managedCells(snap, "apps");
  const n = (state: CellState) => cells.filter(x => x.cell.state === state).length;
  const parts = [`${snap.things.length} apps and sites`, `${snap.areas.length} areas`, n("running") ? `${n("running")} running` : ""].filter(Boolean).join(" · ");
  const you = n("you") ? c("33", ` · ${n("you")} need you`) : "";
  const stopped = (n("stopped") ? c("31", ` · ${n("stopped")} failed`) : "") + (n("off") ? c("2", ` · ${n("off")} off`) : "");
  const found = snap.things.reduce((sum, t) => sum + Object.keys(t.found).filter(a => !t.cells[a as AreaId]).length, 0);
  const add = found ? c("36", ` · ${found} to add`) : "";
  if (width < NARROW) return `${c("1", "Managed")}${you}${stopped}`;
  return `${c("1", "Managed by isobot")}  ${c("2", parts)}${you}${stopped}${add}`;
}

/** Everything as plain lines, for a pipe or a quick look without the full-screen view. */
export function managedText(snap: ManagedSnapshot, o: { width: number; color: boolean; now?: Date }): string {
  const none = { repo: "", area: "", top: 0 };
  const width = Math.max(o.width, 100);
  return [managedHeader(snap, o.color), "", ...managedView(snap, { ...none, mode: "apps" }, { ...o, width: Math.max(o.width, 180) }).lines, "",
    ...managedView(snap, { ...none, mode: "areas" }, { ...o, width }).lines, "", legend(o.color)].join("\n");
}

const legend = (color: boolean) => Object.values(STATES).map(s => `${color ? `\x1b[${s.color}m${s.icon}\x1b[0m` : s.icon} ${s.text}`).join("  ") + "  + found, Space adds it  - can't be on here; times are since its last run";
const SHORT: Record<CellState, string> = { on: "on", running: "busy", watch: "watch", you: "you", stopped: "failed", new: "new", off: "off" };
const shortLegend = () => (Object.keys(STATES) as CellState[]).map(k => `\x1b[${STATES[k].color}m${STATES[k].icon}\x1b[0m ${SHORT[k]}`).join(" ");

// ── The full-screen view ─────────────────────────────────────────────────────

export type ManagedKey = "up" | "down" | "left" | "right" | "pageup" | "pagedown" | "home" | "end" | "mode" | "look" | "refresh" | "open" | "board" | "toggle" | "add" | "save" | "undo" | "quit" | "pageleft" | "pageright" | "panleft" | "panright" | { click: [x: number, y: number] };

const KEYS: Record<string, ManagedKey> = {
  "\x1b[A": "up", "\x1bOA": "up", k: "up", "\x1b[B": "down", "\x1bOB": "down", j: "down",
  "\x1b[D": "left", "\x1bOD": "left", h: "left", "\x1b[C": "right", "\x1bOC": "right", l: "right",
  "\x1b[5~": "pageup", "\x1b[6~": "pagedown", " ": "toggle", a: "add", s: "save", u: "undo", "\x1b[H": "home", g: "home", "\x1b[F": "end", G: "end",
  "\t": "mode", n: "look", r: "refresh", o: "open", "\r": "open", b: "board", q: "quit", "\x03": "quit",
  "[": "pageleft", "]": "pageright",
};

export function parseManagedKeys(data: string): ManagedKey[] {
  const out: ManagedKey[] = [];
  for (const m of data.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])|\x1b(?:\[|O)[\d;]*[A-Za-z~]|[\s\S]/g)) {
    if (m[1] === undefined) { const key = KEYS[m[0]]; if (key) out.push(key); }
    else if (m[1] === "64") out.push("up");
    else if (m[1] === "65") out.push("down");
    else if (m[1] === "66") out.push("panleft");
    else if (m[1] === "67") out.push("panright");
    else if (m[1] === "0" && m[4] === "M") out.push({ click: [Number(m[2]) - 1, Number(m[3]) - 1] });
  }
  return out;
}

/** Moves the selection for one key (clicks and effects are the terminal's: runManagedTui). */
export function applyManagedKey(snap: ManagedSnapshot, before: ManagedState, key: ManagedKey, page = 10, across = snap.areas.length): ManagedState {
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
  if (key === "pageleft" || key === "pageright" || key === "panleft" || key === "panright") {
    const back = key === "pageleft" || key === "panleft";
    const whole = key === "pageleft" || key === "pageright";
    // The areas view has nothing to the side: its buttons go to the next area, and a sideways swipe does nothing.
    if (state.mode === "areas") return whole ? applyManagedKey(snap, state, back ? "left" : "right") : state;
    const left = Math.max(0, Math.min(snap.areas.length - across, (state.left ?? 0) + (back ? -1 : 1) * (whole ? across : 1)));
    // The selection stays where it is until its column leaves the screen.
    const i = Math.max(left, Math.min(left + across - 1, snap.areas.findIndex(a => a.id === state.area)));
    return { ...state, left, area: snap.areas[i]?.id ?? state.area };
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

/** The snapshot with staged edits marked, and apps being added as rows of their own. */
export function withEdits(snap: ManagedSnapshot, edits: readonly ManagedEdit[], setups: readonly OpenSetup[] = []): ManagedSnapshot {
  if (!edits.length && !setups.length) return snap;
  const things = snap.things.map(t => ({ ...t, cells: { ...t.cells } }));
  const blank = (mode: string): Cell => ({ state: "new", target: "", mode, last: null, next: null, note: null, problem: null, url: null });
  for (const s of setups) {
    const thing = things.find(t => t.repo.toLowerCase() === s.repo.toLowerCase());
    if (thing && !thing.cells[s.area]) thing.cells[s.area] = { ...blank("isobot is writing its setup; you merge the PR"), target: "its setup", settingUp: true, url: s.url };
    else if (thing) thing.cells[s.area] = { ...thing.cells[s.area]!, note: `isobot is setting it up to be on; you merge the PR: ${s.url}` };
  }
  for (const e of edits) {
    if (e.kind === "add") {
      things.push({ repo: e.repo, name: e.repo.split("/")[1], is: ["new"], canAdd: [], modes: {}, never: { ...BUILT_IN }, hints: {}, found: {}, cells: { builds: { ...blank(`builds PRs; you merge. Checks: ${e.checks.join("; ")}`), target: "issues and PRs", staged: "on", url: `https://github.com/${e.repo}` } } });
      continue;
    }
    const thing = things.find(t => t.repo.toLowerCase() === e.repo.toLowerCase());
    if (!thing) continue;
    if (e.kind === "fill") {
      for (const [area, mode] of Object.entries(e.modes) as [SwitchArea, AreaMode][]) {
        thing.cells[area] = { ...(thing.cells[area] ?? blank(mode === "off" ? "its setup is written; Space switches it on" : "starts at its next scheduled run")), target: thing.found[area]?.why ?? "found by the scan", staged: mode };
      }
      continue;
    }
    if (e.kind === "setup" && e.on) thing.cells[e.area] = { ...thing.cells[e.area]!, staged: "on", setup: true, note: `isobot first has to add ${NEEDS[e.area]}; you merge its PR${e.details ? `. You said: ${e.details}` : ""}` };
    else if (e.kind === "setup") thing.cells[e.area] = { ...blank(`isobot works out ${NEEDS[e.area]}`), target: "its setup", note: e.details ? `you said: ${e.details}` : null, staged: "add" };
    else thing.cells[e.area] = { ...(thing.cells[e.area] ?? blank("starts at its next scheduled run")), staged: e.mode };
  }
  return { ...snap, things };
}

const MODE_TEXT: Record<AreaMode, string> = { on: "on", watch: "watch only: numbers and reports, no changes", off: "off" };

/**
 * Space on the selected square: on to its next mode (on, watch, off, as the area allows), back at the saved one after the
 * last. An area that was never set up, or whose setup can't do more than watch, answers `ask`: what to ask the owner for
 * before staging its setup.
 */
export function toggleEdit(snap: ManagedSnapshot, edits: readonly ManagedEdit[], spot: Spot, setups: readonly OpenSetup[] = []): { edits: ManagedEdit[]; message: string; ask?: { repo: string; area: SwitchArea; label: string; text?: string; on?: boolean } } {
  const { repo, area } = spot;
  const keep = (message: string) => ({ edits: [...edits], message });
  const thing = snap.things.find(t => t.repo === repo);
  const name = AREAS.find(a => a.id === area)?.name ?? area;
  const fill = edits.find((e): e is FillEdit => e.kind === "fill" && e.repo.toLowerCase() === repo.toLowerCase() && Boolean(e.modes[area as SwitchArea]));
  if (fill && isSwitchable(area) && fill.modes[area]) {
    const can: AreaMode[] = (WATCHABLE as readonly string[]).includes(area) ? ["on", "watch", "off"] : ["on", "off"];
    // A picked one goes back to being a suggestion after off, which writes its setup without starting it.
    if (fill.picked && fill.modes[area] === "off") return { edits: edits.filter(e => e !== fill), message: `${repo.split("/")[1]} ${name}: not added` };
    if (fill.picked) can.sort((a, b) => Number(b === START[area]) - Number(a === START[area]));
    const mode = can[(can.indexOf(fill.modes[area]!) + 1) % can.length];
    return { edits: edits.map(e => e === fill ? { ...fill, modes: { ...fill.modes, [area]: mode } } : e), message: `${repo.split("/")[1]} ${name}: ${MODE_TEXT[mode]}; s saves, Space goes on` };
  }
  if (!thing) {
    const adding = edits.find(e => e.kind === "add" && e.repo === repo);
    if (!adding) return keep("nothing selected");
    return area === "builds" ? { edits: edits.filter(e => e.repo !== repo), message: `${repo} won't be added` } : keep("the scan didn't find what this needs: save this app first, then Space asks for it");
  }
  if (area === "discord") return keep(thing.cells.discord ? "channels are managed on Discord; #read, #posts and #about switch what isobot does there" : "ask isobot in the staff chat to create its category, then Space on #read");
  if (!isSwitchable(area)) return keep("Builds is what makes an app managed, so it can't be switched off here");
  const staged = edits.find(e => e.kind !== "add" && e.kind !== "fill" && e.repo === repo && e.area === area);
  const rest = edits.filter(e => e !== staged);
  const modes = thing.modes[area];
  if (!modes) {
    if (staged) return { edits: rest, message: `took back ${describeEdit(staged)}` };
    if (thing.never[area]) return keep(`${name} can't be turned on for ${thing.name}: ${thing.never[area]}`);
    if (thing.canAdd.includes(area)) return { edits: [...rest, { kind: "set", repo, area, mode: "on" }], message: `${thing.name} ${name}: on; s saves` };
    if (setups.some(s => s.repo.toLowerCase() === repo.toLowerCase() && s.area === area)) return keep(`isobot is already setting up ${name} for ${thing.name}; Enter opens the task`);
    const found = thing.found[area];
    if (found?.fill) return { edits: [...edits, found.fill], message: `${thing.name} ${name}: ${MODE_TEXT[found.fill.modes[area]!]}; s saves, Space goes on` };
    const text = thing.hints[area] ?? found?.text;
    return { ...keep(""), ask: { repo, area, ...(text ? { text } : {}), label: `Set up ${name} for ${thing.name} (${ASKS[area]}; empty: isobot looks):` } };
  }
  if (onNeedsSetup(area, modes)) {
    // On comes last, so leaving its question unanswered is back at the saved mode.
    if (staged?.kind === "setup") return { edits: rest, message: `${thing.name} ${name}: stays ${MODE_TEXT[modes.now]}` };
    const other = modes.can.find(m => m !== modes.now)!;
    if (!staged) return { edits: [...rest, { kind: "set", repo, area, mode: other }], message: `${thing.name} ${name}: ${MODE_TEXT[other]}; s saves, Space again for on` };
    if (setups.some(s => s.repo.toLowerCase() === repo.toLowerCase() && s.area === area)) return { edits: rest, message: `isobot is already setting up ${name} for ${thing.name}; it's on once you merge its PR` };
    return { edits: rest, message: "", ask: { repo, area, on: true, label: `Turn on ${name} for ${thing.name}; isobot sets it up first (${ASKS[area]}; empty: isobot looks):` } };
  }
  const at = staged?.kind === "set" ? staged.mode : modes.now;
  const mode = modes.can[(modes.can.indexOf(at) + 1) % modes.can.length];
  const account = area === "ads" ? "; ads change campaigns for every app or none (appleAds.autonomy)" : "";
  if (mode === modes.now) return { edits: rest, message: `${thing.name} ${name}: stays ${MODE_TEXT[mode]}${account}` };
  return { edits: [...rest, { kind: "set", repo, area, mode }], message: `${thing.name} ${name}: ${MODE_TEXT[mode]}; s saves, Space goes on${account}` };
}

/** Typing into the prompt line; "enter" and "cancel" end it. */
export function typeInto(text: string, data: string): { text: string; end?: "enter" | "cancel" } {
  let out = text;
  // Pasted text arrives bracketed or as one chunk; other escape sequences (arrows, the mouse) type nothing.
  for (const m of data.matchAll(/\x1b\[<[\d;]*[Mm]|\x1b(?:\[|O)[\d;]*[A-Za-z~]|[\s\S]/g)) {
    const k = m[0];
    if (k === "\r" || k === "\n") return { text: out, end: "enter" };
    if (k === "\x1b" || k === "\x03") return { text: out, end: "cancel" };
    if (k === "\x7f" || k === "\b") out = out.slice(0, -1);
    else if (k === "\x15") out = "";
    else if (k.length === 1 && k >= " ") out += k;
  }
  return { text: out };
}

/** "owner/repo" from what was typed: that, or a GitHub link. */
export function repoFrom(text: string): string | null {
  const name = text.trim().replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/(?:\.git)?\/?$/, "").split("/").slice(0, 2).join("/");
  return REPO.test(name) ? name : null;
}

/** Saving changes: absent, the view is read-only. */
export interface ManagedEditor {
  /** Scans an app: what was found (one line), its likely test commands, and the setup of the areas that's enough for. */
  lookUp: (repo: string) => Promise<{ found: string; checks: string[]; fill: FillEdit | null; problems: string[] }>;
  /** Runs commands on the app's default branch, each on its own. */
  test: (repo: string, commands: string[]) => Promise<{ command: string; ok: boolean; output: string }[]>;
  /** `text` says what happened; `unsaved` edits stay staged. */
  save: (edits: ManagedEdit[]) => Promise<{ saved?: SavedEdit; unsaved: ManagedEdit[]; text: string }>;
  /** Areas isobot is setting up. */
  setups: () => Promise<OpenSetup[]>;
  /** A change saved earlier that's still merging. */
  pending: () => Promise<SavedEdit | null>;
  follow: (saved: SavedEdit) => Promise<EditProgress>;
}

export interface ManagedTuiOptions {
  read: () => ManagedSnapshot;
  edit?: ManagedEditor;
  seconds: number;
  /** Opens a link where the owner is looking (Rex), or on this Mac. */
  open: (url: string) => void;
  board: string;
}

/**
 * The last two lines: what's happening (a prompt, a message, unsaved changes, a save on its way), and under it the keys,
 * which nothing ever covers.
 */
export function managedFoot(o: { mode: ManagedMode; prompt?: { label: string; text: string } | null; error?: string | null; message?: string; staged?: number; progress?: string; more?: number }, width: number): [status: string, keys: string] {
  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
  const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
  if (o.prompt) {
    const room = Math.max(10, width - o.prompt.label.length - 3);
    return [`\x1b[1m${o.prompt.label}\x1b[0m ${o.prompt.text.slice(-room)}\x1b[7m \x1b[0m`, dim("⏎ done · esc cancel · ctrl+u clear")];
  }
  const status = o.error ? `\x1b[31mread failed, showing the last read: ${line(o.error)}\x1b[0m`
    : [o.staged ? `\x1b[1;35m${plural(o.staged, "change")} not saved\x1b[0m` : "", o.message ? cyan(o.message) : o.progress ? cyan(o.progress) : ""].filter(Boolean).join(dim(" · "));
  const keys = [
    ...(o.staged ? ["s save", "u undo all"] : []), "↑↓←→ select", "Space on/watch/off", "a add app", `tab ${o.mode === "apps" ? "by area" : "by app"}`,
    "n next to look at", "⏎ open", "b board", "r refresh", "q quit", ...(o.more && o.more > 0 ? [`↓ ${o.more} more`] : []),
  ];
  return [status, dim(keys.join(" · "))];
}

/** The foot for a narrow pane: the status on as many lines as it needs (up to 3), and the keys as buttons to tap. */
export function managedTapFoot(o: Parameters<typeof managedFoot>[0], width: number): { lines: string[]; hits: Map<number, Hit[]> } {
  const lines: string[] = [];
  const hits = new Map<number, Hit[]>();
  const say = (text: string, code: string) => lines.push(...wrap(text, width).slice(0, 3).map(l => `\x1b[${code}m${clip(l, width)}\x1b[0m`));
  if (o.prompt) {
    say(o.prompt.label, "1");
    lines.push(`${o.prompt.text.slice(-(width - 1))}\x1b[7m \x1b[0m`);
  } else {
    if (o.staged) say(`${plural(o.staged, "change")} not saved`, "1;35");
    if (o.error) say(`read failed, showing the last read: ${line(o.error)}`, "31");
    else if (o.message || o.progress) say(o.message || o.progress!, "36");
  }
  const buttons: [label: string, send: string][] = o.prompt ? [["done", "\r"], ["cancel", "\x1b"], ["clear", "\x15"]] : [
    ["‹", "["], ["›", "]"], [o.mode === "apps" ? "by area" : "by app", "\t"], ["next !", "n"], ["open", "\r"],
    ["on/off", " "], ...(o.staged ? [["save", "s"], ["undo", "u"]] as [string, string][] : []), ["add app", "a"], ["board", "b"],
  ];
  let row = "";
  let used = 0;
  let spots: Hit[] = [];
  const end = () => { hits.set(lines.length, spots); lines.push(row); row = ""; used = 0; spots = []; };
  for (const [label, send] of buttons) {
    const size = label.length + 2;
    if (used && used + 1 + size > width) end();
    if (used) { row += " "; used++; }
    spots.push({ from: used, send });
    row += `\x1b[7m ${label} \x1b[0m`;
    used += size;
    // Right of the last button is nobody's.
    spots = [...spots.filter(h => h.send !== undefined), { from: used }];
  }
  end();
  return { lines, hits };
}

/** Lines kept for the selected cell under the list: a rule, then up to seven lines. */
const DETAIL = 8;

export async function runManagedTui(options: ManagedTuiOptions): Promise<void> {
  const out = process.stdout;
  const input = process.stdin;
  let state: ManagedState = { mode: "apps", repo: "", area: "", top: 0 };
  /** As read, and with the staged edits shown on it. */
  let base: ManagedSnapshot | null = null;
  let snap: ManagedSnapshot | null = null;
  let edits: ManagedEdit[] = [];
  let setups: OpenSetup[] = [];
  let prompt: { label: string; text: string; enter: (text: string) => void } | null = null;
  let busy = false;
  let quitting = false;
  let saved: SavedEdit | null = null;
  let progress = "";
  let error: string | null = null;
  let message = "";
  let shown: { hits: ManagedLayout["hits"]; page: number; across: number; foot: Map<number, Hit[]>; footAt: number } = { hits: new Map(), page: 1, across: 1, foot: new Map(), footAt: 0 };
  const TOP = 2;

  const draw = () => {
    const width = out.columns ?? 120;
    const height = out.rows ?? 40;
    if (!snap) return void out.write(`\x1b[H\x1b[2J${error ? `couldn't read what isobot manages: ${line(error)}` : "reading…"}`);
    state = settle(snap, state);
    const view = managedView(snap, state, { width, color: true });
    const narrow = width < NARROW;
    const tap = narrow ? managedTapFoot({ mode: state.mode, prompt, error, message, staged: edits.length, progress }, width) : null;
    const room = narrow ? Math.max(6, Math.min(14, Math.floor(height / 3))) : DETAIL;
    const page = Math.max(1, height - TOP - room - 1 - (tap ? tap.lines.length : 2));
    // Follow the selection; at the first row, show the headings above it too.
    let top = Math.min(state.top, Math.max(0, view.lines.length - page));
    if (view.at < top + 1) top = Math.max(0, view.at - 1);
    if (view.at >= top + page) top = view.at - page + 1;
    state = { ...state, top, left: state.mode === "apps" ? view.left : state.left };
    const body = view.lines.slice(top, top + page);
    while (body.length < page) body.push("");
    const detail = [`\x1b[2m${"─".repeat(width)}\x1b[0m`, ...managedDetail(snap, state, { width, color: true })].slice(0, room);
    while (detail.length < room) detail.push("");
    const more = view.lines.length - top - page;
    const foot = tap?.lines ?? managedFoot({ mode: state.mode, prompt, error, message, staged: edits.length, progress, more }, width);
    const screen = [managedHeader(snap, true, width), "", ...body, ...detail, narrow ? shortLegend() : legend(true), ...foot];
    shown = { hits: view.hits, page, across: view.across, foot: tap?.hits ?? new Map(), footAt: Math.min(screen.length, height) - foot.length };
    out.write(`\x1b[?2026h\x1b[H${screen.slice(-height).map(l => `${cut(l, width)}\x1b[K`).join("\r\n")}\x1b[J\x1b[?2026l`);
  };
  const hitAt = (x: number, y: number): Hit | undefined => {
    // A click on the detail selects nothing, and while a prompt is open only its buttons count.
    const row = y >= shown.footAt ? shown.foot.get(y - shown.footAt)
      : !prompt && y >= TOP && y < TOP + shown.page ? shown.hits.get(y - TOP + state.top) : undefined;
    return row?.filter(h => h.from <= x).at(-1);
  };
  const refresh = () => {
    try { base = options.read(); snap = withEdits(base, edits, setups); error = null; } catch (e) { error = (e as Error).message; }
    draw();
  };

  const stage = (next: ManagedEdit[]) => { edits = next; if (base) snap = withEdits(base, edits, setups); };
  /** One slow step at a time (GitHub), with the view still drawn. */
  const work = (what: string, step: () => Promise<string>) => {
    if (busy) { message = "still working on the last one"; return; }
    busy = true;
    message = what;
    void step().then(text => { message = text; }, (e: Error) => { message = line(e.message); }).finally(() => { busy = false; draw(); });
  };
  let following = false;
  const follow = async () => {
    // How a save ended stays for a minute (or until a key is pressed).
    if (!saved && progress) { progress = ""; draw(); }
    if (!saved || !options.edit || following) return;
    following = true;
    const { number } = saved;
    try {
      const now = await options.edit.follow(saved);
      progress = line(now.text);
      // The "opened…" line would hide how it ended.
      if (now.state !== "waiting") { saved = null; if (!busy) message = ""; }
    } catch (e) { progress = `couldn't check #${number}: ${line((e as Error).message, 120)}`; }
    following = false;
    draw();
  };
  const askApp = (edit: ManagedEditor) => {
    prompt = { label: "Add app (owner/repo or a GitHub link):", text: "", enter: text => {
      const repo = repoFrom(text);
      if (!repo) { message = "that isn't owner/repo"; return; }
      const there = base?.things.find(t => t.repo.toLowerCase() === repo.toLowerCase());
      work(`scanning ${repo}…`, async () => {
        const { found, checks, fill, problems } = await edit.lookUp(there?.repo ?? repo);
        const unread = problems.length ? `; couldn't read ${problems[0]}` : "";
        const others = () => edits.filter(e => !(e.repo.toLowerCase() === repo.toLowerCase() && (e.kind === "fill" || e.kind === "add")));
        const added = (name: string, fills: FillEdit | null) => {
          state = { ...state, mode: "apps", repo: name, area: fills ? Object.keys(fills.modes)[0] : "builds" };
          return `found ${found}${unread}; Space changes an area, s saves`;
        };
        if (there) {
          state = { ...state, mode: "apps", repo: there.repo };
          if (!fill) return `${there.repo} already has everything the scan can set up${unread}`;
          stage([...others(), fill]);
          return added(there.repo, fill);
        }
        prompt = { label: `Test commands for ${repo.split("/")[1]} (;; between them; they run before it's added):`, text: checks.join(" ;; "), enter: typed => {
          const commands = typed.split(";;").map(c => c.trim()).filter(Boolean);
          if (!commands.length) { message = "not added: isobot needs a command that tests a change"; return; }
          work(`running ${plural(commands.length, "test command")} on ${repo}; this can take several minutes…`, async () => {
            const results = await edit.test(repo, commands);
            const good = results.filter(r => r.ok).map(r => r.command);
            const bad = results.filter(r => !r.ok);
            const why = bad.length ? `${bad[0].command.slice(0, 60)} failed: ${line(whyFailed(bad[0].output), 160)}` : "";
            if (!good.length) return `not added: ${why}`;
            stage([...others(), { kind: "add", repo, checks: good }, ...(fill ? [fill] : [])]);
            return `${bad.length ? `left out ${plural(bad.length, "command")} (${why}); ` : ""}${added(repo, fill)}. isobot's config is public, so its name will be too`;
          });
        } };
        return `found ${found}${unread}`;
      });
    } };
  };
  const save = (edit: ManagedEditor) => work(`saving ${plural(edits.length, "change")}…`, async () => {
    const sending = edits;
    const result = await edit.save(sending);
    // Only what was sent: a switch flipped while saving stays staged.
    stage(edits.filter(e => !sending.includes(e) || result.unsaved.includes(e)));
    if (result.saved) { saved = result.saved; progress = `#${saved.number} merges when CI passes (about 3 min)`; }
    if (sending.some(e => e.kind === "setup")) void readSetups();
    return result.text;
  });
  const readSetups = async () => {
    try { setups = await options.edit!.setups(); stage(edits); draw(); } catch { /* the next read tries again */ }
  };

  out.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
  let timer: NodeJS.Timeout | undefined;
  let followTimer: NodeJS.Timeout | undefined;
  await new Promise<void>(resolve => {
    let done = false;
    const quit = () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      clearInterval(followTimer);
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
        // A tap on a button is its key.
        const data = chunk.toString().replace(/\x1b\[<0;(\d+);(\d+)M/g, (click: string, x: string, y: string) => hitAt(Number(x) - 1, Number(y) - 1)?.send ?? click);
        if (prompt) {
          const typed = typeInto(prompt.text, data);
          const { enter } = prompt;
          prompt = typed.end ? null : { ...prompt, text: typed.text };
          if (typed.end === "enter") enter(typed.text);
          return draw();
        }
        if (!busy) message = "";
        if (!saved) progress = "";
        for (const key of parseManagedKeys(data)) {
          if (key === "quit") {
            if (!edits.length || quitting) return quit();
            quitting = true;
            message = `${plural(edits.length, "change")} not saved: q again quits without saving, s saves`;
            continue;
          }
          quitting = false;
          if (key === "refresh") { refresh(); continue; }
          if (key === "board") { options.open(options.board); message = `opened ${options.board}`; continue; }
          if (!snap || !base) continue;
          if (key === "toggle" || key === "add" || key === "save" || key === "undo") {
            if (!options.edit) { message = "this view is read-only"; continue; }
            if (key === "toggle") { state = settle(snap, state); 
              const next = toggleEdit(base, edits, state, setups);
              stage(next.edits);
              message = next.message;
              if (next.ask) {
                const { repo, area, label, text = "", on } = next.ask;
                prompt = { label, text, enter: details => {
                  stage([...edits, { kind: "setup", repo, area, details: details.trim(), ...(on ? { on } : {}) }]);
                  message = `s saves it: a public task for isobot, in your name; you merge its PR`;
                } };
                break;
              }
            }
            else if (key === "undo") { message = edits.length ? `took back ${plural(edits.length, "change")}` : "nothing to take back"; stage([]); }
            else if (key === "save") { if (edits.length) save(options.edit); else message = "nothing to save"; }
            else if (busy) message = "still working on the last one";
            else { askApp(options.edit); break; }
            continue;
          }
          if (typeof key === "object") {
            const [x, y] = key.click;
            const pick = hitAt(x, y)?.pick;
            if (pick) state = { ...state, ...pick };
          } else if (key === "open") {
            const url = snap.things.find(t => t.repo === state.repo)?.cells[state.area as AreaId]?.url;
            if (url) options.open(url);
            message = url ? `opened ${url}` : "nothing to open for this one";
          } else state = applyManagedKey(snap, state, key, shown.page, shown.across);
        }
        draw();
      });
    }
    process.once("SIGINT", quit);
    process.once("SIGTERM", quit);
    out.on("resize", draw);
    refresh();
    timer = setInterval(refresh, options.seconds * 1000);
    void options.edit?.pending().then(open => { if (open) { saved = open; void follow(); } }, () => undefined);
    if (options.edit) void readSetups();
    // Once a minute: gh's hourly limit is shared with everything else on this Mac.
    followTimer = setInterval(() => { void follow(); if (setups.length) void readSetups(); }, 60_000);
  });
}
