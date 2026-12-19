import assert from "node:assert/strict";
import { test } from "node:test";
import { crashContextKey, crashNoteKey } from "./crashes.js";
import type { DiscordMessage } from "./discordApi.js";
import { crashSubmissions, discordLinks, evidenceSection, gatherEvidence } from "./evidence.js";
import { Store } from "./store.js";

const THREAD = "https://discord.com/channels/1443424100759634003/1579381222537306234";
const MESSAGE = "https://discord.com/channels/1443424100759634003/1498086779536936961/1580214846664867861";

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
    store, discord,
    download: async url => Buffer.from(url),
    frames: async () => Buffer.from("sheet"),
  }, [`Source: ${THREAD}`]);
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
  assert.equal(await gatherEvidence({ store }, ["just text"]), null);
  store.setCursor(crashNoteKey("sub1"), "I went to the Home Screen and afterwards the app crashed");
  const crash = await gatherEvidence({ store }, ["<!-- isobot:crash:testflight:123:sub1 -->"]);
  assert.match(crash!.text, /> I went to the Home Screen/);
  store.setCursor(crashContextKey("sub1"), "Battery: 50%\nConnection: WIFI");
  const withContext = await gatherEvidence({ store }, ["<!-- isobot:crash:testflight:123:sub1 -->"]);
  assert.match(withContext!.text, /### Device when it crashed \(crash submission sub1\)\n- Battery: 50%\n- Connection: WIFI/);
  const failing = { request: async () => { throw new Error("HTTP 403"); } };
  const unread = await gatherEvidence({ store, discord: failing }, [THREAD]);
  assert.match(unread!.text, /couldn't be read: HTTP 403/);
});

test("gatherEvidence: without frames a video is listed, and over the file cap attachments aren't downloaded", async () => {
  const store = new Store(":memory:");
  const many = Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, filename: `s${i}.png`, url: `https://cdn/${i}`, size: 1, content_type: "image/png" }));
  const discord = { request: async <T>(): Promise<T> => [message("1", "u1", "", [{ id: "v", filename: "r.mov", url: "https://cdn/v", size: 1, content_type: "video/quicktime" }, ...many])] as T };
  const evidence = await gatherEvidence({ store, discord, download: async () => Buffer.from("x"), frames: async () => null }, [THREAD]);
  assert.match(evidence!.text, /screen recording: r\.mov; no frames/);
  assert.equal(evidence!.files.length, 8);
  assert.match(evidence!.text, /s9\.png, image\/png, not downloaded/);
});
