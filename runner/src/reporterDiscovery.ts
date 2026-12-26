import type { RepoPolicy, RunnerConfig } from "./config.js";
import type { DeploySignal, IssueFix } from "./github.js";
import { closeOutStore, playUrl, recordRelease, releaseOf, trackedIssues, type Release } from "./reporters.js";
import type { Store } from "./store.js";
import type { BetaBuild } from "./train.js";

/**
 * Release discovery for reporter updates (docs/reporters.md, "Finding the release"). Without it, a reporter only heard
 * back when one of isobot's own release steps shipped the issue as an isobot job: a fix written by hand, in a Claude
 * session, or shipped in a hand-submitted hotfix never got a release recorded, so nobody was told.
 *
 * Each pass, for every issue triage recorded reporters for:
 *   1. Once GitHub shows it closed as completed, find the commits that fixed it (the merge commits of the PRs that
 *      closed it, or the commit that closed it).
 *   2. For each place the repo ships (App Store, Google Play, or a website deploy), read what is live now and the
 *      commit it was built from: the TestFlight train's build history, a `reporters built-from` entry, or a release tag.
 *   3. If that commit contains every fix commit, record the release; the reporters duty then holds the updates for a
 *      🛑 and sends them, as it does for releases the release steps record.
 *
 * Where isobot can't tell, it says so once in the staff channel instead of guessing: a live build no tag or history
 * traces to a commit, an issue closed without a linked change, or a repo with nothing isobot can watch go live.
 */

export type { IssueFix };

/** Where one repo's changes go live, and how its reporters are told about it. */
export type Target =
  | { store: "appstore"; app: string; url: string; appId: string; platform: string }
  | { store: "play"; app: string; url: string; pkg: string; paths?: string[] }
  | { store: "web"; app: string; url: string; deploy: DeploySignal };

export interface LiveBuild {
  version: string;
  /** App Store build number. */
  build?: string;
  /** The commit it was built from, when something says so. */
  sha: string | null;
  gradual?: boolean;
}

export interface DiscoveryDeps {
  config: Pick<RunnerConfig, "repos" | "reporters">;
  store: Store;
  github: {
    issueFix(owner: string, repo: string, number: number): Promise<IssueFix>;
    contains(owner: string, repo: string, base: string, head: string): Promise<boolean>;
    tagCommits(owner: string, repo: string, prefix: string): Promise<{ name: string; sha: string }[]>;
    latestDeploy(owner: string, repo: string, deploy: DeploySignal): Promise<string | null>;
    /** The files a commit changed, or null when GitHub can't list them all. */
    changedFiles(owner: string, repo: string, sha: string): Promise<string[] | null>;
  };
  /** The version live on the App Store for this platform and its build number, or null. */
  liveAppStore(appId: string, platform: string): Promise<{ version: string; build: string } | null>;
  /** The newest Google Play production release past review (completed or rolling out), or null. */
  livePlay?(pkg: string): Promise<{ version: string; gradual: boolean } | null>;
  notify(text: string): Promise<unknown>;
  now?: () => Date;
}

/** How long a closed issue is looked for in live releases before isobot stops. */
export const DISCOVERY_GIVE_UP_DAYS = 45;
/** How often each store's live version is read, per app. */
const LIVE_EVERY_MS = 20 * 60_000;
const NOTE = "reporters-note:";
const BUILT = "reporters-built:";

/** Where a repo ships: App Store and Play for apps with a train; otherwise its website, if a deploy shows on GitHub. */
export function targetsFor(name: string, policy: Partial<RepoPolicy> | undefined): Target[] {
  if (!policy) return [];
  const out: Target[] = [];
  const train = policy.train;
  if (train?.appId) {
    out.push({
      store: "appstore", app: train.launch?.name ?? train.scheme ?? name.split("/")[1],
      url: train.launch?.storeUrl ?? `https://apps.apple.com/app/id${train.appId}`, appId: train.appId, platform: train.platform ?? "IOS",
    });
  }
  const play = policy.playTrain;
  if (play?.packageName) out.push({ store: "play", app: play.name ?? train?.launch?.name ?? name.split("/")[1], url: playUrl(play.packageName), pkg: play.packageName, ...play.paths?.length ? { paths: play.paths } : {} });
  // An app repo's content.deploy is its marketing site, not the app: only a repo that is a website counts its deploys.
  const deploy = policy.content?.deploy;
  if (!out.length && deploy && !("release" in deploy)) out.push({ store: "web", app: policy.content!.site, url: `https://${policy.content!.site}`, deploy });
  return out;
}

/** Records which commit a hand-made store build came from, for builds no tag or train history traces (`reporters built-from`). */
export function recordBuiltFrom(store: Store, owner: string, repo: string, kind: "appstore" | "play", version: string, sha: string): void {
  store.setCursor(`${BUILT}${owner}/${repo}:${kind}:${version}`.toLowerCase(), sha);
}

function builtFrom(store: Store, owner: string, repo: string, kind: "appstore" | "play", version: string): string | null {
  return store.cursor(`${BUILT}${owner}/${repo}:${kind}:${version}`.toLowerCase()) || null;
}

/**
 * Whether a fix that changed `files` can be in a target's app at all, so an iOS-only fix never reaches its reporters as
 * "fixed on Google Play". Play: it touched the Play train's paths (when it has them). App Store: it touched something
 * outside an `android/` folder. Unknown files (null): it may be anywhere.
 */
export function fixReaches(target: Target, files: string[] | null): boolean {
  if (!files) return true;
  if (target.store === "play") return !target.paths || files.some(f => target.paths!.some(prefix => f.startsWith(prefix)));
  if (target.store === "appstore") return files.some(f => !/(^|\/)android\//.test(f));
  return true;
}

export class ReleaseDiscovery {
  private fixes = new Map<string, IssueFix>();
  private files = new Map<string, string[] | null>();
  private contained = new Map<string, boolean>();
  private live = new Map<string, { at: number; build: LiveBuild | null }>();

  constructor(private deps: DiscoveryDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private repoPolicy(owner: string, repo: string): { name: string; policy: Partial<RepoPolicy> } | null {
    const want = `${owner}/${repo}`.toLowerCase();
    const name = Object.keys(this.deps.config.repos).find(key => key.toLowerCase() === want);
    return name ? { name, policy: this.deps.config.repos[name] } : null;
  }

  /** One pass over every issue with reporters. Returns what happened, a line each. */
  async tick(): Promise<string[]> {
    const lines: string[] = [];
    for (const issue of trackedIssues(this.deps.store)) {
      try {
        const line = await this.step(issue.owner, issue.repo, issue.number);
        if (line) lines.push(line);
      } catch (error) {
        lines.push(`${issue.owner}/${issue.repo}#${issue.number}: discovery failed: ${(error as Error).message}`);
      }
    }
    return lines;
  }

  /**
   * For `reporters live`: each tracked issue's fix and, per store, what's live and whether it carries it. Reads only;
   * records and posts nothing.
   */
  async describe(): Promise<string[]> {
    const { store } = this.deps;
    const lines: string[] = [];
    for (const { owner, repo, number, list } of trackedIssues(store)) {
      const name = `${owner}/${repo}#${number}`;
      const found = this.repoPolicy(owner, repo);
      const targets = found ? targetsFor(found.name, found.policy) : [];
      const fix = await this.fixOf(owner, repo, number);
      lines.push(`${name} (${list.reporters.length} reporter${list.reporters.length === 1 ? "" : "s"}): ${fix.state}` +
        `${fix.commits.length ? `, fixed by ${fix.commits.map(c => c.slice(0, 9)).join(" ")}` : fix.state === "completed" ? ", no linked fix" : ""}`);
      if (!targets.length) lines.push("  nothing to watch for this repo");
      for (const target of targets) {
        const settled = releaseOf(store, target.store, owner, repo, number);
        if (settled.done || settled.release) {
          lines.push(`  ${target.store}: ${settled.done ? "settled" : `recorded in ${settled.release!.version}`}`);
          continue;
        }
        if (fix.commits.length && !fixReaches(target, await this.fixFiles(owner, repo, fix.commits))) {
          lines.push(`  ${target.store}: the fix doesn't touch this app`);
          continue;
        }
        const live = await this.liveBuild(owner, repo, target);
        if (!live) { lines.push(`  ${target.store}: nothing live`); continue; }
        const what = `${live.version}${live.build ? ` (${live.build})` : ""}`;
        if (!live.sha) { lines.push(`  ${target.store}: ${what} live, built from an unknown commit`); continue; }
        const carries = fix.state === "completed" && fix.commits.length > 0 && await this.containsAll(owner, repo, fix.commits, live.sha);
        lines.push(`  ${target.store}: ${what} live from ${live.sha.slice(0, 9)}, ${carries ? "carries the fix" : "doesn't carry it"}`);
      }
    }
    return lines.length ? lines : ["No issues with reporters."];
  }

  private async step(owner: string, repo: string, number: number): Promise<string | null> {
    const { store } = this.deps;
    const name = `${owner}/${repo}#${number}`;
    const found = this.repoPolicy(owner, repo);
    const targets = found ? targetsFor(found.name, found.policy) : [];
    // Stores still waiting: no release recorded and nothing settled.
    const waiting = targets.filter(t => !releaseOf(store, t.store, owner, repo, number).release && !releaseOf(store, t.store, owner, repo, number).done);
    if (targets.length && !waiting.length) return null;
    if (!targets.length && store.cursor(`${NOTE}unwatched:${owner}/${repo}/${number}`.toLowerCase())) return null;

    const fix = await this.fixOf(owner, repo, number);
    if (fix.state === "open") return null;
    if (fix.state === "not_planned") {
      for (const t of waiting) closeOutStore(store, t.store, owner, repo, number, "closed as not planned");
      return `${name}: closed as not planned; no updates`;
    }
    if (!targets.length) {
      await this.noteOnce(`unwatched:${owner}/${repo}/${number}`,
        `📨 **${name}** is closed, but isobot can't see when ${owner}/${repo} changes go live, so its reporters won't hear from isobot. Let them know by hand: <https://github.com/${owner}/${repo}/issues/${number}>`);
      return `${name}: closed; nothing to watch for ${owner}/${repo}`;
    }
    const closedMs = Date.parse(fix.closedAt ?? "") || this.now().getTime();
    if (this.now().getTime() - closedMs > DISCOVERY_GIVE_UP_DAYS * 86_400_000) {
      for (const t of waiting) closeOutStore(store, t.store, owner, repo, number, `no live release carried it within ${DISCOVERY_GIVE_UP_DAYS} days of closing`);
      return `${name}: not live ${DISCOVERY_GIVE_UP_DAYS} days after closing; no updates`;
    }
    if (!fix.commits.length) {
      await this.noteOnce(`nofix:${owner}/${repo}/${number}`,
        `📨 **${name}** is closed, but no merged PR or commit is linked to it, so isobot can't tell which release fixes it. ` +
        `Link the PR that fixed it (\`Fixes #${number}\`), or tell its reporters by hand: <https://github.com/${owner}/${repo}/issues/${number}>`);
      return null;
    }

    const lines: string[] = [];
    const files = await this.fixFiles(owner, repo, fix.commits);
    for (const target of waiting) {
      if (!fixReaches(target, files)) {
        closeOutStore(store, target.store, owner, repo, number, `the fix doesn't touch the ${target.store === "play" ? "Android" : "iOS"} app`);
        lines.push(`${target.store}: not in this app`);
        continue;
      }
      const live = await this.liveBuild(owner, repo, target);
      if (!live) continue;
      if (!live.sha) {
        await this.untraced(owner, repo, target, live);
        continue;
      }
      if (!await this.containsAll(owner, repo, fix.commits, live.sha)) continue;
      const now = this.now();
      const release: Omit<Release, "at"> = {
        store: target.store, version: live.version, app: target.app, url: target.url,
        ...target.store === "appstore" ? { appId: target.appId, platform: target.platform } : { liveAt: now.toISOString() },
        ...live.gradual ? { gradual: true } : {},
      };
      recordRelease(store, owner, repo, [number], release, now);
      lines.push(`${target.store} ${live.version} carries it`);
    }
    return lines.length ? `${name}: ${lines.join(", ")}` : null;
  }

  private async fixOf(owner: string, repo: string, number: number): Promise<IssueFix> {
    const key = `${owner}/${repo}#${number}`.toLowerCase();
    const cached = this.fixes.get(key);
    if (cached) return cached;
    const fix = await this.deps.github.issueFix(owner, repo, number);
    // A closed issue's fix doesn't change (a reopened one is read again after a restart, and waits until closed).
    if (fix.state !== "open") this.fixes.set(key, fix);
    return fix;
  }

  /** Every file the fix commits changed; null if any list is incomplete. Cached per fix, as fixes don't change. */
  private async fixFiles(owner: string, repo: string, commits: string[]): Promise<string[] | null> {
    const key = `${owner}/${repo}:${[...commits].sort().join(",")}`.toLowerCase();
    if (this.files.has(key)) return this.files.get(key)!;
    const all = new Set<string>();
    let complete = true;
    for (const commit of commits) {
      const files = await this.deps.github.changedFiles(owner, repo, commit);
      if (!files) { complete = false; break; }
      for (const file of files) all.add(file);
    }
    const result = complete ? [...all] : null;
    this.files.set(key, result);
    return result;
  }

  private async containsAll(owner: string, repo: string, commits: string[], head: string): Promise<boolean> {
    for (const commit of commits) {
      // Whether one commit contains another never changes: each pair is asked once.
      const key = `${owner}/${repo}:${commit}..${head}`.toLowerCase();
      let contained = this.contained.get(key);
      if (contained === undefined) this.contained.set(key, contained = await this.deps.github.contains(owner, repo, commit, head));
      if (!contained) return false;
    }
    return true;
  }

  /** What's live for a target and the commit it was built from; read at most every 20 minutes per app. */
  private async liveBuild(owner: string, repo: string, target: Target): Promise<LiveBuild | null> {
    const key = `${owner}/${repo}:${target.store}`.toLowerCase();
    const cached = this.live.get(key);
    if (cached && this.now().getTime() - cached.at < LIVE_EVERY_MS) return cached.build;
    const build = await this.readLive(owner, repo, target);
    this.live.set(key, { at: this.now().getTime(), build });
    return build;
  }

  private async readLive(owner: string, repo: string, target: Target): Promise<LiveBuild | null> {
    const { store, github } = this.deps;
    if (target.store === "web") {
      const sha = await github.latestDeploy(owner, repo, target.deploy);
      return sha ? { version: sha.slice(0, 7), sha } : null;
    }
    if (target.store === "appstore") {
      const live = await this.deps.liveAppStore(target.appId, target.platform);
      if (!live) return null;
      // The TestFlight train's history names the exact commit of each build it made.
      const history = JSON.parse(store.cursor(`train:${owner}/${repo}:betas`.toLowerCase()) || "[]") as BetaBuild[];
      const sha = history.find(b => b.build === live.build && b.sha)?.sha
        ?? builtFrom(store, owner, repo, "appstore", live.version)
        ?? await this.tag(owner, repo, [`testflight/${live.version}-${live.build}`, `appstore/${live.version}`, `ios/v${live.version}`, `v${live.version}`]);
      return { version: live.version, build: live.build, sha };
    }
    if (!this.deps.livePlay) return null;
    const live = await this.deps.livePlay(target.pkg);
    if (!live) return null;
    const sha = builtFrom(store, owner, repo, "play", live.version) ?? await this.tag(owner, repo, [`android/v${live.version}`, `v${live.version}`]);
    return { ...live, sha };
  }

  /** The commit of the first of `names` that exists as a tag. */
  private async tag(owner: string, repo: string, names: string[]): Promise<string | null> {
    for (const name of names) {
      const found = (await this.deps.github.tagCommits(owner, repo, name)).find(t => t.name === name);
      if (found) return found.sha;
    }
    return null;
  }

  private async untraced(owner: string, repo: string, target: Target, live: LiveBuild): Promise<void> {
    const kind = target.store === "play" ? "play" : "appstore";
    const where = kind === "play" ? "Google Play" : "the App Store";
    await this.noteOnce(`untraced:${owner}/${repo}:${kind}:${live.version}`,
      `📨 **${target.app} ${live.version}**${live.build ? ` (build ${live.build})` : ""} is live on ${where}, but no release tag or TestFlight history says ` +
      `which commit it was built from, so isobot can't tell whether it carries fixes people reported. If you know the commit:\n` +
      `\`npm run runner -- reporters built-from ${owner}/${repo} ${kind} ${live.version} <commit>\``);
  }

  /** A staff-channel note, posted once per key (shared, so every runner agrees). */
  private async noteOnce(key: string, text: string): Promise<void> {
    const cursor = `${NOTE}${key}`.toLowerCase();
    if (this.deps.store.cursor(cursor)) return;
    await this.deps.notify(text);
    this.deps.store.setCursor(cursor, this.now().toISOString());
  }
}
