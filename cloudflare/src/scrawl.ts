/**
 * Scrawl intake (docs/scrawl.md). ScrawlKit in the owner's apps (iOS and Android) sends a recording here when its
 * setup link points at `https://pi.isolated.tech/api/scrawl`: `GET {url}/health` and `POST {url}/ingest` with a bearer
 * token, the body being a 4-byte big-endian timeline length, the timeline JSON, then the MP4. The Worker only stores
 * the pair in R2 and answers; the runner on the Mac builds the `.scrawl` bundle and opens the GitHub issue, then
 * marks the capture done so the movie is deleted here.
 */

export interface ScrawlBindings {
  SCRAWL?: R2Bucket;
  SCRAWL_INGEST_TOKEN?: string;
}

/** ScrawlKit caps HTTPS bodies at 95 MB; anything bigger is refused with 413, which the phone treats as permanent. */
export const MAX_INGEST_BYTES = 95 * 1024 * 1024;
export const MAX_TIMELINE_BYTES = 8 * 1024 * 1024;

const PRIVATE = { "Cache-Control": "no-store" };
const ID = /^[0-9a-f]{32}$/;

export interface ScrawlCaptureMeta {
  id: string;
  bundleId: string;
  app: string;
  recordedAt: string;
  receivedAt: string;
  duration: number | null;
  recordingBytes: number;
  timelineBytes: number;
  /** Set by the runner once the issue exists. */
  issueUrl?: string;
  doneAt?: string;
}

export function isScrawlRoute(path: string): boolean {
  return path === "/api/scrawl" || path.startsWith("/api/scrawl/");
}

/** The phone-facing routes take the pairing token (or an owner token); the rest are the runner's. */
export function isScrawlDeviceRoute(path: string): boolean {
  return path === "/api/scrawl/health" || path === "/api/scrawl/ingest";
}

/** Same id for the same recording, so a resend after a lost reply finds the first upload (ScrawlKit relies on it). */
export async function captureId(bundleId: string, recordedAt: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${bundleId}\n${recordedAt}`));
  return [...new Uint8Array(digest)].slice(0, 16).map(b => b.toString(16).padStart(2, "0")).join("");
}

const keys = (id: string) => ({
  meta: `captures/${id}/meta.json`,
  timeline: `captures/${id}/timeline.json`,
  recording: `captures/${id}/recording.mp4`,
  pending: `pending/${id}`,
});

/** What ScrawlKit's strip shows: `delivered: true` reads "Sent to isobot". */
function sent(id: string, duplicate: boolean): Response {
  return Response.json({ delivered: true, state: "sent", sessionTitle: "isobot", id, duplicate }, { headers: PRIVATE });
}

function error(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error: message }, { status, headers: { ...PRIVATE, ...headers } });
}

/**
 * Reads the 4-byte length and the timeline off the front of the body and hands back the rest as a stream,
 * so a 90 MB movie goes to R2 without being held in memory.
 */
async function splitFrame(body: ReadableStream<Uint8Array>): Promise<{ timeline: Uint8Array; rest: ReadableStream<Uint8Array> } | string> {
  const reader = body.getReader();
  let buffered = new Uint8Array(0);
  const fill = async (size: number) => {
    while (buffered.length < size) {
      const { done, value } = await reader.read();
      if (done) return false;
      const next = new Uint8Array(buffered.length + value.length);
      next.set(buffered); next.set(value, buffered.length);
      buffered = next;
    }
    return true;
  };
  if (!await fill(4)) { reader.releaseLock(); return "Body is shorter than its frame header"; }
  const length = new DataView(buffered.buffer, buffered.byteOffset, 4).getUint32(0, false);
  if (length < 2 || length > MAX_TIMELINE_BYTES) { await drain(reader); return "Timeline length is out of range"; }
  if (!await fill(4 + length)) { reader.releaseLock(); return "Body ends inside the timeline"; }
  const timeline = buffered.slice(4, 4 + length);
  let leftover: Uint8Array | null = buffered.slice(4 + length);
  const rest = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (leftover) {
        const chunk = leftover; leftover = null;
        if (chunk.length) { controller.enqueue(chunk); return; }
      }
      const { done, value } = await reader.read();
      if (done) controller.close(); else controller.enqueue(value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return { timeline, rest };
}

/**
 * Reads the rest of a body that is being refused. Answering with part of the upload unread resets the connection,
 * which the phone takes as a network error and retries forever instead of showing the refusal.
 */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try { while (!(await reader.read()).done) { /* discard */ } } catch { /* the client went away */ }
}

interface TimelineHead { bundleId: string; app: string; recordedAt: string; duration: number | null }

export function readTimelineHead(bytes: Uint8Array): TimelineHead | string {
  let json: unknown;
  try { json = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)); } catch { return "Timeline is not JSON"; }
  if (!json || typeof json !== "object" || Array.isArray(json)) return "Timeline is not an object";
  const t = json as Record<string, unknown>;
  const text = (value: unknown, max: number) => typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;
  const bundleId = text(t.bundleId, 200) ?? text(t.app, 200);
  const recordedAt = text(t.recordedAt, 64);
  if (!bundleId) return "Timeline has no bundleId";
  if (!recordedAt || Number.isNaN(Date.parse(recordedAt))) return "Timeline has no recordedAt";
  const duration = typeof t.duration === "number" && Number.isFinite(t.duration) ? t.duration : null;
  return { bundleId, app: text(t.app, 200) ?? bundleId, recordedAt, duration };
}

async function ingest(request: Request, bucket: R2Bucket): Promise<Response> {
  const declared = request.headers.get("Content-Length");
  const total = declared === null ? NaN : Number(declared);
  if (!Number.isSafeInteger(total) || total < 0) return error(411, "Content-Length is required");
  if (total > MAX_INGEST_BYTES) return error(413, "Recording is larger than 95 MB");
  if (!request.body) return error(400, "Missing body");
  const frame = await splitFrame(request.body);
  if (typeof frame === "string") return error(400, frame);
  const head = readTimelineHead(frame.timeline);
  if (typeof head === "string") { await drain(frame.rest.getReader()); return error(400, head); }
  const recordingBytes = total - 4 - frame.timeline.length;
  if (recordingBytes < 8) { await drain(frame.rest.getReader()); return error(400, "Body has no recording"); }

  const id = await captureId(head.bundleId, head.recordedAt);
  const k = keys(id);
  if (await bucket.head(k.meta)) { await drain(frame.rest.getReader()); return sent(id, true); }

  // The movie first and the meta last: a capture is only listed once all of it is stored, so a failure part way
  // leaves nothing the runner would pick up and the phone's retry starts over.
  const fixed = new FixedLengthStream(recordingBytes);
  const piping = frame.rest.pipeTo(fixed.writable);
  await Promise.all([bucket.put(k.recording, fixed.readable, { httpMetadata: { contentType: "video/mp4" } }), piping]);
  await bucket.put(k.timeline, frame.timeline, { httpMetadata: { contentType: "application/json" } });
  const meta: ScrawlCaptureMeta = {
    id, bundleId: head.bundleId, app: head.app, recordedAt: head.recordedAt, receivedAt: new Date().toISOString(),
    duration: head.duration, recordingBytes, timelineBytes: frame.timeline.length,
  };
  await bucket.put(k.meta, JSON.stringify(meta), { httpMetadata: { contentType: "application/json" } });
  await bucket.put(k.pending, id);
  console.log(JSON.stringify({ event: "scrawl_ingest", id, bundleId: head.bundleId, bytes: recordingBytes }));
  return sent(id, false);
}

async function readMeta(bucket: R2Bucket, id: string): Promise<ScrawlCaptureMeta | null> {
  const object = await bucket.get(keys(id).meta);
  return object ? await object.json<ScrawlCaptureMeta>() : null;
}

/**
 * `deviceAuthorized`: the request carries the pairing token or an owner token. `ownerAuthorized`: an owner token
 * (the runner's). The caller checks both before routing here.
 */
export async function handleScrawlRequest(request: Request, env: ScrawlBindings, auth: { device: boolean; owner: boolean }): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (isScrawlDeviceRoute(path) ? !auth.device : !auth.owner) return error(401, "Unauthorized");
  const bucket = env.SCRAWL;
  if (!bucket) return error(503, "Scrawl storage is not configured");

  if (path === "/api/scrawl/health") {
    if (request.method !== "GET" && request.method !== "HEAD") return error(405, "Use GET", { Allow: "GET" });
    return Response.json({ ok: true, name: "isobot" }, { headers: PRIVATE });
  }
  if (path === "/api/scrawl/ingest") {
    if (request.method !== "POST") return error(405, "Use POST", { Allow: "POST" });
    return ingest(request, bucket);
  }
  if (path === "/api/scrawl/pending") {
    if (request.method !== "GET") return error(405, "Use GET", { Allow: "GET" });
    const listed = await bucket.list({ prefix: "pending/", limit: 100 });
    const captures: ScrawlCaptureMeta[] = [];
    for (const object of listed.objects) {
      const id = object.key.slice("pending/".length);
      if (!ID.test(id)) continue;
      const meta = await readMeta(bucket, id);
      if (meta) captures.push(meta);
    }
    captures.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    return Response.json({ captures }, { headers: PRIVATE });
  }
  const file = path.match(/^\/api\/scrawl\/captures\/([0-9a-f]{32})\/(timeline\.json|recording\.mp4)$/);
  if (file) {
    if (request.method !== "GET") return error(405, "Use GET", { Allow: "GET" });
    const object = await bucket.get(file[2] === "timeline.json" ? keys(file[1]).timeline : keys(file[1]).recording);
    if (!object) return error(404, "Not found");
    return new Response(object.body, { headers: {
      ...PRIVATE, "Content-Type": file[2] === "timeline.json" ? "application/json" : "video/mp4",
      "Content-Length": String(object.size),
    } });
  }
  const done = path.match(/^\/api\/scrawl\/captures\/([0-9a-f]{32})\/done$/);
  if (done) {
    if (request.method !== "POST") return error(405, "Use POST", { Allow: "POST" });
    const id = done[1];
    const meta = await readMeta(bucket, id);
    if (!meta) return error(404, "Not found");
    let issueUrl: string | undefined;
    try {
      const input = await request.json<{ issueUrl?: unknown }>();
      if (typeof input?.issueUrl === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/.test(input.issueUrl)) issueUrl = input.issueUrl;
    } catch { /* an empty body just marks it done */ }
    // The runner keeps its own copy in the bundle; the movie and timeline aren't kept here once it has one.
    // The meta stays so a late resend from the phone is still recognised as a duplicate.
    await bucket.put(keys(id).meta, JSON.stringify({ ...meta, issueUrl, doneAt: new Date().toISOString() }), { httpMetadata: { contentType: "application/json" } });
    await bucket.delete([keys(id).recording, keys(id).timeline, keys(id).pending]);
    return new Response(null, { status: 204, headers: PRIVATE });
  }
  return error(404, "Not found");
}
