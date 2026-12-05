import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CardUpdate } from "./notify.js";
import type { Job } from "./store.js";

/**
 * Prompt Tree (docs/prompt-tree.md). The owner's Prompt Tree app keeps trees of prompts on the Pi Worker
 * (`/api/tree/*`). While this runner leads, `TreeIntake` polls the Worker's queue, claims each sent turn and hands it
 * to the normal build pipeline as a ready issue in the tree's repo. The issue carries a marker (`treeMarker`) that
 * tells the pipeline to build on the parent's branch, push `tree/<tree>/<node>`, open the PR against the parent's
 * branch and never merge it. `TreeReporter` (on whichever runner builds it) streams the job's progress back to the
 * node and reports the PR, or the failure, when the job gets there.
 */

export interface TreeConfig {
  /** Off unless true. */
  enabled?: boolean;
  /** How often the leader asks the Worker for sent turns. Default 15. */
  pollSeconds?: number;
  /** Default true: Claude writes a replay's few-line comparison with the turn it replays; false, or when it fails, a plain line diff. */
  claudeDiffs?: boolean;
}

/** What a tree job's issue says about it: the node, the branch it builds on, and the branch it pushes. */
export interface TreeRef {
  tree: string;
  node: string;
  base: string;
  branch: string;
}

const ID = /^[a-z0-9-]{1,64}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const MARKER = /<!-- isobot:tree ([a-z0-9-]{1,64})\/([a-z0-9-]{1,64}) base=(\S{1,200}) -->/;
/** GitHub refuses issue bodies over 65,536 characters. */
const MAX_ISSUE_BODY = 60_000;

/** A branch name git accepts (same rules as the Worker's). */
export function isBranch(value: string): boolean {
  return /^[A-Za-z0-9._/-]{1,200}$/.test(value) && !value.includes("..") && !value.includes("//")
    && !value.startsWith("/") && !value.endsWith("/") && !value.startsWith("-") && !value.endsWith(".lock") && !value.endsWith(".");
}

/** Deterministic, one per node: a re-sent node builds on the same branch. */
export function treeBranch(tree: string, node: string): string {
  return `tree/${tree}/${node}`;
}

export function treeMarker(tree: string, node: string, base: string): string {
  return `<!-- isobot:tree ${tree}/${node} base=${base} -->`;
}

export function parseTreeMarker(body: string | null | undefined): TreeRef | null {
  const match = body?.match(MARKER);
  if (!match || !isBranch(match[3])) return null;
  return { tree: match[1], node: match[2], base: match[3], branch: treeBranch(match[1], match[2]) };
}

// The Worker's shapes (cloudflare/src/tree-model.ts), as far as the runner reads them.
export interface Tree { id: string; name: string; repo: string | null; baseBranch: string }
export interface TreeNode {
  id: string; tree: string; kind: "root" | "turn"; parent: string | null; label: string; body: string;
  replays: string | null; status: string | null; response: string | null;
  run: { issue?: number; issueUrl?: string; branch?: string; commit?: string; pr?: number; prUrl?: string } | null;
}
export interface PendingTreeNode { tree: Tree; node: TreeNode; trace: string; baseRef: string; attempt?: number }

class TreeApi {
  constructor(private piUrl: string, private piToken: string, private fetcher: typeof fetch = fetch) {}

  /** The response, or a `status` for the HTTP errors callers treat as final (4xx). Network errors and 5xx throw. */
  async call<T>(method: string, pathname: string, body?: unknown): Promise<{ ok: true; value: T } | { ok: false; status: number; error: string }> {
    const response = await this.fetcher(`${this.piUrl}${pathname}`, {
      method, signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Bearer ${this.piToken}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status >= 500) throw new Error(`${method} ${pathname} → HTTP ${response.status}`);
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let error = text.slice(0, 300);
      try { error = (JSON.parse(text) as { message?: string; error?: string }).message ?? error; } catch { /* plain text */ }
      return { ok: false, status: response.status, error };
    }
    return { ok: true, value: await response.json() as T };
  }

  async must<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    const result = await this.call<T>(method, pathname, body);
    if (!result.ok) throw new Error(`${method} ${pathname} → HTTP ${result.status}: ${result.error}`);
    return result.value;
  }
}

const runPath = (tree: string, node: string, action: string) => `/api/tree/runs/${tree}/${node}/${action}`;

export function issueTitle(tree: Tree, node: TreeNode): string {
  const title = `${tree.name}: ${node.label || node.id}`.replace(/\s+/g, " ").trim();
  return title.length > 120 ? `${title.slice(0, 119)}…` : title;
}

export function issueBody(entry: PendingTreeNode): string {
  const { tree, node } = entry;
  let trace = entry.trace.trim();
  if (trace.length > MAX_ISSUE_BODY) trace = `${trace.slice(0, MAX_ISSUE_BODY)}\n\n… (trace cut at ${MAX_ISSUE_BODY} characters)`;
  return [
    treeMarker(tree.id, node.id, entry.baseRef),
    `Prompt Tree turn **${node.id}** in **${tree.name}**. Build it on \`${entry.baseRef}\`: earlier turns are already there (their "Exists now" notes say what they did). ` +
      `The PR goes back to \`${entry.baseRef}\` and is never merged automatically, because sibling turns are alternatives the owner chooses between.`,
    "",
    "Below is the trace: the root (the values and design system this tree is built with), then every prompt on the path to this turn, in order. Build the turn marked \"← build this\".",
    "",
    trace,
  ].join("\n");
}

export interface IntakeDeps {
  config: TreeConfig;
  piUrl: string;
  piToken: string;
  /** Where claims and hand-overs are recorded: the runner's store, so they survive a fresh disk (the control container). */
  markers: TreeMarkers;
  runnerId: string;
  /** Ready and auto: the owner's own app sent it, like an @isobot ticket. */
  labels: string[];
  /** Whether isobot builds this owner/repo (it's in the repo config and not `off`). */
  knowsRepo(repo: string): boolean;
  createIssue(owner: string, repo: string, title: string, body: string, labels: string[]): Promise<{ number: number; url: string }>;
  /** An existing issue (a failed turn sent again): whether it's still open. */
  issueOpen(owner: string, repo: string, number: number): Promise<boolean>;
  /** Approves an existing issue again, with a comment, so the pipeline builds it once more. */
  approveAgain(owner: string, repo: string, number: number, comment: string, labels: string[]): Promise<void>;
  fetcher?: typeof fetch;
  log?: (line: string) => void;
}

/** Key-value records (the store's cursors in the runner). */
export interface TreeMarkers {
  get(key: string): string | null;
  set(key: string, value: string): void;
  delete(key: string): void;
  list(prefix: string): { key: string; value: string }[];
}

interface Handed { number: number; url: string; repo: string }
/** One claimed attempt: `issue` is set once it's handed over (or refused). */
interface Marker { entry: PendingTreeNode; issue?: Handed | { refused: string } }

const MARKER_PREFIX = "tree:intake:";

/** The leader's half: sent turns → claimed nodes → ready issues. */
export class TreeIntake {
  private api: TreeApi;

  constructor(private deps: IntakeDeps) {
    this.api = new TreeApi(deps.piUrl, deps.piToken, deps.fetcher);
  }

  private log(line: string): void { (this.deps.log ?? console.log)(`[tree] ${line}`); }

  private key(entry: PendingTreeNode): string {
    return `${MARKER_PREFIX}${entry.tree.id}/${entry.node.id}/${entry.attempt ?? 1}`;
  }

  private marker(key: string): Marker | null {
    const value = this.deps.markers.get(key);
    if (!value) return null;
    try { return JSON.parse(value) as Marker; } catch { return null; }
  }

  async pending(): Promise<PendingTreeNode[]> {
    const body = await this.api.must<{ nodes?: PendingTreeNode[] }>("GET", "/api/tree/pending");
    return (body.nodes ?? []).filter(e => ID.test(e.tree?.id ?? "") && ID.test(e.node?.id ?? "") && isBranch(e.baseRef ?? ""));
  }

  /** Hands over what a crash left claimed without an issue, then every newly sent turn. Returns the issue URLs it made or reused. */
  async poll(): Promise<string[]> {
    const handed: string[] = [];
    for (const claimed of this.unfinished()) {
      try {
        handed.push(await this.handOver(claimed.entry, this.key(claimed.entry)));
      } catch (error) {
        this.log(`${claimed.entry.tree.id}/${claimed.entry.node.id} still has no issue, retrying next poll: ${(error as Error).message}`);
      }
    }
    for (const entry of await this.pending()) {
      try {
        const url = await this.process(entry);
        if (url) handed.push(url);
      } catch (error) {
        this.log(`${entry.tree.id}/${entry.node.id} failed, retrying next poll: ${(error as Error).message}`);
      }
    }
    return handed;
  }

  /** Nodes this runner claimed whose issue a crash (or GitHub) kept from being made. */
  private unfinished(): Marker[] {
    const found: Marker[] = [];
    for (const { value } of this.deps.markers.list(MARKER_PREFIX)) {
      try {
        const marker = JSON.parse(value) as Marker;
        if (!marker.issue && marker.entry) found.push(marker);
      } catch { /* unreadable: leave it */ }
    }
    return found;
  }

  async process(entry: PendingTreeNode): Promise<string | null> {
    const { tree, node } = entry;
    const name = `${tree.id}/${node.id}`;
    const key = this.key(entry);
    // Handed over already: the claim must have failed to register. Never a second issue.
    if (this.marker(key)?.issue) return null;
    const repo = tree.repo?.trim() ?? "";
    const refuse = !repo ? `the tree has no repo`
      : !REPO.test(repo) ? `\`${repo}\` isn't an owner/repo`
      : !this.deps.knowsRepo(repo) ? `isobot doesn't build \`${repo}\`: add it to \`repos\` in runner/config/isobot.json (autonomy \`pr\` or above) and send the turn again`
      : null;
    this.deps.markers.set(key, JSON.stringify({ entry } satisfies Marker));
    const claim = await this.api.call<{ node: TreeNode }>("POST", runPath(tree.id, node.id, "claim"), { runner: this.deps.runnerId });
    if (!claim.ok) {
      // Another runner got it first, or it was taken back: not ours.
      this.deps.markers.delete(key);
      this.log(`${name}: claim refused (${claim.status}): ${claim.error}`);
      return null;
    }
    if (refuse) {
      this.deps.markers.set(key, JSON.stringify({ entry, issue: { refused: refuse } } satisfies Marker));
      await this.api.must("POST", runPath(tree.id, node.id, "done"), { status: "failed", response: `Not built: ${refuse}.` });
      this.log(`${name}: not built: ${refuse}`);
      return null;
    }
    return this.handOver(entry, key);
  }

  /** Makes the issue (or approves the turn's earlier one again), records it, and tells the node. */
  private async handOver(entry: PendingTreeNode, key: string): Promise<string> {
    const { tree, node } = entry;
    const target = tree.repo!.trim();
    const [owner, repo] = target.split("/");
    let issue: { number: number; url: string } | null = null;
    const earlier = node.run?.issue;
    if (earlier && await this.deps.issueOpen(owner, repo, earlier)) {
      await this.deps.approveAgain(owner, repo, earlier, "🌳 Sent again from Prompt Tree. isobot builds it once more from the trace above.", this.deps.labels);
      issue = { number: earlier, url: node.run?.issueUrl ?? `https://github.com/${owner}/${repo}/issues/${earlier}` };
    } else {
      issue = await this.deps.createIssue(owner, repo, issueTitle(tree, node), issueBody(entry), this.deps.labels);
    }
    this.deps.markers.set(key, JSON.stringify({ entry, issue: { number: issue.number, url: issue.url, repo: target } satisfies Handed } satisfies Marker));
    this.log(`${tree.id}/${node.id} → ${issue.url}`);
    await this.api.call("POST", runPath(tree.id, node.id, "log"), { msg: `Issue #${issue.number}: ${issue.url}` }).catch(() => undefined);
    return issue.url;
  }
}

function safeList(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(value));
  renameSync(`${file}.tmp`, file);
}

/**
 * A few `+ `/`- `/`  ` lines comparing two responses line by line (longest common subsequence), with unchanged
 * runs shortened: the cheap fallback when Claude doesn't write the comparison.
 */
export function plainDiff(before: string, after: string, max = 24): string[] {
  const split = (text: string) => text.split("\n").map(l => l.trim()).filter(Boolean).slice(0, 300);
  const a = split(before);
  const b = split(after);
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  let same = 0;
  const flushSame = (last: string | null) => {
    if (same > 0 && last !== null) lines.push(`  ${same > 1 ? `… ${same - 1} unchanged, then: ` : ""}${last}`);
    same = 0;
  };
  let lastSame: string | null = null;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      same++; lastSame = a[i]; i++; j++;
    } else if (j < b.length && (i >= a.length || lcs[i][j + 1] >= lcs[i + 1][j])) {
      flushSame(lastSame); lines.push(`+ ${b[j++]}`);
    } else {
      flushSame(lastSame); lines.push(`- ${a[i++]}`);
    }
  }
  flushSame(lastSame);
  const clipped = lines.map(l => l.length > 300 ? `${l.slice(0, 299)}…` : l);
  return clipped.length > max ? [...clipped.slice(0, max - 1), `  … ${clipped.length - max + 1} more lines`] : clipped;
}

/** A model-written comparison, kept only if every line has a valid prefix. */
export function cleanDiff(lines: unknown): string[] | null {
  if (!Array.isArray(lines)) return null;
  const kept = lines.filter((l): l is string => typeof l === "string" && /^(\+ |- | {2})\S/.test(l)).map(l => l.slice(0, 300));
  return kept.length && kept.length === lines.length ? kept.slice(0, 24) : null;
}

/** What the pipeline tells a tree job's node (pipeline.ts calls these only for issues with a tree marker). */
export interface TreeJobObserver {
  update(ref: TreeRef, job: Job, update: CardUpdate): Promise<void>;
  opened(ref: TreeRef, job: Job, pr: { branch: string; sha: string; number: number; url: string; summary: string; issueNumber: number; issueUrl: string }): Promise<void>;
  ended(ref: TreeRef, job: Job, outcome: { reason: string; issueNumber: number; issueUrl: string }): Promise<void>;
}

export interface ReporterDeps {
  piUrl: string;
  piToken: string;
  /** Reports wait in <home>/tree-outbox until the Worker has them, so a restart or an outage loses none. */
  home: string;
  /** Claude's comparison of a replay with the turn it replays (builder.treeDiff); the plain diff without it or when it fails. */
  diff?: (input: { label: string; before: string; after: string }) => Promise<string[]>;
  fetcher?: typeof fetch;
  log?: (line: string) => void;
}

interface Report { tree: string; node: string; body: Record<string, unknown> }

/** Phase → the line the node's log gets. Failures, stops and the PR are reported by ended()/opened() instead. */
function progressLine(job: Job, update: CardUpdate): string | null {
  switch (update.phase) {
    case "queued": return `Claimed as ${job.owner}/${job.repo}#${job.number}`;
    case "blocked": return update.detail ?? "Waiting on other issues";
    case "implementing": return "Building";
    case "revising": return "Revising with your note";
    case "fixing": return `Fixing failed checks${update.fixRounds ? ` (round ${update.fixRounds})` : ""}`;
    case "checking": return "Running checks";
    case "reviewing": return "Reviewing";
    case "addressing": return `Addressing the review${update.reviewRounds ? ` (round ${update.reviewRounds})` : ""}`;
    case "pushing": return "Pushing";
    case "retrying": return `Retrying after a temporary problem${update.detail ? `: ${update.detail.split("\n")[0]}` : ""}`;
    case "paused": return "Paused: Claude usage limit";
    case "merged": return "PR merged";
    default: return null;
  }
}

/** Every runner's half: a tree job's progress and result go back to its node. */
export class TreeReporter implements TreeJobObserver {
  private api: TreeApi;
  private flushing: Promise<void> | null = null;
  private seq = 0;

  constructor(private deps: ReporterDeps) {
    this.api = new TreeApi(deps.piUrl, deps.piToken, deps.fetcher);
  }

  private log(line: string): void { (this.deps.log ?? console.log)(`[tree] ${line}`); }
  private get outbox(): string { return path.join(this.deps.home, "tree-outbox"); }

  /** Progress lines are best effort: a missed one costs a log line, not the result. */
  async update(ref: TreeRef, job: Job, update: CardUpdate): Promise<void> {
    const msg = progressLine(job, update);
    if (!msg) return;
    try {
      await this.api.call("POST", runPath(ref.tree, ref.node, "log"), { msg: msg.slice(0, 2000) });
    } catch (error) {
      this.log(`${ref.tree}/${ref.node}: log failed: ${(error as Error).message}`);
    }
  }

  async opened(ref: TreeRef, job: Job, pr: Parameters<TreeJobObserver["opened"]>[2]): Promise<void> {
    const response = pr.summary.trim().slice(0, 20_000) || `Opened ${pr.url}.`;
    const diff = await this.diffFor(ref, response).catch(error => {
      this.log(`${ref.tree}/${ref.node}: no comparison: ${(error as Error).message}`);
      return null;
    });
    await this.report({ tree: ref.tree, node: ref.node, body: {
      status: "built", response,
      run: { issue: pr.issueNumber, issueUrl: pr.issueUrl, branch: pr.branch, commit: pr.sha, pr: pr.number, prUrl: pr.url },
      ...(diff ? { diff } : {}),
    } });
  }

  async ended(ref: TreeRef, _job: Job, outcome: Parameters<TreeJobObserver["ended"]>[2]): Promise<void> {
    await this.report({ tree: ref.tree, node: ref.node, body: {
      status: "failed", response: outcome.reason.trim().slice(0, 20_000) || "isobot couldn't build this turn.",
      run: { issue: outcome.issueNumber, issueUrl: outcome.issueUrl },
    } });
  }

  /** For a replay: how this response differs from the replayed turn's. */
  private async diffFor(ref: TreeRef, response: string): Promise<string[] | null> {
    const { nodes } = await this.api.must<{ nodes: TreeNode[] }>("GET", `/api/tree/trees/${ref.tree}`);
    const node = nodes.find(n => n.id === ref.node);
    const replayed = node?.replays ? nodes.find(n => n.id === node.replays) : undefined;
    if (!node || !replayed?.response?.trim()) return null;
    if (this.deps.diff) {
      try {
        const lines = cleanDiff(await this.deps.diff({ label: node.label, before: replayed.response, after: response }));
        if (lines) return lines;
      } catch (error) {
        this.log(`${ref.tree}/${ref.node}: comparison from Claude failed, using a line diff: ${(error as Error).message}`);
      }
    }
    return plainDiff(replayed.response, response);
  }

  /** Saved first, then sent; flush() sends whatever an earlier try couldn't. */
  private async report(report: Report): Promise<void> {
    mkdirSync(this.outbox, { recursive: true });
    const name = `${Date.now().toString().padStart(15, "0")}-${String(this.seq++).padStart(4, "0")}-${report.tree}--${report.node}.json`;
    writeJson(path.join(this.outbox, name), report);
    await this.flush();
  }

  /** Sends saved reports in order. A 4xx is final (the node was sent again, or deleted); anything else waits for the next flush. */
  flush(): Promise<void> {
    this.flushing ??= this.flushOnce().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  private async flushOnce(): Promise<void> {
    for (const name of safeList(this.outbox).filter(n => n.endsWith(".json")).sort()) {
      const file = path.join(this.outbox, name);
      let report: Report;
      try { report = JSON.parse(readFileSync(file, "utf8")) as Report; } catch { rmSync(file, { force: true }); continue; }
      try {
        const result = await this.api.call("POST", runPath(report.tree, report.node, "done"), report.body);
        if (!result.ok) this.log(`${report.tree}/${report.node}: the Worker refused the result (${result.status}): ${result.error}`);
        else this.log(`${report.tree}/${report.node} → ${String(report.body.status)}`);
        rmSync(file, { force: true });
      } catch (error) {
        this.log(`${report.tree}/${report.node}: reporting failed, retrying: ${(error as Error).message}`);
        return;
      }
    }
  }
}
