#!/usr/bin/env node
// Prints ScrawlKit setup links that send an app's recordings to isobot (docs/scrawl.md).
// Usage: node scripts/scrawl-link.mjs [scheme ...]   (no schemes: every app's link)
// Reads SCRAWL_INGEST_TOKEN from the environment or the ignored .env.scrawl in the repo root.
import { existsSync, readFileSync } from "node:fs";

const APPS = {
  healthmd: "Health.md (iOS)",
  isome: "Whereday (iOS)",
  screentimescrawl: "screentime.md (iOS and Android)",
  syncmd: "GitSync.md (iOS)",
  syncmdscrawl: "GitSync.md (Android)",
  thumble: "Thumble (iOS)",
  thumblescrawl: "Thumble (Android)",
  voxboard: "Vox.md (iOS)",
  voxscrawl: "Vox.md (Android)",
  wheredayscrawl: "Whereday (Android)",
};
const URL_BASE = process.env.SCRAWL_URL ?? "https://pi.isolated.tech/api/scrawl";

let token = process.env.SCRAWL_INGEST_TOKEN;
const envFile = new URL("../.env.scrawl", import.meta.url);
if (!token && existsSync(envFile)) token = readFileSync(envFile, "utf8").match(/^SCRAWL_INGEST_TOKEN=(.+)$/m)?.[1]?.trim();
if (!token) {
  console.error("Set SCRAWL_INGEST_TOKEN or save it in .env.scrawl (see docs/scrawl.md).");
  process.exit(1);
}
const schemes = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(APPS);
for (const scheme of schemes) {
  if (!/^[a-z][a-z0-9+.-]*$/.test(scheme)) { console.error(`Not a URL scheme: ${scheme}`); process.exit(1); }
  const link = `${scheme}://scrawl?url=${encodeURIComponent(URL_BASE)}&token=${encodeURIComponent(token)}`;
  console.log(`${APPS[scheme] ?? scheme}\n  ${link}`);
}
