# Reviewing isobot

isobot merges and ships code by itself, so its own bugs are expensive. A change here fails when it does any of these:

- **Loosens policy without being asked to.** Merge decisions are code (`runner/src/policy.ts`), autonomy and
  protected paths are config (`runner/config/isobot.json`). A change that widens what merges without the owner
  (a gate removed or softened, a protected path dropped, autonomy raised, verification or the breaker bypassed)
  must be exactly what the issue asks for.
- **Lets the builder reach further.** Builders get a scrubbed environment and a sandbox (`sandbox.ts`, `builder.ts`
  `builderSettings`); the reviewer and verifiers run read-only with project settings skipped. Anything that hands a
  builder credentials, project settings, network or write access outside its workspace is a concern.
- **Makes staff or board chat able to act.** Chat tools stay read-only; every action goes through a proposal the
  owner confirms.
- **Leaks.** Tokens, keys and personal data (Vox notes, journal text, place names, emails) never go into logs,
  Discord, GitHub (most repos are public), the board or events. Security details on public repos stay private until
  the fix ships (`security.ts`).
- **Breaks the two-runner model.** Cursors whose key has no `#<number>` are shared between Macs (`store.ts`
  `sharedCursor`); per-job state must keep `#n` in its key. Duties that touch the outside world run on the leader
  only. A restart mid-step must not repeat a side effect (the effect ledger, `startEffect`/`finishEffect`).
- **Changes an event shape in place.** Typed events (`events.ts`) are kept forever: add a field as optional or add
  a version, and keep readers accepting old rows.
- **Bills the API.** Builders, reviewers and triage use the claude.ai plan via `claude -p`; `ANTHROPIC_API_KEY` must
  stay stripped from their environment.
- **Gets slower or costlier without saying so.** New agent calls per build, per poll or per repository use the plan's
  limits; the PR should say how often a new call runs.

Every concern cites a file and line. Behaviour changes update `docs/`.

Skip: `dist/`, `board/public/`, `node_modules/`, lockfiles (unless a dependency changed on purpose), and test
fixtures.
