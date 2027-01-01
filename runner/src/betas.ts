import type { AscRun } from "./analytics.js";
import { policyFor, type RunnerConfig } from "./config.js";
import type { GoogleJson } from "./crashes.js";
import { PUBLISHER_SCOPE } from "./google.js";
import { recordDone, recordFailed } from "./discordRecords.js";
import { cleanNotes, launchMessage, type BetaWhere } from "./launch.js";
import type { Store } from "./store.js";
import { BETA_LIVE_STATES, compareVersions, trainKey, type BetaBuild } from "./train.js";

/**
 * Beta posts: every app's new beta builds go to its public Discord channel, from TestFlight and from Google
 * Play's testing tracks alike, in the release train's launch-post format (launch.ts launchMessage).
 *
 * Every `everyMinutes` (default 30), for each app with a channel (betas.channelId, else train.launch.channelId):
 *   - TestFlight: the newest build external testers can install (BETA_APPROVED or IN_BETA_TESTING), with its
 *     What to Test notes. Builds the release train uploaded are left to the train, which posts them itself
 *     with its own notes and captures.
 *   - Google Play: the highest version code live on a testing track (internal, closed or open; not production),
 *     with its release notes. A track Google reviews counts once the release is published; internal testing
 *     isn't reviewed. A version promoted from one testing track to the next isn't posted again.
 *   - App Store, with betas.appStore: the newest version on sale, with its What's New. For apps without a release
 *     train, whose launch post covers it.
 *
 * Only builds newer than the last one posted (or seen) count, so a build is posted once. The first pass for an
 * app only remembers what's already out, so turning this on doesn't post old betas. Reads are read-only: asc
 * runs with ASC_READ_ONLY, and Play is read inside an edit that is deleted, never committed.
 */

const DEFAULT_EVERY_MINUTES = 30;
const MAX_POST_FAILURES = 5;
const PUBLISHER = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";

export interface BetaPostsDeps {
  config: RunnerConfig;
  store: Store;
  /** Read-only asc; null leaves TestFlight out. */
  asc: AscRun | null;
  /** Google's service account; null leaves Google Play out. */
  google: GoogleJson | null;
  /** Posts to an app's public channel. Throws, so a failed post is tried again next pass. */
  post(channelId: string, content: string): Promise<void>;
  /** Whether the runner can post outside its own channel (the bot, not just a webhook). */
  canPost(): boolean;
  /** The staff channel. */
  notify(text: string): Promise<unknown>;
  now?(): Date;
}

export interface BetaApp {
  owner: string;
  repo: string;
  name: string;
  channelId: string;
  /** App Store app id; unset leaves TestFlight out. */
  appId?: string;
  platform: "IOS" | "MAC_OS";
  joinUrl?: string;
  /** Play package; unset leaves Google Play out. */
  packageName?: string;
  /** App Store app id whose live versions are posted; unset posts none. */
  storeAppId?: string;
}

/** A beta build ready to post. */
export interface BetaCandidate {
  /** Cursor value: a TestFlight build's upload time, a Play version code, or an App Store version. */
  mark: string;
  version: string;
  /** Build number or version code, for the staff note. */
  build: string;
  notes: string;
  /** Unset for an App Store version: it isn't a beta. */
  where?: BetaWhere;
  /** The app's first version on the App Store. */
  first?: boolean;
}

type Source = "testflight" | "play" | "appstore";
const STORE_NAMES: Record<Source, string> = { testflight: "TestFlight", play: "Google Play", appstore: "App Store" };

/** Apps with a Discord channel and a TestFlight app or a Play package. */
export function betaApps(config: RunnerConfig): BetaApp[] {
  return Object.keys(config.repos).flatMap(full => {
    const policy = policyFor(config, full);
    const b = policy.betas ?? {};
    const channelId = b.channelId ?? policy.train?.launch?.channelId;
    if (b.enabled === false || !channelId) return [];
    const appId = b.testflight === false ? undefined : b.appId ?? policy.train?.appId ?? policy.aso?.appId;
    const packageName = b.play === false ? undefined : b.packageName ?? policy.aso?.play?.packageName;
    const storeAppId = b.appStore ? b.appId ?? policy.train?.appId ?? policy.aso?.appId : undefined;
    if (!appId && !packageName && !storeAppId) return [];
    const [owner, repo] = full.split("/");
    return [{
      owner, repo, channelId, appId, packageName, storeAppId,
      name: b.name ?? policy.train?.launch?.name ?? repo,
      platform: b.platform ?? policy.train?.platform ?? "IOS",
      joinUrl: b.joinUrl ?? policy.train?.testflight?.joinUrl,
    }];
  });
}

/** Play testing tracks by audience: a release on several is posted as the widest one. */
function trackRank(track: string): number {
  return track === "beta" ? 3 : track === "internal" ? 1 : 2;
}

/** A track as testers know it. alpha and custom tracks are closed testing; beta is open testing. */
export function trackLabel(track: string): string {
  if (track === "internal") return "internal testing";
  if (track === "alpha") return "closed testing";
  if (track === "beta") return "open testing";
  return `closed testing, ${track}`;
}

/** The version name in a Play release name: Play Console's default is "42 (1.2.3)". */
export function playVersion(name: string | undefined, code: string): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return `build ${code}`;
  return /\(([^()]+)\)\s*$/.exec(trimmed)?.[1].trim() ?? trimmed;
}

/** Notes in English when there are, else the first language's. */
function pickNotes(notes: { language?: string; locale?: string; text?: string }[]): string {
  const english = notes.find(n => /^en(-US)?$/i.test(n.language ?? n.locale ?? "")) ?? notes.find(n => /^en/i.test(n.language ?? n.locale ?? ""));
  return String((english ?? notes[0])?.text ?? "").trim();
}

interface Mark { mark: string; failures?: number }

export class BetaPosts {
  constructor(private deps: BetaPostsDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }

  everyMs(): number { return (this.deps.config.betas?.everyMinutes ?? DEFAULT_EVERY_MINUTES) * 60_000; }

  apps(): BetaApp[] {
    if (!this.deps.config.betas) return [];
    return betaApps(this.deps.config).map(app => ({
      ...app,
      appId: this.deps.asc ? app.appId : undefined,
      packageName: this.deps.google ? app.packageName : undefined,
      storeAppId: this.deps.asc ? app.storeAppId : undefined,
    })).filter(app => app.appId || app.packageName || app.storeAppId);
  }

  enabled(): boolean { return Boolean(this.deps.config.betas) && this.deps.canPost() && this.apps().length > 0; }

  /** One pass over every app; returns a line per store read, for the CLI. */
  async tick(force = false): Promise<string[]> {
    const { store } = this.deps;
    if (!this.enabled()) return [];
    const last = store.cursor("betapost:synced");
    if (!force && last && this.now().getTime() - Date.parse(last) < this.everyMs()) return [];
    store.setCursor("betapost:synced", this.now().toISOString());
    const lines: string[] = [];
    for (const app of this.apps()) {
      if (app.appId) lines.push(await this.step(app, "testflight", `${app.appId}:${app.platform}`, () => this.testflight(app)));
      if (app.packageName) lines.push(await this.step(app, "play", app.packageName, () => this.play(app)));
      if (app.storeAppId) lines.push(await this.step(app, "appstore", `${app.storeAppId}:${app.platform}`, () => this.appStore(app)));
    }
    return lines;
  }

  /** Reads one store for one app and posts its newest beta or version, if it's new. Errors are posted once, then retried. */
  private async step(app: BetaApp, source: Source, id: string, read: () => Promise<BetaCandidate | null>): Promise<string> {
    const { store } = this.deps;
    const key = `betapost:${source}:${id}`;
    const label = `${app.name} (${STORE_NAMES[source]})`;
    let candidate: BetaCandidate | null;
    try {
      candidate = await read();
      store.deleteCursor(`${key}:error`);
    } catch (error) {
      const message = (error as Error).message.slice(0, 300);
      if (store.cursor(`${key}:error`) !== message) {
        console.warn(`[betas] ${label}: ${message}`);
        store.event(null, "beta_post_error", `${label}: ${message}`);
        await this.deps.notify(`⚠️ **${label}** beta posts: couldn't read the store (${message}). Trying again next pass.`).catch(() => undefined);
      }
      store.setCursor(`${key}:error`, message);
      return `${label}: error: ${message}`;
    }
    const raw = store.cursor(key);
    const seen = raw ? JSON.parse(raw) as Mark : null;
    if (!seen) {
      // First look: remember what's out already, post only what comes after.
      store.setCursor(key, JSON.stringify({ mark: candidate?.mark ?? "" } satisfies Mark));
      return `${label}: first look${candidate ? `, ${candidate.version} (${candidate.build}) is out already` : ""}; later ${source === "appstore" ? "version" : "beta"}s get posted`;
    }
    if (!candidate || !newer(source, candidate.mark, seen.mark)) return `${label}: nothing new`;
    if (source === "testflight" && this.trainBuild(app, candidate.build)) {
      store.setCursor(key, JSON.stringify({ mark: candidate.mark } satisfies Mark));
      return `${label}: ${candidate.version} (${candidate.build}) is the release train's; it posts that one`;
    }
    const message = launchMessage(app.name, candidate.version, cleanNotes({ whatsNew: candidate.notes }),
      `https://apps.apple.com/app/id${app.storeAppId}`, candidate.where, candidate.first);
    const what = source === "appstore" ? candidate.version : `${candidate.version} beta`;
    const bold = `**${app.name} ${candidate.version}**${source === "appstore" ? "" : " beta"}`;
    try {
      await this.deps.post(app.channelId, message);
    } catch (error) {
      const failures = (seen.failures ?? 0) + 1;
      if (failures < MAX_POST_FAILURES) {
        store.setCursor(key, JSON.stringify({ ...seen, failures } satisfies Mark));
        return `${label}: post failed (${(error as Error).message.slice(0, 200)}); trying again next pass`;
      }
      store.setCursor(key, JSON.stringify({ mark: candidate.mark } satisfies Mark));
      recordFailed(store, "post", `${app.owner}/${app.repo}`, `couldn't post ${what}: ${(error as Error).message}`);
      await this.deps.notify(`⚠️ Couldn't post ${source === "appstore" ? "" : "the "}${bold} in <#${app.channelId}>: ${(error as Error).message.slice(0, 300)}`).catch(() => undefined);
      return `${label}: gave up posting ${candidate.version} (${candidate.build})`;
    }
    store.setCursor(key, JSON.stringify({ mark: candidate.mark } satisfies Mark));
    const where = source === "appstore" ? "on the App Store" : source === "play" ? `on Google Play for ${candidate.where?.track} (version code ${candidate.build})` : `on TestFlight (build ${candidate.build})`;
    recordDone(store, "post", `${app.owner}/${app.repo}`, `${what} ${where}`, this.now());
    store.event(null, "beta_post", `${app.owner}/${app.repo} ${candidate.version} ${where}`);
    await this.deps.notify(`📣 ${bold} is ${where}; the post is in <#${app.channelId}>.`).catch(() => undefined);
    return `${label}: posted ${candidate.version} (${candidate.build})`;
  }

  /** The release train uploaded this TestFlight build: it's in the train's beta history. */
  private trainBuild(app: BetaApp, build: string): boolean {
    try {
      const history = JSON.parse(this.deps.store.cursor(trainKey(app.owner, app.repo, "betas")) || "[]") as BetaBuild[];
      return history.some(entry => entry.build === build);
    } catch {
      return false;
    }
  }

  // ---- TestFlight ----

  /** The newest build external testers can install, with its What to Test notes. */
  async testflight(app: BetaApp): Promise<BetaCandidate | null> {
    const query = [
      `filter[app]=${app.appId}`, `filter[preReleaseVersion.platform]=${app.platform}`, "filter[expired]=false",
      "sort=-uploadedDate", "limit=20", "include=preReleaseVersion,buildBetaDetail,betaBuildLocalizations",
    ];
    const r = await this.deps.asc!(["api", "GET", "/v1/builds", ...query.flatMap(q => ["--query", q]), "--output", "json"]);
    if (!r.ok) throw new Error(`asc GET /v1/builds: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    type Ref = { id: string; type?: string };
    type Resource = { id: string; type: string; attributes?: Record<string, unknown>; relationships?: Record<string, { data?: Ref | Ref[] | null }> };
    const json = JSON.parse(r.stdout || "{}") as { data?: Resource[]; included?: Resource[] };
    const included = new Map((json.included ?? []).map(i => [`${i.type}:${i.id}`, i]));
    const one = (build: Resource, rel: string, type: string) => {
      const ref = build.relationships?.[rel]?.data;
      return ref && !Array.isArray(ref) ? included.get(`${type}:${ref.id}`) : undefined;
    };
    const builds = (json.data ?? [])
      .map(build => ({ build, uploaded: String(build.attributes?.uploadedDate ?? "") }))
      .filter(b => b.uploaded)
      .sort((a, b) => Date.parse(b.uploaded) - Date.parse(a.uploaded));
    for (const { build, uploaded } of builds) {
      const state = String(one(build, "buildBetaDetail", "buildBetaDetails")?.attributes?.externalBuildState ?? "");
      if (!BETA_LIVE_STATES.has(state)) continue;
      const refs = build.relationships?.betaBuildLocalizations?.data;
      const notes = (Array.isArray(refs) ? refs : [])
        .map(ref => included.get(`betaBuildLocalizations:${ref.id}`)?.attributes ?? {})
        .map(a => ({ locale: String(a.locale ?? ""), text: String(a.whatsNew ?? "") }));
      const number = String(build.attributes?.version ?? "");
      return {
        mark: new Date(uploaded).toISOString(),
        version: String(one(build, "preReleaseVersion", "preReleaseVersions")?.attributes?.version ?? "") || `build ${number}`,
        build: number,
        notes: pickNotes(notes),
        where: { store: "testflight", ...(app.joinUrl ? { joinUrl: app.joinUrl } : {}) },
      };
    }
    return null;
  }

  // ---- App Store ----

  /** The newest version on sale, with its What's New (a first version has none: its promotional text). */
  async appStore(app: BetaApp): Promise<BetaCandidate | null> {
    const query = [`filter[platform]=${app.platform}`, "filter[appVersionState]=READY_FOR_DISTRIBUTION", "limit=50", "include=appStoreVersionLocalizations", "limit[appStoreVersionLocalizations]=50"];
    const r = await this.deps.asc!(["api", "GET", `/v1/apps/${app.storeAppId}/appStoreVersions`, ...query.flatMap(q => ["--query", q]), "--output", "json"]);
    if (!r.ok) throw new Error(`asc GET appStoreVersions: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    const json = JSON.parse(r.stdout || "{}") as {
      data?: { attributes?: { versionString?: string }; relationships?: { appStoreVersionLocalizations?: { data?: { id: string }[] } } }[];
      included?: { id: string; attributes?: { locale?: string; whatsNew?: string | null; promotionalText?: string | null } }[];
    };
    // Apple keeps calling replaced versions ready for distribution, so the highest is the live one.
    const live = (json.data ?? []).filter(v => v.attributes?.versionString)
      .sort((a, b) => compareVersions(b.attributes!.versionString!, a.attributes!.versionString!));
    if (!live.length) return null;
    const version = live[0].attributes!.versionString!;
    const ids = new Set((live[0].relationships?.appStoreVersionLocalizations?.data ?? []).map(l => l.id));
    const texts = (json.included ?? []).filter(i => ids.has(i.id)).map(i => i.attributes ?? {});
    const notes = (field: "whatsNew" | "promotionalText") => pickNotes(texts.filter(t => t[field]).map(t => ({ locale: t.locale, text: t[field]! })));
    return { mark: version, version, build: version, notes: notes("whatsNew") || notes("promotionalText"), first: live.length === 1 };
  }

  // ---- Google Play ----

  /** The highest version code live on a testing track, and the widest track it's live on. */
  async play(app: BetaApp): Promise<BetaCandidate | null> {
    const pkg = app.packageName!;
    const tracks = await this.tracks(pkg);
    const production = new Set(tracks.filter(t => t.track === "production").flatMap(t => t.releases.flatMap(r => r.versionCodes ?? []).map(String)));
    type Found = { code: string; track: string; release: PlayRelease };
    const found: Found[] = [];
    for (const t of tracks) {
      // Production isn't a beta; form-factor tracks ("wear:beta") aren't phones.
      if (t.track === "production" || t.track.includes(":")) continue;
      for (const release of t.releases) {
        if (release.status !== "completed" && release.status !== "inProgress") continue;
        for (const code of (release.versionCodes ?? []).map(String)) {
          if (/^\d+$/.test(code) && !production.has(code)) found.push({ code, track: t.track, release });
        }
      }
    }
    const codes = [...new Set(found.map(f => f.code))].sort((a, b) => Number(b) - Number(a));
    for (const code of codes) {
      const on = found.filter(f => f.code === code).sort((a, b) => trackRank(b.track) - trackRank(a.track));
      for (const f of on) {
        if (f.track !== "internal" && !(await this.published(pkg, f.track, code))) continue;
        return {
          mark: code,
          version: playVersion(f.release.name, code),
          build: code,
          notes: pickNotes((f.release.releaseNotes ?? []) as { language?: string; text?: string }[]),
          where: { store: "play", track: trackLabel(f.track), ...(f.track === "beta" ? { joinUrl: `https://play.google.com/apps/testing/${pkg}` } : {}) },
        };
      }
    }
    return null;
  }

  /** Every track's releases, read inside a throwaway edit (deleted, never committed). */
  private async tracks(pkg: string): Promise<{ track: string; releases: PlayRelease[] }[]> {
    const g = this.deps.google!;
    const edit = await g.json(PUBLISHER_SCOPE, `${PUBLISHER}/${pkg}/edits`, { method: "POST", body: {} }) as { id?: string };
    if (!edit?.id) throw new Error("Play returned no edit id");
    try {
      const r = await g.json(PUBLISHER_SCOPE, `${PUBLISHER}/${pkg}/edits/${edit.id}/tracks`) as { tracks?: { track?: string; releases?: PlayRelease[] }[] } | null;
      return (r?.tracks ?? []).filter(t => t.track).map(t => ({ track: t.track!, releases: t.releases ?? [] }));
    } finally {
      await g.json(PUBLISHER_SCOPE, `${PUBLISHER}/${pkg}/edits/${edit.id}`, { method: "DELETE" }).catch(() => undefined);
    }
  }

  /** Whether Google's review of this track's release is done and testers can get it. */
  private async published(pkg: string, track: string, code: string): Promise<boolean> {
    const r = await this.deps.google!.json(PUBLISHER_SCOPE, `${PUBLISHER}/${pkg}/tracks/${encodeURIComponent(track)}/releases`) as
      { releases?: { activeArtifacts?: { versionCode?: number | string }[]; releaseLifecycleState?: string }[] } | null;
    const release = r?.releases?.find(x => x.activeArtifacts?.some(a => String(a.versionCode) === code));
    return release?.releaseLifecycleState === "RELEASE_LIFECYCLE_STATE_PUBLISHED";
  }
}

interface PlayRelease {
  name?: string;
  versionCodes?: (string | number)[];
  status?: string;
  releaseNotes?: unknown[];
}

/** Whether a store's mark is past the last one posted: a later upload time, or a higher version code or version. */
function newer(source: Source, mark: string, seen: string): boolean {
  if (!seen) return true;
  if (source === "appstore") return compareVersions(mark, seen) > 0;
  return source === "play" ? Number(mark) > Number(seen) : Date.parse(mark) > Date.parse(seen);
}
