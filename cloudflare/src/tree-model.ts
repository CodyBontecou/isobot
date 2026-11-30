/**
 * Prompt Tree data (docs/prompt-tree.md, the app's docs/api.md): trees of prompts sent to a coding agent. Pure
 * functions only: validation, the compiled trace the builder gets, and the node as a Markdown file. Storage and
 * routes are in tree.ts.
 */

export type NodeStatus = "draft" | "queued" | "running" | "built" | "failed";

export interface RunInfo {
  issue?: number;
  issueUrl?: string;
  branch?: string;
  commit?: string;
  pr?: number;
  prUrl?: string;
}

export interface Tree {
  id: string;
  name: string;
  description: string;
  repo: string | null;
  baseBranch: string;
  hue: string;
  active: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface TreeNode {
  id: string;
  tree: string;
  kind: "root" | "turn";
  parent: string | null;
  label: string;
  source: "voice" | "typed" | null;
  body: string;
  design: string | null;
  replays: string | null;
  revises: string | null;
  audio: { key: string; durationSec: number } | null;
  status: NodeStatus | null;
  response: string | null;
  run: RunInfo | null;
  log: { at: string; msg: string }[];
  diff: string[] | null;
  createdAt: string;
  updatedAt: string;
}

export const ID = /^[a-z0-9-]{1,64}$/;
export const REPO = /^[\w.-]+\/[\w.-]+$/;
export const HUE = /^#[0-9a-fA-F]{6}$/;
export const MAX_LOG = 200;
export const MAX_BODY = 50_000;
export const MAX_RESPONSE = 50_000;
export const MAX_PATH = 50;
const HUES = ["#0070f3", "#7928ca", "#f81ce5", "#ff0080", "#f5a623", "#50e3c2", "#2ea043", "#eb367f"];

/** A branch name git accepts: no `..`, `//`, leading or trailing slash, `.lock` ending, or odd characters. */
export function isBranch(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 200
    && /^[A-Za-z0-9._/-]+$/.test(value) && !value.includes("..") && !value.includes("//")
    && !value.startsWith("/") && !value.endsWith("/") && !value.startsWith("-") && !value.endsWith(".lock") && !value.endsWith(".");
}

export function slugify(text: string, fallback = "tree"): string {
  const slug = text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "");
  return slug || fallback;
}

/** `base`, else `base-2`, `base-3`… (kept within 64 characters), whichever isn't taken. */
export function uniqueId(base: string, taken: (id: string) => boolean): string {
  if (!taken(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const id = `${base.slice(0, 64 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!taken(id)) return id;
  }
}

export function defaultHue(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return HUES[hash % HUES.length];
}

/** A short Title Case label from the first words of a prompt, for a turn created without one. */
export function labelFrom(body: string): string {
  const words = body.replace(/[^\p{L}\p{N}\s'-]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 5);
  return words.length ? words.map(w => w[0].toUpperCase() + w.slice(1)).join(" ") : "Untitled";
}

/** The text a node asks for: its own body, or for a replay the body of the turn it replays (followed through replays of replays). */
export function promptOf(node: TreeNode, byId: Map<string, TreeNode>): string {
  let current: TreeNode | undefined = node;
  const seen = new Set<string>();
  while (current && !current.body.trim() && current.replays && !seen.has(current.id)) {
    seen.add(current.id);
    current = byId.get(current.replays);
  }
  return current?.body ?? "";
}

/** The nodes from the root down to `id`, inclusive. Empty when the chain is broken or loops. */
export function pathTo(id: string, byId: Map<string, TreeNode>): TreeNode[] {
  const path: TreeNode[] = [];
  const seen = new Set<string>();
  let current = byId.get(id);
  while (current) {
    if (seen.has(current.id)) return [];
    seen.add(current.id);
    path.unshift(current);
    if (current.kind === "root") return path;
    current = current.parent ? byId.get(current.parent) : undefined;
  }
  return [];
}

/** Whether `candidate` is `id` itself or below it, so making it `id`'s parent would make a loop. */
export function isSelfOrDescendant(candidate: string, id: string, byId: Map<string, TreeNode>): boolean {
  const seen = new Set<string>();
  let current = byId.get(candidate);
  while (current && !seen.has(current.id)) {
    if (current.id === id) return true;
    seen.add(current.id);
    current = current.parent ? byId.get(current.parent) : undefined;
  }
  return false;
}

/**
 * The prompt the agent receives for a node: the root's soul and design, then every prompt on the path in order.
 * Earlier turns carry their response as "Exists now", since the build starts from their commit. `build` marks the
 * turns this run builds (one node, or every node of a one-shot replay).
 */
export function compileTrace(tree: Pick<Tree, "id">, target: string, byId: Map<string, TreeNode>, build: Set<string> = new Set([target])): string {
  const path = pathTo(target, byId);
  if (!path.length) return "";
  const [root, ...turns] = path;
  const lines = [`<!-- prompt tree: ${tree.id} / ${target} · ${turns.length} ${turns.length === 1 ? "prompt" : "prompts"} -->`];
  lines.push(`# Root · ${root.label.trim() || root.id}`);
  lines.push(root.body.trim() || "(no soul text)");
  if (root.design?.trim()) lines.push(`Design system: ${root.design.trim()}`);
  turns.forEach((turn, i) => {
    const building = build.has(turn.id);
    lines.push("", `# ${i + 1} · ${turn.id}${building ? "  ← build this" : ""}`);
    lines.push(promptOf(turn, byId).trim() || "(empty prompt)");
    if (!building && turn.response?.trim()) lines.push(`Exists now: ${turn.response.trim()}`);
  });
  return `${lines.join("\n")}\n`;
}

function yamlScalar(value: string | number): string {
  if (typeof value === "number") return String(value);
  const plain = /^[A-Za-z0-9][\w./-]*$/.test(value) && !/^(true|false|null|yes|no|on|off)$/i.test(value)
    && Number.isNaN(Number(value)) && !/^\d+[.:-]\d/.test(value);
  return plain ? value : JSON.stringify(value);
}

/** `t3b-share-link`: the file name a node gets when mirrored into a vault, and what wiki links point at. */
export function fileName(node: Pick<TreeNode, "id" | "label">): string {
  const label = slugify(node.label, "");
  return label && label !== node.id ? `${node.id}-${label}`.slice(0, 100).replace(/-+$/, "") : node.id;
}

export function audioExtension(key: string): string {
  return key.match(/\.([a-z0-9]+)$/)?.[1] ?? "m4a";
}

/** The node as Markdown with YAML frontmatter, for export and for mirroring into a vault. */
export function nodeFile(node: TreeNode, byId: Map<string, TreeNode>): string {
  const link = (id: string) => JSON.stringify(`[[${byId.get(id) ? fileName(byId.get(id)!) : id}]]`);
  const front: string[] = [`kind: ${node.kind}`, `label: ${yamlScalar(node.label)}`];
  if (node.parent) front.push(`parent: ${link(node.parent)}`);
  if (node.source) front.push(`source: ${node.source}`);
  if (node.design) front.push(`design: ${yamlScalar(node.design)}`);
  if (node.replays) front.push(`replays: ${link(node.replays)}`);
  if (node.revises) front.push(`revises: ${link(node.revises)}`);
  if (node.audio) front.push(`audio: attachments/${node.id}.${audioExtension(node.audio.key)}`);
  if (node.status) front.push(`status: ${node.status}`);
  if (node.run) {
    const run = node.run;
    const parts: string[] = [];
    if (run.branch) parts.push(`branch: ${yamlScalar(run.branch)}`);
    if (run.commit) parts.push(`commit: ${yamlScalar(run.commit.slice(0, 7))}`);
    if (run.pr !== undefined) parts.push(`pr: ${run.pr}`);
    if (run.issue !== undefined) parts.push(`issue: ${run.issue}`);
    if (parts.length) front.push(`run: { ${parts.join(", ")} }`);
  }
  front.push(`created: ${node.createdAt}`);
  const sections = ["---", ...front, "---", "", promptOf(node, byId).trim()];
  if (node.response?.trim()) sections.push("", "## Response", "", node.response.trim());
  if (node.diff?.length) sections.push("", `## Compared with ${node.replays ?? "the replayed turn"}`, "", "```diff", ...node.diff, "```");
  return `${sections.join("\n")}\n`;
}

export type Invalid = { error: string; message: string; status?: number };
export const invalid = (message: string, error = "invalid", status = 400): Invalid => ({ error, message, status });
export const isInvalid = (value: unknown): value is Invalid => Boolean(value) && typeof value === "object" && "error" in (value as object) && "message" in (value as object);

/** The client-editable fields of a PUT body, checked. Server-owned fields (status, run, log, response, diff, times) are ignored. */
export interface NodeInput {
  kind?: "root" | "turn";
  parent?: string | null;
  label?: string;
  source?: "voice" | "typed" | null;
  body?: string;
  design?: string | null;
  replays?: string | null;
  revises?: string | null;
  /** Only `null` (drop the recording) is accepted; a recording is set by uploading it. */
  audio?: null;
}

const nullableId = (value: unknown) => value === null || (typeof value === "string" && ID.test(value));

export function readNodeInput(input: unknown): NodeInput | Invalid {
  if (!input || typeof input !== "object" || Array.isArray(input)) return invalid("Send a JSON object");
  const v = input as Record<string, unknown>;
  const out: NodeInput = {};
  if (v.kind !== undefined) {
    if (v.kind !== "root" && v.kind !== "turn") return invalid("kind must be root or turn");
    out.kind = v.kind;
  }
  if (v.parent !== undefined) {
    if (!nullableId(v.parent)) return invalid("parent must be a node id or null");
    out.parent = v.parent as string | null;
  }
  if (v.label !== undefined) {
    if (typeof v.label !== "string" || v.label.length > 200) return invalid("label must be a string up to 200 characters");
    out.label = v.label.replace(/\s+/g, " ").trim();
  }
  if (v.source !== undefined) {
    if (v.source !== null && v.source !== "voice" && v.source !== "typed") return invalid("source must be voice, typed or null");
    out.source = v.source;
  }
  if (v.body !== undefined) {
    if (typeof v.body !== "string" || v.body.length > MAX_BODY) return invalid(`body must be a string up to ${MAX_BODY} characters`);
    out.body = v.body;
  }
  if (v.design !== undefined) {
    if (v.design !== null && (typeof v.design !== "string" || v.design.length > 500)) return invalid("design must be a string up to 500 characters or null");
    out.design = v.design as string | null;
  }
  for (const key of ["replays", "revises"] as const) {
    if (v[key] !== undefined) {
      if (!nullableId(v[key])) return invalid(`${key} must be a node id or null`);
      out[key] = v[key] as string | null;
    }
  }
  if (v.audio !== undefined && v.audio !== null && !(typeof v.audio === "object")) return invalid("audio is set by uploading it");
  if (v.audio === null) out.audio = null;
  return out;
}

export interface TreeInput {
  name?: string;
  description?: string;
  repo?: string | null;
  baseBranch?: string;
  hue?: string;
  active?: Record<string, string>;
}

export function readTreeInput(input: unknown, creating: boolean): TreeInput | Invalid {
  if (!input || typeof input !== "object" || Array.isArray(input)) return invalid("Send a JSON object");
  const v = input as Record<string, unknown>;
  const out: TreeInput = {};
  if (v.name !== undefined || creating) {
    if (typeof v.name !== "string" || !v.name.trim() || v.name.length > 100) return invalid("name must be 1–100 characters");
    out.name = v.name.trim();
  }
  if (v.description !== undefined) {
    if (typeof v.description !== "string" || v.description.length > 2000) return invalid("description must be a string up to 2000 characters");
    out.description = v.description;
  }
  if (v.repo !== undefined) {
    if (v.repo !== null && (typeof v.repo !== "string" || !REPO.test(v.repo.trim()))) return invalid("repo must be owner/repo or null");
    out.repo = v.repo === null || !(v.repo as string).trim() ? null : (v.repo as string).trim();
  }
  if (v.baseBranch !== undefined) {
    if (!isBranch(v.baseBranch)) return invalid("baseBranch must be a valid branch name");
    out.baseBranch = v.baseBranch;
  }
  if (v.hue !== undefined) {
    if (typeof v.hue !== "string" || !HUE.test(v.hue)) return invalid("hue must be a #rrggbb color");
    out.hue = v.hue.toLowerCase();
  }
  if (v.active !== undefined) {
    if (!v.active || typeof v.active !== "object" || Array.isArray(v.active)) return invalid("active must map parent ids to child ids");
    const entries = Object.entries(v.active as Record<string, unknown>);
    if (entries.length > 2000) return invalid("active has too many entries");
    for (const [key, value] of entries) {
      if (!ID.test(key) || typeof value !== "string" || !ID.test(value)) return invalid("active must map parent ids (or \"tree\") to child ids");
    }
    out.active = v.active as Record<string, string>;
  }
  return out;
}

/** `done`'s run: only the known fields, each checked. */
export function readRun(value: unknown): RunInfo | Invalid {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid("run must be an object");
  const v = value as Record<string, unknown>;
  const run: RunInfo = {};
  const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  if (v.issue !== undefined) { if (!positive(v.issue)) return invalid("run.issue must be a number"); run.issue = v.issue as number; }
  if (v.pr !== undefined) { if (!positive(v.pr)) return invalid("run.pr must be a number"); run.pr = v.pr as number; }
  for (const key of ["issueUrl", "prUrl"] as const) {
    if (v[key] !== undefined) {
      if (typeof v[key] !== "string" || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/\d+$/.test(v[key] as string)) return invalid(`run.${key} must be a GitHub issue or PR URL`);
      run[key] = v[key] as string;
    }
  }
  if (v.branch !== undefined) { if (!isBranch(v.branch)) return invalid("run.branch must be a branch name"); run.branch = v.branch; }
  if (v.commit !== undefined) {
    if (typeof v.commit !== "string" || !/^[0-9a-f]{7,40}$/.test(v.commit)) return invalid("run.commit must be a commit sha");
    run.commit = v.commit;
  }
  return run;
}

export function readDiff(value: unknown): string[] | null | Invalid {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length > 200) return invalid("diff must be up to 200 lines");
  for (const line of value) {
    if (typeof line !== "string" || line.length > 1000 || !/^(\+ |- | {2})/.test(line)) return invalid("each diff line starts with \"+ \", \"- \" or two spaces");
  }
  return value as string[];
}

export const WHISPER = "@cf/openai/whisper-large-v3-turbo";

/** Workers AI, as far as transcription needs it. */
export interface Transcriber { run(model: string, input: unknown): Promise<unknown> }

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The words in a recording, or null when there's no AI binding or Whisper fails (the recording is kept either way). */
export async function transcribe(ai: Transcriber | undefined, bytes: Uint8Array): Promise<string | null> {
  if (!ai) return null;
  try {
    const result = await ai.run(WHISPER, { audio: base64(bytes) }) as { text?: unknown } | null;
    const text = typeof result?.text === "string" ? result.text.replace(/\s+/g, " ").trim() : "";
    return text || null;
  } catch (error) {
    console.warn(JSON.stringify({ event: "tree_transcribe_failed", message: (error as Error).message?.slice(0, 200) }));
    return null;
  }
}
