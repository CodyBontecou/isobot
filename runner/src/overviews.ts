import type { AscRun } from "./analytics.js";
import { configuredRepos, policyFor, type RunnerConfig } from "./config.js";
import { recordDone, recordFailed } from "./discordRecords.js";
import { overviewMessage, type OtherApp, type OverviewApp } from "./overview.js";
import type { Store } from "./store.js";
import { compareVersions } from "./train.js";

/**
 * Keeps one message about each app current in its `#overview` channel (a repo's `overview` in config).
 *
 * Every 30 minutes the version on sale on the App Store is read for each app. When the message built from it, the
 * config and the other apps differs from the one that's up, that message is edited, or posted the first time. An app
 * that isn't on the App Store yet gets its message once it is, and only then is listed under the others.
 */

const EVERY_MS = 30 * 60_000;

export interface OverviewsDeps {
  config: RunnerConfig;
  store: Store;
  /** Read-only asc; null turns overviews off. */
  asc: AscRun | null;
  /** Edits the bot's message, or posts one without an id or when it's gone. Returns its id. */
  upsert(channelId: string, content: string, messageId?: string): Promise<string | null>;
  canPost(): boolean;
  now?(): Date;
}

export interface OverviewTarget extends Omit<OverviewApp, "version"> {
  /** owner/repo */
  repo: string;
  channelId: string;
  appId: string;
  platform: "IOS" | "MAC_OS";
}

/** The message that's up. */
interface Posted { id: string; channelId: string; text: string }

export const overviewKey = (repo: string) => `overview:${repo.toLowerCase()}`;

/** Apps with an overview channel and an App Store app. */
export function overviewApps(config: RunnerConfig): OverviewTarget[] {
  return configuredRepos(config).flatMap(({ owner, repo }) => {
    const { overview: o, train, betas, aso } = policyFor(config, `${owner}/${repo}`);
    const appId = o?.appId ?? train?.appId ?? betas?.appId ?? aso?.appId;
    if (!o || !appId) return [];
    return [{
      repo: `${owner}/${repo}`, channelId: o.channelId, appId,
      platform: train?.platform ?? betas?.platform ?? "IOS",
      name: o.name ?? train?.launch?.name ?? betas?.name ?? repo,
      storeUrl: train?.launch?.storeUrl ?? `https://apps.apple.com/app/id${appId}`,
      description: o.description, links: o.links,
    }];
  });
}

/** The version on sale, or null before the first. Apple keeps calling replaced versions ready, so the highest is the live one. */
export async function liveVersion(asc: AscRun, appId: string, platform: string): Promise<string | null> {
  const r = await asc(["api", "GET", `/v1/apps/${appId}/appStoreVersions`, "--query", `filter[platform]=${platform}`,
    "--query", "filter[appVersionState]=READY_FOR_DISTRIBUTION", "--query", "limit=50", "--output", "json"]);
  if (!r.ok) throw new Error(`asc GET appStoreVersions: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  const json = JSON.parse(r.stdout || "{}") as { data?: { attributes?: { versionString?: string } }[] };
  return (json.data ?? []).map(v => v.attributes?.versionString ?? "").filter(Boolean).sort((a, b) => compareVersions(b, a))[0] ?? null;
}

export class Overviews {
  constructor(private deps: OverviewsDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }

  enabled(): boolean { return Boolean(this.deps.asc) && this.deps.canPost() && overviewApps(this.deps.config).length > 0; }

  /** One pass over every app; returns a line per app. With `preview` nothing is posted, and each line is the message. */
  async tick({ force = false, preview = false } = {}): Promise<string[]> {
    const { store, asc } = this.deps;
    if (!asc || !this.enabled()) return [];
    const last = store.cursor("overview:synced");
    if (!force && !preview && last && this.now().getTime() - Date.parse(last) < EVERY_MS) return [];
    if (!preview) store.setCursor("overview:synced", this.now().toISOString());
    const apps = overviewApps(this.deps.config).map(app => ({ app, posted: this.posted(app.repo), version: null as string | null, error: "" }));
    for (const a of apps) {
      try { a.version = await liveVersion(asc, a.app.appId, a.app.platform); } catch (error) { a.error = (error as Error).message; }
    }
    const lines: string[] = [];
    for (const { app, posted, version, error } of apps) {
      if (error) { lines.push(this.failed(app, `couldn't read the App Store: ${error}`, preview)); continue; }
      if (!version) { lines.push(`${app.name}: not on the App Store yet`); continue; }
      // An app whose version couldn't be read just now stays listed if it has a message: it was on sale before.
      const others: OtherApp[] = apps.filter(o => o.app.repo !== app.repo && (o.version || (o.error && o.posted))).map(o => ({ name: o.app.name, url: o.app.storeUrl }));
      const text = overviewMessage({ ...app, version }, others);
      if (preview) { lines.push(`--- ${app.name}, channel ${app.channelId}\n${text}\n`); continue; }
      const here = posted?.channelId === app.channelId ? posted : null;
      if (here?.text === text) { lines.push(`${app.name}: ${version}, up to date`); continue; }
      try {
        const id = await this.deps.upsert(app.channelId, text, here?.id);
        if (!id) throw new Error("Discord returned no message id");
        store.setCursor(overviewKey(app.repo), JSON.stringify({ id, channelId: app.channelId, text } satisfies Posted));
        recordDone(store, "overview", app.repo, version, this.now());
        lines.push(`${app.name}: ${id === here?.id ? "edited" : "posted"} for ${version}`);
      } catch (e) {
        lines.push(this.failed(app, `couldn't update it for ${version}: ${(e as Error).message}`, preview));
      }
    }
    return lines;
  }

  private failed(app: OverviewTarget, what: string, preview: boolean): string {
    if (!preview) recordFailed(this.deps.store, "overview", app.repo, what);
    return `${app.name}: ${what}; trying again next pass`;
  }

  private posted(repo: string): Posted | null {
    try { return JSON.parse(this.deps.store.cursor(overviewKey(repo)) || "null") as Posted | null; } catch { return null; }
  }
}
