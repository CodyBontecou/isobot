/**
 * Prompt Tree (docs/prompt-tree.md): every prompt the owner sends a coding agent stays a node in a tree. The Prompt
 * Tree app keeps trees and nodes here (`/api/tree/*`, the app's pairing token); the runner polls the queue
 * (`/api/tree/pending`, `/api/tree/runs/*`, the owner's Pi token), builds each sent turn as an isobot issue on its
 * own branch, and reports back. Everything lives in one SQLite Durable Object, so a claim or a send is atomic;
 * recordings go to R2 and are transcribed with Workers AI Whisper.
 */
import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "./index.js";
import {
  compileTrace, defaultHue, ID, invalid, isInvalid, isSelfOrDescendant, labelFrom, MAX_LOG, MAX_PATH, MAX_RESPONSE, MAX_BODY,
  nodeFile, promptOf, readDiff, readNodeInput, readRun, readTreeInput, slugify, transcribe, uniqueId,
  type Invalid, type NodeInput, type RunInfo, type Transcriber, type Tree, type TreeNode,
} from "./tree-model.js";

export interface TreeBindings {
  TREE_API_TOKEN?: string;
  /** Comma-separated web origins the app runs on (its Cloudflare Pages site); `https://*.example.dev` matches subdomains. */
  TREE_ALLOWED_ORIGINS?: string;
}

/** CORS headers for the web app, or null when the request has no Origin or one that isn't allowed. */
export function treeCors(request: Request, allowed: string | undefined): Record<string, string> | null {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  const ok = (allowed ?? "").split(",").map(s => s.trim()).filter(Boolean).some(entry => {
    const wild = entry.match(/^(https?:\/\/)\*\.(.+)$/);
    if (!wild) return entry === origin;
    return origin.startsWith(wild[1]) && origin.slice(wild[1].length).endsWith(`.${wild[2]}`);
  });
  if (!ok) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Duration-Sec",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

/** The response with the CORS headers added (a new Response, since fetched ones can have immutable headers). */
export function withCors(response: Response, cors: Record<string, string> | null): Response {
  if (!cors) return response;
  const out = new Response(response.body, response);
  for (const [key, value] of Object.entries(cors)) out.headers.set(key, value);
  return out;
}

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;
const PRIVATE = { "Cache-Control": "no-store" };
/** Content types the app uploads, and the file extension each is kept under. */
const AUDIO_TYPES: Record<string, string> = {
  "audio/m4a": "m4a", "audio/x-m4a": "m4a", "audio/mp4": "m4a", "audio/aac": "m4a", "audio/webm": "webm",
};

export function isTreeRoute(path: string): boolean {
  return path === "/api/tree" || path.startsWith("/api/tree/");
}

/** The runner's queue: the app's token can't call these. */
export function isTreeRunnerRoute(path: string): boolean {
  return path === "/api/tree/pending" || path.startsWith("/api/tree/runs/");
}

/**
 * Reads the rest of a body that is being refused. Answering with part of an upload unread resets the connection,
 * which the app would see as a network error instead of the refusal.
 */
export async function drain(request: Request): Promise<void> {
  if (!request.body || request.bodyUsed) return;
  const reader = request.body.getReader();
  try { while (!(await reader.read()).done) { /* discard */ } } catch { /* the client went away */ }
}

export function treeError(status: number, error: string, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error, message }, { status, headers: { ...PRIVATE, ...headers } });
}

const fromInvalid = (bad: Invalid) => treeError(bad.status ?? 400, bad.error, bad.message);
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: PRIVATE });
const now = () => new Date().toISOString();

/**
 * Called by the Worker once it has checked the token: `runner` is an owner token (ISOBOT_API_TOKEN or
 * PROMPT_API_TOKEN, which the runner holds), `app` is that or TREE_API_TOKEN.
 */
export async function handleTreeRequest(request: Request, env: Bindings, auth: { app: boolean; runner: boolean }): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (isTreeRunnerRoute(path) ? !auth.runner : !auth.app) {
    await drain(request);
    return treeError(401, "unauthorized", "The token is missing or wrong");
  }
  if (!env.PromptTree) {
    await drain(request);
    return treeError(503, "not_configured", "Prompt Tree storage is not configured");
  }
  const headers = new Headers(request.headers);
  headers.delete("Authorization");
  return env.PromptTree.getByName("primary").fetch(new Request(request, { headers }));
}

type NodeRow = { tree: string; id: string; data: string; seq: number; queued_seq: number | null; attempt: number; batch: string | null; batch_pos: number | null };

/** Table access. Rows hold the API objects as JSON; queue order, attempts and one-shot batches are columns the API doesn't show. */
class TreeDb {
  constructor(private sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS trees (id TEXT PRIMARY KEY, data TEXT NOT NULL, seq INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS nodes (
      tree TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, seq INTEGER NOT NULL,
      queued_seq INTEGER, attempt INTEGER NOT NULL DEFAULT 0, batch TEXT, batch_pos INTEGER,
      PRIMARY KEY (tree, id)
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`);
  }

  next(): number {
    this.sql.exec("INSERT INTO counters (name, value) VALUES ('seq', 1) ON CONFLICT(name) DO UPDATE SET value = value + 1");
    return this.sql.exec<{ value: number }>("SELECT value FROM counters WHERE name = 'seq'").one().value;
  }

  tree(id: string): Tree | null {
    const row = this.sql.exec<{ data: string }>("SELECT data FROM trees WHERE id = ?", id).toArray()[0];
    return row ? JSON.parse(row.data) as Tree : null;
  }

  trees(): Tree[] {
    return this.sql.exec<{ data: string }>("SELECT data FROM trees ORDER BY seq").toArray().map(r => JSON.parse(r.data) as Tree);
  }

  saveTree(tree: Tree): void {
    this.sql.exec("INSERT INTO trees (id, data, seq) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
      tree.id, JSON.stringify(tree), this.next());
  }

  rows(tree: string): NodeRow[] {
    return this.sql.exec<NodeRow>("SELECT * FROM nodes WHERE tree = ? ORDER BY seq", tree).toArray();
  }

  nodes(tree: string): TreeNode[] {
    return this.rows(tree).map(r => JSON.parse(r.data) as TreeNode);
  }

  row(tree: string, id: string): NodeRow | null {
    return this.sql.exec<NodeRow>("SELECT * FROM nodes WHERE tree = ? AND id = ?", tree, id).toArray()[0] ?? null;
  }

  node(tree: string, id: string): TreeNode | null {
    const row = this.row(tree, id);
    return row ? JSON.parse(row.data) as TreeNode : null;
  }

  saveNode(node: TreeNode): void {
    this.sql.exec("INSERT INTO nodes (tree, id, data, seq) VALUES (?, ?, ?, ?) ON CONFLICT(tree, id) DO UPDATE SET data = excluded.data",
      node.tree, node.id, JSON.stringify(node), this.next());
  }

  /** Puts a node in the runner's queue (a new attempt), optionally as part of a one-shot replay. */
  enqueue(tree: string, id: string, batch: { id: string; pos: number } | null = null): number {
    const attempt = (this.row(tree, id)?.attempt ?? 0) + 1;
    this.sql.exec("UPDATE nodes SET queued_seq = ?, attempt = ?, batch = ?, batch_pos = ? WHERE tree = ? AND id = ?",
      this.next(), attempt, batch?.id ?? null, batch?.pos ?? null, tree, id);
    return attempt;
  }

  deleteNode(tree: string, id: string): void {
    this.sql.exec("DELETE FROM nodes WHERE tree = ? AND id = ?", tree, id);
  }

  queued(): NodeRow[] {
    return this.sql.exec<NodeRow>("SELECT * FROM nodes WHERE queued_seq IS NOT NULL ORDER BY queued_seq").toArray()
      .filter(r => (JSON.parse(r.data) as TreeNode).status === "queued");
  }

  /** The other nodes of a one-shot replay, in path order. */
  batch(tree: string, batch: string): NodeRow[] {
    return this.sql.exec<NodeRow>("SELECT * FROM nodes WHERE tree = ? AND batch = ? ORDER BY batch_pos", tree, batch).toArray();
  }
}

async function readBody(request: Request): Promise<unknown | Invalid> {
  const length = Number(request.headers.get("Content-Length") ?? "0");
  if (length > MAX_JSON_BYTES) return invalid("Request body is too large", "too_large", 413);
  const text = await request.text();
  if (text.length > MAX_JSON_BYTES) return invalid("Request body is too large", "too_large", 413);
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { return invalid("Request body is not JSON", "invalid_json"); }
}

function pushLog(node: TreeNode, msg: string, at = now()): void {
  node.log = [...node.log, { at, msg: msg.slice(0, 2000) }].slice(-MAX_LOG);
}

/** The Durable Object behind every `/api/tree/*` route (one instance, `primary`). */
export class PromptTree extends DurableObject<Bindings> {
  private db: TreeDb;

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    this.db = new TreeDb(ctx.storage.sql);
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      console.error(JSON.stringify({ event: "tree_request_failed", path: new URL(request.url).pathname, message: (error as Error).message?.slice(0, 200) }));
      return treeError(500, "internal", "Prompt Tree request failed");
    }
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;
    const parts = url.pathname.replace(/^\/api\/tree\/?/, "").split("/").filter(Boolean);
    const allow = (...methods: string[]) => treeError(405, "method_not_allowed", `Use ${methods.join(" or ")}`, { Allow: methods.join(", ") });
    // Tree and node ids sit at /trees/:tree/nodes/:node and /runs/:tree/:node.
    const ids = parts[0] === "runs" ? parts.slice(1, 3) : parts[0] === "trees" ? [parts[1], parts[3]].filter(p => p !== undefined) : [];
    if (ids.some(id => !ID.test(id))) return treeError(404, "not_found", "Ids are 1–64 lowercase letters, digits or hyphens");

    if (parts.length === 1 && parts[0] === "health") return method === "GET" || method === "HEAD" ? json({ ok: true }) : allow("GET");
    if (parts[0] === "pending" && parts.length === 1) return method === "GET" ? json({ nodes: this.pending() }) : allow("GET");
    if (parts[0] === "runs" && parts.length === 4) {
      if (method !== "POST") return allow("POST");
      const [, tree, node, action] = parts;
      const body = await readBody(request);
      if (isInvalid(body)) return fromInvalid(body);
      if (action === "claim") return this.claim(tree, node, body);
      if (action === "log") return this.log(tree, node, body);
      if (action === "done") return this.done(tree, node, body);
      return treeError(404, "not_found", "Not found");
    }
    if (parts[0] !== "trees") return treeError(404, "not_found", "Not found");
    if (parts.length === 1) {
      if (method === "GET") return json({ trees: this.listTrees() });
      if (method !== "POST") return allow("GET", "POST");
      const body = await readBody(request);
      return isInvalid(body) ? fromInvalid(body) : this.createTree(body);
    }
    const treeId = parts[1];
    const tree = this.db.tree(treeId);
    if (!tree) return treeError(404, "not_found", "No such tree");
    if (parts.length === 2) {
      if (method === "GET") return json({ tree, nodes: this.db.nodes(treeId) });
      if (method !== "PATCH") return allow("GET", "PATCH");
      const body = await readBody(request);
      return isInvalid(body) ? fromInvalid(body) : this.updateTree(tree, body);
    }
    if (parts.length === 3 && parts[2] === "replay") {
      if (method !== "POST") return allow("POST");
      const body = await readBody(request);
      return isInvalid(body) ? fromInvalid(body) : this.replay(tree, body);
    }
    if (parts[2] !== "nodes" || parts.length < 4 || parts.length > 5) return treeError(404, "not_found", "Not found");
    const nodeId = parts[3];
    if (parts.length === 4) {
      if (method === "PUT") {
        const body = await readBody(request);
        return isInvalid(body) ? fromInvalid(body) : this.putNode(tree, nodeId, body);
      }
      if (method === "DELETE") return this.deleteNode(tree, nodeId);
      if (method === "GET") {
        const node = this.db.node(treeId, nodeId);
        return node ? json({ node }) : treeError(404, "not_found", "No such node");
      }
      return allow("GET", "PUT", "DELETE");
    }
    const action = parts[4];
    const node = this.db.node(treeId, nodeId);
    if (!node) return treeError(404, "not_found", "No such node");
    if (action === "audio") {
      if (method === "PUT") return this.putAudio(tree, node, request);
      if (method === "GET" || method === "HEAD") return this.getAudio(node);
      return allow("GET", "PUT");
    }
    if (action === "send") return method === "POST" ? this.send(tree, node) : allow("POST");
    if (action === "trace" || action === "file") {
      if (method !== "GET") return allow("GET");
      const byId = new Map(this.db.nodes(treeId).map(n => [n.id, n]));
      if (action === "file") return json({ markdown: nodeFile(node, byId) });
      const row = this.db.row(treeId, nodeId)!;
      const build = new Set(row.batch ? this.db.batch(treeId, row.batch).map(r => r.id) : [nodeId]);
      return json({ markdown: compileTrace(tree, nodeId, byId, build) });
    }
    return treeError(404, "not_found", "Not found");
  }

  // ── Trees ──────────────────────────────────────────────────────────────────────────────────────────────────────

  private listTrees() {
    return this.db.trees().map(tree => {
      const nodes = this.db.nodes(tree.id);
      const turns = nodes.filter(n => n.kind === "turn");
      const parents = new Set(nodes.map(n => n.parent).filter(Boolean));
      // Ties (one replay creates several turns at once) go to the one created last.
      const latest = turns.reduce<TreeNode | undefined>((best, n) => !best || n.updatedAt >= best.updatedAt ? n : best, undefined);
      return {
        ...tree,
        counts: {
          turns: turns.length,
          leaves: turns.filter(n => !parents.has(n.id)).length,
          running: turns.filter(n => n.status === "running").length,
          queued: turns.filter(n => n.status === "queued").length,
        },
        latest: latest ? { id: latest.id, label: latest.label, status: latest.status } : null,
      };
    });
  }

  private createTree(body: unknown): Response {
    const input = readTreeInput(body, true);
    if (isInvalid(input)) return fromInvalid(input);
    const id = uniqueId(slugify(input.name!), candidate => this.db.tree(candidate) !== null);
    const at = now();
    const tree: Tree = {
      id, name: input.name!, description: input.description ?? "", repo: input.repo ?? null,
      baseBranch: input.baseBranch ?? "main", hue: input.hue ?? defaultHue(id), active: input.active ?? { tree: "root" },
      createdAt: at, updatedAt: at,
    };
    this.db.saveTree(tree);
    const root: TreeNode = {
      id: "root", tree: id, kind: "root", parent: null, label: "Root", source: null, body: "", design: null, replays: null, revises: null,
      audio: null, status: null, response: null, run: null, log: [], diff: null, createdAt: at, updatedAt: at,
    };
    this.db.saveNode(root);
    return json({ tree, nodes: [root] }, 201);
  }

  private updateTree(tree: Tree, body: unknown): Response {
    const input = readTreeInput(body, false);
    if (isInvalid(input)) return fromInvalid(input);
    const next: Tree = { ...tree, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)), updatedAt: now() };
    this.db.saveTree(next);
    return json({ tree: next });
  }

  // ── Nodes ──────────────────────────────────────────────────────────────────────────────────────────────────────

  private checkLinks(tree: Tree, kind: TreeNode["kind"], input: NodeInput, byId: Map<string, TreeNode>, self: string): Invalid | null {
    for (const key of ["replays", "revises"] as const) {
      const target = input[key];
      if (!target) continue;
      if (target === self) return invalid(`${key} can't point at the node itself`);
      const linked = byId.get(target);
      if (!linked) return invalid(`${key} names ${target}, which isn't in ${tree.id}`);
      if (key === "replays" && (kind !== "turn" || linked.kind !== "turn")) return invalid("Only a turn can replay a turn");
      if (key === "revises" && linked.kind !== kind) return invalid("revises must name a node of the same kind");
    }
    return null;
  }

  private putNode(tree: Tree, nodeId: string, body: unknown): Response {
    const input = readNodeInput(body);
    if (isInvalid(input)) return fromInvalid(input);
    const nodes = this.db.nodes(tree.id);
    const byId = new Map(nodes.map(n => [n.id, n]));
    const existing = byId.get(nodeId);
    const at = now();

    if (!existing) {
      const kind = input.kind ?? "turn";
      if (kind === "root") {
        if (input.parent) return fromInvalid(invalid("A root has no parent"));
        if (input.replays) return fromInvalid(invalid("A root can't replay a turn"));
      } else {
        if (!input.parent) return fromInvalid(invalid("A turn needs a parent"));
        if (!byId.has(input.parent)) return fromInvalid(invalid(`parent ${input.parent} isn't in ${tree.id}`));
        if (input.design) return fromInvalid(invalid("Only roots have a design system"));
      }
      const bad = this.checkLinks(tree, kind, input, byId, nodeId);
      if (bad) return fromInvalid(bad);
      const text = input.body ?? "";
      const node: TreeNode = {
        id: nodeId, tree: tree.id, kind, parent: kind === "root" ? null : input.parent!,
        label: input.label || (kind === "root" ? "Root" : labelFrom(text)),
        source: kind === "turn" ? input.source ?? null : null, body: text, design: kind === "root" ? input.design ?? null : null,
        replays: kind === "turn" ? input.replays ?? null : null, revises: input.revises ?? null, audio: null,
        status: kind === "turn" ? "draft" : null, response: null, run: null, log: [], diff: null, createdAt: at, updatedAt: at,
      };
      this.db.saveNode(node);
      return json({ node }, 201);
    }

    if (input.kind && input.kind !== existing.kind) return fromInvalid(invalid("A node's kind can't change"));
    const editable = existing.kind === "root" || existing.status === "draft";
    const fields = ["body", "parent", "source", "design", "replays", "revises", "audio"] as const;
    const changed = fields.filter(key => input[key] !== undefined && input[key] !== existing[key]);
    if (!editable && changed.length) {
      return treeError(409, "not_editable", `${existing.id} is ${existing.status}: only its label can change. Make a sibling that revises it instead.`);
    }
    const next: TreeNode = { ...existing };
    if (existing.kind === "root") {
      if (input.parent) return fromInvalid(invalid("A root has no parent"));
      if (input.source || input.replays) return fromInvalid(invalid("A root has no source and replays nothing"));
    } else {
      if (input.design) return fromInvalid(invalid("Only roots have a design system"));
      if (input.parent === null) return fromInvalid(invalid("A turn needs a parent"));
      if (input.parent !== undefined && input.parent !== existing.parent) {
        if (!byId.has(input.parent)) return fromInvalid(invalid(`parent ${input.parent} isn't in ${tree.id}`));
        if (isSelfOrDescendant(input.parent, existing.id, byId)) return fromInvalid(invalid(`${input.parent} is ${existing.id} or below it`, "cycle"));
      }
    }
    const bad = this.checkLinks(tree, existing.kind, input, byId, nodeId);
    if (bad) return fromInvalid(bad);
    for (const key of ["body", "parent", "source", "design", "replays", "revises"] as const) {
      if (input[key] !== undefined) (next as unknown as Record<string, unknown>)[key] = input[key];
    }
    if (input.label !== undefined) next.label = input.label || existing.label;
    if (input.audio === null && existing.audio) {
      this.ctx.waitUntil(this.env.TREE_AUDIO?.delete(existing.audio.key) ?? Promise.resolve());
      next.audio = null;
    }
    next.updatedAt = at;
    this.db.saveNode(next);
    return json({ node: next });
  }

  private deleteNode(tree: Tree, nodeId: string): Response {
    const nodes = this.db.nodes(tree.id);
    const node = nodes.find(n => n.id === nodeId);
    if (!node) return treeError(404, "not_found", "No such node");
    if (node.kind !== "turn" || node.status !== "draft") return treeError(409, "not_deletable", "Only draft turns can be deleted");
    if (nodes.some(n => n.parent === nodeId)) return treeError(409, "has_children", `${nodeId} has children; delete them first`);
    this.db.deleteNode(tree.id, nodeId);
    if (node.audio) this.ctx.waitUntil(this.env.TREE_AUDIO?.delete(node.audio.key) ?? Promise.resolve());
    const active = Object.fromEntries(Object.entries(tree.active).filter(([k, v]) => k !== nodeId && v !== nodeId));
    if (Object.keys(active).length !== Object.keys(tree.active).length) this.db.saveTree({ ...tree, active, updatedAt: now() });
    return json({ ok: true });
  }

  private async putAudio(tree: Tree, node: TreeNode, request: Request): Promise<Response> {
    const refused = await this.storeAudio(tree, node, request);
    if (refused.status >= 400) await drain(request);
    return refused;
  }

  private async storeAudio(tree: Tree, node: TreeNode, request: Request): Promise<Response> {
    const bucket = this.env.TREE_AUDIO;
    if (!bucket) return treeError(503, "not_configured", "Audio storage is not configured");
    if (node.kind !== "turn" || node.status !== "draft") return treeError(409, "not_editable", "Only a draft turn takes a recording");
    const type = (request.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
    const ext = AUDIO_TYPES[type];
    if (!ext) return treeError(415, "unsupported_type", "Send audio/m4a, audio/mp4 or audio/webm");
    const declared = Number(request.headers.get("Content-Length") ?? "0");
    if (declared > MAX_AUDIO_BYTES) return treeError(413, "too_large", "Recordings are capped at 25 MB");
    const durationHeader = request.headers.get("X-Duration-Sec");
    const durationSec = durationHeader === null ? 0 : Number(durationHeader);
    if (!Number.isFinite(durationSec) || durationSec < 0 || durationSec > 6 * 3600) return treeError(400, "invalid", "X-Duration-Sec must be a number of seconds");
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > MAX_AUDIO_BYTES) return treeError(413, "too_large", "Recordings are capped at 25 MB");
    if (bytes.length < 16) return treeError(400, "invalid", "The recording is empty");

    const key = `audio/${tree.id}/${node.id}.${ext}`;
    await bucket.put(key, bytes, { httpMetadata: { contentType: type === "audio/webm" ? "audio/webm" : "audio/mp4" } });
    const transcript = node.body.trim() ? null : await transcribe(this.env.AI as unknown as Transcriber | undefined, bytes);
    // Read it again: the app may have edited the node while Whisper ran.
    const current = this.db.node(tree.id, node.id);
    if (!current) {
      await bucket.delete(key);
      return treeError(404, "not_found", "The node was deleted during the upload");
    }
    if (current.audio && current.audio.key !== key) await bucket.delete(current.audio.key);
    const next: TreeNode = { ...current, audio: { key, durationSec: Math.round(durationSec * 10) / 10 }, source: current.source ?? "voice", updatedAt: now() };
    if (transcript && !next.body.trim()) next.body = transcript.slice(0, MAX_BODY);
    if (next.label === "Untitled" && next.body.trim()) next.label = labelFrom(next.body);
    this.db.saveNode(next);
    return json({ node: next });
  }

  private async getAudio(node: TreeNode): Promise<Response> {
    if (!node.audio) return treeError(404, "not_found", "This node has no recording");
    const object = await this.env.TREE_AUDIO?.get(node.audio.key);
    if (!object) return treeError(404, "not_found", "The recording is gone");
    return new Response(object.body, { headers: {
      ...PRIVATE, "Content-Type": object.httpMetadata?.contentType ?? "audio/mp4", "Content-Length": String(object.size),
    } });
  }

  private send(tree: Tree, node: TreeNode): Response {
    if (node.kind !== "turn" || (node.status !== "draft" && node.status !== "failed")) {
      return treeError(409, "not_sendable", `Only a draft or failed turn can be sent; ${node.id} is ${node.status ?? node.kind}`);
    }
    if (!tree.repo) return treeError(409, "no_repo", `Set a repo on ${tree.id} before sending`);
    const byId = new Map(this.db.nodes(tree.id).map(n => [n.id, n]));
    if (!promptOf(node, byId).trim()) return treeError(400, "empty_prompt", "Write or record the prompt before sending it");
    const next: TreeNode = {
      ...node, status: "queued", response: null, diff: null,
      // A failed turn sent again goes back to the same issue.
      run: node.run?.issue ? { issue: node.run.issue, ...(node.run.issueUrl ? { issueUrl: node.run.issueUrl } : {}) } : null,
      updatedAt: now(),
    };
    pushLog(next, node.status === "failed" ? "Sent again" : "Sent");
    this.db.saveNode(next);
    this.db.enqueue(tree.id, node.id);
    return json({ node: next });
  }

  private replay(tree: Tree, body: unknown): Response {
    const v = body as { root?: unknown; path?: unknown; mode?: unknown };
    const root = v.root as { label?: unknown; body?: unknown; design?: unknown } | undefined;
    if (!root || typeof root !== "object") return fromInvalid(invalid("root must be { label, body, design }"));
    if (typeof root.label !== "string" || root.label.length > 200) return fromInvalid(invalid("root.label must be a string"));
    if (typeof root.body !== "string" || root.body.length > MAX_BODY) return fromInvalid(invalid("root.body must be a string"));
    if (root.design !== null && root.design !== undefined && (typeof root.design !== "string" || root.design.length > 500)) return fromInvalid(invalid("root.design must be a string or null"));
    if (v.mode !== "step" && v.mode !== "oneshot") return fromInvalid(invalid("mode must be step or oneshot"));
    if (!Array.isArray(v.path) || v.path.length === 0 || v.path.length > MAX_PATH) return fromInvalid(invalid(`path must list 1–${MAX_PATH} turn ids`));
    const path = v.path as unknown[];
    if (path.some(id => typeof id !== "string" || !ID.test(id)) || new Set(path).size !== path.length) return fromInvalid(invalid("path must list distinct turn ids"));
    if (!tree.repo) return treeError(409, "no_repo", `Set a repo on ${tree.id} before replaying`);
    const byId = new Map(this.db.nodes(tree.id).map(n => [n.id, n]));
    for (const id of path as string[]) {
      const original = byId.get(id);
      if (!original || original.kind !== "turn") return fromInvalid(invalid(`${id} isn't a turn in ${tree.id}`));
      if (!promptOf(original, byId).trim()) return fromInvalid(invalid(`${id} has no prompt to replay`, "empty_prompt"));
    }
    const at = now();
    const taken = (id: string) => byId.has(id);
    const roots = [...byId.values()].filter(n => n.kind === "root").length;
    const rootId = uniqueId(`r${roots + 1}`, taken);
    const newRoot: TreeNode = {
      id: rootId, tree: tree.id, kind: "root", parent: null, label: root.label.replace(/\s+/g, " ").trim() || `Root ${roots + 1}`,
      source: null, body: root.body, design: (root.design as string | null | undefined) ?? null, replays: null, revises: null,
      audio: null, status: null, response: null, run: null, log: [], diff: null, createdAt: at, updatedAt: at,
    };
    this.db.saveNode(newRoot);
    byId.set(rootId, newRoot);
    const created: TreeNode[] = [];
    let parent = rootId;
    for (const [pos, id] of (path as string[]).entries()) {
      const original = byId.get(id)!;
      const nodeId = uniqueId(`${id.slice(0, 63 - rootId.length)}-${rootId}`, taken);
      const node: TreeNode = {
        id: nodeId, tree: tree.id, kind: "turn", parent, label: original.label, source: null, body: "", design: null,
        replays: id, revises: null, audio: null, status: "queued", response: null, run: null,
        log: [{ at, msg: v.mode === "oneshot" ? `Queued as part of a one-shot replay under ${rootId}` : `Queued as a replay under ${rootId}` }],
        diff: null, createdAt: at, updatedAt: at,
      };
      this.db.saveNode(node);
      this.db.enqueue(tree.id, nodeId, v.mode === "oneshot" ? { id: rootId, pos } : null);
      byId.set(nodeId, node);
      created.push(node);
      parent = nodeId;
    }
    return json({ root: newRoot, nodes: created }, 201);
  }

  // ── Runner ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Queued turns whose parent is a root or a built turn, oldest first. A one-shot replay is one entry, for its last
   * node, once the first node's parent (the new root) is reached.
   */
  private pending() {
    const out: { tree: Tree; node: TreeNode; trace: string; baseRef: string; attempt: number }[] = [];
    const cache = new Map<string, { tree: Tree; byId: Map<string, TreeNode> } | null>();
    const load = (id: string) => {
      if (!cache.has(id)) {
        const tree = this.db.tree(id);
        cache.set(id, tree ? { tree, byId: new Map(this.db.nodes(id).map(n => [n.id, n])) } : null);
      }
      return cache.get(id)!;
    };
    for (const row of this.db.queued()) {
      const loaded = load(row.tree);
      if (!loaded) continue;
      const { tree, byId } = loaded;
      const node = byId.get(row.id)!;
      let anchor = node;
      let build = new Set([node.id]);
      if (row.batch) {
        const members = this.db.batch(row.tree, row.batch).filter(r => (JSON.parse(r.data) as TreeNode).status === "queued");
        if (members.at(-1)?.id !== row.id) continue;
        anchor = byId.get(members[0].id)!;
        build = new Set(members.map(r => r.id));
      }
      const parent = anchor.parent ? byId.get(anchor.parent) : undefined;
      if (!parent) continue;
      let baseRef: string;
      if (parent.kind === "root") baseRef = tree.baseBranch;
      else if (parent.status === "built" && parent.run?.branch) baseRef = parent.run.branch;
      else continue;
      out.push({ tree, node, trace: compileTrace(tree, node.id, byId, build), baseRef, attempt: row.attempt });
      if (out.length >= 50) break;
    }
    return out;
  }

  /** The node and the other nodes of its one-shot replay, if it is the last one of one. */
  private withBatch(tree: string, id: string): TreeNode[] {
    const row = this.db.row(tree, id);
    if (!row?.batch) return [];
    return this.db.batch(tree, row.batch).filter(r => r.id !== id).map(r => JSON.parse(r.data) as TreeNode);
  }

  private claim(treeId: string, nodeId: string, body: unknown): Response {
    const runner = (body as { runner?: unknown }).runner;
    if (typeof runner !== "string" || !runner.trim() || runner.length > 100) return fromInvalid(invalid("runner must name the runner"));
    const node = this.db.node(treeId, nodeId);
    if (!node) return treeError(404, "not_found", "No such node");
    if (node.status !== "queued") return treeError(409, "not_queued", `${nodeId} is ${node.status ?? node.kind}, not queued`);
    const row = this.db.row(treeId, nodeId)!;
    if (row.batch && this.db.batch(treeId, row.batch).at(-1)?.id !== nodeId) return treeError(409, "not_queued", "Claim the last node of a one-shot replay");
    const at = now();
    const next: TreeNode = { ...node, status: "running", updatedAt: at };
    pushLog(next, `Claimed by ${runner.trim()}`, at);
    this.db.saveNode(next);
    for (const member of this.withBatch(treeId, nodeId)) {
      if (member.status !== "queued") continue;
      const moved: TreeNode = { ...member, status: "running", updatedAt: at };
      pushLog(moved, `Building with ${nodeId} (one-shot replay)`, at);
      this.db.saveNode(moved);
    }
    return json({ node: next });
  }

  private log(treeId: string, nodeId: string, body: unknown): Response {
    const msg = (body as { msg?: unknown }).msg;
    if (typeof msg !== "string" || !msg.trim() || msg.length > 2000) return fromInvalid(invalid("msg must be 1–2000 characters"));
    const node = this.db.node(treeId, nodeId);
    if (!node) return treeError(404, "not_found", "No such node");
    const next = { ...node };
    pushLog(next, msg.trim());
    this.db.saveNode(next);
    return json({ ok: true });
  }

  private done(treeId: string, nodeId: string, body: unknown): Response {
    const v = body as { status?: unknown; response?: unknown; run?: unknown; diff?: unknown };
    if (v.status !== "built" && v.status !== "failed") return fromInvalid(invalid("status must be built or failed"));
    if (v.response !== undefined && v.response !== null && (typeof v.response !== "string" || v.response.length > MAX_RESPONSE)) {
      return fromInvalid(invalid(`response must be Markdown up to ${MAX_RESPONSE} characters`));
    }
    const run = v.run === undefined || v.run === null ? null : readRun(v.run);
    if (isInvalid(run)) return fromInvalid(run);
    const diff = readDiff(v.diff);
    if (isInvalid(diff)) return fromInvalid(diff);
    const node = this.db.node(treeId, nodeId);
    if (!node) return treeError(404, "not_found", "No such node");
    // A report for a run that finished already (a retried call, or a revised PR) updates it; queued or draft means it was never claimed.
    if (node.status !== "running" && node.status !== "built" && node.status !== "failed") {
      return treeError(409, "not_running", `${nodeId} is ${node.status ?? node.kind}, not running`);
    }
    const at = now();
    const merged: RunInfo | null = run || node.run ? { ...(node.run ?? {}), ...(run ?? {}) } : null;
    const next: TreeNode = {
      ...node, status: v.status, response: typeof v.response === "string" ? v.response : node.response,
      run: merged, diff: diff ?? node.diff, updatedAt: at,
    };
    pushLog(next, v.status === "built" ? `Built${merged?.prUrl ? `: ${merged.prUrl}` : ""}` : `Failed${typeof v.response === "string" ? `: ${v.response.split("\n")[0].slice(0, 200)}` : ""}`, at);
    this.db.saveNode(next);
    // The rest of a one-shot replay was built (or failed) in the same run.
    for (const member of this.withBatch(treeId, nodeId)) {
      if (member.status !== "running" && member.status !== "built" && member.status !== "failed") continue;
      const moved: TreeNode = { ...member, status: v.status, run: merged, updatedAt: at };
      pushLog(moved, `${v.status === "built" ? "Built" : "Failed"} with ${nodeId} (one-shot replay)`, at);
      this.db.saveNode(moved);
    }
    return json({ node: next });
  }
}
