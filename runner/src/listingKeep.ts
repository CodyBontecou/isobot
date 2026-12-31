/**
 * Phrases a store listing must keep (aso.ts, play.ts). The ASO train rewrites listing text to win search, and a
 * rewrite can silently drop a passage the store requires: Google rejected Vox.md's Wear OS release in December 2026
 * because the Play description no longer mentioned the watch app or its complication after an ASO rewrite. A draft
 * field that loses a must-keep phrase the live listing has falls back to the live text, like the brand check.
 */

/**
 * Kept on every app's Google Play listing wherever the live text has them: other devices and surfaces the app
 * ships to. Google asks the listing to describe each form factor the app supports (Wear OS, tablets, Android Auto,
 * TV) and what it offers there, such as a watch complication or tile. Only enforced where the live text already
 * has the phrase, so an app without a watch is not affected.
 */
export const PLAY_MUST_KEEP = ["Wear OS", "complication", "tile", "Android Auto", "Android TV", "Google TV", "tablet", "Chromebook", "widget"];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const matcher = (phrase: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(phrase.trim())}(?:s|es)?(?![\\p{L}\\p{N}])`, "iu");

/** The configured phrases, cleaned and without duplicates (case ignored). */
export function mustKeepList(...lists: (string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  return lists.flat().flatMap(p => {
    const text = String(p ?? "").replace(/\s+/g, " ").trim();
    if (!text || seen.has(text.toLocaleLowerCase())) return [];
    seen.add(text.toLocaleLowerCase());
    return [text];
  });
}

/** The phrases in `phrases` that `text` contains (whole words, case ignored, a plural counts). */
export function phrasesIn(text: string, phrases: string[]): string[] {
  return phrases.filter(p => matcher(p).test(text));
}

/**
 * The must-keep phrases `live` has that `draft` lost. Pass the whole draft listing as `draft` (every field joined),
 * so a phrase moved from one field to another still counts as kept.
 */
export function lostPhrases(live: string, draft: string, phrases: string[]): string[] {
  return phrasesIn(live, phrases).filter(p => !matcher(p).test(draft));
}

/** One rule line for the research prompt, or "" with nothing to keep. */
export function mustKeepRule(phrases: string[]): string {
  return phrases.length
    ? `- Wherever the current listing mentions any of these, the new text must mention it too, with what the app does there (the store requires it, and a draft that drops one is not applied): ${phrases.map(p => `"${p}"`).join(", ")}. Keep sections about other devices (watch, tablet, car, TV) and their features (complications, tiles, widgets) whole.`
    : "";
}
