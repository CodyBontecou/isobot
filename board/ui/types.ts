// Mirrors runner/src/dashboard.ts (snapshot v1), as stored and served by board/src/store.ts.

export interface BoardItem {
  repo: string;
  number: number;
  kind: 'issue' | 'pr';
  title: string;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  author: string;
  labels: string[];
  comments: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  /** Missing on snapshots from runners before sources were added. */
  source?: ItemSource;
  closes?: number;
  /** Open PRs: the runner's last PR sweep (runner/src/prSweep.ts). Missing before the first sweep. */
  attention?: { status: string; reason: string; action: string | null; at: string };
}

export type SourceKind = 'github' | 'discord' | 'email' | 'vox' | 'appstore' | 'chat' | 'content' | 'release' | 'crash' | 'security' | 'parity' | 'growth';

export interface ItemSource {
  kind: SourceKind;
  url?: string;
}

export interface ScheduleItem {
  id: string;
  name: string;
  cadence: string;
  lastAt: string | null;
  nextAt: string | null;
  running: boolean;
  detail?: string;
}

export type JobState = 'queued' | 'blocked' | 'building' | 'awaiting_ci' | 'pr_open' | 'merged' | 'released'
  | 'awaiting_ship' | 'shipped' | 'closed' | 'failed' | 'stopped';

export interface Job {
  id: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: JobState;
  branch: string | null;
  prNumber: number | null;
  attempts: number;
  lastError: string | null;
  notBefore: string | null;
  revising: boolean;
  kind: 'issue' | 'content';
  createdAt: string;
  updatedAt: string;
}

export interface RunnerState {
  v: number;
  at: string;
  receivedAt: string;
  runnerId: string;
  runner: {
    startedAt: string;
    activeJobs: string[];
    manuallyPaused: boolean;
    lastTriageAt: string | null;
    lastCycleError: string | null;
    pid: number;
    queued: number;
    buildsPausedUntil: string | null;
  };
  repos: { name: string; autonomy: string; ownerAutonomy: string; train: boolean; content: boolean; aso: boolean }[];
  schedule: ScheduleItem[];
  jobs: Job[];
  followUps: { jobId: string; kind: string; dueAt: string; createdAt: string; text: string }[];
}

export interface Board {
  runners: RunnerState[];
  github: { at: string; items: BoardItem[]; errors: string[] } | null;
  /** Task actions clicked on the board (board/src/store.ts); missing before the board had them. */
  actions?: BoardAction[];
}

/** `claude` opens the task in Claude Code in a Rex tab on the owner's Mac; the Mac runner takes it, not the board leader. */
export type ActionKind = 'approve' | 'stop' | 'retry' | 'dismiss' | 'claude';

export interface BoardAction {
  id: string;
  at: string;
  kind: ActionKind;
  repo: string;
  number: number;
  by: string;
  state: 'pending' | 'done' | 'failed';
  result: string | null;
  doneAt: string | null;
}

export interface BoardEvent { id: number; jobId: string | null; at: string; kind: string; text: string; runner: string }

export interface Session { authenticated: boolean; oauthConfigured?: boolean; user?: { id: string; login: string; name: string | null }; csrfToken?: string }

export type View = 'overview' | 'artifacts' | 'summary' | 'growth' | 'vox' | 'review' | 'tasks' | 'activity' | 'schedule' | 'prs' | 'issues' | 'jobs' | 'agents';

// Mirrors runner/src/voxNotebook.ts: the Vox notebook, served by /api/vox.

export interface VoxNote { path: string; kind: string; title: string; captured: string | null; updated: string; status: string; projects: string[]; links: string[]; source: string | null; body: string }
export interface VoxAction { project: string; text: string; done: boolean; notes: string[] }
export interface Vox {
  at: string;
  notes: VoxNote[];
  actions: VoxAction[];
  themes: { title: string; body: string }[];
  review: string[];
  lastRun: { at: string; text: string } | null;
  privateCount: number;
}

// Mirrors board/src/agent.ts: agent conversations, served by /api/agent.

export interface AgentRef { kind: string; id: string; label: string; focus?: 'picked' | 'hover'; data?: string }
export interface AgentContext { url: string; view: string; refs: AgentRef[] }
export interface AgentThread { id: string; title: string; createdAt: string; updatedAt: string; state: 'idle' | 'queued' | 'working'; status: string | null; archived: boolean; open: number; last: string | null }
export interface AgentMessage { seq: number; threadId: string; at: string; role: 'you' | 'isobot' | 'note'; text: string; by: string | null; context: AgentContext | null }
export interface AgentProposal { id: string; threadId: string; at: string; summary: string; state: 'open' | 'approved' | 'running' | 'done' | 'failed' | 'dismissed' | 'expired'; result: string | null; decidedBy: string | null }
export interface AgentData {
  version: number;
  /** Whether the runner's connection is open: without it, messages wait. */
  runner: boolean;
  threads: AgentThread[];
  conversation: { thread: AgentThread; messages: AgentMessage[]; proposals: AgentProposal[] } | null;
}

// Mirrors runner/src/metrics.ts: the Growth view's series, served by /api/metrics.

export interface FunnelDay { day: string; v: Record<string, number> }
export interface RankDay { day: string; tracked: number; ranked: number; top10: number; top3: number; median: number | null }
export interface PhraseRank { text: string; storefront: string; rank: number | null; was7?: number | null; was28?: number | null; volume: number | null }
export interface ListingChange { at: string; fields: string[]; version?: string; liveAt?: string }

export interface MetricsApp {
  repo: string;
  store: 'appstore' | 'play';
  id: string;
  name: string;
  funnel: FunnelDay[];
  storefront: string;
  ranks: RankDay[];
  phrases: PhraseRank[];
  compare: { d7: string | null; d28: string | null; latest: string | null };
  changes: ListingChange[];
  /** Apple's Sales and Trends reports (runner/src/sales.ts); App Store apps once any are stored. */
  sales?: AppSales;
  /** Play's sales and subscriptions reports (runner/src/playAnalytics.ts); Play apps once any are stored. */
  playSales?: PlaySales;
}

/** Play orders and estimated proceeds (USD, item price before tax less Google's 15% fee and refunds). */
export interface PlaySalesPoint { orders: number; newOrders: number; lifetime: number; subscriptions: number; refunds: number; proceeds: number; subscriptionProceeds?: number }

export interface PlaySales {
  through: string | null;
  subsThrough: string | null;
  /** Days with orders; a day without one up to `through` (or the report's update) had none. Proceeds are USD estimates. */
  days: ({ day: string } & PlaySalesPoint)[];
  /** Every month the stored reports cover (older runners don't send it). */
  months?: ({ month: string; partial: boolean } & PlaySalesPoint)[];
  subs: { day: string; active: number; new: number; cancelled: number }[];
  products: { id: string; active: number }[];
  approx: boolean;
  salesUpdatedAt: string | null;
}

/** When the runner last read each store (hourly). Older runners don't send it. */
export interface StoreChecks { appleAnalytics: string | null; appleSales: string | null; play: string | null; playError: string | null }

export interface Proceeds { lifetime: number; subscriptions: number; paidDownloads: number; other: number }
export interface SalesPoint { downloads: number; lifetime: number; subscriptions: number; trials: number; refunds: number; proceeds: Proceeds; total: number }
export interface PlanSnapshot { name: string; period: string; paid: number; trial: number; offer: number; retry: number; grace: number; monthly: number }
export interface AppSales {
  through: string | null;
  days: ({ day: string } & SalesPoint)[];
  months: ({ month: string; partial: boolean } & SalesPoint)[];
  years: ({ year: string; partial: boolean } & SalesPoint)[];
  subs: { day: string; paid: number; trials: number; retry: number; monthly: number }[];
  plans: PlanSnapshot[];
  /** Subscription events per day (older runners don't send them). */
  events?: ({ day: string } & EventCounts)[];
  recentEvents?: (EventCounts & { from: string; to: string; cancelReasons: Record<string, number>; plans: PlanEvents[] }) | null;
}
export interface EventCounts { trialStarts: number; converted: number; trialCancels: number; paidCancels: number; renewals: number; newPaid: number; reactivated: number; retry: number; recovered: number; refunds: number; changes: number }
export interface PlanEvents extends EventCounts { name: string; period: string; oldPrice: boolean; renewByPeriod: Record<string, number> }

export interface SearchTotals { clicks: number; impressions: number; ctr: number; position: number }

export interface MetricsSite {
  repo: string;
  site: string;
  published: { at: string; number: number; title: string; prNumber: number | null }[];
  search: { day: string; last7: SearchTotals; previous7: SearchTotals | null }[];
}

export interface Metrics {
  at: string;
  checks?: StoreChecks;
  apps: MetricsApp[];
  sites: MetricsSite[];
  credits: { days: { day: string; spent: number }[]; balance: number | null };
  /** The Review view; absent from runners older than it. */
  review?: ReviewMetrics;
}

// Mirrors runner/src/reviewMetrics.ts.
export interface ReviewMetrics {
  at: string;
  days: number;
  gated: number;
  autoMerged: number;
  meanReviews: number | null;
  firstPass: number | null;
  fivePlus: number | null;
  reviews: { label: string; n: number }[];
  ownerWaitHours: number | null;
  verify: { checked: number; rejected: number };
  security: { runs: number; blocking: number };
  merged: number;
  badInWindow: number;
  bad: { owner: string; repo: string; pr: number; title: string; kind: 'reverted' | 'labelled' | 'security'; by: 'isobot' | 'owner'; evidence: string; at: string; mergedAt: string }[];
  holds: { repo: string; until: string; reason: string }[];
  eval: {
    last: { at: string; rules: string; caught: number; bad: number; passed: number; clean: number; score: number } | null;
    runs: { at: string; score: number; caught: number; bad: number; passed: number; clean: number }[];
  };
  weeks: { week: string; gated: number; autoMerged: number; meanReviews: number | null; firstPass: number | null }[];
}

// Mirrors BoardStore.summary() (board/src/store.ts), served by /api/summary.

export interface SummaryData {
  from: string;
  to: string;
  compareFrom: string;
  /** Event counts per UTC hour (`2026-11-25T14`), kind and repo (null for runner-level events). */
  hours: { hour: string; kind: string; repo: string | null; n: number }[];
  highlights: BoardEvent[];
  truncated: boolean;
  /** Issues and PRs opened or closed from compareFrom to `to`. */
  items: BoardItem[];
  /** The jobs the highlights name, as last seen. */
  jobs: Job[];
  eventsSince: string | null;
  itemsSince: string | null;
}

export interface CalendarData { hours: { hour: string; repo: string | null; n: number }[] }

/** One claude.ai artifact on the Artifacts view (board/src/store.ts). */
export interface Artifact { title: string; url: string; project: string; repo: string | null; kind: string; updatedAt: string | null; pinned: boolean; shared: boolean }
export interface ArtifactList { v: 1; at: string; artifacts: Artifact[] }
