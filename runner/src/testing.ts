import type { RelatedIssue } from "./issueHygiene.js";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentRun, Builder, ConcernVerdict, FollowUpInput, FollowUpVerdict, JobDevices, PreviousReview, Review, ReviewInput, SecurityReview, SecurityReviewInput, TriageItem, TriageResult, VerifyInput } from "./builder.js";
import { loadConfig, type Labels, type RunnerConfig } from "./config.js";
import type { DiffStat } from "./git.js";
import type { CiState, GitHubApi, Issue, IssueComment, PullRequest, SecretAlert, MergedPull, Comparison, WorkflowRun } from "./github.js";
import { RUNNER_MARKER } from "./notes.js";
import type { RepoOps } from "./pipeline.js";

/**
 * The shipped config with every repo at "pr" autonomy (owner-only merge where a train needs it), so tests
 * opt into merging themselves instead of following whatever the live config allows.
 */
/**
 * Whether sandbox-exec can confine a command here: macOS, and not already inside a sandbox (isobot's own checks
 * run in the check sandbox, which can't apply another profile; GitHub CI's macOS job runs these tests).
 */
export const canSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")
  && spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status === 0;

/**
 * The shipped config plus the repo the tests use as their example. time.md itself is retired and no longer in the
 * live config, so tests don't depend on a real app staying there.
 */
/**
 * The shipped config with nothing switched off. Tests use its apps as fixtures, and an area the owner turns off in
 * `runner managed` mustn't fail them: that change merges only when they pass.
 */
export function loadSetup(file?: string): RunnerConfig {
  const config = loadConfig(file);
  for (const policy of Object.values(config.repos)) { delete policy.off; delete policy.watch; }
  return config;
}

export function exampleConfig(): RunnerConfig {
  const config = loadSetup();
  config.repos["codybontecou/time.md"] = { checks: ["make test"] };
  return config;
}

export function testConfig(): RunnerConfig {
  const config = exampleConfig();
  config.defaults.autonomy = "pr";
  // Tests' confidence scenarios (0.82 "below the bar", 0.9 "above") are written against this bar, not the live one.
  config.defaults.minReviewConfidence = 0.85;
  for (const policy of Object.values(config.repos)) {
    delete policy.autonomy;
    // A release train needs a repo isobot can merge into.
    if (policy.train) policy.ownerAutonomy = "merge";
    else delete policy.ownerAutonomy;
    // Tests build on this Mac unless they set up a cloud sandbox themselves (the live config builds in the cloud).
    delete policy.executor;
    delete policy.macRelay;
    delete policy.checksOn;
  }
  return config;
}

/** Smallest byte sequences media.ts accepts as a PNG and an MP4. */
export const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
export const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(32)]);

/** In-memory GitHub for tests. */
export class FakeGitHub implements GitHubApi {
  issues = new Map<string, Issue>();
  comments: { id: number; key: string; body: string; author?: string; at: string }[] = [];
  /** Calls to issueComments, by `owner/repo#n`. */
  commentReads: string[] = [];
  private nextComment = 1;
  pulls = new Map<number, PullRequest & { owner: string; repo: string; branch: string; body: string; base?: string }>();
  merged: number[] = [];
  ci: CiState = "success";
  login = "owner";
  /** Set to act as a GitHub App: `login` is then the app's bot and this the owner it works for. */
  ownerLogin: string | undefined;
  /** Who added each label, by `owner/repo#n:label`; unset means the token owner. */
  labelers = new Map<string, string>();
  publicRepos = new Set<string>();
  private nextPull = 100;

  add(owner: string, repo: string, number: number, title: string, labels: string[], body = "Do the thing", author = "owner"): Issue {
    const issue: Issue = { owner, repo, number, title, body, labels, state: "open", url: `https://github.com/${owner}/${repo}/issues/${number}`, author };
    this.issues.set(`${owner}/${repo}#${number}`, issue);
    return issue;
  }

  /** PRs createPull opened, as issues (their labels and title). */
  pullIssues = new Map<string, Issue>();

  get(owner: string, repo: string, number: number): Issue {
    const issue = this.issues.get(`${owner}/${repo}#${number}`) ?? this.pullIssues.get(`${owner}/${repo}#${number}`);
    if (!issue) throw Object.assign(new Error("Not Found"), { status: 404 });
    return issue;
  }

  commentsFor(owner: string, repo: string, number: number): string[] {
    return this.comments.filter(c => c.key === `${owner}/${repo}#${number}`).map(c => c.body.replace(`\n\n${RUNNER_MARKER}`, ""));
  }

  /** A comment by someone other than the runner (the owner by default), as GitHub would list it. */
  addComment(owner: string, repo: string, number: number, body: string, author = this.login): void {
    this.comments.push({ id: this.nextComment++, key: `${owner}/${repo}#${number}`, body, author, at: new Date().toISOString() });
  }

  async viewer(): Promise<string> { return this.login; }
  async identities(): Promise<string[]> { return this.ownerLogin ? [this.ownerLogin, this.login] : [this.login]; }
  async labeledBy(owner: string, repo: string, number: number, label: string): Promise<string | null> {
    const issue = this.issues.get(`${owner}/${repo}#${number}`);
    if (!issue?.labels.includes(label)) return null;
    return this.labelers.get(`${owner}/${repo}#${number}:${label}`) ?? this.login;
  }
  /** Event ids of approvals, by `owner/repo#n:label`; an approval without one is event 1. */
  labelEvents = new Map<string, number>();
  async labeled(owner: string, repo: string, number: number, label: string): Promise<{ by: string | null; event: number } | null> {
    const by = await this.labeledBy(owner, repo, number, label);
    return by === null ? null : { by, event: this.labelEvents.get(`${owner}/${repo}#${number}:${label}`) ?? 1 };
  }
  async isPublic(owner: string, repo: string): Promise<boolean> { return this.publicRepos.has(`${owner}/${repo}`); }
  secretAlerts = new Map<string, SecretAlert[]>();
  async secretScanningAlerts(owner: string, repo: string): Promise<SecretAlert[] | null> { return this.secretAlerts.get(`${owner}/${repo}`) ?? []; }
  async issueComments(owner: string, repo: string, number: number): Promise<IssueComment[]> {
    this.commentReads.push(`${owner}/${repo}#${number}`);
    return this.comments.filter(c => c.key === `${owner}/${repo}#${number}`).map(c => ({ id: c.id, author: c.author ?? this.login, body: c.body }));
  }
  async commentedSince(owner: string, repo: string, since: string): Promise<Set<number>> {
    const prefix = `${owner}/${repo}#`.toLowerCase();
    return new Set(this.comments.filter(c => c.key.toLowerCase().startsWith(prefix) && c.at >= since).map(c => Number(c.key.split("#")[1])));
  }
  async defaultBranch(): Promise<string> { return "main"; }
  async issuesWithLabel(owner: string, repo: string, label: string): Promise<Issue[]> {
    return [...this.issues.values()].filter(i => i.owner === owner && i.repo === repo && i.state === "open" && i.labels.includes(label) && !this.prIssues.has(`${owner}/${repo}#${i.number}`));
  }
  /** Merged PRs mergedPulls() lists (another runner's merges, as GitHub would show them). */
  mergedList: MergedPull[] = [];
  async mergedPulls(owner: string, repo: string, since: string): Promise<MergedPull[]> {
    return this.mergedList.filter(pull => pull.mergedAt >= since);
  }
  async pullsWithLabel(owner: string, repo: string, label: string): Promise<Issue[]> {
    return [...this.issues.values()].filter(i => i.owner === owner && i.repo === repo && i.state === "open" && i.labels.includes(label) && this.prIssues.has(`${owner}/${repo}#${i.number}`));
  }
  /** Issues that are pull requests (addPull): GitHub lists PRs as issues too. */
  prIssues = new Set<string>();
  /** Someone else's open PR (an agent session's, Dependabot's), on `branch`: an issue and a pull, as on GitHub. */
  addPull(owner: string, repo: string, number: number, title: string, branch: string, labels: string[] = [], body = "Fix the thing", author = "owner", headRepo = `${owner}/${repo}`): Issue {
    const issue = this.add(owner, repo, number, title, labels, body, author);
    issue.url = `https://github.com/${owner}/${repo}/pull/${number}`;
    this.prIssues.add(`${owner}/${repo}#${number}`);
    this.pulls.set(number, { owner, repo, number, url: issue.url, state: "open", merged: false, headSha: `head-${number}`, mergeCommitSha: null, branch, body, headRef: branch, headRepo });
    return issue;
  }
  async openIssues(owner: string, repo: string): Promise<Issue[]> {
    return [...this.issues.values()].filter(i => i.owner === owner && i.repo === repo && i.state === "open");
  }
  async recentIssues(owner: string, repo: string, since: string): Promise<Issue[]> {
    return [...this.issues.values()].filter(i => i.owner === owner && i.repo === repo && !this.prIssues.has(`${owner}/${repo}#${i.number}`)
      && (i.closedAt ?? i.createdAt ?? since) >= since).reverse();
  }
  async issue(owner: string, repo: string, number: number): Promise<Issue> {
    const issue = structuredClone(this.get(owner, repo, number));
    return this.prIssues.has(`${owner}/${repo}#${number}`) ? { ...issue, pullRequest: true } : issue;
  }
  async addLabels(owner: string, repo: string, number: number, labels: string[]): Promise<void> {
    const issue = this.get(owner, repo, number);
    for (const label of labels) if (!issue.labels.includes(label)) issue.labels.push(label);
  }
  async removeLabel(owner: string, repo: string, number: number, label: string): Promise<void> {
    const issue = this.get(owner, repo, number);
    issue.labels = issue.labels.filter(l => l !== label);
  }
  async comment(owner: string, repo: string, number: number, body: string): Promise<number> {
    const id = this.nextComment++;
    this.comments.push({ id, key: `${owner}/${repo}#${number}`, body: `${body}\n\n${RUNNER_MARKER}`, at: new Date().toISOString() });
    return id;
  }
  async deleteComment(_owner: string, _repo: string, commentId: number): Promise<void> {
    this.comments = this.comments.filter(c => c.id !== commentId);
  }

  async updateComment(_owner: string, _repo: string, commentId: number, body: string): Promise<void> {
    const comment = this.comments.find(c => c.id === commentId);
    if (!comment) throw new Error("no comment");
    comment.body = `${body}\n\n${RUNNER_MARKER}`;
    comment.at = new Date().toISOString();
  }
  closedAs = new Map<string, string>();
  async closeIssue(owner: string, repo: string, number: number, reason = "completed"): Promise<void> {
    const issue = this.get(owner, repo, number);
    issue.state = "closed";
    issue.stateReason = reason;
    issue.closedAt ??= new Date().toISOString();
    this.closedAs.set(`${owner}/${repo}#${number}`, reason);
  }
  async editIssue(owner: string, repo: string, number: number, title: string, body: string): Promise<void> {
    const issue = this.get(owner, repo, number);
    issue.title = title;
    issue.body = body;
  }
  async createIssue(owner: string, repo: string, title: string, body: string, labels: string[]): Promise<Issue> {
    const number = this.issues.size + 1;
    return this.add(owner, repo, number, title, labels, body);
  }
  async findPull(owner: string, repo: string, branch: string): Promise<PullRequest | null> {
    return [...this.pulls.values()].find(p => p.owner === owner && p.repo === repo && p.branch === branch) ?? null;
  }
  async pull(_owner: string, _repo: string, number: number): Promise<PullRequest> {
    const pull = this.pulls.get(number);
    if (!pull) throw new Error("no pull");
    return pull;
  }
  async createPull(owner: string, repo: string, input: { head: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const number = this.nextPull++;
    const pull = { owner, repo, branch: input.head, base: input.base, body: input.body, number, url: `https://github.com/${owner}/${repo}/pull/${number}`, state: "open" as const, merged: false, headSha: "head", mergeCommitSha: null };
    this.pulls.set(number, pull);
    // GitHub lists a PR as an issue too (labels, comments); kept apart from `issues` so issue numbering stays as it was.
    this.pullIssues.set(`${owner}/${repo}#${number}`, { owner, repo, number, title: input.title, body: input.body, labels: [], state: "open", url: pull.url, author: this.login });
    return pull;
  }
  async updatePull(_owner: string, _repo: string, number: number, body: string): Promise<void> { this.pulls.get(number)!.body = body; }
  async closePull(_owner: string, _repo: string, number: number): Promise<void> { this.pulls.get(number)!.state = "closed"; }
  async ciState(): Promise<CiState> { return this.ci; }
  /** The jobs ciJobs reports (the final review's evidence). */
  ciJobList: { name: string; conclusion: string }[] = [{ name: "E2E Tests", conclusion: "success" }];
  /** Unset, as in a GitHub without them: failing CI then goes straight to the gate. */
  ciFailures?: GitHubApi["ciFailures"];
  runFailures?: GitHubApi["runFailures"];
  rerunFailed?: GitHubApi["rerunFailed"];
  async ciJobs(): Promise<{ name: string; conclusion: string }[]> { return this.ciJobList; }
  async merge(_owner: string, _repo: string, number: number): Promise<string> {
    const pull = this.pulls.get(number)!;
    Object.assign(pull, { state: "closed", merged: true, mergeCommitSha: `merge-${number}` });
    this.merged.push(number);
    return `merge-${number}`;
  }
  /** PRs brought up to date with their base (updateBranch). */
  updatedBranches: number[] = [];
  async updateBranch(_owner: string, _repo: string, number: number): Promise<void> {
    const pull = this.pulls.get(number)!;
    this.updatedBranches.push(number);
    Object.assign(pull, { headSha: `${pull.headSha}+main`, mergeableState: "blocked" });
  }
  async ensureLabels(_owner: string, _repo: string, _labels: Labels): Promise<void> {}
  /** Newest successful deploy per repo, and which commit each deployed commit contains (by default only itself). */
  deploys = new Map<string, string>();
  descendants = new Map<string, string[]>();
  async latestDeploy(owner: string, repo: string): Promise<string | null> { return this.deploys.get(`${owner}/${repo}`) ?? null; }
  async contains(_owner: string, _repo: string, base: string, head: string): Promise<boolean> {
    return base === head || (this.descendants.get(base) ?? []).includes(head);
  }

  /** The default branch's history for compare(), oldest first, with the files each commit touched. */
  history: { sha: string; message: string; files: string[] }[] = [{ sha: "c0", message: "Initial commit", files: [] }];
  commit(message: string, files: string[]): string {
    const sha = `c${this.history.length}`;
    this.history.push({ sha, message, files });
    return sha;
  }
  async compare(_owner: string, _repo: string, base: string, head: string): Promise<Comparison> {
    const tip = head === "main" ? this.history.at(-1)!.sha : head;
    const from = this.history.findIndex(c => c.sha === base);
    const to = this.history.findIndex(c => c.sha === tip);
    const commits = base === "main" ? [] : this.history.slice(from + 1, to + 1);
    return { head: tip, commits: commits.map(({ sha, message }) => ({ sha, message })), files: [...new Set(commits.flatMap(c => c.files))] };
  }
  /** Tags for tagCommits(): name → commit. */
  tags = new Map<string, string>();
  async tagCommits(_owner: string, _repo: string, prefix: string): Promise<{ name: string; sha: string }[]> {
    return [...this.tags].filter(([name]) => name.startsWith(prefix)).map(([name, sha]) => ({ name, sha }));
  }
  /** Files each PR changed, for pullFiles(). */
  prFiles = new Map<number, string[]>();
  async pullFiles(_owner: string, _repo: string, number: number): Promise<string[]> {
    const files = this.prFiles.get(number);
    if (!files) throw new Error(`no files for PR ${number}`);
    return files;
  }
  /** Files at refs for fileAt(), by path (any ref). */
  files = new Map<string, string>();
  async fileAt(_owner: string, _repo: string, _ref: string, file: string): Promise<Buffer> {
    const text = this.files.get(file);
    if (text === undefined) throw new Error(`no file ${file}`);
    return Buffer.from(text);
  }
  /** Commits commitFiles() made: branch, base, message, files. */
  fileCommits: { branch: string; base: string; message: string; files: { path: string; content: string }[] }[] = [];
  async commitFiles(_owner: string, _repo: string, branch: string, base: string, message: string, files: { path: string; content: string }[]): Promise<string> {
    this.fileCommits.push({ branch, base, message, files });
    return `bump-${this.fileCommits.length}`;
  }
  /** Artifact names by run id. */
  artifacts = new Map<number, string[]>();
  async runArtifacts(_owner: string, _repo: string, id: number): Promise<string[]> {
    return this.artifacts.get(id) ?? [];
  }
  dispatches: { owner: string; repo: string; workflow: string; ref: string; inputs: Record<string, string> }[] = [];
  dispatchError: Error | null = null;
  runs: WorkflowRun[] = [];
  async dispatchWorkflow(owner: string, repo: string, workflow: string, ref: string, inputs: Record<string, string>): Promise<void> {
    if (this.dispatchError) throw this.dispatchError;
    this.dispatches.push({ owner, repo, workflow, ref, inputs });
  }
  async workflowRuns(_owner: string, _repo: string, _workflow: string, since: string): Promise<WorkflowRun[]> {
    return this.runs.filter(r => r.createdAt >= since);
  }
  async workflowRun(_owner: string, _repo: string, id: number): Promise<WorkflowRun> {
    const run = this.runs.find(r => r.id === id);
    if (!run) throw new Error(`no run ${id}`);
    return run;
  }
}

/** Records Discord REST calls the Notifier makes; messages get ids 1000, 1001… */
export class FakeDiscord {
  calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  /** Multipart uploads: the payload and the uploaded file names. */
  uploads: { path: string; payload: Record<string, unknown>; files: string[] }[] = [];
  private next = 1000;
  fail404 = new Set<string>();

  readonly fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = String(url).replace("https://discord.com/api/v10", "");
    const method = init?.method ?? "GET";
    if (init?.body instanceof FormData) {
      const form = init.body;
      const files = [...form.entries()].filter(([key]) => key.startsWith("files[")).map(([, value]) => (value as File).name);
      this.uploads.push({ path, payload: JSON.parse(String(form.get("payload_json"))), files });
      return Response.json({ id: String(this.next++) });
    }
    this.calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : {} });
    if (this.fail404.has(path)) return new Response("{}", { status: 404 });
    return Response.json({ id: String(this.next++) });
  }) as typeof fetch;

  /** Text posted to a channel or thread, in order. */
  posts(channelId: string): string[] {
    return this.calls.filter(c => c.method === "POST" && c.path === `/channels/${channelId}/messages` && typeof c.body.content === "string" && c.body.content)
      .map(c => c.body.content as string);
  }

  /** Every card body (create or edit), newest last. */
  cards(): { description: string; title: string }[] {
    return this.calls.filter(c => Array.isArray(c.body.embeds)).map(c => (c.body.embeds as { description: string; title: string }[])[0]);
  }
}

/** Git double: records calls; `changes` controls whether the builder produced a diff. */
export class FakeRepo implements RepoOps {
  calls: string[] = [];
  changes = true;
  commits = 0;
  diff_: DiffStat = { files: [{ path: "src/feature.ts", added: 20, removed: 3, binary: false }], changedLines: 23, tripwires: [] };

  async sync(): Promise<string> { this.calls.push("sync"); return "base"; }
  async createWorkspace(branch: string): Promise<string> { this.calls.push(`workspace ${branch}`); return `/tmp/wt/${branch}`; }
  async removeWorkspace(name: string): Promise<void> { this.calls.push(`remove ${name}`); }
  /** Workspaces a "previous run" left on disk, for recover(). */
  leftBehind = new Set<string>();
  hasWorkspace(name: string): boolean { return this.leftBehind.has(name); }
  workspacePath(name: string): string { return `/tmp/wt/${name}`; }
  /** Evidence files put in each workspace (evidence.ts). */
  evidence: string[] = [];
  async putEvidence(dir: string, files: { name: string; data: Buffer }[]): Promise<void> { this.evidence.push(...files.map(f => `${dir}: ${f.name}`)); }
  /** The builder's PR description file in each workspace (prDescription.ts), by workspace path. */
  descriptions = new Map<string, string>();
  async prDescription(dir: string): Promise<string | null> { return this.descriptions.get(dir) ?? null; }
  async putPrDescription(dir: string, text: string): Promise<void> { this.calls.push(`put description ${dir}`); this.descriptions.set(dir, text); }
  async commitPending(dir: string, message = ""): Promise<void> { this.calls.push(message.startsWith("WIP") ? `wip ${dir}` : "commit"); }
  async discard(dir: string, sha: string): Promise<void> { this.calls.push(`discard ${sha}`); }
  async capture(): Promise<string> { this.commits++; return `sha${this.commits}`; }
  async ahead(): Promise<number> { return this.changes ? 1 : 0; }
  async diffStat(): Promise<DiffStat> { return this.diff_; }
  /** Every diff asked for, as `base..sha`. */
  diffs: string[] = [];
  async diff(base: string, sha: string): Promise<string> { this.diffs.push(`${base}..${sha}`); return "diff --git a/x b/x"; }
  /** Files `show` returns, by path (any commit). */
  shown: Record<string, string> = {};
  async show(_sha: string, file: string): Promise<string | null> { return this.shown[file] ?? null; }
  async push(sha: string, branch: string): Promise<void> { this.calls.push(`push ${sha} ${branch}`); }
  async fetchBranch(branch: string): Promise<string> { this.calls.push(`fetch ${branch}`); return `pr-head-${branch}`; }
  async mergeBase(a: string, b: string): Promise<string> { this.calls.push(`merge-base ${a} ${b}`); return "base"; }
  hasCommit?: (sha: string) => Promise<boolean>;
  /** Files `mergeMain` reports as conflicting (none: a clean merge). */
  mainConflicts: string[] = [];
  async mergeMain(_dir: string, sha: string): Promise<string[]> { this.calls.push(`merge-main ${sha}`); return this.mainConflicts; }
  async purge(number: number): Promise<string[]> { this.calls.push(`purge ${number}`); return []; }
  async checkoutAt(sha: string, name: string): Promise<string> { this.calls.push(`checkout ${sha} ${name}`); return "/tmp/release"; }
  published: { prefix: string; names: string[] }[] = [];
  publishError?: Error;
  async publishMedia(prefix: string, files: { name: string }[]): Promise<Record<string, string>> {
    if (this.publishError) throw this.publishError;
    this.published.push({ prefix, names: files.map(f => f.name) });
    return Object.fromEntries(files.map(f => [f.name, `https://github.com/o/r/blob/media/${prefix}/${f.name}?raw=true`]));
  }
}

export class FakeBuilder implements Builder {
  reviews: Review[] = [];
  implementCalls = 0;
  reviseFeedback: string[] = [];
  reviseSessions: (string | null)[] = [];
  reviewTasks: string[] = [];
  triageResult: TriageResult = { decisions: [], digest: "" };
  triageItems: TriageItem[] = [];
  implementResult: AgentRun = { ok: true, sessionId: "session-1", summary: "Added the feature and tests." };

  /** Device env each implement/revise call saw. */
  deviceEnvs: (Record<string, string> | undefined)[] = [];

  /** Files the builder "captures" into $ISOBOT_MEDIA during implement: name → bytes. */
  captures: Record<string, Buffer> = {};
  /** Media paths each review saw. */
  reviewMedia: (string[] | undefined)[] = [];
  reviewPrevious: (PreviousReview | undefined)[] = [];

  /** The timeoutMinutes override each implement/revise call got (undefined: builder.timeoutMinutes). */
  timeouts: (number | undefined)[] = [];
  /** The history brief each implement/revise call got ("" for none), in call order. */
  histories: string[] = [];
  /** The task each implement call got. */
  implementTasks: string[] = [];
  async implement(input: { cwd: string; task: string; devices?: JobDevices; media?: string; sessionId?: string; timeoutMinutes?: number; history?: string }): Promise<AgentRun> {
    this.implementCalls++;
    this.implementTasks.push(input.task);
    this.histories.push(input.history ?? "");
    this.timeouts.push(input.timeoutMinutes);
    this.implementSessions.push(input.sessionId);
    this.during?.();
    this.deviceEnvs.push(input.devices?.env);
    for (const [name, bytes] of Object.entries(this.captures)) writeFileSync(path.join(input.media!, name), bytes);
    return this.implementResult;
  }
  /** Session ids implement was told to use, and the resumed flag of each revise. */
  implementSessions: (string | undefined)[] = [];
  reviseResumed: boolean[] = [];
  /** Runs before implement/revise return, e.g. to simulate a shutdown mid-run. */
  during?: () => void;
  async revise(input: { feedback: string; sessionId: string | null; devices?: JobDevices; resumed?: boolean; timeoutMinutes?: number; history?: string }): Promise<AgentRun> {
    this.during?.();
    this.histories.push(input.history ?? "");
    this.timeouts.push(input.timeoutMinutes);
    this.reviseResumed.push(Boolean(input.resumed));
    this.deviceEnvs.push(input.devices?.env);
    this.reviseFeedback.push(input.feedback);
    this.reviseSessions.push(input.sessionId);
    return { ok: true, sessionId: "session-1", summary: "Fixed." };
  }
  /** Whether each review was asked to judge content (ReviewInput.content). */
  reviewContent: boolean[] = [];
  /** Every review's whole input. */
  reviewInputs: ReviewInput[] = [];
  /** Set to give the fake verifiers and a security pass (Builder.verify / securityReview are optional). */
  verify?: (input: VerifyInput) => Promise<ConcernVerdict[]>;
  judgeFollowUps?: (input: FollowUpInput) => Promise<FollowUpVerdict[]>;
  securityReview?: (input: SecurityReviewInput) => Promise<SecurityReview>;
  async review(input: ReviewInput): Promise<Review> {
    this.reviewInputs.push(input);
    this.reviewTasks.push(input.task);
    this.reviewContent.push(Boolean(input.content));
    this.reviewPrevious.push(input.previous);
    this.reviewMedia.push(input.media);
    return this.reviews.shift() ?? { verdict: "approve", confidence: 0.95, risk: "low", summary: "Looks right.", concerns: [] };
  }
  triageIssues: Record<string, RelatedIssue[]> | undefined;
  async triage(input: { items: TriageItem[]; issues?: Record<string, RelatedIssue[]> }): Promise<TriageResult> {
    this.triageItems = input.items;
    this.triageIssues = input.issues;
    return this.triageResult;
  }
}
