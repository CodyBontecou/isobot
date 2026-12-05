/**
 * The owner's helper process (owner.ts, docs/owner-helper.md). Runs in the owner's own macOS account under
 * launchd (runner/launchd/owner.sh). It reads only its own env file, never the runner's runner.env.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { OwnerHelper, ownerConfig, parseEnvFile } from "./owner.js";

const POLL_MS = 15_000;

const stateDir = process.env.ISOBOT_OWNER_HOME ?? path.join(homedir(), "Library", "Application Support", "isobot-owner");
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const config = ownerConfig(parseEnvFile(readFileSync(path.join(stateDir, "owner.env"), "utf8")), homedir(), stateDir);
const helper = new OwnerHelper(config);
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { stopping = true; });
console.log(`[owner] watching for file requests; answers count from ${config.ownerIds.length} Discord user(s)`);
while (!stopping) {
  await helper.tick().catch(error => console.warn(`[owner] ${(error as Error).message}`));
  for (let waited = 0; waited < POLL_MS && !stopping; waited += 1000) await new Promise(resolve => setTimeout(resolve, 1000));
}
