# Parity audit

The apps that ship on both iOS and Android drift apart. Health.md, Vox.md, Whereday and GitSync.md are two
codebases each (Swift and Kotlin). screentime.md and Thumble are one Expo/React Native app each, where only the
platform-specific code can drift: a feature lands on one platform, an export option changes on the other. With `"parity": {}` in the runner
config and a `parity` block on a repository, the runner compares the two apps once a week and turns each drift into
work isobot builds, merges and ships (`runner/src/parity.ts`).

## How it works

1. **When.** From `weekday` (default 3, Wednesday) inside `hours` (default 2–8 local), one repository per look
   every 20 minutes, each once a week. A missed day catches up the next day in hours. The duty is `parity`; it runs
   in the cloud lane with the other audits (`cloudDuties`).
2. **Audit.** A read-only agent (Read, Grep, Glob; 60-minute limit) gets a fresh checkout of the default branch. It
   inventories the user-facing features of each app (navigation, screens, settings, onboarding, paywall, background
   work, notifications, widgets, shortcuts and intents, share targets, exports, sync, accessibility) and compares
   them feature by feature, reading the code on both sides before it reports a gap.
   - Platform equivalents count as parity (HealthKit and Health Connect, WidgetKit and Glance, StoreKit and Play
     Billing, a share extension and a share target…). A gap is about what the user can do.
   - Not drifts: what the other OS can't do, watch/Mac/Wear targets unless the notes say so, prices (the pricing
     train owns them), internal tooling, and wording or styling.
   - Output users keep (exported files, notes written to a vault, sync payloads) must be identical on both platforms,
     so a difference there is a drift even when it's small.
3. **Issues.** Each drift at or above `minConfidence` (default 0.75) becomes one issue titled
   `<Platform> parity: …`, labelled `parity`, with the reference files on the platform that has the feature, where it
   goes on the other, and what to build. At most `issuesPerPass` (default 3; isobot's config sets 12, the
   most one audit reports, so every drift is filed) per repository a week, most user-visible first; any rest come
   back the next week.
4. **Approval.** With `autoApprove` (on in isobot's config) a drift is opened `isobot:ready` + `isobot:auto`, so the
   builder picks it up and it merges and ships under the repository's autonomy like any approved work. A drift that
   needs you (a new store product, an account or paid service, a product call, or a gap that looks deliberate) is
   opened `isobot:proposed` with the reason. `isobot:stop` cancels one.
5. **Build.** The builder gets the parity rules (`PARITY_BUILD_RULES`): confirm the gap first and change nothing if the
   apps already match; build it on the target platform only, in its own idiom, with the reference's options, defaults
   and edge cases; identical output for anything users keep, pinned by a test; the same entitlement gate as the
   reference; base-language strings only (the i18n train translates); tests; update the repository's parity manifest.
   A large feature may land in steps; the next audit files what's left.
6. **Ship.** Merged changes ride the release trains (TestFlight and the weekly App Store release, the Play train and
   staged rollout), as every merge does.

## Cross-platform apps (`"mode": "shared"`)

For an Expo/React Native app, `shared` is the app itself and `ios`/`android` are its platform-only native code
(the native modules' `ios/` and `android/` folders, iOS-only plugins). The agent doesn't inventory two apps. It
looks at what differs by platform: functions one native module exposes and the other lacks (or answers
differently), `Platform.OS`/`Platform.select` branches and `.ios.js`/`.android.js` files, config plugins and
per-platform app.json settings (widgets, intents, share targets, permissions), and purchases per store. Data an OS
doesn't expose isn't a drift. The builder adds the missing side in the native module, a config plugin or
app.json, never in the generated `ios/` and `android/` directories.

screentime.md and Thumble have no release train, so their drifts are built and merged but not shipped to
the stores automatically: store builds still go out by hand.

## Repeats and decisions

- An open drift isn't filed again.
- **Close a drift as "not planned"** when the difference is deliberate. The audit records it as decided, tells the
  agent every week, and never files it again.
- A drift closed as done that the next audit still finds is filed again after 14 days (the fix fell short or hasn't
  shipped yet).

## Reports and timing

- Discord: one 🔁 line per audit with the drift count per platform and the issues opened.
- Board: issues show as **Parity audit**; the Summary view lists `parity_issue` events.
- Events: `parity_audit` (features inventoried, drifts, issues filed, seconds taken), `parity_issue`,
  `parity_audit_error`. The snapshot (`parity sync`, `parity`) carries `seconds` as well, so the audit's cost is
  easy to follow.

## Settings

```json
"parity": { "autoApprove": true, "issuesPerPass": 3, "minConfidence": 0.75, "weekday": 3, "hours": [2, 8], "fileIssues": true, "maxBuilds": 1 }
```

`maxBuilds` is how many parity builds each runner has going at once, revisions of their PRs included (default: no
limit). Two runners at `1` make two in all. A held job stays queued, and its repository's other work goes ahead of it.

<a id="mac"></a>
### Where parity builds run

`"executor": "mac"` builds the audit's own issues on a Mac runner itself, even in a repository whose other work builds
in a [cloud sandbox](cloud-builds.md). A parity build spends nearly all its time in Xcode, Gradle, simulators and
emulators, which a cloud build reaches through the relay: its sandbox stays open, and billed, while it waits for the
Mac (95% of sandbox time over Dec 21-25, 2026).

- **Which issues.** Only those isobot's own account wrote. Anyone can type "iOS parity:" into a title; such an issue
  builds in the sandbox like the repository's other work.
- **Who builds.** Macs with `ISOBOT_BUILDS=on`, or `=parity` for one that builds nothing else. The control container
  leaves these issues approved, and hands over the ones it had.
- **One at a time.** A Mac claims a parity build only when it could start it: under `maxBuilds`, with a free slot from
  the [load governor](runner.md#load-governor), and with the devices the repository needs. The rest stay approved for
  whichever Mac has room next, and so do those the [token budget](runner.md#token-budget) holds. On battery (`ISOBOT_PAUSE_ON_BATTERY`) a Mac offers its waiting ones to the others.
- **No Mac up:** they wait. They never fall back to the cloud.
- **Confinement.** The [builder sandbox](runner.md#builder-sandbox): no credentials, runner state or keychain, and none
  of the owner's own files or other checkouts.
- **Undo.** Remove `executor`: queued parity jobs and later revisions build in the cloud again.

Per repository:

| `parity` | |
| --- | --- |
| `mode` | `native` (default, two codebases) or `shared` (one cross-platform app) |
| `ios` | The iOS app's directories, with its extensions and widgets; in `shared` mode its iOS-only native code |
| `android` | The Android app's directories; in `shared` mode its Android-only native code |
| `shared` | Code both apps use (a Rust core, shared contracts); in `shared` mode the cross-platform app (required) |
| `manifest` | A parity table kept in the repository; the agent reads it, builds update it |
| `notes` | Deliberate differences, ledgers to trust, which side leads |

`repos` limits the audit to some of the repositories with a block. `fileIssues: false` reports on Discord only.

## By hand

```sh
node dist/main.js parity                       # each app's last audit
node dist/main.js parity sync                  # audit the next app not audited this week, now
node dist/main.js parity sync owner/repo       # audit that app now
```

## Cost

One agent run per app a week: six runs reading their code, on the builder's Claude login, and one
approved build per drift found (the dry runs found 4–7 per app, so the first week is about 30 builds, then only new drifts). Lower `issuesPerPass` or turn `autoApprove` off to slow it down.
