# Beta posts

Each app's public Discord channel hears about every new beta build, from TestFlight and from Google Play's testing
tracks, not only the TestFlight builds the release train uploads. Both stores get the same post
(`runner/src/betas.ts`, using the train's `launchMessage` in `runner/src/launch.ts`):

```
# 🧪 Vox.md 3.1 beta is on TestFlight

<What to Test>

🧪 Join the beta on TestFlight: <https://testflight.apple.com/join/…>
```

```
# 🧪 Vox.md 3.1 beta is on Google Play (open testing)

<release notes>

🧪 Join the beta on Google Play: <https://play.google.com/apps/testing/md.vox.android>
```

Without a public link (TestFlight without `joinUrl`; Play's internal and closed testing) the last line tells
existing testers to update in the TestFlight app or the Play Store. The staff channel gets a note for each post.

## What counts

Every 30 minutes (`betas.everyMinutes`), for each app with a channel:

| Store | Posted | Notes |
| --- | --- | --- |
| TestFlight | The newest build external testers can install (`BETA_APPROVED` or `IN_BETA_TESTING`) | The build's What to Test (English when there is one) |
| Google Play | The highest version code live on a testing track: internal, closed (`alpha` or a custom track) or open (`beta`) | The release's notes (English when there are) |

- Only builds newer than the last one posted count, so each build is posted once. A Play version promoted from
  internal to closed to open testing isn't posted again; a version on several tracks is posted as the widest one.
- Google reviews closed and open testing releases: they count once Play says the release is published. Internal
  testing isn't reviewed. Drafts, production versions and form-factor tracks (`wear:beta`) aren't betas.
- TestFlight builds the release train uploaded (its `betas` history) are left to the train, which posts them with
  its own notes and captures once testers can install them.
- The first pass for an app only remembers what's already out, so turning this on doesn't post old betas.
- A failed post is tried again next pass, up to 5 times, then reported in the staff channel. A store that can't be
  read is reported once and tried again.

Reads are read-only: asc runs with `ASC_READ_ONLY=1`, and Play's tracks are read inside an edit that is deleted,
never committed. Posting needs the Discord bot (a webhook can't post in other channels), and Google Play needs the
service account in `aso.googleKey`.

## Configuration

```json
"betas": {}
```

turns it on runner-wide. Each repo's settings default from its `train` and `aso`, so an app with
`train.launch.channelId` and `aso.play.packageName` needs nothing more. For an app without a train, or to change
a default, set the repo's `betas`:

```json
"betas": {
  "channelId": "<the app's Discord channel id>",
  "name": "Instarep.ly",
  "appId": "6754865693",
  "joinUrl": "https://testflight.apple.com/join/…",
  "packageName": "com.example.app",
  "testflight": true,
  "play": true
}
```

| Field | Default |
| --- | --- |
| `enabled` | `true` wherever there's a channel |
| `channelId` | `train.launch.channelId` |
| `name` | `train.launch.name`, then the repo name |
| `appId` | `train.appId`, then `aso.appId` |
| `platform` | `train.platform`, then `IOS` |
| `joinUrl` | `train.testflight.joinUrl` |
| `packageName` | `aso.play.packageName` |
| `testflight`, `play` | `true`; `false` leaves that store out |
| `appStore` | `false`; `true` also posts App Store versions (below) |

## App Store versions

A release train posts its own App Store versions (`train.launch`). For an app without one, `"appStore": true` in its
`betas` posts each version once it's on sale for `platform`, with its What's New. An app's first version has no
What's New, so its post uses the promotional text. As with betas, the first pass only remembers the version already
out. `appStore` and `train.launch` can't both be set.

## Checking it

`npm run runner -- betas` prints each app's newest TestFlight and Google Play testing build without posting.
`npm run runner -- betas run` reads the stores and posts new betas now.
