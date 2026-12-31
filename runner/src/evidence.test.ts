import assert from "node:assert/strict";
import { test } from "node:test";
import { crashContextKey, crashNoteKey } from "./crashes.js";
import type { DiscordMessage } from "./discordApi.js";
import { crashSubmissions, discordLinks, evidenceSection, gatherEvidence, type EvidenceDeps } from "./evidence.js";
import { Store } from "./store.js";

const THREAD = "https://discord.com/channels/1443424100759634003/1579381222537306234";
const MESSAGE = "https://discord.com/channels/1443424100759634003/1498086779536936961/1580214846664867861";

const GUILD = "1443424100759634003";
const CATEGORY_ID = "900000000000000001";
const SRC = { repo: "o/app" };

/** A fake Discord: channel lookups answer from `places`, messages from `messages`; every route is recorded. */
function world(places: Record<string, unknown>, messages: DiscordMessage[] = [message("1", "u1", "hello")]) {
  const routes: string[] = [];
  const discord = {
    request: async <T>(_method: string, route: string): Promise<T> => {
      routes.push(route);
      if (route.includes("/messages")) return messages as T;
      const place = places[route.split("/")[2]];
      if (!place) throw new Error("HTTP 404");
      return place as T;
    },
  };
  return { discord, routes };
}

const mappedPlaces = {
  "1579381222537306234": { id: "1579381222537306234", type: 11, guild_id: GUILD, parent_id: "1498086779536936961" },
  "1498086779536936961": { id: "1498086779536936961", type: 0, guild_id: GUILD, parent_id: CATEGORY_ID },
  [CATEGORY_ID]: { id: CATEGORY_ID, type: 4, name: "App", guild_id: GUILD },
};
const scope: Pick<EvidenceDeps, "guildId" | "categories" | "blocked"> & { store: Store } = { store: new Store(":memory:"), guildId: async () => GUILD, categories: { app: "o/app" }, blocked: ["555"] };

function message(id: string, author: string, content: string, attachments: DiscordMessage["attachments"] = [], bot = false): DiscordMessage {
  return { id, channel_id: "c", content, author: { id: author, username: `user-${author}`, bot }, timestamp: `2026-12-07T06:${id.padStart(2, "0")}:00.000Z`, attachments };
}

test("discordLinks finds thread and message links once, and a thread covers its own messages", () => {
  const links = discordLinks([`See ${THREAD} and ${THREAD}/1579381269660176524`, `Follow-up: ${MESSAGE}`]);
  assert.deepEqual(links, [
    { channel: "1579381222537306234", message: null },
    { channel: "1498086779536936961", message: "1580214846664867861" },
  ]);
});

test("crashSubmissions reads the crash audit's TestFlight marker", () => {
  assert.deepEqual(crashSubmissions(["body\n<!-- isobot:crash:testflight:6758967337:AMBTsWSFvc59ZQpuFmp-t2w -->"]), ["AMBTsWSFvc59ZQpuFmp-t2w"]);
});

test("gatherEvidence: the thread's messages, people unnamed, images and video frames as files", async () => {
  const store = new Store(":memory:");
  const routes: string[] = [];
  const discord = {
    request: async <T>(_method: string, route: string): Promise<T> => {
      if (!route.includes("/messages")) return mappedPlaces[route.split("/")[2] as keyof typeof mappedPlaces] as T;
      routes.push(route);
      // Discord returns newest first.
      return [
        message("3", "u1", "In landscape it looks like this", [{ id: "a2", filename: "image0.jpg", url: "https://cdn/img", size: 10, content_type: "image/jpeg" }]),
        message("2", "u2", "Looking into it"),
        message("1", "u1", "UI is broken since the latest TestFlight", [{ id: "a1", filename: "Screen Recording.mov", url: "https://cdn/vid", size: 10, content_type: "video/quicktime" }]),
      ] as T;
    },
  };
  const evidence = await gatherEvidence({
    ...scope, store, discord,
    download: async url => Buffer.from(url),
    frames: async () => Buffer.from("sheet"),
  }, { ...SRC, linkTexts: [`Source: ${THREAD}`], crashTexts: [] });
  assert.ok(evidence);
  assert.deepEqual(routes, ["/channels/1579381222537306234/messages?limit=30"]);
  assert.deepEqual(evidence.files.map(f => f.name), ["01-Screen_Recording.mov-frames.png", "02-image0.jpg"]);
  assert.equal(evidence.files[0].data.toString(), "sheet");
  const lines = evidence.text.split("\n").filter(l => l.startsWith("- "));
  assert.match(lines[0], /Person 1: UI is broken .*frames in time order.*\.git\/isobot-evidence\/01-Screen_Recording\.mov-frames\.png/);
  assert.match(lines[1], /Person 2: Looking into it/);
  assert.match(lines[2], /Person 1: In landscape .*\[image: \.git\/isobot-evidence\/02-image0\.jpg\]/);
  assert.doesNotMatch(evidence.text, /user-u1|user-u2/, "never a username");
  assert.match(evidenceSection(evidence, true), /keep out of the repository/);
});

test("gatherEvidence: a TestFlight tester's note kept privately; nothing found is null; a failed read is noted", async () => {
  const store = new Store(":memory:");
  assert.equal(await gatherEvidence({ store }, { ...SRC, linkTexts: ["just text"], crashTexts: [] }), null);
  store.setCursor(crashNoteKey("sub1"), "I went to the Home Screen and afterwards the app crashed");
  const crash = await gatherEvidence({ store }, { ...SRC, linkTexts: [], crashTexts: ["<!-- isobot:crash:testflight:123:sub1 -->"] });
  assert.match(crash!.text, /> I went to the Home Screen/);
  store.setCursor(crashContextKey("sub1"), "Battery: 50%\nConnection: WIFI");
  const withContext = await gatherEvidence({ store }, { ...SRC, linkTexts: [], crashTexts: ["<!-- isobot:crash:testflight:123:sub1 -->"] });
  assert.match(withContext!.text, /### Device when it crashed \(crash submission sub1\)\n- Battery: 50%\n- Connection: WIFI/);
  const failing = { request: async <T>(_m: string, route: string): Promise<T> => {
    if (!route.includes("/messages")) return mappedPlaces[route.split("/")[2] as keyof typeof mappedPlaces] as T;
    throw new Error("HTTP 403");
  } };
  const unread = await gatherEvidence({ ...scope, store, discord: failing }, { ...SRC, linkTexts: [THREAD], crashTexts: [] });
  assert.match(unread!.text, /couldn't be read: HTTP 403/);
});

test("gatherEvidence: without frames a video is listed, and over the file cap attachments aren't downloaded", async () => {
  const store = new Store(":memory:");
  const many = Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, filename: `s${i}.png`, url: `https://cdn/${i}`, size: 1, content_type: "image/png" }));
  const discord = { request: async <T>(_m: string, route: string): Promise<T> => !route.includes("/messages") ? mappedPlaces[route.split("/")[2] as keyof typeof mappedPlaces] as T : [message("1", "u1", "", [{ id: "v", filename: "r.mov", url: "https://cdn/v", size: 1, content_type: "video/quicktime" }, ...many])] as T };
  const evidence = await gatherEvidence({ ...scope, store, discord, download: async () => Buffer.from("x"), frames: async () => null }, { ...SRC, linkTexts: [THREAD], crashTexts: [] });
  assert.match(evidence!.text, /screen recording: r\.mov; no frames/);
  assert.equal(evidence!.files.length, 8);
  assert.match(evidence!.text, /s9\.png, image\/png, not downloaded/);
});

test("gatherEvidence reads only channels of the configured guild under a category mapped to the repo", async () => {
  const link = (channel: string) => ({ ...SRC, linkTexts: [`https://discord.com/channels/${GUILD}/${channel}`], crashTexts: [] });
  const read = async (places: Record<string, unknown>, channel: string, extra: Partial<typeof scope> = {}) => {
    const w = world(places);
    const evidence = await gatherEvidence({ ...scope, ...extra, discord: w.discord }, link(channel));
    return { evidence, messages: w.routes.filter(r => r.includes("/messages")) };
  };
  // A mapped thread (through its parent) is read.
  assert.equal((await read(mappedPlaces, "1579381222537306234")).messages.length, 1);
  // Another guild, an unmapped category, another repo's category, a blocked channel, or a hidden one: no messages request.
  const other = (patch: Record<string, unknown>, id = "1498086779536936961") => ({ ...mappedPlaces, [id]: { ...(mappedPlaces as Record<string, object>)[id], ...patch } });
  assert.equal((await read(other({ guild_id: "999" }), "1498086779536936961")).messages.length, 0);
  assert.equal((await read(other({ name: "Staff" }, CATEGORY_ID), "1498086779536936961")).messages.length, 0);
  assert.equal((await read(mappedPlaces, "1498086779536936961", { categories: { app: "o/other" } })).messages.length, 0);
  assert.equal((await read(mappedPlaces, "1498086779536936961", { blocked: ["1498086779536936961"] })).messages.length, 0);
  assert.equal((await read(mappedPlaces, "1579381222537306234", { blocked: ["1498086779536936961"] })).messages.length, 0, "a thread of a blocked channel");
  assert.equal((await read(other({ permission_overwrites: [{ id: GUILD, deny: "1024" }] }), "1498086779536936961")).messages.length, 0);
  assert.equal((await read(mappedPlaces, "1498086779536936961", { guildId: async () => null })).messages.length, 0);
  assert.equal((await read({}, "1498086779536936961")).messages.length, 0, "an unresolvable channel");
});

test("gatherEvidence: with no trusted link text nothing is requested from Discord", async () => {
  const w = world(mappedPlaces);
  assert.equal(await gatherEvidence({ ...scope, discord: w.discord }, { ...SRC, linkTexts: [], crashTexts: [] }), null);
  assert.deepEqual(w.routes, []);
});
