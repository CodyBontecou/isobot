#!/usr/bin/env node
/**
 * What isobot's Containers cost per day, from Cloudflare's own usage numbers (docs/cloud-builds.md):
 *
 *   node scripts/measure-containers.mjs [days, default 14]
 *
 * Read-only. Uses CLOUDFLARE_API_TOKEN (Account Analytics: read), else the login of `wrangler` in sandbox/.
 * Dollars are list prices before the plan's included usage, so the bill comes out slightly lower.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MEMORY = 2.5e-6; // $ per GiB-second of memory the Container was given
const CPU = 2e-5; // $ per vCPU-second used
const days = Number(process.argv[2] ?? 14);
if (!(Number.isInteger(days) && days >= 1 && days <= 30)) {
  console.error("usage: node scripts/measure-containers.mjs [days, 1-30]");
  process.exit(1);
}
const account = /"account_id":\s*"([0-9a-f]{32})"/.exec(readFileSync(`${ROOT}sandbox/wrangler.jsonc`, "utf8"))[1];
const token = process.env.CLOUDFLARE_API_TOKEN
  ?? JSON.parse(execFileSync("npx", ["wrangler", "auth", "token", "--json"], { cwd: `${ROOT}sandbox`, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).token;

async function api(path, init = {}) {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
  const body = await response.json();
  if (!response.ok || body.errors?.length) throw new Error(`${path}: ${response.status} ${body.errors?.map(e => e.message).join("; ")}`);
  return body;
}

/** The metrics know an app by its dashed UUID; the application list leaves the dashes out. */
const dashed = id => id.replace(/-/g, "").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
const from = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
const { result: apps } = await api(`/accounts/${account}/containers/applications`);
let total = 0;
for (const app of apps.filter(a => a.name.startsWith("isobot"))) {
  const { data } = await api("/graphql", { method: "POST", body: JSON.stringify({
    query: `query($account: string!, $app: string!, $from: Time!, $to: Time!) { viewer { accounts(filter: { accountTag: $account }) {
      containersMetricsAdaptiveGroups(limit: 1000, orderBy: [date_ASC], filter: { applicationId: $app, datetime_geq: $from, datetime_leq: $to }) {
        sum { allocatedMemory cpuTimeSec } dimensions { date } } } } }`,
    variables: { account, app: dashed(app.id), from: `${from}T00:00:00Z`, to: new Date().toISOString() },
  }) });
  const rows = data.viewer.accounts[0].containersMetricsAdaptiveGroups;
  if (!rows.length) continue;
  console.log(`\n${app.name}\n${"day (UTC)".padEnd(12)}${"GiB-hours".padStart(10)}${"vCPU-hours".padStart(12)}${"memory $".padStart(10)}${"cpu $".padStart(8)}`);
  let sum = 0;
  for (const { sum: s, dimensions } of rows) {
    const gibSeconds = s.allocatedMemory / 2 ** 30;
    sum += gibSeconds * MEMORY + s.cpuTimeSec * CPU;
    console.log(`${dimensions.date.padEnd(12)}${(gibSeconds / 3600).toFixed(1).padStart(10)}${(s.cpuTimeSec / 3600).toFixed(1).padStart(12)}${(gibSeconds * MEMORY).toFixed(2).padStart(10)}${(s.cpuTimeSec * CPU).toFixed(2).padStart(8)}`);
  }
  console.log(`total $${sum.toFixed(2)}`);
  total += sum;
}
if (!total) {
  console.error("Cloudflare returned no Container usage");
  process.exit(1);
}
console.log(`\nall isobot Containers, last ${days} days (today partial): $${total.toFixed(2)}`);
