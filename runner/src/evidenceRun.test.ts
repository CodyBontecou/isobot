import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { evidenceFor, parseFile, readCommand, runEvidence, type EvidenceRun } from "./evidenceRun.js";
import { Repo } from "./git.js";
import type { CheckReport } from "./policy.js";
import { sh, tail } from "./proc.js";

const evidence: EvidenceRun = { name: "model test", when: "rerun the full model gate", run: "mkdir -p out && echo '{\"ok\":true}' > out/receipt.json", files: { "out/receipt.json": "artifacts/receipt.json" } };
const report = (ok: boolean, output: string): CheckReport => ({ configured: true, passed: ok, results: [{ command: "./check.sh", ok, output }] });
const exec = (cwd: string) => async (command: string, timeoutMs: number): Promise<CheckReport> => {
  const r = await sh(command, { cwd, timeoutMs });
  const ok = r.code === 0;
  // As a Mac's relay reports it: other lines around the output, and only its end.
  return { configured: true, passed: ok, results: [{ command, ok, output: tail(`(waited for a Mac)\n${r.stdout}\n${r.stderr}`.trim(), 6000) }] };
};
const folder = () => mkdtempSync(path.join(tmpdir(), "isobot-evidence-"));

test("only a failed check that names the record asks for a run", () => {
  assert.equal(evidenceFor([evidence], report(false, "ValueError: evaluation implementation changed; rerun the full model gate: a.kt"))?.name, "model test");
  assert.equal(evidenceFor([evidence], report(false, "another failure")), null);
  assert.equal(evidenceFor([evidence], report(true, "rerun the full model gate")), null);
  assert.equal(evidenceFor(undefined, report(false, "rerun the full model gate")), null);
});

test("a passed run brings its files back byte for byte", async () => {
  const made = await runEvidence(evidence, exec(folder()));
  assert.deepEqual(made.files?.map(f => [f.path, f.data.toString()]), [["artifacts/receipt.json", '{"ok":true}\n']]);
});

test("a failed run, a missing file and a cut one all fail, with no files", async () => {
  const failed = await runEvidence({ ...evidence, run: "echo 'test x failed'; exit 1" }, exec(folder()));
  assert.equal(failed.files, null);
  assert.match(failed.report.results[0].output, /test x failed/);
  const missing = await runEvidence({ ...evidence, run: "true" }, exec(folder()));
  assert.equal(missing.files, null);
  assert.equal(missing.report.passed, false);
  const big = await runEvidence({ ...evidence, run: "mkdir -p out && head -c 20000 /dev/urandom > out/receipt.json" }, exec(folder()));
  assert.equal(big.files, null);
  assert.equal(big.report.passed, false);
  assert.match(big.report.results[0].output, /didn't come back whole/);
});

test("a file that changed on the way is refused, and odd names are quoted", async () => {
  const dir = folder();
  writeFileSync(path.join(dir, "it's $(x).json"), "a");
  const { results } = await exec(dir)(readCommand("it's $(x).json"), 10_000);
  assert.equal(parseFile(results[0].output, "f").toString(), "a");
  assert.throws(() => parseFile(results[0].output.replace(/<isobot-file ./, m => m.slice(0, -1) + (m.at(-1) === "0" ? "1" : "0")), "f"), /changed on its way/);
});

test("the record is never written through a link the builder left", async () => {
  const dir = folder();
  const outside = folder();
  const repo = new Repo(folder(), "o", "r", "t", "unused");
  await repo.putFiles(dir, [{ path: "artifacts/receipt.json", data: Buffer.from("x") }]);
  assert.equal(readFileSync(path.join(dir, "artifacts/receipt.json"), "utf8"), "x");
  symlinkSync(outside, path.join(dir, "linked"));
  await assert.rejects(repo.putFiles(dir, [{ path: "linked/a.json", data: Buffer.from("x") }]), /through a link/);
  mkdirSync(path.join(dir, "b"));
  symlinkSync(path.join(outside, "target"), path.join(dir, "b/a.json"));
  await assert.rejects(repo.putFiles(dir, [{ path: "b/a.json", data: Buffer.from("x") }]), /through a link/);
});
