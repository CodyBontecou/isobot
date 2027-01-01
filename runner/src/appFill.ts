import type { AppFacts } from "./appScan.js";
import type { RunnerConfig, SwitchArea } from "./config.js";
import type { AreaMode, FillEdit } from "./managedEdit.js";

/**
 * Turns what a scan found (appScan.ts) into the setup of every area it's enough for, so adding an app is one change.
 *
 * Crashes start on and pricing starts watching. The rest is written but off: it costs agent runs or device time, or
 * speaks in public, so the owner switches it on. Areas whose setup needs judgement (releases, SEO, store listings) are
 * left to Space's own setup.
 */
export const START: Partial<Record<SwitchArea, AreaMode>> = { crashes: "on", pricing: "watch" };

/** What can be added for `facts.repo`, or null when the config already has all of it. */
export function appFill(facts: AppFacts, config: RunnerConfig): FillEdit | null {
  const policy = Object.entries(config.repos).find(([name]) => name.toLowerCase() === facts.repo.toLowerCase())?.[1] ?? {};
  const appId = facts.ios?.app?.id;
  const packageName = facts.android?.app?.id;
  const blocks: FillEdit["blocks"] = {};
  const modes: FillEdit["modes"] = {};
  const wanted = (area: SwitchArea) => !policy.never?.includes(area) && !policy.off?.includes(area);
  const start = (area: SwitchArea) => { modes[area] = START[area] ?? "off"; };
  let appStoreId: string | undefined;

  if (appId && config.appStore && !config.appStore.apps[appId] && wanted("crashes")) { appStoreId = appId; start("crashes"); }
  if ((appId || packageName) && config.pricing) {
    if (!policy.pricing && wanted("pricing")) { blocks.pricing = { ...(appId ? { appId } : {}), ...(packageName ? { packageName } : {}) }; start("pricing"); }
    if (config.growth && !config.growth.repos && !policy.growth && (policy.pricing || blocks.pricing) && wanted("growth")) { blocks.growth = {}; start("growth"); }
  }
  if (config.parity && !policy.parity && facts.code.ios.length && facts.code.android.length && wanted("parity")) { blocks.parity = { ...facts.code }; start("parity"); }
  const site = facts.sites[0];
  const source = site?.path.replace(/(^|\/)(public|static|dist)\/$/, "$1");
  if (site && source && source !== "./" && config.siteAudit && !config.siteAudit.repos && !policy.siteAudit && wanted("site")) {
    const storeUrls = [...(appId ? [`https://apps.apple.com/app/id${appId}`] : []), ...(packageName ? [`https://play.google.com/store/apps/details?id=${packageName}`] : [])];
    blocks.siteAudit = { site: site.host, paths: [source], ...(facts.storekit.length ? { sources: facts.storekit } : {}), ...(storeUrls.length ? { storeUrls } : {}) };
    start("site");
  }
  // The suite needs the app on the device first; that command is part of the repository's devices.
  const setup = { ...(policy.devices?.ios?.install ? { ios: [policy.devices.ios.install] } : {}), ...(policy.devices?.android?.install ? { android: [policy.devices.android.install] } : {}) };
  if (facts.e2e && Object.keys(setup).length && !policy.e2eNightly && wanted("e2e")) { blocks.e2eNightly = { enabled: true, setup }; start("e2e"); }
  if (facts.discord?.updates && config.betas && !policy.betas && !policy.train?.launch && (appId || packageName) && wanted("discordPosts")) {
    blocks.betas = { channelId: facts.discord.updates, name: facts.ios?.app?.name ?? facts.android!.app!.name, ...(appId ? { appId } : {}), ...(packageName ? { packageName } : {}) };
    start("discordPosts");
  }
  return Object.keys(modes).length ? { kind: "fill", repo: facts.repo, blocks, modes, ...(appStoreId ? { appStoreId } : {}) } : null;
}

/** What the scan found, in one line. */
export function foundLine(facts: AppFacts): string {
  return [
    facts.ios?.app ? `App Store ${facts.ios.app.name}` : facts.ios ? "an iOS app that isn't in App Store Connect" : "",
    facts.android?.app ? "Google Play" : facts.android ? "an Android app that isn't on Google Play" : "",
    facts.sites[0]?.host ?? "", facts.e2e ? `${facts.e2e} recorded tests` : "", facts.discord ? `Discord ${facts.discord.name}` : "",
  ].filter(Boolean).join(", ") || "no store app or site";
}
