import { createHash } from "node:crypto";
import type { CheckInAnalytics } from "./analytics.js";
import { areaOn, type RunnerConfig, type SearchConsoleSite } from "./config.js";
import type { GoogleJson } from "./crashes.js";
import type { GitHubApi } from "./github.js";
import { GoogleApiError, SITE_VERIFICATION_SCOPE, WEBMASTERS_SCOPE, type Fetch } from "./google.js";
import type { Store } from "./store.js";

/**
 * Search Console reconcile (docs/search-console.md): makes each configured site's Search Console match the config,
 * with the ASO service account. For each `sites` entry it verifies ownership with a FILE token once the site serves
 * the file, adds the owner (ISOBOT_GSC_OWNER) to the verified resource, adds the property and submits the sitemaps.
 * Each `removeSitemaps` entry is deleted from its property. Every step reads first and writes only what's missing,
 * so a second run makes no writes.
 *
 * It runs after a merge in a site's repository (retried for a few hours, until the site's deploy serves the
 * verification file) and once a day as a sweep. An entry that is fully done is recorded and skipped, except for one
 * sitemap list call in the daily sweep. Changes are commented on the repository's newest merged PR, or go to the
 * daily check-in when there is none. Errors only go to the runner log.
 */

const WEBMASTERS = "https://www.googleapis.com/webmasters/v3";
const VERIFICATION = "https://www.googleapis.com/siteVerification/v1";
/** How often the runner calls tick(); also how often a merge's pending entry is retried. */
export const SEARCH_CONSOLE_POLL_MS = 10 * 60_000;
const SWEEP_MS = 24 * 3_600_000;
/** How long after a merge its entries are retried: long enough for the site's deploy to serve the file. */
const MERGE_WATCH_MS = 6 * 3_600_000;
/** Merged PRs this recent can carry the report comment. */
const PR_WINDOW_MS = 30 * 86_400_000;
const DIGEST_KEEP_MS = 3 * 86_400_000;

const SWEEP_KEY = "searchConsole:sweep";
const DIGEST_KEY = "searchConsole:digest";
const siteKey = (site: string) => `searchConsole:site:${site}`;
const removeKey = (property: string, sitemap: string) => `searchConsole:remove:${property} ${sitemap}`;
const mergeKey = (repo: string) => `searchConsole:merge:${repo.toLowerCase()}`;

export interface SearchConsoleDeps {
  config: RunnerConfig;
  store: Store;
  google: GoogleJson;
  /** Plain HTTP, for reading the verification file the site serves. */
  fetch: Fetch;
  github: Pick<GitHubApi, "comment"> & Required<Pick<GitHubApi, "mergedPulls">>;
  /** ISOBOT_GSC_OWNER: the person added as an owner of each verified site. Lives only in runner.env. */
  owner?: string | null;
  warn?(message: string): void;
  log?(message: string): void;
  now?(): Date;
}

export interface SearchConsoleResult {
  /** What changed, one line each. */
  changes: string[];
  /** Entries left waiting for the site to serve its verification file. */
  waiting: string[];
  /** Entries that failed, with the reason (also in the runner log). */
  errors: string[];
}

interface WebResource { id?: string; site?: { type?: string; identifier?: string }; owners?: string[] }

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const enc = encodeURIComponent;

export class SearchConsole {
  private readonly warn: (message: string) => void;
  private readonly log: (message: string) => void;

  constructor(private deps: SearchConsoleDeps) {
    this.warn = deps.warn ?? (m => console.warn(m));
    this.log = deps.log ?? (m => console.log(m));
  }

  private now(): Date { return this.deps.now?.() ?? new Date(); }
  private get sites(): SearchConsoleSite[] { return (this.deps.config.searchConsole?.sites ?? []).filter(s => areaOn(this.deps.config, s.repo, "seo")); }
  private get removals() { return this.deps.config.searchConsole?.removeSitemaps ?? []; }

  enabled(): boolean {
    return Boolean(this.deps.config.searchConsole) && (this.sites.length > 0 || this.removals.length > 0);
  }

  private owner(): string | null { return this.deps.owner?.trim() || null; }

  /** What "done" means for an entry: its config and the owner's address (hashed: the store's cursors are shared). */
  private fingerprint(entry: SearchConsoleSite): string {
    const owner = this.owner();
    return createHash("sha256").update(JSON.stringify({
      site: entry.site, verify: entry.verify ?? null, sitemaps: [...entry.sitemaps ?? []].sort(), owner: owner ? owner.toLowerCase() : null,
    })).digest("hex").slice(0, 16);
  }

  private done(entry: SearchConsoleSite): boolean {
    return this.deps.store.cursor(siteKey(entry.site)) === this.fingerprint(entry);
  }

  /** A merge in `owner/repo`: its entries that aren't done yet are tried on the next ticks, for a few hours. */
  merged(owner: string, repo: string): void {
    const name = `${owner}/${repo}`;
    if (!this.enabled() || !this.sites.some(s => same(s.repo, name) && !this.done(s))) return;
    this.deps.store.setCursor(mergeKey(name), this.now().toISOString());
  }

  /**
   * One pass: the daily sweep when it's due (or `force`), else the entries of repositories merged in the last few
   * hours. Never throws; each entry's error is logged and the rest carry on.
   */
  async tick(force = false): Promise<SearchConsoleResult> {
    const result: SearchConsoleResult = { changes: [], waiting: [], errors: [] };
    if (!this.enabled()) return result;
    const { store } = this.deps;
    const now = this.now().getTime();
    const lastSweep = Date.parse(store.cursor(SWEEP_KEY) ?? "");
    const sweep = force || !Number.isFinite(lastSweep) || now - lastSweep >= SWEEP_MS;
    const merging = new Set<string>();
    for (const { key, value } of store.cursorsWithPrefix("searchConsole:merge:")) {
      if (now - Date.parse(value) < MERGE_WATCH_MS) merging.add(key.slice("searchConsole:merge:".length));
      else store.deleteCursor(key);
    }
    const sites = sweep ? this.sites : this.sites.filter(s => merging.has(s.repo.toLowerCase()));
    if (!sites.length && !sweep) return result;
    if (sweep) store.setCursor(SWEEP_KEY, this.now().toISOString());

    const run = new Run(this.deps.google, this.deps.fetch);
    const byRepo = new Map<string, string[]>();
    const report = (repo: string | undefined, line: string) => {
      result.changes.push(line);
      const key = repo ?? "";
      byRepo.set(key, [...byRepo.get(key) ?? [], line]);
    };
    let warnedOwner = false;

    for (const entry of sites) {
      try {
        const done = this.done(entry);
        if (done && !(await run.sitemapsListed(entry))) {
          this.log(`[search-console] ${entry.site}: a sitemap is no longer listed; reconciling again`);
        } else if (done) {
          continue;
        }
        const owner = this.owner();
        if (!owner && entry.verify && !warnedOwner) {
          warnedOwner = true;
          this.warn("[search-console] ISOBOT_GSC_OWNER isn't set in runner.env, so verified sites aren't added to your Search Console");
        }
        const outcome = await this.reconcile(run, entry, owner, line => report(entry.repo, line));
        if (outcome === "waiting") {
          result.waiting.push(entry.site);
          this.log(`[search-console] ${entry.site}: waiting for verification file`);
          continue;
        }
        store.setCursor(siteKey(entry.site), this.fingerprint(entry));
        store.deleteCursor(mergeKey(entry.repo));
      } catch (error) {
        const message = (error as Error).message;
        result.errors.push(`${entry.site}: ${message}`);
        this.warn(`[search-console] ${entry.site}: ${message.slice(0, 400)}`);
      }
    }

    for (const r of this.removals) {
      const key = removeKey(r.property, r.sitemap);
      if (store.cursor(key) && !sweep) continue;
      try {
        const listed = await run.sitemaps(r.property);
        if (listed.some(p => same(p, r.sitemap))) {
          try {
            await run.write("DELETE", `${WEBMASTERS}/sites/${enc(r.property)}/sitemaps/${enc(r.sitemap)}`);
            report(r.repo, `removed the sitemap ${r.sitemap} from ${r.property}`);
          } catch (error) {
            if (!(error instanceof GoogleApiError && error.status === 404)) throw error;
          }
        }
        store.setCursor(key, this.now().toISOString());
      } catch (error) {
        const message = (error as Error).message;
        result.errors.push(`${r.property} ${r.sitemap}: ${message}`);
        this.warn(`[search-console] removing ${r.sitemap} from ${r.property}: ${message.slice(0, 400)}`);
      }
    }

    for (const [repo, lines] of byRepo) await this.publish(repo || null, lines);
    return result;
  }

  /** Verify, add the owner, add the property, submit the sitemaps. "waiting" when the site doesn't serve the file yet. */
  private async reconcile(run: Run, entry: SearchConsoleSite, owner: string | null, report: (line: string) => void): Promise<"done" | "waiting"> {
    const site = entry.site;
    let resource = (await run.resources()).find(r => same(r.site?.identifier ?? "", site)) ?? null;
    if (!resource && entry.verify === "FILE") {
      const token = await run.google.json(SITE_VERIFICATION_SCOPE, `${VERIFICATION}/token`, {
        method: "POST", body: { site: { type: "SITE", identifier: site }, verificationMethod: "FILE" },
      }) as { token?: string } | null;
      const file = token?.token;
      if (!file || !/^[\w.-]+$/.test(file)) throw new Error("Site Verification returned no FILE token");
      if (!(await run.serves(`${site}${file}`, `google-site-verification: ${file}`))) return "waiting";
      resource = await run.write("POST", `${VERIFICATION}/webResource?verificationMethod=FILE`, { site: { type: "SITE", identifier: site } }, SITE_VERIFICATION_SCOPE) as WebResource;
      report(`verified ${site} (file ${file})`);
    }
    if (resource && owner && !(resource.owners ?? []).some(o => same(o, owner))) {
      if (!resource.id) throw new Error("Site Verification returned the resource without an id");
      await run.write("PUT", `${VERIFICATION}/webResource/${enc(resource.id)}`,
        { site: resource.site ?? { type: "SITE", identifier: site }, owners: [...resource.owners ?? [], owner] }, SITE_VERIFICATION_SCOPE);
      report(`added the owner to ${site}`);
    }
    if (!(await run.properties()).some(p => same(p, site))) {
      await run.write("PUT", `${WEBMASTERS}/sites/${enc(site)}`);
      report(`added the Search Console property ${site}`);
    }
    const listed = await run.sitemaps(site);
    for (const sitemap of entry.sitemaps ?? []) {
      if (listed.some(p => same(p, sitemap))) continue;
      await run.write("PUT", `${WEBMASTERS}/sites/${enc(site)}/sitemaps/${enc(sitemap)}`);
      report(`submitted the sitemap ${sitemap}`);
    }
    return "done";
  }

  /** Changes go on the repository's newest merged PR, else (or when that fails) into the daily check-in. */
  private async publish(repo: string | null, lines: string[]): Promise<void> {
    for (const line of lines) this.log(`[search-console] ${repo ? `${repo}: ` : ""}${line}`);
    if (repo) {
      const [owner, name] = repo.split("/");
      try {
        const since = new Date(this.now().getTime() - PR_WINDOW_MS).toISOString();
        const newest = (await this.deps.github.mergedPulls(owner, name, since)).sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))[0];
        if (newest) {
          await this.deps.github.comment(owner, name, newest.number, `🔎 **Search Console**\n${lines.map(l => `- ${l}`).join("\n")}`);
          return;
        }
      } catch (error) {
        this.warn(`[search-console] couldn't comment on ${repo}: ${(error as Error).message.slice(0, 200)}`);
      }
    }
    const now = this.now().getTime();
    const kept = this.digest().filter(d => now - Date.parse(d.at) < DIGEST_KEEP_MS);
    const at = this.now().toISOString();
    this.deps.store.setCursor(DIGEST_KEY, JSON.stringify([...kept, ...lines.map(text => ({ at, text: repo ? `${repo}: ${text}` : text }))]));
  }

  private digest(): { at: string; text: string }[] {
    try {
      const value = JSON.parse(this.deps.store.cursor(DIGEST_KEY) ?? "[]") as unknown;
      return Array.isArray(value) ? value.filter((d): d is { at: string; text: string } => typeof d?.at === "string" && typeof d?.text === "string") : [];
    } catch {
      return [];
    }
  }

  /** One line per entry: done, or still to do (and since when a merge has it retried). */
  status(): string[] {
    const { store } = this.deps;
    const merging = new Map(store.cursorsWithPrefix("searchConsole:merge:").map(c => [c.key.slice("searchConsole:merge:".length), c.value]));
    const lines = this.sites.map(s => `${s.site} (${s.repo}): ${this.done(s) ? "done" : "to do"}${merging.has(s.repo.toLowerCase()) ? `, retried since the merge at ${merging.get(s.repo.toLowerCase())}` : ""}`);
    for (const r of this.removals) lines.push(`remove ${r.sitemap} from ${r.property}: ${store.cursor(removeKey(r.property, r.sitemap)) ? "done" : "to do"}`);
    const sweep = store.cursor(SWEEP_KEY);
    lines.push(sweep ? `Last sweep: ${sweep}` : "No sweep yet.");
    return lines;
  }

  /** The check-in's Search Console section: changes of the last day that had no PR to go on. Each one posts the check-in. */
  checkIn(): CheckInAnalytics {
    const now = this.now().getTime();
    return { lines: [], flags: this.digest().filter(d => now - Date.parse(d.at) < 86_400_000).map(d => `🔎 ${d.text}`) };
  }
}

/** One pass's API calls, with the list calls cached so each is read once. */
class Run {
  private resourceList: Promise<WebResource[]> | null = null;
  private propertyList: Promise<string[]> | null = null;
  private sitemapLists = new Map<string, Promise<string[]>>();

  constructor(readonly google: GoogleJson, private fetchFn: Fetch) {}

  resources(): Promise<WebResource[]> {
    return this.resourceList ??= this.google.json(SITE_VERIFICATION_SCOPE, `${VERIFICATION}/webResource`)
      .then(r => (r as { items?: WebResource[] } | null)?.items ?? []);
  }

  properties(): Promise<string[]> {
    return this.propertyList ??= this.google.json(WEBMASTERS_SCOPE, `${WEBMASTERS}/sites`)
      .then(r => ((r as { siteEntry?: { siteUrl?: string }[] } | null)?.siteEntry ?? []).map(s => s.siteUrl ?? ""));
  }

  sitemaps(property: string): Promise<string[]> {
    let list = this.sitemapLists.get(property);
    if (!list) {
      list = this.google.json(WEBMASTERS_SCOPE, `${WEBMASTERS}/sites/${enc(property)}/sitemaps`)
        .then(r => ((r as { sitemap?: { path?: string }[] } | null)?.sitemap ?? []).map(s => s.path ?? ""));
      this.sitemapLists.set(property, list);
    }
    return list;
  }

  /** The daily sweep's cheap check of a done entry: are its sitemaps still listed (and the property still readable)? */
  async sitemapsListed(entry: SearchConsoleSite): Promise<boolean> {
    try {
      const listed = await this.sitemaps(entry.site);
      return (entry.sitemaps ?? []).every(s => listed.some(p => same(p, s)));
    } catch (error) {
      if (error instanceof GoogleApiError && (error.status === 403 || error.status === 404)) return false;
      throw error;
    }
  }

  /** Whether the site serves the verification file with the expected body. */
  async serves(url: string, expected: string): Promise<boolean> {
    try {
      const res = await this.fetchFn(url);
      return res.ok && (await res.text()).includes(expected);
    } catch {
      return false;
    }
  }

  /** A write; it invalidates the cached lists it could change. */
  async write(method: string, url: string, body?: unknown, scope = WEBMASTERS_SCOPE): Promise<unknown> {
    const result = await this.google.json(scope, url, { method, ...(body !== undefined ? { body } : {}) });
    if (scope === WEBMASTERS_SCOPE) { this.propertyList = null; this.sitemapLists.clear(); }
    else this.resourceList = null;
    return result;
  }
}
