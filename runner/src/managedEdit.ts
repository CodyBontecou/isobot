import { isDeepStrictEqual } from "node:util";
import { SWITCHABLE, validateConfig, WATCHABLE, type RepoPolicy, type RunnerConfig, type SwitchArea, type WatchArea } from "./config.js";
import type { GitHubApi } from "./github.js";

/**
 * Changing what isobot manages from `runner managed`: areas switched on, to watching or off per app, areas an app
 * doesn't have yet, and new apps.
 *
 * The config is the one place that says what's managed, so a save is a pull request to runner/config/isobot.json that
 * merges itself once CI passes. Every runner then picks it up as it does any config change (selfUpdate.ts on the Macs,
 * deploy-cloud.yml for the control container). The live checkout is never written.
 *
 * An area that was never set up needs facts a switch can't hold (a site, store ids, where code lives). Switching one on
 * files an issue in isobot's own repository, from the owner's account, for isobot to write the block; the owner merges it.
 *
 * Edits are made to the file's text, so its hand formatting stays; editConfig checks the result against the same edit
 * made to the parsed config, and refuses anything else.
 */
export type AreaMode = "on" | "watch" | "off";
/** `on`: the area already watches, and the owner asked for it on. */
export type SetupEdit = { kind: "setup"; repo: string; area: SwitchArea; details: string; on?: boolean };
/**
 * What a scan worked out for an app (appFill.ts), for every area it can set up at once. Only what the config doesn't have
 * yet is added; an area that isn't to start now has its setup written and is listed in `off`, so Space is enough later.
 */
export interface FillEdit {
  kind: "fill";
  repo: string;
  blocks: Partial<Pick<RepoPolicy, "pricing" | "growth" | "parity" | "siteAudit" | "e2eNightly" | "betas">>;
  /** Its App Store id, for appStore.apps (crashes and store numbers read that). */
  appStoreId?: string;
  modes: Partial<Record<SwitchArea, AreaMode>>;
  /** One area the owner picked from what the nightly scan found (appRescan.ts), rather than everything a scan offers. */
  picked?: true;
}
export type ManagedEdit =
  | { kind: "set"; repo: string; area: SwitchArea; mode: AreaMode }
  | SetupEdit
  | FillEdit
  | { kind: "add"; repo: string; checks: string[] };

export const CONFIG_PATH = "runner/config/isobot.json";
export const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[\w.-]+$/;

export const isSwitchable = (area: string): area is SwitchArea => (SWITCHABLE as readonly string[]).includes(area);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What an area needs in the config before it can run, for areas that need more than a switch. */
export const NEEDS: Record<SwitchArea, string> = {
  ios: "a train block (its App Store id and how to build it)",
  play: "a playTrain block (its package name and how to build it)",
  seo: "a content block (its site, OpenSEO project and where posts live)",
  aeo: "a content block (its site and OpenSEO project)",
  site: "a siteAudit block (its site and where the site's source lives)",
  aso: "an aso block (its App Store id or Play package)",
  pricing: "a pricing block (its products)",
  growth: "a pricing block first (it defines the value of a download)",
  ads: "its App Store id in appStore.apps and appleAds.apps",
  security: "security.repos to include it",
  crashes: "its App Store id in appStore.apps, or a Play package in its aso block",
  parity: "a parity block (where its iOS and Android code lives)",
  e2e: "an e2eNightly block and recorded tests in .argent/e2e",
  i18n: "an i18n block",
  tests: "an experiments block (its site and how to read results)",
  jobs: "a jobReview block (its site and queue)",
  discordRead: "its category on the Discord server in discordCategories",
  discordPosts: "its updates channel's id, in train.launch or (without a release train) in betas",
  discordOverview: "its App Store id, and its overview channel's id in overview",
};

/** Areas that act on something the app itself has to have built first, so they're only offered where they're set up. */
export const BUILT_IN: Partial<Record<SwitchArea, string>> = {
  tests: "its site has no A/B testing built in for isobot to run",
  jobs: "it isn't a job board",
};

/** Why `area` can't be turned on for an app that doesn't have it, or null when it can. */
export function whyNever(policy: Partial<RepoPolicy> | undefined, area: SwitchArea): string | null {
  const never = (a: SwitchArea) => Boolean(policy?.never?.includes(a));
  if (BUILT_IN[area] || never(area)) return BUILT_IN[area] ?? "it doesn't fit this app";
  if (area === "discordPosts" && never("ios") && never("play")) return "it has no app releases to post";
  if (area === "discordOverview" && never("ios")) return "it shows the App Store version, and this has none";
  return null;
}

/** What to ask the owner for when an area is set up; isobot looks for the rest itself. */
export const ASKS: Record<SwitchArea, string> = {
  ios: "App Store id", play: "Play package name", seo: "site, e.g. example.com", aeo: "site, e.g. example.com", site: "site, e.g. example.com",
  aso: "App Store id or Play package", pricing: "App Store id or Play package", growth: "App Store id or Play package", ads: "App Store id",
  security: "anything to know", crashes: "App Store id or Play package", parity: "anything to know", e2e: "anything to know",
  i18n: "anything to know", tests: "site, e.g. example.com", jobs: "site, e.g. example.com",
  discordRead: "its category on the server", discordPosts: "channel id", discordOverview: "channel id",
};

/** The mode a set-up area is in, and those it can be switched between, in Space's order. */
export function areaModes(config: RunnerConfig, repo: string, area: SwitchArea): { now: AreaMode; can: AreaMode[] } {
  const policy = Object.entries(config.repos).find(([name]) => same(name, repo))?.[1] ?? {};
  // What the setup itself does, before `off` and `watch`.
  let on = true;
  let can: AreaMode[] = ["on", "off"];
  if (area === "seo") {
    const c = policy.content;
    on = Boolean(c && c.autonomy !== "off" && (c.perDay || c.perWeek));
    // Without a content block only Search Console is watched, and there is nothing to write pages with.
    can = c && c.autonomy !== "off" ? ["on", "watch", "off"] : ["watch", "off"];
  } else if (area === "aso" || area === "pricing") {
    const modes = area === "pricing" ? [policy.pricing?.autonomy] : [policy.aso?.autonomy, policy.aso?.play?.autonomy ?? policy.aso?.autonomy];
    on = modes.some(m => (m ?? "propose") !== "report" && m !== "off");
    can = on ? ["on", "watch", "off"] : ["watch", "off"];
  } else if (area === "ads") {
    // Whether ads act is one setting for the whole account (appleAds.autonomy).
    on = config.appleAds?.autonomy === "auto";
    can = [on ? "on" : "watch", "off"];
  }
  const now = policy.off?.includes(area) ? "off" : !on || (policy.watch as string[] | undefined)?.includes(area) ? "watch" : "on";
  return { now, can };
}

/** Areas that aren't set up for `repo` but need nothing more than switching on. */
export function canSwitchOn(config: RunnerConfig, repo: string): SwitchArea[] {
  const policy = Object.entries(config.repos).find(([name]) => same(name, repo))?.[1];
  if (!policy) return [];
  const out: SwitchArea[] = [];
  if (config.growth && !config.growth.repos && policy.pricing && !policy.growth) out.push("growth");
  if (config.i18n?.repos && !config.i18n.repos.some(r => same(r, repo))) out.push("i18n");
  return out;
}

/** The policy a new app starts with: isobot opens PRs and the owner merges them, until the owner says otherwise. */
export function newPolicy(checks: string[]): Partial<RepoPolicy> {
  const mac = checks.some(c => /\b(swift|xcodebuild|xcrun|xcodegen|gradlew|gradle)\b/.test(c));
  return { executor: "cloudflare", ...(mac ? { macRelay: true, checksOn: "mac" } : {}), autonomy: "pr", checks } as Partial<RepoPolicy>;
}

/** Whether a set-up area only watches or is off because its setup can't do more: on takes a task for isobot. Ads act for the whole account. */
export const onNeedsSetup = (area: string, modes: { can: AreaMode[] }): boolean => area !== "ads" && !modes.can.includes("on");

/** The edit made to the parsed config; editConfig's text has to come out the same. */
function editParsed(config: RunnerConfig, edit: ManagedEdit): void {
  const name = Object.keys(config.repos).find(r => same(r, edit.repo));
  if (edit.kind === "add") {
    if (name) throw new Error(`${name} is already managed`);
    config.repos[edit.repo] = newPolicy(edit.checks);
    return;
  }
  if (!name) throw new Error(`${edit.repo} isn't managed`);
  if (edit.kind === "setup") throw new Error("a setup is a task, not a config change");
  const policy = config.repos[name];
  if (edit.kind === "fill") {
    for (const key of Object.keys(edit.blocks) as (keyof FillEdit["blocks"])[]) {
      if (policy[key]) throw new Error(`${name} already has ${key} set up`);
      Object.assign(policy, { [key]: structuredClone(edit.blocks[key]) });
    }
    if (edit.appStoreId) {
      const apps = config.appStore?.apps;
      if (!apps) throw new Error("the config has no appStore.apps to add it to");
      if (apps[edit.appStoreId]) throw new Error(`App Store app ${edit.appStoreId} is already ${apps[edit.appStoreId]}'s`);
      apps[edit.appStoreId] = name;
    }
    const inMode = (mode: AreaMode) => (Object.keys(edit.modes) as SwitchArea[]).filter(a => edit.modes[a] === mode);
    const offNow = [...policy.off ?? [], ...inMode("off")];
    const watchNow: string[] = [...policy.watch ?? [], ...inMode("watch")];
    if (offNow.length) policy.off = SWITCHABLE.filter(a => offNow.includes(a));
    if (watchNow.length) policy.watch = WATCHABLE.filter(a => watchNow.includes(a));
    return;
  }
  const off = new Set(policy.off ?? []);
  const watch = new Set<string>(policy.watch ?? []);
  const wasOff = off.delete(edit.area);
  watch.delete(edit.area);
  const write = () => {
    if (off.size) policy.off = SWITCHABLE.filter(a => off.has(a));
    else delete policy.off;
    if (watch.size) policy.watch = WATCHABLE.filter(a => watch.has(a)) as WatchArea[];
    else delete policy.watch;
  };
  if (edit.mode === "off") { off.add(edit.area); return write(); }
  if (edit.mode === "on" && !wasOff && canSwitchOn(config, name).includes(edit.area)) {
    if (edit.area === "growth") policy.growth = {};
    else config.i18n!.repos = [name, ...config.i18n!.repos!];
    return write();
  }
  write();
  const { now, can } = areaModes(config, name, edit.area);
  if (!can.includes(edit.mode)) throw new Error(`${edit.area} can't be set to ${edit.mode} for ${name}`);
  if (now === edit.mode) return;
  if (edit.mode === "watch") { watch.add(edit.area); return write(); }
  // The setup itself only watches: its site writes no pieces. One a week is the slowest pace.
  if (edit.area === "seo") policy.content!.perWeek = 1;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Applies edits to the config file's text. Throws when one can't be made, or the result isn't a valid config. */
export function editConfig(text: string, edits: readonly ManagedEdit[]): string {
  let out = text;
  for (const edit of edits) {
    const before = JSON.parse(out) as RunnerConfig;
    const want = structuredClone(before);
    editParsed(want, edit);
    const repos = out.indexOf('\n  "repos": {');
    if (repos === -1) throw new Error("can't find repos in the config");
    if (edit.kind === "add") {
      const end = out.indexOf("\n  }", repos + 1);
      const block = JSON.stringify(want.repos[edit.repo], null, 2).replace(/\n/g, "\n    ");
      out = `${out.slice(0, end)},\n    ${JSON.stringify(edit.repo)}: ${block}${out.slice(end)}`;
    } else {
      const name = Object.keys(before.repos).find(r => same(r, edit.repo))!;
      const policy = want.repos[name];
      const open = `\n    ${JSON.stringify(name)}: {`;
      const from = out.indexOf(open, repos);
      if (from === -1) throw new Error(`can't find ${name} in the config`);
      const start = from + open.length;
      const end = out.indexOf("\n    }", start);
      // `off` and `watch` always sit first in the block, where a reader sees it before the setup it switches off.
      let block = out.slice(start, end).replace(/\n      "off": \[[^\]]*\],?/, "").replace(/\n      "watch": \[[^\]]*\],?/, "");
      if (policy.content?.perWeek !== before.repos[name].content?.perWeek) block = block.replace(/("content": \{[\s\S]*?"perWeek": )0\b/, `$1${policy.content!.perWeek}`);
      const had = before.repos[name];
      for (const key of (Object.keys(policy) as (keyof RepoPolicy)[]).filter(k => !(k in had) && k !== "off" && k !== "watch").reverse()) {
        block = `\n      ${JSON.stringify(key)}: ${JSON.stringify(policy[key], null, 2).replace(/\n/g, "\n      ")}${block.trim() ? "," : ""}${block}`;
      }
      if (policy.watch) block = `\n      "watch": [${policy.watch.map(a => JSON.stringify(a)).join(", ")}]${block.trim() ? "," : ""}${block}`;
      if (policy.off) block = `\n      "off": [${policy.off.map(a => JSON.stringify(a)).join(", ")}]${block.trim() ? "," : ""}${block}`;
      out = out.slice(0, start) + block + out.slice(end);
      if ((want.i18n?.repos?.length ?? 0) > (before.i18n?.repos?.length ?? 0)) {
        out = out.replace(/(\n  "i18n": \{[\s\S]*?\n    "repos": \[)(\s*)/, (_, head: string, space: string) => `${head}${space}${JSON.stringify(name)}, `);
      }
    }
    if (edit.kind === "fill" && edit.appStoreId) {
      const repo = Object.keys(before.repos).find(r => same(r, edit.repo))!;
      out = out.replace(/(\n  "appStore": \{\s*"apps": \{)(\s*)/, (_, head: string, space: string) => `${head}${space}${JSON.stringify(edit.appStoreId)}: ${JSON.stringify(repo)}${Object.keys(before.appStore?.apps ?? {}).length ? `,${space}` : space}`);
    }
    if (!isDeepStrictEqual(JSON.parse(out), JSON.parse(JSON.stringify(want)))) throw new Error(`couldn't edit the config for ${edit.repo} cleanly; change ${CONFIG_PATH} by hand`);
  }
  validateConfig(JSON.parse(out) as RunnerConfig);
  return out;
}

export function describeEdit(edit: ManagedEdit): string {
  if (edit.kind === "add") return `Manage ${edit.repo} (isobot opens PRs, you merge)`;
  if (edit.kind === "fill") {
    const named = (mode: AreaMode) => (Object.keys(edit.modes) as SwitchArea[]).filter(a => edit.modes[a] === mode).join(", ");
    return `${edit.repo}: ${[["on", "on"], ["watch", "only watching"], ["off", "set up but off"]].flatMap(([mode, text]) => named(mode as AreaMode) ? [`${text}: ${named(mode as AreaMode)}`] : []).join("; ")}`;
  }
  if (edit.kind === "setup") return `${edit.repo}: set up ${edit.area}`;
  return `${edit.repo}: ${edit.area} ${edit.mode === "watch" ? "only watches" : edit.mode}`;
}

/** Test commands guessed from what's in the repository's root; the owner confirms or edits them. */
export function guessChecks(paths: readonly string[], packageJson?: string): string[] {
  const has = (p: string) => paths.includes(p);
  const out: string[] = [];
  if (has("package.json") && packageJson) {
    let scripts: Record<string, string> = {};
    try { scripts = (JSON.parse(packageJson) as { scripts?: Record<string, string> }).scripts ?? {}; } catch { /* no guess from it */ }
    const [install, runs] = has("pnpm-lock.yaml") ? ["pnpm install --frozen-lockfile", "pnpm"] : has("yarn.lock") ? ["yarn install --frozen-lockfile", "yarn"]
      : [has("package-lock.json") ? "npm ci" : "npm install", "npm"];
    const real = Object.keys(scripts).filter(s => ["typecheck", "test", "build"].includes(s) && !/no test specified/.test(scripts[s]));
    if (real.length) out.push([install, ...["typecheck", "test", "build"].filter(s => real.includes(s)).map(s => `${runs} run ${s}`)].join(" && "));
  }
  if (has("Cargo.toml")) out.push("cargo test");
  if (has("Package.swift")) out.push("swift test");
  if (has("go.mod")) out.push("go test ./...");
  if (has("gradlew")) out.push("./gradlew --console=plain --no-daemon test");
  else if (has("android/gradlew")) out.push("cd android && ./gradlew --console=plain --no-daemon test");
  return out;
}

type EditGitHub = Pick<GitHubApi, "defaultBranch" | "createPull" | "ensureLabels"> & Pick<Required<GitHubApi>, "fileAt" | "treePaths" | "commitFiles">;

export interface SavedEdit { number: number; url: string }
/** What became of a saved change: still going, live on main, or needing a look. */
export interface EditProgress { state: "waiting" | "merged" | "failed"; text: string }

export interface SaveDeps {
  github: EditGitHub;
  /** isobot's own repository, owner/repo. */
  self: string;
  /** Runs the owner's `gh`; resolves to stdout, throws on failure. */
  gh: (args: string[]) => Promise<string>;
  now?: () => Date;
}

const BRANCH = "managed/";

/** An area isobot is setting up: the open issue that asks for it. */
export interface OpenSetup { repo: string; area: SwitchArea; url: string }
const SETUP_TITLE = /^Managed apps: set up (\w+) for ([\w.-]+\/[\w.-]+)$/;

/** Setups asked for and not finished. Only the owner's own issues count: anyone can open one with that title. */
export async function openSetups(deps: Pick<SaveDeps, "gh" | "self">): Promise<OpenSetup[]> {
  const issues = JSON.parse(await deps.gh(["issue", "list", "-R", deps.self, "--state", "open", "--author", "@me", "--limit", "200", "--json", "title,url"])) as { title: string; url: string }[];
  return issues.flatMap(i => {
    const m = SETUP_TITLE.exec(i.title);
    return m && isSwitchable(m[1]) ? [{ repo: m[2], area: m[1], url: i.url }] : [];
  });
}

export function setupIssue(edit: SetupEdit): { title: string; body: string } {
  return {
    title: `Managed apps: set up ${edit.area} for ${edit.repo}`,
    body: `Switched on by the owner in \`runner managed\`: isobot should manage **${edit.area}** for \`${edit.repo}\`.

It needs ${NEEDS[edit.area]}. From the owner: ${edit.details.trim() || "nothing more; find what it needs"}

- Add it to \`${CONFIG_PATH}\`. Follow the fields in \`runner/src/config.ts\`, that area's page in \`docs/\`, and how the other apps are set up. Read the app's repository for what isn't given here (paths, ids, commands).
${edit.on
    ? `- It only watches today, and the owner asked for it on: once your PR merges it has to run. Keep it out of the app's \`watch\` and \`off\` lists, taking it out if it's there.${edit.area === "seo" ? " Set `perWeek` to 1." : ""}`
    : "- Start careful: for seo, aso and pricing add the area to the app's `watch` list, so it only reports until the owner switches it on."}
- If the app can't have this area at all (no Android app, no public site), add the area to its \`never\` list instead and say why.
- Never guess an id, a site, a price or a credential. If one is missing and can't be found, change nothing and say exactly what the owner has to provide.
- Change nothing else about this app or any other. \`npm test\` has to pass.`,
  };
}

/** Files the setups as tasks for isobot, from the owner's account: its label is the approval. Returns those that failed. */
export async function fileSetups(deps: Pick<SaveDeps, "gh" | "self">, setups: readonly SetupEdit[], readyLabel: string): Promise<{ filed: OpenSetup[]; failed: SetupEdit[]; error?: string }> {
  const open = await openSetups(deps);
  const filed: OpenSetup[] = [];
  const failed: SetupEdit[] = [];
  let error: string | undefined;
  for (const s of setups) {
    const there = open.find(o => same(o.repo, s.repo) && o.area === s.area);
    if (there) { filed.push(there); continue; }
    const { title, body } = setupIssue(s);
    try {
      const url = (await deps.gh(["issue", "create", "-R", deps.self, "--title", title, "--body", body, "--label", readyLabel])).trim().split("\n").at(-1)!;
      filed.push({ repo: s.repo, area: s.area, url });
    } catch (e) { failed.push(s); error = (e as Error).message; }
  }
  return { filed, failed, ...(error ? { error } : {}) };
}

/** Opens the pull request for the staged edits, set to merge when CI passes. */
export async function saveEdits(deps: SaveDeps, edits: readonly ManagedEdit[]): Promise<SavedEdit & { warning?: string }> {
  const { github } = deps;
  const [owner, repo] = deps.self.split("/");
  const open = await openEdit(deps);
  if (open) throw new Error(`the last change is still merging (${open.url}); save again once it's in`);
  const main = JSON.parse(await deps.gh(["api", `repos/${deps.self}/commits/main`, "--jq", "{sha}"])) as { sha: string };
  const next = editConfig((await github.fileAt(owner, repo, main.sha, CONFIG_PATH)).toString("utf8"), edits);
  const title = edits.length === 1 ? describeEdit(edits[0]) : `Managed apps: ${edits.length} changes`;
  const branch = `${BRANCH}${(deps.now?.() ?? new Date()).toISOString().replace(/\D/g, "").slice(0, 14)}`;
  await github.commitFiles(owner, repo, branch, main.sha, title, [{ path: CONFIG_PATH, content: next }]);
  const pull = await github.createPull(owner, repo, {
    head: branch, base: "main", title,
    body: `Changed by the owner in \`runner managed\`:\n\n${edits.map(e => `- ${describeEdit(e)}`).join("\n")}\n\nMerges by itself once CI passes.`,
  });
  const url = `https://github.com/${deps.self}/pull/${pull.number}`;
  const warnings: string[] = [];
  await deps.gh(["pr", "merge", String(pull.number), "-R", deps.self, "--auto", "--squash"]).catch((e: Error) => warnings.push(`it won't merge by itself (${e.message}); merge it on GitHub`));
  return { number: pull.number, url, ...(warnings.length ? { warning: warnings.join("; ") } : {}) };
}

/** A change saved earlier (from any Mac) that hasn't merged yet. */
export async function openEdit(deps: Pick<SaveDeps, "gh" | "self">): Promise<SavedEdit | null> {
  const prs = JSON.parse(await deps.gh(["pr", "list", "-R", deps.self, "--state", "open", "--limit", "100", "--json", "number,url,headRefName,isCrossRepository"])) as
    (SavedEdit & { headRefName: string; isCrossRepository: boolean })[];
  const pr = prs.find(p => p.headRefName.startsWith(BRANCH) && !p.isCrossRepository);
  return pr ? { number: pr.number, url: pr.url } : null;
}

/** How a saved change is doing. main requires up-to-date branches, so one that fell behind is brought up to date. */
export async function followEdit(deps: Pick<SaveDeps, "gh" | "self">, saved: SavedEdit): Promise<EditProgress> {
  const pr = JSON.parse(await deps.gh(["pr", "view", String(saved.number), "-R", deps.self, "--json", "state,mergeStateStatus,statusCheckRollup"])) as
    { state: string; mergeStateStatus: string; statusCheckRollup: { name?: string; conclusion?: string }[] };
  if (pr.state === "MERGED") return { state: "merged", text: `#${saved.number} merged; the runners pick it up within a few minutes` };
  if (pr.state === "CLOSED") return { state: "failed", text: `#${saved.number} was closed without merging` };
  const bad = pr.statusCheckRollup.find(c => ["FAILURE", "TIMED_OUT", "CANCELLED"].includes(c.conclusion ?? ""));
  if (bad) return { state: "failed", text: `#${saved.number} didn't pass ${bad.name ?? "CI"}: ${saved.url}` };
  if (pr.mergeStateStatus === "DIRTY") return { state: "failed", text: `#${saved.number} conflicts with main: ${saved.url}` };
  if (pr.mergeStateStatus === "BEHIND") await deps.gh(["pr", "update-branch", String(saved.number), "-R", deps.self]);
  return { state: "waiting", text: `#${saved.number} merges when CI passes (about 3 min)` };
}
