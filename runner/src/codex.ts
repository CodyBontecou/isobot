import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BUILDER_RULES, CONTENT_REVIEW_RULES, mediaEnv, openShellTool, parseReview, parseTriage, parseVerdicts, RELEASE_NOTES_RULES, RELEASE_NOTES_SCHEMA,
  releaseNotesPrompt, REVIEW_RULES, REVIEW_SCHEMA, reviewPrompt, revisePrompt, implementPrompt, securityPrompt, TRIAGE_RULES, TRIAGE_SCHEMA, triagePrompt,
  VERIFY_RULES, VERIFY_SCHEMA, verifyPrompt, WHATS_NEW_TRANSLATION_RULES, WHATS_NEW_TRANSLATION_SCHEMA, whatsNewTranslationPrompt,
  type AgentRun, type Builder, type ConcernVerdict, type ExecFn, type JobDevices, type McpServer, type ImplementInput, type ReviewInput, type ReviseInput,
  type SecurityReview, type SecurityReviewInput, type SessionTools, type ShellToolFactory, type TriageInput, type VerifyInput,
} from "./builder.js";
import { MATCH_RULES, MATCH_SCHEMA, matchPrompt, parseMatches, type IssueMatch, type MatchInput } from "./issueHygiene.js";
import type { RunnerConfig } from "./config.js";
import { classifyModelFailure, TransientError } from "./errors.js";
import { cleanNotes, cleanTranslations, type ReleaseNotes, type ReleaseNotesInput, type WhatsNewTranslationInput } from "./launch.js";
import { parseSecurityReview, PR_SECURITY_SCHEMA, prSecurityRules } from "./prSecurity.js";
import { run, tail, workerEnv, type PauseClock, type RunResult } from "./proc.js";
import type { Review, TriageResult } from "./builder.js";
import { sandboxed } from "./sandbox.js";

/**
 * The Codex CLI (`codex exec`) as an isobot builder, behind the same Builder contract and with the same prompts,
 * rules, schemas and parsers as ClaudeCodeBuilder: only how the agent is started differs. See docs/engines.md.
 *
 * - Local (a Mac): Codex signs in with the owner's ChatGPT plan, from its own CODEX_HOME. The whole agent runs
 *   inside the runner's check sandbox (Seatbelt: no keychain, credential folders or runner state; writes only to
 *   the workspace, caches and CODEX_HOME), with Codex's own sandbox off, since Seatbelt can't nest. Its isobot
 *   shell tool then runs commands directly, in the same confinement.
 * - Remote (a cloud build Container): the Container is the sandbox, and Codex holds a placeholder API key that
 *   the sandbox Worker swaps for the real one on requests to the OpenAI API.
 */

export type CodexAccess =
  /** Edits, shell and the session's MCP tools: the builder. */
  | "build"
  /** Reads the repository (the shell is how Codex reads); no MCP tools. Reviewers. */
  | "read"
  /** No shell at all: the input is data (triage, release notes). */
  | "none";

export interface CodexRequest {
  cwd: string;
  prompt: string;
  rules: string;
  access: CodexAccess;
  timeoutMs: number;
  web?: boolean;
  schema?: Record<string, unknown>;
  /** Continue this session (Codex thread id); otherwise a new one. */
  resume?: string | null;
  /** Keep the session for later turns (builders); reviewers and one-offs don't. */
  persist?: boolean;
  mcp?: McpServer;
  env?: Record<string, string>;
  pauses?: PauseClock;
}

export interface CodexResult {
  threadId: string | null;
  /** The last agent message. */
  text: string;
  /** `text` parsed as JSON when a schema was given. */
  structured?: unknown;
  /** Agent items (messages, commands, edits, tool calls): a rough turn count. */
  items: number;
  /** turn.failed or error event. */
  error?: string;
}

export interface CodexOptions {
  bin?: string;
  model?: string;
  /** model_reasoning_effort: low, medium, high, xhigh. */
  effort?: string;
  /** Local runs: CODEX_HOME with the ChatGPT login, and the check sandbox the agent runs in. */
  local?: {
    codexHome: string;
    profileFor(cwd: string, codexHome: string): string;
    shellTool?: ShellToolFactory;
    shimDir?: string;
  };
  /** Remote runs (a cloud Container): how to start a process there. */
  exec?: ExecFn;
  /** Tools for remote builder sessions (the Mac relay). */
  sessionTools?: SessionTools;
}

/**
 * OpenAI's structured outputs are strict: every object closes (`additionalProperties: false`) and lists all its
 * properties as required. Properties isobot's schemas leave optional become nullable instead; the parsers already
 * treat a missing value and null alike.
 */
export function strictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!schema || typeof schema !== "object") return schema;
  const node = Object.fromEntries(Object.entries(schema as Record<string, unknown>).map(([k, v]) => [k, k === "enum" || k === "const" ? v : strictSchema(v)]));
  if (node.type === "object" || node.properties) {
    const properties = (node.properties ?? {}) as Record<string, Record<string, unknown>>;
    const required = new Set((node.required as string[] | undefined) ?? []);
    for (const [key, value] of Object.entries(properties)) {
      if (required.has(key)) continue;
      properties[key] = value.type && !Array.isArray(value.type) ? { ...value, type: [value.type, "null"], ...(value.enum ? { enum: [...value.enum as unknown[], null] } : {}) } : { anyOf: [value, { type: "null" }] };
    }
    return { ...node, properties, required: Object.keys(properties), additionalProperties: false };
  }
  return node;
}

/**
 * How Codex starts in a build Container. When the sandbox Worker holds a ChatGPT login (docs/engines.md), it hands
 * the Container a placeholder of it in $ISOBOT_CODEX_AUTH: tokens that are valid nowhere, with the real account id.
 * Codex then talks to chatgpt.com, where the Worker puts the real token in. Its own provider streams over plain
 * HTTPS (no WebSocket), which the Worker forwards like any request. Without one, Codex uses the CODEX_API_KEY placeholder.
 */
export const CHATGPT_PROVIDER = 'model_providers.isobot={name="isobot (ChatGPT plan)",base_url="https://chatgpt.com/backend-api/codex",wire_api="responses",requires_openai_auth=true,supports_websockets=false}';
const REMOTE_CODEX = `schema="$1"; json="$2"; bin="$3"; shift 3
if [ -n "$schema" ]; then printf "%s" "$json" > "$schema" || exit 1; fi
if [ -n "$ISOBOT_CODEX_AUTH" ]; then
  mkdir -p "$CODEX_HOME" && printf "%s" "$ISOBOT_CODEX_AUTH" > "$CODEX_HOME/auth.json" || exit 1
  exec "$bin" -c 'model_provider="isobot"' -c '${CHATGPT_PROVIDER}' "$@"
fi
exec "$bin" "$@"`;

/** Codex's -c values are TOML; a JSON string or array of strings is valid TOML. */
const toml = (value: string | string[]) => JSON.stringify(value);

/** `codex exec` argv for a request (without the binary). `schemaFile` is where the schema was written. */
export function codexArgs(request: CodexRequest, options: Pick<CodexOptions, "model" | "effort">, schemaFile?: string): string[] {
  const flags = [
    "--json", "--ignore-user-config", "--skip-git-repo-check",
    // The process is already confined: the check sandbox on a Mac, the Container in the cloud.
    "--dangerously-bypass-approvals-and-sandbox",
    "-c", `developer_instructions=${toml(request.rules)}`,
    "-c", 'cli_auth_credentials_store="file"',
    "-c", `web_search=${toml(request.web ? "live" : "disabled")}`,
    ...(options.model ? ["-m", options.model] : []),
    ...(options.effort ? ["-c", `model_reasoning_effort=${toml(options.effort)}`] : []),
    ...(request.access === "none" ? ["--disable", "shell_tool"] : []),
    ...(request.mcp && request.access === "build" ? [
      "-c", `mcp_servers.isobot.command=${toml(request.mcp.command)}`,
      "-c", `mcp_servers.isobot.args=${toml(request.mcp.args)}`,
      // Device test runs can take a while (and wait for a device slot or a Mac).
      "-c", "mcp_servers.isobot.tool_timeout_sec=4800",
    ] : []),
    ...(schemaFile ? ["--output-schema", schemaFile] : []),
    ...(request.persist ? [] : ["--ephemeral"]),
  ];
  return request.resume ? ["exec", "resume", ...flags, request.resume, "-"] : ["exec", ...flags, "-"];
}

/** Reads `codex exec --json` output: thread id, the last agent message, failures. */
export function parseCodexEvents(stdout: string, schema: boolean): CodexResult {
  const result: CodexResult = { threadId: null, text: "", items: 0 };
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    let event: { type?: string; thread_id?: string; item?: { type?: string; text?: string }; error?: { message?: string }; message?: string };
    try { event = JSON.parse(line) as typeof event; } catch { continue; }
    if (event.type === "thread.started" && event.thread_id) result.threadId = event.thread_id;
    else if (event.type === "item.completed") {
      result.items++;
      if (event.item?.type === "agent_message" && typeof event.item.text === "string") result.text = event.item.text;
    } else if (event.type === "turn.failed") result.error = event.error?.message ?? "the turn failed";
    else if (event.type === "error" && !result.error) result.error = event.message ?? event.error?.message ?? "error";
  }
  if (schema && result.text) {
    try { result.structured = JSON.parse(result.text); } catch { /* left undefined: callers say so */ }
  }
  return result;
}

const SESSION_GONE = /no rollout found|thread\/resume failed/i;

export class CodexBuilder implements Builder {
  constructor(private config: RunnerConfig["builder"], private options: CodexOptions) {}

  /** One `codex exec` run. Throws for model trouble (usage limits are transient); a failed turn is returned. */
  async call(request: CodexRequest): Promise<CodexResult> {
    const bin = this.options.bin ?? "codex";
    const local = this.options.local;
    const remote = this.options.exec;
    let result: RunResult;
    if (remote) {
      // The schema travels as an argument: nothing but the process crosses into the Container.
      const schemaFile = `/tmp/isobot-codex-schema-${randomUUID()}.json`;
      const args = codexArgs(request, this.options, request.schema ? schemaFile : undefined);
      const argv = ["/bin/sh", "-c", REMOTE_CODEX, "codex-run", request.schema ? schemaFile : "", request.schema ? JSON.stringify(strictSchema(request.schema)) : "", bin, ...args];
      result = await remote(argv[0], argv.slice(1), { cwd: request.cwd, input: request.prompt, timeoutMs: request.timeoutMs });
    } else {
      if (!local) throw new Error("a Codex builder needs either a local CODEX_HOME or a remote exec");
      const folder = mkdtempSync(path.join(tmpdir(), "isobot-codex-"));
      try {
        const schemaFile = request.schema ? path.join(folder, "schema.json") : undefined;
        if (schemaFile) writeFileSync(schemaFile, JSON.stringify(strictSchema(request.schema)));
        const line = [bin, ...codexArgs(request, this.options, schemaFile)].map(shellQuote).join(" ");
        result = await run(...sandboxed(line, local.profileFor(request.cwd, local.codexHome)), {
          cwd: request.cwd, input: request.prompt, timeoutMs: request.timeoutMs, ...(request.pauses ? { pauses: request.pauses } : {}),
          env: workerEnv({
            CODEX_HOME: local.codexHome,
            // The check sandbox blocks the keychain services, where Codex's TLS would look up trust; the system
            // bundle gives it roots without them (and keeps the keychain closed to everything it runs).
            CODEX_CA_CERTIFICATE: "/etc/ssl/cert.pem",
            ...(local.shimDir ? { PATH: `${local.shimDir}:${process.env.PATH ?? ""}` } : {}),
            ...(request.env ?? {}),
          }),
        });
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }
    if (result.timedOut) throw new Error(`Codex timed out after ${Math.round(request.timeoutMs / 60_000)} minutes`);
    const parsed = parseCodexEvents(result.stdout, Boolean(request.schema));
    if (request.resume && !parsed.threadId && SESSION_GONE.test(result.stderr)) throw new SessionGoneError(request.resume);
    const failure = parsed.error ?? (parsed.threadId ? undefined : `Codex exited ${result.code} without a session: ${tail(result.stderr || result.stdout, 1500)}`);
    if (failure) {
      const classified = classifyModelFailure(failure, "Codex");
      if (classified instanceof TransientError || !parsed.threadId) throw classified;
    }
    return parsed;
  }

  /** Builder sessions: rules, plus the isobot shell tool (local) or the Mac relay (remote). */
  private async session(cwd: string, devices?: JobDevices, media?: string, timeoutMs = this.config.timeoutMinutes * 60_000) {
    const local = this.options.local;
    if (local?.shellTool) {
      const tool = await openShellTool(local.shellTool, cwd, { devices, media, timeoutMs, shimDir: local.shimDir, unwrapped: true });
      return { rules: `${BUILDER_RULES}\n${tool.rules}`, mcp: tool.server, close: tool.close, pauses: tool.pauses };
    }
    const tools = await this.options.sessionTools?.(cwd);
    return { rules: tools ? `${BUILDER_RULES}\n${tools.rules}` : BUILDER_RULES, mcp: tools?.server, close: async () => undefined, pauses: undefined };
  }

  private agentRun(result: CodexResult): AgentRun {
    const ok = !result.error;
    return { ok, sessionId: result.threadId, summary: result.text.trim(), turns: result.items, ...(ok ? {} : { error: `Codex finished with an error: ${result.error}` }) };
  }

  async implement(input: ImplementInput): Promise<AgentRun> {
    const timeoutMs = (input.timeoutMinutes ?? this.config.timeoutMinutes) * 60_000;
    const session = await this.session(input.cwd, input.devices, input.media, timeoutMs);
    try {
      // Codex names its own sessions, so `sessionId` (named up front for Claude) is replaced by the thread id.
      return this.agentRun(await this.call({
        cwd: input.cwd, prompt: implementPrompt(input), rules: session.rules, access: "build", timeoutMs, persist: true,
        mcp: session.mcp, env: mediaEnv(input.media), pauses: session.pauses,
      }));
    } finally {
      await session.close();
    }
  }

  async revise(input: ReviseInput): Promise<AgentRun> {
    const timeoutMs = (input.timeoutMinutes ?? this.config.timeoutMinutes) * 60_000;
    const session = await this.session(input.cwd, input.devices, input.media, timeoutMs);
    try {
      return this.agentRun(await this.call({
        cwd: input.cwd, prompt: revisePrompt(input), rules: session.rules, access: "build", timeoutMs, persist: true,
        resume: input.sessionId, mcp: session.mcp, env: mediaEnv(input.media), pauses: session.pauses,
      }));
    } catch (error) {
      // A session from another engine, machine or a cleaned-up home: start fresh, with the whole task.
      if (error instanceof SessionGoneError) return this.revise({ ...input, sessionId: null });
      throw error;
    } finally {
      await session.close();
    }
  }

  async review(input: ReviewInput): Promise<Review> {
    const media = input.media?.length
      ? `\n\n## Screenshots and recordings\nThe builder captured these to show the change (they are image files; check they match the task and look right):\n${input.media.map(m => `- ${m}`).join("\n")}`
      : "";
    const result = await this.call({
      cwd: input.cwd, prompt: reviewPrompt(input, media), access: "read", timeoutMs: 30 * 60_000,
      rules: `${input.content ? `${REVIEW_RULES}\n\n${CONTENT_REVIEW_RULES}` : REVIEW_RULES}\n\n${READ_ONLY}`,
      web: input.content, schema: REVIEW_SCHEMA,
    });
    return parseReview(result.structured);
  }

  async verify(input: VerifyInput): Promise<ConcernVerdict[]> {
    const result = await this.call({
      cwd: input.cwd, prompt: verifyPrompt(input), rules: `${VERIFY_RULES}\n\n${READ_ONLY}`, access: "read", timeoutMs: 20 * 60_000, schema: VERIFY_SCHEMA,
    });
    return parseVerdicts(result.structured, input.concerns.length);
  }

  async securityReview(input: SecurityReviewInput): Promise<SecurityReview> {
    const result = await this.call({
      cwd: input.cwd, prompt: securityPrompt(input), rules: `${prSecurityRules(input.repo, input.isPublic)}\n\n${READ_ONLY}`,
      access: "read", timeoutMs: 30 * 60_000, schema: PR_SECURITY_SCHEMA,
    });
    return parseSecurityReview(result.structured);
  }

  async triage(input: TriageInput): Promise<TriageResult> {
    const result = await this.inEmptyDir(cwd => this.call({
      cwd, prompt: triagePrompt(input), rules: TRIAGE_RULES, access: "none", timeoutMs: 20 * 60_000, schema: TRIAGE_SCHEMA,
    }));
    return parseTriage(result.structured, new Set(input.items.map(item => item.id)), new Set(input.repos.map(r => r.toLowerCase())), input.issues);
  }

  async matchIssues(input: MatchInput): Promise<IssueMatch[]> {
    const result = await this.inEmptyDir(cwd => this.call({
      cwd, prompt: matchPrompt(input), rules: MATCH_RULES, access: "none", timeoutMs: 10 * 60_000, schema: MATCH_SCHEMA,
    }));
    return parseMatches(result.structured, new Set(input.candidates.map(c => c.number)));
  }

  async releaseNotes(input: ReleaseNotesInput): Promise<ReleaseNotes> {
    const result = await this.inEmptyDir(cwd => this.call({
      cwd, prompt: releaseNotesPrompt(input), rules: RELEASE_NOTES_RULES, access: "none", timeoutMs: 10 * 60_000, schema: RELEASE_NOTES_SCHEMA,
    }));
    return cleanNotes(structured(result, "release notes"));
  }

  async translateWhatsNew(input: WhatsNewTranslationInput): Promise<Record<string, string>> {
    const result = await this.inEmptyDir(cwd => this.call({
      cwd, prompt: whatsNewTranslationPrompt(input), rules: WHATS_NEW_TRANSLATION_RULES, access: "none", timeoutMs: 10 * 60_000, schema: WHATS_NEW_TRANSLATION_SCHEMA,
    }));
    return cleanTranslations(structured(result, "What's New translation"), input.locales);
  }

  /** Runs with no repository: data-only prompts get an empty folder (locally) or the Container's home. */
  private async inEmptyDir<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
    if (this.options.exec) return fn("/root");
    const dir = mkdtempSync(path.join(tmpdir(), "isobot-codex-run-"));
    try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}

/** Codex reads files with its shell, so reviewers are told what Claude's reviewers are held to by their tools. */
const READ_ONLY = "Read and search the repository as you need, but change nothing: don't edit files, commit, install dependencies or run the project's build or tests. Your final message must be the JSON your output schema describes.";

function structured(result: CodexResult, what: string): unknown {
  if (result.structured === undefined) throw new Error(`${what}: no structured output from Codex: ${result.text.slice(0, 300)}`);
  return result.structured;
}

export class SessionGoneError extends Error {
  constructor(id: string) { super(`Codex has no session ${id}`); }
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** The default CODEX_HOME for isobot's own Codex login on a Mac (never the owner's ~/.codex). */
export function codexHome(isobotHome: string): string {
  return path.join(isobotHome, "codex");
}
