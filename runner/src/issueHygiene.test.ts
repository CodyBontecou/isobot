import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTriage } from "./builder.js";
import { loadConfig } from "./config.js";
import { duplicateOf, IssueSweep, parseMatches, relatedIssues, relatedSection, TRIAGE_MARKER, type MatchInput } from "./issueHygiene.js";
import { Notifier } from "./notify.js";
import { Store } from "./store.js";
import { clearIssueCache, triage } from "./triage.js";
import { FakeBuilder, FakeGitHub } from "./testing.js";

const OWNER = "codybontecou";
const NAME = "time.md";
const NOW = new Date("2026-12-14T12:00:00Z");

function closed(github: FakeGitHub, number: number, title: string, reason: string, at: string, author = "owner", body = "Fix it") {
  const issue = github.add(OWNER, NAME, number, title, [], body, author);
  Object.assign(issue, { state: "closed", stateReason: reason, closedAt: at, createdAt: "2026-12-01T00:00:00Z" });
  return issue;
}

test("duplicateOf takes only a listed issue, at the start of a line", () => {
  assert.equal(duplicateOf("Duplicate of #730: same CARTO tiles", new Set([730])), 730);
  assert.equal(duplicateOf("**Duplicate of #730**: same", new Set([730])), 730);
  assert.equal(duplicateOf("I think this is a Duplicate of #730", new Set([730])), null, "only the marker line counts");
  assert.equal(duplicateOf("Duplicate of #999: made up", new Set([730])), null, "an issue it wasn't shown");
  assert.equal(duplicateOf("Fixed the bug.", new Set([730])), null);
});

test("relatedIssues lists open and fixed issues, not those closed as not planned or duplicates", async () => {
  const github = new FakeGitHub();
  github.add(OWNER, NAME, 1, "Open bug", [], "Body <!-- isobot:triage:x -->").createdAt = "2026-12-10T00:00:00Z";
  closed(github, 2, "Fixed bug", "completed", "2026-12-12T00:00:00Z");
  closed(github, 3, "Won't do", "not_planned", "2026-12-12T00:00:00Z");
  closed(github, 4, "Dup", "duplicate", "2026-12-12T00:00:00Z");
  github.add(OWNER, NAME, 5, "This one", []).createdAt = "2026-12-13T00:00:00Z";
  const list = await relatedIssues(github, OWNER, NAME, NOW, 5);
  assert.deepEqual(list.map(i => i.number).sort(), [1, 2]);
  assert.equal(list.find(i => i.number === 1)!.summary, "Body", "markers are left out of the summary");
  assert.match(relatedSection(list), /#2 \[closed, completed 2026-12-12\] Fixed bug/);
  assert.equal(relatedSection([]), "");
});

test("parseTriage keeps sameAs only for an issue shown for that repository", () => {
  const issues = { "codybontecou/time.md": [{ number: 7, title: "Map missing", state: "open" as const, summary: "" }] };
  const decision = { id: "d1", action: "propose", repo: "codybontecou/time.md", kind: "bug", scope: "small", title: "Map", spec: "s", confidence: 0.9, reason: "r" };
  const parse = (sameAs: unknown) => parseTriage({ decisions: [{ ...decision, sameAs }], digest: "" }, new Set(["d1"]), new Set(["codybontecou/time.md"]), issues).decisions[0].sameAs;
  assert.equal(parse(7), 7);
  assert.equal(parse(8), null, "a number it wasn't shown");
  assert.equal(parse(null), null);
  assert.equal(parseTriage({ decisions: [{ ...decision, sameAs: 7 }], digest: "" }, new Set(["d1"]), new Set(["codybontecou/time.md"])).decisions[0].sameAs, null, "no list, no sameAs");
});

test("parseMatches keeps one answer per asked candidate, confidence clamped", () => {
  const out = parseMatches({ matches: [
    { number: 1, same: true, confidence: 1.4, reason: "same  tiles" },
    { number: 1, same: false, confidence: 0, reason: "again" },
    { number: 9, same: true, confidence: 1, reason: "not asked" },
  ] }, new Set([1, 2]));
  assert.deepEqual(out, [{ number: 1, same: true, confidence: 1, reason: "same tiles" }]);
});

function notifier(posted: string[]) {
  return new Notifier({ webhookUrl: "https://discord.test/webhook", fetcher: (async (_url: string, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)).content);
    return new Response(null, { status: 204 });
  }) as typeof fetch });
}

test("triage adds a report of a known problem to its issue instead of filing another", async () => {
  clearIssueCache();
  const config = { ...loadConfig(), autoApprove: undefined };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const builder = new FakeBuilder();
  github.add(OWNER, NAME, 730, "Workout route map not rendering", ["bug"], `Map is blank\n${TRIAGE_MARKER}discord:1 -->`).createdAt = "2026-12-13T00:00:00Z";
  closed(github, 700, "Export crash on iPad", "completed", "2026-12-10T00:00:00Z");
  builder.triageResult = {
    digest: "",
    decisions: [
      { id: "email:1", action: "propose", repo: `${OWNER}/${NAME}`, kind: "bug", scope: "small", title: "Route map missing", spec: "Also on iPad.", confidence: 0.9, reason: "same map bug", sameAs: 730 },
      { id: "discord:2", action: "propose", repo: `${OWNER}/${NAME}`, kind: "bug", scope: "small", title: "Export crash again", spec: "Still crashes on 2.1.", confidence: 0.8, reason: "same crash", sameAs: 700 },
    ],
  };
  const posted: string[] = [];
  const sources = [{ name: "fake", collect: async () => ({ cursors: {}, items: [
    { id: "email:1", source: "email" as const, repo: `${OWNER}/${NAME}`, author: "someone@example.com", url: "mailto:x", text: "map gone" },
    { id: "discord:2", source: "discord" as const, repo: `${OWNER}/${NAME}`, author: "fan", url: "https://discord.com/channels/1/2/3", text: "export crash" },
  ] }) }];

  const before = github.issues.size;
  const report = await triage({ config: { ...config, maxProposalsPerTriage: 1 }, store, github, builder, notifier: notifier(posted), sources });
  assert.equal(github.issues.size, before, "no new issue");
  assert.equal(report.proposals.length, 2, "joining an issue doesn't use up the pass's proposals");
  assert.deepEqual(builder.triageIssues![`${OWNER}/${NAME}`].map(i => i.number).sort(), [700, 730], "triage was shown the existing issues");
  const onOpen = github.commentsFor(OWNER, NAME, 730).at(-1)!;
  assert.match(onOpen, /Another report of this problem[\s\S]*Also on iPad/);
  assert.match(onOpen, /From an email message from someone@example\.com\./, "a private repository names the sender, as a new issue would");
  assert.doesNotMatch(onOpen, /mailto/, "email links never leave the runner");
  assert.match(github.commentsFor(OWNER, NAME, 700).at(-1)!, /after the issue was closed/);
  assert.equal(github.get(OWNER, NAME, 700).state, "closed", "a closed issue isn't reopened by triage");
  assert.match(posted[0], /another report of Route map missing/);
  assert.match(posted[0], /reported again after it was closed/);
});

test("the issue sweep closes isobot's open twin of a fixed issue, and nothing else", async () => {
  const github = new FakeGitHub();
  const store = new Store(":memory:");
  const asked: MatchInput[] = [];
  let now = NOW;
  const sweep = new IssueSweep({
    github, store, repos: () => [{ owner: OWNER, repo: NAME }], now: () => now,
    match: async input => {
      asked.push(input);
      return input.candidates.map(c => ({ number: c.number, same: c.number !== 12, confidence: c.number === 13 ? 0.5 : 0.95, reason: `#${c.number} vs #${input.closed.number}` }));
    },
  });
  assert.deepEqual(await sweep.tick(), [], "the first pass only sets the cursor");

  const twin = (n: number, title: string, author = "owner") => {
    const issue = github.add(OWNER, NAME, n, title, ["isobot:failed"], `Spec\n${TRIAGE_MARKER}discord:${n} -->`, author);
    issue.createdAt = "2026-12-13T13:00:00Z";
  };
  twin(11, "Workout route map missing");
  twin(12, "Workout list slow");
  twin(13, "Map tiles blank");
  twin(14, "Map gone", "a-stranger");
  github.add(OWNER, NAME, 15, "Filed by hand", []).createdAt = "2026-12-13T13:00:00Z";
  closed(github, 10, "Workout route map not rendering", "completed", "2026-12-14T13:00:00Z");
  closed(github, 9, "Won't do", "not_planned", "2026-12-14T13:30:00Z");
  now = new Date("2026-12-14T14:00:00Z");

  const closes = await sweep.tick();
  assert.equal(asked.length, 1, "one call, for the issue closed as fixed");
  assert.deepEqual(asked[0].candidates.map(c => c.number).sort(), [11, 12, 13], "only isobot's own triage issues are candidates");
  assert.deepEqual(closes.map(c => [c.number, c.of]), [[11, 10]]);
  assert.equal(github.closedAs.get(`${OWNER}/${NAME}#11`), "duplicate");
  assert.match(github.commentsFor(OWNER, NAME, 11).at(-1)!, /^Duplicate of #10\n/);
  for (const n of [12, 13, 14, 15]) assert.equal(github.get(OWNER, NAME, n).state, "open", `#${n} stays open`);

  assert.deepEqual(await sweep.tick(), [], "a fixed issue is swept once");
  assert.equal(asked.length, 1);
});

test("on a public repository the added report never names who sent it", async () => {
  clearIssueCache();
  const github = new FakeGitHub();
  github.publicRepos.add(`${OWNER}/${NAME}`);
  github.add(OWNER, NAME, 730, "Workout route map not rendering", ["bug"], "Map is blank");
  const builder = new FakeBuilder();
  builder.triageResult = { digest: "", decisions: [
    { id: "discord:9", action: "propose", repo: `${OWNER}/${NAME}`, kind: "bug", scope: "small", title: "Map missing", spec: "Seen on iPhone.", confidence: 0.9, reason: "same", sameAs: 730 },
  ] };
  const sources = [{ name: "fake", collect: async () => ({ cursors: {}, items: [
    { id: "discord:9", source: "discord" as const, repo: `${OWNER}/${NAME}`, author: "Jane Fan", url: "https://discord.com/channels/1/2/9", text: "map gone" },
  ] }) }];
  await triage({ config: { ...loadConfig(), autoApprove: undefined }, store: new Store(":memory:"), github, builder, notifier: notifier([]), sources });
  const comment = github.commentsFor(OWNER, NAME, 730).at(-1)!;
  assert.match(comment, /From a discord message: https:\/\/discord\.com/);
  assert.doesNotMatch(comment, /Jane Fan/);
});

test("an issue summary drops comment markers, closed or not", async () => {
  const github = new FakeGitHub();
  github.add(OWNER, NAME, 1, "Bug", [], "Real text <!-- isobot:triage:x --> more <!-- x --!> <b>bold</b> <!-- unclosed").createdAt = "2026-12-10T00:00:00Z";
  const [issue] = await relatedIssues(github, OWNER, NAME, NOW);
  assert.equal(issue.summary, "Real text more bbold/b !-- unclosed");
  assert.doesNotMatch(issue.summary, /[<>]/);
});
