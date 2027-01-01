import { asoApps, type RunnerConfig, type SwitchArea } from "./config.js";
import type { DiscordLayout } from "./discordRecords.js";
import type { GitHubApi } from "./github.js";
import { guessChecks, REPO } from "./managedEdit.js";

/**
 * `runner managed scan <owner/repo>`: what isobot can work out about an app by itself, so adding one doesn't mean
 * filling in every area by hand. Read-only: it reads the repository, the store accounts' app lists and the Discord
 * layout triage keeps, and changes nothing.
 *
 * Ids found in the code are only candidates (tests, widgets and samples have some too). One counts as the app's when
 * the store account has an app with it.
 */
export interface StoreApp { id: string; name: string; /** Bundle id or Play package. */ bundle: string }
/** An id from the code, where it was found, and the store's app for it. `app: null`: the store has none. Undefined: the store couldn't be read. */
export interface PlatformFacts { project: string; ids: string[]; app?: StoreApp | null }

export interface AppFacts {
  repo: string;
  ios: PlatformFacts | null;
  android: PlatformFacts | null;
  /** Sites whose home page names its own address, likeliest first. */
  sites: { host: string; path: string }[];
  storekit: string[];
  /** Recorded tests in .argent/e2e. */
  e2e: number;
  workflows: string[];
  discord: { name: string; updates?: string; overview?: string } | null;
  /** Commands that should build and test the app, worked out from its layout. Guesses until they've run (`--test`). */
  checks: string[];
  /** Directories with each platform's own code. Empty for a cross-platform project, where they can't be told apart. */
  code: { ios: string[]; android: string[] };
  /** What couldn't be read, so a gap isn't taken for an answer. */
  problems: string[];
}

export interface ScanDeps {
  github: Pick<GitHubApi, "defaultBranch"> & Pick<Required<GitHubApi>, "fileAt" | "treePaths">;
  appStore: () => Promise<StoreApp[]>;
  play: () => Promise<StoreApp[]>;
  discord: DiscordLayout | null;
  config: RunnerConfig;
}

/** The apps in `asc apps list`. An answer of another shape is an error, not an account without apps. */
export function ascApps(json: unknown): StoreApp[] {
  const data = (json as { data?: { id: string; attributes: { name: string; bundleId: string } }[] } | null)?.data;
  if (!Array.isArray(data)) throw new Error("asc's app list wasn't readable");
  return data.map(a => ({ id: a.id, name: a.attributes.name, bundle: a.attributes.bundleId }));
}

/** The apps in `gplay apps list`: a bare list with --paginate, else under `apps`. */
export function playApps(json: unknown): StoreApp[] {
  const apps = (Array.isArray(json) ? json : (json as { apps?: unknown } | null)?.apps) as { displayName: string; packageName: string }[] | undefined;
  if (!Array.isArray(apps)) throw new Error("gplay's app list wasn't readable");
  return apps.map(a => ({ id: a.packageName, name: a.displayName, bundle: a.packageName }));
}

const SKIP = /(^|\/)(node_modules|vendor|Pods|Carthage|\.build|build|dist|fixtures?|examples?|samples?|third_?party|plugins)\//i;
const IOS = /(^|\/)(project\.ya?ml|[^/]+\.xcodeproj\/project\.pbxproj)$/;
const ANDROID = /(^|\/)build\.gradle(\.kts)?$/;
/** Cross-platform configs that hold both ids. */
const SHARED = /(^|\/)(app\.json|app\.config\.(js|ts|mjs)|tauri(\.\w+)?\.conf\.json)$/;
const MAX_FILES = 40;
const depth = (p: string) => p.split("/").length;
const shallow = (a: string, b: string) => depth(a) - depth(b) || a.localeCompare(b);
const all = (text: string, re: RegExp) => [...text.matchAll(re)].map(m => m[1]);
const ID = "[A-Za-z][\\w-]*(?:\\.[\\w-]+)+";

export function iosIds(text: string): string[] {
  return [...new Set([
    ...all(text, new RegExp(`PRODUCT_BUNDLE_IDENTIFIER"?\\s*[:=]\\s*"?(${ID})"?\\s*(?:[;,}#\\n]|$)`, "g")),
    ...all(text, new RegExp(`["']?\\b(?:bundleIdentifier|identifier)["']?\\s*:\\s*["'](${ID})["']`, "g")),
  ])];
}

export function androidIds(text: string): string[] {
  return [...new Set([
    ...all(text, new RegExp(`\\bapplicationId\\s*=?\\s*["'](${ID})["']`, "g")),
    ...all(text, new RegExp(`["']?\\bpackage["']?\\s*:\\s*["'](${ID})["']`, "g")),
    ...all(text, new RegExp(`["']identifier["']\\s*:\\s*["'](${ID})["']`, "g")),
  ])];
}

/** The host a page says it is the home page of (canonical link, else og:url), or null. */
export function homeHost(html: string): string | null {
  for (const [tag, attr] of [[/<link\b[^>]*\brel=["']?canonical\b[^>]*>/i, "href"], [/<meta\b[^>]*\bproperty=["']og:url["'][^>]*>/i, "content"]] as const) {
    const found = tag.exec(html)?.[0];
    const value = found && new RegExp(`\\b${attr}=["']([^"']+)["']`, "i").exec(found)?.[1];
    if (!value) continue;
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && url.pathname === "/") return url.hostname;
    } catch { /* not an address */ }
  }
  return null;
}

/** The project an id was found in, preferring one whose id the store knows. */
function pick(found: { path: string; ids: string[] }[], apps: StoreApp[] | null): PlatformFacts | null {
  if (!found.length) return null;
  const ids = [...new Set(found.flatMap(f => f.ids))];
  for (const f of found) {
    const app = apps?.find(a => f.ids.some(id => id.toLowerCase() === a.bundle.toLowerCase()));
    if (app) return { project: f.path, ids, app };
  }
  return { project: found[0].path, ids, ...(apps ? { app: null } : {}) };
}

const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/") + 1);
const shell = (s: string) => /^[\w./@+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
const NOT_APP = /tests?$|^(scripts?|tools?|website|site|docs|landing|artifacts)$|plugin/i;

/** The unsigned simulator build for an Xcode or XcodeGen project, or null for a generated or cross-platform one. */
export function iosBuild(project: string, text: string, paths: readonly string[]): string | null {
  if (!IOS.test(project) || /(^|\/)gen\//.test(project)) return null;
  const build = (name: string, scheme: string) => `xcodebuild build -project ${shell(name)} -scheme ${shell(scheme)} -destination 'generic/platform=iOS Simulator' -derivedDataPath .derived/isobot-app -quiet CODE_SIGNING_ALLOWED=NO`;
  if (/project\.ya?ml$/.test(project)) {
    const name = /^name:\s*["']?([^"'#\n]+?)["']?\s*(?:#.*)?$/m.exec(text)?.[1];
    if (!name) return null;
    const dir = dirOf(project);
    return `${dir ? `cd ${shell(dir.slice(0, -1))} && ` : ""}PATH="$PATH:/opt/homebrew/bin" xcodegen --quiet && ${build(`${name}.xcodeproj`, name)}`;
  }
  const bundle = project.slice(0, -"/project.pbxproj".length);
  const name = bundle.split("/").at(-1)!.replace(/\.xcodeproj$/, "");
  const schemes = paths.filter(p => p.startsWith(`${bundle}/xcshareddata/xcschemes/`) && p.endsWith(".xcscheme")).map(p => p.split("/").at(-1)!.slice(0, -".xcscheme".length));
  const scheme = schemes.length === 0 || schemes.includes(name) ? name : schemes.filter(x => !/tests?|widget|watch|mac/i.test(x)).sort((a, b) => a.length - b.length)[0];
  return scheme ? build(bundle, scheme) : null;
}

/** `swift test` for packages near the top that have tests; the root one is guessChecks'. */
const packageTests = (paths: readonly string[]) => paths.filter(p => /^[^/]+\/([^/]+\/)?Package\.swift$/.test(p) && paths.some(q => q.startsWith(`${dirOf(p)}Tests/`) && q.endsWith(".swift")))
  .map(p => `swift test --package-path ${shell(dirOf(p).slice(0, -1))} --scratch-path .derived/isobot-swift-${dirOf(p).replace(/\W+/g, "-").replace(/-$/, "")}`);

/** Gradle's tests for an app below the top (apps/android); guessChecks has the root and android/. */
export function gradleTests(project: string, paths: readonly string[]): string | null {
  if (!ANDROID.test(project) || /(^|\/)gen\//.test(project)) return null;
  const root = paths.filter(p => /(^|\/)gradlew$/.test(p) && project.startsWith(dirOf(p))).sort((a, b) => b.length - a.length)[0];
  if (!root || root === "gradlew" || root === "android/gradlew") return null;
  return `cd ${shell(dirOf(root).slice(0, -1))} && ./gradlew --console=plain --no-daemon test`;
}

function codeDirs(own: readonly string[], ios: PlatformFacts | null, android: PlatformFacts | null): AppFacts["code"] {
  if (!ios || !android || !IOS.test(ios.project) || !ANDROID.test(android.project)) return { ios: [], android: [] };
  const gradle = dirOf(android.project).replace(/\/$/, "").split("/").slice(0, -1).join("/");
  // The folder around an .xcodeproj, or around project.yml.
  const root = dirOf(ios.project.replace(/\/project\.pbxproj$/, ""));
  const dirs = new Set(own.filter(p => p.endsWith(".swift") && p.startsWith(root) && !(gradle && p.startsWith(`${gradle}/`))).map(p => p.slice(root.length).split("/")).filter(p => p.length > 1).map(p => p[0]));
  return { ios: [...dirs].filter(d => !NOT_APP.test(d)).map(d => root + d).sort(), android: gradle ? [gradle] : [] };
}

export async function scanApp(deps: ScanDeps, name: string): Promise<AppFacts> {
  if (!REPO.test(name)) throw new Error("Usage: managed scan <owner/repo> [--json]");
  const [owner, repo] = name.split("/");
  const problems: string[] = [];
  const { github } = deps;
  let branch: string;
  let paths: string[];
  try {
    branch = await github.defaultBranch(owner, repo);
    paths = await github.treePaths(owner, repo, branch);
  } catch (error) {
    throw new Error(`isobot can't read ${name}: ${(error as Error).message}. Check the name, and that isobot's GitHub App is installed for it`);
  }
  const attempt = async <T>(what: string, read: () => Promise<T>): Promise<T | null> => {
    try { return await read(); } catch (error) { problems.push(`${what}: ${(error as Error).message}`); return null; }
  };
  const own = paths.filter(p => !SKIP.test(p)).sort(shallow);
  const pages = own.filter(p => /(^|\/)index\.html$/.test(p) && !/screenshots?\//i.test(p));
  const wanted = (re: RegExp) => {
    const hits = own.filter(p => re.test(p));
    if (hits.length > MAX_FILES) problems.push(`only the first ${MAX_FILES} of ${hits.length} files like ${hits[0]} were read`);
    return hits.slice(0, MAX_FILES);
  };
  // A site's translations and articles have their own index.html deeper down; its home page comes first.
  const homes = pages.filter(p => !pages.some(q => q !== p && p.startsWith(q.slice(0, -"index.html".length)))).slice(0, MAX_FILES);
  const files = [...new Set([...wanted(IOS), ...wanted(ANDROID), ...wanted(SHARED), ...homes, ...own.filter(p => p === "package.json")])];
  const text = new Map<string, string>();
  const queue = [...files];
  const reader = async () => {
    for (let p = queue.shift(); p !== undefined; p = queue.shift()) {
      const file = p;
      const read = await attempt(file, async () => (await github.fileAt(owner, repo, branch, file)).toString("utf8"));
      if (read !== null) text.set(file, read);
    }
  };
  const [apple, google] = await Promise.all([
    attempt("App Store Connect", deps.appStore), attempt("Google Play", deps.play), ...Array.from({ length: 6 }, reader),
  ]) as [StoreApp[] | null, StoreApp[] | null, ...unknown[]];

  const found = (re: RegExp, ids: (text: string) => string[]) =>
    files.filter(p => re.test(p) || SHARED.test(p)).map(path => ({ path, ids: ids(text.get(path) ?? "") })).filter(f => f.ids.length);
  const sites = homes.flatMap(p => {
    const host = homeHost(text.get(p) ?? "");
    return host ? [{ host, path: p.slice(0, -"index.html".length) || "./" }] : [];
  });
  const category = Object.entries(deps.config.discordCategories ?? {}).filter(([, r]) => r.toLowerCase() === name.toLowerCase()).map(([c]) => c.toLowerCase());
  const section = deps.discord?.sections.find(s => category.includes(s.name.toLowerCase()))
    ?? deps.discord?.sections.find(s => s.name.toLowerCase() === repo.toLowerCase());
  if (!deps.discord) problems.push("Discord: triage hasn't recorded the server's channels yet");
  const ios = pick(found(IOS, iosIds), apple);
  const android = pick(found(ANDROID, androidIds), google);
  const iosCommand = ios && iosBuild(ios.project, text.get(ios.project) ?? "", paths);
  const androidCommand = android && gradleTests(android.project, paths);
  const channel = (n: string) => section?.channels.find(c => c.name.toLowerCase() === n)?.id;
  return {
    repo: name,
    ios,
    android,
    sites,
    storekit: own.filter(p => p.endsWith(".storekit")),
    e2e: paths.filter(p => /^\.argent\/e2e\/.+\.ya?ml$/.test(p)).length,
    workflows: paths.filter(p => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p)).map(p => p.split("/").at(-1)!),
    discord: section ? { name: section.name, updates: channel("updates"), overview: channel("overview") } : null,
    checks: [...packageTests(own), ...(iosCommand ? [iosCommand] : []), ...(androidCommand ? [androidCommand] : []), ...guessChecks(paths, text.get("package.json"))],
    code: codeDirs(own, ios, android),
    problems,
  };
}

/** For an area: what's still missing before it could run. Empty: everything the scan can look for is there. */
export function missingFor(facts: AppFacts, config: RunnerConfig): Partial<Record<SwitchArea, string[]>> {
  const store = Boolean(facts.ios?.app || facts.android?.app);
  const listing = store ? [] : ["a store listing"];
  const site = facts.sites.length ? [] : ["a site"];
  const tracked = asoApps(config).some(a => a.aso.appId === facts.ios?.app?.id || a.aso.appId === facts.android?.app?.id);
  return {
    security: [],
    crashes: listing,
    pricing: listing,
    growth: listing,
    aso: [...listing, ...(tracked ? [] : ["the app in ASO Tracker"])],
    ads: facts.ios?.app ? [] : ["an App Store app"],
    parity: facts.ios && facts.android ? [] : [facts.ios ? "an Android app" : "an iOS app"],
    site,
    seo: [...site, "an OpenSEO project, and how the site is checked and published"],
    aeo: [...site, "an OpenSEO project"],
    e2e: facts.e2e ? [] : ["recorded tests in .argent/e2e"],
    ios: [...(facts.ios?.app ? [] : ["an App Store app"]), "a tested release build"],
    play: [...(facts.android?.app ? [] : ["a Google Play app"]), "a tested release build"],
    discordRead: facts.discord ? [] : ["a category on the Discord server"],
    discordPosts: facts.discord?.updates ? [] : ["an #updates channel"],
    discordOverview: facts.discord?.overview ? [] : ["an #overview channel"],
  };
}

export function scanText(facts: AppFacts, config: RunnerConfig): string {
  const row = (label: string, value: string) => `  ${label.padEnd(17)}${value}`;
  const platform = (label: string, p: PlatformFacts | null, store: string) => p === null ? row(label, "none found")
    : row(label, `${p.app ? `${p.app.name} (${p.app.id})` : p.app === null ? `${p.ids[0]}, not on ${store} yet` : `${p.ids[0]}; ${store} couldn't be read`} · ${p.project}`);
  const missing = Object.entries(missingFor(facts, config));
  return [
    facts.repo, "", "Found",
    platform("iOS", facts.ios, "App Store Connect"),
    platform("Android", facts.android, "Google Play"),
    row("Website", facts.sites.map(s => `${s.host} · ${s.path}`).join(", ") || "none found"),
    row("Purchases", facts.storekit.join(", ") || "no StoreKit file"),
    row("E2E tests", String(facts.e2e)),
    row("Discord", facts.discord ? `${facts.discord.name}${facts.discord.updates ? " #updates" : ""}${facts.discord.overview ? " #overview" : ""}` : "no category"),
    ...(facts.checks.length ? facts.checks.map((c, i) => row(i ? "" : "Checks", c)) : [row("Checks", "none guessed")]),
    "", "Ready", `  ${missing.filter(([, m]) => !m.length).map(([a]) => a).join(", ")}`,
    "", "Needs more", ...missing.filter(([, m]) => m.length).map(([a, m]) => row(a, m.join("; "))),
    ...(facts.problems.length ? ["", "Couldn't read", ...facts.problems.map(p => `  ${p}`)] : []),
  ].map(l => l.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")).join("\n");
}
