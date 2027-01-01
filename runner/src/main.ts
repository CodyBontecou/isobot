#!/usr/bin/env node
import { ciEvidence, infraOnly } from "./ciErrors.js";
import { downloadCapped, ffmpegFrames, type EvidenceDeps } from "./evidence.js";
import { ImapFlow } from "imapflow";
import { ProductionRelease, nextSlot, productionSettings } from "./production.js";
import { newestBuildVersion, ReleaseTrain } from "./train.js";
import { ContentTrain } from "./content.js";
import { AsoTrain, TRANSIENT_ASC, type AsoClient, type OwnerDraft } from "./aso.js";
import { AppAnalytics, failure } from "./analytics.js";
import { AppleSales } from "./sales.js";
import { GoogleAuth, PlayPublisher } from "./google.js";
import { PlayAnalytics, ratingsText } from "./playAnalytics.js";
import { ArtifactSync } from "./artifacts.js";
import { CrashAudit } from "./crashes.js";
import { SecurityAudit, securityDetailKey } from "./security.js";
import { SiteAudit } from "./siteAudit.js";
import { AppRescan, type RescanResult, type StoreLists } from "./appRescan.js";
import { FailureReview } from "./failureReview.js";
import { NightlyE2e } from "./nightlyE2e.js";
import { ParityAudit } from "./parity.js";
import { Experiments, fetchReportJson } from "./experiments.js";
import { GrowthLoop, growthBrief, growthHold } from "./growth.js";
import { I18nTrain, type I18nDeps } from "./i18n.js";
import { TrainGate } from "./trainGate.js";
import { JobReview } from "./jobReview.js";
import { MergeOutcomes } from "./outcomes.js";
import { ReviewEval } from "./reviewEval.js";
import { liveProductionRelease, PlayRollout, planText } from "./playRollout.js";
import { SEARCH_CONSOLE_POLL_MS, SearchConsole } from "./searchConsole.js";
import { APPLE_ADS_POLL_MS, AppleAds, AppleAdsApi } from "./appleAds.js";
import { PlayTrain } from "./playTrain.js";
import { BetaPosts } from "./betas.js";
import { Overviews } from "./overviews.js";
import { PricingTrain } from "./pricing.js";
import { recordBuiltFrom, recordFixedBy, ReleaseDiscovery } from "./reporterDiscovery.js";
import { ReporterUpdates } from "./reporters.js";
import { appStoreReplier, discordReplier, emailReplier, stopChecker } from "./reporterSend.js";
import type { CheckReport } from "./policy.js";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builderSettings, ClaudeCodeBuilder, personalPaths } from "./builder.js";
import { BoardChat } from "./boardChat.js";
import { BOARD_RULES, chatAllowlist, claudeChatModel, StaffChat } from "./chat.js";
import { ChatToolServer } from "./chatMcp.js";
import { DiscordApi } from "./discordApi.js";
import { CloudRepo, HttpSandboxApi, relayChecks, relayTools, remoteExec, remoteTranscript, sandboxName } from "./cloud.js";
import { RelayAgent, relayAndroidTemplates, relayCaps } from "./relayAgent.js";
import { CodexBuilder } from "./codex.js";
import { EngineLimits, RoutedBuilder } from "./engines.js";
import type { Builder } from "./builder.js";
import { applyLiveConfig, applyRunnerLimits, areaOn, asoApps, buildsSetting, cloudRepos, configChange, configuredRepos, contentRepos, engineChoice, LIVE_ROOT, loadConfig, loadEnvironment, outsideLimits, policyFor, voxNotebookDir, type Builds, type Environment, type RunnerConfig } from "./config.js";
import { Repo } from "./git.js";
import { GitHub } from "./github.js";
import { TERMINAL_MARKER } from "./notes.js";
import { VERIFY_NOTE } from "./deviceChecks.js";
import { Handoff, HandoffWatch } from "./handoff.js";
import { Herdr } from "./herdr.js";
import { HANDOFF, Notifier } from "./notify.js";
import { Pipeline } from "./pipeline.js";
import { runChecks } from "./checks.js";
import { buildMetrics } from "./metrics.js";
import { readNotebook } from "./voxNotebook.js";
import { latestSweep, formatSweep, PrSweep } from "./prSweep.js";
import { formatSweep as formatIssueSweep, IssueSweep } from "./issueHygiene.js";
import { AUTO_RETRY_DELAYS_MS, autoRetry, autoRetryLine, ledger } from "./autoRetry.js";
import { PURSUIT_DELAYS_MS, pursuePrs, pursuitLine } from "./prPursuit.js";
import { Decisions, decisionReport, formatDecisionReport, lastBuildSummary, severityRater } from "./decisions.js";
import { jevDecider } from "./jev.js";
import { openRouterSecondOpinion } from "./tripwires.js";
import { HISTORY_SYNC_MS, HistorySync, httpHistory } from "./history.js";
import { mirrorDoctorLine, restoreStoreOnStart, startStoreMirror, storeMirrorCommand, STORE_MIRROR_FLUSH_MS } from "./storeMirror.js";
import { BOARD_ACTIONS, runBoardAction, type BoardActionKind } from "./boardActions.js";
import { FAILED_WINDOW_MS, formatQueue, queueSnapshot, type QueueSnapshot } from "./queue.js";
import { OwnerGrants, ownerConfig, parseEnvFile } from "./owner.js";
import { eventInspector, eventRef, issueSummary, jobDetails, runQueueTui } from "./queueTui.js";
import { header, runStoresTui, storesLines, storesSnapshot } from "./storesView.js";
import { describeEdit, fileSetups, followEdit, openEdit, openSetups, saveEdits, type ManagedEdit, type SetupEdit } from "./managedEdit.js";
import { appFill, foundLine } from "./appFill.js";
import { ascApps, playApps, scanApp, scanText, type AppFacts } from "./appScan.js";
import { LAYOUT_KEY, type DiscordLayout } from "./discordRecords.js";
import { AREAS, managedSnapshot, managedText, runManagedTui, type ManagedEditor } from "./managedView.js";
import { describeEvent } from "./events.js";
import { MacActions } from "./macActions.js";
import { fetchCloudSession, fetchSession, httpSessionStore, keepSession, type SessionStoreClient, type StoredSession } from "./sessionStore.js";
import { transcriptPath } from "./buildTimeline.js";
import { bestConversation, type KeptCopy, choiceFor, claudeTab, conversations, openRexTab, sessionInfo, type Conversation, type SessionInfo } from "./claudeTab.js";
import { OriginCache } from "./origin.js";
import { Priorities } from "./priority.js";
import { GOVERNOR_DEFAULTS, Governor, deviceSlots, type GovernorState } from "./governor.js";
import { NeedsCache } from "./queueNeeds.js";
import { Dashboard, WEEKDAYS, every, nextDailyAt, nextWeeklyAt, type ScheduleItem } from "./dashboard.js";
import { type Duty, DUTIES, laneOf } from "./duties.js";
import { httpCoordinator, type LaneOptions, Leadership, RENEW_MS } from "./leader.js";
import { AutoBuilds, Standby } from "./standby.js";
import { Awake, heartbeatAge, onBattery, pingHeartbeat, readHeartbeat, rotateLog, shownHeartbeat, writeHeartbeat } from "./ops.js";
import { GateRunner } from "./gate.js";
import { backgroundChildren, killAllChildren, pauseChildren, run, runningChildren, setGitIdentity, sh, workerEnv } from "./proc.js";
import { SelfUpdate } from "./selfUpdate.js";
import { sandboxed, sandboxProfile, runnerSecretPaths } from "./sandbox.js";
import { ensureShims } from "./shims.js";
import { hasDevices, localDevices, PLATFORMS, type DeviceBudget, type LocalDevices } from "./devices.js";
import { removeDerivedData } from "./cleanup.js";
import { Store } from "./store.js";
import { explainGrants } from "./grants.js";
import { followUpLines, inspect } from "./inspect.js";
import type { ChatToolDeps, LiveStatus } from "./chatTools.js";
import { ScrawlIntake } from "./scrawl.js";
import { TreeIntake, TreeReporter } from "./tree.js";
import { Budget, budgetReport, describePlan, withUsage } from "./budget.js";
import { AppStoreSource, DiscordSource, EmailSource, GitHubSource, VoxSource, triage, type Source } from "./triage.js";

function loadEnvFiles(): void {
  const home = process.env.ISOBOT_HOME ?? path.join(process.env.HOME ?? "", "Library", "Application Support", "isobot");
  for (const file of [path.join(home, "runner.env"), path.resolve(process.cwd(), ".env.runner")]) {
    if (existsSync(file)) process.loadEnvFile(file);
  }
}

interface Runtime {
  config: RunnerConfig;
  env: Environment;
  /** The control container as a backup (standby.ts); unset everywhere else. */
  standby?: Standby;
  /** What this runner builds right now (ISOBOT_BUILDS, or what "auto" and standby make of it). */
  buildsNow: () => Builds;
  store: Store;
  github: GitHub;
  pipeline: Pipeline;
  /** The decision model's live severity and shadow answers (decisions.ts); null without OPENROUTER_API_KEY. */
  decisions: Decisions | null;
  /** Severities of queued work, so it starts in priority order (priority.ts). */
  priorities: Priorities;
  /** The Claude token budget (budget.ts). */
  budget: Budget;
  /** How many builds this Mac runs right now (governor.ts); null when off. */
  governor: Governor | null;
  /** The job device slots; the governor gives the ceiling only while the Mac is idle (deviceSlots). */
  deviceBudget: DeviceBudget;
  sources: Source[];
  builder: ClaudeCodeBuilder;
  notifier: Notifier;
  checks: (cwd: string, commands: string[], options: { timeoutMs?: number; sandbox: boolean; env?: Record<string, string> }) => Promise<CheckReport>;
  devices: LocalDevices;
  /** This Mac's end of the relay for cloud builds (relayAgent.ts); null without ISOBOT_RELAY_AGENT_TOKEN. */
  relayAgent: RelayAgent | null;
  repoFor: (owner: string, repo: string) => Repo;
  train: ReleaseTrain;
  /** Weekly App Store releases of soaked TestFlight builds (production.ts). */
  production: ProductionRelease;
  content: ContentTrain;
  aso: AsoTrain;
  /** Phone Scrawl captures → issues (scrawl.ts); null without the scrawl block or the Pi URL/token. */
  scrawl: ScrawlIntake | null;
  /** Prompt Tree (tree.ts): the leader's intake of sent turns (null unless tree.enabled), and every runner's reporter (null without the Pi URL/token). */
  tree: TreeIntake | null;
  treeReporter: TreeReporter | null;
  analytics: AppAnalytics;
  /** Apple's Sales and Trends reports, kept for good (sales.ts); null without a vendor number. */
  sales: AppleSales | null;
  /** Play Console's bulk reports for the Play apps of the ASO train; null without aso.playReportsBucket. */
  playAnalytics: PlayAnalytics | null;
  /** Crashes from Google Play, the App Store and TestFlight (crashes.ts); off without config.crashes. */
  crashes: CrashAudit;
  /** The nightly security audit (security.ts); off without config.security. */
  security: SecurityAudit;
  /** The nightly scan of every app for areas it could add (appRescan.ts); off without config.appScan. */
  appRescan: AppRescan;
  /** The nightly review of repeated check failures (failureReview.ts); off without config.failureReview. */
  failureReview: FailureReview;
  /** The nightly i18n train (i18n.ts); off without config.i18n. */
  i18n: I18nTrain;
  /** Checks the trains' own PRs pass before they merge (trainGate.ts); none without a repository's trainChecks. */
  trainGate: TrainGate;
  /** The weekly site consistency audit (siteAudit.ts); off without config.siteAudit. */
  siteAudit: SiteAudit;
  /** The nightly e2e regression run (nightlyE2e.ts); off unless a repository sets e2eNightly.enabled. */
  nightlyE2e: NightlyE2e;
  /** The weekly iOS/Android feature parity audit (parity.ts); off without config.parity. */
  parity: ParityAudit;
  /** The growth loop (growth.ts); off without config.growth. */
  growth: GrowthLoop;
  /** A/B experiments run by isobot (experiments.ts); off without config.experiments. */
  experiments: Experiments;
  /** The job board review (jobReview.ts); off without config.jobReview. */
  jobReview: JobReview;
  /** What happens to merged isobot work: reverts, bad-merge labels, security findings; the merge breaker (outcomes.ts). */
  outcomes: MergeOutcomes;
  /** Replays the reviewer on past PRs (reviewEval.ts). */
  reviewEval: ReviewEval;
  /** Staged Play production rollouts moved forward on their own (playRollout.ts); null without config.playRollout. */
  playRollout: PlayRollout | null;
  /** Search Console reconcile (searchConsole.ts): verify sites, submit and remove sitemaps; off without config.searchConsole. */
  searchConsole: SearchConsole;
  /** Apple Ads within the weekly cap (appleAds.ts); off without config.appleAds and the ISOBOT_APPLE_ADS_* credentials. */
  appleAds: AppleAds;
  /** Merged work built for Google Play and promoted to production (playTrain.ts); null without a Google key. */
  playTrain: PlayTrain | null;
  /** New TestFlight and Google Play testing builds posted in each app's Discord channel (betas.ts); off without config.betas. */
  betas: BetaPosts;
  overviews: Overviews;
  /** isobot's own price changes on the App Store and Google Play (pricing.ts); off without config.pricing. */
  pricing: PricingTrain;
  /** Updates to the people who reported a change, once it's live (reporters.ts); off without config.reporters. */
  reporters: ReporterUpdates;
  /** Finds the releases carrying closed issues' fixes for `reporters` (reporterDiscovery.ts). */
  reporterDiscovery: ReleaseDiscovery;
  /** Every open PR in the configured repos, sorted into what needs the owner (prSweep.ts); on unless prSweep.enabled is false. */
  prSweep: PrSweep;
  /** Open isobot-filed issues that duplicate one just fixed, closed (issueHygiene.ts); on unless issueSweep is false. */
  issueSweep: IssueSweep;
  /** The board's Artifacts view, listed from claude.ai every few hours (artifacts.ts); off without config.artifacts. */
  artifacts: ArtifactSync;
  /** Runner secrets and state, for settings that keep agents out of them. */
  secrets: string[];
  /** Messages carrying a 💻 (Herdr handoff), when it's on. */
  handoff?: HandoffWatch;
  /** auto role: the watchdog lease that decides whether this runner leads (leader.ts). */
  leadership?: Leadership;
}

/** Set once the runner starts stopping; a release train interrupted by it resumes next start. */
let shuttingDown = false;

/** The isobot checkout running this code; builders must never modify it. */
const ISOBOT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function globalGit(key: string): string {
  try { return execFileSync("git", ["config", "--global", key], { encoding: "utf8" }).trim(); } catch { return ""; }
}

/**
 * Cloud builds (docs/cloud-builds.md): the same Claude Code builder and checks, run in an isobot-sandbox
 * Container. The Container is the sandbox, so Claude Code's own (macOS) sandbox settings don't apply;
 * the builder's tool denials still do.
 */
function cloudExecutor(config: RunnerConfig, env: Environment, repoFor: (owner: string, repo: string) => Repo) {
  if (!env.sandbox) return undefined;
  const api = new HttpSandboxApi(env.sandbox.url, env.sandbox.token);
  const deny = ((config.builder.settings?.permissions as { deny?: string[] } | undefined)?.deny) ?? [];
  const relayPolicy = (repo: string) => {
    const policy = policyFor(config, repo);
    return { macRelay: policy.macRelay, ownerGrants: policy.ownerGrants, platforms: PLATFORMS.filter(p => Boolean(policy.devices?.[p])) };
  };
  const sessionTools = relayTools(api, env.sandbox.url, relayPolicy);
  const builder = new ClaudeCodeBuilder(config.builder, { secrets: [], noWrite: [] }, "claude", undefined, undefined, {
    exec: remoteExec(api), settings: { permissions: { deny } }, readTranscript: remoteTranscript(api),
    // Repositories with `macRelay` reach Xcode and devices on a Mac through the relay (docs/cloud-builds.md).
    sessionTools,
  });
  // Codex in the Container uses an OpenAI API key the sandbox Worker adds (docs/engines.md).
  const codex = config.builder.codex
    ? new CodexBuilder(config.builder, { model: config.builder.codex.model, effort: config.builder.codex.effort, exec: remoteExec(api), sessionTools })
    : undefined;
  return {
    codex,
    repo: (owner: string, repo: string) => new CloudRepo(repoFor(owner, repo), api),
    builder,
    // checksOn "mac" repositories run their checks on a Mac through the relay (docs/cloud-builds.md).
    checks: relayChecks(api, env.sandbox.url, relayPolicy),
  };
}

function runtime(): Runtime {
  loadEnvFiles();
  const env = loadEnvironment();
  const config = applyRunnerLimits(loadConfig(), env);
  mkdirSync(env.home, { recursive: true });
  // Builders don't see the global git config (credential helpers); give them its identity only.
  setGitIdentity(process.env.ISOBOT_GIT_NAME ?? globalGit("user.name"), process.env.ISOBOT_GIT_EMAIL ?? globalGit("user.email"));
  const store = new Store(path.join(env.home, "runner.sqlite"));
  const github = new GitHub(env.githubAuth);
  // Builders and checks may read the shared clones (workspaces borrow their objects) but not secrets or state.
  const secrets = runnerSecretPaths(env.home, process.env, process.cwd());
  // Builders and checks also stay out of the staff chat's files (the owner's uploads and checkouts).
  const builderSecrets = [...secrets, path.join(env.home, "chat")];
  // Nor the owner's own files, and the other checkouts beside isobot's: a cloud sandbox never had those to read.
  const personal = personalPaths(homedir(), path.dirname(ISOBOT_ROOT));
  const shimDir = ensureShims(env.home);
  const extraWrite = ((config.builder.settings?.sandbox as { filesystem?: { allowWrite?: string[] } } | undefined)?.filesystem?.allowWrite) ?? [];
  const mcpDir = path.join(env.home, "mcp");
  const shellTool = {
    configDir: mcpDir,
    profileFor: (cwd: string) => sandboxProfile({ workspace: cwd, secrets: builderSecrets, personal, allowWrite: extraWrite }),
    env: (extra: Record<string, string>) => workerEnv(extra) as Record<string, string>,
  };
  // The Claude token budget (budget.ts): what each call on the subscription costs, and which work may start.
  const budget = new Budget({ store, settings: config.budget, duties: config.budget?.duties, model: config.budget?.probeModel,
    token: config.budget?.enabled === false ? undefined : process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || undefined });
  const builder = new ClaudeCodeBuilder(config.builder, { secrets: builderSecrets, personal, noWrite: [path.join(env.home, "repos"), shimDir, mcpDir, ISOBOT_ROOT] }, env.claudeBin, shimDir, shellTool,
    { onUsage: (call, usage) => budget.record(call, usage) });
  const local = localDevices(path.join(env.home, "logs", "devices"), config.deviceBudget);
  const devices = local.devices;
  const deviceBudget = local.budget;
  const handoff = handoffEnabled(config, env) ? new HandoffWatch(store) : undefined;
  const leadership = env.role === "auto" || env.role === "control"
    ? new Leadership({ coordinator: httpCoordinator(env.heartbeatUrl!), store, runnerId: env.runnerId, lanes: leaderLanes(env) })
    : undefined;
  const standby = env.standby ? new Standby(env.runnerId) : undefined;
  // Config first (cloudBuilds: false), then this runner's own ISOBOT_BUILDS. A change restarts the runner.
  env.builds = buildsSetting(config, env);
  const auto = env.builds === "auto" ? new AutoBuilds() : undefined;
  /** What this runner builds right now: ISOBOT_BUILDS, unless it follows the control container or is that container leaving. */
  const buildsNow = (): Builds => standby?.leaving ? "off" : auto ? auto.now(leadership?.holderOf("cloud") ?? null) : env.builds as Builds;
  const notifier = new Notifier({
    webhookUrl: env.discordWebhookUrl, bot: env.discordBot, store, jobUrl: env.jobUrl, handoff,
    handoffActive: leadership ? () => leadership.leading : undefined,
  });
  // Checks execute builder-written code, so they get the same confinement as the builder's shell.
  const checks = (cwd: string, commands: string[], options: { timeoutMs?: number; sandbox: boolean; env?: Record<string, string> }) => runChecks(cwd, commands, {
    // Gradle needs the SDK's place even when a check boots no device (a device lease brings its own).
    timeoutMs: options.timeoutMs, env: { ...androidHome(), ...options.env },
    sandboxProfile: options.sandbox ? sandboxProfile({ workspace: cwd, secrets: builderSecrets, personal, allowWrite: extraWrite }) : undefined,
    shimDir,
  });
  const repoFor = (owner: string, repo: string) => new Repo(env.home, owner, repo, env.githubAuth);
  const relayAgent = env.relay ? new RelayAgent({
    url: env.relay.url, token: env.relay.token, id: env.runnerId, slots: env.relay.slots, devices,
    // Re-read on every connect and every few minutes: a template AVD deleted (or restored) on this Mac changes
    // whether it can take Android work (relayAgent.ts relayCaps).
    caps: () => relayCaps(devices, relayAndroidTemplates(configuredRepos(config).map(r => policyFor(config, `${r.owner}/${r.repo}`)))),
    repoFor: async fullName => {
      const policy = policyFor(config, fullName);
      if (!policy.macRelay || !configuredRepos(config).some(r => `${r.owner}/${r.repo}`.toLowerCase() === fullName.toLowerCase())) return null;
      const [owner, name] = fullName.split("/");
      return { repo: repoFor(owner, name), defaultBranch: await github.defaultBranch(owner, name), devices: policy.devices };
    },
    download: async (job, head) => {
      const response = await fetch(`${env.sandbox!.url}/relay/agent/bundles/${job}/${head}`, { headers: { authorization: `Bearer ${env.relay!.token}` }, signal: AbortSignal.timeout(5 * 60_000) });
      if (!response.ok) throw new Error(`the relay has no snapshot ${head.slice(0, 12)} for ${job} (HTTP ${response.status})`);
      return Buffer.from(await response.arrayBuffer());
    },
    // Builder-written code, so the same confinement as checks and a local builder's shell tool.
    run: (cwd, command, extra, timeoutMs) => run(...sandboxed(command, sandboxProfile({ workspace: cwd, secrets: builderSecrets, personal, allowWrite: extraWrite })), {
      cwd, timeoutMs, env: workerEnv({ PATH: `${shimDir}:${process.env.PATH ?? ""}`, ...extra }),
    }),
  }) : null;
  // Prompt Tree (docs/prompt-tree.md): whichever runner builds a tree turn reports it back to its node.
  const treeReporter = env.piUrl && env.piToken
    ? new TreeReporter({
        piUrl: env.piUrl, piToken: env.piToken, home: env.home,
        diff: config.tree?.claudeDiffs === false ? undefined : input => builder.treeDiff(input),
      })
    : null;
  // Codex on this Mac: the owner's ChatGPT plan from isobot's own CODEX_HOME, the whole agent inside the check sandbox.
  const localCodex = config.builder.codex ? new CodexBuilder(config.builder, {
    bin: env.codexBin, model: config.builder.codex.model, effort: config.builder.codex.effort,
    local: {
      codexHome: env.codexHome, shellTool: { ...shellTool, configDir: mcpDir }, shimDir,
      profileFor: (cwd, codexHome) => sandboxProfile({ workspace: cwd, secrets: builderSecrets, personal, allowRead: [ISOBOT_ROOT], allowWrite: [...extraWrite, codexHome] }),
    },
  }) : undefined;
  const cloud = cloudExecutor(config, env, repoFor);
  // Whether this Mac's isobot Codex is signed in, asked at most every 5 minutes.
  let localReady: { ok: boolean; at: number } | null = null;
  const localCodexReady = async (): Promise<boolean> => {
    if (localReady && Date.now() - localReady.at < 5 * 60_000) return localReady.ok;
    const status = await run(env.codexBin, ["login", "status"], { cwd: env.home, timeoutMs: 30_000, env: { ...process.env, CODEX_HOME: env.codexHome } }).catch(() => null);
    localReady = { ok: Boolean(status && status.code === 0 && /logged in/i.test(`${status.stdout}\n${status.stderr}`)), at: Date.now() };
    return localReady.ok;
  };
  // Whether the Worker can run Codex (a ChatGPT login or an OpenAI API key), asked at most every 5 minutes.
  let codexReady: { ok: boolean; at: number } | null = null;
  const cloudCodexReady = async (): Promise<boolean> => {
    if (codexReady && Date.now() - codexReady.at < 5 * 60_000) return codexReady.ok;
    const status = env.sandbox ? await new HttpSandboxApi(env.sandbox.url, env.sandbox.token).codexLogin().catch(() => null) : null;
    codexReady = { ok: Boolean(status && ((status.signedIn && !status.lastError) || status.apiKey)), at: Date.now() };
    return codexReady.ok;
  };
  // Usage limits differ by where an engine runs (this Mac's login vs the Worker's), so they're kept apart.
  const limits = { local: new EngineLimits(), remote: new EngineLimits() };
  const builderFor = (job: { id: string; owner: string; repo: string }, remote: boolean): Builder => new RoutedBuilder({
    builders: remote ? { claude: cloud?.builder, codex: cloud?.codex } : { claude: builder, codex: localCodex },
    choice: engineChoice(config, `${job.owner}/${job.repo}`),
    limits: remote ? limits.remote : limits.local,
    // Codex runs on the owner's ChatGPT plan on the Macs and, through the Worker's login, in the cloud too: OpenAI
    // allows that for private automation only. (The Worker refuses public repositories as well.)
    gate: async engine => {
      if (engine !== "codex") return null;
      if (await github.isPublic(job.owner, job.repo).catch(() => true)) return "Codex on the ChatGPT plan builds only private repositories";
      if (remote && cloud && !(await cloudCodexReady())) return "the cloud has no Codex login (npm run runner -- codex-cloud-login)";
      if (!remote && !(await localCodexReady())) return `this Mac's isobot Codex isn't signed in (CODEX_HOME="${env.codexHome}" codex login --device-auth)`;
      return null;
    },
    onNote: message => store.event(job.id, "engine", message),
  });
  // The decision model (decisions.ts): only with OPENROUTER_API_KEY in runner.env; without it nothing asks Jev.
  const jev = jevDecider(env.openrouterKey);
  const decisions = jev ? new Decisions(store, jev) : null;
  // Queued work starts in priority order (priority.ts): severities kept with the queue view's (origin.ts).
  const priorities = new Priorities(OriginCache.in(env.home, config.labels.hotfix),
    job => github.issue(job.owner, job.repo, job.number),
    severityRater(decisions, input => builder.rateSeverity(input)));
  // The governor measures how a Mac is being used; the control container isn't one.
  const governor = env.role === "control" || config.governor === false || /^(0|false|no|off)$/i.test(process.env.ISOBOT_GOVERNOR?.trim() ?? "")
    ? null : new Governor(config.maxConcurrentJobs, { ...GOVERNOR_DEFAULTS, ...(config.governor ?? {}) });
  // A report's private sources for the builder: Discord threads it links to (with their images and recordings) and
  // TestFlight tester notes a public issue leaves out (evidence.ts).
  const evidence: EvidenceDeps = {
    store,
    discord: env.discordBot ? new DiscordApi(env.discordBot.token) : null,
    // Only channels in the staff channel's guild, under a category mapped to the build's repo.
    guildId: (() => {
      let guild: Promise<string | null> | null = null;
      return () => guild ??= (env.discordBot
        ? new DiscordApi(env.discordBot.token).request<{ guild_id?: string }>("GET", `/channels/${env.discordBot.channelId}`).then(c => c.guild_id ?? null).catch(() => { guild = null; return null; })
        : Promise.resolve(null));
    })(),
    categories: lowerKeys(config.discordCategories),
    blocked: [env.discordBot?.channelId, env.chatChannelId].filter((id): id is string => Boolean(id)),
    download: (url, maxBytes) => downloadCapped(url, maxBytes),
    frames: ffmpegFrames,
  };
  const pipeline: Pipeline = new Pipeline({ config, env, store, github, builder, notifier, repo: repoFor, checks, devices, runnerId: env.runnerId, role: env.role, evidence, builds: buildsNow, buildsSettled: () => auto?.settled(leadership?.holderOf("cloud") ?? null) ?? true, mac: process.platform === "darwin",
    slots: governor ? (local: number): number => governor.slots(local) : undefined,
    startOrder: jobs => priorities.order(jobs),
    budget: {
      allows: job => budget.allows(priorities.severityOf(job.id)),
      scope: job => ({ jobId: job.id, repo: `${job.owner}/${job.repo}`, severity: priorities.severityOf(job.id) }),
      extraContentSlot: () => budget.plan().extraContentSlot,
    },
    leading: leadership ? () => leadership.leading : undefined, cloud, builderFor, trees: treeReporter ?? undefined,
    // Builder sessions that ran on this Mac are kept in the watchdog, so any Mac can fork them later (sessionStore.ts).
    // Cloud ones are already kept in the sandbox Worker's R2 (cloud.ts keepSessions): nothing more is stored.
    keepSession: env.heartbeatUrl ? async (job, cwd, sessionId, remote) => remote ? null
      : keepSession(sessionStoreFor(env.heartbeatUrl!), async () => readFileSync(transcriptPath(homedir(), cwd, sessionId!), "utf8"), job.id, sessionId) : undefined,
    // Owner grants approved after their build moved on revise the job (docs/owner-helper.md).
    ...(env.sandbox ? (() => {
      const relay = new HttpSandboxApi(env.sandbox.url, env.sandbox.token);
      return { lateGrants: () => relay.lateGrants(), consumeGrant: (id: string) => relay.consumeGrant(id) };
    })() : {}),
    // Outside-originated changes that trip the outside-change checks (tripwires.ts); without a key they go to the owner.
    secondOpinion: openRouterSecondOpinion(env.openrouterKey, outsideLimits(config).reviewModel) ?? undefined,
    // searchConsole is set up below; merges only happen once the runner runs.
    onMerged: (owner, repo) => searchConsole.merged(owner, repo) });
  const labels = Object.values(config.labels);
  const sources: Source[] = [new GitHubSource(github, () => configuredRepos(config), labels)];
  if (env.piUrl && env.piToken) {
    // The developer's ids, so triage can tell their replies from the people waiting on one. Asked once, retried after a failure.
    const staffDiscord = env.discordBot ? new DiscordApi(env.discordBot.token) : null;
    let staff: Promise<Set<string>> | null = null;
    sources.push(new DiscordSource(env.piUrl, env.piToken, lowerKeys(config.discordCategories), fetch,
      () => staffDiscord ? (staff ??= chatAllowlist(staffDiscord).catch(error => { staff = null; throw error; })) : Promise.resolve(new Set()),
      repo => areaOn(config, repo, "discordRead")));
  }
  if (env.piUrl && env.piToken && config.vox) sources.push(new VoxSource(env.piUrl, env.piToken, config.vox.conversation));
  for (const account of env.imap) sources.push(new EmailSource(account));
  if (config.appStore) sources.push(new AppStoreSource(config.appStore));
  const ascStatus = async (appId: string, platform: string, skip?: (version: string) => boolean) => {
    // Without --platform, asc reports whichever platform's version is newest (a Mac app's, say).
    const result = await run("asc", ["status", "--app", appId, "--platform", platform, "--output", "json"], { cwd: env.home, env: workerEnv(), timeoutMs: 120_000 });
    if (result.code !== 0) throw new Error(`asc status failed: ${(result.stderr || result.stdout).trim().slice(-300)}`);
    const status = JSON.parse(result.stdout) as { appstore?: { version?: string; state?: string }; builds?: { latest?: { version?: string } } };
    let latestBuild = status.builds?.latest?.version ?? null;
    if (latestBuild && skip?.(latestBuild)) {
      // The newest build is on a reserved line (Health.md's family beta): the newest build of any other version instead.
      const list = await run("asc", ["builds", "list", "--app", appId, "--platform", platform, "--sort", "-uploadedDate", "--limit", "100",
        "--include", "preReleaseVersion", "--output", "json"], { cwd: env.home, env: workerEnv(), timeoutMs: 120_000 });
      if (list.code !== 0) throw new Error(`asc builds list failed: ${(list.stderr || list.stdout).trim().slice(-300)}`);
      latestBuild = newestBuildVersion(list.stdout, skip);
    }
    return { version: status.appstore?.version ?? null, state: status.appstore?.state ?? null, latestBuild };
  };
  const ascBetaState = async (appId: string, platform: string, buildNumber: string) => {
    const result = await run("asc", ["builds", "build-beta-detail", "view", "--app", appId, "--build-number", buildNumber, "--platform", platform, "--output", "json"],
      { cwd: env.home, env: workerEnv(), timeoutMs: 120_000 });
    // Right after upload, before processing, the build doesn't exist yet.
    if (result.code !== 0) return null;
    const detail = JSON.parse(result.stdout) as { data?: { attributes?: { externalBuildState?: string } } };
    return detail.data?.attributes?.externalBuildState ?? null;
  };
  const trainRun = async (cwd: string, command: string, timeoutMs: number, extra?: Record<string, string>) => {
    const result = await sh(command, { cwd, env: workerEnv(extra), timeoutMs });
    return { ok: result.code === 0 && !result.timedOut, output: `${result.stdout}\n${result.stderr}` };
  };
  // The release gate (train.gate): leases simulators like jobs do, within deviceBudget; evidence under logs/gate.
  const gate = new GateRunner({
    config, store, devices, run: trainRun,
    outputDir: (owner, repo, label) => path.join(env.home, "logs", "gate", `${owner}-${repo}`, label),
  });
  // Changes App Store Connect: the release train's App Store submissions and the weekly production release.
  const ascWrite = async (args: string[]) => {
    const result = await run("asc", args, { cwd: env.home, env: workerEnv(), timeoutMs: 30 * 60_000 });
    return { ok: result.code === 0 && !result.timedOut, stdout: result.stdout, output: `${result.stdout}\n${result.stderr}` };
  };
  const train = new ReleaseTrain({
    config, store, github, notifier, repo: repoFor, runnerId: env.runnerId, gate,
    stopping: () => shuttingDown,
    notes: input => builder.releaseNotes(input),
    pullBody: async (owner, repo, number) => (await github.pullDetails(owner, repo, number)).body,
    pullAuthor: async (owner, repo, number) => (await github.pullDetails(owner, repo, number)).author,
    pullFiles: (owner, repo, number) => github.pullFiles(owner, repo, number),
    fileAt: (owner, repo, ref, file) => github.fileAt(owner, repo, ref, file),
    run: trainRun,
    appStatus: ascStatus,
    betaState: ascBetaState,
    asc: ascWrite,
  });
  const production = new ProductionRelease({
    config, store, github, notifier, gate, repo: repoFor,
    stopping: () => shuttingDown,
    notes: input => builder.releaseNotes(input),
    translate: input => builder.translateWhatsNew(input),
    pullBody: async (owner, repo, number) => (await github.pullDetails(owner, repo, number)).body,
    appStatus: ascStatus,
    betaState: ascBetaState,
    // `aso` is built further down; this only runs at submit time.
    listing: (owner, repo) => aso.applyToStagedVersion(owner, repo),
    asc: ascWrite,
  });
  const content = new ContentTrain({
    config, store, github, notifier, repo: repoFor,
    agent: input => builder.agentJson(input),
    pullBody: async (owner, repo, number) => (await github.pullDetails(owner, repo, number)).body,
    run: async (cwd, command, timeoutMs) => {
      const result = await sh(command, { cwd, env: workerEnv(), timeoutMs });
      return { ok: result.code === 0 && !result.timedOut, output: `${result.stdout}\n${result.stderr}` };
    },
  });
  // Read-only: asc refuses anything that would change App Store Connect.
  const analyticsAsc = async (args: string[]) => {
    const result = await run("asc", args, { cwd: env.home, env: workerEnv({ ASC_READ_ONLY: "1" }), timeoutMs: 180_000, maxBytes: 8 * 1024 * 1024 });
    return { ok: result.code === 0 && !result.timedOut, stdout: result.stdout, stderr: result.stderr };
  };
  const analyticsFetch = async (url: string) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`report download failed: HTTP ${response.status}`);
    const data = Buffer.from(await response.arrayBuffer());
    // Segments are gzip; a plain file is read as is.
    return (data[0] === 0x1f && data[1] === 0x8b ? gunzipSync(data) : data).toString("utf8");
  };
  const analytics = new AppAnalytics({ config, store, asc: analyticsAsc, fetchGz: analyticsFetch });
  // Sales and Trends reports are the vendor's (every app); the vendor number is in App Store Connect → Payments.
  const vendor = config.analytics?.vendorNumber ?? process.env.ASC_VENDOR_NUMBER;
  const sales = config.analytics && vendor ? new AppleSales({
    store,
    perPass: config.analytics.salesPerPass,
    report: async (kind, date) => {
      const dir = mkdtempSync(path.join(tmpdir(), "isobot-sales-"));
      try {
        const out = path.join(dir, "report.tsv.gz");
        const type = kind === "subscriptions"
          ? ["--type", "SUBSCRIPTION", "--subtype", "SUMMARY", "--frequency", "DAILY", "--version", "1_4"]
          : kind === "events"
          ? ["--type", "SUBSCRIPTION_EVENT", "--subtype", "SUMMARY", "--frequency", "DAILY", "--version", "1_3"]
          : ["--type", "SALES", "--subtype", "SUMMARY", "--frequency", kind === "sales-daily" ? "DAILY" : "YEARLY"];
        const r = await analyticsAsc(["analytics", "sales", "--vendor", vendor, ...type, "--date", date, "--allow-missing", "--output", out]);
        // Past Apple's retention it errors instead of answering "not available"; either way there's nothing to read.
        if (!r.ok) {
          if (/no longer available/i.test(`${r.stderr}\n${r.stdout}`)) return null;
          throw failure(`asc analytics sales ${kind} ${date}`, r);
        }
        if ((JSON.parse(r.stdout || "{}") as { available?: boolean }).available === false || !existsSync(out)) return null;
        const data = readFileSync(out);
        return (data[0] === 0x1f && data[1] === 0x8b ? gunzipSync(data) : data).toString("utf8");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    // The ECB's reference rates through Frankfurter (no key): units of each currency per USD, by business day.
    rates: async (from, to) => {
      const response = await fetch(`https://api.frankfurter.dev/v1/${from}..${to}?base=USD`, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`Frankfurter answered HTTP ${response.status}`);
      return ((await response.json()) as { rates?: Record<string, Record<string, number>> }).rates ?? {};
    },
    apps: async () => {
      const r = await analyticsAsc(["apps", "list", "--paginate", "--output", "json"]);
      if (!r.ok) throw failure("asc apps list", r);
      return ((JSON.parse(r.stdout || "{}") as { data?: { id: string; attributes?: { sku?: string; name?: string } }[] }).data ?? [])
        .map(a => ({ id: a.id, sku: a.attributes?.sku ?? "", name: a.attributes?.name ?? "" }));
    },
  }) : null;
  // One Google service account for Play listings and Play Console's reports; its key file stays where it is.
  const googleAuth = config.aso ? new GoogleAuth((config.aso.googleKey ?? "~/.config/isobot/play-isobot-aso.json").replace(/^~(?=\/)/, homedir())) : null;
  const playPackages = () => asoApps(config).filter(a => a.store === "play").map(a => a.aso.appId);
  const playAnalytics = googleAuth && config.aso?.playReportsBucket
    ? new PlayAnalytics({ store, auth: googleAuth, bucket: config.aso.playReportsBucket, packages: playPackages })
    : null;
  const crashes = new CrashAudit({
    config, store, github,
    asc: analyticsAsc,
    fetchGz: analyticsFetch,
    requestId: appId => analytics.requestId(appId),
    google: googleAuth,
    notify: (text, reactions) => notifier.discord(text, reactions),
  });
  const security = new SecurityAudit({
    config, store, github, repo: repoFor,
    exec: (cmd, args, cwd) => run(cmd, args, { cwd, env: workerEnv(), timeoutMs: 15 * 60_000, maxBytes: 128 * 1024 * 1024 }),
    agent: input => builder.agentJson(input),
    notify: text => notifier.discord(text),
  });
  // Train checks (trainGate.ts): a train PR touching a repository's trainChecks paths merges only once they pass,
  // run like that repository's build checks: on a Mac through the relay (cloud, checksOn "mac"), else sandboxed here.
  const trainGate = new TrainGate({
    config, store, github,
    run: async (owner, name, at, commands, timeoutMs) => {
      const policy = policyFor(config, `${owner}/${name}`);
      const defaultBranch = await github.defaultBranch(owner, name);
      const workspace = `train-checks__${at.sha.slice(0, 12)}`;
      if (policy.executor === "cloudflare" && cloud) {
        const repo = cloud.repo(owner, name);
        await repo.sync(defaultBranch);
        const dir = await repo.createWorkspace(workspace, at.sha);
        try {
          return await cloud.checks(dir, commands, { timeoutMs, checksOn: policy.checksOn });
        } finally {
          await repo.removeWorkspace(workspace).catch(error => console.warn(`[train-checks] removing ${workspace}: ${(error as Error).message}`));
        }
      }
      const repo = repoFor(owner, name);
      await repo.sync(defaultBranch);
      await repo.fetchBranch(at.branch);
      const dir = await repo.checkoutAt(at.sha, workspace);
      try {
        return await checks(dir, commands, { timeoutMs, sandbox: true });
      } finally {
        await repo.removeWorkspace(workspace).catch(() => undefined);
      }
    },
    // Checks on this Mac wait for a free build slot (the load governor); a relay task waits for a Mac's own slot.
    canStart: (owner, name) => {
      const policy = policyFor(config, `${owner}/${name}`);
      if (policy.executor === "cloudflare" && cloud) return true;
      return !governor || pipeline.localJobs < governor.slots(pipeline.localJobs);
    },
  });
  const i18n = new I18nTrain({
    config, store, notify: async text => { await notifier.discord(text); },
    github: github as unknown as I18nDeps["github"],
    repos: () => configuredRepos(config).map(r => `${r.owner}/${r.repo}`),
    translate: input => builder.translate(input),
    gate: trainGate,
  });
  const failureReview = new FailureReview({
    config, store, github, repo: repoFor,
    agent: input => builder.agentJson(input),
    notify: text => notifier.discord(text),
  });
  const appRescan = new AppRescan({
    config, store,
    lists: () => storeLists(env),
    scan: (repo, lists) => scanRepo({ github, config, store, env }, repo, lists),
    found: () => managedSnapshot(config, store).things,
    areaName: area => AREAS.find(a => a.id === area)?.name ?? area,
    notify: text => notifier.discord(text),
  });
  const siteAudit = new SiteAudit({
    config, store, github, repo: repoFor,
    agent: input => builder.agentJson(input),
    notify: text => notifier.discord(text),
  });
  const nightlyE2e = new NightlyE2e({
    config, store, github, repo: repoFor, devices, checks,
    notify: text => notifier.discord(text),
    stopping: () => shuttingDown,
  });
  const parity = new ParityAudit({
    config, store, github, repo: repoFor,
    agent: input => builder.agentJson(input),
    notify: text => notifier.discord(text),
  });
  const experiments = new Experiments({
    config, store, github, repo: repoFor,
    agent: input => builder.agentJson(input),
    notify: text => notifier.discord(text),
    fetchReport: fetchReportJson,
    env: name => process.env[name],
  });
  const jobReview = new JobReview({
    config, store, github, repo: repoFor,
    // The board's own commands, with the Mac's Wrangler login (HOME passes through workerEnv), plus the
    // board's `env` names from the runner's environment (the container's Cloudflare token, where there's no login).
    sh: (command, cwd, timeoutMs, names) =>
      sh(command, { cwd, env: workerEnv(Object.fromEntries(names.map(k => [k, process.env[k]]))), timeoutMs, maxBytes: 64 * 1024 * 1024 }),
    agent: input => builder.agentJson(input),
    notify: text => notifier.discord(text),
    // Clarifications to brands are proposals in the staff channel, applied only after an owner's 👍 (jobReview.ts).
    post: (text, reactions) => notifier.discord(text, reactions, { handoff: false }),
    approvals: env.discordBot ? (() => {
      const api = new DiscordApi(env.discordBot.token);
      let owners: Promise<Set<string>> | null = null;
      return {
        reactors: (channelId: string, messageId: string, emoji: string) => api.reactors(channelId, messageId, emoji),
        owners: () => (owners ??= chatAllowlist(api).catch(error => { owners = null; throw error; })),
      };
    })() : undefined,
  });
  const reviewEval = new ReviewEval({
    config, store, github, builder, repo: repoFor,
    notify: text => notifier.discord(text),
  });
  const outcomes = new MergeOutcomes({
    config, store, github,
    notify: text => notifier.discord(text),
    addCase: (merge, expect, why) => reviewEval.addCase(merge, expect, why),
  });
  const playRollout = googleAuth && config.playRollout
    ? new PlayRollout({ config, store, google: googleAuth, notify: text => notifier.discord(text) })
    : null;
  const searchConsoleKey = (config.searchConsole?.googleKey ?? config.aso?.googleKey ?? "~/.config/isobot/play-isobot-aso.json").replace(/^~(?=\/)/, homedir());
  const searchConsole = new SearchConsole({
    config, store, github,
    google: googleAuth && !config.searchConsole?.googleKey ? googleAuth : new GoogleAuth(searchConsoleKey),
    fetch: url => fetch(url, { signal: AbortSignal.timeout(30_000) }),
    owner: env.gscOwner,
  });
  const appleAds = new AppleAds({
    config, store,
    api: env.appleAds ? new AppleAdsApi(env.appleAds, (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) }) as never) : null,
    notify: text => notifier.discord(text),
  });
  const playTrain = googleAuth
    ? new PlayTrain({
      config, store, github, notifier, google: googleAuth,
      notes: input => builder.releaseNotes(input),
      pullBody: async (owner, repo, number) => (await github.pullDetails(owner, repo, number)).body,
      gate: trainGate,
    })
    : null;
  const betas = new BetaPosts({
    config, store, google: googleAuth,
    asc: analyticsAsc,
    post: (channelId, content) => notifier.post(channelId, content),
    canPost: () => notifier.canPost,
    notify: text => notifier.discord(text),
  });
  const overviews = new Overviews({
    config, store, asc: analyticsAsc,
    upsert: (channelId, content, messageId) => notifier.upsert(channelId, content, [], messageId),
    canPost: () => notifier.canPost,
  });
  const reporterDiscord = env.discordBot ? new DiscordApi(env.discordBot.token) : null;
  /** The version live on the App Store for a platform and its build (not the newest version, which may be in review). */
  const ascLiveVersion = async (appId: string, platform: string) => {
    const asc = async (args: string[]) => {
      const result = await run("asc", [...args, "--output", "json"], { cwd: env.home, env: workerEnv(), timeoutMs: 120_000 });
      if (result.code !== 0 || result.timedOut) throw new Error(`asc ${args.slice(0, 2).join(" ")} failed: ${(result.stderr || result.stdout).trim().slice(-300)}`);
      return JSON.parse(result.stdout) as unknown;
    };
    const list = await asc(["versions", "list", "--app", appId, "--platform", platform, "--state", "READY_FOR_DISTRIBUTION"]) as { data?: { id: string }[] };
    const id = list.data?.[0]?.id;
    if (!id) return null;
    const view = await asc(["versions", "view", "--version-id", id, "--include-build"]) as { versionString?: string; buildVersion?: string };
    return view.versionString && view.buildVersion ? { version: view.versionString, build: view.buildVersion } : null;
  };
  // Finds the releases that carry closed issues' fixes, however they shipped (reporterDiscovery.ts).
  const reporterDiscovery = new ReleaseDiscovery({
    config, store,
    github: {
      issueFix: (owner, repo, number) => github.issueFix!(owner, repo, number),
      contains: (owner, repo, base, head) => github.contains(owner, repo, base, head),
      tagCommits: (owner, repo, prefix) => github.tagCommits!(owner, repo, prefix),
      latestDeploy: (owner, repo, deploy) => github.latestDeploy(owner, repo, deploy),
      changedFiles: (owner, repo, sha) => github.changedFiles!(owner, repo, sha),
    },
    liveAppStore: ascLiveVersion,
    ...(googleAuth ? { livePlay: (pkg: string) => liveProductionRelease(googleAuth, pkg) } : {}),
    notify: text => notifier.discord(text, undefined, { handoff: false }),
  });
  const reporters = new ReporterUpdates({
    config, store, github,
    notify: (text, reactions) => notifier.discord(text, reactions, { handoff: false }),
    // Without a bot nothing can be held for a 🛑, so nothing is sent (the duty skips them).
    stopped: reporterDiscord ? stopChecker(reporterDiscord) : async () => true,
    // The live version, not the newest: while a later version waits for review, `asc status` names that one, and the
    // updates for the version already live would wait for it.
    appStatus: async (appId, platform) => {
      const live = await ascLiveVersion(appId, platform);
      return live ? { version: live.version, state: "READY_FOR_DISTRIBUTION" } : { version: null, state: null };
    },
    discover: () => reporterDiscovery.tick(),
    ...(reporterDiscord ? { discordReply: discordReplier(reporterDiscord) } : {}),
    ...(env.imap.length ? { emailReply: emailReplier(env.imap) } : {}),
    appStoreReply: appStoreReplier(async args => {
      const result = await run("asc", args, { cwd: env.home, env: workerEnv(), timeoutMs: 120_000 });
      return { ok: result.code === 0 && !result.timedOut, stdout: result.stdout, output: `${result.stdout}\n${result.stderr}` };
    }),
  });
  const asoDiscord = env.discordBot ? new DiscordApi(env.discordBot.token) : null;
  let asoOwners: Promise<Set<string>> | null = null;
  const aso = new AsoTrain({
    config, store, github, notifier, repo: repoFor, tracker: asoClient(config, env.home),
    agent: input => builder.agentJson(input), analytics,
    appleAds,
    play: googleAuth && playPackages().length ? new PlayPublisher(googleAuth) : undefined,
    playAnalytics: playAnalytics ?? undefined,
    // Only the staff chat's allowlist may approve; a failed lookup is retried on the next poll.
    approvals: asoDiscord ? {
      reactors: (channelId, messageId, emoji) => asoDiscord.reactors(channelId, messageId, emoji),
      owners: () => (asoOwners ??= chatAllowlist(asoDiscord).catch(error => { asoOwners = null; throw error; })),
    } : undefined,
    asc: async args => {
      const result = await run("asc", args, { cwd: env.home, env: workerEnv(), timeoutMs: 120_000 });
      const ok = result.code === 0 && !result.timedOut;
      // A failure with no output (a timeout, a dropped connection) would otherwise read as "failed: " with no reason.
      const why = result.timedOut ? "timed out after 2 minutes" : `exited ${result.code} with no output`;
      const stderr = ok || (result.stderr || result.stdout).trim() ? result.stderr : `${TRANSIENT_ASC} (${why})`;
      return { ok, stdout: result.stdout, stderr };
    },
  });
  const pricing = new PricingTrain({
    config, store, github, notifier, repo: repoFor,
    agent: input => builder.agentJson(input),
    google: googleAuth ?? undefined,
    approvals: asoDiscord ? {
      reactors: (channelId, messageId, emoji) => asoDiscord.reactors(channelId, messageId, emoji),
      owners: () => (asoOwners ??= chatAllowlist(asoDiscord).catch(error => { asoOwners = null; throw error; })),
    } : undefined,
    hold: app => growthHold(store, `${app.owner}/${app.repo}`, app.market),
    brief: app => growthBrief(store, `${app.owner}/${app.repo}`, "pricing"),
    // Price writes need asc's write access; every other runner read of App Store Connect stays read-only.
    asc: async args => {
      const result = await run("asc", args, { cwd: env.home, env: workerEnv(), timeoutMs: 600_000, maxBytes: 16 * 1024 * 1024 });
      return { ok: result.code === 0 && !result.timedOut, stdout: result.stdout, stderr: result.stderr };
    },
  });
  const growth = new GrowthLoop({
    config, store, github, pricing, repo: repoFor,
    liveVersion: async appId => (await ascLiveVersion(appId, "IOS"))?.version ?? null,
    agent: input => builder.agentJson(input),
    notify: text => notifier.discord(text),
  });
  const issueSweep = new IssueSweep({
    github, store, repos: () => configuredRepos(config),
    match: input => builder.matchIssues ? builder.matchIssues(input) : Promise.resolve([]),
  });
  const prSweep = new PrSweep({
    config: config.prSweep, landLabel: config.labels.land, github, store,
    landAuthors: config.trustedPrAuthors, handledLabels: [config.labels.stop, config.labels.cleanup, config.labels.review, config.labels.failed, config.labels.building],
    repos: () => configuredRepos(config).filter(r => policyFor(config, `${r.owner}/${r.repo}`).autonomy !== "off").map(r => `${r.owner}/${r.repo}`),
  });
  const artifacts = new ArtifactSync({
    config: config.artifacts, bin: env.claudeBin, dir: path.join(env.home, "artifacts"), board: env.board,
    cursor: key => store.cursor(key), setCursor: (key, value) => store.setCursor(key, value),
  });
  // Phone captures (docs/scrawl.md): the owner's own, so their issues start ready like an @isobot ticket.
  const scrawl = env.piUrl && env.piToken && config.scrawl && config.scrawl.enabled !== false
    ? new ScrawlIntake({
        config: config.scrawl, piUrl: env.piUrl, piToken: env.piToken, home: env.home,
        labels: [config.labels.ready, config.labels.auto],
        createIssue: (owner, repo, title, body, labels) => github.createIssue(owner, repo, title, body, labels),
        publishMedia: async (owner, repo, prefix, files, message) => {
          const clone = repoFor(owner, repo);
          await clone.sync(await github.defaultBranch(owner, repo));
          return clone.publishMedia(prefix, files, message);
        },
        runScrawl: (bin, args, cwd) => run(bin, args, { cwd, env: workerEnv(), timeoutMs: 15 * 60_000 }),
        title: config.scrawl.claudeTitles === false ? undefined : input => builder.scrawlTitle(input),
      })
    : null;
  // Turns the owner sends from the Prompt Tree app: their own, so their issues start ready like an @isobot ticket.
  const tree = env.piUrl && env.piToken && config.tree?.enabled === true
    ? new TreeIntake({
        config: config.tree, piUrl: env.piUrl, piToken: env.piToken, runnerId: env.runnerId,
        markers: {
          get: key => store.cursor(key), set: (key, value) => store.setCursor(key, value),
          delete: key => store.deleteCursor(key), list: prefix => store.cursorsWithPrefix(prefix),
        },
        labels: [config.labels.ready, config.labels.auto],
        knowsRepo: repo => configuredRepos(config).some(r => `${r.owner}/${r.repo}`.toLowerCase() === repo.toLowerCase()),
        createIssue: (owner, repo, title, body, labels) => github.createIssue(owner, repo, title, body, labels),
        issueOpen: async (owner, repo, number) => (await github.issue(owner, repo, number)).state === "open",
        approveAgain: async (owner, repo, number, comment, labels) => {
          await github.comment(owner, repo, number, comment);
          await github.addLabels(owner, repo, number, labels);
        },
      })
    : null;
  return { config, env, store, standby, buildsNow, decisions, github, pipeline, priorities, budget, governor, deviceBudget, sources, builder, notifier, checks, devices, relayAgent, repoFor, train, production, content, aso, analytics, sales, playAnalytics, crashes, security, appRescan, failureReview, i18n, trainGate, siteAudit, nightlyE2e, parity, growth, experiments, jobReview, outcomes, reviewEval, playRollout, searchConsole, appleAds, playTrain, betas, overviews, pricing, reporters, reporterDiscovery, prSweep, issueSweep, artifacts, scrawl, tree, treeReporter, secrets, handoff, leadership };
}

/** ASO Tracker's CLI: one JSON call per tool; it starts the tracker's daemon itself when it isn't running. */
function asoClient(config: RunnerConfig, home: string): AsoClient {
  return {
    async call(tool, args, options = {}) {
      const config_ = config.aso;
      if (!config_) throw new Error("aso.cli isn't configured");
      const home_ = homedir();
      const expand = (v?: string) => v?.replace(/^~(?=\/)/, home_);
      const a = { ...config_, cli: expand(config_.cli)!, appBinary: expand(config_.appBinary), appPath: expand(config_.appPath) };
      const script = a.cli.endsWith(".mjs") || a.cli.endsWith(".js");
      const argv = [...(script ? [a.cli] : []), tool, JSON.stringify(args), ...(options.wait ? ["--wait"] : [])];
      const extra: Record<string, string> = {};
      if (a.appBinary) extra.ASO_APP_BINARY = a.appBinary;
      if (a.appPath) extra.ASO_APP_PATH = a.appPath;
      const result = await run(script ? process.execPath : a.cli, argv, { cwd: home, env: workerEnv(extra), timeoutMs: options.timeoutMs ?? 120_000, maxBytes: 4_000_000 });
      if (result.timedOut) throw new Error(`ASO Tracker ${tool} timed out`);
      const text = result.stdout.trim();
      let value: unknown = null;
      try { value = text ? JSON.parse(text) : null; } catch { /* reported below */ }
      const failed = (value as { ok?: unknown } | null)?.ok === false;
      if (result.code !== 0 || failed) {
        const reason = (value as { error?: unknown } | null)?.error ?? (result.stderr.trim() || text);
        throw new Error(`ASO Tracker ${tool}: ${String(reason).slice(0, 400)}`);
      }
      if (value === null && text) throw new Error(`ASO Tracker ${tool} printed something that isn't JSON`);
      return value;
    },
  };
}

const sessionStores = new Map<string, SessionStoreClient>();
function sessionStoreFor(heartbeatUrl: string): SessionStoreClient {
  let client = sessionStores.get(heartbeatUrl);
  if (!client) sessionStores.set(heartbeatUrl, client = httpSessionStore(heartbeatUrl));
  return client;
}

/**
 * Where a job's builder session is kept besides the Mac it ran on: a cloud job's in the sandbox Worker's R2 copy (not
 * checked: there's no cheap way to ask), a MacBook job's in the watchdog (as the list last saw it, refreshed in the
 * background).
 */
const keptSessions = new Map<string, { at: number; found: StoredSession | null }>();
function keptSession(rt: Runtime, jobId: string, redraw?: () => void): (sessionId: string) => KeptCopy | null {
  return sessionId => {
    if (cloudJob(rt, jobId)) return { source: "cloud" };
    const url = rt.env.heartbeatUrl;
    if (!url) return null;
    const hit = keptSessions.get(jobId);
    if (!hit || Date.now() - hit.at > 60_000) {
      keptSessions.set(jobId, { at: Date.now(), found: hit?.found ?? null });
      sessionStoreFor(url).latest(jobId)
        .then(found => { keptSessions.set(jobId, { at: Date.now(), found }); if (found?.sessionId !== hit?.found?.sessionId) redraw?.(); })
        .catch(() => undefined);
    }
    return hit?.found?.sessionId === sessionId ? { source: "watchdog", bytes: hit.found.bytes, at: hit.found.at } : null;
  };
}

/** Whether the job's repo builds in the cloud and this runner can reach the sandbox Worker's copy of its sessions. */
function cloudJob(rt: Runtime, jobId: string): boolean {
  const job = rt.store.historyJob(jobId);
  return Boolean(rt.env.sandbox && job?.branch && cloudRepos(rt.config).includes(`${job.owner}/${job.repo}`));
}

/** Claude Code's projects directory, where every session on this Mac is kept. */
function claudeProjects(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude"), "projects");
}

/** A job's Claude Code conversations (claudeTab.ts conversations), with session files looked up on this Mac. */
function jobConversations(rt: Runtime, jobId: string, find: (id: string) => SessionInfo | null = id => sessionInfo(id, claudeProjects())): Conversation[] {
  const job = rt.store.historyJob(jobId);
  // An issue isobot hasn't built has no builder, but conversations you opened on it still count.
  return conversations(job ?? { sessionId: null, runner: null }, rt.store.historyEventRecords(jobId), find, new Date(), keptSession(rt, jobId));
}

/**
 * Opens one of a job's conversations (or an issue isobot hasn't built) in a new Rex tab with Claude Code (claudeTab.ts).
 * `which`: a conversation's key (builder, new, or one of your session ids), or "best" (bestConversation). `ref` is an
 * event to put first in a new one; `session` is the Rex session (by id or label) for callers outside a Rex terminal.
 * Logs a claude_session event so the conversation shows in the job's list and can be resumed. Returns a line.
 */
async function openJobInClaude(rt: Runtime, issueRef: { owner: string; repo: string; number: number },
  options: { which?: string; ref?: string | null; print?: boolean; session?: string; client?: string; focus?: boolean; via?: string } = {}): Promise<string> {
  const jobId = Store.jobId(issueRef.owner, issueRef.repo, issueRef.number);
  const which = options.which ?? "best";
  const found = rt.store.historyJob(jobId);
  const list = jobConversations(rt, jobId);
  const picked = which === "best" ? bestConversation(list) : list.find(c => c.key === which);
  if (!picked) throw new Error(`${jobId} has no conversation ${which}`);
  const choice = choiceFor(picked);
  if (!choice) throw new Error(`that conversation isn't on this Mac (${picked.text.split(" · ").at(-1)})`);
  const issue = choice.kind === "resume" && found ? { error: "not read for a resume" }
    : await rt.github.issue(issueRef.owner, issueRef.repo, issueRef.number).catch(error => ({ error: (error as Error).message.split("\n")[0] }));
  if (!found && "error" in issue && choice.kind !== "resume") throw new Error(`${issueRef.owner}/${issueRef.repo}#${issueRef.number}: ${issue.error}`);
  const job = found ?? {
    id: jobId, owner: issueRef.owner, repo: issueRef.repo, number: issueRef.number, title: "error" in issue ? "" : issue.title, state: null,
    branch: null, prNumber: null, sessionId: null, attempts: 0, lastError: null, revising: false, runner: null,
  };
  const workspace = job.branch ? rt.repoFor(job.owner, job.repo).workspacePath(job.branch) : null;
  const dev = path.join(homedir(), "dev");
  const checkout = [job.repo, job.repo.toLowerCase()].map(r => path.join(dev, r)).find(dir => existsSync(path.join(dir, ".git"))) ?? null;
  const tabInputs = (sessionFile: string | null): Parameters<typeof claudeTab>[0] => ({
    job: { ...job, ref: `${job.owner}/${job.repo}#${job.number}` },
    issueUrl: `https://github.com/${job.owner}/${job.repo}/issues/${job.number}`,
    prUrl: job.prNumber ? `https://github.com/${job.owner}/${job.repo}/pull/${job.prNumber}` : null,
    issue, events: rt.store.historyEventRecords(jobId), focus: options.ref ?? null,
    followUps: followUpLines(rt.store.followUps(job.id)).map(line => line.replace(/^\S+\s+/, "")),
    describe: e => describeEvent(e.kind, e.detail, e.data),
    // A peer's builder session lives on that Mac.
    sessionFile,
    workspace: workspace && existsSync(path.join(workspace, ".git")) ? workspace : null,
    checkout, fallbackCwd: existsSync(dev) ? dev : homedir(), now: new Date(),
    choice, newSessionId,
  });
  const newSessionId = randomUUID();
  let tab = claudeTab(tabInputs(job.runner ? null : sessionInfo(job.sessionId, claudeProjects())?.file ?? null));
  // The builder's session isn't on this Mac: fetch a kept copy into the directory the tab opens in. A cloud job's is
  // the sandbox Worker's R2 copy; a MacBook job's is in the watchdog.
  let fetched = "";
  if (choice.kind === "builder" && !tab.resumed && job.sessionId && !options.print) {
    const sources: { from: string; get: () => Promise<string | null> }[] = [];
    if (rt.env.sandbox && job.branch && cloudRepos(rt.config).includes(`${job.owner}/${job.repo}`)) {
      const api = new HttpSandboxApi(rt.env.sandbox.url, rt.env.sandbox.token);
      sources.push({ from: "the cloud copy", get: () => fetchCloudSession(api, sandboxName(job.owner, job.repo, job.branch!), job.sessionId!, tab.cwd, claudeProjects()) });
    }
    if (rt.env.heartbeatUrl) sources.push({ from: "the watchdog", get: () => fetchSession(sessionStoreFor(rt.env.heartbeatUrl!), jobId, job.sessionId!, tab.cwd, claudeProjects()) });
    for (const source of sources) {
      try {
        const file = await source.get();
        if (!file) continue;
        tab = claudeTab(tabInputs(file));
        fetched = `, fetched from ${source.from} first`;
        break;
      } catch (error) {
        fetched = ` (couldn't fetch the kept session from ${source.from}: ${(error as Error).message.split("\n")[0].slice(0, 120)})`;
      }
    }
  }
  if (options.print) return `cwd: ${tab.cwd}\nclaude ${tab.args.length > 1 && tab.args.at(-1)!.includes("\n") ? `${tab.args.slice(0, -1).join(" ")} <prompt>\n\n${tab.args.at(-1)}` : tab.args.join(" ")}`;
  await openRexTab(tab, { session: options.session, client: options.client, focus: options.focus });
  if (tab.sessionId) {
    rt.store.event(jobId, "opened_in_claude", options.via ? `from ${options.via}: ${tab.summary}` : tab.summary, { type: "claude_session", v: 1, sessionId: tab.sessionId, mode: tab.mode, cwd: tab.cwd });
  }
  return `${tab.summary}${fetched}`;
}

/** `owner/repo#12`, or `repo#12` for a configured repository. */
function resolveIssue(config: RunnerConfig, target: string): { owner: string; repo: string; number: number } | null {
  const match = /^(?:([\w.-]+)\/)?([\w.-]+)#(\d+)$/.exec(target);
  if (!match) return null;
  const [, owner, repo, number] = match;
  if (owner) return { owner, repo, number: Number(number) };
  const found = configuredRepos(config).filter(r => r.repo.toLowerCase() === repo.toLowerCase());
  return found.length === 1 ? { ...found[0], number: Number(number) } : null;
}

function lowerKeys(map: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(map).map(([key, value]) => [key.toLowerCase(), value]));
}

const pausedFile = (env: Environment) => path.join(env.home, "paused");


function acquireLock(env: Environment): void {
  const file = path.join(env.home, "runner.lock");
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, "utf8"));
    try {
      process.kill(pid, 0);
      throw new Error(`another runner is already running (pid ${pid})`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  writeFileSync(file, String(process.pid));
  process.on("exit", () => { try { if (readFileSync(file, "utf8") === String(process.pid)) rmSync(file); } catch { /* gone */ } });
}

/** How often a runner looks for issues another runner claimed and stopped renewing (pipeline.adoptLapsed()). */
const ADOPT_EVERY_MS = 2 * 60_000;

/** How often the content train looks for research, publishing and reports to do. */
const CONTENT_EVERY_MS = 5 * 60_000;
const ASO_EVERY_MS = 60 * 60_000;
const ASO_POLL_MS = 5 * 60_000;
/** How often the store reports are looked at; each source reads its store at most hourly itself. */
const ANALYTICS_EVERY_MS = 5 * 60_000;
/** How often the merge-outcome watcher looks; it reads GitHub every 6 hours itself (OUTCOMES_EVERY_MS). */
const OUTCOMES_LOOK_MS = 30 * 60_000;
/** How often the security audit looks; inside its night hours it audits one repository per look. */
const SECURITY_EVERY_MS = 20 * 60_000;
/** How often the failure review looks; inside its night hours it reviews at most one repository per look. */
const APP_SCAN_EVERY_MS = 20 * 60_000;
const FAILURE_REVIEW_EVERY_MS = 20 * 60_000;
/** How often the i18n train looks: it follows its open PRs, and in its night hours runs one repository per look. */
const I18N_EVERY_MS = 15 * 60_000;
/** How often the site audit looks; inside its hours on or after its weekday it audits one repository per look. */
const SITE_AUDIT_EVERY_MS = 20 * 60_000;
/** How often the nightly e2e run looks; inside a repository's window it runs that repository's night (one at a time). */
const NIGHTLY_E2E_EVERY_MS = 5 * 60_000;
/** How often the parity audit looks; inside its hours on or after its weekday it audits one repository per look. */
const PARITY_EVERY_MS = 20 * 60_000;
/** How often the growth loop looks; bets are tracked daily and one app is reviewed per look inside its weekly hours. */
const GROWTH_EVERY_MS = 20 * 60_000;
/** How often the experiments duty looks; it reads each app's report every experiments.everyHours itself. */
const EXPERIMENTS_LOOK_MS = 15 * 60_000;
/** How often the job board review looks; it reviews a repository every jobReview.everyHours itself. */
const JOB_REVIEW_LOOK_MS = 10 * 60_000;
/** How often the crash audit looks; it reads the stores at most every 6 hours itself. */
const CRASHES_EVERY_MS = 30 * 60_000;
/** How often the loop asks the artifact sync whether it's due (it lists every artifacts.everyHours itself). */
const ARTIFACTS_RETRY_MS = 30 * 60_000;
/** How often the PR sweep looks; it sweeps every prSweep.everyHours itself. */
const PR_SWEEP_POLL_MS = 10 * 60_000;
/** How often the leader retries failed jobs while idle (autoRetry.ts); each job waits its own backoff. */
const AUTO_RETRY_EVERY_MS = 15 * 60_000;
/** How often the leader looks for issues closed as fixed, to close their open duplicates (issueHygiene.ts). */
const ISSUE_SWEEP_EVERY_MS = 30 * 60_000;
/** Whether a job's repository can merge without the owner at all: PR pursuit only works on those. */
function canMergeAlone(config: RunnerConfig, job: { owner: string; repo: string }): boolean {
  const policy = policyFor(config, `${job.owner}/${job.repo}`);
  return policy.autonomy === "merge" || policy.ownerAutonomy === "merge";
}
/** How often the leader looks for PRs a runner that's away left behind (pipeline.adoptAwayPrs()). */
const ADOPT_AWAY_EVERY_MS = 30 * 60_000;
/** How often the leader looks for held PRs to pursue while idle (prPursuit.ts); each job waits its own gap. */
const PURSUIT_EVERY_MS = 15 * 60_000;
/** How often the pricing train looks: reactions, outcomes, decisions (it reads store prices every 6 hours itself). */
const PRICING_EVERY_MS = 15 * 60_000;

/** A cycle running longer than this (release steps included) counts as hung for the external heartbeat. */
const HUNG_CYCLE_MS = 2 * 60 * 60_000;

async function loop(rt: Runtime): Promise<void> {
  acquireLock(rt.env);
  // Store mirror (storeMirror.ts): keeps a copy of runner.sqlite in the watchdog while ISOBOT_STORE_MIRROR is on.
  const storeMirror = startStoreMirror(rt.store, rt.env);
  // Nothing is running yet: workspaces left behind are interrupted builds. Keep their work, then clear them.
  await rt.pipeline.recover();
  rmSync(path.join(rt.env.home, "work"), { recursive: true, force: true });
  removeDerivedData(path.join(rt.env.home, "work"));
  rmSync(path.join(rt.env.home, "mcp"), { recursive: true, force: true });
  console.log(`[devices] ${rt.devices.setup}`);
  await rt.devices.cleanupStale().catch(error => console.warn(`[devices] cleanup failed: ${(error as Error).message}`));
  const awake = new Awake();
  const logFile = path.join(rt.env.home, "logs", "runner.log");
  let lastTriageAt: string | null = null;
  let triageRunning = false;
  let lastCycleError: string | null = null;
  let lastAlert = 0;
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[runner] ${signal}: stopping; interrupted builds pick up where they were on the next start`);
    rt.pipeline.beginShutdown();
    void rt.relayAgent?.stop();
    shuttingDown = true;
    killAllChildren();
    // Stopped for good (not a self-update restart, which is back within the lease): hand the lead on now.
    const handing = rt.leadership?.leadingAny && signal !== "self-update";
    if (handing) void rt.leadership!.stepDown().then(() => console.log("[leader] handed the lead on"));
    // The store mirror sends the last writes (shutdown's included) before the process goes.
    setTimeout(() => void (storeMirror?.flush(STORE_MIRROR_FLUSH_MS) ?? Promise.resolve()).finally(() => process.exit(0)), handing ? 8000 : 2000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  let lastTriage = 0;
  let lastContent = 0;
  let contentRunning = false;
  let lastAso = 0;
  let asoRunning = false;
  let lastAsoPoll = 0;
  let asoPolling = false;
  let lastAnalytics = 0;
  let analyticsRunning = false;
  let lastCrashes = 0;
  let crashesRunning = false;
  let lastSecurity = 0;
  let securityRunning = false;
  let lastAppScan = 0;
  let appScanRunning = false;
  let lastFailureReview = 0;
  let failureReviewRunning = false;
  let lastI18n = 0;
  let i18nRunning = false;
  let lastSiteAudit = 0;
  let lastParity = 0;
  let parityRunning = false;
  let lastGrowth = 0;
  let growthRunning = false;
  let siteAuditRunning = false;
  let lastNightlyE2e = 0;
  let nightlyE2eRunning = false;
  let lastExperiments = 0;
  let experimentsRunning = false;
  let lastJobReview = 0;
  let jobReviewRunning = false;
  let lastOutcomes = 0;
  let outcomesRunning = false;
  let lastRollout = 0;
  let rolloutRunning = false;
  let lastBetas = 0;
  let betasRunning = false;
  let lastReporters = 0;
  let reportersRunning = false;
  let lastPricing = 0;
  let pricingRunning = false;
  let lastPrPoll = 0;
  let lastScrawl = 0;
  let scrawlRunning = false;
  let treePolling = false;
  let prSweepRunning = false;
  let autoRetryRunning = false;
  let lastAutoRetry = 0;
  let lastIssueSweep = 0;
  let issueSweepRunning = false;
  let pursuitRunning = false;
  let lastPursuit = 0;
  let adoptAwayRunning = false;
  let lastAdoptAway = 0;
  // Who was seen when, for adoptAwayPrs: only with a watchdog to ask.
  const awayStatus = watchdogStatus(rt.env.heartbeatUrl);
  let artifactsRunning = false;
  let lastArtifactsTry = 0;
  let lastSearchConsole = 0;
  let searchConsoleRunning = false;
  let lastAppleAds = 0;
  let appleAdsRunning = false;
  let cycleStartedAt: number | null = null;
  let trainTicking = false;
  /**
   * Whether this runner does `duty` now: a primary always; an auto or control runner while it holds the lease of
   * the duty's lane (duties.ts). With no duty: whether it leads anything (heartbeat).
   */
  const leads = (duty?: Duty) => rt.env.role === "primary"
    || Boolean(duty ? rt.leadership?.leads(laneOf(duty, rt.config.cloudDuties)) : rt.leadership?.leadingAny);
  if (rt.env.heartbeatUrl) {
    const url = rt.env.heartbeatUrl;
    // Its own timer, so a long release step inside a cycle doesn't silence it; a hung cycle still does.
    setInterval(() => {
      const hung = cycleStartedAt !== null && Date.now() - cycleStartedAt > HUNG_CYCLE_MS;
      // With several runners the heartbeat means "someone leads": only the leader sends it.
      if (!stopping && !lastCycleError && !hung && leads()) void pingHeartbeat(url);
    }, 60_000);
    if (leads()) void pingHeartbeat(url);
  }
  // The leader's services (all of them on a primary; on an auto runner only while it holds the lease).
  const live = () => ({ activeJobs: rt.pipeline.activeJobs, lastCycleError, lastTriageAt, manuallyPaused: existsSync(pausedFile(rt.env)) });
  let chat: StaffChat | null = null;
  let boardChat: BoardChat | null = null;
  let handoff: Handoff | null = null;
  let stopBoardActions: (() => void) | null = null;
  let stopMacActions: (() => void) | null = null;
  // Each service runs while this runner leads its duty's lane; `fresh` restarts the ones it keeps, so after a
  // takeover the chat reads the state the last leader left rather than what it held before.
  const startLeaderServices = async (fresh = false) => {
    if (fresh) stopLeaderServices();
    if (leads("chat")) {
      chat ??= await startChat(rt, live).catch(error => { console.warn(`[chat] not started: ${(error as Error).message}`); return null; });
      boardChat ??= await startBoardChat(rt, live).catch(error => { console.warn(`[boardchat] not started: ${(error as Error).message}`); return null; });
    } else {
      chat?.stop();
      boardChat?.stop();
      chat = boardChat = null;
    }
    if (leads("handoff")) {
      handoff ??= await startHandoff(rt).catch(error => { console.warn(`[handoff] not started: ${(error as Error).message}`); return null; });
      stopMacActions ??= startMacActions(rt);
    } else {
      handoff?.stop();
      stopMacActions?.();
      handoff = null;
      stopMacActions = null;
    }
    if (leads("board")) stopBoardActions ??= board?.start() ?? null;
    else {
      stopBoardActions?.();
      stopBoardActions = null;
    }
  };
  const stopLeaderServices = () => {
    chat?.stop();
    boardChat?.stop();
    handoff?.stop();
    stopBoardActions?.();
    stopMacActions?.();
    chat = boardChat = handoff = stopBoardActions = stopMacActions = null;
  };
  process.once("exit", stopLeaderServices);
  const startedAt = new Date().toISOString();
  const schedule = (now: Date): ScheduleItem[] => {
    const items: ScheduleItem[] = [
      every("triage", "Triage", rt.config.triageMinutes * 60_000, lastTriage, triageRunning, `sources: ${rt.sources.map(s => s.name).join(", ")}`),
    ];
    const sites = contentRepos(rt.config);
    if (sites.length) {
      const limits = rt.config.content;
      const [from, to] = limits?.hours ?? [6, 22];
      const weekday = limits?.reportWeekday === undefined ? 1 : limits.reportWeekday;
      items.push(every("content", "Content train", CONTENT_EVERY_MS, lastContent, contentRunning,
        `${sites.map(s => s.repo).join(", ")}; research ${from}:00–${to}:00`));
      if (weekday !== null) items.push({ id: "content-report", name: "Search report", cadence: `weekly, ${WEEKDAYS[weekday]}`,
        lastAt: null, nextAt: nextWeeklyAt(now, weekday, from).toISOString(), running: false, detail: "Search Console report per site" });
      const aiWeekday = limits?.aiVisibilityWeekday === undefined ? 1 : limits.aiVisibilityWeekday;
      if (aiWeekday !== null) items.push({ id: "content-ai", name: "AI visibility audit", cadence: `weekly, ${WEEKDAYS[aiWeekday]}`,
        lastAt: null, nextAt: nextWeeklyAt(now, aiWeekday, from).toISOString(), running: false,
        detail: "ChatGPT, Gemini, AI Mode answers per site (OpenSEO collects them Sundays)" });
    }
    const apps = asoApps(rt.config);
    if (apps.length) {
      const limits = rt.config.aso;
      const weekday = limits?.reportWeekday === undefined ? 1 : limits.reportWeekday;
      items.push(every("aso", "ASO train", ASO_EVERY_MS, lastAso, asoRunning, `${apps.map(a => a.repo).join(", ")}; daily ranks, weekly proposals; ${rt.aso.trackerLine()}`));
      items.push(every("aso-poll", "ASO approvals", ASO_POLL_MS, lastAsoPoll, asoPolling, "✅ on proposals, listings waiting for a version"));
      if (weekday !== null) items.push({ id: "aso-report", name: "ASO rank report", cadence: `weekly, ${WEEKDAYS[weekday]}`,
        lastAt: null, nextAt: nextWeeklyAt(now, weekday, (limits?.hours ?? [8, 22])[0]).toISOString(), running: false });
    }
    if (rt.analytics.apps().length || rt.playAnalytics) {
      // The loop only looks every few minutes; the stores are read when a source's own hour is up.
      const checks = ["analytics:synced", "sales:synced", "playstats:synced"].map(k => rt.store.cursor(k)).filter((v): v is string => !!v).map(Date.parse);
      items.push({ id: "analytics", name: "Store numbers", cadence: "hourly", running: analyticsRunning,
        lastAt: checks.length ? new Date(Math.max(...checks)).toISOString() : null,
        nextAt: analyticsRunning ? null : new Date(checks.length ? Math.min(...checks) + 3_600_000 : now.getTime()).toISOString(),
        detail: "App Store analytics, sales and subscription reports; Play installs, orders and subscriptions" });
    }
    if (rt.crashes.enabled()) items.push(every("crashes", "Crash audit", CRASHES_EVERY_MS, lastCrashes, crashesRunning,
      `${rt.crashes.playApps().length} Play, ${rt.crashes.iosApps().length} App Store apps; stores read every 6 h`));
    if (rt.security.enabled()) items.push(every("security", "Security audit", SECURITY_EVERY_MS, lastSecurity, securityRunning,
      `${rt.security.repos().length} repos nightly (${rt.security.limits.hours.join("-")} h): dependencies, secrets, code review; full review every ${rt.security.limits.fullEveryDays} days`));
    if (rt.appRescan.enabled()) items.push(every("app-scan", "App scan", APP_SCAN_EVERY_MS, lastAppScan, appScanRunning,
      `${rt.appRescan.repos().length} apps nightly (${rt.appRescan.limits.hours.join("-")} h): new store listings, sites, tests and channels, suggested in Managed Apps`));
    if (rt.failureReview.enabled()) items.push(every("failure-review", "Failure review", FAILURE_REVIEW_EVERY_MS, lastFailureReview, failureReviewRunning,
      `${rt.failureReview.repos().length} repos nightly (${rt.failureReview.limits.hours.join("-")} h): causes behind checks that failed in ${rt.failureReview.limits.minJobs}+ jobs, fixed or taught to builders`));
    if (rt.siteAudit.enabled()) items.push({ id: "site-audit", name: "Site audit", cadence: `weekly, ${WEEKDAYS[rt.siteAudit.limits.weekday]}`,
      lastAt: lastSiteAudit ? new Date(lastSiteAudit).toISOString() : null, running: siteAuditRunning,
      nextAt: siteAuditRunning ? null : nextWeeklyAt(now, rt.siteAudit.limits.weekday, rt.siteAudit.limits.hours[0]).toISOString(),
      detail: `${rt.siteAudit.repos().map(r => r.split("/")[1]).join(", ")}: marketing site against the app (pricing, plans, platforms, features)` });
    for (const repo of rt.nightlyE2e.repos()) {
      const settings = rt.nightlyE2e.settings(repo);
      const last = rt.nightlyE2e.snapshot(repo);
      items.push({ id: `e2e-nightly:${repo}`, name: `Nightly e2e · ${repo.split("/")[1]}`, cadence: `nightly at ${String(settings.hour).padStart(2, "0")}:00`,
        lastAt: last?.at ?? null, nextAt: nextDailyAt(now, settings.hour).toISOString(), running: nightlyE2eRunning,
        detail: `.argent/e2e on main (${settings.platforms.join(", ")}), background devices${last ? `; last night ${last.status}` : ""}` });
    }
    if (rt.parity.enabled()) items.push({ id: "parity", name: "Parity audit", cadence: `weekly, ${WEEKDAYS[rt.parity.limits.weekday]}`,
      lastAt: lastParity ? new Date(lastParity).toISOString() : null, running: parityRunning,
      nextAt: parityRunning ? null : nextWeeklyAt(now, rt.parity.limits.weekday, rt.parity.limits.hours[0]).toISOString(),
      detail: `${rt.parity.repos().map(r => r.split("/")[1]).join(", ")}: iOS against Android, drifts filed${rt.parity.limits.autoApprove ? " and built" : ""}` });
    if (rt.growth.enabled()) items.push({ id: "growth", name: "Growth loop", cadence: `weekly, ${WEEKDAYS[rt.growth.limits.weekday]}`,
      lastAt: lastGrowth ? new Date(lastGrowth).toISOString() : null, running: growthRunning,
      nextAt: growthRunning ? null : nextWeeklyAt(now, rt.growth.limits.weekday, rt.growth.limits.hours[0]).toISOString(),
      detail: `${rt.growth.repos().map(r => r.split("/")[1]).join(", ")}: downloads × value per download, one measured bet per lane` });
    if (rt.experiments.enabled()) items.push(every("experiments", "Experiments", EXPERIMENTS_LOOK_MS, lastExperiments, experimentsRunning,
      `${rt.experiments.repos().map(r => r.split("/")[1]).join(", ")}: A/B results every ${rt.experiments.limits.everyHours} h, decisions by the app's rule, new tests when one ends`));
    if (rt.jobReview.enabled()) {
      const repos = rt.jobReview.repos();
      const runs = repos.map(r => rt.jobReview.snapshot(r)?.at).filter((v): v is string => !!v).map(Date.parse);
      items.push({ id: "job-review", name: "Job board review", cadence: `every ${rt.jobReview.limits.everyHours} h`,
        lastAt: runs.length ? new Date(Math.max(...runs)).toISOString() : null, running: jobReviewRunning,
        nextAt: jobReviewRunning ? null : repos.map(r => rt.jobReview.nextAt(r)).sort()[0] ?? null,
        detail: `${repos.map(r => policyFor(rt.config, r).jobReview?.site ?? r).join(", ")}: listings decided by an agent; publish/reject at confidence ${rt.jobReview.limits.minConfidence}+ (Featured ${rt.jobReview.limits.featuredMinConfidence}+)` });
    }
    items.push(every("outcomes", "Merge outcomes", OUTCOMES_LOOK_MS, lastOutcomes, outcomesRunning,
      "watches isobot's merges for reverts, the bad-merge label and security findings; replays the reviewer when its rules change"));
    if (rt.playRollout?.enabled()) items.push(every("play-rollout", "Play rollouts", CRASHES_EVERY_MS, lastRollout, rolloutRunning,
      `${rt.playRollout.apps().length} Play apps; production checked every 3 h`));
    if (rt.searchConsole.enabled()) items.push(every("search-console", "Search Console", SEARCH_CONSOLE_POLL_MS, lastSearchConsole, searchConsoleRunning,
      "verifies sites, submits and removes sitemaps from the config; after merges and a daily sweep"));
    if (rt.appleAds.enabled()) items.push(every("apple-ads", "Apple Ads", APPLE_ADS_POLL_MS, lastAppleAds, appleAdsRunning,
      `${rt.appleAds.apps().length} apps; ${rt.config.appleAds!.weeklyCap}/week cap checked hourly, changes once a day`));
    if (rt.betas.enabled()) items.push(every("betas", "Beta posts", rt.betas.everyMs(), lastBetas, betasRunning,
      `${rt.betas.apps().length} apps; new TestFlight and Google Play testing builds go to each app's Discord channel`));
    if (rt.reporters.enabled()) items.push(every("reporters", "Reporter updates", rt.reporters.everyMs(), lastReporters, reportersRunning,
      `${rt.reporters.pending().length} releases followed; reporters hear once their change is live, after a 🛑 hold`));
    if (rt.pricing.enabled()) items.push(every("pricing", "Pricing train", PRICING_EVERY_MS, lastPricing, pricingRunning,
      `${rt.pricing.apps().length} apps; prices read every 6 h, judged after ${rt.config.pricing?.minDays ?? 28} days${rt.pricing.paused() ? " (paused)" : ""}`));
    if (rt.prSweep.enabled()) {
      const last = rt.prSweep.latest()?.at ?? null;
      items.push({ id: "pr-sweep", name: "PR sweep", cadence: `every ${rt.prSweep.everyMs() / 3_600_000} h`, lastAt: last,
        nextAt: last ? new Date(Date.parse(last) + rt.prSweep.everyMs()).toISOString() : null, running: prSweepRunning,
        detail: "every open PR: what to merge, what to land, release PRs a newer release replaced" });
    }
    items.push(every("auto-retry", "Auto-retry", AUTO_RETRY_EVERY_MS, lastAutoRetry, autoRetryRunning,
      `failed jobs with an open issue, while nothing is queued: ${AUTO_RETRY_DELAYS_MS.length} retries, ${AUTO_RETRY_DELAYS_MS.map(ms => `${ms / 3_600_000} h`).join(" / ")} after each failure`));
    if (rt.config.issueSweep !== false) items.push(every("issue-sweep", "Issue sweep", ISSUE_SWEEP_EVERY_MS, lastIssueSweep, issueSweepRunning,
      "issues closed as fixed: open issues isobot filed for the same problem are closed as duplicates"));
    items.push(every("pr-pursuit", "PR pursuit", PURSUIT_EVERY_MS, lastPursuit, pursuitRunning,
      `PRs the gate left to you, while nothing is queued: a judge sends each back to work or closes it, ${PURSUIT_DELAYS_MS.length} rounds, ${PURSUIT_DELAYS_MS.map(ms => `${ms / 3_600_000} h`).join(" / ")} apart`));
    if (rt.artifacts.enabled() && leads("artifacts")) {
      const last = rt.artifacts.lastAt();
      items.push({ id: "artifacts", name: "Artifacts", cadence: `every ${rt.artifacts.everyMs() / 3_600_000} h`, lastAt: last,
        nextAt: artifactsRunning ? null : last ? new Date(Date.parse(last) + rt.artifacts.everyMs()).toISOString() : now.toISOString(), running: artifactsRunning,
        detail: "claude.ai artifacts, filed by project, for the board's Artifacts view" });
    }
    const checkInHour = rt.config.chat?.checkInHour;
    if (chat && typeof checkInHour === "number") items.push({ id: "check-in", name: "Daily check-in", cadence: `daily at ${String(checkInHour).padStart(2, "0")}:00`,
      lastAt: null, nextAt: nextDailyAt(now, checkInHour).toISOString(), running: false, detail: "staff channel" });
    for (const key of Object.keys(rt.config.repos)) {
      const train = policyFor(rt.config, key).train;
      if (!train || policyFor(rt.config, key).autonomy === "off") continue;
      const last = rt.store.cursor(`train:${key}:last`.toLowerCase());
      const pending = rt.store.cursor(`train:${key}:pending`.toLowerCase());
      items.push({ id: `train:${key}`, name: `Release train · ${key.split("/")[1]}`, cadence: `at most every ${train.everyHours} h`,
        lastAt: last, nextAt: last ? new Date(Date.parse(last) + train.everyHours * 3_600_000).toISOString() : null,
        running: Boolean(pending), detail: `${train.testflight ? "TestFlight" : "App Store"}${pending ? "; a train is under way" : "; leaves when merged work is waiting"}` });
      if (train.production && train.testflight) {
        const p = productionSettings(train);
        const releasing = rt.store.cursor(`train:${key}:production-pending`.toLowerCase());
        items.push({ id: `production:${key}`, name: `App Store release · ${key.split("/")[1]}`,
          cadence: `weekly, ${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][p.weekday]} ${String(p.hour).padStart(2, "0")}:00`,
          lastAt: rt.store.cursor(`train:${key}:production-last`.toLowerCase()), nextAt: nextSlot(now, p.weekday, p.hour).toISOString(),
          running: Boolean(releasing), detail: `newest TestFlight build with testers ${p.minBetaHours} h+; 7-day phased release${releasing ? "; a release is under way" : ""}` });
      }
    }
    return items;
  };
  // Only the leader feeds the board: two runners would overwrite each other's snapshot.
  const board = rt.env.board && rt.env.role !== "builder" ? new Dashboard({
    url: rt.env.board.url, token: rt.env.board.token, runnerId: rt.env.runnerId, store: rt.store, github: rt.github,
    repos: () => Object.keys(rt.config.repos).map(name => {
      const policy = policyFor(rt.config, name);
      return { name, autonomy: policy.autonomy, ownerAutonomy: policy.ownerAutonomy ?? policy.autonomy,
        train: Boolean(policy.train), content: Boolean(policy.content), aso: Boolean(policy.aso) };
    }).filter(repo => repo.autonomy !== "off"),
    schedule,
    live: () => ({ startedAt, activeJobs: rt.pipeline.activeJobs, manuallyPaused: existsSync(pausedFile(rt.env)), lastTriageAt, lastCycleError }),
    queued: () => rt.store.inState("queued").length,
    metrics: now => buildMetrics(rt.config, rt.store, now),
    vox: now => readNotebook(voxNotebookDir(rt.config), now),
    act: action => runBoardAction(action, {
      labels: rt.config.labels, repos: () => configuredRepos(rt.config).map(r => `${r.owner}/${r.repo}`), github: rt.github,
      event: (jobId, text) => rt.store.event(jobId, "board_action", text),
    }),
  }) : null;
  // Merged isobot changes reach this runner: pulled, built, deployed, then a restart once idle. A config change
  // that only touches repos and defaults applies in place instead (configChange).
  // The control container doesn't update itself: a merge deploys a new image (docs/control.md).
  const selfUpdate = rt.config.selfUpdate && rt.env.role !== "control" ? new SelfUpdate({
    root: LIVE_ROOT, config: rt.config.selfUpdate, notify: text => rt.notifier.discord(text, [], { handoff: false }),
    reloadConfig: () => {
      let next: RunnerConfig;
      try {
        next = loadConfig();
      } catch (error) {
        return { status: "invalid", error: (error as Error).message };
      }
      const change = configChange(rt.config, next);
      if (change !== "live") return { status: change };
      applyLiveConfig(rt.config, next);
      console.log(`[runner] config reloaded: ${configuredRepos(rt.config).map(r => `${r.owner}/${r.repo}`).join(", ")}`);
      return { status: "applied" };
    },
  }) : null;
  let selfUpdating = false;
  console.log(`[runner] started as ${rt.env.runnerId} (${rt.env.role}): ${configuredRepos(rt.config).map(r => `${r.owner}/${r.repo}`).join(", ")}; sources: ${rt.sources.map(s => s.name).join(", ")}`);
  if (rt.env.role === "primary") await startLeaderServices();
  const leadership = rt.leadership;
  if (leadership) {
    // A leader hands over to the preferred Mac only between duties, never in the middle of one.
    leadership.idle = _lane => !trainTicking && !rt.train.shipping() && !rt.production.busy() && !rt.playTrain?.busy() && !triageRunning && !contentRunning && !asoRunning && !asoPolling && !analyticsRunning
      && !crashesRunning && !securityRunning && !appScanRunning && !failureReviewRunning && !i18nRunning && !siteAuditRunning && !parityRunning && !growthRunning && !nightlyE2eRunning && !experimentsRunning && !jobReviewRunning && !outcomesRunning && !artifactsRunning && !rolloutRunning && !searchConsoleRunning && !appleAdsRunning && !betasRunning && !reportersRunning && !pricingRunning && !prSweepRunning && !autoRetryRunning && !pursuitRunning && !scrawlRunning && !treePolling && !chat?.busy() && !boardChat?.busy();
    // A paused runner does none of the leader's duties, so it hands the lead to a runner that will.
    leadership.standby = () => existsSync(pausedFile(rt.env)) || Boolean(rt.standby?.leaving);
    let renewing = false;
    const renew = async () => {
      if (renewing || stopping) return;
      renewing = true;
      try {
        const changes = await leadership.tick();
        const gained = changes.some(change => change.kind === "gained");
        // Services follow their lanes: started where a lane was gained (fresh), stopped where one was lost.
        if (changes.length) await startLeaderServices(gained);
        else await startLeaderServices();
        if (gained && rt.env.heartbeatUrl) void pingHeartbeat(rt.env.heartbeatUrl);
        for (const change of changes) {
          const lane = change.lane === "main" ? "" : ` the ${change.lane} lane`;
          if (change.kind === "gained" && change.from) {
            await rt.notifier.discord(`👑 \`${rt.env.runnerId}\` took over${lane} from \`${change.from}\`: ${laneDuties(rt.config.cloudDuties, change.lane)} run here now`, [], { handoff: false }).catch(() => null);
          } else if (change.kind === "yielded") {
            await rt.notifier.discord(change.to ? `↪️ \`${rt.env.runnerId}\` handed${lane || " the lead"} to \`${change.to}\``
              : `⏸️ \`${rt.env.runnerId}\` is ${rt.standby?.leaving ? "going on standby" : "paused"} and handed${lane || " the lead"} on`, [], { handoff: false }).catch(() => null);
          }
        }
      } catch (error) {
        console.warn(`[leader] ${(error as Error).message}`);
      } finally {
        renewing = false;
      }
    };
    await renew();
    setInterval(() => void renew(), RENEW_MS).unref();
  }
  const role = rt.env.role === "primary" ? "" : rt.env.role === "builder" ? " (builds only)"
    : rt.env.role === "control" ? ` (control: ${leadership?.leads("cloud") ? "leads" : "waiting for"} the cloud lane${rt.env.builds !== "off" ? ", builds" : ""})`
    : leadership?.leading ? " (leads)" : ` (builds; ${leadership?.leader ? `\`${leadership.leader}\` leads` : "no leader yet"})`;
  await rt.notifier.discord(rt.env.role === "primary" ? "🟢 isobot runner started" : `🟢 isobot runner \`${rt.env.runnerId}\` started${role}`, [], { handoff: false });
  // Cloud builds' Xcode and device commands, on any runner with a relay token (builders included).
  rt.relayAgent?.start();
  // Claims renew on their own clock too, so a long pass of the loop (a big triage, a slow GitHub) never lets
  // another runner take over a job this one is still working on.
  setInterval(() => void rt.pipeline.renewLeases().catch(error => console.warn(`[lease] ${(error as Error).message}`)), 60_000).unref();
  // A PR waiting for CI is checked on its own clock too, so it merges seconds after CI passes, not at the next pass of
  // the loop (pollSeconds). Does nothing while no PR waits for CI.
  setInterval(() => void rt.pipeline.ciFollowUps().catch(error => console.warn(`[follow-up] ${(error as Error).message}`)), 5_000).unref();
  // Every runner shares its job history with the others through the watchdog (history.ts), on its own clock.
  if (rt.env.heartbeatUrl) {
    const history = new HistorySync({ client: httpHistory(rt.env.heartbeatUrl), store: rt.store, runnerId: rt.env.runnerId });
    let syncing = false;
    const sync = () => {
      if (syncing || stopping) return;
      syncing = true;
      void history.tick().finally(() => { syncing = false; });
    };
    sync();
    setInterval(sync, HISTORY_SYNC_MS).unref();
  }
  // Prompt Tree on its own clock (tree.pollSeconds, default 15 s), so a sent turn doesn't wait for the main loop: every runner
  // resends tree results the Worker missed; the leader (unless paused) claims newly sent turns and opens their issues.
  if (rt.tree || rt.treeReporter) {
    setInterval(() => {
      if (treePolling || stopping) return;
      treePolling = true;
      void (async () => {
        await rt.treeReporter?.flush();
        if (rt.tree && leads("tree") && !existsSync(pausedFile(rt.env))) await withUsage({ duty: "tree" }, () => rt.tree!.poll());
      })().catch(error => console.warn(`[tree] poll failed: ${(error as Error).message}`))
        .finally(() => { treePolling = false; });
    }, (rt.config.tree?.pollSeconds ?? 15) * 1000).unref();
  }
  // The control container as a backup (standby.ts): once a Mac has led for a while it finishes up here and exits; the
  // control Worker starts it again when no Mac leads.
  if (rt.standby && rt.env.heartbeatUrl) {
    const standby = rt.standby;
    const coordinator = httpCoordinator(rt.env.heartbeatUrl);
    let looking = false;
    setInterval(() => {
      if (looking || stopping) return;
      looking = true;
      void (async () => {
        const status = await coordinator.status().catch(() => null);
        const open = rt.pipeline.activeJobs.length + rt.store.inState("building", "awaiting_ci").length;
        const step = standby.tick(status, open === 0 && !leadership?.leadingAny && rt.pipeline.handedOff());
        if (step === "leave") console.log("[standby] a Mac leads: taking no new work, finishing what runs here");
        if (step === "stay") console.log("[standby] no Mac leads any more: carrying on");
        if (step !== "exit") return;
        await rt.pipeline.handBack();
        await rt.notifier.discord(`😴 \`${rt.env.runnerId}\` is on standby: a Mac leads, and it starts again if none does`, [], { handoff: false }).catch(() => null);
        shutdown("standby");
      })().catch(error => console.warn(`[standby] ${(error as Error).message}`)).finally(() => { looking = false; });
    }, 60_000).unref();
  }
  let lastAdopt = 0;
  let wasOnBattery = false;
  // The load governor reads the Mac every 15 s: pauses running builds while it's overloaded, lowers their priority
  // while someone uses it, and sets how many may run (startQueued below).
  let governed: GovernorState | null = null;
  const govern = () => {
    if (!rt.governor) return;
    const before = governed;
    governed = rt.governor.tick();
    const g = governed;
    backgroundChildren(g.background);
    for (const p of PLATFORMS) rt.deviceBudget.setLimit(p, deviceSlots(g.mode, rt.deviceBudget.ceiling[p]));
    if (pauseChildren(g.pause)) console.log(g.pause ? `[governor] pausing running builds: ${g.why}` : "[governor] resuming builds");
    if (!before || before.mode !== g.mode || before.limit !== g.limit) console.log(`[governor] ${g.mode}: ${g.limit}/${g.ceiling} builds (${g.why})`);
  };
  govern();
  if (rt.governor) setInterval(govern, 15_000).unref();
  while (!stopping) {
    const manuallyPaused = existsSync(pausedFile(rt.env));
    if (!manuallyPaused) {
      cycleStartedAt = Date.now();
      try {
        // On battery (ISOBOT_PAUSE_ON_BATTERY), a laptop takes no new work; what it has carries on.
        const battery = rt.env.pauseOnBattery && onBattery();
        if (battery !== wasOnBattery) console.log(battery ? "[runner] on battery: taking no new work" : "[runner] on power again");
        wasOnBattery = battery;
        // ISOBOT_BUILDS=off: no new claims or builds; jobs this runner already has carry on below.
        // "parity": only the Macs' parity builds (config.parity.executor).
        const building = !battery && rt.buildsNow() !== "off";
        // Where the week's Claude limit stands (budget.ts), every probeMinutes; never throws.
        await rt.budget.refresh();
        if (building) await rt.pipeline.discover();
        // A runner hands its queued jobs that it won't build to the ones that will.
        await rt.pipeline.placeParity();
        if (rt.pipeline.handsOff(battery)) {
          const given = await rt.pipeline.handOffQueued(battery).catch(error => { console.warn(`[lease] hand-off: ${(error as Error).message}`); return []; });
          if (given.length) console.log(`[runner] handed off to a runner that builds: ${given.join(", ")}`);
        }
        // Another Mac's lapsed claims (it slept or was switched off mid-job): every runner with room takes them over.
        if (building && !selfUpdate?.pending && Date.now() - lastAdopt > ADOPT_EVERY_MS) {
          lastAdopt = Date.now();
          await rt.pipeline.adoptLapsed();
        }
        // A built update waiting to restart: let running builds finish, start no new ones.
        if (!selfUpdate?.pending && building) {
          // Rate what's runnable first (rules, else a small model call, within a budget), so the most severe starts first.
          await rt.priorities.prepare(rt.store.runnable()).catch(error => console.warn(`[priority] ${(error as Error).message}`));
          rt.pipeline.startQueued();
        }
        await rt.pipeline.followUp();
        await rt.pipeline.cleanUp();
        // Everything below runs once across all runners: on the primary, or the auto runner that leads.
        if (leads("trains") || leads("production") || leads("play-train")) {
          trainTicking = true;
          try {
            if (leads("trains")) await withUsage({ duty: "trains" }, () => rt.train.tick());
            if (leads("production")) await withUsage({ duty: "production" }, () => rt.production.tick());
            if (leads("play-train")) await withUsage({ duty: "play-train" }, async () => rt.playTrain?.tick());
          } finally {
            trainTicking = false;
          }
        }
        lastCycleError = null;
        if (leads("content") && !contentRunning && rt.budget.allowsDuty("content") && Date.now() - lastContent > CONTENT_EVERY_MS && contentRepos(rt.config).length) {
          lastContent = Date.now();
          contentRunning = true;
          // Research takes minutes: like triage it runs beside the cycle, one pass at a time.
          void withUsage({ duty: "content" }, () => rt.content.tick()).catch(error => console.warn(`[content] failed: ${(error as Error).message}`))
            .finally(() => { contentRunning = false; });
        }
        if (leads("aso") && !asoRunning && rt.budget.allowsDuty("aso") && Date.now() - lastAso > ASO_EVERY_MS && asoApps(rt.config).length) {
          lastAso = Date.now();
          asoRunning = true;
          // Reading boards and research take minutes: beside the cycle, one pass at a time.
          void withUsage({ duty: "aso" }, () => rt.aso.tick()).catch(error => console.warn(`[aso] failed: ${(error as Error).message}`))
            .finally(() => { asoRunning = false; });
        }
        if (leads("scrawl") && rt.scrawl && !scrawlRunning && Date.now() - lastScrawl > (rt.config.scrawl?.pollSeconds ?? 60) * 1000) {
          lastScrawl = Date.now();
          scrawlRunning = true;
          // Building a bundle transcribes the narration, which takes a moment: beside the cycle, one pass at a time.
          void withUsage({ duty: "scrawl" }, () => rt.scrawl!.poll()).catch(error => console.warn(`[scrawl] poll failed: ${(error as Error).message}`))
            .finally(() => { scrawlRunning = false; });
        }
        if (leads("aso") && !asoPolling && Date.now() - lastAsoPoll > ASO_POLL_MS && asoApps(rt.config).length) {
          lastAsoPoll = Date.now();
          asoPolling = true;
          // Owners' ✅ on proposals, and approved listings waiting for an editable version.
          void withUsage({ duty: "aso" }, () => rt.aso.poll()).catch(error => console.warn(`[aso] poll failed: ${(error as Error).message}`))
            .finally(() => { asoPolling = false; });
        }
        if (leads("analytics") && !analyticsRunning && Date.now() - lastAnalytics > ANALYTICS_EVERY_MS && (rt.analytics.apps().length || rt.playAnalytics)) {
          lastAnalytics = Date.now();
          analyticsRunning = true;
          // Downloads take a while on a first backfill: beside the cycle, one pass at a time.
          // Each reads its store at most hourly itself; Play's failures (a 403) are kept, not thrown.
          void (async () => {
            if (rt.analytics.apps().length) await rt.analytics.tick().catch(error => console.warn(`[analytics] failed: ${(error as Error).message}`));
            if (rt.sales) await rt.sales.tick().catch(error => console.warn(`[sales] failed: ${(error as Error).message}`));
            if (rt.playAnalytics) await rt.playAnalytics.tick().catch(error => console.warn(`[play-analytics] failed: ${(error as Error).message}`));
          })().finally(() => { analyticsRunning = false; });
        }
        if (leads("crashes") && !crashesRunning && Date.now() - lastCrashes > CRASHES_EVERY_MS && rt.crashes.enabled()) {
          lastCrashes = Date.now();
          crashesRunning = true;
          // Beside the cycle, one pass at a time; a source's failure is kept for the check-in, not thrown.
          void withUsage({ duty: "crashes" }, () => rt.crashes.tick()).then(({ filed }) => { if (filed.length) console.log(`[crashes] opened ${filed.length} issue(s)`); })
            .catch(error => console.warn(`[crashes] failed: ${(error as Error).message}`))
            .finally(() => { crashesRunning = false; });
        }
        if (leads("security") && !securityRunning && Date.now() - lastSecurity > SECURITY_EVERY_MS && rt.security.enabled()) {
          lastSecurity = Date.now();
          securityRunning = true;
          // Beside the cycle, one repository per look; a failure is kept for the check-in, not thrown.
          void withUsage({ duty: "security" }, () => rt.security.tick()).then(({ repo, filed }) => { if (repo) console.log(`[security] audited ${repo}${filed.length ? `, opened ${filed.length} issue(s)` : ""}`); })
            .catch(error => console.warn(`[security] failed: ${(error as Error).message}`))
            .finally(() => { securityRunning = false; });
        }
        if (leads("app-scan") && !appScanRunning && Date.now() - lastAppScan > APP_SCAN_EVERY_MS && rt.appRescan.enabled()) {
          lastAppScan = Date.now();
          appScanRunning = true;
          void rt.appRescan.tick().then(r => { if (r) console.log(`[app-scan] ${rescanLine(r)}`); })
            .catch(error => console.warn(`[app-scan] failed: ${(error as Error).message}`))
            .finally(() => { appScanRunning = false; });
        }
        if (leads("failure-review") && !failureReviewRunning && rt.budget.allowsDuty("failure-review") && Date.now() - lastFailureReview > FAILURE_REVIEW_EVERY_MS && rt.failureReview.enabled()) {
          lastFailureReview = Date.now();
          failureReviewRunning = true;
          // Beside the cycle, one repository per look; a failure is kept for the report, not thrown.
          void withUsage({ duty: "failure-review" }, () => rt.failureReview.tick()).then(({ repo, filed }) => { if (repo) console.log(`[failure-review] reviewed ${repo}${filed.length ? `, acted on ${filed.length} cause(s)` : ""}`); })
            .catch(error => console.warn(`[failure-review] failed: ${(error as Error).message}`))
            .finally(() => { failureReviewRunning = false; });
        }
        if (leads("i18n") && !i18nRunning && rt.budget.allowsDuty("i18n") && Date.now() - lastI18n > I18N_EVERY_MS && rt.i18n.enabled()) {
          lastI18n = Date.now();
          i18nRunning = true;
          // Beside the cycle: follows open i18n PRs, and at night translates one repository per look.
          void withUsage({ duty: "i18n" }, () => rt.i18n.tick()).then(({ repo, pr }) => { if (repo) console.log(`[i18n] ${repo}: ${pr ? `opened #${pr}` : "nothing to open"}`); })
            .catch(error => console.warn(`[i18n] failed: ${(error as Error).message}`))
            .finally(() => { i18nRunning = false; });
        }
        if (leads("site-audit") && !siteAuditRunning && rt.budget.allowsDuty("site-audit") && Date.now() - lastSiteAudit > SITE_AUDIT_EVERY_MS && rt.siteAudit.enabled()) {
          lastSiteAudit = Date.now();
          siteAuditRunning = true;
          // Beside the cycle, one repository per look; a failure is kept for the check-in, not thrown.
          void withUsage({ duty: "site-audit" }, () => rt.siteAudit.tick()).then(({ repo, filed }) => { if (repo) console.log(`[site-audit] audited ${repo}${filed.length ? `, opened ${filed.length} issue(s)` : ""}`); })
            .catch(error => console.warn(`[site-audit] failed: ${(error as Error).message}`))
            .finally(() => { siteAuditRunning = false; });
        }
        if (leads("e2e-nightly") && !nightlyE2eRunning && Date.now() - lastNightlyE2e > NIGHTLY_E2E_EVERY_MS && rt.nightlyE2e.enabled()) {
          lastNightlyE2e = Date.now();
          nightlyE2eRunning = true;
          // Beside the cycle, one repository at a time (it holds devices for up to its maxMinutes); failures are reported, not thrown.
          void rt.nightlyE2e.tick().then(report => { if (report) console.log(`[e2e-nightly] ${report.repo}: ${report.status}`); })
            .catch(error => console.warn(`[e2e-nightly] failed: ${(error as Error).message}`))
            .finally(() => { nightlyE2eRunning = false; });
        }
        if (leads("parity") && !parityRunning && rt.budget.allowsDuty("parity") && Date.now() - lastParity > PARITY_EVERY_MS && rt.parity.enabled()) {
          lastParity = Date.now();
          parityRunning = true;
          // Beside the cycle, one repository per look; a failure is kept for the check-in, not thrown.
          void withUsage({ duty: "parity" }, () => rt.parity.tick()).then(({ repo, filed }) => { if (repo) console.log(`[parity] audited ${repo}${filed.length ? `, opened ${filed.length} issue(s)` : ""}`); })
            .catch(error => console.warn(`[parity] failed: ${(error as Error).message}`))
            .finally(() => { parityRunning = false; });
        }
        if (leads("growth") && !growthRunning && rt.budget.allowsDuty("growth") && Date.now() - lastGrowth > GROWTH_EVERY_MS && rt.growth.enabled()) {
          lastGrowth = Date.now();
          growthRunning = true;
          // Beside the cycle, one app per look; failures are posted once by the loop itself.
          void withUsage({ duty: "growth" }, () => rt.growth.tick()).then(({ repo, filed }) => { if (repo) console.log(`[growth] reviewed ${repo}${filed.length ? `, opened ${filed.length} issue(s)` : ""}`); })
            .catch(error => console.warn(`[growth] failed: ${(error as Error).message}`))
            .finally(() => { growthRunning = false; });
        }
        if (leads("experiments") && !experimentsRunning && Date.now() - lastExperiments > EXPERIMENTS_LOOK_MS && rt.experiments.enabled()) {
          lastExperiments = Date.now();
          experimentsRunning = true;
          // Beside the cycle, one app per look when it's due; a failure is posted once and retried next period.
          void rt.experiments.tick().then(({ repo, snapshot }) => { if (repo && snapshot) console.log(`[experiments] ${repo}: ${snapshot.key} ${snapshot.action}${snapshot.filed.length ? `, opened ${snapshot.filed.join(" ")}` : ""}`); })
            .catch(error => console.warn(`[experiments] failed: ${(error as Error).message}`))
            .finally(() => { experimentsRunning = false; });
        }
        if (leads("job-review") && !jobReviewRunning && rt.budget.allowsDuty("job-review") && Date.now() - lastJobReview > JOB_REVIEW_LOOK_MS && rt.jobReview.enabled()) {
          lastJobReview = Date.now();
          jobReviewRunning = true;
          // Beside the cycle, one repository per look when it's due; a failure is reported and retried in an hour.
          void withUsage({ duty: "job-review" }, () => rt.jobReview.tick()).then(({ repo, snapshot }) => { if (repo && snapshot) console.log(`[job-review] ${repo}: ${snapshot.applied.length} applied, ${snapshot.held.length} held, ${snapshot.failed.length} refused`); })
            .catch(error => console.warn(`[job-review] failed: ${(error as Error).message}`))
            .finally(() => { jobReviewRunning = false; });
        }
        if (leads("outcomes") && !outcomesRunning && Date.now() - lastOutcomes > OUTCOMES_LOOK_MS) {
          lastOutcomes = Date.now();
          outcomesRunning = true;
          // Beside the cycle: the watcher reads GitHub every 6 h itself; an eval (one review per case) only runs when due.
          void withUsage({ duty: "outcomes" }, async () => {
            const { bad } = await rt.outcomes.tick();
            if (bad.length) console.log(`[outcomes] ${bad.length} bad merge(s): ${bad.map(b => `${b.owner}/${b.repo}#${b.pr}`).join(", ")}`);
            if (rt.reviewEval.due() && rt.pipeline.activeJobs.length === 0 && rt.budget.allowsDuty("outcomes")) {
              const run = await rt.reviewEval.run();
              if (run) console.log(`[review-eval] score ${run.score}: caught ${run.caught}/${run.bad}, passed ${run.passed}/${run.clean}`);
            }
          }).catch(error => console.warn(`[outcomes] failed: ${(error as Error).message}`))
            .finally(() => { outcomesRunning = false; });
        }
        if (leads("artifacts") && !artifactsRunning && Date.now() - lastArtifactsTry > ARTIFACTS_RETRY_MS && rt.artifacts.enabled()) {
          lastArtifactsTry = Date.now();
          artifactsRunning = true;
          // Lists at most every artifacts.everyHours itself; a failure is logged and tried again half an hour later.
          void withUsage({ duty: "artifacts" }, () => rt.artifacts.tick()).then(result => { if (result) console.log(`[artifacts] pushed ${result.pushed}`); })
            .catch(error => console.warn(`[artifacts] failed: ${(error as Error).message}`))
            .finally(() => { artifactsRunning = false; });
        }
        if (leads("play-rollout") && !rolloutRunning && Date.now() - lastRollout > CRASHES_EVERY_MS && rt.playRollout?.enabled()) {
          lastRollout = Date.now();
          rolloutRunning = true;
          // Reads Play at most every 3 hours itself; a failure is posted once and retried, never thrown.
          void withUsage({ duty: "play-rollout" }, () => rt.playRollout!.tick()).catch(error => console.warn(`[rollout] failed: ${(error as Error).message}`))
            .finally(() => { rolloutRunning = false; });
        }
        if (leads("search-console") && !searchConsoleRunning && Date.now() - lastSearchConsole > SEARCH_CONSOLE_POLL_MS && rt.searchConsole.enabled()) {
          lastSearchConsole = Date.now();
          searchConsoleRunning = true;
          // Does nothing until a merge or the daily sweep is due; each entry's error is logged inside, never thrown.
          void withUsage({ duty: "search-console" }, () => rt.searchConsole.tick()).catch(error => console.warn(`[search-console] failed: ${(error as Error).message}`))
            .finally(() => { searchConsoleRunning = false; });
        }
        if (leads("apple-ads") && !appleAdsRunning && Date.now() - lastAppleAds > APPLE_ADS_POLL_MS && rt.appleAds.enabled()) {
          lastAppleAds = Date.now();
          appleAdsRunning = true;
          // The cap check every pass, decisions once a day; errors are logged inside.
          void rt.appleAds.tick().catch(error => console.warn(`[apple-ads] failed: ${(error as Error).message}`))
            .finally(() => { appleAdsRunning = false; });
        }
        if (leads("betas") && !betasRunning && rt.budget.allowsDuty("betas") && Date.now() - lastBetas > rt.betas.everyMs() && (rt.betas.enabled() || rt.overviews.enabled())) {
          lastBetas = Date.now();
          betasRunning = true;
          // Each store's read failure is posted once and retried next pass; a failed post is retried, never thrown.
          void withUsage({ duty: "betas" }, () => rt.betas.tick()).then(lines => { for (const line of lines.filter(l => /posted|gave up/.test(l))) console.log(`[betas] ${line}`); })
            .catch(error => console.warn(`[betas] failed: ${(error as Error).message}`))
            .then(() => rt.overviews.tick()).then(lines => { for (const line of lines.filter(l => /posted|edited|couldn't/.test(l))) console.log(`[overviews] ${line}`); })
            .catch(error => console.warn(`[overviews] failed: ${(error as Error).message}`))
            .finally(() => { betasRunning = false; });
        }
        if (leads("reporters") && !reportersRunning && Date.now() - lastReporters > rt.reporters.everyMs() && rt.reporters.enabled()) {
          lastReporters = Date.now();
          reportersRunning = true;
          // Each release's error is its own line; a failed send is retried a few times, then reported in the staff channel.
          void rt.reporters.tick().then(lines => { for (const line of lines) console.log(`[reporters] ${line}`); })
            .catch(error => console.warn(`[reporters] failed: ${(error as Error).message}`))
            .finally(() => { reportersRunning = false; });
        }
        if (leads("pricing") && !pricingRunning && rt.budget.allowsDuty("pricing") && Date.now() - lastPricing > PRICING_EVERY_MS && rt.pricing.enabled()) {
          lastPricing = Date.now();
          pricingRunning = true;
          // Each app's failures are posted once and retried next pass; at most one decision run per pass.
          void withUsage({ duty: "pricing" }, () => rt.pricing.tick()).catch(error => console.warn(`[pricing] failed: ${(error as Error).message}`))
            .finally(() => { pricingRunning = false; });
        }
        if (leads("pr-sweep") && !prSweepRunning && Date.now() - lastPrPoll > PR_SWEEP_POLL_MS && rt.prSweep.enabled()) {
          lastPrPoll = Date.now();
          prSweepRunning = true;
          // A few GraphQL reads per repo; beside the cycle, one pass at a time. It never merges or pushes.
          void withUsage({ duty: "pr-sweep" }, () => rt.prSweep.tick()).then(result => {
            if (result) console.log(`[pr-sweep] ${result.pulls.length} open PRs, ${result.pulls.filter(p => p.action).length} need you, ${result.closed.length} closed`);
          }).catch(error => console.warn(`[pr-sweep] failed: ${(error as Error).message}`))
            .finally(() => { prSweepRunning = false; });
        }
        if (leads("issue-sweep") && rt.config.issueSweep !== false && !issueSweepRunning && Date.now() - lastIssueSweep > ISSUE_SWEEP_EVERY_MS) {
          lastIssueSweep = Date.now();
          issueSweepRunning = true;
          // One model call per newly fixed issue that has open isobot-filed candidates; closes only isobot's own issues.
          void rt.issueSweep.tick().then(async closes => {
            if (closes.length) {
              console.log(`[issue-sweep] closed ${closes.map(c => `${c.repo}#${c.number} (dup of #${c.of})`).join(", ")}`);
              await rt.notifier.discord(formatIssueSweep(closes));
            }
          }).catch(error => console.warn(`[issue-sweep] failed: ${(error as Error).message}`))
            .finally(() => { issueSweepRunning = false; });
        }
        // Every runner closes its own resolved jobs; only the leader retries, across every runner's history.
        if (!autoRetryRunning && !rt.store.pausedUntil() && Date.now() - lastAutoRetry > AUTO_RETRY_EVERY_MS) {
          lastAutoRetry = Date.now();
          autoRetryRunning = true;
          // Failed jobs get rebuilt with their last error as a note, so an idle runner never waits for a hand-typed retry.
          void autoRetry({ store: rt.store, maxParityBuilds: rt.config.parity?.maxBuilds, parityOnMacs: rt.config.parity?.executor === "mac", github: rt.github, leading: leads("auto-retry"), rebuild: (o, r, n) => rt.pipeline.rebuild(o, r, n),
            // Shadow only (decisions.ts): Jev's guess at how the retry goes, kept for `runner decisions`.
            shadow: rt.decisions ? (job, attempt) => rt.decisions!.retryShadow(job, attempt, lastBuildSummary(rt.store, job.id)) : undefined }).then(result => {
            if (result.retried.length || result.closed.length) console.log(`[auto-retry] retried ${result.retried.join(", ") || "none"}; marked closed ${result.closed.join(", ") || "none"}`);
            for (const line of result.skipped) console.warn(`[auto-retry] skipped ${line}`);
          }).catch(error => console.warn(`[auto-retry] failed: ${(error as Error).message}`))
            .finally(() => { autoRetryRunning = false; });
        }
        // PRs an away runner left (its Mac off for half a day): the leader brings them up to date or takes them over.
        if (leads("pr-pursuit") && awayStatus && !adoptAwayRunning && Date.now() - lastAdoptAway > ADOPT_AWAY_EVERY_MS) {
          lastAdoptAway = Date.now();
          adoptAwayRunning = true;
          void awayStatus().then(status => rt.pipeline.adoptAwayPrs(Object.fromEntries(Object.entries(status.runners).map(([id, seen]) => [id, seen.at]))))
            .then(result => {
              if (result.adopted.length || result.reconciled.length) console.log(`[adopt-away] took over ${result.adopted.join(", ") || "none"}; brought up to date ${result.reconciled.join(", ") || "none"}`);
            }).catch(error => console.warn(`[adopt-away] failed: ${(error as Error).message}`))
            .finally(() => { adoptAwayRunning = false; });
        }
        // Held PRs go back to work or close; nothing waits on the owner that a judge can settle (prPursuit.ts).
        if (leads("pr-pursuit") && !pursuitRunning && !rt.store.pausedUntil() && Date.now() - lastPursuit > PURSUIT_EVERY_MS) {
          lastPursuit = Date.now();
          pursuitRunning = true;
          void pursuePrs({
            store: rt.store, maxParityBuilds: rt.config.parity?.maxBuilds, parityOnMacs: rt.config.parity?.executor === "mac", github: rt.github, agent: input => rt.builder.agentJson(input), cwd: homedir(),
            labels: { review: rt.config.labels.review, stop: rt.config.labels.stop },
            canMerge: job => canMergeAlone(rt.config, job),
          }).then(result => {
            if (result.continued.length || result.closed.length || result.owner.length) {
              console.log(`[pr-pursuit] continued ${result.continued.join(", ") || "none"}; closed ${result.closed.join(", ") || "none"}; left to you ${result.owner.join(", ") || "none"}`);
            }
            for (const line of result.skipped) console.warn(`[pr-pursuit] skipped ${line}`);
          }).catch(error => console.warn(`[pr-pursuit] failed: ${(error as Error).message}`))
            .finally(() => { pursuitRunning = false; });
        }
        if (leads("triage") && !triageRunning && Date.now() - lastTriage > rt.config.triageMinutes * 60_000) {
          lastTriage = Date.now();
          triageRunning = true;
          // Triage runs in the background so a slow pass never delays builds; one pass at a time.
          void withUsage({ duty: "triage" }, () => triage(rt)).then(report => {
            lastTriageAt = new Date().toISOString();
            if (report.items) console.log(`[triage] ${report.items} items, ${report.proposals.length} proposals`);
          }).catch(error => console.warn(`[triage] failed: ${(error as Error).message}`))
            .finally(() => { triageRunning = false; });
        }
      } catch (error) {
        lastCycleError = (error as Error).message;
        console.error("[runner] cycle failed:", lastCycleError);
        // At most one alert an hour for a repeating cycle failure.
        if (Date.now() - lastAlert > 60 * 60_000) {
          lastAlert = Date.now();
          await rt.notifier.discord(`⚠️ isobot runner cycle failing: ${lastCycleError.slice(0, 300)}`);
        }
      }
      cycleStartedAt = null;
    }
    if (selfUpdate && !selfUpdating) {
      selfUpdating = true;
      // git and builds take a while: beside the cycle. It reports its own failures.
      void selfUpdate.tick().finally(() => { selfUpdating = false; });
    }
    if (selfUpdate?.readyToRestart(rt.pipeline.activeJobs.length + rt.pipeline.releasing.length, runningChildren())) {
      await rt.notifier.discord(`♻️ isobot restarting into ${selfUpdate.pending!.sha.slice(0, 10)}`, [], { handoff: false }).catch(() => null);
      // launchd (KeepAlive) starts the new build.
      shutdown("self-update");
      break;
    }
    awake.update(rt.pipeline.activeJobs.length > 0);
    try { rotateLog(logFile); } catch { /* logging must never stop the runner */ }
    try {
      writeHeartbeat(rt.env.home, {
        at: new Date().toISOString(), pid: process.pid, activeJobs: rt.pipeline.activeJobs,
        queued: rt.store.inState("queued").length, buildsPausedUntil: rt.store.pausedUntil(),
        manuallyPaused, lastTriageAt, lastCycleError,
        ...governorBeat(governed as GovernorState | null),
      });
    } catch (error) {
      console.warn("[runner] heartbeat failed:", (error as Error).message);
    }
    if (leads("board")) board?.tick();
    await sleep(rt.config.pollSeconds * 1000);
  }
}

/**
 * The lanes a runner asks for (docs/runner.md#lanes). A Mac (auto) asks for both: `main`, preferred on the always-on
 * Mac, and `cloud` as a fallback for when the control container is down. The control container asks only for
 * `cloud`, preferred, so it takes that lane back whenever it's up and never leads what only a Mac can do.
 */
export function leaderLanes(env: Pick<Environment, "role" | "leaderPreferred">): LaneOptions[] {
  if (env.role === "control") return [{ lane: "cloud", preferred: true }];
  return [{ lane: "main", preferred: env.leaderPreferred }, { lane: "cloud", preferred: false, ...(env.leaderPreferred ? { backup: true } : {}) }];
}

/** "triage, chat, …": the duties a lane leads under this config, for Discord. */
export function laneDuties(cloudDuties: readonly string[] | undefined, lane: "main" | "cloud"): string {
  const names = (Object.keys(DUTIES) as Duty[]).filter(duty => laneOf(duty, cloudDuties) === lane);
  return names.length ? names.join(", ") : "nothing yet";
}

function governorBeat(g: GovernorState | null): { governor?: { mode: string; limit: number; ceiling: number; paused: boolean; why: string } } {
  return g ? { governor: { mode: g.mode, limit: g.limit, ceiling: g.ceiling, paused: g.pause, why: g.why } } : {};
}

/** Herdr handoff: needs the bot (to add and read 💻) and the Herdr CLI; config can switch it off. */
function handoffEnabled(config: RunnerConfig, env: Environment): boolean {
  // A builder's 💻 would open a tab in the Herdr on its own machine, not the one you're at.
  if (env.role === "builder" || env.role === "control" || !env.discordBot || config.handoff?.enabled === false) return false;
  return Boolean(onPath(config.handoff?.herdrBin ?? "herdr"));
}

function onPath(bin: string): string | null {
  if (bin.includes("/")) return existsSync(bin) ? bin : null;
  for (const dir of (process.env.PATH ?? "").split(":")) if (dir && existsSync(path.join(dir, bin))) return path.join(dir, bin);
  return null;
}

/** Polls for 💻 on isobot's messages and opens the conversation in the owner's Herdr. */
/** The board's Mac-only actions ("Open in Claude Code"), polled by the runner leading the handoff duty (macActions.ts). */
function startMacActions(rt: Runtime): (() => void) | null {
  if (rt.env.role === "builder" || rt.env.role === "control" || !rt.env.board) return null;
  const session = rt.config.handoff?.rexSession ?? "isobot";
  const actions = new MacActions({
    url: rt.env.board.url, token: rt.env.board.token,
    repos: () => configuredRepos(rt.config).map(r => `${r.owner}/${r.repo}`),
    claude: (issue, by) => openJobInClaude(rt, issue, { session, via: `the board${by ? ` by @${by}` : ""}` }),
  });
  console.log(`[mac-actions] the board's "Open in Claude Code" opens tabs in Rex session "${session}"`);
  return actions.start();
}

async function startHandoff(rt: Runtime): Promise<Handoff | null> {
  if (!rt.handoff || !rt.env.discordBot) return null;
  const discord = new DiscordApi(rt.env.discordBot.token);
  const [me, allowed, channel] = await Promise.all([
    discord.request<{ id: string }>("GET", "/users/@me"), chatAllowlist(discord),
    discord.request<{ guild_id?: string }>("GET", `/channels/${rt.env.discordBot.channelId}`),
  ]);
  if (allowed.size === 0) throw new Error("nobody is allowed (set ISOBOT_CHAT_USERS)");
  const h = rt.config.handoff ?? {};
  const cwd = (h.cwd ?? "~/dev").replace(/^~(?=$|\/)/, homedir());
  const handoff = new Handoff({
    discord, watch: rt.handoff, botId: me.id, allowed, store: rt.store, guildId: channel.guild_id,
    herdr: new Herdr({ bin: h.herdrBin, workspace: h.workspace, exists: existsSync }),
    repos: () => configuredRepos(rt.config).map(r => `${r.owner}/${r.repo}`),
    workspaceFor: job => {
      if (!job.branch) return null;
      const dir = rt.repoFor(job.owner, job.repo).workspacePath(job.branch);
      return existsSync(path.join(dir, ".git")) ? dir : null;
    },
    fallbackCwd: existsSync(cwd) ? cwd : homedir(),
  });
  void handoff.run();
  console.log(`[handoff] ${HANDOFF} opens conversations in Herdr for ${allowed.size} user(s)`);
  return handoff;
}

/** The staff chat's tools, shared by the Discord chat and the board's agent dock. */
function chatToolDeps(rt: Runtime, live: () => LiveStatus, chatDir: string, discord?: { api: DiscordApi; guildId: string }): ChatToolDeps {
  return {
    config: rt.config, store: rt.store, github: rt.github, home: rt.env.home, chatDir, live,
    // Checkouts go under the chat's directory, the only place its Read tool can reach.
    repoFor: (owner, repo) => new Repo(rt.env.home, owner, repo, rt.env.githubAuth, undefined, path.join(chatDir, "checkouts")),
    budget: () => rt.budget.plan(),
    setPaused: paused => paused ? writeFileSync(pausedFile(rt.env), new Date().toISOString()) : rmSync(pausedFile(rt.env), { force: true }),
    card: id => rt.notifier.card({ id }),
    analytics: rt.analytics,
    jobReview: rt.jobReview.enabled() ? rt.jobReview : undefined,
    crashes: rt.crashes.enabled() ? rt.crashes : undefined,
    security: rt.security.enabled() ? rt.security : undefined,
    playRatings: rt.playAnalytics ?? undefined,
    searchConsole: rt.searchConsole.enabled() ? rt.searchConsole : undefined,
    ...(discord ? { discord: { api: discord.api, guildId: discord.guildId, webhookDir: path.join(rt.env.home, "webhooks") } } : {}),
    asc: async (args, { readOnly }) => {
      const result = await run("asc", args, {
        cwd: chatDir, env: workerEnv(readOnly ? { ASC_READ_ONLY: "1" } : {}), timeoutMs: (readOnly ? 3 : 15) * 60_000, maxBytes: 400_000,
      });
      return { ok: result.code === 0 && !result.timedOut, output: `${result.stdout}\n${result.stderr}`.trim() };
    },
  };
}

/** Starts the staff chat when the bot is configured and chat isn't switched off. */
async function startChat(rt: Runtime, live: () => LiveStatus): Promise<StaffChat | null> {
  if (rt.env.role === "builder" || !rt.env.discordBot || rt.config.chat?.enabled === false) return null;
  const discord = new DiscordApi(rt.env.discordBot.token);
  const channelId = rt.env.chatChannelId ?? rt.env.discordBot.channelId;
  const [me, allowed, channel] = await Promise.all([
    discord.request<{ id: string }>("GET", "/users/@me"), chatAllowlist(discord),
    discord.request<{ guild_id?: string }>("GET", `/channels/${channelId}`),
  ]);
  if (allowed.size === 0) throw new Error("nobody is allowed to chat (set ISOBOT_CHAT_USERS)");
  const chatDir = path.join(rt.env.home, "chat");
  mkdirSync(chatDir, { recursive: true });
  const server = new ChatToolServer();
  await server.start();
  const config = rt.config.chat ?? {};
  const chat = new StaffChat({
    discord, channelId, guildId: channel.guild_id, botId: me.id, allowed, store: rt.store, server, config, handoff: rt.handoff,
    model: claudeChatModel({ bin: rt.env.claudeBin, config, chatDir, settingsJson: JSON.stringify(builderSettings({}, { secrets: rt.secrets, noWrite: [] })) }),
    tools: chatToolDeps(rt, live, chatDir, channel.guild_id ? { api: discord, guildId: channel.guild_id } : undefined),
  });
  // On an auto runner the chat stops and starts again with the lead: its tool server goes with it.
  const stopChat = chat.stop.bind(chat);
  chat.stop = () => { stopChat(); server.stop(); };
  void chat.run();
  console.log(`[chat] listening for ${allowed.size} user(s): answers in channel ${channelId}, mentions from anywhere in the server`);
  return chat;
}

/**
 * Starts the board's agent dock (boardChat.ts) when the board is configured and chat isn't switched off. It uses the
 * Discord server's tools (channels, webhooks) when the bot is configured too.
 */
async function startBoardChat(rt: Runtime, live: () => LiveStatus): Promise<BoardChat | null> {
  if (rt.env.role === "builder" || !rt.env.board || rt.config.chat?.enabled === false) return null;
  const chatDir = path.join(rt.env.home, "chat");
  mkdirSync(chatDir, { recursive: true });
  let discord: { api: DiscordApi; guildId: string } | undefined;
  if (rt.env.discordBot) {
    const api = new DiscordApi(rt.env.discordBot.token);
    const channel = await api.request<{ guild_id?: string }>("GET", `/channels/${rt.env.chatChannelId ?? rt.env.discordBot.channelId}`).catch(() => null);
    if (channel?.guild_id) discord = { api, guildId: channel.guild_id };
  }
  const server = new ChatToolServer();
  await server.start();
  const config = rt.config.chat ?? {};
  const chat = new BoardChat({
    url: rt.env.board.url, token: rt.env.board.token, store: rt.store, server, config,
    model: claudeChatModel({ bin: rt.env.claudeBin, config, chatDir, rules: BOARD_RULES, settingsJson: JSON.stringify(builderSettings({}, { secrets: rt.secrets, noWrite: [] })) }),
    tools: chatToolDeps(rt, live, chatDir, discord),
  });
  const stopChat = chat.stop.bind(chat);
  chat.stop = () => { stopChat(); server.stop(); };
  chat.start();
  return chat;
}

/** `cloud-smoke`: every cloud-build step for real, against a throwaway clone and branch. Nothing is pushed. */
async function cloudSmoke(rt: Runtime, owner: string, name: string, withChecks: boolean, engine: "claude" | "codex" = "claude"): Promise<boolean> {
  const home = mkdtempSync(path.join(tmpdir(), "isobot-cloud-smoke-"));
  const cloud = cloudExecutor(rt.config, rt.env, (o, r) => new Repo(home, o, r, rt.env.githubAuth))!;
  const repo = cloud.repo(owner, name);
  const branch = `isobot/smoke-${Date.now()}`;
  const step = (label: string) => console.log(`[cloud-smoke] ${new Date().toISOString().slice(11, 19)} ${label}`);
  try {
    step(`syncing ${owner}/${name}`);
    const main = await repo.sync(await rt.github.defaultBranch(owner, name));
    step(`creating the sandbox workspace for ${branch}`);
    const dir = await repo.createWorkspace(branch, main);
    const builder = engine === "codex" ? cloud.codex : cloud.builder;
    if (!builder) throw new Error("Codex isn't set up: add a builder.codex block to the config");
    step(`running ${engine === "codex" ? "Codex" : "Claude Code"} in the sandbox`);
    const run = await builder.implement({
      cwd: dir, sessionId: randomUUID(),
      task: "This is a smoke test of isobot's cloud builds. Create a file named ISOBOT_SMOKE.md at the repository root containing exactly the line `cloud build smoke test`, commit it, and reply with a one-sentence summary. Change nothing else.",
    });
    step(`builder ${run.ok ? "finished" : "failed"}: ${(run.summary || run.error || "").slice(0, 300)}`);
    // Like a build: the commit is taken before checks run, so their output never lands in it.
    await repo.commitPending(dir, "WIP: smoke test");
    const sha = await repo.capture(dir, branch);
    if (withChecks) {
      const policy = policyFor(rt.config, `${owner}/${name}`);
      const commands = policy.content?.checks ?? policy.checks;
      step(`running ${commands.length} check(s) in the sandbox`);
      const report = await cloud.checks(dir, commands, {});
      for (const result of report.results) step(`${result.ok ? "✅" : "❌"} ${result.command}${result.ok ? "" : `\n${result.output.slice(-1500)}`}`);
      if (!report.passed) return false;
    }
    const diff = await repo.diffStat(main, sha);
    step(`captured ${sha.slice(0, 12)}: ${await repo.ahead(main, sha)} commit(s), files ${diff.files.map(f => f.path).join(", ") || "(none)"}`);
    return run.ok && diff.files.some(f => f.path === "ISOBOT_SMOKE.md");
  } catch (error) {
    step(`failed: ${(error as Error).message}`);
    return false;
  } finally {
    await repo.removeWorkspace(branch).catch(error => step(`couldn't remove the sandbox: ${(error as Error).message}`));
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * `codex-cloud-login`: a ChatGPT login of its own for cloud Codex. It's made in a folder nothing else uses, handed
 * to the Worker, renewed once there (which also proves renewal works and leaves the copy here stale), and deleted
 * here: one login, one holder (OpenAI's rule for ChatGPT-plan automation).
 */
async function codexCloudLogin(rt: Runtime): Promise<boolean> {
  if (!rt.env.sandbox) { console.error("Set ISOBOT_SANDBOX_URL and ISOBOT_SANDBOX_TOKEN first"); return false; }
  const api = new HttpSandboxApi(rt.env.sandbox.url, rt.env.sandbox.token);
  const home = path.join(rt.env.home, "codex-cloud");
  const file = path.join(home, "auth.json");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!existsSync(file)) {
    console.log("Sign in with the ChatGPT account whose plan cloud builds should use. This makes a login just for the Worker; your own Codex stays signed in.\n");
    const login = spawnSync(rt.env.codexBin, ["login", "--device-auth"], { stdio: "inherit", env: { ...process.env, CODEX_HOME: home } });
    if (login.status !== 0 || !existsSync(file)) { console.error("The sign-in didn't finish; nothing was sent."); return false; }
  }
  try {
    const stored = await api.storeCodexLogin(JSON.parse(readFileSync(file, "utf8")));
    console.log(`Stored in the Worker: account ${stored.accountId}${stored.plan ? ` (${stored.plan})` : ""}.`);
    const renewed = await api.renewCodexLogin();
    console.log(`Renewed by the Worker: token valid until ${renewed.expiresAt}. It renews it from now on.`);
    return true;
  } catch (error) {
    console.error(`Couldn't hand the login over: ${(error as Error).message}`);
    return false;
  } finally {
    // Whatever happened, this copy is either stale (renewed in the Worker) or not to be used by two holders.
    rmSync(home, { recursive: true, force: true });
  }
}

async function doctor(rt: Runtime): Promise<boolean> {
  let ok = true;
  const report = (good: boolean, label: string, detail = "") => {
    if (!good) ok = false;
    console.log(`${good ? "✅" : "❌"} ${label}${detail ? ` — ${detail}` : ""}`);
  };
  report(true, `Runner \`${rt.env.runnerId}\``, rt.env.role === "builder"
    ? "builder: builds approved issues only (no triage, chat, board, handoff, trains or store reads)"
    : rt.env.role === "auto" ? `auto: ${rt.env.builds === "on" ? "builds, and " : rt.env.builds === "parity" ? "builds parity work only, and " : rt.env.builds === "auto" ? "builds parity work only while the control container leads, everything while it's away, and " : "no new builds (ISOBOT_BUILDS=off); "}every duty of a lane while it holds that lane's lease${rt.env.leaderPreferred ? " (preferred on main: takes it back when it's up)" : ""}`
    : rt.env.role === "control" ? `control: leads the cloud lane (${laneDuties(rt.config.cloudDuties, "cloud")})${rt.env.builds !== "off" ? " and builds" : ", no builds"}`
    : "primary: every duty");
  if (rt.env.role === "control") {
    // Claude Code's sandbox (failIfUnavailable) needs bubblewrap with user namespaces on Linux; without it every
    // agent call (triage, chat, reviews) fails, so say so up front.
    const bwrap = await run("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-all", "true"], { cwd: rt.env.home, timeoutMs: 15_000 })
      .catch(error => ({ code: 1, stdout: "", stderr: String(error), timedOut: false }));
    report(bwrap.code === 0, "Claude Code's Linux sandbox (bubblewrap)", bwrap.code === 0 ? "" : bwrap.stderr.slice(0, 200));
    report(/^(1|true|yes)$/i.test(process.env.ISOBOT_STORE_MIRROR ?? ""), "Store mirror on", "a fresh Container starts from the mirrored store");
    report(true, "Cloud lane", `cloudDuties: ${rt.config.cloudDuties?.length ? rt.config.cloudDuties.join(", ") : "none yet: this runner idles until a duty moves"}`);
  }
  const auth = await run(rt.env.claudeBin, ["auth", "status"], { cwd: rt.env.home, timeoutMs: 30_000 }).catch(error => ({ code: 1, stdout: String(error), stderr: "", timedOut: false }));
  const method = /"authMethod":\s*"([^"]+)"/.exec(auth.stdout)?.[1];
  report(auth.code === 0 && /"loggedIn":\s*true/.test(auth.stdout), "Claude Code signed in", method ? `auth method ${method}` : auth.stdout.slice(0, 200));
  if (rt.config.builder.codex) {
    const codex = await run(rt.env.codexBin, ["login", "status"], { cwd: rt.env.home, timeoutMs: 30_000, env: { ...process.env, CODEX_HOME: rt.env.codexHome } })
      .catch(error => ({ code: 1, stdout: String(error), stderr: "", timedOut: false }));
    const said = `${codex.stdout}\n${codex.stderr}`.trim();
    // Optional: without it, this Mac's Codex steps go to Claude (and Codex never builds public repositories anyway).
    if (codex.code === 0 && /logged in/i.test(said)) report(true, "Codex signed in (this Mac)", `${said.split("\n")[0]} (CODEX_HOME ${rt.env.codexHome})`);
    else console.log(`ℹ️  This Mac's isobot Codex isn't signed in, so its Codex steps go to Claude. To use it (private repositories only): CODEX_HOME="${rt.env.codexHome}" ${rt.env.codexBin} login --device-auth`);
  }
  const cloud = cloudRepos(rt.config);
  if (cloud.length && !rt.env.sandbox) report(false, `Cloud builds for ${cloud.join(", ")}`, "set ISOBOT_SANDBOX_URL and ISOBOT_SANDBOX_TOKEN");
  else if (rt.env.sandbox) {
    const health = await fetch(`${rt.env.sandbox.url}/health`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    const authed = await new HttpSandboxApi(rt.env.sandbox.url, rt.env.sandbox.token).status("doctor").then(() => true, (error: Error) => error);
    report(Boolean(health?.ok) && authed === true, "Cloud build sandbox", authed === true
      ? `${rt.env.sandbox.url}; builds there: ${cloud.join(", ") || "none yet (set executor: \"cloudflare\")"}`
      : health?.ok ? (authed as Error).message : `${rt.env.sandbox.url} unreachable`);
    await health?.body?.cancel();
    const relayed = Object.keys(rt.config.repos).filter(repo => policyFor(rt.config, repo).macRelay);
    const codexLogin = await new HttpSandboxApi(rt.env.sandbox.url, rt.env.sandbox.token).codexLogin().catch((error: Error) => error);
    if (codexLogin instanceof Error) report(false, "Cloud Codex login", codexLogin.message);
    else if (codexLogin.signedIn) report(!codexLogin.lastError, "Cloud Codex on your ChatGPT plan", `account ${codexLogin.accountId}${codexLogin.plan ? ` (${codexLogin.plan})` : ""}; renewed ${codexLogin.lastRefresh}${codexLogin.lastError ? `; ${codexLogin.lastError}` : ""}`);
    else if (rt.config.builder.codex) console.log("ℹ️  Cloud Codex has no ChatGPT login (npm run runner -- codex-cloud-login); cloud Codex steps go to Claude.");
    if (relayed.length || rt.env.relay) {
      const agents = await new HttpSandboxApi(rt.env.sandbox.url, rt.env.sandbox.token).relayAgents().catch((error: Error) => error);
      report(Array.isArray(agents) && (agents.length > 0 || !relayed.length), "Mac relay", Array.isArray(agents)
        ? `${agents.length ? agents.map(a => `${a.id} (${a.caps.join(", ")}; ${a.busy}/${a.slots} busy)`).join(", ") : "no Mac connected"}; this Mac ${rt.env.relay ? `serves it (${rt.env.relay.slots} at once)` : "doesn't (set ISOBOT_RELAY_AGENT_TOKEN)"}; repos: ${relayed.join(", ") || "none yet (set macRelay)"}`
        : agents.message);
    }
  }
  console.log(rt.decisions
    ? "ℹ️  Jev (OPENROUTER_API_KEY): rates severities it is sure of and shadows triage and auto-retry; `decisions` reports agreement."
    : "ℹ️  Jev is off (no OPENROUTER_API_KEY in runner.env): Haiku rates every severity, as before.");
  console.log(rt.env.openrouterKey
    ? `ℹ️  Outside-originated changes that trip the outside-change checks get a second review from ${outsideLimits(rt.config).reviewModel}; up to ${outsideLimits(rt.config).mergesPerDay} merge on their own per repository a day.`
    : "⚠️  No OPENROUTER_API_KEY: outside-originated changes that trip the outside-change checks go to you instead of a second reviewer.");
  if (process.env.ANTHROPIC_API_KEY) console.log("ℹ️  ANTHROPIC_API_KEY is set in the runner's environment; builders never receive it, so they use the subscription login.");
  for (const { owner, repo } of configuredRepos(rt.config)) {
    try {
      const branch = await rt.github.defaultBranch(owner, repo);
      report(true, `GitHub ${owner}/${repo}`, `default branch ${branch}`);
    } catch (error) {
      report(false, `GitHub ${owner}/${repo}`, (error as Error).message);
    }
  }
  if (rt.env.piUrl && rt.env.piToken) {
    const response = await fetch(`${rt.env.piUrl}/api/discord/channels`, { headers: { Authorization: `Bearer ${rt.env.piToken}` }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
    report(Boolean(response?.ok), "Discord history through Pi", response ? `HTTP ${response.status}` : "unreachable");
    await response?.body?.cancel();
  } else console.log("➖ Discord triage disabled (set ISOBOT_PI_URL and ISOBOT_PI_TOKEN)");
  if (rt.env.piUrl && rt.env.piToken && rt.config.vox) {
    const query = new URLSearchParams({ conversation: rt.config.vox.conversation, limit: "1" });
    const response = await fetch(`${rt.env.piUrl}/api/notes?${query}`, { headers: { Authorization: `Bearer ${rt.env.piToken}` }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
    report(Boolean(response?.ok), `Vox.md notes through Pi (conversation "${rt.config.vox.conversation}")`,
      `${response ? `HTTP ${response.status}` : "unreachable"}; ${rt.config.vox.autoApprove ? "auto-approves confident proposals" : "proposals wait for approval"}`);
    await response?.body?.cancel();
  } else console.log("➖ Vox.md triage disabled (set vox in the runner config, plus ISOBOT_PI_URL and ISOBOT_PI_TOKEN)");
  if (rt.config.appStore) {
    const [app] = Object.keys(rt.config.appStore.apps);
    const response = await fetch(`https://itunes.apple.com/us/rss/customerreviews/page=1/id=${app}/sortby=mostrecent/json`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    await response?.body?.cancel();
    report(Boolean(response?.ok), `App Store reviews for ${Object.keys(rt.config.appStore.apps).length} apps in ${rt.config.appStore.countries.length} storefronts`, response ? `HTTP ${response.status}` : "unreachable");
  } else console.log("➖ App Store review triage disabled (set appStore in the runner config)");
  if (rt.env.imap.length === 0) console.log("➖ Email triage disabled (runner/scripts/add-mail-account.sh <address>)");
  for (const account of rt.env.imap) {
    const client = new ImapFlow({ host: account.host, port: account.port, secure: true, logger: false, auth: { user: account.user, pass: account.password } });
    const ok = await client.connect().then(() => client.mailboxOpen(account.mailbox, { readOnly: true })).then(() => true, (error: Error) => error);
    await client.logout().catch(() => undefined);
    report(ok === true, `Email ${account.user} (${account.mailbox}${account.query ? `, matching ${account.query}` : ""})`, ok === true ? "signed in" : (ok as Error).message);
  }
  if (rt.env.discordBot) {
    const response = await fetch(`https://discord.com/api/v10/channels/${rt.env.discordBot.channelId}`, {
      headers: { Authorization: `Bot ${rt.env.discordBot.token}` }, signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    const channel = response?.ok ? await response.json() as { name?: string } : null;
    report(Boolean(channel), "Discord job cards and threads", channel ? `#${channel.name}` : response ? `HTTP ${response.status}: the bot needs View Channel, Send Messages, Create Public Threads and Send Messages in Threads` : "unreachable");
  } else console.log(rt.env.discordWebhookUrl ? "➖ Discord notifications through a webhook (set ISOBOT_DISCORD_BOT_TOKEN and ISOBOT_DISCORD_CHANNEL_ID for job threads)" : "➖ Discord notifications disabled");
  if (rt.env.discordBot && rt.config.chat?.enabled !== false) {
    const allowed = await chatAllowlist(new DiscordApi(rt.env.discordBot.token)).catch((error: Error) => error);
    report(allowed instanceof Set && allowed.size > 0, "Staff chat",
      allowed instanceof Set ? `${allowed.size} user(s) may talk to isobot in channel ${rt.env.chatChannelId} (the bridge needs ISOBOT_CHAT_CHANNEL_ID set to it)` : allowed.message);
  } else console.log("➖ Staff chat off (needs ISOBOT_DISCORD_BOT_TOKEN and ISOBOT_DISCORD_CHANNEL_ID; chat.enabled false switches it off)");
  if (rt.handoff) {
    const herdr = await new Herdr({ bin: rt.config.handoff?.herdrBin }).workspaces().catch((error: Error) => error);
    report(Array.isArray(herdr), `Herdr handoff (${HANDOFF} on isobot's messages)`,
      Array.isArray(herdr) ? `${herdr.length} workspace(s); give the bot Manage Messages so a tap resets itself` : `${herdr.message} (is Herdr running?)`);
  } else console.log(`➖ Herdr handoff off (needs the Discord bot and the herdr CLI; handoff.enabled false switches it off)`);
  // Local checks run under sandbox-exec; the control container has none and runs every check in a build sandbox.
  if (process.platform === "darwin") report(existsSync("/usr/bin/sandbox-exec"), "Check sandbox (sandbox-exec) available");
  if (rt.env.heartbeatUrl) {
    const pinged = await pingHeartbeat(rt.env.heartbeatUrl);
    report(pinged, "External heartbeat (ISOBOT_HEARTBEAT_URL)", pinged ? "pinged" : "the ping failed; check the URL");
  } else console.log("➖ External heartbeat disabled: nobody is told if this Mac goes down (set ISOBOT_HEARTBEAT_URL)");
  const beat = readHeartbeat(rt.env.home);
  const age = heartbeatAge(beat);
  if (age === null) console.log("➖ Runner heartbeat: none yet (service not started?)");
  else report(age < rt.config.pollSeconds * 3000, "Runner heartbeat", `${Math.round(age / 1000)}s ago${beat?.lastCycleError ? `, last error: ${beat.lastCycleError.slice(0, 120)}` : ""}`);
  const mirror = mirrorDoctorLine(rt.store);
  if (mirror.good === null) console.log(`➖ ${mirror.label}`);
  else report(mirror.good, mirror.label, mirror.detail);
  const pausedUntil = rt.store.pausedUntil();
  if (pausedUntil) console.log(`⏸  Builds paused until ${pausedUntil} (Claude usage limit)`);
  console.log(`➖ State: ${rt.env.home}${existsSync(pausedFile(rt.env)) ? " (PAUSED)" : ""}`);
  return ok;
}

/** The watchdog's status (who leads, its last healthy ping), when ISOBOT_HEARTBEAT_URL points at one; else null. */
function watchdogStatus(heartbeatUrl: string | undefined): (() => ReturnType<ReturnType<typeof httpCoordinator>["status"]>) | null {
  if (!heartbeatUrl) return null;
  try {
    const coordinator = httpCoordinator(heartbeatUrl);
    return () => coordinator.status();
  } catch {
    return null; // a plain dead-man's switch (healthchecks.io…) has no status to read
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const HELP = `isobot runner

  run                 Loop forever: claim approved issues, build, review, merge, release, triage
  once                Claim and build whatever is approved right now, then exit
  triage              Run one triage pass over Discord, GitHub and email, then exit
  decisions [--days n] [--json]
                      How the decision model (Jev, with OPENROUTER_API_KEY) agrees with isobot: severities it decided
                      or left to Haiku, its shadow triage answers against Claude's, and its auto-retry guesses against
                      how the retries went (docs/runner.md#decision-model)
  status              Show recent jobs
  budget [--refresh]  The Claude token budget: the week's use, the forecast to the reset, and which severities
                      may start (--refresh reads the plan's limits now)
  stores [--json | --watch [seconds]]
                      App Store and Google Play money, downloads and subscriptions from the numbers the runner already
                      keeps (no store calls). --watch is a full-screen view that re-reads every 300 s by default
                      (Rex: "isobot: Store Numbers", runner/rex/isobot.lua)
  managed [--json | --watch [seconds]]
                      Every app and site isobot manages, by area (builds, releases, SEO, AI answers, websites, ASO,
                      pricing, security…): what it may do there, when it last ran, and what needs you. Reads what the
                      runner already keeps. --watch is a full-screen view that re-reads every 30 s by default
                      (Rex: "isobot: Managed Apps", runner/rex/isobot.lua)
  managed rescan [owner/repo]
                      scan the managed apps now for areas they could add (each night by itself); they show as "+ add"
  managed scan <owner/repo> [--json] [--test]
                      What isobot can work out about an app by itself (store ids, site, tests, Discord), and what each
                      area still needs. Changes nothing. --test also runs the test commands it worked out
  queue [--json | --watch [seconds]]
                      What's building, queued (in the order it starts them), waiting on CI or review, and failed
                      lately, on every runner. --watch is interactive: it re-reads it (default every 5 s), ↑/↓ select
                      a job, Enter or a click shows its details, and it reports the runner's state to the terminal
                      tab (Rex, see runner/rex/isobot.lua); it rates unrated jobs' severity with a small model
                      in the background (--no-rate: don't); --json is for scripts
  job <approve | stop | retry | dismiss> <repo#n>
                      Approve, stop, build again or dismiss an issue, like the buttons on the board
  setup               Create the isobot labels in every configured repository
  doctor              Check Claude Code, GitHub, Pi and optional sources
  shared [status | seed]
                      auto role: who leads and which runners the watchdog has seen (status, the default), or
                      load the watchdog's empty shared copy from this Mac's state (seed; once, on the Mac that
                      has been primary)
  store-mirror [status | seed | restore]
                      The copy of runner.sqlite in the watchdog (ISOBOT_STORE_MIRROR): what waits to be sent and
                      what the watchdog has (status), send every row now (seed), or fill a new, empty store from it
                      (restore; the runner does that itself at start)
  pause | resume      Stop or restart new work (running builds finish)
  drain [minutes]     Pause and wait (default 15 min) for running builds to finish; exits 3 if some still run
  handback            With the runner stopped: give up this Mac's claims now, so another runner takes them over
  checks <repo>       Run a repo's configured checks on its default branch, sandboxed like a build
  train-checks <repo> [pr]  Run a repo's train checks (trainChecks) on a PR's head, or the default branch, and time them
  say <repo#n> <text> Send isobot a note about a job, like replying in its Discord thread
  claude <repo#n> [--new | --builder | --resume <session id>] [--list] [--print] [--session <rex session>] [--client <rex client>]
                      Open a job in Claude Code in a new Rex tab: your last conversation about it, else isobot's
                      builder session forked, else a new one given the issue and the whole timeline. --list shows them.
                      The Rex app it's run from (--client, else the terminal's) goes to the new tab
  verify <repo#n>...  Re-check open PRs left for you: device checks become e2e tests the runner runs on test devices
  retry <repo#n> [note] Build an issue again (a failed or finished job, or a new one); the note goes to the builder
  inspect [repo#n] [--follow] [--json]
                      Timeline of what isobot did, across jobs or for one, and what it will check next
  grants [repo]       Who may approve, stop, merge, chat and hand off, and each repo's merge rules
  release <repo#n>    Run a merged job's release.onMerge again (one a restart interrupted, or that failed)
  codex-cloud-login   Sign cloud Codex in to your ChatGPT plan: a login of its own, handed to the sandbox
                      Worker, which is from then on its only holder (docs/engines.md)
  cloud-smoke <repo> [--checks] [--codex]
                      One real build in a Cloudflare build sandbox: clone, Claude Code (or Codex), optionally the
                      site's content checks, and the commit back into a throwaway clone. Never pushes
  content <repo> research [--dry-run] | report | ai
                      Run a site's content research now (files an issue; --dry-run prints the brief instead)
                      or its weekly search report
  aso <repo | package> snapshot | report | research [--dry-run]
                      Read an app's ASO Tracker board into today's snapshot, post its weekly rank report,
                      or research a listing proposal now (--dry-run measures it but posts and records nothing)
  aso <repo> pending | approve | reject | apply
                      Show the latest proposal's apply state, approve or dismiss it (like ✅ / 🛑 in Discord),
                      or write an approved one to App Store Connect now (e.g. right after creating a version).
                      A repo's Google Play app is named by its package (e.g. aso md.vox.android research)
  pricing [<repo | package>] [status | snapshot | decide [--dry-run] | revert | pause | resume]
                      The pricing train: each app's prices, bounds and changes (status, the default), read the
                      stores now (snapshot), run a decision now (--dry-run prints it and changes nothing),
                      undo the newest price change (revert), or stop and restart all decisions (pause | resume)
  analytics play [sync | ratings]
                      Read Play Console's bulk reports now (sync), print each Play app's ratings (ratings),
                      or print each Play app's week and the reports' status
  analytics sales [sync [--all]]
                      Print what's stored of Apple's Sales and Trends reports, or read the next batch now
                      (sync), or every report still to read (sync --all, for a first backfill)
  analytics [sync | checkin | <app> [days]]
                      Download new App Store analytics reports now, print the check-in's App Store section,
                      or print an app's daily numbers (default: every app's last 7 days)
  play rollout [run | resume <package>]
                      Print what the Play rollout train would do with each staged production rollout (default),
                      do it now (run), or resume a rollout it halted, accepting the crashes it halted for (resume)
  search-console [run]
                      Print each Search Console entry and whether it's done (default), or reconcile every entry
                      now, like the daily sweep (run): verify sites, add the owner, submit and remove sitemaps
  apple-ads [status | run [--dry-run] | report | pause <campaign id> | enable <campaign id>]
                      Print the mode, the cap and each campaign (default); check the cap and make today's changes
                      now (run; --dry-run prints them and changes nothing); print the weekly report (report); or
                      pause or enable a campaign (enable checks the cap first)
  betas [run]
                      Print each app's newest TestFlight and Google Play testing build and whether it would be
                      posted (default), or read the stores and post new betas in each app's Discord channel now (run)
  overviews [run]
                      Print the message for each app's Discord overview channel (default), or post and edit them now (run)
  reporters [run]
                      Print the releases whose reporters are waiting to hear, and who (default), or take each one
                      as far as it goes now (run): check it's live, post the held updates, send those past the hold
  crashes [sync | checkin]
                      Read Google Play, App Store and TestFlight crashes now and open issues for new ones (sync),
                      or print the check-in's crash section (checkin, the default)
  outcomes [sync | mark <owner/repo#pr> <what went wrong> | resume <owner/repo>]
                      What isobot's merges came to: merges watched, bad merges, repositories whose automatic merges
                      are paused (default); read GitHub now (sync); mark a merged PR bad yourself (mark); end a
                      repository's pause early (resume)
  review-eval [run [max] | cases]
                      The reviewer's last eval score (default), replay the reviewer on the stored cases now (run),
                      or list the cases: bad merges it must block and clean ones it must let through (cases)
  i18n [status | run [owner/repo] | resume owner/repo]
                     The i18n train: what each repo is missing; "run" translates one repo now and opens its PR
  security [sync [owner/repo] | checkin | show <id>]
                      Audit the next repository not audited today, or the one named, now (sync), print the
                      check-in's security section (checkin, the default), or print a finding's private details (show)
  failure-review [sync [owner/repo] | report | forget <lesson id>]
                      Review the next repository whose checks keep failing, or the one named, now, and fix what
                      they share (sync), print the repeated failures and what was done (report, the default; no model
                      call), or take a lesson from the builders (forget)
  site-audit [sync [owner/repo] | checkin]
                      Audit the next site not audited this week, or the one named, now (sync), or print each site's
                      last audit (checkin, the default)
  e2e-nightly [run <owner/repo> | status]
                      Run a repository's nightly e2e suite on main now (run), or print each repository's last night
                      (status, the default)
  parity [sync [owner/repo] | checkin]
                      Compare the iOS and Android apps of the next repository not audited this week, or the one
                      named, now, and file the drifts (sync), or print each app's last audit (checkin, the default)
  growth [review <owner/repo> [--dry-run] | track | live <owner/repo> <issue> <YYYY-MM-DD>]
                      Print every app's downloads × value per download and its bets (the default); review an app now
                      (--dry-run prints the review and files nothing); move bets along now (track); or record the day
                      a bet went live when it shipped by hand (live)
  experiments [sync [owner/repo] | checkin]
                      Read the next app's experiment report now and act on it (sync), or print each app's last
                      look (checkin, the default)
  job-review [sync [owner/repo] | checkin]
                      Review the job board queue now (sync; the first board, or the one named), or print each
                      board's last review (checkin, the default)`;

/** Saves what's changed in `runner managed` as a pull request to this repository (managedEdit.ts). */
function managedEditor(rt: Runtime): ManagedEditor | undefined {
  const remote = spawnSync("git", ["remote", "get-url", "origin"], { cwd: LIVE_ROOT, encoding: "utf8" }).stdout ?? "";
  const self = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s*$/.exec(remote)?.[1];
  const { fileAt, treePaths, commitFiles } = rt.github;
  if (!self || !fileAt || !treePaths || !commitFiles) return undefined;
  const github = rt.github as Parameters<typeof saveEdits>[0]["github"];
  const gh = async (args: string[]) => {
    const r = await run("gh", args, { cwd: LIVE_ROOT, timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 300) || "gh failed");
    return r.stdout;
  };
  const deps = { github, self, gh };
  return {
    lookUp: async repo => {
      const facts = await scanRepo(rt, repo);
      return { found: foundLine(facts), checks: facts.checks, fill: appFill(facts, loadConfig()), problems: facts.problems };
    },
    test: (repo, commands) => testCommands(rt, repo, commands),
    pending: () => openEdit(deps),
    follow: saved => followEdit(deps, saved),
    setups: () => openSetups(deps),
    save: async edits => {
      const setups = edits.filter((e): e is SetupEdit => e.kind === "setup");
      const changes = edits.filter(e => e.kind !== "setup");
      const saved = changes.length ? await saveEdits(deps, changes) : undefined;
      const text: string[] = saved ? [`opened ${saved.url}; it merges when CI passes${saved.warning ? `, but ${saved.warning}` : ""}`] : [];
      const failed: string[] = [];
      for (const e of changes) {
        if (e.kind !== "add") continue;
        const [owner, repo] = e.repo.split("/");
        await github.ensureLabels(owner, repo, rt.config.labels).catch(() => failed.push(e.repo));
      }
      if (failed.length) text.push(`couldn't create isobot's labels in ${failed.join(", ")} (runner setup does it)`);
      // The config change is already open, so a setup that can't be filed must not lose it.
      let unsaved: ManagedEdit[] = [];
      if (setups.length) {
        const r = await fileSetups(deps, setups, rt.config.labels.ready).catch((e: Error) => ({ filed: [], failed: setups, error: e.message }));
        unsaved = r.failed;
        if (r.filed.length) text.push(`isobot is setting up ${r.filed.length}: ${r.filed.map(f => f.url).join(" ")}`);
        if (r.failed.length) text.push(`${r.failed.length} not filed, still staged: ${r.error}`);
      }
      return { saved, unsaved, text: text.join("; ") };
    },
  };
}

/** ANDROID_HOME for checks when this Mac has the SDK in its usual place and nothing names another. */
function androidHome(): Record<string, string> {
  const sdk = path.join(homedir(), "Library", "Android", "sdk");
  return process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || !existsSync(sdk) ? {} : { ANDROID_HOME: sdk };
}

/** Runs each command on the repository's default branch in the checks' sandbox, going on after one that fails. */
async function testCommands(rt: Runtime, name: string, commands: string[]): Promise<{ command: string; ok: boolean; output: string }[]> {
  const [owner, short] = name.split("/");
  const repo = rt.repoFor(owner, short);
  const work = await repo.checkoutAt(await repo.sync(await rt.github.defaultBranch(owner, short)), `try__${Date.now()}_${process.pid}`);
  // Started from a terminal, asset catalog builds in ~/Library/Application Support fail now and then with "Operation not
  // permitted", sandboxed or not (measured 2027-01-01). The same builds work in the caches folder.
  const caches = path.join(homedir(), "Library", "Caches", "isobot-try");
  mkdirSync(caches, { recursive: true });
  const dir = path.join(caches, path.basename(work));
  const out: { command: string; ok: boolean; output: string }[] = [];
  try {
    renameSync(work, dir);
    for (const command of commands) out.push(...(await rt.checks(dir, [command], { sandbox: true })).results);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await repo.removeWorkspace(path.basename(work)).catch(() => undefined);
  }
  return out;
}

const appleApps = async (env: Environment) => ascApps(await storeList(env, "asc", { ASC_READ_ONLY: "1" }));
const googleApps = async (env: Environment) => playApps(await storeList(env, "gplay"));

async function storeList(env: Environment, command: string, extra: Record<string, string> = {}): Promise<unknown> {
  const r = await run(command, ["apps", "list", "--paginate", "--output", "json"], { cwd: env.home, env: workerEnv(extra), timeoutMs: 120_000, maxBytes: 8 * 1024 * 1024 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 200) || `${command} failed`);
  return JSON.parse(r.stdout) as unknown;
}

async function storeLists(env: Environment): Promise<StoreLists> {
  const [apple, google] = await Promise.all([appleApps(env), googleApps(env)]);
  return { apple, google };
}

const rescanLine = (r: RescanResult) => `${r.scanned.length} scanned, ${r.failed.length} failed${r.added.length ? `; new to add: ${r.added.map(a => `${a.repo} ${a.area} (${a.why})`).join(", ")}` : "; nothing new to add"}`;

/** Reads a repository and the store accounts' app lists (appScan.ts), or takes lists already read. */
async function scanRepo(rt: Pick<Runtime, "github" | "store" | "env"> & { config?: RunnerConfig }, name: string, lists?: StoreLists): Promise<AppFacts> {
  const { fileAt, treePaths } = rt.github;
  if (!fileAt || !treePaths) throw new Error("this GitHub client can't read files");
  return scanApp({
    github: rt.github as Parameters<typeof scanApp>[0]["github"], config: lists && rt.config ? rt.config : loadConfig(),
    discord: JSON.parse(rt.store.cursor(LAYOUT_KEY) || "null") as DiscordLayout | null,
    appStore: async () => lists?.apple ?? appleApps(rt.env),
    play: async () => lists?.google ?? googleApps(rt.env),
  }, name);
}

/** `managed scan`. */
async function scanCommand(rt: Runtime, args: string[]): Promise<void> {
  const facts = await scanRepo(rt, args.find(a => !a.startsWith("--")) ?? "");
  const config = loadConfig();
  const json = args.includes("--json");
  const fill = appFill(facts, config);
  if (!json) console.log(`${scanText(facts, config)}\n\nAdding it would set up\n  ${fill ? describeEdit(fill) : "nothing new"}`);
  const tested = args.includes("--test") ? await testCommands(rt, facts.repo, facts.checks) : undefined;
  if (json) return console.log(JSON.stringify({ ...facts, fill, ...(tested ? { tested } : {}) }, null, 2));
  for (const r of tested ?? []) console.log(`${r.ok ? "✅" : "❌"} ${r.command}${r.ok ? "" : `\n${r.output}`}`);
}

/** Opens a link from a terminal view: in Rex, on the device whose app shows the tab; elsewhere, on this Mac. */
function openLink(url: string): void {
  const viaRex = process.env.REX_BLOCK ? spawnSync("rex", ["open", url], { timeout: 15_000 }).status === 0 : false;
  if (!viaRex) spawnSync("/usr/bin/open", [url], { timeout: 15_000 });
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "help";
  if (command === "help" || command === "--help") return console.log(HELP);
  // A new disk (a container's) gets its store back from the watchdog before anything opens it (storeMirror.ts).
  if (command === "run") {
    loadEnvFiles();
    await restoreStoreOnStart(loadEnvironment());
  }
  const rt = runtime();
  switch (command) {
    case "run":
      return loop(rt);
    case "once": {
      acquireLock(rt.env);
      await rt.pipeline.recover();
      const claimed = await rt.pipeline.discover();
      console.log(`[once] claimed ${claimed.length} issue(s)`);
      await rt.priorities.prepare(rt.store.runnable()).catch(error => console.warn(`[priority] ${(error as Error).message}`));
      await Promise.all(rt.pipeline.startQueued());
      await rt.pipeline.followUp();
      await rt.pipeline.settled();
      await rt.pipeline.cleanUp();
      return;
    }
    case "triage": {
      acquireLock(rt.env);
      const report = await triage(rt);
      await rt.decisions?.settled();
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case "budget": {
      if (process.argv.slice(3).includes("--refresh")) await rt.budget.refresh(true);
      for (const line of budgetReport(rt.budget.plan(), rt.budget.settings)) console.log(line);
      return;
    }
    case "decisions": {
      const args = process.argv.slice(3);
      const at = args.indexOf("--days");
      const days = at === -1 ? null : Number(args[at + 1]);
      if (days !== null && !(days > 0 && days <= 3650)) { console.error("Usage: decisions [--days n] [--json]"); process.exitCode = 2; return; }
      const report = decisionReport(rt.store, {
        sinceIso: days ? new Date(Date.now() - days * 86_400_000).toISOString() : "",
        retriesOf: id => ledger(rt.store, id).count,
      });
      if (!rt.decisions) console.error("ℹ️  OPENROUTER_API_KEY isn't set in runner.env, so nothing asks Jev; this is what was stored before.\n");
      console.log(args.includes("--json") ? JSON.stringify(report, null, 1) : formatDecisionReport(report));
      return;
    }
    case "status": {
      const beat = await shownHeartbeat(readHeartbeat(rt.env.home), rt.config.pollSeconds * 3000, watchdogStatus(rt.env.heartbeatUrl));
      const age = heartbeatAge(beat);
      console.log(age === null ? "runner: no heartbeat (not running?)"
        : `runner: ${age < rt.config.pollSeconds * 3000 ? "alive" : "STALE"} (heartbeat ${Math.round(age / 1000)}s ago${beat!.runner ? ` from ${beat!.runner}` : ""})` +
          `${beat!.activeJobs.length ? `, building ${beat!.activeJobs.join(", ")}` : ""}${beat!.queued ? `, ${beat!.queued} queued` : ""}` +
          `${beat!.manuallyPaused ? ", PAUSED" : ""}${rt.store.pausedUntil() ? `, usage-limit pause until ${rt.store.pausedUntil()}` : ""}`);
      console.log(describePlan(rt.budget.plan()));
      // Every runner's jobs (history.ts); another Mac's are marked @runner.
      for (const job of rt.store.history(30)) {
        console.log(`${job.updatedAt.slice(0, 16)}  ${job.state.padEnd(13)} ${job.id}${job.runner ? ` @${job.runner}` : ""}  ${job.title}${job.prNumber ? `  PR #${job.prNumber}` : ""}${job.notBefore && job.state === "queued" ? `  (retry after ${job.notBefore.slice(11, 16)})` : ""}${job.lastError ? `\n      ↳ ${job.lastError.split("\n")[0].slice(0, 160)}` : ""}${autoRetryLine(rt.store, job) ? `\n      ↻ ${autoRetryLine(rt.store, job)}` : ""}${pursuitLine(rt.store, job) ? `\n      ↻ ${pursuitLine(rt.store, job)}` : ""}`);
      }
      const pending = followUpLines(rt.store.followUps());
      if (pending.length) console.log(`\nFollow-ups:\n${pending.map(line => `  ${line}`).join("\n")}`);
      return;
    }
    case "stores": {
      const args = process.argv.slice(3);
      const read = () => storesSnapshot(buildMetrics(rt.config, rt.store));
      if (args.includes("--json")) return console.log(JSON.stringify(read(), null, 2));
      const watch = args.indexOf("--watch");
      if (watch === -1) {
        const snap = read();
        const color = Boolean(process.stdout.isTTY);
        return console.log([header(snap, { period: 30, color }), "", ...storesLines(snap, { width: process.stdout.columns ?? 120, period: 30, color }).lines].join("\n"));
      }
      const seconds = Number(args[watch + 1] ?? 300);
      if (!(seconds >= 5 && seconds <= 3600)) throw new Error("Usage: stores --watch [seconds, 5-3600]");
      const board = `${(rt.env.board?.url ?? "https://bot.isolated.tech").replace(/\/+$/, "")}/?view=growth`;
      return runStoresTui({ read, seconds, open: async () => openLink(board) });
    }
    case "managed": {
      const args = process.argv.slice(3);
      if (args[0] === "scan") return scanCommand(rt, args.slice(1));
      if (args[0] === "rescan") {
        if (!rt.appRescan.enabled()) throw new Error("the app scan is off: add \"appScan\": {} to the runner config");
        const r = (await rt.appRescan.tick(true, args[1]))!;
        console.log(rescanLine(r));
        for (const f of r.failed) console.log(`❌ ${f.repo}: ${f.error}`);
        return;
      }
      // Read afresh, so a saved change shows once this checkout has it.
      const read = () => managedSnapshot(loadConfig(), rt.store);
      if (args.includes("--json")) return console.log(JSON.stringify(read(), null, 2));
      const watch = args.indexOf("--watch");
      if (watch === -1) return console.log(managedText(read(), { width: process.stdout.columns ?? 160, color: Boolean(process.stdout.isTTY) }));
      const seconds = Number(args[watch + 1] ?? 30);
      if (!(seconds >= 5 && seconds <= 3600)) throw new Error("Usage: managed --watch [seconds, 5-3600]");
      return runManagedTui({ read, seconds, open: openLink, edit: managedEditor(rt), board: `${(rt.env.board?.url ?? "https://bot.isolated.tech").replace(/\/+$/, "")}/` });
    }
    case "queue": {
      const args = process.argv.slice(3);
      const origins = OriginCache.in(rt.env.home, rt.config.labels.hotfix);
      const lookup = (job: { owner: string; repo: string; number: number }) => rt.github.issue(job.owner, job.repo, job.number);
      // What waits on the owner (the board's "Needs you" and "PRs need you"), from the board's repositories.
      const needs = NeedsCache.in(rt.env.home, {
        repos: () => Object.keys(rt.config.repos).filter(name => policyFor(rt.config, name).autonomy !== "off"),
        read: (owner, repo) => rt.github.boardItems(owner, repo, null), sweep: () => latestSweep(rt.store),
      });
      // A Mac whose own runner is off (the MacBook) shows the leader's heartbeat from the watchdog, read at most every 20 s.
      const watchdog = watchdogStatus(rt.env.heartbeatUrl);
      let remote: { at: number; status: Promise<Awaited<ReturnType<NonNullable<typeof watchdog>>>> } | null = null;
      const cachedWatchdog = watchdog && (() => {
        if (!remote || Date.now() - remote.at > 20_000) remote = { at: Date.now(), status: watchdog() };
        return remote.status;
      });
      const shown = () => {
        const failedSince = new Date(Date.now() - FAILED_WINDOW_MS).toISOString();
        return rt.store.historyInState("building", "queued", "blocked", "awaiting_ci", "pr_open", "awaiting_ship", "failed")
          .filter(job => job.state !== "failed" || job.updatedAt >= failedSince);
      };
      const snapshot = async (): Promise<QueueSnapshot> => {
        const now = new Date();
        const jobs = shown();
        // Each issue's origin, open date and rule-based severity are read from GitHub once, then kept (origin.ts).
        origins.load();
        await origins.fill(jobs, lookup);
        origins.save();
        return queueSnapshot({
          now, heartbeat: await shownHeartbeat(readHeartbeat(rt.env.home), rt.config.pollSeconds * 3000, cachedWatchdog, now.getTime()), aliveMs: rt.config.pollSeconds * 3000,
          paused: existsSync(pausedFile(rt.env)), pausedUntil: rt.store.pausedUntil(), jobs,
          followUps: rt.store.followUps(), retryLine: job => autoRetryLine(rt.store, job), pursuitLine: job => job.kind === "issue" && canMergeAlone(rt.config, job) ? pursuitLine(rt.store, job) : null, facts: id => origins.facts(id), needs: needs.latest(),
          budget: (({ mode, why, open }) => ({ mode, why, open }))(rt.budget.plan()),
        });
      };
      if (args.includes("--json")) return console.log(JSON.stringify(await snapshot(), null, 2));
      const watch = args.indexOf("--watch");
      if (watch === -1) await needs.refresh();
      if (watch === -1) return console.log(formatQueue(await snapshot(), { width: process.stdout.columns, color: process.stdout.isTTY }));
      const seconds = Number(args[watch + 1] ?? 5);
      if (!(seconds >= 1 && seconds <= 600)) throw new Error("Usage: queue --watch [seconds, 1-600]");
      // The open tab rates what no rule could (severity.ts), two small model calls at a time, in the background; the
      // palette and --json only read what's kept. One pass at a time; each rating shows on the next refresh.
      let rating = false;
      const rateInBackground = () => {
        if (rating || args.includes("--no-rate")) return;
        rating = true;
        // The owner's open tab asked for these ratings: their own use, never held (budget.ts).
        void withUsage({ duty: "board", severity: "owner" }, () => origins.rate(shown(), lookup, severityRater(rt.decisions, input => rt.builder.rateSeverity(input)))).catch(() => 0).finally(() => { rating = false; });
      };
      // Each expanded job's issue description, read once per run.
      const issues = new Map<string, string[] | "loading" | { error: string }>();
      // File requests from cloud builders (owner grants, docs/owner-helper.md): answered here, in the owner's account.
      const owner = ownerGrantsFromEnv();
      // Session files are looked up at most every few seconds per job: details are drawn on every key.
      const sessionCache = new Map<string, { at: number; info: SessionInfo | null }>();
      const cachedSession = (id: string) => {
        const hit = sessionCache.get(id);
        if (hit && Date.now() - hit.at < 5000) return hit.info;
        const info = sessionInfo(id, claudeProjects());
        sessionCache.set(id, { at: Date.now(), info });
        return info;
      };
      return runQueueTui({
        onClaude: (job, conversation, focus) => {
          const [owner, repo] = job.repo.split("/");
          return openJobInClaude(rt, { owner, repo, number: job.number }, { which: conversation, ref: focus });
        },
        ...(owner ? { requests: { read: () => owner.open(), approve: id => owner.approve(id), deny: id => owner.deny(id) } } : {}),
        snapshot: async () => {
          // Beside the draw: a new read shows on the next refresh.
          void needs.refresh().catch(() => null);
          const snap = await snapshot();
          rateInBackground();
          return snap;
        },
        seconds,
        onExpand: (job, redraw) => {
          // Read once; a read that failed is tried again the next time the job is opened.
          const known = issues.get(job.id);
          if (known === "loading" || Array.isArray(known)) return;
          issues.set(job.id, "loading");
          const [owner, name] = job.repo.split("/");
          rt.github.issue(owner, name, job.number)
            .then(issue => issues.set(job.id, issueSummary(issue.body)))
            .catch(error => issues.set(job.id, { error: (error as Error).message.split("\n")[0] }))
            .finally(redraw);
        },
        details: (job, all) => {
          const local = rt.store.historyJob(job.id);
          const events = rt.store.historyEventRecords(job.id);
          return jobDetails(job, {
            now: new Date(),
            events: (all ? events : events.slice(0, 6)).map(e => ({ at: e.at, text: describeEvent(e.kind, e.detail, null), runner: e.runner, ref: eventRef(e) })),
            totalEvents: events.length,
            showingAll: all && events.length > 6,
            followUps: followUpLines(rt.store.followUps(job.id)).map(line => line.replace(/^\S+\s+/, "")),
            issue: issues.get(job.id) ?? "loading",
            lastError: local?.lastError ?? null,
            attempts: local?.attempts ?? 0,
            conversations: jobConversations(rt, job.id, cachedSession),
          });
        },
        inspect: (job, ref, width) => eventInspector(job, rt.store.historyEventRecords(job.id), ref, {
          now: new Date(), width,
        }),
      });
    }
    case "job": {
      const [kind, target] = process.argv.slice(3);
      const ref = target && resolveIssue(rt.config, target);
      if (!(BOARD_ACTIONS as readonly string[]).includes(kind) || !ref) {
        console.error(`Usage: job <${BOARD_ACTIONS.join(" | ")}> <owner/repo#n | repo#n>`);
        process.exitCode = 2;
        return;
      }
      const result = await runBoardAction(
        { id: randomUUID(), kind: kind as BoardActionKind, repo: `${ref.owner}/${ref.repo}`, number: ref.number, by: "", via: "the terminal" },
        {
          labels: rt.config.labels, repos: () => configuredRepos(rt.config).map(r => `${r.owner}/${r.repo}`), github: rt.github,
          event: (jobId, text) => rt.store.event(jobId, "board_action", text),
        });
      console.log(result.text);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "shared": {
      if (!rt.env.heartbeatUrl) throw new Error("needs ISOBOT_HEARTBEAT_URL: the shared state lives in the watchdog");
      const coordinator = httpCoordinator(rt.env.heartbeatUrl);
      if (process.argv[3] === "seed") {
        const rows = await Leadership.seed(coordinator, rt.store, rt.env.runnerId);
        return console.log(`seeded the shared copy with ${rows} row(s) from ${rt.env.runnerId}`);
      }
      const status = await coordinator.status();
      const leases = status.leases ?? { main: status.lease };
      for (const lane of ["main", "cloud"] as const) {
        const held = leases[lane] && leases[lane]!.until > Date.now() ? leases[lane]! : null;
        console.log(`${lane} lane: ${held ? `${held.holder} (epoch ${held.epoch}${held.yieldTo ? `, handing over to ${held.yieldTo}` : ""})` : "no leader"}`
          + ` — ${laneDuties(rt.config.cloudDuties, lane)}`);
      }
      console.log(`shared state: version ${status.version}${status.version === 0 ? " (empty: run `shared seed` on the Mac that has been primary)" : ""}`);
      for (const [id, seen] of Object.entries(status.runners)) {
        console.log(`  ${id.padEnd(12)} last seen ${Math.round((Date.now() - seen.at) / 1000)}s ago${seen.preferred ? ", preferred" : ""}${seen.lanes?.length ? `, leads ${seen.lanes.join(" + ")}` : seen.leading ? ", leading" : ""}`);
      }
      return;
    }
    case "store-mirror":
      process.exitCode = await storeMirrorCommand(process.argv[3], rt.store, rt.env);
      return;
    case "setup":
      for (const { owner, repo } of configuredRepos(rt.config)) {
        await rt.github.ensureLabels(owner, repo, rt.config.labels);
        console.log(`labels ready in ${owner}/${repo}`);
      }
      return;
    case "doctor":
      if (!await doctor(rt)) process.exitCode = 1;
      return;
    case "pause":
      writeFileSync(pausedFile(rt.env), new Date().toISOString());
      return console.log("paused: no new work will start");
    case "drain": {
      // Before switching a Mac off: pause, then wait for running builds to finish. Exit 3 if some are still running.
      const minutes = Number(process.argv[3] ?? 15);
      if (!(minutes >= 0 && minutes <= 240)) throw new Error("Usage: drain [minutes, 0-240]");
      writeFileSync(pausedFile(rt.env), new Date().toISOString());
      const deadline = Date.now() + minutes * 60_000;
      for (;;) {
        const beat = readHeartbeat(rt.env.home);
        const age = heartbeatAge(beat);
        const active = age !== null && age < rt.config.pollSeconds * 3000 ? beat!.activeJobs : [];
        if (!active.length) return console.log("drained: paused, nothing building");
        if (Date.now() >= deadline) {
          console.log(`still building after ${minutes} min: ${active.join(", ")}`);
          process.exitCode = 3;
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 15_000));
      }
    }
    case "handback": {
      // With the runner stopped: give up this Mac's claims now, so another runner takes them over on its next pass.
      acquireLock(rt.env);
      const given = await rt.pipeline.handBack();
      return console.log(given.length ? `handed back ${given.join(", ")}` : "no claims to hand back");
    }
    case "resume":
      rmSync(pausedFile(rt.env), { force: true });
      return console.log("resumed");
    case "checks": {
      // Runs a repo's configured checks on its default branch, in the same sandbox builds use.
      const ref = process.argv[3] && resolveIssue(rt.config, `${process.argv[3]}#1`);
      if (!ref) {
        console.error("Usage: checks <owner/repo | repo>");
        process.exitCode = 2;
        return;
      }
      const policy = policyFor(rt.config, `${ref.owner}/${ref.repo}`);
      if (policy.checks.length === 0) return console.log(`${ref.owner}/${ref.repo} has no checks configured`);
      const repo = rt.repoFor(ref.owner, ref.repo);
      const sha = await repo.sync(await rt.github.defaultBranch(ref.owner, ref.repo));
      const dir = await repo.checkoutAt(sha, `checks__${Date.now()}`);
      const started = Date.now();
      let lease: Awaited<ReturnType<LocalDevices["lease"]>> | null = null;
      try {
        if (hasDevices(policy.devices)) {
          console.log("Booting test devices…");
          lease = await rt.devices.lease(`checks-${Date.now()}`, policy.devices, { onEvent: message => console.log(`[devices] ${message}`) });
          await lease.ensure(PLATFORMS);
          console.log(lease.describe());
        }
        const report = await rt.checks(dir, policy.checks, { sandbox: true, env: lease?.env });
        for (const r of report.results) console.log(`${r.ok ? "✅" : "❌"} ${r.command}${r.ok ? "" : `\n${r.output}`}`);
        console.log(`${report.passed ? "PASS" : "FAIL"} in ${Math.round((Date.now() - started) / 1000)}s at ${sha.slice(0, 8)}`);
        if (!report.passed) process.exitCode = 1;
      } finally {
        await lease?.release();
        await repo.removeWorkspace(path.basename(dir)).catch(() => undefined);
      }
      return;
    }
    case "say": {
      const [target, ...words] = process.argv.slice(3);
      const ref = target && resolveIssue(rt.config, target);
      const text = words.join(" ").trim();
      if (!ref || !text) {
        console.error("Usage: say <owner/repo#n | repo#n> <text>");
        process.exitCode = 2;
        return;
      }
      const url = await rt.github.note(ref.owner, ref.repo, ref.number, `${text}\n\n${TERMINAL_MARKER}`);
      const job = rt.store.get(Store.jobId(ref.owner, ref.repo, ref.number));
      console.log(`noted on ${url}${job ? ` (job is ${job.state.replace("_", " ")}; the runner picks it up on its next pass)` : " (no isobot job for this issue yet)"}`);
      return;
    }
    case "verify": {
      // A PR left for the owner before device rounds existed: a note queues a revision, whose review lists device
      // checks that then go back to the builder as e2e tests (deviceChecks.ts).
      const targets = process.argv.slice(3);
      const refs = targets.map(t => resolveIssue(rt.config, t));
      if (!refs.length || refs.some(r => !r)) {
        console.error("Usage: verify <owner/repo#n | repo#n>...");
        process.exitCode = 2;
        return;
      }
      for (const ref of refs) {
        const job = rt.store.get(Store.jobId(ref!.owner, ref!.repo, ref!.number));
        if (!job || !job.prNumber || !["pr_open", "awaiting_ci"].includes(job.state)) {
          console.error(`${ref!.owner}/${ref!.repo}#${ref!.number}: no open isobot PR to verify (job is ${job?.state ?? "missing"})`);
          process.exitCode = 1;
          continue;
        }
        const url = await rt.github.note(ref!.owner, ref!.repo, ref!.number, `${VERIFY_NOTE}\n\n${TERMINAL_MARKER}`);
        console.log(`noted on ${url}; the runner revises PR #${job.prNumber} on its next pass`);
      }
      return;
    }
    case "retry": {
      const [target, ...words] = process.argv.slice(3);
      const ref = target && resolveIssue(rt.config, target);
      if (!ref) {
        console.error("Usage: retry <owner/repo#n | repo#n> [note for the builder]");
        process.exitCode = 2;
        return;
      }
      const result = await rt.pipeline.rebuild(ref.owner, ref.repo, ref.number);
      if (result.ok && words.join(" ").trim()) {
        await rt.github.note(ref.owner, ref.repo, ref.number, `${words.join(" ").trim()}\n\n${TERMINAL_MARKER}`);
      }
      console.log(result.message);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "claude": {
      const args = process.argv.slice(3);
      const valued = ["--session", "--client", "--resume"];
      const target = args.find((a, i) => !a.startsWith("--") && !valued.includes(args[i - 1]));
      const ref = target ? resolveIssue(rt.config, target) : null;
      if (!ref) {
        console.error("Usage: claude <owner/repo#n | repo#n> [--new | --builder | --resume <session id>] [--list] [--print] [--session <rex session>] [--client <rex client>]");
        process.exitCode = 2;
        return;
      }
      const jobId = Store.jobId(ref.owner, ref.repo, ref.number);
      const value = (flag: string) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
      if (args.includes("--list")) {
        for (const c of jobConversations(rt, jobId)) console.log(`${c.key.padEnd(36)}  ${c.text}`);
        return;
      }
      const which = args.includes("--new") ? "new" : args.includes("--builder") ? "builder" : value("--resume") ?? "best";
      console.log(await openJobInClaude(rt, ref, { which, print: args.includes("--print"), session: value("--session"), client: value("--client") }));
      return;
    }
    case "inspect": {
      const args = process.argv.slice(3);
      const target = args.find(a => !a.startsWith("--"));
      const ref = target ? resolveIssue(rt.config, target) : null;
      if (target && !ref) {
        console.error("Usage: inspect [owner/repo#n | repo#n] [--follow] [--json]");
        process.exitCode = 2;
        return;
      }
      await inspect(rt.store, {
        jobId: ref ? Store.jobId(ref.owner, ref.repo, ref.number) : undefined,
        follow: args.includes("--follow") || args.includes("-f"), json: args.includes("--json"),
      });
      return;
    }
    case "grants": {
      const target = process.argv[3];
      const ref = target ? resolveIssue(rt.config, `${target}#1`) : null;
      const chatEnv = process.env.ISOBOT_CHAT_USERS ? "ISOBOT_CHAT_USERS" : process.env.ISOBOT_ALLOWED_USERS ? "ISOBOT_ALLOWED_USERS" : null;
      const ids = (process.env.ISOBOT_CHAT_USERS || process.env.ISOBOT_ALLOWED_USERS || "").split(",").map(s => s.trim()).filter(Boolean);
      console.log(explainGrants({
        config: rt.config, viewer: await rt.github.identities(), runnerId: rt.env.runnerId,
        chatUsers: { ids, source: chatEnv ?? "The Discord bot's owner (ISOBOT_CHAT_USERS and ISOBOT_ALLOWED_USERS are unset)" },
        repo: ref ? `${ref.owner}/${ref.repo}` : target,
      }));
      return;
    }
    case "ci": {
      // What a builder would be told about a PR's failing CI, or an Actions run's (ciErrors.ts). Changes nothing.
      const target = process.argv[3] ?? "";
      const run = /github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)/.exec(target);
      const ref = run ? null : resolveIssue(rt.config, target);
      if (!run && !ref) {
        console.error("Usage: ci <repo#pr | Actions run URL>");
        process.exitCode = 2;
        return;
      }
      const found = run ? await rt.github.runFailures(run[1], run[2], Number(run[3]))
        : await rt.github.ciFailures(ref!.owner, ref!.repo, (await rt.github.pull(ref!.owner, ref!.repo, ref!.number)).headSha);
      if (!found) return console.log("That run came from a fork: isobot doesn't show its logs to a builder.");
      const evidence = ciEvidence([{ title: `Commit ${found.sha.slice(0, 12)}`, failures: found.failures }], false);
      console.log(evidence?.text ?? "No failing CI jobs.");
      if (found.pending) console.log(`\n${found.pending} checks still running.`);
      if (infraOnly(found.failures)) console.log("\nOnly the CI machine failed: isobot would run these jobs again.");
      return;
    }
    case "release": {
      const ref = process.argv[3] && resolveIssue(rt.config, process.argv[3]);
      if (!ref) {
        console.error("Usage: release <owner/repo#n | repo#n>");
        process.exitCode = 2;
        return;
      }
      // Only recorded here: the running runner does the release, so it never runs twice at once.
      const result = await rt.pipeline.requestRelease(ref.owner, ref.repo, ref.number);
      console.log(result.message);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "codex-cloud-login": {
      process.exitCode = await codexCloudLogin(rt) ? 0 : 1;
      return;
    }
    case "cloud-smoke": {
      const [target, ...flags] = process.argv.slice(3);
      const ref = target && resolveIssue(rt.config, `${target}#1`);
      if (!ref || !rt.env.sandbox) {
        console.error(ref ? "Set ISOBOT_SANDBOX_URL and ISOBOT_SANDBOX_TOKEN first" : "Usage: cloud-smoke <owner/repo | repo> [--checks] [--codex]");
        process.exitCode = 2;
        return;
      }
      process.exitCode = await cloudSmoke(rt, ref.owner, ref.repo, flags.includes("--checks"), flags.includes("--codex") ? "codex" : "claude") ? 0 : 1;
      return;
    }
    case "content": {
      const [target, what, flag] = process.argv.slice(3);
      const site = contentRepos(rt.config).find(s => target && [s.repo, `${s.owner}/${s.repo}`, s.content.site].some(n => n.toLowerCase() === target.toLowerCase()));
      if (!site || !["research", "report", "ai"].includes(what)) {
        console.error(`Usage: content <${contentRepos(rt.config).map(s => s.repo).join(" | ") || "repo"}> research [--dry-run] | report | ai`);
        process.exitCode = 2;
        return;
      }
      if (what === "report") console.log(await rt.content.report(site, true) ?? "(no report)");
      else if (what === "ai") console.log(JSON.stringify(await rt.content.aiVisibility(site, true), null, 2));
      else console.log(JSON.stringify(await rt.content.maybeResearch(site, true, flag === "--dry-run"), null, 2));
      return;
    }
    case "prs": {
      // `prs`: the last sweep. `prs preview`: sweep now and change nothing. `prs sweep`: sweep now (closes replaced releases).
      const what = process.argv[3] ?? "last";
      if (what === "preview" || what === "sweep") {
        console.log(formatSweep(await rt.prSweep.sweep(new Date(), what === "preview")));
        return;
      }
      const last = rt.prSweep.latest();
      console.log(last ? formatSweep(last) : "No sweep yet: run `prs preview` to see one without changing anything, or `prs sweep`.");
      return;
    }
    case "artifacts": {
      // `artifacts sync`: list claude.ai artifacts and push them to the board now.
      if (!rt.artifacts.enabled()) {
        console.error("The artifact sync is off: add an \"artifacts\" block to the runner config and set ISOBOT_BOARD_URL/TOKEN.");
        process.exitCode = 2;
        return;
      }
      if (process.argv[3] !== "sync") { console.error("Usage: artifacts sync"); process.exitCode = 2; return; }
      console.log(JSON.stringify(await rt.artifacts.tick(new Date(), true)));
      return;
    }
    case "crashes": {
      const what = process.argv[3] ?? "checkin";
      if (!rt.crashes.enabled()) {
        console.error("The crash audit is off: add \"crashes\": {} (and appStore.apps or a Play app's aso.play) to the runner config.");
        process.exitCode = 2;
        return;
      }
      if (what === "sync") {
        const { filed } = await rt.crashes.tick(true);
        console.log(filed.length ? `Opened:\n${filed.join("\n")}` : "No new issues opened.");
      }
      const { lines, flags } = rt.crashes.checkIn();
      console.log([...flags, ...lines].join("\n") || "(no crashes recorded: run `crashes sync`)");
      return;
    }
    case "outcomes": {
      const [what = "status", target, ...rest] = process.argv.slice(3);
      if (what === "sync") {
        const { watched, bad } = await rt.outcomes.tick(true);
        console.log(`Watched ${watched} merges; ${bad.length ? `bad: ${bad.map(b => `${b.owner}/${b.repo}#${b.pr} (${b.evidence})`).join(", ")}` : "none went bad."}`);
      } else if (what === "mark" || what === "resume") {
        const m = /^([\w.-]+)\/([\w.-]+)(?:#(\d+))?$/.exec(target ?? "");
        if (!m || (what === "mark" && !m[3])) { console.error(`usage: outcomes ${what === "mark" ? "mark <owner/repo#pr> <what went wrong>" : "resume <owner/repo>"}`); process.exitCode = 2; return; }
        if (what === "mark") {
          const bad = await rt.outcomes.mark(m[1], m[2], Number(m[3]), rest.join(" "));
          console.log(`Recorded ${m[1]}/${m[2]}#${bad.pr} as bad (${bad.evidence}).`);
        } else {
          console.log(rt.outcomes.resume(m[1], m[2]) ? `Automatic merges in ${m[1]}/${m[2]} resume.` : `${m[1]}/${m[2]} wasn't paused.`);
        }
        return;
      }
      console.log(JSON.stringify(rt.outcomes.status(), null, 1));
      return;
    }
    case "review-eval": {
      const [what = "status", arg] = process.argv.slice(3);
      if (what === "cases") {
        for (const c of rt.reviewEval.cases()) console.log(`${c.expect === "block" ? "🚫" : "✅"} ${c.id} ${c.title}: ${c.why}`);
        return;
      }
      if (what === "run") {
        const run = await rt.reviewEval.run({ max: arg ? Number(arg) : undefined, quiet: true });
        if (!run) { console.error("An eval is already running."); process.exitCode = 1; return; }
        console.log(JSON.stringify(run, null, 1));
        return;
      }
      console.log(JSON.stringify({ last: rt.reviewEval.last(), cases: rt.reviewEval.cases().length }, null, 1));
      return;
    }
    case "train-checks": {
      // Runs a repo's train checks the way the trains do (a Mac through the relay for checksOn "mac"), and times them.
      const ref = process.argv[3] && resolveIssue(rt.config, `${process.argv[3]}#1`);
      if (!ref) { console.error("Usage: train-checks <owner/repo | repo> [pr]"); process.exitCode = 2; return; }
      const pr = process.argv[4] ? await rt.github.pullDetails(ref.owner, ref.repo, Number(process.argv[4])) : null;
      const branch = pr?.headRef ?? await rt.github.defaultBranch(ref.owner, ref.repo);
      const sha = pr?.headSha ?? await rt.repoFor(ref.owner, ref.repo).sync(branch);
      console.log(`[train-checks] ${new Date().toISOString()} start ${ref.owner}/${ref.repo} at ${sha.slice(0, 12)} (${branch})`);
      const result = await rt.trainGate.runNow(ref.owner, ref.repo, { sha, branch });
      if (!result) return console.log(`${ref.owner}/${ref.repo} has no trainChecks configured`);
      for (const r of result.report.results) console.log(`${r.ok ? "✅" : "❌"} ${r.command}${r.ok ? "" : `\n${r.output}`}`);
      console.log(`[train-checks] ${new Date().toISOString()} ${result.report.passed ? "PASS" : "FAIL"} in ${result.seconds}s`);
      if (!result.report.passed) process.exitCode = 1;
      return;
    }
    case "i18n": {
      const [what = "status", repo] = process.argv.slice(3);
      if (!rt.i18n.enabled()) { console.error("The i18n train is off: add \"i18n\": { \"languages\": [...] } to the runner config."); process.exitCode = 2; return; }
      if (what === "resume") {
        if (!repo) { console.error("usage: i18n resume owner/repo"); process.exitCode = 2; return; }
        rt.i18n.resume(repo);
        console.log(`${repo}: the i18n train opens PRs for it again`);
        return;
      }
      if (what === "run") {
        const { repo: done, pr } = await rt.i18n.tick(true, repo);
        console.log(done ? `${done}: ${pr ? `opened PR #${pr}` : "nothing to open"}` : "nothing to run (an i18n PR is still open, or no such repo)");
        if (done) console.log(JSON.stringify(rt.i18n.report(done)));
        return;
      }
      for (const r of rt.i18n.repos()) {
        const rep = rt.i18n.report(r);
        const err = rt.store.cursor(`i18n:error:${r.toLowerCase()}`);
        console.log(`${r}: ${rep ? `${rep.at.slice(0, 16)} missing ${rep.missing}, translated ${rep.translated}, dropped ${rep.dropped}${rep.pr ? `, PR #${rep.pr}` : ""}` : "not run yet"}${rt.i18n.paused(r) ? "  PAUSED (PRs kept failing CI)" : ""}${err ? `  (error: ${err})` : ""}`);
      }
      return;
    }
    case "security": {
      const [what = "checkin", arg] = process.argv.slice(3);
      if (!rt.security.enabled()) {
        console.error("The security audit is off: add \"security\": {} to the runner config.");
        process.exitCode = 2;
        return;
      }
      if (what === "show") {
        const detail = arg ? rt.store.cursor(securityDetailKey(arg)) : null;
        if (!detail) { console.error(arg ? `No finding ${arg} stored on this Mac.` : "usage: security show <id>"); process.exitCode = 2; return; }
        console.log(detail);
        return;
      }
      if (what === "sync") {
        const { repo, filed } = await rt.security.tick(true, arg);
        console.log(!repo ? "Nothing to audit." : filed.length ? `Audited ${repo}. Opened:\n${filed.join("\n")}` : `Audited ${repo}; no new issues.`);
        if (repo) console.log(JSON.stringify(rt.security.snapshot(repo), null, 1));
      }
      const { lines, flags } = rt.security.checkIn();
      console.log([...flags, ...lines].join("\n") || "(no audits recorded: run `security sync`)");
      return;
    }
    case "failure-review": {
      const [what = "report", arg] = process.argv.slice(3);
      if (!rt.failureReview.enabled()) {
        console.error("The failure review is off: add \"failureReview\": {} to the runner config.");
        process.exitCode = 2;
        return;
      }
      if (what === "forget") {
        const title = arg ? rt.failureReview.forget(arg) : null;
        console.log(title ? `Forgotten: ${title}` : "usage: failure-review forget <lesson id> (ids are in the report)");
        if (!title) process.exitCode = 2;
        return;
      }
      if (what === "sync") {
        const { repo, filed } = await rt.failureReview.tick(true, arg);
        console.log(!repo ? "No check failed in enough jobs to review." : filed.length ? `Reviewed ${repo}. Done:\n${filed.join("\n")}` : `Reviewed ${repo}; nothing to act on.`);
      }
      console.log(rt.failureReview.report().join("\n") || "(no repeated check failures)");
      return;
    }
    case "site-audit": {
      const [what = "checkin", arg] = process.argv.slice(3);
      if (!rt.siteAudit.enabled()) {
        console.error("The site audit is off: add \"siteAudit\": {} to the runner config and a siteAudit block to each repository.");
        process.exitCode = 2;
        return;
      }
      if (what === "sync") {
        const { repo, filed } = await rt.siteAudit.tick(true, arg);
        console.log(!repo ? "Nothing to audit." : filed.length ? `Audited ${repo}. Opened:\n${filed.join("\n")}` : `Audited ${repo}; no new issues.`);
        if (repo) console.log(JSON.stringify(rt.siteAudit.snapshot(repo), null, 1));
      }
      const { lines, flags } = rt.siteAudit.checkIn();
      console.log([...flags, ...lines].join("\n") || "(no site audits recorded: run `site-audit sync`)");
      return;
    }
    case "e2e-nightly": {
      const [what = "status", arg] = process.argv.slice(3);
      if (!rt.nightlyE2e.enabled()) {
        console.error("The nightly e2e run is off: add \"e2eNightly\": { \"enabled\": true, \"setup\": { … } } to a repository with devices.");
        process.exitCode = 2;
        return;
      }
      if (what === "run") {
        // Runs the night now (outside its window), on the same background devices; files or closes the issue too.
        const report = await rt.nightlyE2e.tick(true, arg);
        console.log(report ? JSON.stringify(report, null, 1) : "Nothing ran.");
        if (report?.status === "failing") process.exitCode = 1;
        return;
      }
      for (const repo of rt.nightlyE2e.repos()) {
        const last = rt.nightlyE2e.snapshot(repo);
        console.log(`${repo}: ${last ? `${last.night} ${last.status} (${last.runs.filter(r => r.ok).length}/${last.runs.filter(r => !r.refused).length} passed)${last.issue ? ` ${last.issue}` : ""}` : "not run yet"}`);
      }
      return;
    }
    case "parity": {
      const [what = "checkin", arg] = process.argv.slice(3);
      if (!rt.parity.enabled()) {
        console.error("The parity audit is off: add \"parity\": {} to the runner config and a parity block to each app repository.");
        process.exitCode = 2;
        return;
      }
      if (what === "sync") {
        const { repo, filed } = await rt.parity.tick(true, arg);
        console.log(!repo ? "Nothing to audit." : filed.length ? `Audited ${repo}. Opened:\n${filed.join("\n")}` : `Audited ${repo}; no new issues.`);
        if (repo) console.log(JSON.stringify(rt.parity.snapshot(repo), null, 1));
      }
      const { lines, flags } = rt.parity.checkIn();
      console.log([...flags, ...lines].join("\n") || "(no parity audits recorded: run `parity sync`)");
      return;
    }
    case "growth": {
      const [what = "checkin", arg, number, day] = process.argv.slice(3);
      if (!rt.growth.enabled()) {
        console.error("The growth loop is off: add \"growth\": {} to the runner config and a growth block to each app repository.");
        process.exitCode = 2;
        return;
      }
      const repo = arg ? rt.growth.repos().find(r => r.toLowerCase() === arg.toLowerCase()) : undefined;
      if ((what === "review" || what === "live") && !repo) {
        console.error(`Name an app: ${rt.growth.repos().join(", ")}`);
        process.exitCode = 2;
        return;
      }
      if (what === "review" && process.argv.includes("--dry-run")) {
        console.log(rt.growth.context(repo!));
        console.log(JSON.stringify(await rt.growth.propose(repo!), null, 1));
        return;
      }
      if (what === "review") {
        const { filed } = await rt.growth.tick(true, repo);
        console.log(filed.join("\n") || "No new bets.");
      }
      if (what === "track") for (const r of rt.growth.repos()) await rt.growth.track(r, true);
      if (what === "live") await rt.growth.markLive(repo!, Number(number), day ?? "");
      const { lines, flags } = rt.growth.checkIn();
      console.log([...flags, ...lines].join("\n"));
      return;
    }
    case "experiments": {
      const [what = "checkin", arg] = process.argv.slice(3);
      if (!rt.experiments.enabled()) {
        console.error("Experiments are off: add \"experiments\": {} to the runner config and an experiments block to each repository.");
        process.exitCode = 2;
        return;
      }
      if (what === "sync") {
        const { repo, snapshot } = await rt.experiments.tick(true, arg);
        console.log(!repo ? "Nothing to look at." : snapshot ? JSON.stringify(snapshot, null, 1) : `Couldn't read ${repo}'s report (see the check-in).`);
      }
      const { lines, flags } = rt.experiments.checkIn();
      console.log([...flags, ...lines].join("\n") || "(no experiment looks recorded: run `experiments sync`)");
      return;
    }
    case "job-review": {
      const [what = "checkin", arg] = process.argv.slice(3);
      if (!rt.jobReview.enabled()) {
        console.error("The job review is off: add \"jobReview\": {} to the runner config and a jobReview block to the board's repository.");
        process.exitCode = 2;
        return;
      }
      if (what === "sync") {
        const { repo, snapshot } = await rt.jobReview.tick(true, arg);
        console.log(!repo ? "Nothing to review." : snapshot ? (rt.jobReview.report(repo, snapshot) ?? `Reviewed ${repo}; nothing changed.`) : `Review of ${repo} failed: ${rt.jobReview.errors()[repo.toLowerCase()] ?? "see the log"}`);
        if (repo && snapshot) console.log(JSON.stringify(snapshot, null, 1));
      }
      const { lines, flags } = rt.jobReview.checkIn();
      console.log([...flags, ...lines].join("\n") || "(no job reviews recorded: run `job-review sync`)");
      return;
    }
    case "search-console": {
      if (!rt.searchConsole.enabled()) {
        console.error("The Search Console reconcile is off: add a \"searchConsole\" block with sites or removeSitemaps to the runner config (docs/search-console.md).");
        process.exitCode = 2;
        return;
      }
      if (process.argv[3] === "run") {
        const { changes, waiting, errors } = await rt.searchConsole.tick(true);
        console.log([...changes, ...waiting.map(s => `${s}: waiting for verification file`), ...errors.map(e => `error: ${e}`)].join("\n") || "Nothing to change.");
        if (errors.length) process.exitCode = 1;
        return;
      }
      for (const line of rt.searchConsole.status()) console.log(line);
      return;
    }
    case "apple-ads": {
      if (!rt.appleAds.enabled()) {
        console.error("Apple Ads is off: add an \"appleAds\" block with weeklyCap to the runner config and the ISOBOT_APPLE_ADS_* credentials to runner.env (docs/apple-ads.md).");
        process.exitCode = 2;
        return;
      }
      const sub = process.argv[3] ?? "status";
      if (sub === "run") {
        const dryRun = process.argv.includes("--dry-run");
        const r = await rt.appleAds.tick(true, dryRun);
        const lines = [...(r.breached ? ["Cap breached."] : []), ...r.changes, ...r.held.map(h => `${dryRun ? "would" : "held"}: ${h}`), ...r.errors.map(e => `error: ${e}`)];
        console.log(lines.join("\n") || "Nothing to change.");
        if (r.errors.length) process.exitCode = 1;
        return;
      }
      if (sub === "report") {
        for (const app of rt.appleAds.apps()) console.log(rt.appleAds.weekLine(app.adamId) ?? `${app.repo}: no week yet (run \`apple-ads run\`)`, "\n");
        return;
      }
      if (sub === "pause" || sub === "enable") {
        const id = Number(process.argv[4]);
        if (!Number.isInteger(id) || id <= 0) {
          console.error(`Usage: apple-ads ${sub} <campaign id>`);
          process.exitCode = 2;
          return;
        }
        console.log(sub === "pause" ? await rt.appleAds.pause(id) : await rt.appleAds.enable(id));
        return;
      }
      for (const line of await rt.appleAds.status()) console.log(line);
      return;
    }
    case "overviews": {
      // Prints each message without posting; `run` posts and edits now.
      for (const line of await rt.overviews.tick(process.argv[3] === "run" ? { force: true } : { preview: true })) console.log(line);
      return;
    }
    case "betas": {
      if (!rt.betas.enabled()) {
        console.error("Beta posts are off: add \"betas\": {} to the runner config, a Discord bot (ISOBOT_DISCORD_BOT_TOKEN), and an app channel (train.launch or betas.channelId).");
        process.exitCode = 2;
        return;
      }
      if (process.argv[3] === "run") {
        for (const line of await rt.betas.tick(true)) console.log(line);
        return;
      }
      // Read-only: what each store shows now.
      for (const app of rt.betas.apps()) {
        for (const [what, read] of [["TestFlight", app.appId ? () => rt.betas.testflight(app) : null], ["Google Play", app.packageName ? () => rt.betas.play(app) : null],
          ["App Store", app.storeAppId ? () => rt.betas.appStore(app) : null]] as const) {
          if (!read) continue;
          const found = await read().catch(error => `error: ${(error as Error).message}`);
          console.log(`${app.name} (${what}): ${typeof found === "string" ? found : found ? `${found.version}${found.where ? ` (${found.build})` : ""}${found.where?.track ? `, ${found.where.track}` : ""}` : what === "App Store" ? "no version live" : "no beta live"}`);
        }
      }
      return;
    }
    case "reporters": {
      if (!rt.reporters.enabled()) {
        console.error("Reporter updates are off: add \"reporters\": {} to the runner config.");
        process.exitCode = 2;
        return;
      }
      if (process.argv[3] === "run") {
        for (const line of await rt.reporters.tick()) console.log(line);
        return;
      }
      if (process.argv[3] === "built-from") {
        // A hand-made store build no tag or TestFlight history traces: which commit it came from.
        const [repoName, kind, version, sha] = process.argv.slice(4);
        const [owner, repo] = (repoName ?? "").split("/");
        if (!owner || !repo || (kind !== "appstore" && kind !== "play") || !version || !/^[0-9a-f]{7,40}$/i.test(sha ?? "")) {
          console.error("usage: reporters built-from <owner/repo> <appstore|play> <version> <commit>");
          process.exitCode = 2;
          return;
        }
        const full = await rt.github.commitSha?.(owner, repo, sha) ?? sha;
        recordBuiltFrom(rt.store, owner, repo, kind, version, full);
        console.log(`${owner}/${repo} ${kind} ${version} is built from ${full}; the next reporters pass checks which reported fixes it carries.`);
        return;
      }
      if (process.argv[3] === "fixed-by") {
        // An issue closed with no PR or commit linked to it: what fixed it, so its reporters hear when that ships.
        const [ref, ...fixes] = process.argv.slice(4);
        const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(ref ?? "");
        if (!match || !fixes.length || !fixes.every(f => /^#?\d+$/.test(f) && f.startsWith("#") || /^[0-9a-f]{7,40}$/i.test(f))) {
          console.error("usage: reporters fixed-by <owner/repo#n> <commit | #PR>...");
          process.exitCode = 2;
          return;
        }
        const [, owner, repo, n] = match;
        const commits: string[] = [];
        for (const fix of fixes) {
          if (fix.startsWith("#")) {
            const pull = await rt.github.pull(owner, repo, Number(fix.slice(1)));
            if (!pull.mergeCommitSha) { console.error(`${owner}/${repo}${fix} isn't merged.`); process.exitCode = 2; return; }
            commits.push(pull.mergeCommitSha);
          } else {
            commits.push(await rt.github.commitSha?.(owner, repo, fix) ?? fix);
          }
        }
        recordFixedBy(rt.store, owner, repo, Number(n), commits);
        console.log(`${owner}/${repo}#${n} is fixed by ${commits.map(c => c.slice(0, 9)).join(" ")}; the next reporters pass checks whether it's live.`);
        return;
      }
      if (process.argv[3] === "live") {
        for (const line of await rt.reporterDiscovery.describe()) console.log(line);
        return;
      }
      const pending = rt.reporters.pending();
      if (!pending.length) console.log("No releases waiting.");
      for (const { key, release, outbox, list } of pending) {
        const people = (list?.reporters ?? []).map(r => `${r.source} ${r.name}${outbox.sent[r.item] ? ` (${outbox.sent[r.item].status})` : ""}`);
        console.log(`${key}: ${release.app} ${release.version}, ${outbox.live ? `live as ${outbox.live}` : "not live yet"}${outbox.draft ? `, held since ${outbox.draft.at}` : ""}` +
          `\n  ${people.length ? people.join("\n  ") : outbox.dm ? "Discord DM (the owner answers by hand)" : "no reporters"}`);
      }
      return;
    }
    case "play": {
      const [what, action, pkg] = process.argv.slice(3);
      if (what !== "rollout") { console.error("usage: play rollout [run | resume <package>]"); process.exitCode = 2; return; }
      if (!rt.playRollout?.enabled()) {
        console.error("Play rollouts are off: add \"playRollout\": {} (and a Play app's aso.play, with aso.googleKey) to the runner config.");
        process.exitCode = 2;
        return;
      }
      if (action === "resume") {
        if (!pkg) { console.error("usage: play rollout resume <package>"); process.exitCode = 2; return; }
        console.log(await rt.playRollout.resume(pkg));
        return;
      }
      if (action === "run") {
        for (const [i, plan] of (await rt.playRollout.tick(true)).entries()) console.log(planText(rt.playRollout.apps()[i].pkg, plan));
        return;
      }
      // Read-only: what the next pass would do.
      for (const app of rt.playRollout.apps()) console.log(planText(app.pkg, await rt.playRollout.plan(app.pkg).catch(error => ({ action: "none" as const, why: `error: ${(error as Error).message}` }))));
      return;
    }
    case "analytics": {
      const [what, days] = process.argv.slice(3);
      if (what === "play") {
        if (!rt.playAnalytics) {
          console.error("Play analytics is off: set aso.playReportsBucket (and a Play app's aso.play) in the runner config.");
          process.exitCode = 2;
          return;
        }
        if (days === "sync") await rt.playAnalytics.tick(true);
        const status = rt.playAnalytics.status();
        if (status) console.log(`Not readable: ${status}`);
        if (days === "ratings") {
          // Read-only preview: low-rating flags are printed without being marked as posted.
          for (const pkg of asoApps(rt.config).filter(a => a.store === "play").map(a => a.aso.appId)) {
            const r = rt.playAnalytics.ratings(pkg);
            console.log(`${pkg}: ${r ? ratingsText(r) : "no ratings report from Play yet"}`);
          }
          return;
        }
        for (const pkg of asoApps(rt.config).filter(a => a.store === "play").map(a => a.aso.appId)) {
          console.log(`${pkg}: ${rt.playAnalytics.weekLine(pkg) ?? `(no week yet; latest day ${rt.playAnalytics.latest(pkg) ?? "none"})`}`);
        }
        return;
      }
      if (what === "sales") {
        if (!rt.sales) {
          console.error("Sales reports are off: set analytics.vendorNumber in the runner config (or ASC_VENDOR_NUMBER in runner.env).");
          process.exitCode = 2;
          return;
        }
        if (days === "sync") console.log(JSON.stringify(await rt.sales.tick(true, process.argv.includes("--all"))));
        console.log(JSON.stringify(rt.sales.status(), null, 2));
        return;
      }
      if (!rt.analytics.apps().length) {
        console.error("App Store analytics is off: add \"analytics\": {} (and appStore.apps) to the runner config.");
        process.exitCode = 2;
        return;
      }
      if (what === "sync") {
        for (const { appId, repo } of rt.analytics.apps()) console.log(`${repo}: ${await rt.analytics.sync(appId)} report instances read`);
      } else if (what === "checkin") {
        const { lines, flags } = rt.analytics.checkIn();
        console.log([...flags, ...lines].join("\n") || "(no analytics yet: run `analytics sync`)");
      } else {
        console.log(JSON.stringify(rt.analytics.describe(what ?? null, Number(days) || 14), null, 2));
      }
      return;
    }
    case "pricing": {
      const args = process.argv.slice(3);
      const verbs = ["status", "snapshot", "decide", "revert", "pause", "resume"];
      const target = args[0] && !verbs.includes(args[0]) ? args.shift()! : null;
      const verb = args[0] ?? "status";
      if (!rt.pricing.enabled()) { console.error("The pricing train is off: add \"pricing\": {} to the runner config and a repo's \"pricing\"."); process.exitCode = 2; return; }
      if (verb === "pause" || verb === "resume") { rt.pricing.setPaused(verb === "pause"); console.log(verb === "pause" ? "Pricing decisions paused (🛑 and outcomes still run)." : "Pricing decisions resumed."); return; }
      const t = target?.toLowerCase();
      const all = rt.pricing.apps();
      const byId = all.filter(a => a.appId.toLowerCase() === t);
      const byRepo = all.filter(a => a.repo.toLowerCase() === t || `${a.owner}/${a.repo}`.toLowerCase() === t);
      let apps = !t ? all : byId.length ? byId : byRepo;
      // A repo name alone acts on its App Store app; its Play app is named by package.
      if ((verb === "decide" || verb === "revert") && apps.length > 1) apps = apps.filter(a => a.market === "appstore");
      if (!apps.length) { console.error(`no pricing app matches ${target}`); process.exitCode = 2; return; }
      if ((verb === "decide" || verb === "revert") && (!target || apps.length !== 1)) { console.error(`usage: pricing <repo | package> ${verb}`); process.exitCode = 2; return; }
      for (const app of apps) {
        if (verb === "snapshot") { rt.store.deleteCursor(`pricing:${app.appId}:snapshot`); await rt.pricing.snapshot(app); }
        if (verb === "decide") {
          const dry = args.includes("--dry-run");
          const r = await rt.pricing.maybeDecide(app, true, dry);
          console.log(JSON.stringify(r, null, 2));
          if (dry) console.log(`\n${rt.pricing.context(app)}`);
          continue;
        }
        if (verb === "revert") { console.log(JSON.stringify(await rt.pricing.revert(app, "cli"), null, 2)); continue; }
        console.log(rt.pricing.status(app));
      }
      return;
    }
    case "aso": {
      const [target, what, flag] = process.argv.slice(3);
      const app = asoApps(rt.config).find(a => target && [a.repo, `${a.owner}/${a.repo}`, a.aso.appId].some(n => n.toLowerCase() === target.toLowerCase()));
      if (!app || !["snapshot", "report", "research", "pending", "approve", "reject", "apply", "set"].includes(what)) {
        console.error(`Usage: aso <${asoApps(rt.config).map(a => a.repo).join(" | ") || "repo"}> snapshot | report | research [--dry-run] | pending | approve | reject | apply | set <draft.json>`);
        process.exitCode = 2;
        return;
      }
      if (what === "snapshot") console.log(`${(await rt.aso.snapshot(app)).length} phrases read`);
      else if (what === "report") console.log(await rt.aso.report(app, true) ?? "(no report)");
      else if (what === "pending") console.log(JSON.stringify(rt.aso.pending(app), null, 2));
      else if (what === "approve") console.log(await rt.aso.approve(app, "cli"));
      else if (what === "reject") await rt.aso.reject(app, "cli");
      else if (what === "apply") console.log(await rt.aso.apply(app, "cli"));
      else if (what === "set") {
        if (!flag) throw new Error("aso <repo> set needs a JSON file: { name?, subtitle?, keywords?, promotionalText?, extraLocales?: { \"es-MX\": { subtitle?, keywords? } }, note? }");
        console.log(await rt.aso.setDraft(app, JSON.parse(readFileSync(flag, "utf8")) as OwnerDraft, "cli"));
      }
      else {
        const result = await rt.aso.maybeResearch(app, true, flag === "--dry-run");
        console.log(result ? `${JSON.stringify(result.proposal, null, 2)}\n\n${result.message}` : "(nothing)");
      }
      return;
    }
    default:
      console.error(`Unknown command: ${command}\n\n${HELP}`);
      process.exitCode = 2;
  }
}

main().catch(error => {
  console.error("[runner] fatal:", error instanceof Error ? error.message : error);
  process.exit(1);
});

/** The owner's side of owner grants, when ~/Library/Application Support/isobot-owner/owner.env is set up. */
function ownerGrantsFromEnv(): OwnerGrants | null {
  const dir = process.env.ISOBOT_OWNER_HOME ?? path.join(homedir(), "Library", "Application Support", "isobot-owner");
  try {
    const config = ownerConfig(parseEnvFile(readFileSync(path.join(dir, "owner.env"), "utf8")), homedir());
    return config ? new OwnerGrants(config) : null;
  } catch {
    return null;
  }
}
