import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunnerConfig } from "./config.js";
import { triagePrompt, type TriageDecision, type TriageItem } from "./builder.js";
import { Notifier } from "./notify.js";
import { Store } from "./store.js";
import { simpleParser } from "mailparser";
import { chooseProposals, AppStoreSource, autoApproves, clearIssueCache, DiscordSource, emailBody, GitHubSource, triage, VoxSource } from "./triage.js";
import { exampleConfig, FakeBuilder, FakeDiscord, FakeGitHub } from "./testing.js";
import { sentAt } from "./discordRecords.js";
import { reportersOf } from "./reporters.js";

const channels = [
  { id: "1000000000000000001", name: "TIME.MD", type: 4, parentId: null },
  { id: "1000000000000000002", name: "general", type: 0, parentId: "1000000000000000001" },
  { id: "1000000000000000003", name: "voice", type: 2, parentId: "1000000000000000001" },
  { id: "1000000000000000004", name: "Off Topic", type: 4, parentId: null },
  { id: "1000000000000000005", name: "random", type: 0, parentId: "1000000000000000004" },
  { id: "1000000000000000006", name: "a thread", type: 11, parentId: "1000000000000000002" },
];

function message(id: string, channelId: string, content: string, username = "fan") {
  return { id, channelId, channelName: "general", author: { username, displayName: username }, content, jumpUrl: `https://discord.com/channels/1/${channelId}/${id}`, createdAt: "" };
}

function fakeDiscord(pages: Record<string, ReturnType<typeof message>[]>) {
  const requests: string[] = [];
  const fetcher = (async (url: string) => {
    requests.push(url);
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/channels")) return Response.json({ channels });
    const list = pages[parsed.searchParams.get("channelId")!] ?? [];
    return Response.json({ messages: list });
  }) as typeof fetch;
  return { fetcher, requests };
}

test("Discord source maps categories to repos, starts at now, then returns only new messages", async () => {
  const store = new Store(":memory:");
  const pages: Record<string, ReturnType<typeof message>[]> = {
    "1000000000000000002": [message("2000000000000000002", "1000000000000000002", "old")],
    "1000000000000000006": [],
  };
  const { fetcher, requests } = fakeDiscord(pages);
  const source = new DiscordSource("https://pi.test", "token", { "time.md": "codybontecou/time.md" }, fetcher);

  const first = await source.collect(store);
  assert.deepEqual(first.items, [], "first pass only records where to start");
  assert.deepEqual(Object.entries(first.cursors).filter(([key]) => key.startsWith("discord:")), [["discord:1000000000000000002", "2000000000000000002"]]);
  assert.equal(store.cursor("discord:1000000000000000002"), null, "cursors wait for triage to succeed");
  for (const [key, value] of Object.entries(first.cursors)) store.setCursor(key, value);
  assert.ok(!requests.some(r => r.includes("1000000000000000005")), "unmapped categories are skipped");
  assert.ok(!requests.some(r => r.includes("1000000000000000003")), "voice channels are skipped");

  pages["1000000000000000002"] = [
    message("2000000000000000004", "1000000000000000002", "The export button crashes on iPad"),
    message("2000000000000000003", "1000000000000000002", "status", "isobot"),
    message("2000000000000000002", "1000000000000000002", "old"),
  ];
  const second = await source.collect(store);
  const items = second.items;
  assert.deepEqual(items.map(i => [i.id, i.repo]), [["discord:2000000000000000004", "codybontecou/time.md"]]);
  assert.match(items[0].text, /^\[#general\] The export button crashes/);
  assert.equal(second.cursors["discord:1000000000000000002"], "2000000000000000004");
  store.setCursor("discord:1000000000000000002", "2000000000000000004");
  assert.deepEqual((await source.collect(store)).items, [], "nothing new on the next pass");
});

test("a Discord pass records the server's sections and what was read, and leaves switched-off apps alone", async () => {
  const store = new Store(":memory:");
  const general = "1000000000000000002";
  const { fetcher, requests } = fakeDiscord({ [general]: [message("2000000000000000003", general, "status", "isobot"), message("2000000000000000002", general, "hi")] });
  let on = true;
  const source = new DiscordSource("https://pi.test", "token", { "time.md": "codybontecou/time.md" }, fetcher, undefined, () => on);
  const { cursors } = await source.collect(store);
  const layout = JSON.parse(cursors["discord-layout"]);
  assert.equal(layout.guild, "1");
  assert.deepEqual(layout.sections[0], { name: "TIME.MD", channels: [{ id: general, name: "general" }, { id: "1000000000000000003", name: "voice" }] }, "threads are left out");
  const read = JSON.parse(cursors["discord-read:codybontecou/time.md"]);
  assert.deepEqual([read.newest, read.failed], [sentAt("2000000000000000002"), []], "isobot's own messages don't count");

  store.setCursor(`discord:${general}`, "2000000000000000002");
  on = false;
  requests.length = 0;
  const off = await source.collect(store);
  assert.deepEqual([off.items, requests.length], [[], 1], "only the channel list is asked for");
  assert.equal(off.cursors["discord-read:codybontecou/time.md"], undefined);
  assert.equal(store.cursor(`discord:${general}`), null, "switched back on, it starts from then");
});

test("a Discord report spread over a video and short follow-ups reaches triage as one item, with its thread's context", async () => {
  const store = new Store(":memory:");
  const thread = "1000000000000000006";
  const at = (minutes: number) => new Date(Date.UTC(2026, 11, 7, 6, minutes)).toISOString();
  const tester = (id: string, content: string, minutes: number, attachments: { filename: string; contentType: string }[] = []) =>
    ({ ...message(id, thread, content, "tester"), author: { id: "7", username: "tester", displayName: "Tester" }, createdAt: at(minutes), attachments });
  const owner = { ...message("2000000000000000010", thread, "Thanks, looking into it <@7>", "cody"), author: { id: "1", username: "cody", displayName: "Cody" }, createdAt: at(1) };
  const pages: Record<string, unknown[]> = { [thread]: [owner] };
  const fetcher = (async (url: string) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/channels")) return Response.json({ channels });
    return Response.json({ messages: pages[parsed.searchParams.get("channelId")!] ?? [] });
  }) as typeof fetch;
  const source = new DiscordSource("https://pi.test", "token", { "time.md": "codybontecou/time.md" }, fetcher, async () => new Set(["1"]));
  for (const [key, value] of Object.entries((await source.collect(store)).cursors)) store.setCursor(key, value);

  pages[thread] = [
    tester("2000000000000000013", "So right now it's unusable", 5),
    tester("2000000000000000012", "This happened for the first time with the latest TestFlight", 3),
    tester("2000000000000000011", "", 2, [{ filename: "RPReplay.mov", contentType: "video/quicktime" }]),
    owner,
  ];
  const { items } = await source.collect(store);
  assert.equal(items.length, 1, "one person's run of messages is one item");
  const [item] = items;
  assert.equal(item.id, "discord:2000000000000000011");
  assert.deepEqual(item.seenIds, ["discord:2000000000000000012", "discord:2000000000000000013"]);
  assert.equal(item.text, '[thread "a thread" in #general] [attached video: RPReplay.mov]\nThis happened for the first time with the latest TestFlight\nSo right now it\'s unusable');
  assert.equal(item.context, "Cody (developer): Thanks, looking into it @member");
  assert.equal(item.thread, thread);
  assert.equal(item.filedIssue, undefined);
  assert.doesNotMatch(triagePrompt({ items, repos: [], maxProposals: 1 }), /seenIds|"thread"/, "bookkeeping never reaches the model");

  store.setCursor(`triage:discord-issue:${thread}`, "https://github.com/codybontecou/time.md/issues/9");
  store.setCursor(`discord:${thread}`, "2000000000000000013");
  pages[thread] = [tester("2000000000000000014", "any news?", 9), ...pages[thread]];
  const again = await source.collect(store);
  assert.equal(again.items[0].filedIssue, "https://github.com/codybontecou/time.md/issues/9", "follow-ups know the issue already filed from their thread");
  assert.match(again.items[0].context!, /Tester: \[attached video: RPReplay\.mov\]/);
});

test("triage marks every folded message seen, remembers the issue a thread produced, and lists who waits on a reply", async () => {
  const config = { ...exampleConfig(), autoApprove: undefined };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const builder = new FakeBuilder();
  builder.triageResult = {
    digest: "",
    decisions: [{ id: "discord:5", action: "propose", repo: "codybontecou/time.md", kind: "bug", scope: "small", title: "UI unresponsive since the latest TestFlight", spec: "Steps…", confidence: 0.8, reason: "video plus follow-ups" }],
    waiting: [
      { id: "discord:5", note: "UI unusable since the latest TestFlight, asked twice" },
      { id: "email:1", note: "emails are answered elsewhere" },
    ],
  };
  const posted: string[] = [];
  const notifier = new Notifier({ webhookUrl: "https://discord.test/webhook", fetcher: (async (_url: string, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)).content);
    return new Response(null, { status: 204 });
  }) as typeof fetch });
  const sources = [{ name: "fake", collect: async () => ({ cursors: {}, items: [
    { id: "discord:5", source: "discord" as const, repo: "codybontecou/time.md", author: "fan", url: "https://discord.com/channels/1/6/5", text: "[attached video: a.mov]", seenIds: ["discord:7"], thread: "6" },
    { id: "email:1", source: "email" as const, repo: null, author: "a", url: null, text: "question" },
  ] }) }];

  await triage({ config, store, github, builder, notifier, sources });
  assert.ok(store.isSeen("triage", "discord:5") && store.isSeen("triage", "discord:7"));
  assert.equal(store.cursor("triage:discord-issue:6"), "https://github.com/codybontecou/time.md/issues/1");
  assert.match(posted[0], /🙋 \*\*Waiting on you\*\*/);
  assert.match(posted[0], /• codybontecou\/time\.md: UI unusable since the latest TestFlight, asked twice <https:\/\/discord\.com\/channels\/1\/6\/5> \(filed: <https:\/\/github\.com\/codybontecou\/time\.md\/issues\/1>\)/);
  assert.doesNotMatch(posted[0], /emails are answered elsewhere/);
});

function manyTriage(decisions: (Partial<TriageDecision> & { id: string; title: string })[], items: TriageItem[], over: Partial<RunnerConfig> = {}) {
  clearIssueCache();
  const config: RunnerConfig = { ...exampleConfig(), autoApprove: undefined, reporters: {}, ...over };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const builder = new FakeBuilder();
  builder.triageResult = { digest: "", decisions: decisions.map(d => ({ action: "propose", repo: "codybontecou/time.md", kind: "bug", scope: "major", spec: "Spec", confidence: 0.8, reason: "r", sameAs: null, ...d })) };
  const posted: string[] = [];
  const notifier = new Notifier({ webhookUrl: "https://discord.test/webhook", fetcher: (async (_url: string, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)).content);
    return new Response(null, { status: 204 });
  }) as typeof fetch });
  return { store, github, posted, run: () => triage({ config, store, github, builder, notifier, sources: [{ name: "fake", collect: async () => ({ cursors: {}, items }) }] }) };
}
const fromDiscord = (n: number, extra: Partial<TriageItem> = {}): TriageItem =>
  ({ id: `discord:${n}`, source: "discord", repo: "codybontecou/time.md", author: "fan", url: `https://discord.com/channels/1/6/${n}`, text: "report", ...extra });

test("one Discord message with several problems becomes one issue each, all remembered for its thread and reporter", async () => {
  const { store, github, run } = manyTriage([
    { id: "discord:5", title: "Show progress while resolving", scope: "small", confidence: 0.9 },
    { id: "discord:5", title: "Merge loops after resolving", confidence: 0.85 },
    { id: "discord:5", title: "Settings menus overlap", kind: "feature", confidence: 0.7 },
    { id: "discord:8", title: "Widget is blank", confidence: 0.6 },
  ], [fromDiscord(5, { thread: "6" }), fromDiscord(8)], { autoApprove: { sources: ["discord"], kinds: ["bug"], minConfidence: 0.8 } });
  const report = await run();
  assert.deepEqual(report.proposals.map(p => [p.title, p.approved]), [
    ["Show progress while resolving", true], ["Widget is blank", false], ["Merge loops after resolving", false], ["Settings menus overlap", false],
  ], "every item's best comes before anyone's second, and each has its own scope");
  assert.equal(store.cursor("triage:discord-issue:6"), [1, 3, 4].map(n => `https://github.com/codybontecou/time.md/issues/${n}`).join(" "));
  assert.equal(github.get("codybontecou", "time.md", 3).title, "Merge loops after resolving");
  assert.equal(reportersOf(store, "codybontecou", "time.md", 3)!.reporters[0].about, "Merge loops after resolving");
  assert.equal(reportersOf(store, "codybontecou", "time.md", 2)!.reporters[0].about, undefined, "a single report needs no naming");
});

test("proposals over the item's or the pass's limit are named in the digest, and don't crowd out other reports", async () => {
  const items = [fromDiscord(5), fromDiscord(8)];
  const { run, posted } = manyTriage([
    ...[1, 2, 3, 4].map(n => ({ id: "discord:5", title: `Point ${n}`, confidence: 0.95 - n / 100 })),
    { id: "discord:8", title: "Someone else", confidence: 0.5 },
  ], items, { maxProposalsPerItem: 3, maxProposalsPerTriage: 3 });
  const report = await run();
  assert.deepEqual(report.proposals.map(p => p.title), ["Point 1", "Someone else", "Point 2"]);
  assert.match(posted[0], /not filed/);
  assert.match(posted[0], /Point 3 \(from <https:\/\/discord\.com\/channels\/1\/6\/5>\)/);
  assert.match(posted[0], /Point 4/);
});

test("a GitHub issue stays one proposal, and two points on the same existing issue join it once", () => {
  const decide = (id: string, title: string, sameAs: number | null = null): TriageDecision =>
    ({ id, action: "propose", repo: "o/r", kind: "bug", scope: "small", title, spec: "s", confidence: 0.9, reason: "", sameAs });
  const items = new Map<string, TriageItem>([
    ["github:o/r#1", { id: "github:o/r#1", source: "github", repo: "o/r", author: "a", url: null, text: "" }],
    ["discord:1", { id: "discord:1", source: "discord", repo: "o/r", author: "a", url: null, text: "" }],
  ]);
  const { chosen, over } = chooseProposals([
    decide("github:o/r#1", "A"), decide("github:o/r#1", "B"), decide("discord:1", "C", 7), decide("discord:1", "D", 7), decide("discord:1", "E"),
  ], items, {});
  assert.deepEqual(chosen.map(d => d.title), ["A", "C", "E"]);
  assert.deepEqual(over.map(d => d.title), ["B"]);
});

test("GitHub source returns untriaged issues once", async () => {
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const source = new GitHubSource(github, () => [{ owner: "codybontecou", repo: "time.md" }], ["isobot:proposed", "isobot:ready"]);
  const first = await source.collect(store);
  assert.deepEqual(first.items, []);
  for (const [key, value] of Object.entries(first.cursors)) store.setCursor(key, value);
  github.add("codybontecou", "time.md", 1, "Bug report", []);
  github.add("codybontecou", "time.md", 2, "Already proposed", ["isobot:proposed"]);
  const { items } = await source.collect(store);
  assert.deepEqual(items.map(i => i.id), ["github:codybontecou/time.md#1"]);
  store.markSeen("triage", items[0].id);
  assert.deepEqual((await source.collect(store)).items, []);
});

test("triage turns proposals into labelled issues that wait for approval", async () => {
  const config = { ...exampleConfig(), autoApprove: undefined };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const builder = new FakeBuilder();
  github.add("codybontecou", "time.md", 1, "Existing bug", []);
  builder.triageResult = {
    digest: "One crash report.",
    decisions: [
      { id: "discord:5", action: "propose", repo: "codybontecou/time.md", kind: "bug", scope: "small", title: "Fix iPad export crash", spec: "Steps…", confidence: 0.9, reason: "clear bug" },
      { id: "github:codybontecou/time.md#1", action: "propose", repo: "codybontecou/time.md", kind: "bug", scope: "small", title: "Existing bug", spec: "Spec…", confidence: 0.8, reason: "real" },
      { id: "discord:6", action: "ignore", repo: null, kind: "feature", scope: "small", title: "", spec: "", confidence: 0, reason: "chat" },
    ],
  };
  const posted: string[] = [];
  const notifier = new Notifier({ webhookUrl: "https://discord.test/webhook", fetcher: (async (_url: string, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)).content);
    return new Response(null, { status: 204 });
  }) as typeof fetch });
  const sources = [{
    name: "fake",
    collect: async () => ({ cursors: { "fake:cursor": "42" }, items: [
      { id: "discord:5", source: "discord" as const, repo: "codybontecou/time.md", author: "fan", url: "https://discord.com/channels/1/2/5", text: "export crashes" },
      { id: "github:codybontecou/time.md#1", source: "github" as const, repo: "codybontecou/time.md", author: "fan", url: "https://github.com/codybontecou/time.md/issues/1", text: "bug" },
      { id: "discord:6", source: "discord" as const, repo: "codybontecou/time.md", author: "fan", url: null, text: "hi" },
    ] }),
  }];

  const report = await triage({ config, store, github, builder, notifier, sources });
  assert.equal(report.items, 3);
  assert.equal(report.proposals.length, 2);
  const created = github.get("codybontecou", "time.md", 2);
  assert.equal(created.title, "Fix iPad export crash");
  assert.deepEqual(created.labels, ["isobot:proposed", "bug"]);
  assert.match(created.body, /Source:\*\* discord message from fan: https:\/\/discord.com/);
  assert.match(created.body, /isobot:triage:discord:5/);
  assert.deepEqual(github.get("codybontecou", "time.md", 1).labels, ["isobot:proposed"]);
  assert.match(github.commentsFor("codybontecou", "time.md", 1)[0], /## isobot proposal/);
  assert.ok(!github.get("codybontecou", "time.md", 2).labels.includes("isobot:ready"), "proposals never self-approve");
  assert.ok(store.isSeen("triage", "discord:6"));
  assert.match(posted[0], /2 proposals/);
  assert.match(posted[0], /One crash report/);
  assert.equal(store.cursor("fake:cursor"), "42", "cursors commit after a successful pass");
});

test("a failed triage pass keeps cursors so the items come back next time", async () => {
  const config = exampleConfig();
  const store = new Store(":memory:");
  const builder = new FakeBuilder();
  builder.triage = async () => { throw new Error("model timeout"); };
  const sources = [{ name: "fake", collect: async () => ({ cursors: { "fake:cursor": "99" }, items: [
    { id: "discord:1", source: "discord" as const, repo: null, author: "a", url: null, text: "x" },
  ] }) }];
  await assert.rejects(triage({ config, store, github: new FakeGitHub(), builder, notifier: new Notifier(), sources }), /model timeout/);
  assert.equal(store.cursor("fake:cursor"), null);
  assert.equal(store.isSeen("triage", "discord:1"), false);
});

test("proposals in public repos omit who said it and never link email", async () => {
  const config = exampleConfig();
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  github.publicRepos.add("codybontecou/time.md");
  const builder = new FakeBuilder();
  let publicRepos: string[] | undefined;
  builder.triage = async input => {
    publicRepos = (input as { publicRepos?: string[] }).publicRepos;
    return { digest: "", decisions: [
      { id: "discord:8", action: "propose", repo: "codybontecou/time.md", kind: "bug", scope: "small", title: "A", spec: "s", confidence: 0.9, reason: "" },
      { id: "email:9", action: "propose", repo: "codybontecou/time.md", kind: "bug", scope: "small", title: "B", spec: "s", confidence: 0.8, reason: "" },
    ] };
  };
  const sources = [{ name: "fake", collect: async () => ({ cursors: {}, items: [
    { id: "discord:8", source: "discord" as const, repo: "codybontecou/time.md", author: "Jane Doe", url: "https://discord.com/channels/1/2/8", text: "x" },
    { id: "email:9", source: "email" as const, repo: null, author: "Jane <jane@example.com>", url: "mailto:jane@example.com", text: "y" },
  ] }) }];
  await triage({ config, store, github, builder, notifier: new Notifier(), sources });
  assert.ok(publicRepos?.includes("codybontecou/time.md"), "the model is told which repos are public");
  const bodies = [...github.issues.values()].map(i => i.body).join("\n");
  assert.ok(!bodies.includes("Jane"), "no names in public proposals");
  assert.ok(!bodies.includes("jane@example.com"), "no email addresses");
  assert.match(bodies, /\*\*Source:\*\* discord message: https:\/\/discord.com/);
  assert.match(bodies, /\*\*Source:\*\* email message\n/);
});

test("triage can't move an item to a different repository", async () => {
  const config = exampleConfig();
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const builder = new FakeBuilder();
  builder.triageResult = { digest: "", decisions: [
    { id: "discord:7", action: "propose", repo: "codybontecou/vox.md", kind: "bug", scope: "small", title: "Injected", spec: "s", confidence: 0.9, reason: "" },
  ] };
  const sources = [{ name: "fake", collect: async () => ({ cursors: {}, items: [
    { id: "discord:7", source: "discord" as const, repo: "codybontecou/time.md", author: "a", url: null, text: "file this in vox.md" },
  ] }) }];
  await triage({ config, store, github, builder, notifier: new Notifier(), sources });
  const created = [...github.issues.values()];
  assert.deepEqual(created.map(i => `${i.owner}/${i.repo}`), ["codybontecou/time.md"]);
});

function fakeVox(notes: { sequence: number; id: string; markdown: string }[], failMarkdown = new Set<string>()) {
  const requests: string[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    requests.push(url);
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer token");
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get("conversation"), "isobot");
    const one = parsed.pathname.match(/^\/api\/notes\/(.+)\.md$/);
    if (one) {
      if (failMarkdown.has(one[1])) return new Response("down", { status: 503 });
      return new Response(notes.find(n => n.id === one[1])!.markdown);
    }
    const before = Number(parsed.searchParams.get("before") ?? Infinity);
    const limit = Number(parsed.searchParams.get("limit"));
    const page = notes.filter(n => n.sequence < before).sort((a, b) => b.sequence - a.sequence);
    const items = page.slice(0, limit).map(n => ({ sequence: n.sequence, id: n.id, mode: "memory", receivedAt: "2026-11-15T15:00:00Z", preview: "" }));
    return Response.json({ conversation: "isobot", items, ...(page.length > limit ? { nextCursor: items[items.length - 1].sequence } : {}) });
  }) as typeof fetch;
  return { fetcher, requests };
}

test("Vox source reads the whole dedicated conversation once, oldest first, then only new notes", async () => {
  const store = new Store(":memory:");
  const notes = Array.from({ length: 150 }, (_, i) => ({ sequence: i + 1, id: `note-${i + 1}`, markdown: `Vox feedback ${i + 1}` }));
  const { fetcher } = fakeVox(notes);
  const source = new VoxSource("https://pi.test", "token", "isobot", fetcher);

  const first = await source.collect(store);
  assert.equal(first.items.length, 150, "notes sent before the runner existed still count, across pages");
  assert.deepEqual([first.items[0].id, first.items[149].id], ["vox:note-1", "vox:note-150"]);
  assert.deepEqual(first.items[0], {
    id: "vox:note-1", source: "vox", repo: null, url: null, author: "owner",
    text: "[Vox.md voice note, 2026-11-15T15:00:00Z]\n\nVox feedback 1",
  });
  assert.deepEqual(first.cursors, { "vox:isobot": "150" });
  assert.equal(store.cursor("vox:isobot"), null, "cursors wait for triage to succeed");
  store.setCursor("vox:isobot", "150");

  notes.push({ sequence: 151, id: "note-151", markdown: "  " }, { sequence: 152, id: "note-152", markdown: "Lock screen opens a new note" });
  const second = await source.collect(store);
  assert.deepEqual(second.items.map(i => i.id), ["vox:note-152"], "blank notes are skipped");
  assert.deepEqual(second.cursors, { "vox:isobot": "152" });
  store.setCursor("vox:isobot", "152");
  assert.deepEqual(await source.collect(store), { items: [], cursors: {} });
});

test("a Vox note that can't be read fails the source so its cursor stays put", async () => {
  const store = new Store(":memory:");
  const { fetcher } = fakeVox([{ sequence: 1, id: "a", markdown: "one" }, { sequence: 2, id: "b", markdown: "two" }], new Set(["b"]));
  await assert.rejects(new VoxSource("https://pi.test", "token", "isobot", fetcher).collect(store), /HTTP 503/);
  assert.equal(store.cursor("vox:isobot"), null);
});

function voxTriage(decisions: { id: string; repo: string; title: string; confidence: number; scope?: "small" | "major" }[], voxConfig?: object, autoApprove?: RunnerConfig["autoApprove"]) {
  const config = { ...exampleConfig(), vox: { conversation: "isobot", autoApprove: true, ...voxConfig }, autoApprove };
  const github = new FakeGitHub();
  const builder = new FakeBuilder();
  builder.triageResult = {
    digest: "",
    decisions: decisions.map(d => ({ scope: "small" as const, ...d, action: "propose" as const, kind: "bug" as const, spec: "Spec", reason: "owner asked" })),
  };
  const posted: string[] = [];
  const notifier = new Notifier({ webhookUrl: "https://discord.test/webhook", fetcher: (async (_url: string, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)).content);
    return new Response(null, { status: 204 });
  }) as typeof fetch });
  const sources = [{
    name: "fake",
    collect: async () => ({ cursors: {}, items: [
      { id: "vox:n1", source: "vox" as const, repo: null, author: "owner", url: null, text: "voice note" },
      { id: "discord:9", source: "discord" as const, repo: "codybontecou/vox.md", author: "fan", url: "https://discord.com/x", text: "msg" },
    ] }),
  }];
  return { config, github, builder, posted, run: () => triage({ config, store: new Store(":memory:"), github, builder, notifier, sources }) };
}

test("confident proposals from the owner's Vox notes are filed ready to build; nothing else is", async () => {
  const { github, run, posted, builder } = voxTriage([
    { id: "vox:n1", repo: "codybontecou/vox.md", title: "One-tap recording", confidence: 0.9 },
    { id: "vox:n1", repo: "codybontecou/vox.md", title: "Unclear tweak", confidence: 0.5 },
    { id: "discord:9", repo: "codybontecou/vox.md", title: "Community ask", confidence: 0.95 },
  ]);
  const report = await run();
  assert.deepEqual(report.proposals.map(p => [p.title, p.approved]), [["Community ask", false], ["One-tap recording", true], ["Unclear tweak", false]]);
  const byTitle = (title: string) => [1, 2, 3].map(n => github.get("codybontecou", "vox.md", n)).find(issue => issue.title === title)!;
  assert.deepEqual(byTitle("One-tap recording").labels, ["isobot:ready", "isobot:auto", "bug"], "the owner's notes are marked for end-to-end work");
  assert.match(byTitle("One-tap recording").body, /\*\*Source:\*\* the owner's Vox.md voice note/);
  assert.match(byTitle("One-tap recording").body, /approved automatically.*isobot:stop/);
  assert.deepEqual(byTitle("Unclear tweak").labels, ["isobot:proposed", "bug"], "low confidence still waits");
  assert.deepEqual(byTitle("Community ask").labels, ["isobot:proposed", "bug"], "only the owner's notes self-approve");
  assert.match(posted[0], /🏗 One-tap recording/);
  assert.match(posted[0], /add `isobot:stop` to cancel/);
});

test("autoApprove off keeps Vox proposals waiting, and one note yields at most maxProposalsPerNote issues", async () => {
  const { github, run } = voxTriage([1, 2, 3].map(n => ({ id: "vox:n1", repo: "codybontecou/vox.md", title: `Change ${n}`, confidence: 0.9 - n / 100 })),
    { autoApprove: false, maxProposalsPerNote: 2 });
  const report = await run();
  assert.deepEqual(report.proposals.map(p => p.title), ["Change 1", "Change 2"]);
  assert.ok(report.proposals.every(p => !p.approved));
  assert.deepEqual(github.get("codybontecou", "vox.md", 1).labels, ["isobot:proposed", "bug"]);
});

function review(id: number, rating: number, title: string) {
  return {
    id: { label: String(id) }, title: { label: title }, content: { label: `${title} body` }, updated: { label: "2026-11-15T10:00:00-07:00" },
    author: { name: { label: "reviewer" } }, "im:rating": { label: String(rating) }, "im:version": { label: "2.5.4" },
  };
}

function fakeFeed(feeds: Record<string, unknown[]>, failing = new Set<string>()) {
  const requests: string[] = [];
  const fetcher = (async (url: string) => {
    requests.push(url);
    const [, country, app] = url.match(/itunes\.apple\.com\/(\w\w)\/rss\/customerreviews\/page=1\/id=(\d+)\/sortby=mostrecent\/json$/)!;
    if (failing.has(`${app}:${country}`)) return new Response("busy", { status: 503 });
    const entries = feeds[`${app}:${country}`] ?? [];
    // Apple returns a single entry as an object rather than an array.
    return Response.json({ feed: entries.length === 0 ? {} : { entry: entries.length === 1 ? entries[0] : entries } });
  }) as typeof fetch;
  return { fetcher, requests };
}

test("App Store source records a starting point, then returns only newer reviews per storefront", async () => {
  const store = new Store(":memory:");
  const feeds: Record<string, unknown[]> = { "123456:us": [review(10, 5, "Great")], "123456:gb": [] };
  const { fetcher } = fakeFeed(feeds);
  const source = new AppStoreSource({ apps: { "123456": "codybontecou/vox.md" }, countries: ["us", "gb"] }, fetcher);

  const first = await source.collect(store);
  assert.deepEqual(first.items, [], "first contact only records where to start");
  assert.deepEqual(first.cursors, { "appstore:123456:us": "10", "appstore:123456:gb": "0" });
  for (const [key, value] of Object.entries(first.cursors)) store.setCursor(key, value);

  feeds["123456:us"] = [{ "im:name": { label: "the app itself" } }, review(12, 1, "Crashes on launch"), review(11, 4, "Nice"), review(10, 5, "Great")];
  feeds["123456:gb"] = [review(9, 2, "Sync lost my notes")];
  const second = await source.collect(store);
  assert.deepEqual(second.items.map(i => [i.id, i.rating, i.repo]), [
    ["appstore:9", 2, "codybontecou/vox.md"], ["appstore:11", 4, "codybontecou/vox.md"], ["appstore:12", 1, "codybontecou/vox.md"],
  ], "a storefront with no reviews yet counts every later review; the app entry is skipped");
  const crash = second.items.find(i => i.id === "appstore:12")!;
  assert.equal(crash.url, "https://apps.apple.com/us/app/id123456?see-all=reviews");
  assert.equal(crash.text, "[App Store review, 1/5 stars, version 2.5.4, US, 2026-11-15T10:00:00-07:00]\n\nCrashes on launch\n\nCrashes on launch body");
  assert.deepEqual(second.cursors, { "appstore:123456:us": "12", "appstore:123456:gb": "9" });
});

test("an App Store storefront that fails keeps its cursor and doesn't stop the others", async () => {
  const store = new Store(":memory:");
  store.setCursor("appstore:123456:us", "5");
  store.setCursor("appstore:123456:de", "5");
  const { fetcher } = fakeFeed({ "123456:de": [review(6, 3, "Missing export")] }, new Set(["123456:us"]));
  const result = await new AppStoreSource({ apps: { "123456": "codybontecou/vox.md" }, countries: ["us", "de"] }, fetcher).collect(store);
  assert.deepEqual(result.items.map(i => i.id), ["appstore:6"]);
  assert.deepEqual(result.cursors, { "appstore:123456:de": "6" });
});

test("small proposals from community sources go through when autoApprove allows; major ones wait", async () => {
  const autoApprove = { sources: ["discord" as const], kinds: ["bug" as const], minConfidence: 0.8 };
  const { github, run, posted } = voxTriage([
    { id: "discord:9", repo: "codybontecou/vox.md", title: "Fix export crash", confidence: 0.9 },
    { id: "vox:n1", repo: "codybontecou/vox.md", title: "Redesign the editor", confidence: 0.95, scope: "major" },
  ], {}, autoApprove);
  const report = await run();
  assert.deepEqual(report.proposals.map(p => [p.title, p.approved]), [["Redesign the editor", false], ["Fix export crash", true]]);
  const byTitle = (title: string) => [1, 2].map(n => github.get("codybontecou", "vox.md", n)).find(issue => issue.title === title)!;
  assert.deepEqual(byTitle("Fix export crash").labels, ["isobot:ready", "isobot:auto", "bug"]);
  assert.match(byTitle("Fix export crash").body, /small, confidence 0.90/);
  assert.deepEqual(byTitle("Redesign the editor").labels, ["isobot:proposed", "bug"], "even the owner's notes wait when the change is major");
  assert.match(byTitle("Redesign the editor").body, /Rated a major change, so it waits for you/);
  assert.match(posted[0], /🏗 Fix export crash/);
});

test("autoApprove respects its sources, kinds and confidence", () => {
  const config = { autoApprove: { sources: ["discord" as const, "appstore" as const], kinds: ["bug" as const], minConfidence: 0.8 } };
  const item = (source: TriageItem["source"]) => ({ id: "x", source, repo: null, author: "a", url: null, text: "t" });
  const decision = (over: Partial<TriageDecision> = {}): TriageDecision => ({ id: "x", action: "propose", repo: "o/r", kind: "bug", scope: "small", title: "t", spec: "s", confidence: 0.9, reason: "", ...over });
  assert.equal(autoApproves(config, item("discord"), decision()), true);
  assert.equal(autoApproves(config, item("appstore"), decision()), true);
  assert.equal(autoApproves(config, item("email"), decision()), false, "source not listed");
  assert.equal(autoApproves(config, item("discord"), decision({ kind: "feature" })), false, "kind not listed");
  assert.equal(autoApproves(config, item("discord"), decision({ confidence: 0.7 })), false, "not confident enough");
  assert.equal(autoApproves(config, item("discord"), decision({ scope: "major" })), false, "major always waits");
  assert.equal(autoApproves({}, item("discord"), decision()), false, "off unless configured");
});

function botTriage(titles: string[], digest = "") {
  const config = { ...exampleConfig(), autoApprove: undefined };
  const github = new FakeGitHub();
  const builder = new FakeBuilder();
  builder.triageResult = {
    digest,
    decisions: titles.map((title, i) => ({ id: `discord:${i}`, action: "propose" as const, repo: "codybontecou/time.md", kind: "feature" as const, scope: "major" as const, title, spec: "Spec", confidence: 0.8, reason: "asked" })),
  };
  const discord = new FakeDiscord();
  const notifier = new Notifier({ bot: { token: "t", channelId: "123456789012345678" }, fetcher: discord.fetch });
  const sources = [{
    name: "fake",
    collect: async () => ({ cursors: {}, items: titles.map((_, i) => ({ id: `discord:${i}`, source: "discord" as const, repo: "codybontecou/time.md", author: "fan", url: null, text: "ask" })) }),
  }];
  return { discord, run: () => triage({ config, store: new Store(":memory:"), github, builder, notifier, sources }) };
}

const reacted = (discord: FakeDiscord) => discord.calls.filter(c => c.method === "PUT")
  .map(c => `${c.path.split("/")[4]} ${decodeURIComponent(c.path.split("/")[6])}`);

test("one proposal awaiting approval gets ✅ and 🧹 right on the digest, and escaped newlines are fixed", async () => {
  const { discord, run } = botTriage(["Recording quality setting"], "**time.md**\\n- #2 – Recording quality");
  await run();
  const [digest] = discord.posts("123456789012345678");
  assert.match(digest, /react ✅ to have isobot build it, or 🧹 to dismiss it/);
  assert.match(digest, /\*\*time\.md\*\*\n- #2/);
  assert.deepEqual(reacted(discord), ["1000 ✅", "1000 🧹"]);
});

test("several proposals each get a message of their own to react on", async () => {
  const { discord, run } = botTriage(["First", "Second"]);
  await run();
  const posts = discord.posts("123456789012345678");
  assert.equal(posts.length, 3);
  assert.match(posts[1], /🗳 \*\*First\*\* <https:\/\/github.com\/codybontecou\/time.md\/issues\/1>/);
  assert.deepEqual(reacted(discord), ["1001 ✅", "1001 🧹", "1004 ✅", "1004 🧹"]);
});

test("triage records who reported each issue, folds same-batch reports in, and adds repeat reports to the existing issue", async () => {
  const config: RunnerConfig = { ...exampleConfig(), autoApprove: undefined, reporters: {} };
  const store = new Store(":memory:");
  clearIssueCache();
  const github = new FakeGitHub();
  github.add("codybontecou", "time.md", 1, "Export crashes on iPad", []);
  const builder = new FakeBuilder();
  builder.triage = async () => ({
    digest: "",
    decisions: [
      { id: "discord:5", action: "propose", repo: "codybontecou/time.md", kind: "bug", scope: "major", title: "Fix sync", spec: "…", confidence: 0.9, reason: "", sameAs: null, alsoFrom: ["discord:6"] },
      { id: "email:me@gmail.com:7:42", action: "propose", repo: "codybontecou/time.md", kind: "bug", scope: "major", title: "Export crash", spec: "iPad again", confidence: 0.9, reason: "", sameAs: 1 },
    ],
  });
  const sources = [{ name: "fake", collect: async () => ({ cursors: {}, items: [
    { id: "discord:5", source: "discord" as const, repo: "codybontecou/time.md", author: "fan", url: "https://discord.com/channels/1/2/5", text: "sync broke" },
    { id: "discord:6", source: "discord" as const, repo: "codybontecou/time.md", author: "fan2", url: "https://discord.com/channels/1/2/6", text: "sync broke for me too" },
    { id: "email:me@gmail.com:7:42", source: "email" as const, repo: null, author: "Ann <ann@example.com>", url: null, text: "export crashes" },
  ] }) }];

  await triage({ config, store, github, builder, notifier: new Notifier(), sources });
  const filed = reportersOf(store, "codybontecou", "time.md", 2);
  assert.deepEqual(filed?.reporters.map(r => r.item), ["discord:5", "discord:6"]);
  assert.deepEqual(reportersOf(store, "codybontecou", "time.md", 1)?.reporters.map(r => r.item), ["email:me@gmail.com:7:42"]);
  const comments = github.commentsFor("codybontecou", "time.md", 1).join("\n");
  assert.match(comments, /Another report of this problem/);
  assert.match(comments, /<!-- isobot:report:email:/);
  assert.doesNotMatch(comments, /<!-- isobot:triage:email:/, "a joined report is never marked as a proposal");
  assert.doesNotMatch(comments, /isobot:reporter|uidvalidity/i, "the reporter record itself never goes in the issue");
  assert.ok(store.isSeen("triage", "email:me@gmail.com:7:42"));
});

test("a report on a closed issue is recorded too, marked as coming after the close", async () => {
  const config: RunnerConfig = { ...exampleConfig(), autoApprove: undefined, reporters: {} };
  const store = new Store(":memory:");
  clearIssueCache();
  const github = new FakeGitHub();
  github.add("codybontecou", "time.md", 1, "Export crashes on iPad", []);
  await github.closeIssue("codybontecou", "time.md", 1);
  const builder = new FakeBuilder();
  builder.triage = async () => ({
    digest: "",
    decisions: [{ id: "discord:8", action: "propose", repo: "codybontecou/time.md", kind: "bug", scope: "major", title: "Export crash", spec: "still", confidence: 0.9, reason: "", sameAs: 1 }],
  });
  const sources = [{ name: "fake", collect: async () => ({ cursors: {}, items: [
    { id: "discord:8", source: "discord" as const, repo: "codybontecou/time.md", author: "fan", url: "https://discord.com/channels/1/2/8", text: "export crashes on my iPad" },
  ] }) }];
  await triage({ config, store, github, builder, notifier: new Notifier(), sources });
  // Its fix may not be out yet; the reporters duty decides whether they hear (they don't if it was already live).
  assert.deepEqual(reportersOf(store, "codybontecou", "time.md", 1)?.reporters.map(r => [r.item, r.afterClose]), [["discord:8", true]]);
});

// The shape Apple Mail sends when forwarding a receipt: multipart/alternative holding only an HTML part
// (with inline images), no text/plain. Triage once saw such a support request as an empty email.
const HTML_ONLY_EMAIL = [
  "From: Customer <customer@example.com>", "To: support@example.com", "Subject: App Feedback", "MIME-Version: 1.0",
  'Content-Type: multipart/alternative; boundary="alt"', "",
  "--alt", 'Content-Type: multipart/related; boundary="rel"', "",
  "--rel", "Content-Type: text/html; charset=utf-8", "",
  '<html><body><div>Hi,</div><div>I can&#8217;t restore my purchase.</div><img src="cid:logo"><div><a href="https://example.com/report">Report a Problem</a></div>',
  "<table><tr><td>Unlimited</td><td>9,99 &euro;</td></tr></table><div>App: Example 1.0</div></body></html>",
  "--rel", "Content-Type: image/png", "Content-ID: <logo>", "Content-Disposition: inline", "Content-Transfer-Encoding: base64", "",
  "iVBORw0KGgo=", "--rel--", "--alt--", "",
].join("\r\n");

test("an HTML-only email reaches triage as text, without links or images", async () => {
  const parsed = await simpleParser(Buffer.from(HTML_ONLY_EMAIL));
  assert.ok(!parsed.text?.trim(), "mailparser gives no plain text for it");
  const body = emailBody(parsed);
  assert.match(body, /I can\u2019t restore my purchase\./);
  assert.match(body, /Unlimited/);
  assert.match(body, /App: Example 1\.0/);
  assert.ok(!body.includes("https://"), "link targets are left out");
  assert.ok(!body.includes("cid:"), "and images");
});

test("an email's plain-text part wins over its HTML", () => {
  assert.equal(emailBody({ text: "  plain words \n", html: "<p>html words</p>" }), "plain words");
  assert.equal(emailBody({ text: undefined, html: false }), "");
});
