#!/usr/bin/env node
// Prints the link that pairs the Prompt Tree app with isobot (docs/prompt-tree.md).
// Usage: node scripts/tree-link.mjs
// Reads TREE_API_TOKEN from the environment or the ignored .env.tree in the repo root; TREE_URL overrides the Worker.
import { existsSync, readFileSync } from "node:fs";

const URL_BASE = process.env.TREE_URL ?? "https://pi.isolated.tech";

let token = process.env.TREE_API_TOKEN;
const envFile = new URL("../.env.tree", import.meta.url);
if (!token && existsSync(envFile)) token = readFileSync(envFile, "utf8").match(/^TREE_API_TOKEN=(.+)$/m)?.[1]?.trim();
if (!token) {
  console.error("Set TREE_API_TOKEN or save it in .env.tree (see docs/prompt-tree.md).");
  process.exit(1);
}
if (!/^https:\/\/[^/]+$/.test(URL_BASE) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(URL_BASE)) {
  console.error(`TREE_URL must be the Worker's origin, like https://pi.isolated.tech (got ${URL_BASE}).`);
  process.exit(1);
}
console.log(`prompttree://pair?url=${encodeURIComponent(URL_BASE)}&token=${encodeURIComponent(token)}`);
