import { LAUNCH_MAX_CHARS } from "./launch.js";

/** What the app's `#overview` channel message is built from (a repo's `overview` in config). */
export interface OverviewApp {
  name: string;
  version: string;
  description?: string;
  storeUrl: string;
  links?: { label: string; url: string }[];
}

export interface OtherApp {
  name: string;
  url: string;
}

/**
 * The one standing message in an app's overview channel, edited in place (overviews.ts).
 * Kept under LAUNCH_MAX_CHARS by dropping the last links and sibling apps rather than the App Store link.
 */
export function overviewMessage(app: OverviewApp, others: OtherApp[]): string {
  const head = [`# ${app.name}`, `App Store version: **${app.version}**`, app.description?.trim() ?? ""].filter(Boolean).join("\n");
  const store = `📲 App Store: <${app.storeUrl}>`;
  const render = (links: number, apps: number) => {
    const linkLines = (app.links ?? []).slice(0, links).map(l => `• ${l.label}: <${l.url}>`);
    const otherLines = others.slice(0, apps).map(o => `• ${o.name}: <${o.url}>`);
    return [head, [store, ...linkLines].join("\n"), otherLines.length ? `**Other apps**\n${otherLines.join("\n")}` : ""].filter(Boolean).join("\n\n");
  };
  for (let apps = others.length; apps >= 0; apps--) {
    for (let links = (app.links ?? []).length; links >= 0; links--) {
      const message = render(links, apps);
      if (message.length <= LAUNCH_MAX_CHARS) return message;
    }
  }
  return `${head.slice(0, LAUNCH_MAX_CHARS - store.length - 3).trimEnd()}\n\n${store}`;
}
