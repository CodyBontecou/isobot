import { isDeepStrictEqual } from "node:util";
import { SWITCHABLE, validateConfig, type RepoPolicy, type RunnerConfig, type SwitchArea } from "./config.js";
import type { GitHubApi } from "./github.js";

/**
 * Changing what isobot manages from `runner managed`: areas switched on or off per app, and new apps.
 *
 * The config is the one place that says what's managed, so a save is a pull request to runner/config/isobot.json that
 * merges itself once CI passes. Every runner then picks it up as it does any config change (selfUpdate.ts on the Macs,
 * deploy-cloud.yml for the control container). The live checkout is never written.
 *
 * Edits are made to the file's text, so its hand formatting stays; editConfig checks the result against the same edit
 * made to the parsed config, and refuses anything else.
 */
export type ManagedEdit =
  | { kind: "toggle"; repo: string; area: SwitchArea; on: boolean }
  | { kind: "add"; repo: string; checks: string[] };

export const CONFIG_PATH = "runner/config/isobot.json";
export const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[\w.-]+$/;

export const isSwitchable = (area: string): area is SwitchArea => (SWITCHABLE as readonly string[]).includes(area);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What an app has to have before an area can be switched on, for areas that need more than a switch. */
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
};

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

/** The edit made to the parsed config; editConfig's text has to come out the same. */
function editParsed(config: RunnerConfig, edit: ManagedEdit): void {
  const name = Object.keys(config.repos).find(r => same(r, edit.repo));
  if (edit.kind === "add") {
    if (name) throw new Error(`${name} is already managed`);
    config.repos[edit.repo] = newPolicy(edit.checks);
    return;
  }
  if (!name) throw new Error(`${edit.repo} isn't managed`);
  const policy = config.repos[name];
  const off = new Set(policy.off ?? []);
  if (!edit.on) off.add(edit.area);
  else if (!off.delete(edit.area) && canSwitchOn(config, name).includes(edit.area)) {
    if (edit.area === "growth") policy.growth = {};
    else config.i18n!.repos = [name, ...config.i18n!.repos!];
  }
  if (off.size) policy.off = SWITCHABLE.filter(a => off.has(a));
  else delete policy.off;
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
      // `off` always sits first in the block, where a reader sees it before the setup it switches off.
      let block = out.slice(start, end).replace(/\n      "off": \[[^\]]*\],?/, "");
      if (policy.growth && !before.repos[name].growth) block = `\n      "growth": {},${block}`;
      if (policy.off) block = `\n      "off": [${policy.off.map(a => JSON.stringify(a)).join(", ")}]${block.trim() ? "," : ""}${block}`;
      out = out.slice(0, start) + block + out.slice(end);
      if ((want.i18n?.repos?.length ?? 0) > (before.i18n?.repos?.length ?? 0)) {
        out = out.replace(/(\n  "i18n": \{[\s\S]*?\n    "repos": \[)(\s*)/, (_, head: string, space: string) => `${head}${space}${JSON.stringify(name)}, `);
      }
    }
    if (!isDeepStrictEqual(JSON.parse(out), JSON.parse(JSON.stringify(want)))) throw new Error(`couldn't edit the config for ${edit.repo} cleanly; change ${CONFIG_PATH} by hand`);
  }
  validateConfig(JSON.parse(out) as RunnerConfig);
  return out;
}

export function describeEdit(edit: ManagedEdit): string {
  if (edit.kind === "add") return `Manage ${edit.repo} (isobot opens PRs, you merge)`;
  return `${edit.repo}: ${edit.area} ${edit.on ? "on" : "off"}`;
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

/** Looks a repository up before it's added: that isobot can read it, and which checks it seems to have. */
export async function lookUp(github: EditGitHub, name: string): Promise<{ checks: string[] }> {
  const [owner, repo] = name.split("/");
  try {
    const branch = await github.defaultBranch(owner, repo);
    const paths = await github.treePaths(owner, repo, branch);
    const pkg = paths.includes("package.json") ? (await github.fileAt(owner, repo, branch, "package.json")).toString("utf8") : undefined;
    return { checks: guessChecks(paths, pkg) };
  } catch (error) {
    throw new Error(`isobot can't read ${name}: ${(error as Error).message}. Check the name, and that isobot's GitHub App is installed for it`);
  }
}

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
