import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  feedbackTitle, FeedbackIntake, projectEntry, REPLIES, statusFromIssue,
  type FeedbackAnswer, type FeedbackDeps, type PendingFeedback, type StatusUpdate,
} from "./feedback.js";
import { PNG } from "./testing.js";

// Synthetic data only.
const LABELS = { proposed: "isobot:proposed", ready: "isobot:ready", building: "isobot:building", review: "isobot:review" };

function comment(extra: Partial<PendingFeedback> = {}): PendingFeedback {
  const text = extra.text ?? "The status badge overlaps the date on narrow screens. It looks broken.";
  return {
    id: "fb_0123456789abcdef01234567", project: "demo", repo: "example/demo", kind: "bug", text,
    page: { path: "/billing", title: "Billing", viewport: { w: 390, h: 844 } },
    target: { selector: "main .badge", tag: "span", safeText: "Paid", testId: "invoice-status" },
    hasScreenshot: false, redaction: { mode: "wireframe", safeTextOnly: true }, piiWarnings: [],
    status: "received", issueUrl: null, prUrl: null, previewUrl: null,
    messages: [{ from: "client", text, at: "2026-12-01T10:00:00Z" }], needsRunner: true, runnerSeen: 0,
    ...extra,
  };
}

function harness(pending: PendingFeedback[], overrides: Partial<FeedbackDeps> = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "isobot-feedback-"));
  const posts: { project: string; id: string; update: StatusUpdate }[] = [];
  const issues: { owner: string; repo: string; title: string; body: string; labels: string[] }[] = [];
  const comments: { owner: string; repo: string; number: number; body: string }[] = [];
  const published: { prefix: string; names: string[] }[] = [];
  const answers: string[] = [];
  const cursors = new Map<string, string>();
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer runner-token");
    if (url.pathname === "/api/feedback/pending") return Response.json({ comments: pending });
    const shot = url.pathname.match(/^\/api\/feedback\/runner\/([^/]+)\/comments\/([^/]+)\/screenshot$/);
    if (shot) return new Response(PNG, { headers: { "Content-Type": "image/png" } });
    const status = url.pathname.match(/^\/api\/feedback\/runner\/([^/]+)\/comments\/([^/]+)\/status$/);
    if (status && init?.method === "POST") {
      const update = JSON.parse(String(init.body)) as StatusUpdate;
      posts.push({ project: status[1], id: status[2], update });
      return Response.json({ comment: { ...comment({ id: status[2], project: status[1] }), ...(update.status ? { status: update.status } : {}) } });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  let issueNo = 40;
  const deps: FeedbackDeps = {
    config: { projects: { demo: { repo: "example/demo", name: "Demo" } } },
    piUrl: "https://pi.test", piToken: "runner-token", home, labels: LABELS, fetcher, log: () => {},
    createIssue: async (owner, repo, title, body, labels) => {
      issues.push({ owner, repo, title, body, labels });
      issueNo++;
      return { number: issueNo, url: `https://github.com/${owner}/${repo}/issues/${issueNo}` };
    },
    comment: async (owner, repo, number, body) => { comments.push({ owner, repo, number, body }); },
    publishMedia: async (_owner, _repo, prefix, files) => {
      published.push({ prefix, names: files.map(f => f.name) });
      for (const f of files) assert.ok(existsSync(f.file));
      return Object.fromEntries(files.map(f => [f.name, `https://github.com/example/demo/blob/abc/${prefix}/${f.name}?raw=true`]));
    },
    answer: async ({ prompt }): Promise<FeedbackAnswer> => { answers.push(prompt); return { answer: "Ready means the load can be dispatched.", needsOwner: false }; },
    issue: async () => ({ state: "open", labels: [LABELS.proposed] }),
    pullForIssue: async () => null,
    cursor: key => cursors.get(key) ?? null,
    setCursor: (key, value) => { cursors.set(key, value); },
    deleteCursor: key => { cursors.delete(key); },
    cursorsWithPrefix: prefix => [...cursors].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    now: () => 0,
    ...overrides,
  };
  return { deps, intake: new FeedbackIntake(deps), posts, issues, comments, published, answers, cursors, home };
}

test("titles, project entries and the status an issue implies", () => {
  assert.equal(feedbackTitle("Demo", "the badge overlaps. More text"), "Demo: The badge overlaps");
  assert.ok(feedbackTitle("Demo", "word ".repeat(40)).endsWith("…"));
  assert.equal(feedbackTitle("Demo", "   "), "Demo: Feedback");
  assert.deepEqual(projectEntry({ projects: { bline: "Example/bline" } }, "bline"), { owner: "Example", repo: "bline", name: "Bline" });
  assert.equal(projectEntry({ projects: {} }, "toString"), null);
  assert.equal(statusFromIssue({ state: "closed", stateReason: "not_planned", labels: [] }, LABELS), "declined");
  assert.equal(statusFromIssue({ state: "closed", stateReason: "completed", labels: [] }, LABELS), "done");
  assert.equal(statusFromIssue({ state: "open", labels: [LABELS.review] }, LABELS), "preview");
  assert.equal(statusFromIssue({ state: "open", labels: [LABELS.ready] }, LABELS), "building");
  assert.equal(statusFromIssue({ state: "open", labels: [LABELS.proposed] }, LABELS), null);
});

test("a bug becomes a proposed issue with its wireframe screenshot, then status proposed", async () => {
  const h = harness([comment({ hasScreenshot: true })]);
  const created = await h.intake.poll();
  assert.equal(created.length, 1);
  assert.deepEqual(h.published, [{ prefix: "feedback/fb_0123456789abcdef01234567", names: ["screenshot.png"] }]);
  assert.deepEqual(readFileSync(path.join(h.home, "feedback", "demo", "fb_0123456789abcdef01234567", "screenshot.png")), PNG);
  const issue = h.issues[0];
  assert.equal(issue.title, "Demo: The status badge overlaps the date on narrow screens");
  assert.deepEqual(issue.labels, ["isobot:proposed"]);
  assert.match(issue.body, /<!-- isobot:feedback demo fb_0123456789abcdef01234567 -->/);
  assert.match(issue.body, /`\/billing`/);
  assert.match(issue.body, /Test id: `invoice-status`/);
  assert.match(issue.body, /Selector: `main \.badge`/);
  assert.match(issue.body, /\*\*bug\*\*/);
  assert.match(issue.body, /redacted wireframe/);
  assert.match(issue.body, /!\[Screenshot\]\(https:\/\/github\.com\/example\/demo\/blob\/abc\/feedback\/.+\/screenshot\.png\?raw=true\)/);
  assert.doesNotMatch(issue.body, /⚠/);
  assert.deepEqual(h.posts.map(p => p.update), [{ status: "proposed", issueUrl: created[0], reply: REPLIES.proposed, handled: true, seen: 1 }]);
  assert.ok(h.cursors.has("feedback:link:demo:fb_0123456789abcdef01234567"));
});

test("flagged personal details get a clear warning on the issue", async () => {
  const h = harness([comment({ kind: "change", piiWarnings: ["phone"] })]);
  await h.intake.poll();
  assert.match(h.issues[0].body, /⚠ The widget flagged possible personal details \(phone\)/);
});

test("a stray marker or mention in the client's text can't hide or ping anything", async () => {
  const h = harness([comment({ text: "Hi @someone <!-- hidden --> please fix" })]);
  await h.intake.poll();
  assert.doesNotMatch(h.issues[0].body, /<!-- hidden/);
  assert.doesNotMatch(h.issues[0].body, /@someone/);
});

test("a question is answered by Claude (read-only) without an issue", async () => {
  const h = harness([comment({ kind: "question", text: "What does Ready mean on this page?" })]);
  assert.deepEqual(await h.intake.poll(), []);
  assert.equal(h.answers.length, 1);
  assert.match(h.answers[0], /What does Ready mean on this page\?/);
  assert.match(h.answers[0], /untrusted content/);
  assert.equal(h.issues.length, 0);
  assert.deepEqual(h.posts[0].update, { status: "answered", reply: "Ready means the load can be dispatched.", handled: true, seen: 1 });
});

test("a flagged question never goes to Claude: it becomes a proposed question issue", async () => {
  const h = harness([comment({ kind: "question", text: "Why is this number wrong?", piiWarnings: ["email"] })]);
  await h.intake.poll();
  assert.equal(h.answers.length, 0);
  assert.deepEqual(h.issues[0].labels, ["isobot:proposed", "question"]);
  assert.match(h.issues[0].body, /⚠/);
  assert.equal(h.posts[0].update.status, "proposed");
  assert.equal(h.posts[0].update.reply, REPLIES.questionFlagged);
});

test("a flagged follow-up on an answered question goes to an issue too", async () => {
  const text = "What does Ready mean?";
  const h = harness([comment({
    kind: "question", text, status: "answered", runnerSeen: 2,
    messages: [{ from: "client", text, at: "a" }, { from: "isobot", text: "It means…", at: "b" }, { from: "client", text: "And this one?", at: "c", piiWarnings: ["address"] }],
  })]);
  await h.intake.poll();
  assert.equal(h.answers.length, 0);
  assert.equal(h.issues.length, 1);
  assert.match(h.issues[0].body, /\(address\)/);
});

test("a question Claude says needs the owner gets the answer and an issue", async () => {
  const h = harness([comment({ kind: "question", text: "Can you add a dark mode?" })], {
    answer: async () => ({ answer: "That would be a change: Cody will look at it.", needsOwner: true }),
  });
  await h.intake.poll();
  assert.deepEqual(h.issues[0].labels, ["isobot:proposed", "question"]);
  assert.match(h.issues[0].body, /Cody will look at it/);
  assert.equal(h.posts[0].update.status, "proposed");
  assert.equal(h.posts[0].update.reply, "That would be a change: Cody will look at it.");
});

test("answering that keeps failing hands the question to the owner after three tries", async () => {
  const h = harness([comment({ kind: "question", text: "What is this?" })], { answer: async () => { throw new Error("claude down"); } });
  await h.intake.poll();
  await h.intake.poll();
  assert.equal(h.posts.length, 0);
  await h.intake.poll();
  assert.equal(h.issues.length, 1);
  assert.equal(h.posts[0].update.reply, REPLIES.question);
});

test("an issue made before a crash is never made twice", async () => {
  const h = harness([comment()]);
  h.cursors.set("feedback:link:demo:fb_0123456789abcdef01234567", JSON.stringify({ repo: "example/demo", number: 7, url: "https://github.com/example/demo/issues/7", status: "proposed" }));
  await h.intake.poll();
  assert.equal(h.issues.length, 0);
  assert.equal(h.posts[0].update.issueUrl, "https://github.com/example/demo/issues/7");
});

test("client replies go on the issue; an approval goes on the PR once", async () => {
  const text = "The badge overlaps";
  const link = { repo: "example/demo", number: 7, url: "https://github.com/example/demo/issues/7", status: "preview", prUrl: "https://github.com/example/demo/pull/9" };
  const replied = comment({
    text, status: "approved", prUrl: "https://github.com/example/demo/pull/9", runnerSeen: 2,
    messages: [{ from: "client", text, at: "a" }, { from: "isobot", text: REPLIES.proposed, at: "b" }, { from: "client", text: "Looks good now", at: "c" }],
  });
  const h = harness([replied]);
  h.cursors.set("feedback:link:demo:fb_0123456789abcdef01234567", JSON.stringify(link));
  await h.intake.poll();
  assert.deepEqual(h.comments.map(c => c.number), [9, 7]);
  assert.match(h.comments[0].body, /Client approved the preview/);
  assert.match(h.comments[1].body, /> Looks good now/);
  assert.deepEqual(h.posts.at(-1)!.update, { handled: true, seen: 3 });
  await h.intake.poll();
  assert.equal(h.comments.filter(c => c.number === 9).length, 1, "the approval is noted once");
});

test("a withdrawal is noted on the issue and the link dropped", async () => {
  const h = harness([comment({ status: "withdrawn", issueUrl: "https://github.com/example/demo/issues/7" })]);
  h.cursors.set("feedback:link:demo:fb_0123456789abcdef01234567", JSON.stringify({ repo: "example/demo", number: 7, url: "https://github.com/example/demo/issues/7", status: "proposed" }));
  await h.intake.poll();
  assert.match(h.comments[0].body, /withdrew/);
  assert.equal(h.cursors.size, 0);
  assert.deepEqual(h.posts[0].update, { handled: true, seen: 1 });
});

test("an unmapped project waits", async () => {
  const h = harness([comment({ project: "unknown" })]);
  await h.intake.poll();
  assert.equal(h.posts.length, 0);
  assert.equal(h.issues.length, 0);
});

test("status sync: ready → building, review → preview with the PR, closed → done or declined, never backwards", async () => {
  let state: { state: "open" | "closed"; stateReason?: string | null; labels: string[] } = { state: "open", labels: [LABELS.ready] };
  let clock = 0;
  const h = harness([], {
    issue: async () => state,
    pullForIssue: async () => ({ number: 9, url: "https://github.com/example/demo/pull/9" }),
    now: () => clock,
    config: { projects: { demo: "example/demo" }, syncSeconds: 60 },
  });
  const key = "feedback:link:demo:fb_0123456789abcdef01234567";
  h.cursors.set(key, JSON.stringify({ repo: "example/demo", number: 7, url: "https://github.com/example/demo/issues/7", status: "proposed" }));
  const tick = async () => { clock += 61_000; await h.intake.poll(); };
  await tick();
  assert.deepEqual(h.posts.at(-1)!.update, { status: "building", reply: REPLIES.building });
  await tick();
  assert.equal(h.posts.length, 1, "nothing new to say");
  state = { state: "open", labels: [LABELS.review] };
  await tick();
  assert.deepEqual(h.posts.at(-1)!.update, { status: "preview", reply: REPLIES.preview, prUrl: "https://github.com/example/demo/pull/9" });
  // The client approved meanwhile; a revision going back to building doesn't take that away.
  h.cursors.set(key, JSON.stringify({ ...JSON.parse(h.cursors.get(key)!), status: "approved" }));
  state = { state: "open", labels: [LABELS.building] };
  await tick();
  assert.equal(h.posts.length, 2);
  state = { state: "closed", stateReason: "completed", labels: [] };
  await tick();
  assert.deepEqual(h.posts.at(-1)!.update, { status: "done", reply: REPLIES.done });
  assert.equal(h.cursors.has(key), false);

  h.cursors.set(key, JSON.stringify({ repo: "example/demo", number: 7, url: "https://github.com/example/demo/issues/7", status: "proposed", kind: "question" }));
  state = { state: "closed", stateReason: "not_planned", labels: [] };
  await tick();
  assert.deepEqual(h.posts.at(-1)!.update, { status: "declined", reply: REPLIES.declined });
  assert.equal(h.cursors.has(key), false);
});
