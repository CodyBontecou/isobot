import type { Store } from "./store.js";

/**
 * What isobot last did on Discord for each app, kept so `runner managed` (managedView.ts) can show it without asking
 * Discord: the server's sections, when an app's channels were last read, and the last post and overview edit.
 */

/** A category on the server and the channels in it (threads left out). */
export interface DiscordSection { name: string; channels: { id: string; name: string }[] }
export interface DiscordLayout { at: string; /** The server's id, once a message's link showed it. */ guild?: string; sections: DiscordSection[] }
export interface DiscordRead { at: string; /** The newest message that isn't isobot's. */ newest: string | null; /** Channels that couldn't be read. */ failed: string[] }
export interface DiscordDone { at: string; what: string }

export const LAYOUT_KEY = "discord-layout";
export const readKey = (repo: string) => `discord-read:${repo.toLowerCase()}`;
export const doneKey = (kind: "post" | "overview", repo: string) => `discord-${kind}:${repo.toLowerCase()}`;
export const failedKey = (kind: "post" | "overview", repo: string) => `${doneKey(kind, repo)}:error`;

export function recordDone(store: Pick<Store, "setCursor" | "deleteCursor">, kind: "post" | "overview", repo: string, what: string, now: Date): void {
  store.setCursor(doneKey(kind, repo), JSON.stringify({ at: now.toISOString(), what } satisfies DiscordDone));
  store.deleteCursor(failedKey(kind, repo));
}

/** Kept until the next one that works. */
export function recordFailed(store: Pick<Store, "setCursor">, kind: "post" | "overview", repo: string, error: string): void {
  store.setCursor(failedKey(kind, repo), error.slice(0, 300));
}

/** When a message was sent, from its id. */
export const sentAt = (id: string) => new Date(Number(BigInt(id) >> 22n) + 1_420_070_400_000).toISOString();
