import type { AppFacts, StoreApp } from "./appScan.js";
import { appFill, START } from "./appFill.js";
import { configuredRepos, type AppScanConfig, type RunnerConfig, type SwitchArea } from "./config.js";
import { localDay } from "./content.js";
import type { FillEdit } from "./managedEdit.js";
import type { Store } from "./store.js";

/**
 * The nightly app scan (docs/runner.md, "The nightly scan"): every managed app is scanned again (appScan.ts), so a new
 * store listing, site, recorded test or Discord channel shows up in `runner managed` as an area to add, without asking.
 *
 * It only suggests. What a night found is kept as facts, and the suggestions are worked out from them against the live
 * config whenever they're shown, so one goes away as soon as the area is set up, switched off or marked as not fitting.
 * No model is called and no repository is changed.
 */
export const factsKey = (repo: string) => `app-scan:facts:${repo.toLowerCase()}`;
const seenKey = (repo: string) => `app-scan:seen:${repo.toLowerCase()}`;
const NIGHT_KEY = "app-scan:night";

/** Something the scan found that an area could manage. */
export interface Found {
  /** What was found, in a few words. */
  why: string;
  /** Its whole setup, when the scan is enough for it. Without one, isobot has to write the setup. */
  fill?: FillEdit;
  /** What's known for that setup, to start the owner's answer with. */
  text?: string;
}

const BLOCK = { pricing: "pricing", parity: "parity", site: "siteAudit", e2e: "e2eNightly", discordPosts: "betas" } as const;

/** What `facts` could add. Areas that are already set up may be among them: the caller knows which those are. */
export function candidates(facts: AppFacts, config: RunnerConfig): Partial<Record<SwitchArea, Found>> {
  const policy = Object.entries(config.repos).find(([name]) => name.toLowerCase() === facts.repo.toLowerCase())?.[1] ?? {};
  const owner = facts.ios?.app && config.appStore?.apps[facts.ios.app.id];
  const ios = owner && owner.toLowerCase() !== facts.repo.toLowerCase() ? undefined : facts.ios?.app;
  const play = facts.android?.app;
  const stores = [ios && `App Store ${ios.name}`, play && `Google Play ${play.id}`].filter(Boolean).join(", ");
  const host = facts.sites[0]?.host;
  const out: Partial<Record<SwitchArea, Found>> = {};
  if (ios) out.ios = { why: stores.split(", Google Play")[0], text: ios.id };
  if (play) out.play = { why: `Google Play ${play.id}`, text: play.id };
  if (stores) out.aso = { why: stores, text: [ios?.id, play?.id].filter(Boolean).join(" ") };
  if (host) {
    out.seo = { why: host, text: host };
    out.aeo = { why: host, text: host };
    if (config.siteAudit) out.site = { why: host, text: host };
  }
  if (facts.discord) out.discordRead = { why: `the Discord category ${facts.discord.name}`, text: facts.discord.name };
  if (facts.discord?.overview && ios) out.discordOverview = { why: "its #overview channel", text: `#overview ${facts.discord.overview}` };
  if (facts.e2e && (ios || play)) out.e2e = { why: `${facts.e2e} recorded test${facts.e2e === 1 ? "" : "s"}` };

  const fill = appFill(facts, config);
  const why: Partial<Record<SwitchArea, string>> = {
    crashes: ios ? `App Store ${ios.name}` : undefined, pricing: stores, site: host, e2e: out.e2e?.why, discordPosts: "its #updates channel",
    parity: "its own iOS and Android code",
  };
  // Growth needs pricing first, and is one switch after that.
  for (const area of Object.keys(fill?.modes ?? {}).filter(a => a !== "growth") as SwitchArea[]) {
    const block = BLOCK[area as keyof typeof BLOCK] as keyof FillEdit["blocks"] | undefined;
    out[area] = {
      why: why[area] || "found by the scan",
      fill: {
        kind: "fill", repo: facts.repo, picked: true, modes: { [area]: START[area] ?? "on" },
        blocks: block ? { [block]: fill!.blocks[block] } : {}, ...(area === "crashes" ? { appStoreId: fill!.appStoreId } : {}),
      },
    };
  }
  for (const area of [...policy.off ?? [], ...policy.never ?? []]) delete out[area];
  return out;
}

export interface StoreLists { apple: StoreApp[]; google: StoreApp[] }

export interface AppRescanDeps {
  config: RunnerConfig;
  store: Store;
  /** Both store accounts' apps. Throws when either can't be read: an app missing from a failed read isn't gone. */
  lists(): Promise<StoreLists>;
  scan(repo: string, lists: StoreLists): Promise<AppFacts>;
  /** Areas that can be added to each app now, by repository (managedSnapshot's `found`). */
  found(): { repo: string; name: string; found: Partial<Record<SwitchArea, Found>> }[];
  areaName(area: SwitchArea): string;
  notify(text: string): Promise<unknown>;
  now?(): Date;
}

export interface RescanResult { scanned: string[]; failed: { repo: string; error: string }[]; added: { repo: string; area: SwitchArea; why: string }[] }

export class AppRescan {
  constructor(private deps: AppRescanDeps) {}

  get limits(): Required<AppScanConfig> { return { hours: [1, 7], ...this.deps.config.appScan }; }

  enabled(): boolean { return Boolean(this.deps.config.appScan); }

  repos(): string[] { return configuredRepos(this.deps.config).map(r => `${r.owner}/${r.repo}`); }

  /** Scans every app once a night. `force` scans now; `only` picks one app and leaves the night's pass due. */
  async tick(force = false, only?: string): Promise<RescanResult | null> {
    const { store } = this.deps;
    const now = this.deps.now?.() ?? new Date();
    const [from, to] = this.limits.hours;
    const night = localDay(now);
    const started = Date.now();
    if (!force && (now.getHours() < from || now.getHours() >= to || store.cursor(NIGHT_KEY) === night)) return null;
    const repos = this.repos().filter(r => !only || r.toLowerCase() === only.toLowerCase());
    if (only && !repos.length) throw new Error(`${only} isn't managed`);
    // Before the night is marked: an unreadable store is tried again at the next look.
    const lists = await this.deps.lists();
    if (!only) store.setCursor(NIGHT_KEY, night);
    const result: RescanResult = { scanned: [], failed: [], added: [] };
    for (const repo of repos) {
      try {
        store.setCursor(factsKey(repo), JSON.stringify(await this.deps.scan(repo, lists)));
        result.scanned.push(repo);
      } catch (error) {
        // The last good scan stays.
        result.failed.push({ repo, error: (error as Error).message.slice(0, 300) });
      }
    }
    const scanned = new Set(result.scanned.map(r => r.toLowerCase()));
    const lines: string[] = [];
    for (const { repo, name, found } of this.deps.found().filter(t => scanned.has(t.repo.toLowerCase()))) {
      const before = store.cursor(seenKey(repo));
      const seen = JSON.parse(before || "[]") as string[];
      const fresh = (Object.keys(found) as SwitchArea[]).filter(a => !seen.includes(a));
      if (before === null || fresh.length) store.setCursor(seenKey(repo), JSON.stringify([...seen, ...fresh]));
      // An app's first scan finds what was always there: the board shows it, and only what comes later is news.
      if (before === null || !fresh.length) continue;
      result.added.push(...fresh.map(area => ({ repo, area, why: found[area]!.why })));
      lines.push(`**${name}**: ${fresh.map(a => `${this.deps.areaName(a)} (${found[a]!.why})`).join(", ")}`);
    }
    store.event(null, "app_scan", `${result.scanned.length} scanned, ${result.failed.length} failed, ${result.added.length} new to add in ${Math.round((Date.now() - started) / 1000)} s${result.failed.length ? `; ${result.failed[0].repo}: ${result.failed[0].error}` : ""}`);
    if (lines.length) {
      const text = `🧩 **New to manage**\n${lines.join("\n")}\nIn Managed Apps they show as \`+ add\`: Space adds one, \`s\` saves.`;
      await this.deps.notify(text.length > 1900 ? `${text.slice(0, 1899)}…` : text).catch(() => undefined);
    }
    return result;
  }
}
