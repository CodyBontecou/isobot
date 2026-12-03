# Search Console

The runner can set up a site's Google Search Console without anyone clicking through it (`runner/src/searchConsole.ts`).
For each configured site it:

1. **Verifies ownership** with a FILE token, if the service account doesn't own the site yet. It asks Site Verification
   for the token (`google….html`) and checks that `<site><token>` returns 200 with `google-site-verification: <token>`.
   Until the site serves that file (usually until the site's PR deploys), it logs `waiting for verification file` and
   skips the rest of that site.
2. **Adds the owner**, the Google account in `ISOBOT_GSC_OWNER`, to the verified resource's owners, so the property also
   shows up in your own Search Console. Without the variable, verification still runs and a warning is logged.
3. **Adds the property** and **submits** each sitemap that isn't listed yet.
4. **Removes** each `removeSitemaps` entry from its property. A sitemap that is already gone counts as done.

Every step reads first and writes only what's missing, so a second run makes no writes.

## When it runs

- After a merge isobot sees in a repository named by a `sites` entry (its own merges and the PRs it follows). The entry
  is retried every 10 minutes for 6 hours, so the site has time to deploy the verification file.
- Once a day as a sweep, so it doesn't matter whether this config or the site's verification PR lands first.

An entry that is fully done is recorded in the runner's store and skipped from then on. The daily sweep only lists its
sitemaps, and reconciles it again if one is missing. Changing an entry (or `ISOBOT_GSC_OWNER`) makes it run again.

Each change (site verified, owner added, property added, sitemap submitted or removed) is commented on the newest PR
merged in the last 30 days in that repository. Without one (or for a removal with no `repo`), it goes into the next daily
check-in in the staff channel. Errors only go to the runner log and never hold up other work.

`npm run runner -- search-console` prints each entry and whether it's done; `search-console run` reconciles every entry
now, like the daily sweep.

## Setup

The runner uses the ASO service account (`aso.googleKey`, default `~/.config/isobot/play-isobot-aso.json`; set
`searchConsole.googleKey` to use another key).

1. In the service account's Google Cloud project, enable the **Google Search Console API** and the **Site Verification
   API** (APIs & Services → Library).
2. For a property that already exists (like `sc-domain:isolated.tech`), add the service account's email as a user with
   **Full** access in Search Console (Settings → Users and permissions). That's enough to submit and delete sitemaps.
   A new site that uses `"verify": "FILE"` needs nothing here: the service account verifies it and becomes its owner.
3. For a FILE site, get the token once (or let the runner log it) and add the file at the site's root in the site's
   repository: `google<hex>.html` containing `google-site-verification: google<hex>.html`.
4. Put your Google account in `runner.env` as `ISOBOT_GSC_OWNER=…`. Never put it in this repository: it's public.

## Config

A top-level block in `runner/config/isobot.json`; the runner reads it at startup.

```json
"searchConsole": {
  "sites": [
    {
      "repo": "codybontecou/time.md",
      "site": "https://timemd.app/",
      "verify": "FILE",
      "sitemaps": ["https://timemd.app/sitemap.xml"]
    }
  ],
  "removeSitemaps": [
    { "property": "sc-domain:isolated.tech", "sitemap": "https://timemd.isolated.tech/sitemap.xml" }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `sites[].repo` | The repository the site is built from (`owner/repo`): merges there trigger a run, and changes are reported on its PRs |
| `sites[].site` | The property: a URL prefix with its trailing slash (`https://example.com/`), or `sc-domain:example.com` |
| `sites[].verify` | `"FILE"` to verify with an HTML file (URL-prefix properties only). Leave it out when the service account already has access |
| `sites[].sitemaps` | Sitemap URLs to submit; for a URL-prefix property they must be under the site |
| `removeSitemaps[]` | `property` and `sitemap` to delete; optional `repo` gets the report comment |
| `googleKey` | Service account key; default `aso.googleKey`, then `~/.config/isobot/play-isobot-aso.json` |
