import assert from "node:assert/strict";
import { test } from "node:test";
import { LAUNCH_MAX_CHARS } from "./launch.js";
import { Notifier } from "./notify.js";
import { overviewMessage } from "./overview.js";

const app = { name: "Vox.md", version: "3.1", description: "Voice notes.", storeUrl: "https://apps.apple.com/app/id1", links: [{ label: "Website", url: "https://vox.md" }] };

test("overview lists version, links and other apps, within the limit", () => {
  const text = overviewMessage(app, [{ name: "Health.md", url: "https://apps.apple.com/app/id2" }]);
  assert.match(text, /App Store version: \*\*3\.1\*\*/);
  assert.match(text, /Website: <https:\/\/vox\.md>/);
  assert.match(text, /Other apps\*\*\n• Health\.md/);
  const many = Array.from({ length: 80 }, (_, i) => ({ name: `App ${i}`, url: `https://example.com/${i}` }));
  const long = overviewMessage(app, many);
  assert.ok(long.length <= LAUNCH_MAX_CHARS);
  assert.match(long, /App Store: </);
});

test("upsert edits an existing message and posts a new one when it's gone", async () => {
  const calls: string[] = [];
  const notifier = new Notifier({ bot: { token: "t", channelId: "1" }, fetcher: (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url.replace("https://discord.com/api/v10", "")}`);
    if (init.method === "PATCH") return new Response("gone", { status: 404 });
    return new Response(JSON.stringify({ id: "99" }), { status: 200 });
  }) as typeof fetch });
  assert.equal(await notifier.upsert("5", "hi", [], "42"), "99");
  assert.deepEqual(calls, ["PATCH /channels/5/messages/42", "POST /channels/5/messages"]);
});
