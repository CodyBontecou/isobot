/**
 * isobot-control (docs/control.md): keeps one runner Container up on Cloudflare.
 *
 * The Container runs the runner from this repository as the `control` role. It leads the `cloud` lane (the duties
 * in `cloudDuties`) and, with ISOBOT_BUILDS=on, builds. Its SQLite store is mirrored to the watchdog, so a fresh
 * Container (a deploy, an eviction, a crash) carries on where the last one stopped.
 *
 * - Every minute a cron starts the Container if it isn't running.
 * - `POST /restart/<token>` (after a deploy): asks the runner to stop (SIGTERM: it sends what's left and hands the
 *   lane on), waits up to STOP_GRACE_MS, then starts the deployed image. The Durable Object itself can still be the
 *   previous version for a while after a deploy, and that version starts the previous image: so it stops, resets
 *   itself, and the start comes from a fresh instance on the version deployed now.
 * - `POST /mode/<token>?set=always|standby`: always on (the default), or a backup that runs only while no Mac leads.
 *   Kept in the Durable Object, so deploys don't change it.
 * - `GET /status/<token>`: whether it runs, since when, and how often it has been started.
 * - `GET /logs/<token>?tail=200`: the runner's last lines (doctor's report first), which the Container keeps in
 *   memory, because its own output can't be read from outside.
 */
import { DurableObject } from "cloudflare:workers";
import { timingSafeEqual } from "node:crypto";
import { cloudHolder, decideStandby, decideStart, isMode, type Mode, PLANNED_STOP, runnerEnv, runnerFiles, type RunnerState, started, type Uncovered, watchdogToken } from "./lifecycle.js";

interface Env {
  CONTROL: DurableObjectNamespace<ControlRunner>;
  CONTROL_API_TOKEN: string;
  RUNNER_ENV: string;
  RUNNER_FILES?: string;
  /**
   * Optional lines appended to RUNNER_ENV, and key files merged into RUNNER_FILES: any secret named RUNNER_ENV_<NAME>
   * or RUNNER_FILES_<NAME> (RUNNER_ENV_EXTRA, RUNNER_ENV_GITHUB_APP, RUNNER_FILES_GITHUB_APP). A secret can't be read
   * back, so adding to RUNNER_ENV means retyping all of it; these take keys on their own. Later names win.
   */
  [extra: `RUNNER_ENV_${string}` | `RUNNER_FILES_${string}`]: string | undefined;
  INSTANCE_TYPE?: string;
  /** The watchdog Worker: who leads (in standby). */
  WATCHDOG: Fetcher;
}


/** Long, because the cron keeps it up; the timeout only matters if the cron stops. */
const INACTIVITY_MS = 15 * 60_000;
/** What stop() resets its instance with; the caller recognises it in the error it may get back. */
const RESET_REASON = "reset onto the deployed version";
/** boot.mjs serves the log here, inside the Container. */
const LOG_PORT = 8080;
/** How long a stopping runner gets to send its last changes and hand the lane on. */
const STOP_GRACE_MS = 30_000;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    const match = /^\/(status|restart|logs|mode)\/([^/]+)$/.exec(url.pathname);
    if (!match || !env.CONTROL_API_TOKEN || !sameSecret(match[2], env.CONTROL_API_TOKEN)) return new Response("not found", { status: 404 });
    const control = env.CONTROL.getByName("control");
    if (request.method === "GET" && match[1] === "status") return Response.json(await control.status());
    if (request.method === "POST" && match[1] === "restart") return Response.json(await restart(env));
    if (request.method === "POST" && match[1] === "mode") {
      const mode = url.searchParams.get("set");
      if (!isMode(mode)) return new Response("set must be always or standby", { status: 400 });
      const before = await control.status();
      await control.setMode(mode);
      // A running runner learns its mode when it starts; in standby it then finishes its work before it goes off.
      const result = mode !== before.mode && before.running ? await restart(env) : (await control.ensure(), null);
      return Response.json({ mode, before: before.mode, ...result, running: (await env.CONTROL.getByName("control").status()).running });
    }
    if (request.method === "GET" && match[1] === "logs") {
      const tail = Math.min(Math.max(Number(url.searchParams.get("tail")) || 200, 1), 2000);
      return new Response(await control.logs(tail), { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    return new Response("method not allowed", { status: 405 });
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(env.CONTROL.getByName("control").ensure().then(result => {
      if (result.started) console.log(JSON.stringify({ event: "control_started", reason: result.reason }));
    }));
  },
} satisfies ExportedHandler<Env>;

/** Stop, reset the Durable Object onto the deployed version, start from there; reports which image runs. */
async function restart(env: Env): Promise<{ restarted: boolean; standby?: boolean; graceful: boolean; image: string | null; deployedImage: string | null }> {
  const before = await env.CONTROL.getByName("control").status();
  // Off on standby: the next start uses the deployed image anyway.
  if (!before.running && before.mode === "standby") return { restarted: false, standby: true, graceful: true, image: null, deployedImage: before.deployedImage };
  // stop() resets the instance as it returns, so its answer can be lost to the reset: that error means it worked.
  let graceful: boolean | null = null;
  try {
    graceful = (await env.CONTROL.getByName("control").stop()).graceful;
  } catch (error) {
    if (!String((error as Error)?.message ?? error).includes(RESET_REASON)) throw error;
  }
  // The old instance resets itself after answering; a call made while it does can fail, so try a few times.
  for (let attempt = 0; ; attempt++) {
    try {
      await env.CONTROL.getByName("control").ensure();
      // The Container reports its image a few seconds after it starts.
      let status = await env.CONTROL.getByName("control").status();
      for (let wait = 0; status.running && status.image === null && wait < 20; wait++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        status = await env.CONTROL.getByName("control").status();
      }
      return { restarted: status.running, graceful: graceful ?? status.lastStopGraceful ?? false, image: status.image, deployedImage: status.deployedImage };
    } catch (error) {
      if (attempt >= 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}

export class ControlRunner extends DurableObject<Env> {
  private container: Container;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (!container) throw new Error("the Container binding is missing");
    this.container = container;
    if (container.running) void ctx.blockConcurrencyWhile(async () => { await container.setInactivityTimeout(INACTIVITY_MS); this.watch(); });
  }

  /** Starts the runner unless it's running (or was just started and is still coming up). */
  async ensure(): Promise<{ started: boolean; reason: string }> {
    // A restart on purpose comes back up in either mode; the runner itself goes off once a Mac leads.
    if (this.mode === "standby" && !this.container.running && this.state().lastExit !== PLANNED_STOP) {
      const standby = decideStandby(this.ctx.storage.kv.get<Uncovered>("uncovered") ?? null, await this.leader(), Date.now());
      this.ctx.storage.kv.put("uncovered", standby.uncovered);
      if (!standby.start) return { started: false, reason: standby.reason };
    }
    const decision = decideStart(this.state(), this.container.running, Date.now());
    if (!decision.start) {
      if (this.container.running) await this.container.setInactivityTimeout(INACTIVITY_MS);
      return { started: false, reason: decision.reason };
    }
    await this.start(decision.reason);
    return { started: true, reason: decision.reason };
  }

  private get mode(): Mode {
    return this.ctx.storage.kv.get<Mode>("mode") ?? "always";
  }

  async setMode(mode: Mode): Promise<void> {
    this.ctx.storage.kv.put("mode", mode);
    this.ctx.storage.kv.put("uncovered", null);
  }

  /** Who leads the cloud lane; null: nobody; undefined: the watchdog didn't say. */
  private async leader(): Promise<string | null | undefined> {
    try {
      const token = watchdogToken(runnerEnv(this.env as unknown as Env & Record<string, unknown>));
      if (!token) throw new Error("no ISOBOT_HEARTBEAT_URL in RUNNER_ENV");
      const response = await this.env.WATCHDOG.fetch(`https://watchdog/status/${token}`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return cloudHolder(await response.json(), Date.now());
    } catch (error) {
      console.error(`[control] couldn't ask the watchdog who leads: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** Also which image runs and which one a start would use now: they differ until a restart after a deploy. */
  async status(): Promise<RunnerState & { mode: Mode; uncovered: Uncovered | null; running: boolean; image: string | null; deployedImage: string | null; lastStopGraceful: boolean | null }> {
    const info = this.container.running ? await this.container.inspect().catch(() => null) : null;
    return {
      ...this.state(), mode: this.mode, uncovered: this.ctx.storage.kv.get<Uncovered>("uncovered") ?? null, running: this.container.running, image: info?.image ?? null, deployedImage: this.container.images.runner ?? null,
      lastStopGraceful: this.ctx.storage.kv.get<boolean>("lastStopGraceful") ?? null,
    };
  }

  /** The runner's last `tail` lines, from boot.mjs inside the Container. */
  async logs(tail: number): Promise<string> {
    if (!this.container.running) return "(not running)\n";
    try {
      const response = await this.container.getTcpPort(LOG_PORT).fetch(`http://container/logs?tail=${tail}`);
      return await response.text();
    } catch (error) {
      return `(couldn't read the log: ${(error as Error).message})\n`;
    }
  }

  /**
   * Stops the runner gracefully (or kills it after STOP_GRACE_MS), then resets this instance so the next call runs
   * the version deployed now. The cron, or `restart`, starts it again.
   *
   * Keep this method's name and shape in every version: while its Container runs, this Durable Object stays on the
   * version it started with, however many deploys come after (seen on staging, 2026-12-04), so the next version's
   * `/restart` calls `stop` on an old one. Without it, an old one keeps running old code for as long as its runner does (the
   * Container's inactivity timeout doesn't stop a busy one): only deleting the Worker would reset it.
   */
  async stop(): Promise<{ graceful: boolean }> {
    let graceful = true;
    if (this.container.running) {
      this.container.signal(15);
      const stopped = await Promise.race([
        this.container.monitor().then(() => true, () => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), STOP_GRACE_MS)),
      ]);
      if (!stopped) {
        graceful = false;
        await this.container.destroy();
      }
    }
    // A stop on purpose isn't a crash: it doesn't count toward the crash-loop brake, and the start is due at once.
    this.ctx.storage.kv.put<RunnerState>("state", { ...this.state(), exitedAt: Date.now(), lastExit: PLANNED_STOP });
    this.ctx.storage.kv.put("lastStopGraceful", graceful);
    setTimeout(() => this.ctx.abort(RESET_REASON), 0);
    return { graceful };
  }

  private async start(reason: string): Promise<void> {
    const state = this.state();
    const files = runnerFiles(this.env as unknown as Env & Record<string, unknown>);
    if (files.skipped.length) console.error(`[control] skipped key files that aren't a JSON object: ${files.skipped.join(", ")}`);
    this.container.start({
      image: this.container.images.runner,
      instance: (this.env.INSTANCE_TYPE ?? "standard-2") as ContainerStartupOptions["instance"],
      // The runner talks to GitHub, Discord, the Workers, IMAP (not HTTP) and the model APIs itself.
      enableInternet: true,
      env: { RUNNER_ENV: runnerEnv(this.env as unknown as Env & Record<string, unknown>), ...(files.json ? { RUNNER_FILES: files.json } : {}), ...(this.mode === "standby" ? { ISOBOT_STANDBY: "1" } : {}) },
      labels: { app: "isobot", role: "control" },
    });
    await this.container.setInactivityTimeout(INACTIVITY_MS);
    this.ctx.storage.kv.put<RunnerState>("state", started(state, Date.now(), reason));
    this.watch();
  }

  /** Notes when the runner exits, so `status` and the next start can say why. */
  private watch(): void {
    void this.container.monitor().then(
      () => this.exited("exited"),
      error => this.exited(`failed: ${(error as Error)?.message ?? String(error)}`.slice(0, 300)),
    );
  }

  private exited(how: string): void {
    this.ctx.storage.kv.put<RunnerState>("state", { ...this.state(), exitedAt: Date.now(), lastExit: how });
    console.log(JSON.stringify({ event: "control_exited", how }));
  }

  private state(): RunnerState {
    return this.ctx.storage.kv.get<RunnerState>("state") ?? { startedAt: null, starts: 0, lastReason: null, exitedAt: null, lastExit: null, recentStarts: [] };
  }
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
