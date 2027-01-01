import type { CiFailure, CiFailures } from "./ciErrors.js";
import { Octokit } from "@octokit/rest";
import { closesIssue, itemSource, type BoardItem } from "./dashboard.js";
import type { PullDetails } from "./chatTools.js";
import type { Labels } from "./config.js";
import { tokenAuth, type GitHubAuth } from "./githubApp.js";
import { RUNNER_MARKER } from "./notes.js";
import type { SweepRepoData } from "./prSweep.js";

/**
 * GitHub merge refusals that clear up on their own: a required check that hasn't reported (or finished) for the
 * commit yet, though every run isobot saw was green, or another PR merging into the base the same moment.
 * GitHub words it per check ("… check "CI" is queued") or as a count ("3 of 6 required status checks are in progress").
 */
export const MERGE_RACE = /required status checks?\b.*\b((is|are) (in progress|queued|expected|pending|waiting)|have not succeeded)|base branch was modified/i;

export interface Issue {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: "open" | "closed";
  url: string;
  author: string;
  /** When it was opened (ISO), when GitHub said. */
  createdAt?: string;
  /** When it was closed (ISO), for a closed issue. */
  closedAt?: string;
  /** Why it was closed: completed, not_planned, duplicate (GitHub's state_reason). */
  stateReason?: string;
  /** True when this "issue" is a pull request (GitHub's issues API returns both). */
  pullRequest?: boolean;
}

/** GitHub's issue close reasons. "duplicate" is newer than the Octokit types; closeIssue falls back to not_planned where it's refused. */
export type CloseReason = "completed" | "not_planned" | "duplicate";

export interface PullRequest {
  number: number;
  url: string;
  state: "open" | "closed";
  merged: boolean;
  headSha: string;
  mergeCommitSha: string | null;
  /** False when it conflicts with its base; null while GitHub is still working it out (or unknown). */
  mergeable?: boolean | null;
  /** GitHub's `mergeable_state`: "behind" when branch protection wants it up to date with its base first. */
  mergeableState?: string;
  /** The head branch, and the repository it lives in (`owner/repo`; another one for a fork). */
  headRef?: string;
  headRepo?: string | null;
  /** The branch it merges into: usually the default branch, but a PR can target another one (screentime.md's `cloud`). */
  baseRef?: string;
}

export type CiState = "success" | "pending" | "failure" | "none";

export interface MergedPull {
  number: number;
  title: string;
  headRef: string;
  mergeCommitSha: string | null;
  mergedAt: string;
}

/** A GitHub Actions run, as the Play train follows it. */
export interface WorkflowRun {
  id: number;
  /** The run's display title (its run-name). */
  name: string;
  status: string;
  conclusion: string | null;
  headSha: string;
  url: string;
  createdAt: string;
  /** When the run last changed: for a completed run, about when it ended. */
  updatedAt?: string;
}

/** What changed between two commits: the head's SHA, the commits (oldest first) and the files, or null when too many to list. */
export interface Comparison {
  head: string;
  commits: { sha: string; message: string }[];
  files: string[] | null;
}

export interface IssueComment {
  id: number;
  author: string;
  body: string;
}

const LABEL_COLORS: Record<keyof Labels, string> = {
  proposed: "c5def5", ready: "0e8a16", building: "fbca04", review: "1d76db",
  failed: "b60205", ship: "5319e7", stop: "000000", auto: "0b7285", cleanup: "d4c5f9", content: "bfdadc", land: "0e8a16", hotfix: "d93f0b",
};

export const LABEL_DESCRIPTIONS: Record<keyof Labels, string> = {
  proposed: "isobot proposal: add the ready label to approve a build",
  ready: "Approved for isobot to build",
  building: "isobot is working on this",
  review: "isobot opened a PR that needs a human decision",
  failed: "isobot could not finish; see the latest comment",
  ship: "Approve isobot to run the ship (App Store) step",
  stop: "Stop isobot from touching this issue",
  auto: "From the owner: isobot may take it end to end (only counts when the owner adds it)",
  cleanup: "Dismiss: isobot removes its local workspaces, strips its labels and closes the issue",
  content: "Website content from isobot's SEO research: builds and merges under the site's content policy",
  land: "On a PR: isobot takes it over, updates it, fixes checks and CI, and merges under the usual gates",
  hotfix: "Urgent fix for the live app: ships in the release train's fast lane (no daily wait, no beta soak)",
};

/** The subset of GitHub the runner needs; an interface so tests can fake it. */
/** A GitHub secret-scanning alert, without the secret. */
export interface SecretAlert { number: number; type: string; url: string; publiclyLeaked: boolean; createdAt: string; locations: string[] }

export interface GitHubApi {
  /** Login of the token's owner: the identity isobot acts as, and a trusted author. */
  viewer(): Promise<string>;
  /**
   * Every account that is isobot's own: the token's login, and with a GitHub App also the owner it acts for. Today's
   * single-token setup is one account playing both parts (the owner approves; the runner writes leases and proposals).
   */
  identities(): Promise<string[]>;
  defaultBranch(owner: string, repo: string): Promise<string>;
  issueComments(owner: string, repo: string, number: number): Promise<IssueComment[]>;
  /** Numbers of the issues and PRs in the repository with a comment created or edited at or after `since` (ISO time). */
  commentedSince(owner: string, repo: string, since: string): Promise<Set<number>>;
  /** Who most recently added `label` to the issue, or null if no such event exists. */
  labeledBy(owner: string, repo: string, number: number, label: string): Promise<string | null>;
  /**
   * The most recent event that added `label`: who added it and the event's id. Two runners that answer one approval
   * read the same id, which is how their claims find each other (Pipeline.claim).
   */
  labeled(owner: string, repo: string, number: number, label: string): Promise<{ by: string | null; event: number } | null>;
  isPublic(owner: string, repo: string): Promise<boolean>;
  /** Open secret-scanning alerts (never the secret itself); null when the repository has secret scanning off. */
  secretScanningAlerts(owner: string, repo: string): Promise<SecretAlert[] | null>;
  issuesWithLabel(owner: string, repo: string, label: string): Promise<Issue[]>;
  /** Open pull requests with this label, read as issues (title, body, labels, author). */
  pullsWithLabel(owner: string, repo: string, label: string): Promise<Issue[]>;
  /** PRs merged at or after `since` (ISO time), newest first: the last 100 closed PRs, so a few days' worth at most. */
  mergedPulls?(owner: string, repo: string, since: string): Promise<MergedPull[]>;
  openIssues(owner: string, repo: string, since?: string): Promise<Issue[]>;
  /** Open and closed issues (no PRs) updated since `since`, newest first, at most `limit`. */
  recentIssues(owner: string, repo: string, since: string, limit?: number): Promise<Issue[]>;
  issue(owner: string, repo: string, number: number): Promise<Issue>;
  addLabels(owner: string, repo: string, number: number, labels: string[]): Promise<void>;
  removeLabel(owner: string, repo: string, number: number, label: string): Promise<void>;
  /** Posts a runner comment and returns its id. */
  comment(owner: string, repo: string, number: number, body: string): Promise<number>;
  /** Rewrites a runner comment (claim lease renewals). */
  updateComment(owner: string, repo: string, commentId: number, body: string): Promise<void>;
  deleteComment(owner: string, repo: string, commentId: number): Promise<void>;
  createIssue(owner: string, repo: string, title: string, body: string, labels: string[]): Promise<Issue>;
  closeIssue(owner: string, repo: string, number: number, reason?: CloseReason): Promise<void>;
  /** Rewrites an issue's title and body. */
  editIssue(owner: string, repo: string, number: number, title: string, body: string): Promise<void>;
  findPull(owner: string, repo: string, branch: string): Promise<PullRequest | null>;
  pull(owner: string, repo: string, number: number): Promise<PullRequest>;
  createPull(owner: string, repo: string, input: { head: string; base: string; title: string; body: string }): Promise<PullRequest>;
  updatePull(owner: string, repo: string, number: number, body: string): Promise<void>;
  /** Closes a PR without merging it. */
  closePull(owner: string, repo: string, number: number): Promise<void>;
  ciState(owner: string, repo: string, sha: string): Promise<CiState>;
  /** Each check run and commit status on a commit with its result, for the final review. Optional for fakes. */
  ciJobs?(owner: string, repo: string, sha: string): Promise<{ name: string; conclusion: string }[]>;
  /** The failing checks on a commit with their logs (ciErrors.ts), for the builder; `logs` false leaves the logs out. Optional for fakes. */
  ciFailures?(owner: string, repo: string, sha: string, logs?: boolean): Promise<CiFailures>;
  /** The failing jobs of one Actions run; null when the run came from a fork, whose logs strangers write. */
  runFailures?(owner: string, repo: string, runId: number): Promise<CiFailures | null>;
  /** Runs a finished Actions run's failed jobs again. */
  rerunFailed?(owner: string, repo: string, runId: number): Promise<void>;
  merge(owner: string, repo: string, number: number, sha: string, title: string): Promise<string>;
  /**
   * Merges the base branch into the PR's branch on GitHub ("Update branch"), only if its head is still `headSha`.
   * Optional for fakes; without it the fast path leaves a PR that is behind to the full path.
   */
  updateBranch?(owner: string, repo: string, number: number, headSha: string): Promise<void>;
  ensureLabels(owner: string, repo: string, labels: Labels): Promise<void>;
  /** The commit the site's newest successful production deploy shipped, or null when there is none. */
  latestDeploy(owner: string, repo: string, deploy: DeploySignal): Promise<string | null>;
  /** Whether `head` contains `base` (the same commit, or a descendant of it). */
  contains(owner: string, repo: string, base: string, head: string): Promise<boolean>;
  /** Commits and files from `base` to `head` (SHAs or branch names). */
  compare?(owner: string, repo: string, base: string, head: string): Promise<Comparison>;
  /** Tags whose name starts with `prefix` ("android/v"), each with the commit it points at (annotated tags peeled). */
  tagCommits?(owner: string, repo: string, prefix: string): Promise<{ name: string; sha: string }[]>;
  /** The files one commit changed (against its first parent), or null past GitHub's 300-file list. */
  changedFiles?(owner: string, repo: string, sha: string): Promise<string[] | null>;
  /** The full SHA of a commit (a short SHA, tag or branch); throws if the repo has no such commit. */
  commitSha?(owner: string, repo: string, ref: string): Promise<string>;
  /** Whether an issue is closed, and the commits that fixed it (reporter release discovery, reporterDiscovery.ts). */
  issueFix?(owner: string, repo: string, number: number): Promise<IssueFix>;
  /** Starts a workflow_dispatch run of `workflow` (its file name) on `ref`. */
  dispatchWorkflow?(owner: string, repo: string, workflow: string, ref: string, inputs: Record<string, string>): Promise<void>;
  /** Dispatched runs of `workflow` created at or after `since`, newest first. */
  workflowRuns?(owner: string, repo: string, workflow: string, since: string): Promise<WorkflowRun[]>;
  workflowRun?(owner: string, repo: string, id: number): Promise<WorkflowRun>;
  /** Names of a run's artifacts. */
  runArtifacts?(owner: string, repo: string, id: number): Promise<string[]>;
  /** Paths a PR changed (at most 300). */
  pullFiles?(owner: string, repo: string, number: number): Promise<string[]>;
  /** A file at a ref. */
  fileAt?(owner: string, repo: string, ref: string, file: string): Promise<Buffer>;
  /** Every file path in the tree at a ref (i18n.ts finds string resources with it). */
  treePaths?(owner: string, repo: string, ref: string): Promise<string[]>;
  /** Creates `branch` from `base` (a SHA) with one commit that writes `files`; returns the commit's SHA. */
  commitFiles?(owner: string, repo: string, branch: string, base: string, message: string, files: { path: string; content: string }[]): Promise<string>;
}

/** How an issue was closed, and what fixed it (release discovery, reporterDiscovery.ts). */
export interface IssueFix {
  state: "open" | "completed" | "not_planned";
  closedAt: string | null;
  /** Merge commits of the merged PRs that closed it, or the commit that closed it. */
  commits: string[];
  /** Closed as a duplicate (GitHub's reason, or a "Duplicate of #n" note), even where GitHub only took not_planned. */
  duplicate?: boolean;
  /** The issue in the same repo it duplicates: GitHub's duplicate mark, or a "Duplicate of #n" comment by the owner, a collaborator or a bot. */
  duplicateOf?: number;
  /**
   * When nothing is linked: changes that mention the issue and were in before it closed (merged PRs of the same repo
   * that refer to it, commits whose message does). A guess, so the staff channel is told where it came from.
   */
  mentioned?: { commits: string[]; from: string[] };
}

const ISSUE_FIX_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issue(number: $number) {
      state stateReason closedAt
      closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { merged mergeCommit { oid } } }
      timelineItems(last: 60, itemTypes: [CLOSED_EVENT, MARKED_AS_DUPLICATE_EVENT, CROSS_REFERENCED_EVENT, REFERENCED_EVENT]) {
        nodes {
          __typename
          ... on ClosedEvent { closer { __typename ... on PullRequest { merged mergeCommit { oid } } ... on Commit { oid } } }
          ... on MarkedAsDuplicateEvent { isCrossRepository canonical { __typename ... on Issue { number } } }
          ... on CrossReferencedEvent { isCrossRepository source { __typename ... on PullRequest { number merged mergedAt mergeCommit { oid } } } }
          ... on ReferencedEvent { isCrossRepository commit { oid committedDate } }
        }
      }
      comments(last: 10) { nodes { body authorAssociation author { __typename } } }
    }
  }
}`;

type FixTimelineNode = {
  __typename: string;
  closer?: { __typename: string; merged?: boolean; mergeCommit?: { oid: string } | null; oid?: string } | null;
  isCrossRepository?: boolean;
  canonical?: { __typename: string; number?: number } | null;
  source?: { __typename: string; number?: number; merged?: boolean; mergedAt?: string | null; mergeCommit?: { oid: string } | null } | null;
  commit?: { oid: string; committedDate: string } | null;
};

interface IssueFixQuery {
  repository: { nameWithOwner: string; issue: {
    state: "OPEN" | "CLOSED"; stateReason: string | null; closedAt: string | null;
    closedByPullRequestsReferences: { nodes: ({ merged: boolean; mergeCommit: { oid: string } | null } | null)[] } | null;
    timelineItems: { nodes: (FixTimelineNode | null)[] } | null;
    comments: { nodes: ({ body: string; authorAssociation: string; author: { __typename: string } | null } | null)[] } | null;
  } | null } | null;
}

/** A change counts as in before the close if it landed by then (an hour's slack: the close often follows the merge by seconds, in either order). */
const MENTION_SLACK_MS = 60 * 60_000;

/** Reads an IssueFix out of the GraphQL answer (exported for tests). */
export function parseIssueFix(issue: NonNullable<NonNullable<IssueFixQuery["repository"]>["issue"]>): IssueFix {
  if (issue.state === "OPEN") return { state: "open", closedAt: null, commits: [] };
  const commits = new Set<string>();
  for (const pr of issue.closedByPullRequestsReferences?.nodes ?? []) if (pr?.merged && pr.mergeCommit?.oid) commits.add(pr.mergeCommit.oid);
  const nodes = (issue.timelineItems?.nodes ?? []).filter((n): n is FixTimelineNode => Boolean(n));
  // The last close is the one that counts: a PR merged with "Fixes #n", or a commit pushed with it.
  const closer = nodes.filter(n => n.__typename === "ClosedEvent").at(-1)?.closer;
  if (closer?.__typename === "PullRequest" && closer.merged && closer.mergeCommit?.oid) commits.add(closer.mergeCommit.oid);
  if (closer?.__typename === "Commit" && closer.oid) commits.add(closer.oid);

  const marked = nodes.filter(n => n.__typename === "MarkedAsDuplicateEvent" && !n.isCrossRepository && n.canonical?.__typename === "Issue").at(-1)?.canonical?.number;
  // isobot's builder (and people) close duplicates with a "Duplicate of #n" comment, which GitHub doesn't turn into a mark.
  const trusted = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
  const noted = (issue.comments?.nodes ?? []).filter(c => c && (trusted.has(c.authorAssociation) || c.author?.__typename === "Bot"))
    .map(c => /^\s*duplicate of #(\d+)\b/im.exec(c!.body)?.[1]).filter(Boolean).at(-1);
  const duplicateOf = marked ?? (noted ? Number(noted) : undefined);
  const duplicate = issue.stateReason === "DUPLICATE" || (duplicateOf !== undefined && !commits.size);

  const fix: IssueFix = {
    state: duplicate || issue.stateReason === "NOT_PLANNED" ? "not_planned" : "completed",
    closedAt: issue.closedAt, commits: [...commits],
    ...duplicate ? { duplicate: true } : {},
    ...duplicateOf !== undefined ? { duplicateOf } : {},
  };
  if (fix.state === "completed" && !commits.size) {
    const by = (Date.parse(issue.closedAt ?? "") || Date.now()) + MENTION_SLACK_MS;
    const mentioned = { commits: [] as string[], from: [] as string[] };
    for (const n of nodes) {
      if (n.isCrossRepository) continue;
      const pr = n.__typename === "CrossReferencedEvent" ? n.source : null;
      if (pr?.__typename === "PullRequest" && pr.merged && pr.mergeCommit?.oid && Date.parse(pr.mergedAt ?? "") <= by && !mentioned.commits.includes(pr.mergeCommit.oid)) {
        mentioned.commits.push(pr.mergeCommit.oid);
        mentioned.from.push(`PR #${pr.number}`);
      }
      if (n.__typename === "ReferencedEvent" && n.commit && Date.parse(n.commit.committedDate) <= by && !mentioned.commits.includes(n.commit.oid)) {
        mentioned.commits.push(n.commit.oid);
        mentioned.from.push(`commit ${n.commit.oid.slice(0, 9)}`);
      }
    }
    if (mentioned.commits.length) fix.mentioned = mentioned;
  }
  return fix;
}

/** How a site's production deploys show up on GitHub: a workflow's push runs, or a deployment environment. */
export type DeploySignal = { workflow: string; environment?: never } | { environment: string; workflow?: never };

type HookOptions = { method?: string; headers?: Record<string, string> } & Record<string, unknown>;

/** Whether `login` is one of isobot's own accounts (GitHubApi.identities): the owner, or the app acting for them. */
export async function isOwnLogin(github: Pick<GitHubApi, "identities">, login: string): Promise<boolean> {
  return (await github.identities()).some(own => own.toLowerCase() === login.toLowerCase());
}

/** The account a request is about, for picking a GitHub App installation's token: its owner/org parameter or URL. */
export function requestOwner(options: HookOptions): string | undefined {
  for (const key of ["owner", "org", "username"] as const) {
    const value = options[key];
    if (typeof value === "string" && value) return value;
  }
  const match = /\/(?:repos|orgs|users)\/([^/{?]+)/.exec(String(options.url ?? ""));
  return match ? decodeURIComponent(match[1]) : undefined;
}

/** The repository a request is about, by parameter or URL: a transferred one needs its new account's token. */
export function requestRepo(options: HookOptions): string | undefined {
  if (typeof options.repo === "string" && options.repo) return options.repo;
  const match = /\/repos\/[^/{?]+\/([^/{?]+)/.exec(String(options.url ?? ""));
  return match ? decodeURIComponent(match[1]) : undefined;
}

/** Responses kept for conditional requests (polling touches a few hundred URLs). */
const MAX_CACHED_RESPONSES = 1000;
/** Larger responses (a big paginated page) are fetched in full each time rather than kept in memory. */
const MAX_CACHED_BYTES = 2_000_000;

export class GitHub implements GitHubApi {
  private octokit: Octokit;
  private auth: GitHubAuth;
  /**
   * Repository id → owner and name. GitHub links a list's later pages as /repositories/<id>/..., without them, so
   * those of the first page's request are noted from its Link header and the next pages get the same account's token.
   */
  private repositoryOwners = new Map<string, { owner: string; repo?: string }>();
  private branches = new Map<string, string>();
  private visibility = new Map<string, boolean>();
  /** Current owner per configured repo, refreshed every 30 minutes so a transfer is noticed without a restart. */
  private owners = new Map<string, { login: string; at: number }>();

  /**
   * Conditional requests: the last response to each GET, by URL and Accept header, with its ETag. Most of the runner's
   * polling (labels every minute, each open PR's state and comments) finds nothing new; sent with If-None-Match, GitHub
   * answers 304 and doesn't count it against the hourly rate limit, and the cached response stands in. Least recently
   * used entries go first; very large responses aren't kept. The cache keeps and hands out copies: Octokit's paginate
   * rewrites the response it gets in place, and on a cached one that cut a list of checks down to its first.
   */
  private etags = new Map<string, { etag: string; response: unknown }>();
  /** Requests since the last hourly log line: sent, and answered 304 from the cache. */
  private counts = { sent: 0, notModified: 0, since: Date.now(), routes: new Map<string, number>() };

  constructor(
    auth: string | GitHubAuth,
    sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
    /** For tests: the fetch Octokit uses. */
    fetchImpl?: typeof fetch,
  ) {
    this.auth = typeof auth === "string" ? tokenAuth(auth) : auth;
    this.octokit = new Octokit({
      userAgent: "isobot-runner/0.1", request: { timeout: 30_000, ...(fetchImpl ? { fetch: fetchImpl } : {}) },
      // Octokit logs every non-2xx answer as an error, 304s included: those are the cache working, not failures.
      log: { debug: () => {}, info: () => {}, warn: console.warn, error: (message: string, ...rest: unknown[]) => { if (!/ - 304 with id /.test(String(message))) console.error(message, ...rest); } },
    });
    // Loosely typed: the hook passes Octokit's endpoint options through unchanged.
    type Send = (options: HookOptions) => Promise<{ headers?: Record<string, string>; data?: unknown }>;
    this.octokit.hook.wrap("request", async (send, raw) => {
      const request = send as unknown as Send;
      const options = raw as unknown as HookOptions;
      // Each request carries the token for the account it's about (a GitHub App has one installation per account).
      const named = requestOwner(options);
      const about = named ? { owner: named, repo: requestRepo(options) }
        : this.repositoryOwners.get(/\/repositories\/(\d+)\//.exec(String(options.url ?? ""))?.[1] ?? "");
      options.headers = { ...options.headers, authorization: `token ${await this.auth.token(about?.owner, about?.repo)}` };
      const learn = (response: unknown) => {
        const link = (response as { headers?: Record<string, string> }).headers?.link;
        if (!about || !link) return;
        for (const match of link.matchAll(/\/repositories\/(\d+)\//g)) this.repositoryOwners.set(match[1], about);
      };
      const method = String(options.method ?? "GET").toUpperCase();
      const route = `${method} ${String(options.url ?? "")}`;
      this.count(route);
      if (method !== "GET") return retrying(request, options) as never;
      const endpoint = this.octokit.request.endpoint.parse(options as never) as { url: string; headers: Record<string, string> };
      const key = `${endpoint.url}\0${endpoint.headers.accept ?? ""}`;
      const cached = this.etags.get(key);
      if (cached) {
        this.etags.delete(key);
        this.etags.set(key, cached);
        options.headers = { ...options.headers, "if-none-match": cached.etag };
      }
      try {
        const response = await retrying(request, options);
        learn(response);
        const etag = (response as { headers?: Record<string, string> }).headers?.etag;
        if (etag && JSON.stringify((response as { data?: unknown }).data ?? "").length <= MAX_CACHED_BYTES) {
          this.etags.set(key, { etag, response: structuredClone(response) });
          while (this.etags.size > MAX_CACHED_RESPONSES) this.etags.delete(this.etags.keys().next().value!);
        }
        return response as never;
      } catch (error) {
        if ((error as { status?: number }).status === 304 && cached) {
          this.counts.notModified++;
          this.uncount(route);
          learn(cached.response);
          return structuredClone(cached.response) as never;
        }
        throw error;
      }
    });
    // Retry transient failures. Writes (create issue/PR/comment, merge) may have happened before a 5xx
    // or a dropped connection, so they retry only when GitHub explicitly rate-limited the request.
    const retrying = async (request: Send, options: HookOptions) => {
      const idempotent = !["POST", "PATCH", "PUT", "DELETE"].includes(String(options.method).toUpperCase());
      for (let attempt = 0; ; attempt++) {
        try {
          return await request(options);
        } catch (error) {
          const status = (error as { status?: number }).status;
          const headers = ((error as { response?: { headers?: Record<string, string> } }).response?.headers) ?? {};
          const rateLimited = status === 429 || (status === 403 && (headers["x-ratelimit-remaining"] === "0" || Boolean(headers["retry-after"])));
          // A name that didn't resolve means nothing reached GitHub, so even a write is safe to send again.
          const unsent = isDnsFailure(error);
          const retryable = rateLimited || unsent || (idempotent && (status === undefined || status >= 500));
          if (!retryable || attempt >= 3) throw error;
          const reset = Number(headers["x-ratelimit-reset"]) * 1000 - Date.now();
          const wait = Number(headers["retry-after"]) * 1000 || (Number.isFinite(reset) && reset > 0 ? reset : 2000 * 3 ** attempt);
          if (wait > 120_000) throw error;
          await sleep(wait);
        }
      }
    };
  }

  /** Counts a request by route template, and once an hour logs how many cost the rate limit and where they went. */
  private count(route: string): void {
    this.counts.sent++;
    this.counts.routes.set(route, (this.counts.routes.get(route) ?? 0) + 1);
    if (Date.now() - this.counts.since < 3_600_000) return;
    const { sent, notModified, routes } = this.counts;
    const top = [...routes].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([r, n]) => `${r} ${n}`).join(", ");
    console.log(`[github] last hour: ${sent} requests, ${notModified} answered "not modified" (free), ${sent - notModified} counted against the rate limit; counted by route: ${top}`);
    this.counts = { sent: 0, notModified: 0, since: Date.now(), routes: new Map() };
  }

  /** A request that turned out free (304) doesn't count toward its route. */
  private uncount(route: string): void {
    const n = (this.counts.routes.get(route) ?? 1) - 1;
    if (n > 0) this.counts.routes.set(route, n); else this.counts.routes.delete(route);
  }

  /** Requests since the last hourly log line, and how many were 304s (for tests and status). */
  requestStats(): { sent: number; notModified: number } {
    return { sent: this.counts.sent, notModified: this.counts.notModified };
  }

  async labeledBy(owner: string, repo: string, number: number, label: string): Promise<string | null> {
    return (await this.labeled(owner, repo, number, label))?.by ?? null;
  }

  async labeled(owner: string, repo: string, number: number, label: string): Promise<{ by: string | null; event: number } | null> {
    const events = await this.octokit.paginate(this.octokit.issues.listEvents, { owner, repo, issue_number: number, per_page: 100 });
    const match = events.filter(e => e.event === "labeled" && (e as { label?: { name?: string } }).label?.name?.toLowerCase() === label.toLowerCase()).at(-1);
    return match ? { by: match.actor?.login ?? null, event: match.id } : null;
  }

  async secretScanningAlerts(owner: string, repo: string): Promise<SecretAlert[] | null> {
    let data: { number: number; secret_type_display_name?: string; secret_type?: string; html_url: string; publicly_leaked?: boolean; created_at: string }[];
    try {
      ({ data } = await this.octokit.request("GET /repos/{owner}/{repo}/secret-scanning/alerts", { owner, repo, state: "open", per_page: 100, hide_secret: true }) as { data: typeof data });
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
    return Promise.all(data.map(async a => {
      const { data: locations } = await this.octokit.request("GET /repos/{owner}/{repo}/secret-scanning/alerts/{alert_number}/locations", { owner, repo, alert_number: a.number, per_page: 3 })
        .catch(() => ({ data: [] })) as { data: { details?: { path?: string; start_line?: number } }[] };
      return {
        number: a.number, type: a.secret_type_display_name ?? a.secret_type ?? "secret", url: a.html_url,
        publiclyLeaked: Boolean(a.publicly_leaked), createdAt: a.created_at,
        locations: locations.map(l => l.details?.path ? `${l.details.path}${l.details.start_line ? `:${l.details.start_line}` : ""}` : "").filter(Boolean),
      };
    }));
  }

  /** The repo's owner as GitHub has it now: differs from `owner` after a transfer, which GitHub redirects. */
  async currentOwner(owner: string, repo: string): Promise<string> {
    const key = `${owner}/${repo}`.toLowerCase();
    const cached = this.owners.get(key);
    if (cached && Date.now() - cached.at < 30 * 60_000) return cached.login;
    const { data } = await this.octokit.repos.get({ owner, repo });
    this.owners.set(key, { login: data.owner.login, at: Date.now() });
    return data.owner.login;
  }

  async isPublic(owner: string, repo: string): Promise<boolean> {
    const key = `${owner}/${repo}`.toLowerCase();
    if (!this.visibility.has(key)) {
      const { data } = await this.octokit.repos.get({ owner, repo });
      this.visibility.set(key, !data.private);
    }
    return this.visibility.get(key)!;
  }

  async viewer(): Promise<string> {
    // A GitHub App's installation token can't ask who it is (GET /user): the app knows its bot's login.
    if (this.auth.login) return this.auth.login;
    const { data } = await this.octokit.users.getAuthenticated();
    return data.login;
  }

  async identities(): Promise<string[]> {
    const viewer = await this.viewer();
    return this.auth.ownerLogin && this.auth.ownerLogin.toLowerCase() !== viewer.toLowerCase() ? [this.auth.ownerLogin, viewer] : [viewer];
  }

  async issueComments(owner: string, repo: string, number: number): Promise<IssueComment[]> {
    const data = await this.octokit.paginate(this.octokit.issues.listComments, { owner, repo, issue_number: number, per_page: 100 });
    return data.map(comment => ({ id: comment.id, author: comment.user?.login ?? "unknown", body: comment.body ?? "" }));
  }

  async commentedSince(owner: string, repo: string, since: string): Promise<Set<number>> {
    const data = await this.octokit.paginate(this.octokit.issues.listCommentsForRepo, { owner, repo, since, sort: "updated", direction: "asc", per_page: 100 });
    return new Set(data.map(comment => Number(comment.issue_url.split("/").pop())).filter(Number.isInteger));
  }

  async defaultBranch(owner: string, repo: string): Promise<string> {
    const key = `${owner}/${repo}`;
    if (!this.branches.has(key)) {
      const { data } = await this.octokit.repos.get({ owner, repo });
      this.branches.set(key, data.default_branch);
    }
    return this.branches.get(key)!;
  }

  async issuesWithLabel(owner: string, repo: string, label: string): Promise<Issue[]> {
    const data = await this.octokit.paginate(this.octokit.issues.listForRepo, { owner, repo, labels: label, state: "open", per_page: 100 });
    return data.filter(item => !item.pull_request).map(item => toIssue(owner, repo, item));
  }

  async mergedPulls(owner: string, repo: string, since: string): Promise<MergedPull[]> {
    const { data } = await this.octokit.pulls.list({ owner, repo, state: "closed", sort: "updated", direction: "desc", per_page: 100 });
    return data.filter(pull => pull.merged_at && pull.merged_at >= since)
      .map(pull => ({ number: pull.number, title: pull.title, headRef: pull.head.ref, mergeCommitSha: pull.merge_commit_sha ?? null, mergedAt: pull.merged_at! }));
  }

  async pullsWithLabel(owner: string, repo: string, label: string): Promise<Issue[]> {
    const data = await this.octokit.paginate(this.octokit.issues.listForRepo, { owner, repo, labels: label, state: "open", per_page: 100 });
    return data.filter(item => item.pull_request).map(item => toIssue(owner, repo, item));
  }

  async openIssues(owner: string, repo: string, since?: string): Promise<Issue[]> {
    const data = await this.octokit.paginate(this.octokit.issues.listForRepo, {
      owner, repo, state: "open", per_page: 100, sort: "created", direction: "desc", ...(since ? { since } : {}),
    });
    return data.filter(item => !item.pull_request).map(item => toIssue(owner, repo, item));
  }

  async recentIssues(owner: string, repo: string, since: string, limit = 300): Promise<Issue[]> {
    const out: Issue[] = [];
    for await (const page of this.octokit.paginate.iterator(this.octokit.issues.listForRepo, {
      owner, repo, state: "all", per_page: 100, sort: "updated", direction: "desc", since,
    })) {
      for (const item of page.data) if (!item.pull_request) out.push(toIssue(owner, repo, item));
      if (out.length >= limit) break;
    }
    return out.slice(0, limit);
  }

  async issue(owner: string, repo: string, number: number): Promise<Issue> {
    const { data } = await this.octokit.issues.get({ owner, repo, issue_number: number });
    return toIssue(owner, repo, data);
  }

  async addLabels(owner: string, repo: string, number: number, labels: string[]): Promise<void> {
    await this.octokit.issues.addLabels({ owner, repo, issue_number: number, labels });
  }

  async removeLabel(owner: string, repo: string, number: number, label: string): Promise<void> {
    try {
      await this.octokit.issues.removeLabel({ owner, repo, issue_number: number, name: label });
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
    }
  }

  /** Every runner comment carries RUNNER_MARKER so it is never mistaken for a note from the owner. */
  async comment(owner: string, repo: string, number: number, body: string): Promise<number> {
    const { data } = await this.octokit.issues.createComment({ owner, repo, issue_number: number, body: `${body.slice(0, 64_000)}\n\n${RUNNER_MARKER}` });
    return data.id;
  }

  async updateComment(owner: string, repo: string, commentId: number, body: string): Promise<void> {
    await this.octokit.issues.updateComment({ owner, repo, comment_id: commentId, body: `${body.slice(0, 64_000)}\n\n${RUNNER_MARKER}` });
  }

  async deleteComment(owner: string, repo: string, commentId: number): Promise<void> {
    await this.octokit.issues.deleteComment({ owner, repo, comment_id: commentId });
  }

  /** A comment written on the owner's behalf (`runner say`): no runner marker, so it counts as a note. */
  async note(owner: string, repo: string, number: number, body: string): Promise<string> {
    const { data } = await this.octokit.issues.createComment({ owner, repo, issue_number: number, body: body.slice(0, 65_000) });
    return data.html_url;
  }

  async closeIssue(owner: string, repo: string, number: number, reason: CloseReason = "completed"): Promise<void> {
    try {
      await this.octokit.issues.update({ owner, repo, issue_number: number, state: "closed", state_reason: reason as "completed" });
    } catch (error) {
      if (reason !== "duplicate" || (error as { status?: number }).status !== 422) throw error;
      await this.octokit.issues.update({ owner, repo, issue_number: number, state: "closed", state_reason: "not_planned" });
    }
  }

  async editIssue(owner: string, repo: string, number: number, title: string, body: string): Promise<void> {
    await this.octokit.issues.update({ owner, repo, issue_number: number, title: title.slice(0, 250), body: body.slice(0, 65_000) });
  }

  async createIssue(owner: string, repo: string, title: string, body: string, labels: string[]): Promise<Issue> {
    const { data } = await this.octokit.issues.create({ owner, repo, title: title.slice(0, 250), body: body.slice(0, 65_000), labels });
    return toIssue(owner, repo, data);
  }

  async findPull(owner: string, repo: string, branch: string): Promise<PullRequest | null> {
    // The head filter needs the repo's current owner: after a transfer (codybontecou -> isolated-tech) the old
    // path still redirects, but `head=<old owner>:<branch>` matches nothing.
    const current = await this.currentOwner(owner, repo);
    const { data } = await this.octokit.pulls.list({ owner, repo, head: `${current}:${branch}`, state: "all", per_page: 5 });
    const latest = data.sort((a, b) => b.number - a.number)[0];
    return latest ? this.pull(owner, repo, latest.number) : null;
  }

  async pull(owner: string, repo: string, number: number): Promise<PullRequest> {
    const { data } = await this.octokit.pulls.get({ owner, repo, pull_number: number });
    return {
      number: data.number, url: data.html_url, state: data.state as "open" | "closed", merged: data.merged,
      headSha: data.head.sha, mergeCommitSha: data.merged ? data.merge_commit_sha : null, mergeable: data.mergeable, mergeableState: data.mergeable_state,
      // A branch in this same repo is reported under the name isobot uses for it, so a repo that moved to
      // another owner (same id) doesn't read as a fork.
      headRef: data.head.ref, headRepo: data.head.repo && data.head.repo.id === data.base.repo.id ? `${owner}/${repo}` : data.head.repo?.full_name ?? null,
      baseRef: data.base.ref,
    };
  }

  /** A file's bytes at a commit (e.g. a capture on the isobot/media branch), read with the runner's token. */
  async treePaths(owner: string, repo: string, ref: string): Promise<string[]> {
    const { data } = await this.octokit.git.getTree({ owner, repo, tree_sha: ref, recursive: "true" });
    return data.tree.filter(entry => entry.type === "blob" && entry.path).map(entry => entry.path!);
  }

  async fileAt(owner: string, repo: string, ref: string, file: string): Promise<Buffer> {
    const route = `https://api.github.com/repos/${owner}/${repo}/contents/${file.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`;
    const response = await fetch(route, {
      headers: { Authorization: `Bearer ${await this.auth.token(owner, repo)}`, Accept: "application/vnd.github.raw", "User-Agent": "isobot-runner/0.1" },
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`GitHub ${owner}/${repo}:${file} returned HTTP ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  /** A PR with the detail the staff chat shows (title, body, branches, draft). */
  async pullDetails(owner: string, repo: string, number: number): Promise<PullDetails> {
    const { data } = await this.octokit.pulls.get({ owner, repo, pull_number: number });
    return {
      number: data.number, url: data.html_url, title: data.title, body: data.body ?? "", state: data.state as "open" | "closed",
      merged: data.merged, draft: Boolean(data.draft), headSha: data.head.sha, headRef: data.head.ref, baseRef: data.base.ref,
      author: data.user?.login ?? "unknown",
    };
  }

  /** For the board (dashboard.ts): open issues and PRs, plus those closed since `closedSince`. */
  async boardItems(owner: string, repo: string, closedSince: string | null): Promise<BoardItem[]> {
    const [open, closed] = await Promise.all([
      this.octokit.paginate(this.octokit.issues.listForRepo, { owner, repo, state: "open", per_page: 100 }, (r, done) => {
        // Enough for a board; a repo with hundreds of open items shows its newest 300.
        if (r.data.length < 100 || r.data.length >= 300) done();
        return r.data;
      }),
      closedSince === null ? [] : this.octokit.issues.listForRepo({ owner, repo, state: "closed", since: closedSince, sort: "updated", direction: "desc", per_page: 100 }).then(r => r.data),
    ]);
    return [...open, ...closed.filter(item => item.closed_at && item.closed_at >= closedSince!)].map(item => {
      const labels = item.labels.map(label => typeof label === "string" ? label : label.name ?? "").filter(Boolean);
      return {
        repo: `${owner}/${repo}`,
        number: item.number,
        kind: item.pull_request ? "pr" as const : "issue" as const,
        title: item.title,
        url: item.html_url,
        state: item.state === "closed" ? "closed" as const : "open" as const,
        merged: Boolean(item.pull_request?.merged_at),
        draft: Boolean((item as { draft?: boolean }).draft),
        author: item.user?.login ?? "ghost",
        labels,
        comments: item.comments,
        createdAt: item.created_at,
        updatedAt: item.updated_at,
        closedAt: item.closed_at ?? null,
        // The body only feeds these two; it isn't sent to the board.
        source: itemSource(item.body, labels),
        ...item.pull_request ? { closes: closesIssue(item.body) } : {},
      };
    });
  }

  /** Everything the PR sweep needs for one repo (prSweep.ts), in one GraphQL query. */
  async sweepRepo(owner: string, repo: string): Promise<SweepRepoData> {
    const data = await this.octokit.graphql<SweepQuery>(SWEEP_QUERY, { owner, name: repo });
    const r = data.repository;
    return {
      pulls: r.open.nodes.map(pr => ({
        number: pr.number, title: pr.title, url: pr.url, branch: pr.headRefName,
        // GraphQL names an app `dependabot`; REST and the config say `dependabot[bot]`.
        author: pr.author ? `${pr.author.login}${pr.author.__typename === "Bot" ? "[bot]" : ""}` : "ghost",
        draft: pr.isDraft, createdAt: pr.createdAt, updatedAt: pr.updatedAt, mergeable: pr.mergeable,
        ci: rollupState(pr.commits.nodes[0]?.commit.statusCheckRollup?.state),
        labels: pr.labels.nodes.map(l => l.name),
        closes: pr.closingIssuesReferences.nodes.map(i => ({ number: i.number, state: i.state === "CLOSED" ? "closed" as const : "open" as const })),
      })),
      tags: r.refs.nodes.map(t => t.name),
      merged: r.merged.nodes.map(pr => ({ number: pr.number, title: pr.title, branch: pr.headRefName })),
    };
  }

  async openPulls(owner: string, repo: string): Promise<{ number: number; title: string; headRef: string; author: string; draft: boolean }[]> {
    const { data } = await this.octokit.pulls.list({ owner, repo, state: "open", per_page: 50 });
    return data.map(pr => ({ number: pr.number, title: pr.title, headRef: pr.head.ref, author: pr.user?.login ?? "unknown", draft: Boolean(pr.draft) }));
  }

  async createPull(owner: string, repo: string, input: { head: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const { data } = await this.octokit.pulls.create({ owner, repo, ...input, body: input.body.slice(0, 65_000) });
    return this.pull(owner, repo, data.number);
  }

  async updatePull(owner: string, repo: string, number: number, body: string): Promise<void> {
    await this.octokit.pulls.update({ owner, repo, pull_number: number, body: body.slice(0, 65_000) });
  }

  async closePull(owner: string, repo: string, number: number): Promise<void> {
    await this.octokit.pulls.update({ owner, repo, pull_number: number, state: "closed" });
  }

  async ciState(owner: string, repo: string, sha: string): Promise<CiState> {
    const [runs, statuses] = await Promise.all([
      this.octokit.paginate(this.octokit.checks.listForRef, { owner, repo, ref: sha, per_page: 100 }),
      this.octokit.repos.getCombinedStatusForRef({ owner, repo, ref: sha }),
    ]);
    const state = combineCi(
      runs.map(run => ({ status: run.status, conclusion: run.conclusion })),
      statuses.data.statuses.map(status => status.state),
    );
    if (state !== "success") return state;
    // A workflow's later jobs (`needs:`) get their checks only once the jobs before them finish, so every check listed
    // can have passed with more to come. The workflow's own suite says when it's done. Other apps' suites don't count:
    // an app that never reports on a commit leaves its suite queued for good.
    const suites = await this.octokit.paginate(this.octokit.checks.listSuitesForRef, { owner, repo, ref: sha, per_page: 100 });
    return suites.some(suite => suite.app?.slug === "github-actions" && suite.status !== "completed") ? "pending" : "success";
  }

  async ciJobs(owner: string, repo: string, sha: string): Promise<{ name: string; conclusion: string }[]> {
    const [runs, statuses] = await Promise.all([
      this.octokit.paginate(this.octokit.checks.listForRef, { owner, repo, ref: sha, per_page: 100 }),
      this.octokit.repos.getCombinedStatusForRef({ owner, repo, ref: sha }),
    ]);
    return [
      ...runs.map(run => ({ name: run.name, conclusion: run.conclusion ?? run.status })),
      ...statuses.data.statuses.map(status => ({ name: status.context, conclusion: status.state })),
    ];
  }

  async ciFailures(owner: string, repo: string, sha: string, logs = true): Promise<CiFailures> {
    const runs = await this.octokit.paginate(this.octokit.checks.listForRef, { owner, repo, ref: sha, per_page: 100 });
    const bad = runs.filter(run => run.status === "completed" && !OK_CONCLUSIONS.has(run.conclusion ?? ""));
    // A cancelled job was usually cut off by the one that failed; it only counts when nothing else did.
    const failed = bad.some(run => run.conclusion !== "cancelled") ? bad.filter(run => run.conclusion !== "cancelled") : bad;
    const pending = runs.filter(run => run.status !== "completed").length;
    const bare = (run: (typeof runs)[number]) => ({ id: run.id, name: run.name, conclusion: run.conclusion ?? "", url: run.html_url ?? "", runId: null, runner: null, steps: [], log: null, notes: [] });
    if (!logs) return { sha, failures: failed.map(bare), pending };
    const failures = await Promise.all(failed.slice(0, MAX_CI_LOGS).map(async run => {
      const annotations = run.output.annotations_count
        ? await this.octokit.checks.listAnnotations({ owner, repo, check_run_id: run.id, per_page: 20 }).then(r => r.data, () => []) : [];
      const notes = annotations.filter(a => a.annotation_level === "failure" && a.message && !/^Process completed with exit code/.test(a.message))
        .map(a => `${a.path && a.path !== ".github" ? `${a.path}:${a.start_line}: ` : ""}${a.message!.replace(/\s+/g, " ")}`);
      // An Actions check run and its job share an id.
      if (run.app?.slug === "github-actions") {
        const job = await this.octokit.actions.getJobForWorkflowRun({ owner, repo, job_id: run.id }).then(r => r.data, () => null);
        if (job) return { ...await this.ciFailure(owner, repo, job), notes };
      }
      const said = [run.output.title, run.output.summary].filter(Boolean).join(": ").replace(/\s+/g, " ").slice(0, 600);
      return { ...bare(run), notes: said ? [said, ...notes] : notes };
    }));
    return { sha, failures, pending };
  }

  async runFailures(owner: string, repo: string, runId: number): Promise<CiFailures | null> {
    const { data: run } = await this.octokit.actions.getWorkflowRun({ owner, repo, run_id: runId });
    if (run.head_repository?.id !== run.repository.id) return null;
    const jobs = await this.octokit.paginate(this.octokit.actions.listJobsForWorkflowRun, { owner, repo, run_id: runId, per_page: 100 });
    const failed = jobs.filter(job => job.status === "completed" && !OK_CONCLUSIONS.has(job.conclusion ?? "") && job.conclusion !== "cancelled");
    return {
      sha: run.head_sha, pending: jobs.filter(job => job.status !== "completed").length,
      failures: await Promise.all(failed.slice(0, MAX_CI_LOGS).map(job => this.ciFailure(owner, repo, job))),
    };
  }

  async rerunFailed(owner: string, repo: string, runId: number): Promise<void> {
    await this.octokit.actions.reRunWorkflowFailedJobs({ owner, repo, run_id: runId });
  }

  private async ciFailure(owner: string, repo: string, job: ActionsJob): Promise<CiFailure> {
    const log = await this.octokit.actions.downloadJobLogsForWorkflowRun({ owner, repo, job_id: job.id })
      .then(r => typeof r.data === "string" ? r.data : null, () => null);
    return {
      id: job.id, name: job.name, conclusion: job.conclusion ?? "", url: job.html_url ?? "", runId: job.run_id, runner: job.runner_name || null, log, notes: [],
      steps: (job.steps ?? []).filter(s => s.conclusion && !OK_CONCLUSIONS.has(s.conclusion) && s.conclusion !== "cancelled")
        .map(s => ({ name: s.name, startedAt: s.started_at ?? null, completedAt: s.completed_at ?? null })),
    };
  }

  async latestDeploy(owner: string, repo: string, deploy: DeploySignal): Promise<string | null> {
    if (deploy.workflow) {
      const { data } = await this.octokit.actions.listWorkflowRuns({
        owner, repo, workflow_id: deploy.workflow, branch: await this.defaultBranch(owner, repo), event: "push", status: "success", per_page: 1,
      });
      return data.workflow_runs[0]?.head_sha ?? null;
    }
    const { data } = await this.octokit.repos.listDeployments({ owner, repo, environment: deploy.environment, per_page: 20 });
    for (const deployment of data) {
      const { data: statuses } = await this.octokit.repos.listDeploymentStatuses({ owner, repo, deployment_id: deployment.id, per_page: 1 });
      if (statuses[0]?.state === "success") return deployment.sha;
    }
    return null;
  }

  async compare(owner: string, repo: string, base: string, head: string): Promise<Comparison> {
    const { data } = await this.octokit.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${base}...${head}`, per_page: 100 });
    const commits = data.commits.map(c => ({ sha: c.sha, message: c.commit.message }));
    // GitHub lists at most 300 files and 250 commits; past that the file list can't be trusted to be complete.
    const files = (data.files?.length ?? 0) >= 300 || data.total_commits > commits.length ? null : (data.files ?? []).map(f => f.filename);
    const headSha = commits.at(-1)?.sha ?? data.merge_base_commit.sha;
    return { head: data.status === "identical" ? data.merge_base_commit.sha : headSha, commits, files };
  }

  async changedFiles(owner: string, repo: string, sha: string): Promise<string[] | null> {
    const { data } = await this.octokit.repos.getCommit({ owner, repo, ref: sha, per_page: 300 });
    const files = data.files ?? [];
    return files.length >= 300 ? null : files.map(f => f.filename);
  }

  async commitSha(owner: string, repo: string, ref: string): Promise<string> {
    const { data } = await this.octokit.repos.getCommit({ owner, repo, ref, per_page: 1 });
    return data.sha;
  }

  async issueFix(owner: string, repo: string, number: number): Promise<IssueFix> {
    const data = await this.octokit.graphql<IssueFixQuery>(ISSUE_FIX_QUERY, { owner, name: repo, number });
    const issue = data.repository?.issue;
    if (!issue) throw new Error(`${owner}/${repo}#${number} not found`);
    return parseIssueFix(issue);
  }

  async tagCommits(owner: string, repo: string, prefix: string): Promise<{ name: string; sha: string }[]> {
    const { data } = await this.octokit.git.listMatchingRefs({ owner, repo, ref: `tags/${prefix}`, per_page: 100 });
    const out: { name: string; sha: string }[] = [];
    for (const ref of data) {
      let { sha, type } = ref.object;
      // An annotated tag points at a tag object; peel it (a tag of a tag is followed a few levels at most).
      for (let i = 0; type === "tag" && i < 3; i++) ({ data: { object: { sha, type } } } = await this.octokit.git.getTag({ owner, repo, tag_sha: sha }));
      if (type === "commit") out.push({ name: ref.ref.replace(/^refs\/tags\//, ""), sha });
    }
    return out;
  }

  async dispatchWorkflow(owner: string, repo: string, workflow: string, ref: string, inputs: Record<string, string>): Promise<void> {
    await this.octokit.actions.createWorkflowDispatch({ owner, repo, workflow_id: workflow, ref, inputs });
  }

  async workflowRuns(owner: string, repo: string, workflow: string, since: string): Promise<WorkflowRun[]> {
    const { data } = await this.octokit.actions.listWorkflowRuns({ owner, repo, workflow_id: workflow, event: "workflow_dispatch", created: `>=${since.slice(0, 19)}Z`, per_page: 20 });
    return data.workflow_runs.map(toRun);
  }

  async runArtifacts(owner: string, repo: string, id: number): Promise<string[]> {
    const { data } = await this.octokit.actions.listWorkflowRunArtifacts({ owner, repo, run_id: id, per_page: 100 });
    return data.artifacts.map(a => a.name);
  }

  async commitFiles(owner: string, repo: string, branch: string, base: string, message: string, files: { path: string; content: string }[]): Promise<string> {
    const { data: parent } = await this.octokit.git.getCommit({ owner, repo, commit_sha: base });
    const { data: tree } = await this.octokit.git.createTree({
      owner, repo, base_tree: parent.tree.sha,
      tree: files.map(f => ({ path: f.path, mode: "100644" as const, type: "blob" as const, content: f.content })),
    });
    const { data: commit } = await this.octokit.git.createCommit({ owner, repo, message, tree: tree.sha, parents: [base] });
    try {
      await this.octokit.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: commit.sha });
    } catch (error) {
      if ((error as { status?: number }).status !== 422) throw error;
      // The branch is left from an earlier attempt: point it at the new commit.
      await this.octokit.git.updateRef({ owner, repo, ref: `heads/${branch}`, sha: commit.sha, force: true });
    }
    return commit.sha;
  }

  async workflowRun(owner: string, repo: string, id: number): Promise<WorkflowRun> {
    const { data } = await this.octokit.actions.getWorkflowRun({ owner, repo, run_id: id });
    return toRun(data);
  }

  async contains(owner: string, repo: string, base: string, head: string): Promise<boolean> {
    if (base === head) return true;
    const { data } = await this.octokit.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${base}...${head}`, per_page: 1 });
    return data.status === "identical" || data.status === "ahead";
  }

  async merge(owner: string, repo: string, number: number, sha: string, title: string): Promise<string> {
    // `sha` guards against merging commits that were pushed after review.
    const { data } = await this.octokit.pulls.merge({ owner, repo, pull_number: number, sha, merge_method: "squash", commit_title: title });
    return data.sha;
  }

  async updateBranch(owner: string, repo: string, number: number, headSha: string): Promise<void> {
    await this.octokit.pulls.updateBranch({ owner, repo, pull_number: number, expected_head_sha: headSha });
  }

  /** Commits on the default branch since `since` (ISO time), newest first, at most 300: their SHAs and messages. */
  async commitsSince(owner: string, repo: string, since: string): Promise<{ sha: string; message: string }[]> {
    const data = await this.octokit.paginate(this.octokit.repos.listCommits, { owner, repo, since, per_page: 100 }, (response, done) => {
      if (response.data.length < 100) done();
      return response.data;
    });
    return data.slice(0, 300).map(c => ({ sha: c.sha, message: c.commit.message }));
  }

  /** Numbers of the issues and PRs, open or closed, that carry `label` and were updated since `since`. */
  async labeledSince(owner: string, repo: string, label: string, since: string): Promise<number[]> {
    const data = await this.octokit.paginate(this.octokit.issues.listForRepo, { owner, repo, labels: label, state: "all", since, per_page: 100 });
    return data.map(item => item.number);
  }

  /** Paths a PR changed (at most 300). */
  async pullFiles(owner: string, repo: string, number: number): Promise<string[]> {
    const data = await this.octokit.paginate(this.octokit.pulls.listFiles, { owner, repo, pull_number: number, per_page: 100 });
    return data.slice(0, 300).map(f => f.filename);
  }

  /** A PR's unified diff, cut at `maxBytes`. */
  async pullDiff(owner: string, repo: string, number: number, maxBytes = 60_000): Promise<string> {
    const { data } = await this.octokit.pulls.get({ owner, repo, pull_number: number, mediaType: { format: "diff" } });
    const text = String(data as unknown);
    return text.length > maxBytes ? `${text.slice(0, maxBytes)}\n… diff truncated (${text.length} bytes) …` : text;
  }

  /** Creates a label unless the repository has it. */
  async ensureLabel(owner: string, repo: string, name: string, color: string, description: string): Promise<void> {
    try {
      await this.octokit.issues.getLabel({ owner, repo, name });
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
      await this.octokit.issues.createLabel({ owner, repo, name, color, description });
    }
  }

  async ensureLabels(owner: string, repo: string, labels: Labels): Promise<void> {
    const existing = new Set((await this.octokit.paginate(this.octokit.issues.listLabelsForRepo, { owner, repo, per_page: 100 }))
      .map(label => label.name.toLowerCase()));
    for (const key of Object.keys(labels) as (keyof Labels)[]) {
      if (existing.has(labels[key].toLowerCase())) continue;
      await this.octokit.issues.createLabel({ owner, repo, name: labels[key], color: LABEL_COLORS[key], description: LABEL_DESCRIPTIONS[key] });
    }
  }
}

interface SweepQuery {
  repository: {
    open: { nodes: {
      number: number; title: string; url: string; isDraft: boolean; createdAt: string; updatedAt: string; headRefName: string;
      author: { __typename: string; login: string } | null; mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
      labels: { nodes: { name: string }[] };
      closingIssuesReferences: { nodes: { number: number; state: "OPEN" | "CLOSED" }[] };
      commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
    }[] };
    refs: { nodes: { name: string }[] };
    merged: { nodes: { number: number; title: string; headRefName: string }[] };
  };
}

// 100 open PRs is far more than any of these repos has; tags newest first.
const SWEEP_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    open: pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number title url isDraft createdAt updatedAt headRefName mergeable
        author { __typename login }
        labels(first: 20) { nodes { name } }
        closingIssuesReferences(first: 10) { nodes { number state } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
    refs(refPrefix: "refs/tags/", first: 100, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) { nodes { name } }
    merged: pullRequests(states: MERGED, last: 60) { nodes { number title headRefName } }
  }
}`;

/** A commit's check rollup (GraphQL StatusState) as the sweep reads it. */
export function rollupState(state: string | undefined): "success" | "failure" | "pending" | "none" {
  if (!state) return "none";
  if (state === "SUCCESS") return "success";
  if (state === "FAILURE" || state === "ERROR") return "failure";
  return "pending";
}

const OK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
/** Failing jobs whose logs are read for one build. */
const MAX_CI_LOGS = 10;

interface ActionsJob {
  id: number; run_id: number; name: string; conclusion: string | null; html_url: string | null; runner_name?: string | null;
  steps?: { name: string; conclusion: string | null; started_at?: string | null; completed_at?: string | null }[];
}

export function combineCi(runs: { status: string; conclusion: string | null }[], statuses: string[]): CiState {
  if (runs.length === 0 && statuses.length === 0) return "none";
  if (runs.some(run => run.status === "completed" && !OK_CONCLUSIONS.has(run.conclusion ?? ""))) return "failure";
  if (statuses.some(state => state === "failure" || state === "error")) return "failure";
  if (runs.some(run => run.status !== "completed") || statuses.some(state => state === "pending")) return "pending";
  return "success";
}

function toIssue(owner: string, repo: string, item: {
  number: number; title: string; body?: string | null; html_url: string; state: string;
  labels: (string | { name?: string })[]; user: { login: string } | null; created_at?: string; pull_request?: unknown;
  closed_at?: string | null; state_reason?: string | null;
}): Issue {
  return {
    owner, repo, number: item.number, title: item.title, body: item.body ?? "", url: item.html_url,
    state: item.state as "open" | "closed",
    labels: item.labels.map(label => typeof label === "string" ? label : label.name ?? "").filter(Boolean),
    author: item.user?.login ?? "unknown",
    ...(item.created_at ? { createdAt: item.created_at } : {}),
    ...(item.closed_at ? { closedAt: item.closed_at } : {}),
    ...(item.state_reason ? { stateReason: item.state_reason } : {}),
    ...(item.pull_request ? { pullRequest: true } : {}),
  };
}

function toRun(run: { id: number; display_title?: string; name?: string | null; status: string | null; conclusion: string | null; head_sha: string; html_url: string; created_at: string; updated_at?: string }): WorkflowRun {
  return { id: run.id, name: run.display_title ?? run.name ?? "", status: run.status ?? "", conclusion: run.conclusion, headSha: run.head_sha, url: run.html_url, createdAt: run.created_at, updatedAt: run.updated_at };
}

/** A request that failed looking up GitHub's address (ENOTFOUND, EAI_AGAIN), anywhere in its cause chain. */
export function isDnsFailure(error: unknown): boolean {
  for (let e = error as { code?: unknown; message?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 5; e = e.cause as typeof e, depth++) {
    if (e.code === "ENOTFOUND" || e.code === "EAI_AGAIN") return true;
    if (typeof e.message === "string" && /\b(ENOTFOUND|EAI_AGAIN)\b|getaddrinfo/.test(e.message)) return true;
  }
  return false;
}
