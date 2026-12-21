# isobot Play release contract (v1)

isobot's Play train (`runner/src/playTrain.ts`, [runner.md](runner.md#play-train)) ships Android builds by dispatching ONE
workflow per app repo. Every app repo must provide it with exactly this interface.

## File and name
- `.github/workflows/android-play-release.yml`, `name: Android Play release`
- `run-name: "Android Play release ${{ inputs.version_name }} (${{ inputs.version_code }}) ${{ inputs.isobot_id }}"`
  (isobot finds its run by the isobot_id in the run name).

## Trigger
`workflow_dispatch` only, refused unless `github.ref` is the default branch. Inputs (all `type: string`):
| input | required | meaning |
|---|---|---|
| `version_code` | yes | Play versionCode, positive integer <= 2100000000, higher than any code on Play (isobot computes max+1) |
| `version_name` | yes | `MAJOR.MINOR.PATCH` |
| `release_notes` | no | en-US "What's new" text for Play, <= 500 chars; empty = keep the workflow's default/none |
| `isobot_id` | no | opaque id, only used in run-name |

`concurrency: { group: android-play-release, cancel-in-progress: false }`.

## What it does, in order
1. Validate inputs (formats above). Fail fast on bad input.
2. Check out exactly `github.sha` (the dispatched default-branch commit). Do NOT require a version-bump commit:
   versionCode/versionName come from the inputs (Gradle properties or env the build reads). If the app's Gradle
   files hardcode the version, add an override (e.g. `-P<app>.versionCode=` / `-P<app>.versionName=` properties
   that win over the committed defaults) without changing local/dev builds.
3. Run the repo's existing release qualification for the phone app (whatever its current release workflow runs
   before signing: unit tests, lint, guards). Don't weaken existing release checks; reuse them (composite action,
   reusable workflow, or the same steps).
4. Build the phone release AAB, sign it with the upload key from a protected GitHub environment (reuse the
   repo's existing environment and secret names if it has them). Keys never leave the runner temp dir.
5. Upload to Google Play **internal** track as a `completed` release, with `release_notes` (en-US) when given.
   Auth: prefer what the repo already uses (e.g. Health.md's OIDC Workload Identity). If the repo has none,
   use Workload Identity like Health.md if practical, otherwise a `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` secret in the
   environment; document exactly what the owner must configure.
   Wear OS / other form factors: phone only, unless the repo's current release workflow already ships them.
6. After a successful upload, push an annotated tag `android/v<version_name>` at `github.sha` if that tag
   doesn't exist (needs `contents: write` only for this step/job). If it exists at a different SHA, don't move
   it; just note it in the summary.
7. Write `play-release.json` as an artifact named `play-release`:
   `{"packageName":"…","versionCode":N,"versionName":"…","track":"internal","sha":"<40 hex>"}`
   and a short job summary.
Success (run conclusion `success`) means the build is on the internal track. Promotion to production is NOT part
of this workflow: isobot does it through the Play API afterwards.

## Keep
- Existing release workflows keep working (tag-triggered paths, recovery paths, promote workflows). Add, don't break.
- Follow the repo's AGENTS.md/CLAUDE.md, its workflow conventions (pinned action SHAs if the repo pins them,
  guard tests that check workflows, etc.). If the repo has tests over workflows (e.g. action pin tests), extend them.

## Expo apps
An Expo (React Native) app whose android/ is made by `expo prebuild` (in .gitignore) builds the same way, with these
steps in place of a committed Gradle project's (step 4):
- `npm ci` at the repo root (npm workspaces: the lockfile is there), then the app's source checks (step 3).
- Put the inputs into the app's config before prebuild, so the generated `android/app/build.gradle` carries them:
  `expo.version = version_name`, `expo.android.versionCode = version_code` in app.json (e.g. with `node -e`), or have
  app.config.js read them from the environment. Don't commit that change; the playTrain's `bump.json` (optional) is
  the way to commit the version.
- `npx expo prebuild --platform android --no-install` in the app's folder, then `./gradlew :app:bundleRelease` in its
  `android/`.
- Signing: the generated `build.gradle` signs release builds with the debug keystore. Sign with the upload key from
  the protected environment instead, through a config plugin that gives the release build type a `signingConfig`
  read from Gradle properties or env, or with `jarsigner` on the AAB after the build (`apksigner` doesn't sign AABs).
  Either way, check the AAB's signer (`keytool -printcert -jarfile`) before the upload, so a debug-signed bundle
  never reaches Play.
- `LANG`/`LC_ALL` set to a UTF-8 locale; Node and Java versions pinned as the repo's CI pins them.
