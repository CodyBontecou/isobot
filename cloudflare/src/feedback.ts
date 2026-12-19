/**
 * isobot feedback (docs/feedback.md, docs/feedback-protocol.md). A browser widget on a client's site (B Line first)
 * posts comments pinned to the page, with a redacted wireframe screenshot, using a short-lived feedback token the
 * host site's server mints with a per-project HMAC secret. Each project's comments and threads live in its own
 * SQLite Durable Object (`FeedbackProject`, named by project id); screenshots go to R2 under `feedback/`. The runner
 * on the Mac reads `/api/feedback/pending` with its Pi token, opens issues or answers questions, and posts status.
 */
import { DurableObject } from "cloudflare:workers";
import { readJson } from "./http-body.js";

export interface FeedbackBindings {
  /**
   * `{ "<project>": { "repo": "owner/repo", "origins": ["https://…"], "redact": true } }`, as a JSON string
   * (a parsed object works too). Each project also needs the secret `FEEDBACK_SECRET_<PROJECT_ID_UPPER>`.
   */
  FEEDBACK_PROJECTS?: string | Record<string, unknown>;
  FeedbackProject?: DurableObjectNamespace<FeedbackProject>;
  /** Screenshots share the Scrawl bucket (private, runner-read) under `feedback/<project>/`. */
  SCRAWL?: R2Bucket;
}

export interface FeedbackProjectConfig { repo: string; origins: string[]; redact: boolean }

export type FeedbackKind = "bug" | "design" | "change" | "question";
export type FeedbackStatus = "received" | "answered" | "proposed" | "building" | "preview" | "approved" | "done" | "declined" | "withdrawn";

export interface FeedbackClaims { p: string; sub: string; label?: string; role: "admin"; iat: number; exp: number }

export interface FeedbackMessage { from: "client" | "isobot"; text: string; at: string; piiWarnings?: string[] }

export interface FeedbackComment {
  id: string;
  clientId: string;
  project: string;
  author: { sub: string; label?: string };
  kind: FeedbackKind;
  text: string;
  page: FeedbackPage;
  target: FeedbackTarget | null;
  drawing: FeedbackDrawing | null;
  hasScreenshot: boolean;
  redaction: { mode: string; safeTextOnly: boolean } | null;
  piiWarnings: string[];
  userAgent?: string;
  status: FeedbackStatus;
  issueUrl: string | null;
  prUrl: string | null;
  previewUrl: string | null;
  messages: FeedbackMessage[];
  needsRunner: boolean;
  /** How many messages the runner has handled (it reads `messages.slice(runnerSeen)` for new client replies). */
  runnerSeen: number;
  createdAt: string;
  updatedAt: string;
}

interface FeedbackPage { path: string; title?: string; viewport?: { w: number; h: number }; dpr?: number }
interface FeedbackTarget {
  selector?: string; tag?: string; role?: string; safeText?: string;
  rect?: { x: number; y: number; w: number; h: number }; testId?: string;
}
interface FeedbackDrawing { strokes: number[][][]; w: number; h: number }

export interface NewComment {
  clientId: string; kind: FeedbackKind; text: string; page: FeedbackPage; target: FeedbackTarget | null;
  drawing: FeedbackDrawing | null; redaction: { mode: string; safeTextOnly: boolean } | null;
  piiWarnings: string[]; userAgent?: string;
}

export interface StatusUpdate {
  status?: FeedbackStatus; issueUrl?: string; prUrl?: string; previewUrl?: string; reply?: string;
  handled?: boolean; seen?: number;
}

type Outcome = { comment: FeedbackComment; created?: boolean } | { error: { status: number; code: string; message: string } };

export const MAX_TEXT = 4000;
export const MAX_SCREENSHOT_BYTES = 1.5 * 1024 * 1024;
/** A 1.5 MB PNG is 2 MB of base64, plus the rest of the comment (a drawing can be a few hundred KB). */
const MAX_COMMENT_BODY = 2_700_000;
const MAX_SMALL_BODY = 32_000;
export const MAX_TOKEN_LIFETIME = 3600;
const CLOCK_SKEW = 300;
const KINDS: FeedbackKind[] = ["bug", "design", "change", "question"];
/** What the runner may set. `withdrawn` is the author's alone. */
const RUNNER_STATUSES: FeedbackStatus[] = ["received", "answered", "proposed", "building", "preview", "approved", "done", "declined"];
const PROJECT_ID = /^[a-z][a-z0-9-]{0,31}$/;
const COMMENT_ID = /^fb_[a-z0-9]{8,40}$/;
const PRIVATE = { "Cache-Control": "no-store" };
const PNG_PREFIX = "data:image/png;base64,";

// ---------------------------------------------------------------------------------------------------------------
// Config and tokens

/** The configured projects. Bad entries are dropped (and logged), so one typo can't open anything up. */
export function feedbackProjects(raw: FeedbackBindings["FEEDBACK_PROJECTS"]): Record<string, FeedbackProjectConfig> {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); } catch { console.error(JSON.stringify({ event: "feedback_projects_invalid" })); return {}; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, FeedbackProjectConfig> = {};
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    const e = entry as Record<string, unknown> | null;
    const origins = Array.isArray(e?.origins) ? e.origins.filter((o): o is string => typeof o === "string" && /^https?:\/\/[^/\s]+$/.test(o)) : [];
    if (!PROJECT_ID.test(id) || !e || typeof e.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(e.repo) || !origins.length) {
      console.error(JSON.stringify({ event: "feedback_project_invalid", project: id.slice(0, 40) }));
      continue;
    }
    out[id] = { repo: e.repo, origins, redact: e.redact !== false };
  }
  return out;
}

/** `FEEDBACK_SECRET_BLINE` for `bline`; hyphens become underscores. */
export function feedbackSecretName(project: string): string {
  return `FEEDBACK_SECRET_${project.toUpperCase().replace(/-/g, "_")}`;
}

function base64UrlDecode(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch { return null; }
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Compares every byte whatever the first difference, so the time taken says nothing about the signature. */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ (b[i % (b.length || 1)] ?? 0);
  return diff === 0;
}

async function hmac(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

/** Mints a token the way `@isobot/feedback/server` does (tests and the docs' curl checks use it). */
export async function mintFeedbackToken(secret: string, claims: Record<string, unknown>): Promise<string> {
  const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims)));
  return `v1.${payload}.${base64UrlEncode(await hmac(secret, `v1.${payload}`))}`;
}

/**
 * Checks a feedback token: the format, a known project with a secret (fails closed otherwise), the HMAC in constant
 * time, then the claims (admin only, unexpired, at most an hour long, an opaque `sub` that isn't an email).
 */
export async function verifyFeedbackToken(
  token: string, projects: Record<string, FeedbackProjectConfig>, secretFor: (name: string) => unknown, nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ ok: true; claims: FeedbackClaims; project: FeedbackProjectConfig } | { ok: false; reason: string }> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || token.length > 4096) return { ok: false, reason: "malformed" };
  const payloadBytes = base64UrlDecode(parts[1]);
  const signature = base64UrlDecode(parts[2]);
  if (!payloadBytes || !signature) return { ok: false, reason: "malformed" };
  let claims: Record<string, unknown>;
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payloadBytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "malformed" };
    claims = parsed as Record<string, unknown>;
  } catch { return { ok: false, reason: "malformed" }; }
  const projectId = claims.p;
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId) || !Object.hasOwn(projects, projectId)) return { ok: false, reason: "unknown_project" };
  const secret = secretFor(feedbackSecretName(projectId));
  if (typeof secret !== "string" || secret.length < 16) return { ok: false, reason: "unknown_project" };
  const expected = await hmac(secret, `v1.${parts[1]}`);
  if (!constantTimeEqual(signature, expected)) return { ok: false, reason: "bad_signature" };

  const { sub, label, role, iat, exp } = claims;
  if (role !== "admin") return { ok: false, reason: "role" };
  if (typeof sub !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(sub)) return { ok: false, reason: "sub" };
  if (label !== undefined && (typeof label !== "string" || label.length > 40 || /@/.test(label))) return { ok: false, reason: "label" };
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) return { ok: false, reason: "times" };
  const issued = iat as number, expires = exp as number;
  if (expires <= nowSeconds) return { ok: false, reason: "expired" };
  if (expires <= issued || expires - issued > MAX_TOKEN_LIFETIME) return { ok: false, reason: "lifetime" };
  if (issued > nowSeconds + CLOCK_SKEW) return { ok: false, reason: "times" };
  return {
    ok: true, project: projects[projectId],
    claims: { p: projectId, sub, role: "admin", iat: issued, exp: expires, ...(typeof label === "string" && label.trim() ? { label: label.trim() } : {}) },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// CORS

function corsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

function withHeaders(response: Response, headers: Record<string, string> | null): Response {
  if (!headers) return response;
  const out = new Response(response.body, response);
  for (const [key, value] of Object.entries(headers)) out.headers.set(key, value);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Validation

const error = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
  Response.json({ error: code, message }, { status, headers: { ...PRIVATE, ...headers } });
const fail = (status: number, code: string, message: string): Outcome => ({ error: { status, code, message } });

const str = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() && value.length <= max ? value.trim() : undefined;
const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;

function cleanPiiWarnings(value: unknown): string[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 10) return "piiWarnings must be a short list";
  const out = value.map(v => typeof v === "string" && /^[a-z_]{1,32}$/.test(v) ? v : null);
  if (out.some(v => v === null)) return "piiWarnings entries are short lowercase names";
  return [...new Set(out as string[])];
}

/** The comment body after checks, or what's wrong with it. Unknown fields are dropped. */
export function parseNewComment(body: unknown, project: FeedbackProjectConfig): { comment: NewComment; screenshot: Uint8Array | null } | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "Body must be a JSON object";
  const b = body as Record<string, unknown>;
  if (typeof b.clientId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(b.clientId)) return "clientId must be 8-64 letters, digits, - or _";
  if (!KINDS.includes(b.kind as FeedbackKind)) return `kind must be one of ${KINDS.join(", ")}`;
  if (typeof b.text !== "string" || !b.text.trim()) return "text is required";
  if (b.text.length > MAX_TEXT) return `text is longer than ${MAX_TEXT} characters`;
  const p = b.page as Record<string, unknown> | undefined;
  if (!p || typeof p !== "object" || typeof p.path !== "string" || !p.path.startsWith("/") || p.path.length > 2048) return "page.path is required and starts with /";
  const vp = p.viewport as Record<string, unknown> | undefined;
  const page: FeedbackPage = {
    path: p.path,
    ...(str(p.title, 300) ? { title: str(p.title, 300) } : {}),
    ...(vp && num(vp.w) !== undefined && num(vp.h) !== undefined ? { viewport: { w: num(vp.w)!, h: num(vp.h)! } } : {}),
    ...(num(p.dpr) !== undefined ? { dpr: num(p.dpr) } : {}),
  };

  let target: FeedbackTarget | null = null;
  if (b.target !== undefined && b.target !== null) {
    const t = b.target as Record<string, unknown>;
    if (typeof t !== "object") return "target must be an object";
    const r = t.rect as Record<string, unknown> | undefined;
    target = {
      ...(str(t.selector, 1000) ? { selector: str(t.selector, 1000) } : {}),
      ...(str(t.tag, 40) ? { tag: str(t.tag, 40) } : {}),
      ...(str(t.role, 60) ? { role: str(t.role, 60) } : {}),
      ...(str(t.safeText, 500) ? { safeText: str(t.safeText, 500) } : {}),
      ...(str(t.testId, 200) ? { testId: str(t.testId, 200) } : {}),
      ...(r && [r.x, r.y, r.w, r.h].every(v => num(v) !== undefined) ? { rect: { x: num(r.x)!, y: num(r.y)!, w: num(r.w)!, h: num(r.h)! } } : {}),
    };
  }

  let drawing: FeedbackDrawing | null = null;
  if (b.drawing !== undefined && b.drawing !== null) {
    const d = b.drawing as Record<string, unknown>;
    if (!Array.isArray(d.strokes) || num(d.w) === undefined || num(d.h) === undefined || d.strokes.length > 200) return "drawing must have strokes (at most 200), w and h";
    let points = 0;
    const strokes: number[][][] = [];
    for (const stroke of d.strokes) {
      if (!Array.isArray(stroke)) return "drawing.strokes must be lists of [x, y]";
      points += stroke.length;
      if (points > 20_000) return "drawing has too many points";
      const clean: number[][] = [];
      for (const point of stroke) {
        if (!Array.isArray(point) || num(point[0]) === undefined || num(point[1]) === undefined) return "drawing points are [x, y] numbers";
        clean.push([point[0], point[1]]);
      }
      strokes.push(clean);
    }
    drawing = { strokes, w: num(d.w)!, h: num(d.h)! };
  }

  let redaction: NewComment["redaction"] = null;
  if (b.redaction && typeof b.redaction === "object") {
    const r = b.redaction as Record<string, unknown>;
    redaction = { mode: str(r.mode, 32) ?? "none", safeTextOnly: r.safeTextOnly === true };
  }

  let screenshot: Uint8Array | null = null;
  if (b.screenshot !== undefined && b.screenshot !== null) {
    if (typeof b.screenshot !== "string" || !b.screenshot.startsWith(PNG_PREFIX)) return "screenshot must be a data:image/png;base64 URL";
    const data = b.screenshot.slice(PNG_PREFIX.length);
    if (data.length > Math.ceil(MAX_SCREENSHOT_BYTES / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return "screenshot is not valid base64 or is larger than 1.5 MB";
    try {
      const binary = atob(data);
      if (binary.length > MAX_SCREENSHOT_BYTES) return "screenshot is larger than 1.5 MB";
      screenshot = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) screenshot[i] = binary.charCodeAt(i);
    } catch { return "screenshot is not valid base64"; }
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (screenshot.length < 8 || signature.some((v, i) => screenshot![i] !== v)) return "screenshot is not a PNG";
    if (project.redact && redaction?.mode !== "wireframe") return "redaction_required";
  }

  const piiWarnings = cleanPiiWarnings(b.piiWarnings);
  if (typeof piiWarnings === "string") return piiWarnings;
  const userAgent = str(b.userAgent, 400);
  return {
    comment: { clientId: b.clientId, kind: b.kind as FeedbackKind, text: b.text.trim(), page, target, drawing, redaction, piiWarnings, ...(userAgent ? { userAgent } : {}) },
    screenshot,
  };
}

export function parseStatusUpdate(body: unknown): StatusUpdate | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "Body must be a JSON object";
  const b = body as Record<string, unknown>;
  const out: StatusUpdate = {};
  if (b.status !== undefined) {
    if (!RUNNER_STATUSES.includes(b.status as FeedbackStatus)) return `status must be one of ${RUNNER_STATUSES.join(", ")}`;
    out.status = b.status as FeedbackStatus;
  }
  if (b.issueUrl !== undefined) {
    if (typeof b.issueUrl !== "string" || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/.test(b.issueUrl)) return "issueUrl must be a GitHub issue URL";
    out.issueUrl = b.issueUrl;
  }
  if (b.prUrl !== undefined) {
    if (typeof b.prUrl !== "string" || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(b.prUrl)) return "prUrl must be a GitHub pull request URL";
    out.prUrl = b.prUrl;
  }
  if (b.previewUrl !== undefined) {
    if (typeof b.previewUrl !== "string" || !/^https:\/\/[^\s"'<>]{1,500}$/.test(b.previewUrl)) return "previewUrl must be an https URL";
    out.previewUrl = b.previewUrl;
  }
  if (b.reply !== undefined) {
    if (typeof b.reply !== "string" || !b.reply.trim() || b.reply.length > MAX_TEXT) return `reply must be 1-${MAX_TEXT} characters`;
    out.reply = b.reply.trim();
  }
  if (b.handled !== undefined) {
    if (typeof b.handled !== "boolean") return "handled must be true or false";
    out.handled = b.handled;
  }
  if (b.seen !== undefined) {
    if (!Number.isSafeInteger(b.seen) || (b.seen as number) < 0) return "seen must be a whole number";
    out.seen = b.seen as number;
  }
  if (!Object.keys(out).some(k => k !== "seen")) return "Send at least one of status, issueUrl, prUrl, previewUrl, reply, handled";
  return out;
}

/** What the widget sees: the runner's bookkeeping and the user agent stay server-side. */
function forWidget(comment: FeedbackComment): Omit<FeedbackComment, "userAgent" | "runnerSeen"> {
  const { userAgent: _ua, runnerSeen: _seen, ...rest } = comment;
  return rest;
}

// ---------------------------------------------------------------------------------------------------------------
// Routing (called from index.ts)

export function isFeedbackRoute(path: string): boolean {
  return path === "/api/feedback" || path.startsWith("/api/feedback/");
}

/** The runner's routes: the queue across projects, and per-project screenshot and status. Pi/ISOBOT token, no CORS. */
export function isFeedbackRunnerRoute(path: string): boolean {
  return path === "/api/feedback/pending" || path.startsWith("/api/feedback/runner/");
}

const outcome = (result: Outcome, view: (c: FeedbackComment) => unknown, cors: Record<string, string> | null): Response => {
  if ("error" in result) return withHeaders(error(result.error.status, result.error.code, result.error.message), cors);
  return withHeaders(Response.json({ comment: view(result.comment) }, { status: result.created ? 201 : 200, headers: PRIVATE }), cors);
};

async function drain(request: Request): Promise<void> {
  if (!request.body || request.bodyUsed) return;
  const reader = request.body.getReader();
  try { while (!(await reader.read()).done) { /* discard */ } } catch { /* the client went away */ }
}

async function bodyOf(request: Request, max: number): Promise<unknown | Response> {
  try {
    return await readJson(request, max);
  } catch (e) {
    const big = /too large/.test((e as Error).message);
    return error(big ? 413 : 400, big ? "too_large" : "bad_json", big ? "The request body is too large" : "The body is not JSON");
  }
}

/**
 * `owner` resolves whether the request carries the runner's Pi/ISOBOT token; it's only asked on runner routes.
 */
export async function handleFeedbackRequest(request: Request, env: FeedbackBindings & Record<string, unknown>, owner: () => Promise<boolean>): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const projects = feedbackProjects(env.FEEDBACK_PROJECTS);
  const ns = env.FeedbackProject;

  if (isFeedbackRunnerRoute(path)) {
    if (!await owner()) { await drain(request); return error(401, "unauthorized", "The runner's token is missing or wrong"); }
    if (!ns) { await drain(request); return error(503, "not_configured", "Feedback storage is not configured"); }
    if (path === "/api/feedback/pending") {
      if (request.method !== "GET") return error(405, "method_not_allowed", "Use GET", { Allow: "GET" });
      const comments: (FeedbackComment & { repo: string })[] = [];
      for (const [id, config] of Object.entries(projects)) {
        for (const comment of await ns.getByName(id).pending()) comments.push({ ...comment, project: id, repo: config.repo });
      }
      return Response.json({ comments }, { headers: PRIVATE });
    }
    const m = path.match(/^\/api\/feedback\/runner\/([^/]+)\/comments\/([^/]+)\/(screenshot|status)$/);
    if (!m) { await drain(request); return error(404, "not_found", "Not found"); }
    const [, projectId, commentId, action] = m;
    if (!Object.hasOwn(projects, projectId) || !COMMENT_ID.test(commentId)) { await drain(request); return error(404, "not_found", "No such comment"); }
    const stub = ns.getByName(projectId);
    if (action === "screenshot") {
      if (request.method !== "GET") return error(405, "method_not_allowed", "Use GET", { Allow: "GET" });
      const key = await stub.screenshotKey(commentId);
      const object = key && env.SCRAWL ? await env.SCRAWL.get(key) : null;
      if (!object) return error(404, "not_found", "No screenshot");
      return new Response(object.body, { headers: { ...PRIVATE, "Content-Type": "image/png", "Content-Length": String(object.size) } });
    }
    if (request.method !== "POST") { await drain(request); return error(405, "method_not_allowed", "Use POST", { Allow: "POST" }); }
    const body = await bodyOf(request, MAX_SMALL_BODY);
    if (body instanceof Response) return body;
    const update = parseStatusUpdate(body);
    if (typeof update === "string") return error(400, "invalid", update);
    return outcome(await stub.setStatus(commentId, update), c => c, null);
  }

  // Widget routes: cross-origin from the host site with a feedback token.
  const origin = request.headers.get("Origin");
  const known = new Set(Object.values(projects).flatMap(p => p.origins));
  if (!origin || !known.has(origin)) { await drain(request); return error(403, "origin", "This origin may not use isobot feedback"); }
  // The token (and so the project) isn't known on a preflight: any configured project's origin gets one, and the
  // real request is then held to its own project's origins.
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  const cors = corsHeaders(origin);
  const bearer = (request.headers.get("Authorization") ?? "").match(/^Bearer\s+(\S+)$/i)?.[1];
  const verified = bearer ? await verifyFeedbackToken(bearer, projects, name => env[name]) : { ok: false as const, reason: "missing" };
  if (!verified.ok) {
    await drain(request);
    return error(401, "unauthorized", "The feedback token is missing, expired or invalid", cors);
  }
  const { claims, project } = verified;
  if (!project.origins.includes(origin)) { await drain(request); return error(403, "origin", "This origin may not use this project's feedback"); }

  if (!ns) { await drain(request); return error(503, "not_configured", "Feedback storage is not configured", cors); }
  const stub = ns.getByName(claims.p);
  const author = { sub: claims.sub, ...(claims.label ? { label: claims.label } : {}) };

  if (path === "/api/feedback/comments") {
    if (request.method === "GET") {
      const filter = url.searchParams.get("path");
      const comments = await stub.list(filter && filter.startsWith("/") ? filter.split("?")[0] : null);
      return withHeaders(Response.json({ comments: comments.map(forWidget) }, { headers: PRIVATE }), cors);
    }
    if (request.method !== "POST") { await drain(request); return error(405, "method_not_allowed", "Use GET or POST", { ...cors, Allow: "GET, POST" }); }
    const body = await bodyOf(request, MAX_COMMENT_BODY);
    if (body instanceof Response) return withHeaders(body, cors);
    const parsed = parseNewComment(body, project);
    if (parsed === "redaction_required") return error(422, "redaction_required", "This project only takes wireframe screenshots", cors);
    if (typeof parsed === "string") return error(400, "invalid", parsed, cors);
    if (parsed.screenshot && !env.SCRAWL) return error(503, "not_configured", "Screenshot storage is not configured", cors);
    return outcome(await stub.create(claims.p, parsed.comment, author, parsed.screenshot), forWidget, cors);
  }
  const m = path.match(/^\/api\/feedback\/comments\/([^/]+)\/(replies|approve|withdraw)$/);
  if (!m || !COMMENT_ID.test(m[1])) { await drain(request); return error(404, "not_found", "Not found", cors); }
  if (request.method !== "POST") { await drain(request); return error(405, "method_not_allowed", "Use POST", { ...cors, Allow: "POST" }); }
  const [, id, action] = m;
  if (action === "replies") {
    const body = await bodyOf(request, MAX_SMALL_BODY);
    if (body instanceof Response) return withHeaders(body, cors);
    const b = body as Record<string, unknown> | null;
    if (!b || typeof b.text !== "string" || !b.text.trim() || b.text.length > MAX_TEXT) return error(400, "invalid", `text must be 1-${MAX_TEXT} characters`, cors);
    const pii = cleanPiiWarnings(b.piiWarnings);
    if (typeof pii === "string") return error(400, "invalid", pii, cors);
    return outcome(await stub.reply(id, b.text.trim(), pii), forWidget, cors);
  }
  await drain(request);
  if (action === "approve") return outcome(await stub.approve(id), forWidget, cors);
  return outcome(await stub.withdraw(id, claims.sub), forWidget, cors);
}

// ---------------------------------------------------------------------------------------------------------------
// Storage

type Row = { id: string; data: string };
type MessageRow = { sender: "client" | "isobot"; text: string; at: string; pii: string | null };

/** One project's comments and threads (named by project id). Rows hold the comment as JSON; messages have their own table. */
export class FeedbackProject extends DurableObject<FeedbackBindings> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: FeedbackBindings) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL UNIQUE, path TEXT NOT NULL, needs_runner INTEGER NOT NULL, data TEXT NOT NULL)`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS comments_path ON comments (path)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS comments_runner ON comments (needs_runner)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (
      comment_id TEXT NOT NULL, seq INTEGER NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL, pii TEXT,
      PRIMARY KEY (comment_id, seq))`);
  }

  private load(row: Row): FeedbackComment {
    const comment = JSON.parse(row.data) as FeedbackComment;
    comment.messages = this.sql.exec<MessageRow>("SELECT sender, text, at, pii FROM messages WHERE comment_id = ? ORDER BY seq", row.id).toArray()
      .map(m => ({ from: m.sender, text: m.text, at: m.at, ...(m.pii ? { piiWarnings: JSON.parse(m.pii) as string[] } : {}) }));
    return comment;
  }

  private find(id: string): FeedbackComment | null {
    const row = this.sql.exec<Row>("SELECT id, data FROM comments WHERE id = ?", id).toArray()[0];
    return row ? this.load(row) : null;
  }

  private save(comment: FeedbackComment): void {
    const { messages: _messages, ...data } = comment;
    this.sql.exec("UPDATE comments SET needs_runner = ?, data = ? WHERE id = ?", comment.needsRunner ? 1 : 0, JSON.stringify(data), comment.id);
  }

  private addMessage(id: string, from: "client" | "isobot", text: string, at: string, pii: string[] = []): void {
    const next = this.sql.exec<{ n: number }>("SELECT coalesce(max(seq), -1) + 1 AS n FROM messages WHERE comment_id = ?", id).one().n;
    this.sql.exec("INSERT INTO messages (comment_id, seq, sender, text, at, pii) VALUES (?, ?, ?, ?, ?, ?)", id, next, from, text, at, pii.length ? JSON.stringify(pii) : null);
  }

  async create(project: string, input: NewComment, author: { sub: string; label?: string }, screenshot: Uint8Array | null): Promise<Outcome> {
    const existing = this.sql.exec<Row>("SELECT id, data FROM comments WHERE client_id = ?", input.clientId).toArray()[0];
    if (existing) {
      const comment = this.load(existing);
      // A clientId is the widget's idempotency key; another person reusing one gets nothing back.
      if (comment.author.sub !== author.sub) return fail(409, "client_id_taken", "That clientId belongs to another comment");
      return { comment, created: false };
    }
    const at = new Date().toISOString();
    const id = `fb_${[...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, "0")).join("")}`;
    const comment: FeedbackComment = {
      id, clientId: input.clientId, project, author, kind: input.kind, text: input.text, page: input.page, target: input.target,
      drawing: input.drawing, hasScreenshot: Boolean(screenshot), redaction: input.redaction, piiWarnings: input.piiWarnings,
      ...(input.userAgent ? { userAgent: input.userAgent } : {}),
      status: "received", issueUrl: null, prUrl: null, previewUrl: null, messages: [], needsRunner: true, runnerSeen: 0,
      createdAt: at, updatedAt: at,
    };
    // The row goes in before the R2 write (SQL is synchronous here), so a resend arriving meanwhile finds it.
    const { messages: _m, ...data } = comment;
    this.sql.exec("INSERT INTO comments (id, client_id, path, needs_runner, data) VALUES (?, ?, ?, 1, ?)", id, input.clientId, input.page.path.split("?")[0], JSON.stringify(data));
    this.addMessage(id, "client", input.text, at, input.piiWarnings);
    if (screenshot) {
      try {
        await this.env.SCRAWL!.put(screenshotKey(project, id), screenshot, { httpMetadata: { contentType: "image/png" } });
      } catch (e) {
        this.sql.exec("DELETE FROM messages WHERE comment_id = ?", id);
        this.sql.exec("DELETE FROM comments WHERE id = ?", id);
        throw e;
      }
    }
    console.log(JSON.stringify({ event: "feedback_comment", project, id, kind: input.kind, screenshot: Boolean(screenshot) }));
    return { comment: this.find(id)!, created: true };
  }

  async list(path: string | null): Promise<FeedbackComment[]> {
    const rows = path === null
      ? this.sql.exec<Row>("SELECT id, data FROM comments ORDER BY rowid DESC LIMIT 200").toArray()
      : this.sql.exec<Row>("SELECT id, data FROM comments WHERE path = ? ORDER BY rowid DESC LIMIT 200", path).toArray();
    return rows.map(r => this.load(r));
  }

  async pending(): Promise<FeedbackComment[]> {
    return this.sql.exec<Row>("SELECT id, data FROM comments WHERE needs_runner = 1 ORDER BY rowid LIMIT 100").toArray().map(r => this.load(r));
  }

  async screenshotKey(id: string): Promise<string | null> {
    const comment = this.find(id);
    return comment?.hasScreenshot ? screenshotKey(comment.project, id) : null;
  }

  async reply(id: string, text: string, piiWarnings: string[]): Promise<Outcome> {
    const comment = this.find(id);
    if (!comment) return fail(404, "not_found", "No such comment");
    if (comment.status === "withdrawn") return fail(409, "withdrawn", "This comment was withdrawn");
    const at = new Date().toISOString();
    this.addMessage(id, "client", text, at, piiWarnings);
    this.save({ ...comment, needsRunner: true, updatedAt: at });
    return { comment: this.find(id)! };
  }

  async approve(id: string): Promise<Outcome> {
    const comment = this.find(id);
    if (!comment) return fail(404, "not_found", "No such comment");
    if (comment.status !== "preview") return fail(409, "not_preview", "Only a comment with a preview can be approved");
    this.save({ ...comment, status: "approved", needsRunner: true, updatedAt: new Date().toISOString() });
    return { comment: this.find(id)! };
  }

  async withdraw(id: string, sub: string): Promise<Outcome> {
    const comment = this.find(id);
    if (!comment) return fail(404, "not_found", "No such comment");
    if (comment.author.sub !== sub) return fail(403, "not_author", "Only the person who wrote a comment can withdraw it");
    if (comment.status !== "received" && comment.status !== "proposed") return fail(409, "not_withdrawable", "Only a comment nobody has acted on yet can be withdrawn");
    // With an issue open the runner notes the withdrawal there; before that there's nothing for it to do.
    this.save({ ...comment, status: "withdrawn", needsRunner: Boolean(comment.issueUrl), updatedAt: new Date().toISOString() });
    return { comment: this.find(id)! };
  }

  async setStatus(id: string, update: StatusUpdate): Promise<Outcome> {
    const comment = this.find(id);
    if (!comment) return fail(404, "not_found", "No such comment");
    const at = new Date().toISOString();
    const next: FeedbackComment = { ...comment, updatedAt: at };
    // A withdrawn comment stays withdrawn: the runner may still mark it handled.
    if (comment.status !== "withdrawn") {
      if (update.status) next.status = update.status;
      if (update.issueUrl) next.issueUrl = update.issueUrl;
      if (update.prUrl) next.prUrl = update.prUrl;
      if (update.previewUrl) next.previewUrl = update.previewUrl;
    }
    const before = comment.messages.length;
    if (update.handled === true) {
      // Client replies after what the runner saw keep it queued, so a reply that lands mid-handling isn't lost.
      const seen = Math.min(update.seen ?? before, before);
      const unseen = comment.messages.slice(seen).some(m => m.from === "client");
      next.needsRunner = unseen;
      next.runnerSeen = unseen ? seen : before + (update.reply && comment.status !== "withdrawn" ? 1 : 0);
    } else if (update.handled === false) {
      next.needsRunner = true;
    }
    if (update.reply && comment.status !== "withdrawn") this.addMessage(id, "isobot", update.reply, at);
    this.save(next);
    return { comment: this.find(id)! };
  }
}

function screenshotKey(project: string, id: string): string {
  return `feedback/${project}/${id}.png`;
}
