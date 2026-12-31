import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { areaOn, type AppleAdsConfig, type RunnerConfig } from "./config.js";
import { localDay } from "./content.js";
import type { Fetch } from "./google.js";
import { eventDays, perMonth, salesRecords, subsSnapshots } from "./sales.js";
import type { Store } from "./store.js";

/**
 * Apple Ads (Search Ads) for the apps (docs/apple-ads.md), through the Apple Ads Platform API
 * (v1, which replaces the Campaign Management API v5 that Apple turns off on 2027-01-26).
 *
 *   - The cap: the weekly budgets (daily budget × 7) of every enabled campaign in the ad account must add up to no more
 *     than `weeklyCap`. Every hourly pass checks it, and every change that could raise spend is checked against
 *     a fresh read first. A breach pauses every enabled campaign and posts to Discord, whatever the autonomy.
 *   - Decisions, once a day: keywords, ad groups and campaigns that spend without installs are paused, keywords
 *     whose estimated cost per paying user is too high get their bid cut, search terms that spend without installs
 *     become exact negative keywords, and once a week budget moves from the worst campaign to the best one, the
 *     total unchanged. With `autonomy: "report"`, and during the first report-only week of "auto", they're only
 *     listed ("would").
 *   - Proposals the owner applies (isobot never makes them): keyword sets from the ASO train's measured phrases,
 *     custom product pages for ad groups that convert badly, and a first campaign for an app without one.
 *   - Report: each app's week (spend, installs, paying users, cost per paying user, changes, proposals) goes out
 *     with its Monday ASO report, and a short org summary goes to the staff channel the same day.
 *
 * Paying users are first paid periods (trials that converted, and subscriptions without a trial) and lifetime unlocks
 * from Apple's Sales and Subscription Event reports (sales.ts). Apple Ads
 * can't see purchases, so an app's paying users are attributed to ads by the ads' share of its first downloads,
 * and a campaign's by its installs times the app's paid rate. They're estimates and labelled so.
 */

const TOKEN_URL = "https://appleid.apple.com/auth/oauth2/token";
const API = "https://api.ads.apple.com/v1";
/** Rows per page of a query or report (Apple's maximum for queries). */
const PAGE = 1000;
/** How often the runner calls tick(); also how often the cap is checked. */
export const APPLE_ADS_POLL_MS = 60 * 60_000;
const DAY_MS = 86_400_000;
const CHANGES_KEEP_MS = 35 * DAY_MS;
/** A keyword's bid is cut at most this often, a budget shifted at most this often. */
const COOLDOWN_MS = 7 * DAY_MS;
/** Bid cuts take a quarter off, never below this. */
const MIN_BID = 0.1;
/** A budget shift moves this share of the worse campaign's daily budget. */
const SHIFT_SHARE = 0.2;
/** Phrases with at least this demand (ASO Tracker's 0-100) can go into a proposed keyword set. */
const MIN_DEMAND = 20;

export interface AppleAdsCredentials { clientId: string; teamId: string; keyId: string; keyPath: string;
  /** The ad account to manage; without it, the only one the API user can see. */
  adAccountId?: string }

/** An Apple Ads API refusal, with its HTTP status and Apple's own message. */
export class AppleAdsError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface Campaign {
  id: number;
  name: string;
  /** The App Store id the campaign promotes. */
  adamId: string;
  status: string;
  deleted: boolean;
  dailyBudget: number | null;
  currency: string | null;
}

export interface Metrics { spend: number; installs: number; newDownloads: number; taps: number; impressions: number }

export interface ReportRow { meta: Record<string, unknown>; m: Metrics }

type Money = { amount: string; currency: string };

/** An ad account the API user can see, and its roles there. */
export interface AdAccount { id: string; name: string; roles: string[] }

/** The Apple Ads Platform API, signed in with the org's API client (an ES256 client secret, OAuth client credentials). */
export class AppleAdsApi {
  private cached: { token: string; until: number } | null = null;
  private key: KeyObject | null = null;
  private account: string | null = null;

  constructor(private creds: AppleAdsCredentials, private fetchFn: Fetch = fetch as unknown as Fetch, private now: () => number = Date.now) {}

  /** The client secret: a JWT signed with the API client's private key, which never leaves this process. */
  clientSecret(): string {
    if (!this.key) {
      let pem: string;
      try {
        pem = readFileSync(this.creds.keyPath, "utf8");
      } catch {
        throw new Error(`the Apple Ads private key isn't at ${this.creds.keyPath}`);
      }
      this.key = createPrivateKey(pem);
    }
    const iat = Math.floor(this.now() / 1000);
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${b64({ alg: "ES256", kid: this.creds.keyId })}.${b64({ sub: this.creds.clientId, aud: "https://appleid.apple.com", iat, exp: iat + 3600, iss: this.creds.teamId })}`;
    const signature = createSign("SHA256").update(unsigned).sign({ key: this.key, dsaEncoding: "ieee-p1363" }, "base64url");
    return `${unsigned}.${signature}`;
  }

  async token(): Promise<string> {
    if (this.cached && this.cached.until > this.now()) return this.cached.token;
    const res = await this.fetchFn(TOKEN_URL, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: this.creds.clientId, client_secret: this.clientSecret(), scope: "searchadsorg" }).toString(),
    });
    const body = await res.text();
    if (!res.ok) throw new AppleAdsError(res.status, `Apple Ads sign-in failed: HTTP ${res.status} ${body.slice(0, 200)}`);
    const json = JSON.parse(body) as { access_token?: string; expires_in?: number };
    if (!json.access_token) throw new Error("Apple Ads sign-in returned no access token");
    this.cached = { token: json.access_token, until: this.now() + Math.max(60, (json.expires_in ?? 3600) - 300) * 1000 };
    return json.access_token;
  }

  /** The ad accounts this API user can see. */
  async accounts(): Promise<AdAccount[]> {
    const res = await this.call("GET", "/acls", undefined, false) as { result?: { acls?: { adAccount?: { id?: unknown; name?: unknown }; roles?: unknown[] }[] } } | null;
    return (res?.result?.acls ?? []).flatMap(a => a.adAccount?.id === undefined ? []
      : [{ id: String(a.adAccount.id), name: String(a.adAccount.name ?? a.adAccount.id), roles: (a.roles ?? []).map(String) }]);
  }

  /** The ad account every other call is scoped to: the configured one, or the only one there is. */
  async adAccount(): Promise<string> {
    if (this.creds.adAccountId) return this.creds.adAccountId;
    if (this.account) return this.account;
    const all = await this.accounts();
    if (all.length !== 1) throw new Error(all.length
      ? `the Apple Ads API user sees ${all.length} ad accounts (${all.map(a => `${a.id} ${a.name}`).join(", ")}): set ISOBOT_APPLE_ADS_AD_ACCOUNT_ID`
      : "the Apple Ads API user sees no ad account");
    return this.account = all[0].id;
  }

  async call(method: string, path: string, body?: unknown, scoped = true): Promise<unknown> {
    const context: Record<string, string> = scoped ? { "x-ap-context": `adAccountId=${await this.adAccount()}` } : {};
    const res = await this.fetchFn(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.token()}`, ...context, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = text.trim() ? JSON.parse(text) : null; } catch { /* not JSON: reported below */ }
    const error = (json as { error?: ApiError | null } | null)?.error;
    if (!res.ok || error) throw new AppleAdsError(res.status, `Apple Ads ${method} ${path}: HTTP ${res.status}${errorText(error, text)}`);
    if (text.trim() && json === null) throw new AppleAdsError(res.status, `Apple Ads ${method} ${path}: the answer isn't JSON`);
    return json;
  }

  /** Every campaign in the ad account (Apple leaves deleted ones out). */
  async campaigns(): Promise<Campaign[]> {
    const out: Campaign[] = [];
    for (;;) {
      const page = await this.call("POST", "/campaigns/query", { pagination: { offset: out.length, pageSize: PAGE, fetchTotalCount: true } }) as { result?: unknown[]; pagination?: { totalCount?: number } } | null;
      // The cap is checked on this list, so an answer without one is an error, never "no campaigns".
      if (!Array.isArray(page?.result)) throw new Error("Apple Ads POST /campaigns/query: no campaign list in the answer");
      out.push(...page.result.map(parseCampaign));
      if (!page.result.length || out.length >= (page.pagination?.totalCount ?? Infinity)) return out;
    }
  }

  async updateCampaign(id: number, update: { status?: "ENABLED" | "PAUSED"; dailyBudget?: { value: Money } }): Promise<void> {
    await this.call("PUT", `/campaigns/${id}`, update);
  }

  async updateAdGroup(id: number, update: { status: "PAUSED" }): Promise<void> {
    await this.call("PUT", `/adgroups/${id}`, update);
  }

  async updateKeyword(id: number, update: { status?: "PAUSED"; bid?: Money }): Promise<void> {
    await this.call("PUT", `/keywords/${id}`, update);
  }

  /** An exact negative keyword for one ad group. */
  async addNegativeKeyword(adGroupId: number, text: string): Promise<void> {
    await this.call("POST", "/negative-keywords", { adGroupId, text, matchType: "EXACT", status: "ENABLED" });
  }

  /**
   * A report's rows with their totals over [start, end]: `campaigns`, or for one campaign `adgroups`, `keywords` or
   * `searchterms`. Days are UTC, except for search terms, which Apple only reports in the ad account's time zone; it
   * also leaves out terms with fewer than 10 impressions a day.
   */
  async report(level: "campaigns" | "adgroups" | "keywords" | "searchterms", start: string, end: string, campaignId?: number): Promise<ReportRow[]> {
    const rows: ReportRow[] = [];
    for (;;) {
      const res = await this.call("POST", `/reports/apps/${level}/query`, {
        timeRange: { start, end, timeZone: level === "searchterms" ? "ORTZ" : "UTC" },
        ...(campaignId !== undefined ? { filters: [{ field: "campaignId", operator: "EQUALS", value: campaignId }] } : {}),
        ...(level === "keywords" || level === "campaigns" ? { options: { includeRows: ["EMPTY_METRICS"] } } : {}),
        sorting: [{ field: "localSpend", order: "DESC" }], pagination: { offset: rows.length, pageSize: PAGE },
      }) as { result?: { rows?: { metadata?: Record<string, unknown>; totalMetrics?: Record<string, unknown> }[] }; pagination?: { totalCount?: number } } | null;
      const page = res?.result?.rows ?? [];
      rows.push(...page.map(r => ({ meta: r.metadata ?? {}, m: parseMetrics(r.totalMetrics ?? {}) })));
      if (!page.length || rows.length >= (res?.pagination?.totalCount ?? Infinity)) return rows;
    }
  }
}

interface ApiError { code?: string; message?: string | null; details?: { code?: string; message?: string | null; info?: { field?: string } | null }[] | null;
  /** The shape Apple's gateway still uses (a 401, say), from the older API. */
  errors?: { message?: string; messageCode?: string; field?: string }[] }

function errorText(error: ApiError | null | undefined, body: string): string {
  if (!error || typeof error !== "object") return body.trim() ? `: ${body.trim().slice(0, 200)}` : "";
  const details = (error.details ?? []).map(d => `${d.message ?? d.code ?? "error"}${d.info?.field ? ` (${d.info.field})` : ""}`);
  const older = (error.errors ?? []).map(e => `${e.message ?? e.messageCode ?? "error"}${e.field ? ` (${e.field})` : ""}`);
  const top = error.message ?? error.code;
  return `: ${[...(top ? [top] : []), ...details, ...older].join("; ") || "error"}`;
}

const money = (v: unknown): number | null => {
  const amount = (v as { amount?: unknown } | null | undefined)?.amount;
  const n = typeof amount === "string" || typeof amount === "number" ? Number(amount) : NaN;
  return Number.isFinite(n) ? n : null;
};

export function parseCampaign(raw: unknown): Campaign {
  const x = (raw ?? {}) as Record<string, unknown>;
  const daily = (x.dailyBudget as { value?: { currency?: string } } | null | undefined)?.value;
  return {
    id: Number(x.id), name: String(x.name ?? x.id), adamId: String(x.promotedObjectId ?? ""), status: String(x.status ?? ""),
    deleted: x.deleted === true || x.displayStatus === "DELETED", dailyBudget: money(daily), currency: daily?.currency ?? null,
  };
}

export function parseMetrics(t: Record<string, unknown>): Metrics {
  const n = (...keys: string[]) => {
    for (const k of keys) {
      const v = Number(t[k]);
      if (t[k] !== undefined && t[k] !== null && Number.isFinite(v)) return v;
    }
    return 0;
  };
  const installs = n("totalInstalls", "tapInstalls");
  return { spend: money(t.localSpend) ?? 0, installs, newDownloads: t.totalNewDownloads !== undefined ? n("totalNewDownloads") : installs, taps: n("taps"), impressions: n("impressions") };
}

const enabled = (c: Campaign) => c.status === "ENABLED" && !c.deleted;

/** A campaign's share of the cap: its daily budget × 7; without one, no limit. */
export function weeklyBudget(c: Campaign): number {
  return c.dailyBudget !== null ? c.dailyBudget * 7 : Infinity;
}

export interface CapState {
  /** The weekly budgets of the enabled campaigns, together. */
  total: number;
  ok: boolean;
  /** Why it isn't ok, when it isn't. */
  reason?: string;
}

/** Whether the enabled campaigns fit under the cap. A budget in another currency can't be checked, so it doesn't fit. */
export function capState(campaigns: Campaign[], cap: number, currency: string): CapState {
  const on = campaigns.filter(enabled);
  const other = on.find(c => c.currency !== null && c.currency !== currency);
  const total = on.reduce((sum, c) => sum + weeklyBudget(c), 0);
  if (other) return { total, ok: false, reason: `${other.name}'s budget is in ${other.currency}, not ${currency}, so the cap can't be checked` };
  const unbounded = on.find(c => weeklyBudget(c) === Infinity);
  if (unbounded) return { total, ok: false, reason: `${unbounded.name} has no budget` };
  return total <= cap + 1e-9 ? { total, ok: true } : { total, ok: false, reason: `the weekly budgets add up to ${usd(total)}, over the ${usd(cap)} cap` };
}

export type Action =
  | { kind: "pause-campaign"; adamId: string; campaignId: number; name: string; reason: string }
  | { kind: "enable-campaign"; adamId: string; campaignId: number; name: string; reason: string }
  | { kind: "budget"; adamId: string; campaignId: number; name: string; from: number; to: number; currency: string; reason: string }
  | { kind: "pause-adgroup"; adamId: string; campaignId: number; adGroupId: number; name: string; reason: string }
  | { kind: "pause-keyword"; adamId: string; campaignId: number; adGroupId: number; keywordId: number; text: string; reason: string }
  | { kind: "cut-bid"; adamId: string; campaignId: number; adGroupId: number; keywordId: number; text: string; from: number; to: number; currency: string; reason: string }
  | { kind: "negative"; adamId: string; campaignId: number; adGroupId: number; text: string; reason: string };

/** The campaigns as they'd be after the action (only campaign-level actions change them). */
export function afterAction(campaigns: Campaign[], a: Action): Campaign[] {
  if (a.kind === "pause-campaign" || a.kind === "enable-campaign") return campaigns.map(c => c.id === a.campaignId ? { ...c, status: a.kind === "pause-campaign" ? "PAUSED" : "ENABLED" } : c);
  if (a.kind === "budget") return campaigns.map(c => c.id === a.campaignId ? { ...c, dailyBudget: a.to } : c);
  return campaigns;
}

/** Whether the action can raise spend: only those are checked against the cap (a pause or a cut always may go ahead). */
export const raises = (a: Action) => a.kind === "enable-campaign" || (a.kind === "budget" && a.to > a.from);

export function describe(a: Action): string {
  switch (a.kind) {
    case "pause-campaign": return `paused campaign "${a.name}" (${a.reason})`;
    case "enable-campaign": return `enabled campaign "${a.name}" (${a.reason})`;
    case "budget": return `${a.to > a.from ? "raised" : "cut"} campaign "${a.name}"'s daily budget ${usd(a.from)} → ${usd(a.to)} (${a.reason})`;
    case "pause-adgroup": return `paused ad group "${a.name}" (${a.reason})`;
    case "pause-keyword": return `paused keyword "${a.text}" (${a.reason})`;
    case "cut-bid": return `cut the bid on "${a.text}" ${usd(a.from)} → ${usd(a.to)} (${a.reason})`;
    case "negative": return `added the negative keyword "${a.text}" (${a.reason})`;
  }
}

/** One campaign's data for a decision: its totals, ad groups, keywords and search terms over the lookback. */
export interface CampaignData {
  campaign: Campaign;
  m: Metrics;
  adGroups: { id: number; name: string; status: string; m: Metrics }[];
  keywords: { id: number; adGroupId: number; text: string; status: string; bid: number | null; m: Metrics }[];
  terms: { text: string; adGroupId: number; m: Metrics }[];
}

export interface Rules {
  pauseAfterSpend: number;
  negativeAfterSpend: number;
  maxCostPerPayingUser: number;
  maxCostPerInstall: number;
  /** Each app's own limit per paying user, when its sales say what one brings in; never above maxCostPerPayingUser. */
  payingLimits?: Map<string, number>;
}

export interface Memory {
  /** The keyword's bid was cut in the last week. */
  cutRecently(keywordId: number): boolean;
  /** A budget was shifted in the last week. */
  shiftedRecently: boolean;
  /** The ad group already got this negative keyword. */
  negated(adGroupId: number, text: string): boolean;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The day's automatic changes, all lowering spend or moving it within the cap. `rates`: each app's paid rate
 * (paying users per first download), or null when there's too little to estimate it from.
 */
export function decide(data: CampaignData[], rates: Map<string, number | null>, rules: Rules, memory: Memory): Action[] {
  const actions: Action[] = [];
  const no = (m: Metrics) => m.installs === 0;
  const p = rules.pauseAfterSpend;
  /** Estimated cost per paying user, or cost per install when the app's paid rate is unknown. */
  const cost = (adamId: string, m: Metrics): { value: number; per: "paying user" | "install"; limit: number } | null => {
    if (m.installs <= 0) return null;
    const rate = rates.get(adamId) ?? null;
    return rate ? { value: m.spend / (m.installs * rate), per: "paying user", limit: Math.min(rules.maxCostPerPayingUser, rules.payingLimits?.get(adamId) ?? Infinity) } : { value: m.spend / m.installs, per: "install", limit: rules.maxCostPerInstall };
  };
  const live: CampaignData[] = [];
  for (const d of data) {
    const c = d.campaign;
    if (!enabled(c)) continue;
    if (no(d.m) && d.m.spend >= 3 * p) {
      actions.push({ kind: "pause-campaign", adamId: c.adamId, campaignId: c.id, name: c.name, reason: `${usd(d.m.spend)} spent, no installs` });
      continue;
    }
    live.push(d);
    const pausedGroups = new Set<number>();
    for (const g of d.adGroups) {
      if (g.status !== "ENABLED" || !no(g.m) || g.m.spend < 2 * p) continue;
      pausedGroups.add(g.id);
      actions.push({ kind: "pause-adgroup", adamId: c.adamId, campaignId: c.id, adGroupId: g.id, name: g.name, reason: `${usd(g.m.spend)} spent, no installs` });
    }
    const groupStatus = new Map(d.adGroups.map(g => [g.id, g.status]));
    for (const k of d.keywords) {
      if (k.status !== "ENABLED" || pausedGroups.has(k.adGroupId) || (groupStatus.get(k.adGroupId) ?? "ENABLED") !== "ENABLED") continue;
      if (no(k.m) && k.m.spend >= p) {
        actions.push({ kind: "pause-keyword", adamId: c.adamId, campaignId: c.id, adGroupId: k.adGroupId, keywordId: k.id, text: k.text, reason: `${usd(k.m.spend)} spent, no installs` });
        continue;
      }
      const at = cost(c.adamId, k.m);
      if (!at || k.m.spend < p || at.value <= at.limit || k.bid === null || memory.cutRecently(k.id)) continue;
      const to = Math.max(MIN_BID, round2(k.bid * 0.75));
      if (to >= k.bid) continue;
      actions.push({ kind: "cut-bid", adamId: c.adamId, campaignId: c.id, adGroupId: k.adGroupId, keywordId: k.id, text: k.text, from: k.bid, to, currency: c.currency ?? "USD",
        reason: `${usd(at.value)} per ${at.per}${at.per === "paying user" ? " (est.)" : ""}, over ${usd(at.limit)}` });
    }
    const targeted = new Set(d.keywords.map(k => `${k.adGroupId}|${k.text.toLowerCase()}`));
    const added = new Set<string>();
    for (const t of d.terms) {
      const text = t.text.trim();
      const key = `${t.adGroupId}|${text.toLowerCase()}`;
      if (!text || !no(t.m) || t.m.spend < rules.negativeAfterSpend || pausedGroups.has(t.adGroupId) || targeted.has(key) || added.has(key) || memory.negated(t.adGroupId, text)) continue;
      added.add(key);
      actions.push({ kind: "negative", adamId: c.adamId, campaignId: c.id, adGroupId: t.adGroupId, text, reason: `search term spent ${usd(t.m.spend)}, no installs` });
    }
  }
  // Budget follows results: from the campaign that pays most per result to the one that pays least, the total unchanged.
  if (!memory.shiftedRecently) {
    // Compare like with like: per paying user only when every candidate's app has a paid rate.
    const candidates = live.filter(d => d.campaign.dailyBudget !== null && d.m.installs > 0 && d.m.spend >= p);
    const allRates = candidates.every(d => rates.get(d.campaign.adamId));
    const score = (d: CampaignData) => allRates ? d.m.spend / (d.m.installs * rates.get(d.campaign.adamId)!) : d.m.spend / d.m.installs;
    const ranked = candidates.map(d => ({ d, s: score(d) })).sort((a, b) => a.s - b.s);
    const best = ranked[0], worst = ranked.at(-1);
    if (best && worst && best !== worst && worst.s >= 1.5 * best.s) {
      const from = worst.d.campaign.dailyBudget!;
      const move = round2(from * SHIFT_SHARE);
      if (move >= 1) {
        const per = allRates ? "paying user (est.)" : "install";
        const why = `${usd(worst.s)} per ${per} against ${usd(best.s)} for "${best.d.campaign.name}"`;
        const target = best.d.campaign.dailyBudget!;
        actions.push({ kind: "budget", adamId: worst.d.campaign.adamId, campaignId: worst.d.campaign.id, name: worst.d.campaign.name, from, to: round2(from - move), currency: worst.d.campaign.currency ?? "USD", reason: `shifted to "${best.d.campaign.name}": ${why}` });
        actions.push({ kind: "budget", adamId: best.d.campaign.adamId, campaignId: best.d.campaign.id, name: best.d.campaign.name, from: target, to: round2(target + move), currency: best.d.campaign.currency ?? "USD", reason: `shifted from "${worst.d.campaign.name}": ${why}` });
      }
    }
  }
  return actions;
}

/** One app's week of ads, stored by the daily pass for the Monday report. */
export interface AppWeek {
  from: string;
  to: string;
  spend: number;
  installs: number;
  taps: number;
  /** New paid subscriptions and lifetime unlocks, from Apple's Sales reports; null without sales data. */
  paying: number | null;
  /** First downloads from every source, from the same reports. */
  downloads: number | null;
  /** The ads' share of the paying users: paying × ad downloads / downloads. */
  adPaying: number | null;
  campaigns: number;
  weeklyBudgets: number;
  proposals: string[];
}

export interface Change { at: string; adamId: string | null; text: string }

export interface AppleAdsDeps {
  config: RunnerConfig;
  store: Store;
  /** Null without the ISOBOT_APPLE_ADS_* credentials. */
  api: Pick<AppleAdsApi, "accounts" | "adAccount" | "campaigns" | "updateCampaign" | "updateAdGroup" | "updateKeyword" | "addNegativeKeyword" | "report"> | null;
  /** Posts to the staff channel. */
  notify(text: string): Promise<unknown>;
  now?(): Date;
  log?(message: string): void;
  warn?(message: string): void;
}

export interface PassResult {
  /** Changes made. */
  changes: string[];
  /** Changes held back (report-only), or refused by the cap. */
  held: string[];
  /** The cap was breached and everything paused. */
  breached: boolean;
  errors: string[];
}

const DEFAULTS = { currency: "USD", autonomy: "report", reportOnlyDays: 7, lookbackDays: 14, pauseAfterSpend: 10, negativeAfterSpend: 4, maxCostShare: 0.7, maxCostPerPayingUser: 20, maxCostPerInstall: 2, maxChangesPerDay: 20 } as const;

const usd = (n: number) => `$${n.toFixed(2)}`;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number) => isoDay(new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY_MS));

export class AppleAds {
  private readonly log: (message: string) => void;
  private readonly warn: (message: string) => void;

  constructor(private deps: AppleAdsDeps) {
    this.log = deps.log ?? (m => console.log(m));
    this.warn = deps.warn ?? (m => console.warn(m));
  }

  private now(): Date { return this.deps.now?.() ?? new Date(); }
  get limits(): Required<Omit<AppleAdsConfig, "apps">> {
    return { ...DEFAULTS, ...this.deps.config.appleAds } as Required<Omit<AppleAdsConfig, "apps">>;
  }

  enabled(): boolean {
    return Boolean(this.deps.config.appleAds && this.deps.api) && this.limits.autonomy !== "off";
  }

  /** The managed apps: App Store id → repository. */
  apps(): { adamId: string; repo: string }[] {
    const all = Object.entries(this.deps.config.appStore?.apps ?? {}).map(([adamId, repo]) => ({ adamId, repo })).filter(a => areaOn(this.deps.config, a.repo, "ads"));
    const only = this.deps.config.appleAds?.apps;
    return only ? all.filter(a => only.includes(a.adamId)) : all;
  }

  private name(adamId: string): string {
    return this.apps().find(a => a.adamId === adamId)?.repo.split("/")[1] ?? adamId;
  }

  /** When automatic changes start: the first read plus the report-only days; null before the first read. */
  autoFrom(): Date | null {
    const since = Date.parse(this.deps.store.cursor("appleAds:since") ?? "");
    return Number.isFinite(since) ? new Date(since + this.limits.reportOnlyDays * DAY_MS) : null;
  }

  /** Whether automatic changes are made now (else they're listed as "would"). */
  acting(): boolean {
    const from = this.autoFrom();
    return this.limits.autonomy === "auto" && from !== null && this.now() >= from;
  }

  private modeText(): string {
    if (this.limits.autonomy !== "auto") return "report-only (`autonomy: \"report\"`)";
    if (this.acting()) return "automatic";
    const from = this.autoFrom();
    return `report-only until ${from ? localDay(from) : "a week after the first read"}, then automatic`;
  }

  /**
   * One pass: the cap check (every pass), then the day's decisions and week numbers (once a day, or `force`), then
   * the Monday summary. `dryRun`: decide and print, change nothing (the cap breach included) and record nothing.
   */
  async tick(force = false, dryRun = false): Promise<PassResult> {
    const result: PassResult = { changes: [], held: [], breached: false, errors: [] };
    if (!this.enabled()) return result;
    const { store } = this.deps;
    const api = this.deps.api!;
    let campaigns: Campaign[];
    try {
      campaigns = await api.campaigns();
    } catch (error) {
      const message = (error as Error).message;
      result.errors.push(message);
      this.warn(`[apple-ads] ${message.slice(0, 400)}`);
      return result;
    }
    if (!dryRun && !store.cursor("appleAds:since")) store.setCursor("appleAds:since", this.now().toISOString());

    const cap = capState(campaigns, this.limits.weeklyCap, this.limits.currency);
    if (!cap.ok) {
      result.breached = true;
      if (dryRun) {
        result.held.push(`cap breached (${cap.reason}): every enabled campaign would be paused`);
        return result;
      }
      await this.breach(campaigns, cap, result);
      return result;
    }

    const today = localDay(this.now());
    if (force || store.cursor("appleAds:decided") !== today) {
      if (!dryRun) store.setCursor("appleAds:decided", today);
      try {
        await this.daily(campaigns, result, dryRun);
      } catch (error) {
        const message = (error as Error).message;
        result.errors.push(message);
        this.warn(`[apple-ads] daily pass: ${message.slice(0, 400)}`);
      }
    }
    if (!dryRun) await this.summary(campaigns).catch(error => this.warn(`[apple-ads] summary: ${(error as Error).message}`));
    return result;
  }

  /** Over the cap: pause every enabled campaign, record it and post to Discord. */
  private async breach(campaigns: Campaign[], cap: CapState, result: PassResult): Promise<void> {
    const paused: string[] = [];
    const failed: string[] = [];
    for (const c of campaigns.filter(enabled)) {
      try {
        await this.deps.api!.updateCampaign(c.id, { status: "PAUSED" });
        paused.push(c.name);
        this.record(c.adamId, describe({ kind: "pause-campaign", adamId: c.adamId, campaignId: c.id, name: c.name, reason: "cap breach" }));
      } catch (error) {
        failed.push(`${c.name}: ${(error as Error).message.slice(0, 200)}`);
      }
    }
    result.changes.push(...paused.map(n => `paused "${n}" (cap breach)`));
    result.errors.push(...failed);
    this.deps.store.event(null, "apple_ads_breach", `${cap.reason}; paused ${paused.length}${failed.length ? `, ${failed.length} failed` : ""}`);
    const lines = [
      `🚨 **Apple Ads cap breached**: ${cap.reason}. isobot paused every enabled campaign${paused.length ? ` (${paused.map(n => `"${n}"`).join(", ")})` : ""}.`,
      ...(failed.length ? [`⚠️ Couldn't pause: ${failed.join("; ")}. Pause them in Apple Ads now.`] : []),
      `Bring the budgets under ${usd(this.limits.weeklyCap)} a week, then enable campaigns again with \`npm run runner -- apple-ads enable <campaign id>\` (it checks the cap first).`,
    ];
    await this.deps.notify(lines.join("\n")).catch(error => this.warn(`[apple-ads] breach notice: ${(error as Error).message}`));
  }

  /** The day's decisions (made or listed), and each app's week for the report. */
  private async daily(campaigns: Campaign[], result: PassResult, dryRun: boolean): Promise<void> {
    const api = this.deps.api!;
    const { store } = this.deps;
    const apps = this.apps();
    const ids = new Set(apps.map(a => a.adamId));
    const mine = campaigns.filter(c => ids.has(c.adamId) && !c.deleted);
    const yesterday = addDays(isoDay(this.now()), -1);
    const start = addDays(yesterday, -(this.limits.lookbackDays - 1));

    const totals = new Map((await api.report("campaigns", start, yesterday)).map(r => [Number(r.meta.id), r.m]));
    const data: CampaignData[] = [];
    for (const c of mine) {
      if (!enabled(c)) continue;
      const [groups, keywords, terms] = await Promise.all([
        api.report("adgroups", start, yesterday, c.id), api.report("keywords", start, yesterday, c.id),
        api.report("searchterms", start, yesterday, c.id).catch(error => { this.warn(`[apple-ads] ${c.name} search terms: ${(error as Error).message.slice(0, 200)}`); return []; }),
      ]);
      data.push({
        campaign: c, m: totals.get(c.id) ?? zero(),
        adGroups: groups.map(r => ({ id: Number(r.meta.id), name: String(r.meta.name ?? r.meta.id), status: String(r.meta.status ?? "ENABLED"), m: r.m })),
        keywords: keywords.filter(r => r.meta.deleted !== true).map(r => ({
          id: Number(r.meta.id), adGroupId: Number(r.meta.adGroupId), text: String(r.meta.text ?? ""), status: String(r.meta.status ?? "ENABLED"),
          bid: money(r.meta.bid), m: r.m,
        })),
        terms: terms.filter(r => typeof r.meta.searchTermText === "string").map(r => ({ text: String(r.meta.searchTermText), adGroupId: Number(r.meta.adGroupId), m: r.m })),
      });
    }

    const rates = new Map(apps.map(a => [a.adamId, this.paidRate(a.adamId)]));
    const memory: Memory = {
      cutRecently: id => this.within(`appleAds:cut:${id}`, COOLDOWN_MS),
      shiftedRecently: this.within("appleAds:shift", COOLDOWN_MS),
      negated: (adGroupId, text) => Boolean(store.cursor(`appleAds:neg:${adGroupId}:${text.toLowerCase()}`)),
    };
    const actions = decide(data, rates, { ...this.limits, payingLimits: this.payingLimits() }, memory).slice(0, this.limits.maxChangesPerDay);
    if (this.acting() && !dryRun) {
      await this.apply(actions, campaigns, result);
      for (const a of apps) store.deleteCursor(`appleAds:would:${a.adamId}`);
    } else {
      result.held.push(...actions.map(describe));
      if (!dryRun) for (const a of apps) store.setCursor(`appleAds:would:${a.adamId}`, JSON.stringify(actions.filter(x => x.adamId === a.adamId).map(describe)));
    }

    // The week the report shows: the 7 days to yesterday, with its sales (which lag a day or two).
    const weekStart = addDays(yesterday, -6);
    const week = new Map<string, Metrics>();
    for (const r of await api.report("campaigns", weekStart, yesterday)) {
      const adamId = String(r.meta.promotedObjectId ?? mine.find(c => c.id === Number(r.meta.id))?.adamId ?? "");
      week.set(adamId, add(week.get(adamId) ?? zero(), r.m));
    }
    const fresh = this.acting() && !dryRun && result.changes.length ? await api.campaigns().catch(() => campaigns) : campaigns;
    for (const a of apps) {
      const m = week.get(a.adamId) ?? zero();
      const sales = salesRecords(store, a.adamId, "day", weekStart, yesterday);
      const paying = sales.length ? this.newCustomers(a.adamId, weekStart, yesterday).paying : null;
      const downloads = sales.length ? sales.reduce((s, d) => s + d.r.downloads, 0) : null;
      const share = downloads ? Math.min(1, m.newDownloads / downloads) : null;
      const appCampaigns = fresh.filter(c => c.adamId === a.adamId && enabled(c));
      const appData = data.filter(d => d.campaign.adamId === a.adamId);
      const value: AppWeek = {
        from: weekStart, to: yesterday, spend: m.spend, installs: m.installs, taps: m.taps, paying, downloads,
        adPaying: paying !== null && share !== null ? paying * share : null,
        campaigns: appCampaigns.length, weeklyBudgets: appCampaigns.reduce((s, c) => s + weeklyBudget(c), 0),
        proposals: this.proposals(a.adamId, appData, mine.some(c => c.adamId === a.adamId), capState(fresh, this.limits.weeklyCap, this.limits.currency)),
      };
      if (!dryRun) store.setCursor(`appleAds:week:${a.adamId}`, JSON.stringify(value));
    }
  }

  /** Makes the actions, each checked against the cap when it could raise spend. */
  private async apply(actions: Action[], campaigns: Campaign[], result: PassResult): Promise<void> {
    const api = this.deps.api!;
    const { store } = this.deps;
    let current = campaigns;
    let refusedShift = false;
    for (const a of actions) {
      if (a.kind === "budget" && a.to > a.from && refusedShift) continue;
      try {
        if (raises(a)) {
          // The cap is checked against a fresh read, with this change applied, before anything that could raise spend.
          current = await api.campaigns();
          const after = capState(afterAction(current, a), this.limits.weeklyCap, this.limits.currency);
          if (!after.ok) {
            result.held.push(`${describe(a)}: refused, ${after.reason}`);
            this.warn(`[apple-ads] refused: ${describe(a)}: ${after.reason}`);
            continue;
          }
        }
        await this.perform(a);
        current = afterAction(current, a);
        if (a.kind === "cut-bid") store.setCursor(`appleAds:cut:${a.keywordId}`, this.now().toISOString());
        if (a.kind === "negative") store.setCursor(`appleAds:neg:${a.adGroupId}:${a.text.toLowerCase()}`, this.now().toISOString());
        if (a.kind === "budget") store.setCursor("appleAds:shift", this.now().toISOString());
        const text = describe(a);
        result.changes.push(text);
        this.record(a.adamId, text);
        this.log(`[apple-ads] ${this.name(a.adamId)}: ${text}`);
      } catch (error) {
        // A shift's cut that failed leaves its raise out, so the budget isn't only added to.
        if (a.kind === "budget" && a.to < a.from) refusedShift = true;
        const message = `${describe(a)}: ${(error as Error).message.slice(0, 300)}`;
        result.errors.push(message);
        this.warn(`[apple-ads] ${message}`);
      }
    }
  }

  private async perform(a: Action): Promise<void> {
    const api = this.deps.api!;
    switch (a.kind) {
      case "pause-campaign": return api.updateCampaign(a.campaignId, { status: "PAUSED" });
      case "enable-campaign": return api.updateCampaign(a.campaignId, { status: "ENABLED" });
      case "budget": return api.updateCampaign(a.campaignId, { dailyBudget: { value: { amount: a.to.toFixed(2), currency: a.currency } } });
      case "pause-adgroup": return api.updateAdGroup(a.adGroupId, { status: "PAUSED" });
      case "pause-keyword": return api.updateKeyword(a.keywordId, { status: "PAUSED" });
      case "cut-bid": return api.updateKeyword(a.keywordId, { bid: { amount: a.to.toFixed(2), currency: a.currency } });
      case "negative": return api.addNegativeKeyword(a.adGroupId, a.text);
    }
  }

  /** The owner enables a campaign (after a breach, say): only when the cap still holds with it on. */
  async enable(campaignId: number): Promise<string> {
    const api = this.deps.api;
    if (!api) throw new Error("Apple Ads isn't configured: set the ISOBOT_APPLE_ADS_* credentials in runner.env");
    const campaigns = await api.campaigns();
    const c = campaigns.find(x => x.id === campaignId && !x.deleted);
    if (!c) throw new Error(`no campaign ${campaignId}`);
    if (enabled(c)) return `"${c.name}" is already enabled`;
    const a: Action = { kind: "enable-campaign", adamId: c.adamId, campaignId: c.id, name: c.name, reason: "by the owner" };
    const after = capState(afterAction(campaigns, a), this.limits.weeklyCap, this.limits.currency);
    if (!after.ok) throw new Error(`not enabled: ${after.reason}`);
    await this.perform(a);
    this.record(c.adamId, describe(a));
    return `enabled "${c.name}": weekly budgets now ${usd(after.total)} of ${usd(this.limits.weeklyCap)}`;
  }

  /** The owner pauses a campaign. */
  async pause(campaignId: number): Promise<string> {
    const api = this.deps.api;
    if (!api) throw new Error("Apple Ads isn't configured: set the ISOBOT_APPLE_ADS_* credentials in runner.env");
    const c = (await api.campaigns()).find(x => x.id === campaignId && !x.deleted);
    if (!c) throw new Error(`no campaign ${campaignId}`);
    if (!enabled(c)) return `"${c.name}" is already paused`;
    const a: Action = { kind: "pause-campaign", adamId: c.adamId, campaignId: c.id, name: c.name, reason: "by the owner" };
    await this.perform(a);
    this.record(c.adamId, describe(a));
    return `paused "${c.name}"`;
  }

  /**
   * The app's new paying users over [from, to] and what their first payments brought in (USD after commission): trials
   * that converted, subscriptions without a trial, and lifetime unlocks. Counted from Apple's subscription events: its
   * Sales reports call the first payment after a trial a renewal. Later renewals are left out, so the value is a floor.
   */
  newCustomers(adamId: string, from: string, to: string): { paying: number; value: number } {
    const { store } = this.deps;
    // What one period of each plan brings in, from the newest day someone paid for it.
    const charge = new Map<string, number>();
    for (const { s } of subsSnapshots(store, adamId)) for (const p of s.plans) if (p.paid > 0 && perMonth(p.period)) charge.set(`${p.name}|${p.period}`, p.monthly / p.paid / perMonth(p.period));
    let paying = 0, value = 0;
    for (const { r } of salesRecords(store, adamId, "day", from, to)) {
      paying += r.lifetime;
      value += r.proceeds.lifetime;
    }
    for (const { day, e } of eventDays(store, adamId, from)) {
      if (day > to) continue;
      for (const p of e.plans) {
        paying += p.converted + p.newPaid;
        value += (p.converted + p.newPaid) * (charge.get(`${p.name}|${p.period}`) ?? 0);
      }
    }
    return { paying, value };
  }

  /** The 28 days the paid rate and the value of a paying user are read from (the newest days' reports may be missing). */
  private rateDays(): [string, string] {
    const to = addDays(isoDay(this.now()), -2);
    return [addDays(to, -27), to];
  }

  /** New paying users per first download over 28 days, or null with too little to go on. */
  paidRate(adamId: string): number | null {
    const [from, to] = this.rateDays();
    const downloads = salesRecords(this.deps.store, adamId, "day", from, to).reduce((s, d) => s + d.r.downloads, 0);
    const { paying } = this.newCustomers(adamId, from, to);
    return downloads >= 20 && paying > 0 ? paying / downloads : null;
  }

  /** Each app's limit per paying user: `maxCostShare` of what one's first payment brings in. Apps with under 5 are left out. */
  payingLimits(): Map<string, number> {
    const [from, to] = this.rateDays();
    return new Map(this.apps().flatMap(a => {
      const { paying, value } = this.newCustomers(a.adamId, from, to);
      return paying >= 5 && value > 0 ? [[a.adamId, round2((value / paying) * this.limits.maxCostShare)] as const] : [];
    }));
  }

  /** What needs the owner's OK: keyword sets from the ASO train, custom product pages, a first campaign. Never made by isobot. */
  private proposals(adamId: string, data: CampaignData[], hasCampaign: boolean, cap: CapState): string[] {
    const out: string[] = [];
    const targeted = new Set(data.flatMap(d => d.keywords.map(k => k.text.toLowerCase())));
    const phrases = this.asoPhrases(adamId).filter(p => !targeted.has(p.text.toLowerCase())).slice(0, 8);
    if (!hasCampaign) {
      const room = Math.max(0, this.limits.weeklyCap - cap.total);
      out.push(room >= 7
        ? `a first Search Results campaign (US), up to ${usd(Math.floor(room / 7))} a day (what the cap has left)${phrases.length ? ", with the keyword set below" : ""}`
        : `a first campaign, once the cap has room (${usd(room)} a week left)`);
    }
    if (phrases.length) out.push(`keyword set (exact match) from ASO phrases that rank outside the top 10: ${phrases.map(p => `\`${p.text}\` (demand ${Math.round(p.volume)}, ${p.rank === null ? "unranked" : `#${p.rank}`})`).join(", ")}`);
    // An ad group whose taps rarely install: its keywords' intent isn't what the default product page shows.
    const all = data.reduce((s, d) => add(s, d.m), zero());
    const appRate = all.taps ? all.installs / all.taps : 0;
    for (const d of data) {
      for (const g of d.adGroups) {
        if (g.status !== "ENABLED" || g.m.taps < 20 || !appRate || g.m.installs / g.m.taps >= appRate / 2) continue;
        const top = d.keywords.filter(k => k.adGroupId === g.id).sort((a, b) => b.m.taps - a.m.taps).slice(0, 3).map(k => `\`${k.text}\``);
        out.push(`a custom product page for ad group "${g.name}" in "${d.campaign.name}": ${Math.round((g.m.installs / g.m.taps) * 100)}% of taps install against ${Math.round(appRate * 100)}% for the app${top.length ? `; built around ${top.join(", ")}` : ""}`);
      }
    }
    return out;
  }

  /** The ASO train's newest measured phrases for the app (US) with real demand that rank outside the top 10, most demand first. */
  private asoPhrases(adamId: string): { text: string; rank: number | null; volume: number }[] {
    const prefix = `aso:${adamId}:day:`;
    const latest = this.deps.store.cursorsWithPrefix(prefix).at(-1);
    if (!latest) return [];
    let snap: Record<string, [number | null, number | null]>;
    try { snap = JSON.parse(latest.value) as typeof snap; } catch { return []; }
    return Object.entries(snap).flatMap(([key, [rank, volume]]) => {
      const [storefront, text] = [key.slice(0, key.indexOf("|")), key.slice(key.indexOf("|") + 1)];
      return storefront === "us" && text && volume !== null && volume >= MIN_DEMAND && (rank === null || rank > 10) ? [{ text, rank, volume }] : [];
    }).sort((a, b) => b.volume - a.volume);
  }

  private within(key: string, ms: number): boolean {
    const at = Date.parse(this.deps.store.cursor(key) ?? "");
    return Number.isFinite(at) && this.now().getTime() - at < ms;
  }

  private record(adamId: string | null, text: string): void {
    const now = this.now().getTime();
    const kept = this.changes().filter(c => now - Date.parse(c.at) < CHANGES_KEEP_MS);
    this.deps.store.setCursor("appleAds:changes", JSON.stringify([...kept, { at: this.now().toISOString(), adamId, text }]));
    this.deps.store.event(null, "apple_ads_change", `${adamId ? `${this.name(adamId)}: ` : ""}${text}`);
  }

  changes(): Change[] {
    try {
      const value = JSON.parse(this.deps.store.cursor("appleAds:changes") ?? "[]") as unknown;
      return Array.isArray(value) ? value.filter((c): c is Change => typeof c?.at === "string" && typeof c?.text === "string") : [];
    } catch {
      return [];
    }
  }

  private week(adamId: string): AppWeek | null {
    try { return JSON.parse(this.deps.store.cursor(`appleAds:week:${adamId}`) ?? "null") as AppWeek | null; } catch { return null; }
  }

  /** The numbers part of an app's week: spend, installs, paying users and the costs per each. */
  private numbers(w: AppWeek): string {
    const cpi = w.installs ? `, ${usd(w.spend / w.installs)} per install` : "";
    const paying = w.adPaying === null ? "paying users: no sales data yet"
      : `~${w.adPaying.toFixed(1)} paying users (est., ${w.paying} for the app)${w.adPaying > 0 ? `, ${usd(w.spend / w.adPaying)} per paying user` : ""}`;
    return `${usd(w.spend)} spent, ${w.installs} installs${cpi}; ${paying}`;
  }

  /** The app's Apple Ads section for its Monday ASO report: the week's numbers, isobot's changes, and proposals. Null when it has none. */
  weekLine(adamId: string): string | null {
    if (!this.enabled()) return null;
    const w = this.week(adamId);
    if (!w) return null;
    const since = this.now().getTime() - 7 * DAY_MS;
    const changes = this.changes().filter(c => c.adamId === adamId && Date.parse(c.at) >= since).map(c => c.text);
    let would: string[] = [];
    try { would = JSON.parse(this.deps.store.cursor(`appleAds:would:${adamId}`) ?? "[]") as string[]; } catch { /* none */ }
    const lines = [
      `💰 **${this.name(adamId)} Apple Ads**, ${w.from} to ${w.to}: ${this.numbers(w)}. ${w.campaigns} campaign${w.campaigns === 1 ? "" : "s"} on, ${usd(w.weeklyBudgets)} a week in budgets.`,
      changes.length ? `**isobot changed** (${changes.length})\n${changes.slice(0, 15).map(c => `• ${c}`).join("\n")}` : "isobot changed nothing this week.",
      ...(would.length ? [`**Would change** (${this.modeText()})\n${would.slice(0, 10).map(c => `• ${c}`).join("\n")}`] : []),
      ...(w.proposals.length ? [`**Proposals** (need your OK; isobot doesn't make these)\n${w.proposals.map(p => `• ${p}`).join("\n")}`] : []),
    ];
    return lines.join("\n").slice(0, 1900);
  }

  /** The org summary on the ASO report's weekday: spend against the cap, per-app numbers and the mode. */
  private async summary(campaigns: Campaign[]): Promise<void> {
    const aso = this.deps.config.aso;
    const weekday = aso?.reportWeekday === undefined ? 1 : aso.reportWeekday;
    const now = this.now();
    const today = localDay(now);
    if (weekday === null || now.getDay() !== weekday || now.getHours() < (aso?.hours ?? [8, 22])[0] || this.deps.store.cursor("appleAds:report") === today) return;
    this.deps.store.setCursor("appleAds:report", today);
    await this.deps.notify(this.summaryText(campaigns));
  }

  summaryText(campaigns: Campaign[]): string {
    const cap = capState(campaigns, this.limits.weeklyCap, this.limits.currency);
    const weeks = this.apps().map(a => ({ a, w: this.week(a.adamId) }));
    const spend = weeks.reduce((s, x) => s + (x.w?.spend ?? 0), 0);
    const since = this.now().getTime() - 7 * DAY_MS;
    const changes = this.changes().filter(c => Date.parse(c.at) >= since);
    return [
      `💰 **Apple Ads week**: ${usd(spend)} spent. Weekly budgets ${usd(cap.total)} of the ${usd(this.limits.weeklyCap)} cap (${campaigns.filter(enabled).length} campaigns on). Mode: ${this.modeText()}.`,
      ...weeks.map(({ a, w }) => `- ${this.name(a.adamId)}: ${w ? this.numbers(w) : "no numbers yet"}`),
      `${changes.length} change${changes.length === 1 ? "" : "s"} by isobot in the last 7 days; each app's ASO report lists them, with proposals.`,
    ].join("\n");
  }

  /** For `apple-ads status`: the mode, the cap and every campaign with its weekly budget. */
  async status(): Promise<string[]> {
    const lines = [`Mode: ${this.modeText()}. Cap ${usd(this.limits.weeklyCap)} a week (${this.limits.currency}).`];
    if (!this.deps.api) return [...lines, "No credentials: set the ISOBOT_APPLE_ADS_* variables in runner.env."];
    const own = this.payingLimits();
    for (const a of this.apps()) {
      const rate = this.paidRate(a.adamId);
      const limit = Math.min(own.get(a.adamId) ?? Infinity, this.limits.maxCostPerPayingUser);
      lines.push(`${this.name(a.adamId)} limit: ${rate ? `${usd(limit)} per paying user, about ${usd(limit * rate)} per install` : `${usd(this.limits.maxCostPerInstall)} per install`}`);
    }
    const id = await this.deps.api.adAccount();
    const others = (await this.deps.api.accounts()).filter(a => a.id !== id);
    lines.push(`Ad account ${id}.${others.length ? ` ⚠️ The cap doesn't cover the other ad accounts: ${others.map(a => `${a.id} ${a.name}`).join(", ")}.` : ""}`);
    const campaigns = await this.deps.api.campaigns();
    const cap = capState(campaigns, this.limits.weeklyCap, this.limits.currency);
    lines.push(`Weekly budgets of enabled campaigns: ${usd(cap.total)}${cap.ok ? "" : ` (breach: ${cap.reason})`}`);
    for (const c of campaigns.filter(x => !x.deleted)) {
      lines.push(`${c.id} ${c.name} (${this.name(c.adamId)}): ${c.status}, ${c.dailyBudget !== null ? `${usd(c.dailyBudget)} a day` : "no budget"}`);
    }
    const recent = this.changes().slice(-10);
    if (recent.length) lines.push("Recent changes:", ...recent.map(c => `${c.at.slice(0, 16)} ${c.adamId ? `${this.name(c.adamId)}: ` : ""}${c.text}`));
    return lines;
  }
}

const zero = (): Metrics => ({ spend: 0, installs: 0, newDownloads: 0, taps: 0, impressions: 0 });
const add = (a: Metrics, b: Metrics): Metrics => ({ spend: a.spend + b.spend, installs: a.installs + b.installs, newDownloads: a.newDownloads + b.newDownloads, taps: a.taps + b.taps, impressions: a.impressions + b.impressions });
