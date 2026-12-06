/**
 * Board actions only a Mac can do, today "claude": a click on "Open in Claude Code" on bot.isolated.tech opens the
 * job in a new Rex tab on the owner's Mac (claudeTab.ts). The board leader that pushes snapshots and applies the
 * other task actions may be the control container, so these come by their own route: the runner leading the
 * handoff duty (a Mac lane) polls `GET /api/ingest/actions?for=mac` and reports with `POST /api/ingest/actions`.
 */

const MAC_KINDS = ["claude"];

export interface MacAction { id: string; kind: string; repo: string; number: number; by: string }
export interface MacActionResult { id: string; ok: boolean; text: string }

export interface MacActionsOptions {
  url: string;
  token: string;
  /** Only the runner's configured repositories (`owner/repo`, any case). */
  repos: () => string[];
  /** Opens the issue in Claude Code; resolves to what opened, in a line. */
  claude: (issue: { owner: string; repo: string; number: number }, by: string) => Promise<string>;
  fetch?: typeof fetch;
  intervalMs?: number;
}

export class MacActions {
  /** Ids already handled: an action stays pending on the board until its result lands, so a poll can see it twice. */
  private done = new Set<string>();
  private lastError = 0;

  constructor(private o: MacActionsOptions) {}

  /** Polls until the returned function is called. */
  start(): () => void {
    let stopped = false;
    const loop = async () => {
      while (!stopped) {
        try {
          await this.poll();
        } catch (error) {
          if (Date.now() - this.lastError > 10 * 60_000) {
            this.lastError = Date.now();
            console.warn(`[mac-actions] ${(error as Error).message}`);
          }
        }
        await new Promise(resolve => setTimeout(resolve, this.o.intervalMs ?? 5000));
      }
    };
    void loop();
    return () => { stopped = true; };
  }

  async poll(): Promise<MacActionResult[]> {
    const f = this.o.fetch ?? fetch;
    const headers = { Authorization: `Bearer ${this.o.token}` };
    const response = await f(`${this.o.url}/api/ingest/actions?for=mac`, { headers });
    if (!response.ok) throw new Error(`the board answered ${response.status}`);
    const answer = await response.json() as { actions?: unknown };
    // Only kinds this lane does: a board from before the Mac lane ignores `for=mac` and hands out every action, and
    // those belong to the board leader.
    const actions = (Array.isArray(answer.actions) ? answer.actions as MacAction[] : [])
      .filter(a => a && typeof a.id === "string" && MAC_KINDS.includes(a.kind) && !this.done.has(a.id));
    if (!actions.length) return [];
    const results: MacActionResult[] = [];
    for (const action of actions) {
      this.done.add(action.id);
      results.push(await this.run(action));
    }
    if (this.done.size > 500) this.done = new Set([...this.done].slice(-200));
    const posted = await f(`${this.o.url}/api/ingest/actions`, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ results }),
    });
    if (!posted.ok) throw new Error(`the board refused the results: ${posted.status}`);
    return results;
  }

  private async run(action: MacAction): Promise<MacActionResult> {
    const done = (ok: boolean, text: string): MacActionResult => ({ id: action.id, ok, text: text.slice(0, 300) });
    try {
      const repo = this.o.repos().find(name => name.toLowerCase() === String(action.repo).toLowerCase());
      if (!repo) return done(false, `${action.repo} isn't one of the runner's repositories`);
      if (!Number.isSafeInteger(action.number) || action.number < 1) return done(false, "bad issue number");
      const [owner, name] = repo.split("/");
      const text = await this.o.claude({ owner, repo: name, number: action.number }, action.by);
      console.log(`[mac-actions] ${text}${action.by ? ` (from the board by @${action.by})` : ""}`);
      return done(true, `${text[0].toUpperCase()}${text.slice(1)}`);
    } catch (error) {
      return done(false, (error as Error).message.split("\n")[0]);
    }
  }
}
