import { createHash } from "node:crypto";
import { areaOn, type RunnerConfig } from "./config.js";
import type { GitHubApi } from "./github.js";
import type { Store } from "./store.js";
import type { TrainGateApi } from "./trainGate.js";

/**
 * The i18n train (docs/runner.md "i18n train"): keeps every app's and site's translations complete and current in
 * every target language, without a builder session per string.
 *
 * Nightly, one repository per look: it reads the repo's string resources at the default branch's tip (Apple String
 * Catalogs, Android strings.xml, website JSON message files), finds what's missing or stale in each target language,
 * translates it in chunks with plain model calls (no tools), checks every translation deterministically (placeholders,
 * plural categories, markup) and drops the ones that fail, then commits the rest as one PR that it merges once CI is
 * green. A repo without any string resources, and a website missing whole languages, get an issue for a builder
 * (setting up i18n and wiring languages in are code changes).
 */

// ----- languages -----

/** CLDR cardinal plural categories a translation must cover ("other" always). */
const PLURALS: Record<string, string[]> = {
  ar: ["zero", "one", "two", "few", "many", "other"], he: ["one", "two", "other"],
  ru: ["one", "few", "many", "other"], uk: ["one", "few", "many", "other"], pl: ["one", "few", "many", "other"],
  ja: ["other"], ko: ["other"], "zh-Hans": ["other"], "zh-Hant": ["other"], th: ["other"], vi: ["other"], id: ["other"],
};

export function pluralCategories(lang: string): string[] {
  return PLURALS[lang] ?? ["one", "other"];
}

/**
 * CLDR cardinal plural categories (CLDR 44), in CLDR's order. Android's `<plurals>` list exactly these: a missing one
 * falls back to "other" at run time, and app tests (Health.md's LocalizationContractTest) hold a locale to the set.
 */
const CLDR_PLURALS: Record<string, string[]> = {
  ar: ["zero", "one", "two", "few", "many", "other"], he: ["one", "two", "other"],
  cs: ["one", "few", "many", "other"], sk: ["one", "few", "many", "other"], pl: ["one", "few", "many", "other"],
  ru: ["one", "few", "many", "other"], uk: ["one", "few", "many", "other"], ro: ["one", "few", "other"],
  es: ["one", "many", "other"], fr: ["one", "many", "other"], it: ["one", "many", "other"], "pt-BR": ["one", "many", "other"],
  id: ["other"], ja: ["other"], ko: ["other"], th: ["other"], vi: ["other"], "zh-Hans": ["other"], "zh-Hant": ["other"],
};
const PLURAL_ORDER = ["zero", "one", "two", "few", "many", "other"];

export function cldrPlurals(lang: string): string[] {
  return CLDR_PLURALS[lang] ?? ["one", "other"];
}

/** Every category CLDR allows for the language (some add "many" for large numbers, e.g. es/fr/it/pt). */
function allowedPlurals(lang: string): Set<string> {
  const base = new Set(pluralCategories(lang));
  if (["es", "fr", "it", "pt-BR"].includes(lang)) base.add("many");
  return base;
}

const LANGUAGE_NAMES: Record<string, string> = {
  ar: "Arabic", bn: "Bengali", da: "Danish", de: "German", es: "Spanish", fi: "Finnish", fr: "French", he: "Hebrew",
  hi: "Hindi", hu: "Hungarian", id: "Indonesian", it: "Italian", ja: "Japanese", ko: "Korean", nb: "Norwegian Bokmål",
  nl: "Dutch", pl: "Polish", "pt-BR": "Brazilian Portuguese", ru: "Russian", sv: "Swedish", ta: "Tamil", th: "Thai",
  tr: "Turkish", uk: "Ukrainian", ur: "Urdu", vi: "Vietnamese", "zh-Hans": "Simplified Chinese", "zh-Hant": "Traditional Chinese",
};

export function languageName(lang: string): string {
  return LANGUAGE_NAMES[lang] ?? lang;
}

/** A language's Android resource folder suffix, following the folders a repo already has (in/iw are Android's old codes). */
export function androidQualifier(lang: string, existing: string[] = []): string {
  const old: Record<string, string> = { id: "in", he: "iw" };
  const candidates = lang === "zh-Hans" ? ["b+zh+Hans", "zh-rCN"] : lang === "zh-Hant" ? ["b+zh+Hant", "zh-rTW"]
    : lang === "pt-BR" ? ["pt-rBR", "b+pt+BR"] : old[lang] ? [old[lang], lang] : [lang];
  return candidates.find(c => existing.includes(c)) ?? candidates[0];
}

/** A language's JSON file name in a message folder: lower case when the folder's names are (pt-br.json, zh-hans.json). */
export function jsonLocaleName(lang: string, existing: string[]): string {
  const lower = existing.some(n => /-[a-z]/.test(n)) && !existing.some(n => /-[A-Z]/.test(n));
  return lower ? lang.toLowerCase() : lang;
}

// ----- checks -----

/** Placeholders and markup that must come through a translation unchanged (order may change). */
export function tokens(text: string): string[] {
  const found: string[] = [];
  const patterns = [
    /%(\d+\$)?[-+ #0]*\d*(\.\d+)?(lld|llu|ld|lu|hhd|hd|d|i|u|x|X|o|f|e|g|@|s|c)/g, // printf (Apple, Android)
    /%#@[A-Za-z0-9_]+@/g, // Apple stringsdict-style substitution
    /\$\{[^}]+\}/g, // App Shortcuts ${applicationName}
    /<\/?[A-Za-z][A-Za-z0-9-]*\b[^>]*>/g, // markup
  ];
  let rest = text;
  for (const p of patterns) {
    for (const m of rest.match(p) ?? []) found.push(m.replace(/^<([A-Za-z0-9-]+)[^>]*>$/, "<$1>"));
    rest = rest.replace(p, " ");
  }
  // ICU/JSON message arguments: {name} and the first word of {count, plural, ...}
  for (const m of rest.matchAll(/\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*[,}]/g)) found.push(`{${m[1]}}`);
  return found.sort();
}

/** Why a translation can't be used, or null. `plural` checks a plural form's categories for the language. */
export function checkTranslation(source: string, translated: string, lang: string): string | null {
  if (!translated.trim()) return "empty";
  const a = tokens(source);
  const b = tokens(translated);
  // %% and positional variants of the same argument count alike.
  const norm = (t: string[]) => t.map(x => x.replace(/^%\d+\$/, "%")).join("\u0000");
  if (norm(a) !== norm(b)) return `placeholders differ: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
  if (count(source, "{") !== count(translated, "{") || count(source, "}") !== count(translated, "}")) return "braces differ";
  // Escaped line breaks (Android's \n): a dropped one joins lines the layout keeps apart.
  if (count(source, "\\n") !== count(translated, "\\n")) return "line breaks differ";
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(translated)) return "control characters";
  if (translated.length > Math.max(40, source.length * 4)) return "far longer than the source";
  void lang;
  return null;
}

function count(text: string, ch: string): number {
  return text.split(ch).length - 1;
}

/**
 * Why a plural translation can't be used, or null. With `exact` (Android) the translation has exactly those categories
 * and every one keeps the placeholders of the source's "other"; otherwise the language's categories, where "one" may
 * drop the number ("an item").
 */
export function checkPlural(source: Record<string, string>, translated: Record<string, string>, lang: string, exact?: string[]): string | null {
  const allowed = exact ? new Set(exact) : allowedPlurals(lang);
  for (const cat of exact ?? pluralCategories(lang)) if (!translated[cat]) return `plural "${cat}" missing`;
  for (const cat of Object.keys(translated)) if (!allowed.has(cat)) return `plural "${cat}" isn't a ${lang} category`;
  const other = source.other ?? Object.values(source)[0] ?? "";
  for (const [cat, text] of Object.entries(translated)) {
    const loose = !exact && (cat === "one" || cat === "zero" || cat === "two");
    const why = checkTranslation(loose && (cat === "one" || cat === "zero") ? (source[cat] ?? other) : other, text, lang);
    if (why && !loose) return `${cat}: ${why}`;
    if (!text.trim()) return `${cat}: empty`;
  }
  return null;
}

// ----- resources -----

export type Format = "xcstrings" | "android" | "json";

/** One string a language is missing (or has stale), ready to translate. */
export interface Gap {
  key: string;
  source: string;
  /** Plural forms of the source (Apple catalogs), by category. */
  plural?: Record<string, string>;
  comment?: string;
}

export interface Translation {
  key: string;
  value?: string;
  plural?: Record<string, string>;
  /** Android: `value` is already in the file's form (a string with no words, copied from the source as it is). */
  verbatim?: boolean;
}

/** A translatable resource as the train sees it: per language, what's missing, and how to write translations in. */
export interface Resource {
  format: Format;
  /** The source file (catalog, values/strings.xml, en.json). */
  path: string;
  /** Languages it already has. */
  languages: string[];
  /** Source strings, for the stale-source ledger (JSON and Android, which don't mark stale translations). */
  sources: Record<string, string>;
  gaps(lang: string, stale: Set<string>): Gap[];
  /** Existing translations in a language, as a glossary for consistent wording. */
  glossary(lang: string, max: number): { source: string; target: string }[];
}

// Apple String Catalog (.xcstrings)

type Unit = { stringUnit?: { state?: string; value?: string }; variations?: { plural?: Record<string, Unit>; device?: unknown } };
interface Catalog { sourceLanguage?: string; strings: Record<string, { comment?: string; shouldTranslate?: boolean; extractionState?: string; localizations?: Record<string, Unit> }>; version?: string }

export class CatalogResource implements Resource {
  readonly format = "xcstrings" as const;
  readonly catalog: Catalog;
  private readonly style: JsonStyle;
  /** Keys whose entries changed: only they are rewritten, the rest of the file keeps its bytes. */
  private readonly dirty = new Set<string>();
  constructor(readonly path: string, private readonly text: string) {
    this.catalog = JSON.parse(text) as Catalog;
    this.style = jsonStyle(text);
  }
  private get src(): string { return this.catalog.sourceLanguage ?? "en"; }
  get languages(): string[] {
    const set = new Set<string>();
    for (const v of Object.values(this.catalog.strings)) for (const l of Object.keys(v.localizations ?? {})) set.add(l);
    set.delete(this.src);
    return [...set].sort();
  }
  get sources(): Record<string, string> { return {}; }

  private sourceOf(key: string): { text: string; plural?: Record<string, string> } | null {
    const entry = this.catalog.strings[key];
    const unit = entry.localizations?.[this.src];
    if (unit?.variations?.device) return null; // device variations: left to people
    if (unit?.variations?.plural) {
      const plural: Record<string, string> = {};
      for (const [cat, u] of Object.entries(unit.variations.plural)) if (u.stringUnit?.value !== undefined) plural[cat] = u.stringUnit.value;
      return { text: plural.other ?? key, plural };
    }
    return { text: unit?.stringUnit?.value ?? key };
  }

  gaps(lang: string): Gap[] {
    const out: Gap[] = [];
    for (const [key, entry] of Object.entries(this.catalog.strings)) {
      if (entry.shouldTranslate === false || entry.extractionState === "stale" || !key.trim()) continue;
      const source = this.sourceOf(key);
      if (!source || !/[A-Za-z]/.test(source.text)) continue;
      const have = entry.localizations?.[lang];
      if (have?.variations?.device) continue;
      const done = have?.stringUnit?.state === "translated"
        || (have?.variations?.plural && Object.values(have.variations.plural).every(u => u.stringUnit?.state === "translated"));
      if (done) continue;
      out.push({ key, source: source.text, ...(source.plural ? { plural: source.plural } : {}), ...(entry.comment ? { comment: entry.comment } : {}) });
    }
    return out;
  }

  glossary(lang: string, max: number): { source: string; target: string }[] {
    const out: { source: string; target: string }[] = [];
    for (const [key, entry] of Object.entries(this.catalog.strings)) {
      const value = entry.localizations?.[lang]?.stringUnit;
      if (value?.state !== "translated" || !value.value || key.length > 60) continue;
      out.push({ source: this.sourceOf(key)?.text ?? key, target: value.value });
      if (out.length >= max) break;
    }
    return out;
  }

  apply(lang: string, translations: Translation[]): void {
    for (const t of translations) {
      const entry = this.catalog.strings[t.key];
      if (!entry) continue;
      entry.localizations = entry.localizations ?? {};
      entry.localizations[lang] = t.plural
        ? { variations: { plural: Object.fromEntries(Object.entries(t.plural).map(([c, v]) => [c, { stringUnit: { state: "translated", value: v } }])) } }
        : { stringUnit: { state: "translated", value: t.value ?? "" } };
      entry.localizations = sortLocalizations(entry.localizations, this.src);
      this.dirty.add(t.key);
    }
  }

  /**
   * The file with each changed entry rewritten in the file's own style (Xcode's: two-space indent, `" : "`) and every
   * other byte as it was: a whole rewrite would reorder numeric keys ("5") and reflow entries a tool wrote on one line.
   */
  serialize(): string {
    const top = memberSpans(this.text, this.text.indexOf("{"));
    const strings = top.get("strings");
    if (!strings) return xcodeJson(this.catalog, 0, this.style) + (this.text.endsWith("\n") ? "\n" : "");
    const spans = memberSpans(this.text, strings[0]);
    const edits = [...this.dirty].map(k => ({ span: spans.get(k)!, text: xcodeJson(this.catalog.strings[k], 2, this.style) }))
      .filter(e => e.span).sort((a, b) => b.span[0] - a.span[0]);
    let out = this.text;
    for (const e of edits) out = out.slice(0, e.span[0]) + e.text + out.slice(e.span[1]);
    return out;
  }
}

function sortLocalizations(locs: Record<string, Unit>, src: string): Record<string, Unit> {
  // Keep the existing order; a new language goes where it sorts among the others.
  const keys = Object.keys(locs).sort((a, b) => a === src ? -1 : b === src ? 1 : a.localeCompare(b, "en", { sensitivity: "base" }));
  return Object.fromEntries(keys.map(k => [k, locs[k]]));
}

/**
 * Where each direct member's value sits in the JSON object that opens at `open`: key → [start, end) offsets.
 * A small scanner (strings and nesting only): the text has already parsed as JSON.
 */
export function memberSpans(text: string, open: number): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  let i = open + 1;
  const skipWs = () => { while (/\s/.test(text[i])) i++; };
  const readString = (): string => {
    const start = i++;
    while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const skipValue = () => {
    if (text[i] === '"') { readString(); return; }
    if (text[i] === "{" || text[i] === "[") {
      let depth = 0;
      do {
        const c = text[i];
        if (c === '"') { readString(); continue; }
        if (c === "{" || c === "[") depth++;
        else if (c === "}" || c === "]") depth--;
        i++;
      } while (depth > 0);
      return;
    }
    while (i < text.length && !/[,}\]\s]/.test(text[i])) i++;
  };
  for (;;) {
    skipWs();
    if (text[i] === "}" || i >= text.length) return out;
    if (text[i] === ",") { i++; continue; }
    const key = readString();
    skipWs(); i++; skipWs(); // the colon
    const start = i;
    skipValue();
    out.set(key, [start, i]);
  }
}

/** How a catalog file is laid out: Xcode's own style, or a JSON tool's (`"key": value`, `{}`, unescaped "/"). */
export interface JsonStyle { sep: string; slashes: boolean; emptyXcode: boolean }
export const XCODE_STYLE: JsonStyle = { sep: " : ", slashes: true, emptyXcode: true };

/** Reads the style of an existing catalog so a rewrite changes only the lines it means to. */
export function jsonStyle(text: string): JsonStyle {
  const sep = /"\s*:\s/.exec(text)?.[0].slice(1) ?? " : ";
  const escaped = text.includes("\\/");
  const plain = /[^\\]\//.test(text);
  return {
    sep,
    slashes: escaped || (!plain && sep === " : "),
    emptyXcode: /[{[]\n\n\s*[}\]]/.test(text) || !/[{[][}\]]/.test(text) && sep === " : ",
  };
}

export function xcodeJson(value: unknown, depth: number, style: JsonStyle = XCODE_STYLE): string {
  const pad = "  ".repeat(depth + 1);
  const end = "  ".repeat(depth);
  if (Array.isArray(value)) {
    if (!value.length) return style.emptyXcode ? "[\n\n" + end + "]" : "[]";
    return "[\n" + value.map(v => pad + xcodeJson(v, depth + 1, style)).join(",\n") + "\n" + end + "]";
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (!entries.length) return style.emptyXcode ? "{\n\n" + end + "}" : "{}";
    return "{\n" + entries.map(([k, v]) => `${pad}${quote(k, style)}${style.sep}${xcodeJson(v, depth + 1, style)}`).join(",\n") + "\n" + end + "}";
  }
  return typeof value === "string" ? quote(value, style) : JSON.stringify(value);
}

/** Xcode writes "/" escaped and non-ASCII as is. */
function quote(text: string, style: JsonStyle): string {
  const json = JSON.stringify(text);
  return style.slashes ? json.replace(/\//g, "\\/") : json;
}

// Android strings.xml

const ANDROID_STRING = /<string\s+name="([^"]+)"([^>]*)>([\s\S]*?)<\/string>/g;
const ANDROID_PLURALS = /<plurals\s+name="([^"]+)"([^>]*)>([\s\S]*?)<\/plurals>/g;
const ANDROID_ITEM = /<item\s+quantity="([a-z]+)"\s*>([\s\S]*?)<\/item>/g;

export function androidStrings(xml: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of xml.matchAll(ANDROID_STRING)) {
    if (/translatable\s*=\s*"false"/.test(m[2])) continue;
    out.set(m[1], m[3]);
  }
  return out;
}

/** `<plurals>` resources: name → quantity → text (as written in the file). */
export function androidPlurals(xml: string): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  for (const m of xml.matchAll(ANDROID_PLURALS)) {
    if (/translatable\s*=\s*"false"/.test(m[2])) continue;
    const items: Record<string, string> = {};
    for (const item of m[3].matchAll(ANDROID_ITEM)) items[item[1]] = item[2];
    if (Object.keys(items).length) out.set(m[1], items);
  }
  return out;
}

/**
 * A folder of Android string resources: every `values/*.xml` is a source file; translations live beside them.
 * `<string>`s and `<plurals>` are translated; a string with no words in it ("11", ", ") is copied as it is, so a
 * locale the train finishes has every resource (Health.md's LocalizationContractTest counts them).
 */
export class AndroidResource implements Resource {
  readonly format = "android" as const;
  private readonly source = new Map<string, string>();
  private readonly plurals = new Map<string, Record<string, string>>();
  /** Which source file each key comes from, so a translation goes to the same file name. */
  private readonly fileOf = new Map<string, string>();
  /** Per language: file name → XML. */
  private readonly targets: Map<string, Map<string, string>>;
  constructor(readonly path: string, sources: Map<string, string>, targets: Map<string, Map<string, string>>, readonly folders: string[]) {
    for (const [file, xml] of sources) {
      for (const [k, v] of androidStrings(xml)) { this.source.set(k, v); this.fileOf.set(k, file); }
      for (const [k, v] of androidPlurals(xml)) { this.plurals.set(k, v); this.fileOf.set(k, file); }
    }
    this.targets = targets;
  }
  get languages(): string[] { return [...this.targets.keys()].sort(); }
  /** Plurals go in as their forms' JSON, so a changed form makes the resource stale too. */
  get sources(): Record<string, string> {
    return { ...Object.fromEntries([...this.plurals].map(([k, v]) => [k, JSON.stringify(v)])), ...Object.fromEntries(this.source) };
  }
  /** Every string a language has, whichever of its files holds it. */
  private have(lang: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const xml of this.targets.get(lang)?.values() ?? []) for (const [k, v] of androidStrings(xml)) out.set(k, v);
    return out;
  }
  private havePlurals(lang: string): Set<string> {
    const out = new Set<string>();
    for (const xml of this.targets.get(lang)?.values() ?? []) for (const k of androidPlurals(xml).keys()) out.add(k);
    return out;
  }
  gaps(lang: string, stale: Set<string>): Gap[] {
    const have = this.have(lang);
    const strings = [...this.source].filter(([key, text]) => /[A-Za-z]/.test(text) && (!have.has(key) || stale.has(key)) && !/^@string\//.test(text))
      .map(([key, text]): Gap => ({ key, source: text }));
    const havePlurals = this.havePlurals(lang);
    const plurals = [...this.plurals].filter(([key]) => !havePlurals.has(key) || stale.has(key))
      .map(([key, forms]): Gap => ({ key, source: forms.other ?? Object.values(forms)[0], plural: forms }));
    return [...strings, ...plurals];
  }
  /** Strings with no words ("11", ", ") the language lacks: the same in every language, so copied, not translated. */
  copies(lang: string, stale: Set<string>): Translation[] {
    const have = this.have(lang);
    return [...this.source].filter(([key, text]) => text.trim() && !/[A-Za-z]/.test(text) && (!have.has(key) || stale.has(key)) && have.get(key) !== text)
      .map(([key, text]) => ({ key, value: text, verbatim: true }));
  }
  glossary(lang: string, max: number): { source: string; target: string }[] {
    return [...this.have(lang)].filter(([k]) => this.source.has(k)).slice(0, max).map(([k, v]) => ({ source: this.source.get(k)!, target: v }));
  }
  /**
   * Writes translations into the language's files: a key the language already has is replaced where it is, a new one
   * goes into the file named like its source. Returns the changed files (name → XML).
   */
  apply(lang: string, translations: Translation[]): Map<string, string> {
    const files = this.targets.get(lang) ?? new Map<string, string>();
    this.targets.set(lang, files);
    const changed = new Map<string, string>();
    const adds = new Map<string, string[]>();
    for (const t of translations) {
      const plural = Boolean(t.plural);
      const value = t.verbatim ? t.value ?? "" : androidEscape(t.value ?? "");
      const element = plural ? pluralsElement(t.key, t.plural!) : `<string name="${t.key}">${value}</string>`;
      // A string keeps its own attributes (formatted="false"...); a plurals element is rewritten whole.
      const existing = plural
        ? new RegExp(`<plurals\\s+name="${escapeRe(t.key)}"[^>]*>[\\s\\S]*?</plurals>`)
        : new RegExp(`(<string\\s+name="${escapeRe(t.key)}"[^>]*>)[\\s\\S]*?(</string>)`);
      const holder = [...files].find(([, xml]) => existing.test(xml));
      if (holder) {
        const xml = holder[1].replace(existing, plural ? () => element : (_m: string, open: string, close: string) => `${open}${value}${close}`);
        files.set(holder[0], xml);
        changed.set(holder[0], xml);
      } else {
        const file = this.fileOf.get(t.key) ?? "strings.xml";
        adds.set(file, [...(adds.get(file) ?? []), `    ${element}`]);
      }
    }
    for (const [file, lines] of adds) {
      const xml = (files.get(file) ?? `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n</resources>\n`)
        .replace(/\s*<\/resources>\s*$/, `\n${lines.join("\n")}\n</resources>\n`);
      files.set(file, xml);
      changed.set(file, xml);
    }
    return changed;
  }
}

/** A `<plurals>` element in Android Studio's layout, its items in CLDR's order. */
function pluralsElement(key: string, forms: Record<string, string>): string {
  const items = Object.keys(forms).sort((a, b) => PLURAL_ORDER.indexOf(a) - PLURAL_ORDER.indexOf(b))
    .map(q => `        <item quantity="${q}">${androidEscape(forms[q])}</item>`);
  return `<plurals name="${key}">\n${items.join("\n")}\n    </plurals>`;
}

/** Generated resources ("Generated from …" in the head) are rebuilt by a tool; the train leaves their folder alone. */
export function generated(xml: string): boolean {
  return /<!--[^>]*\b(generated|do not edit)\b/i.test(xml.slice(0, 600));
}

/** Android wants ' and " escaped and a leading @ or ? escaped; markup and existing escapes stay. */
export function androidEscape(text: string): string {
  return text.replace(/(^|[^\\])'/g, "$1\\'").replace(/(^|[^\\])'/g, "$1\\'")
    .replace(/(^|[^\\=])"(?![^<]*>)/g, "$1\\\"")
    .replace(/^([@?])/, "\\$1");
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// JSON message files (websites)

export function flatten(value: unknown, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  if (typeof value === "string") out[prefix] = value;
  else if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) flatten(v, prefix ? `${prefix}\u0000${k}` : k, out);
  } else if (Array.isArray(value)) value.forEach((v, i) => flatten(v, prefix ? `${prefix}\u0000${i}` : String(i), out));
  return out;
}

/** Sets a flattened key in `target`, building objects (or arrays, for numeric keys) like the source's shape. */
function setPath(target: Record<string, unknown>, key: string, value: string, sourceRoot: unknown): void {
  const parts = key.split("\u0000");
  let node: Record<string, unknown> | unknown[] = target;
  let src: unknown = sourceRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    src = (src as Record<string, unknown>)?.[part];
    const holder = node as Record<string, unknown>;
    if (holder[part] === undefined || typeof holder[part] !== "object") holder[part] = Array.isArray(src) ? [] : {};
    node = holder[part] as Record<string, unknown>;
  }
  (node as Record<string, unknown>)[parts.at(-1)!] = value;
}

/** Orders `target`'s keys like `source`'s, so a new file reads like the English one. */
function orderLike(source: unknown, target: unknown): unknown {
  if (!source || typeof source !== "object" || Array.isArray(source) || !target || typeof target !== "object" || Array.isArray(target)) return target;
  const t = target as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(source as Record<string, unknown>)) if (k in t) out[k] = orderLike((source as Record<string, unknown>)[k], t[k]);
  for (const k of Object.keys(t)) if (!(k in out)) out[k] = t[k];
  return out;
}

export class JsonResource implements Resource {
  readonly format = "json" as const;
  private readonly root: unknown;
  private readonly source: Record<string, string>;
  constructor(readonly path: string, text: string, private targets: Map<string, unknown>, readonly names: string[]) {
    this.root = JSON.parse(text);
    this.source = flatten(this.root);
  }
  get languages(): string[] { return [...this.targets.keys()].sort(); }
  get sources(): Record<string, string> { return this.source; }
  gaps(lang: string, stale: Set<string>): Gap[] {
    const have = flatten(this.targets.get(lang) ?? {});
    return Object.entries(this.source).filter(([key, text]) => /[A-Za-z]/.test(text) && !/^(https?:|mailto:|\/)/.test(text) && (have[key] === undefined || stale.has(key)))
      .map(([key, text]) => ({ key, source: text }));
  }
  glossary(lang: string, max: number): { source: string; target: string }[] {
    const have = flatten(this.targets.get(lang) ?? {});
    return Object.entries(have).filter(([k, v]) => this.source[k] && v.length < 80).slice(0, max).map(([k, v]) => ({ source: this.source[k], target: v }));
  }
  apply(lang: string, translations: Translation[], indent: string): string {
    const target = (this.targets.get(lang) ?? {}) as Record<string, unknown>;
    for (const t of translations) setPath(target, t.key, t.value ?? "", this.root);
    const ordered = orderLike(this.root, target);
    this.targets.set(lang, ordered);
    return JSON.stringify(ordered, null, indent) + "\n";
  }
}

/** A file's indent: two spaces unless it uses tabs or four. */
export function indentOf(text: string): string {
  const m = /\n([ \t]+)"/.exec(text);
  return m ? m[1] : "  ";
}

// ----- finding resources -----

/** Where a repository keeps its translatable strings, from its file list. */
export interface Found {
  catalogs: string[];
  android: { dir: string; sources: string[]; folders: string[]; files: string[] }[];
  json: { dir: string; source: string; names: string[] }[];
}

const SKIP = /(^|\/)(node_modules|build|dist|\.build|DerivedData|Pods|vendor|docs|fixtures|__tests__|Tests?|\.git)\//i;

export function findResources(paths: string[]): Found {
  const files = paths.filter(p => !SKIP.test(p));
  const catalogs = files.filter(p => p.endsWith(".xcstrings"));
  const android: Found["android"] = [];
  const resDirs = new Set(files.filter(p => /\/res\/values\/[^/]+\.xml$/.test(p)).map(p => p.replace(/\/values\/[^/]+\.xml$/, "")));
  for (const res of resDirs) {
    const sources = files.filter(f => f.startsWith(`${res}/values/`) && f.endsWith(".xml") && !f.slice(res.length + 8).includes("/"));
    const folders = [...new Set(files.filter(f => f.startsWith(`${res}/values-`) && f.endsWith(".xml"))
      .map(f => f.slice(res.length + "/values-".length).split("/")[0]))].filter(q => codeOf(q));
    android.push({ dir: res, sources, folders, files: files.filter(f => f.startsWith(`${res}/values-`) && f.endsWith(".xml")) });
  }
  const json: Found["json"] = [];
  for (const p of files.filter(p => /(^|\/)(locales?|messages|i18n|lang|translations)\/en\.json$/.test(p))) {
    const dir = p.slice(0, -"/en.json".length);
    const names = files.filter(f => f.startsWith(`${dir}/`) && /^[a-z]{2,3}([-_][A-Za-z]{2,4})?\.json$/.test(f.slice(dir.length + 1))).map(f => f.slice(dir.length + 1, -5));
    json.push({ dir, source: p, names: names.filter(n => n !== "en") });
  }
  return { catalogs, android, json };
}

/** The language a JSON file name or Android folder stands for, in the train's codes. */
export function codeOf(name: string): string | null {
  const n = name.replace("_", "-");
  const map: Record<string, string> = {
    "b+zh+Hans": "zh-Hans", "b+zh+Hant": "zh-Hant", "zh-rCN": "zh-Hans", "zh-rTW": "zh-Hant", "pt-rBR": "pt-BR", "b+pt+BR": "pt-BR",
    in: "id", iw: "he", "pt-br": "pt-BR", "zh-hans": "zh-Hans", "zh-hant": "zh-Hant",
  };
  if (map[n]) return map[n];
  if (/^[a-z]{2,3}$/.test(n)) return n;
  if (/^[a-z]{2}-[A-Z]{2}$/.test(n) || /^[a-z]{2}-[A-Z][a-z]{3}$/.test(n)) return n;
  return null;
}

// ----- the train -----

export interface I18nLimits {
  /** Target languages (the train's codes: pt-BR, zh-Hans, ...). Every repo is brought to all of them. */
  languages: string[];
  /** Repositories, owner/repo. Default: every configured repository. */
  repos?: string[];
  /** Strings per model call. Default 150. */
  chunkSize?: number;
  /** Model calls per repository and night. Default 20. */
  chunksPerRun?: number;
  /** Model calls at once. Default 2. */
  concurrency?: number;
  /** Local hours [from, to) the train runs in. Default [0, 6]. */
  hours?: [number, number];
  /** The model for translations. Default "sonnet". */
  model?: string;
  /** False: file no issues for setups and new website languages. Default true. */
  fileIssues?: boolean;
}

export interface TranslateInput {
  app: string;
  file: string;
  lang: string;
  languageName: string;
  pluralCategories: string[];
  items: Gap[];
  glossary: { source: string; target: string }[];
  model: string;
}

export interface I18nDeps {
  config: { i18n?: I18nLimits; labels: { ready: string; auto?: string }; repos?: RunnerConfig["repos"] };
  github: Pick<GitHubApi, "defaultBranch" | "createPull" | "merge" | "ciState" | "closePull" | "createIssue" | "openIssues"> & Required<Pick<GitHubApi, "fileAt" | "commitFiles" | "compare" | "treePaths">> & Partial<Pick<GitHubApi, "comment">>;
  store: Pick<Store, "cursor" | "cursorsWithPrefix" | "setCursor" | "deleteCursor" | "event">;
  repos(): string[];
  translate(input: TranslateInput): Promise<Translation[]>;
  notify(text: string): Promise<void>;
  /** The repository's train checks (trainGate.ts): a PR touching their paths merges only once they pass. */
  gate?: TrainGateApi;
  now?: () => Date;
}

/** An i18n PR the train opened and follows until it merges. */
interface OpenPr { pr: number; sha: string; branch: string; openedAt: string; strings: number }

const CI_TIMEOUT_MS = 6 * 3600_000;
/** Failed i18n PRs in a row before the train stops opening them for a repo. */
export const I18N_MAX_FAILED_PRS = 2;
export const I18N_MARKER = "<!-- isobot:i18n";

export class I18nTrain {
  constructor(private deps: I18nDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }

  get limits(): Required<Omit<I18nLimits, "repos">> & Pick<I18nLimits, "repos"> {
    return { chunkSize: 150, chunksPerRun: 20, concurrency: 2, hours: [0, 6], model: "sonnet", fileIssues: true, ...this.deps.config.i18n! };
  }

  enabled(): boolean { return Boolean(this.deps.config.i18n?.languages?.length) && this.repos().length > 0; }

  repos(): string[] { return (this.deps.config.i18n?.repos ?? this.deps.repos()).filter(r => areaOn({ repos: this.deps.config.repos ?? {} }, r, "i18n")); }

  private key(repo: string, what: string): string { return `i18n:${what}:${repo.toLowerCase()}`; }

  /** What the last run of a repository found and did, for status. */
  report(repo: string): { at: string; missing: number; translated: number; dropped: number; pr: number | null } | null {
    return JSON.parse(this.deps.store.cursor(this.key(repo, "report")) ?? "null");
  }

  /**
   * One step: follows open i18n PRs (merge on green, close on red), and inside the night's hours runs the next
   * repository not run today. `force` runs now; `only` picks the repository.
   */
  async tick(force = false, only?: string): Promise<{ repo: string | null; pr: number | null }> {
    if (!this.enabled()) return { repo: null, pr: null };
    for (const repo of this.repos()) await this.follow(repo).catch(error => console.warn(`[i18n] ${repo}: ${(error as Error).message}`));
    const [from, to] = this.limits.hours;
    const hour = this.now().getHours();
    if (!force && !(from <= to ? hour >= from && hour < to : hour >= from || hour < to)) return { repo: null, pr: null };
    const today = this.now().toISOString().slice(0, 10);
    const repo = only ? this.repos().find(r => r.toLowerCase() === only.toLowerCase()) ?? null
      : this.repos().find(r => this.deps.store.cursor(this.key(r, "day")) !== today && !this.deps.store.cursor(this.key(r, "open")) && !this.paused(r)) ?? null;
    if (!repo) return { repo: null, pr: null };
    this.deps.store.setCursor(this.key(repo, "day"), today);
    try {
      const pr = await this.run(repo);
      this.deps.store.deleteCursor(this.key(repo, "error"));
      return { repo, pr };
    } catch (error) {
      const message = (error as Error).message.slice(0, 300);
      console.warn(`[i18n] ${repo}: ${message}`);
      if (this.deps.store.cursor(this.key(repo, "error")) !== message) this.deps.store.event(null, "i18n_error", `${repo}: ${message}`);
      this.deps.store.setCursor(this.key(repo, "error"), message);
      return { repo, pr: null };
    }
  }

  /** Reads, translates and opens the night's PR for one repository; null when there was nothing to do. */
  async run(repo: string): Promise<number | null> {
    const { github, store } = this.deps;
    const [owner, name] = repo.split("/");
    if (store.cursor(this.key(repo, "open"))) return null;
    const branch = await github.defaultBranch(owner, name);
    const base = (await github.compare(owner, name, branch, branch)).head;
    const read = async (file: string) => (await github.fileAt(owner, name, base, file)).toString("utf8");
    const found = findResources(await github.treePaths(owner, name, base));
    const languages = this.limits.languages;

    if (!found.catalogs.length && !found.android.length && !found.json.length) {
      await this.fileOnce(owner, name, "setup", `i18n: set up localization (${languages.length} languages)`, setupBody(name, languages));
      this.saveReport(repo, { missing: 0, translated: 0, dropped: 0, pr: null });
      return null;
    }

    // Build the work list: per resource and language, the strings to translate, until the night's chunk budget.
    // `plurals`: the exact plural categories a translation must have (Android); otherwise the language's usual ones.
    type Job = { resource: Resource; lang: string; items: Gap[]; plurals?: string[]; write: (t: Translation[]) => void };
    const jobs: Job[] = [];
    const files = new Map<string, () => string>();
    const ledgers = new Map<string, Record<string, string>>();
    let missing = 0;
    /** Android strings with no words, copied from English rather than translated. */
    let copied = 0;
    const copiedLanguages = new Set<string>();
    const newSiteLanguages: { dir: string; langs: string[]; tooling?: boolean }[] = [];
    const skipped: string[] = [];

    for (const path of found.catalogs) {
      let text: string;
      try { text = await read(path); } catch { continue; }
      let res: CatalogResource;
      try { res = new CatalogResource(path, text); } catch { continue; }
      for (const lang of languages) {
        const items = res.gaps(lang);
        missing += items.length;
        if (items.length) jobs.push({ resource: res, lang, items, write: t => res.apply(lang, t) });
      }
      files.set(path, () => res.serialize());
    }
    for (const a of found.android) {
      const sources = new Map<string, string>();
      for (const p of a.sources) {
        try { const xml = await read(p); if (/<string\s/.test(xml)) sources.set(p.split("/").pop()!, xml); } catch { /* unreadable: skipped */ }
      }
      if (!sources.size) continue;
      const targets = new Map<string, Map<string, string>>();
      let isGenerated = [...sources.values()].some(generated);
      for (const folder of a.folders) {
        const code = codeOf(folder)!;
        const byFile = new Map<string, string>();
        for (const f of a.files.filter(f => f.startsWith(`${a.dir}/values-${folder}/`))) {
          try { const xml = await read(f); byFile.set(f.split("/").pop()!, xml); if (generated(xml)) isGenerated = true; } catch { /* unreadable */ }
        }
        targets.set(code, byFile);
      }
      // A generated folder is rebuilt by the repo's own tool (from the Apple catalog, say): writing it would be lost.
      if (isGenerated) { skipped.push(`${a.dir} (generated)`); continue; }
      const res = new AndroidResource(`${a.dir}/values`, sources, targets, a.folders);
      const stale = this.staleKeys(repo, res.path, res.sources);
      ledgers.set(res.path, res.sources);
      for (const lang of languages) {
        const items = res.gaps(lang, stale);
        let copies = res.copies(lang, stale);
        missing += items.length + copies.length;
        const folder = `${a.dir}/values-${androidQualifier(lang, a.folders)}`;
        const write = (t: Translation[]) => { for (const [file, xml] of res.apply(lang, t)) files.set(`${folder}/${file}`, () => xml); };
        const copy = () => {
          if (!copies.length) return [];
          copied += copies.length;
          copiedLanguages.add(lang);
          const out = copies;
          copies = [];
          return out;
        };
        // Copies need no model call. A language the app doesn't have yet gets them with its first translations, never
        // alone (a folder of numbers would add the language to the app's locale list).
        if (res.languages.includes(lang)) write(copy());
        if (items.length) jobs.push({ resource: res, lang, items, plurals: cldrPlurals(lang), write: t => write([...copy(), ...t]) });
      }
    }
    for (const j of found.json) {
      let text: string;
      try { text = await read(j.source); } catch { continue; }
      const targets = new Map<string, unknown>();
      const byCode = new Map<string, string>();
      for (const n of j.names) {
        const code = codeOf(n);
        if (!code) continue;
        byCode.set(code, n);
        try { targets.set(code, JSON.parse(await read(`${j.dir}/${n}.json`))); } catch { /* unreadable: treated as empty */ }
      }
      // A catalog with its own tooling (a metadata block beside a strings object, validated by the repo's own script,
      // which wants every locale complete): a builder adds languages with that tool; the train doesn't write it.
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { continue; }
      if (ownTooling(parsed)) {
        const added = languages.filter(l => !byCode.has(l));
        if (added.length) newSiteLanguages.push({ dir: j.dir, langs: added, tooling: true });
        skipped.push(`${j.dir} (own catalog tooling)`);
        continue;
      }
      let res: JsonResource;
      try { res = new JsonResource(j.source, text, targets, j.names); } catch { continue; }
      const stale = this.staleKeys(repo, j.source, res.sources);
      ledgers.set(j.source, res.sources);
      const indent = indentOf(text);
      const added = languages.filter(l => !byCode.has(l));
      if (added.length) newSiteLanguages.push({ dir: j.dir, langs: added });
      for (const lang of languages) {
        const items = res.gaps(lang, stale);
        missing += items.length;
        const file = `${j.dir}/${byCode.get(lang) ?? jsonLocaleName(lang, j.names)}.json`;
        if (items.length) jobs.push({ resource: res, lang, items, write: t => { const out = res.apply(lang, t, indent); files.set(file, () => out); } });
      }
    }

    // Chunks: languages furthest behind last, so nearly-done ones finish first; within one, the file's order.
    const chunks: { job: Job; items: Gap[] }[] = [];
    for (const job of [...jobs].sort((a, b) => a.items.length - b.items.length)) {
      for (let i = 0; i < job.items.length; i += this.limits.chunkSize) chunks.push({ job, items: job.items.slice(i, i + this.limits.chunkSize) });
    }
    // A night's budget is strings (chunkSize × chunksPerRun), so a run of small leftovers isn't spent on a few
    // strings; small calls are cheap, but their number is capped too.
    const tonight: typeof chunks = [];
    let budget = this.limits.chunkSize * this.limits.chunksPerRun;
    for (const chunk of chunks) {
      if (tonight.length && (budget < chunk.items.length || tonight.length >= this.limits.chunksPerRun * 4)) break;
      tonight.push(chunk);
      budget -= chunk.items.length;
    }
    let translated = 0;
    let dropped = 0;
    const touched = new Set<string>();
    const failures: string[] = [];
    await pool(tonight, this.limits.concurrency, async ({ job, items }) => {
      let out: Translation[];
      try {
        out = await this.deps.translate({
          app: name, file: job.resource.path, lang: job.lang, languageName: languageName(job.lang),
          pluralCategories: job.plurals ?? pluralCategories(job.lang), items, glossary: job.resource.glossary(job.lang, 60), model: this.limits.model,
        });
      } catch (error) {
        failures.push(`${job.resource.path} ${job.lang}: ${(error as Error).message.slice(0, 120)}`);
        return;
      }
      const wanted = new Map(items.map(g => [g.key, g]));
      const good: Translation[] = [];
      for (const t of out) {
        const gap = wanted.get(t.key);
        if (!gap) continue;
        // Exact categories: extra ones the model added are left out rather than failing the translation.
        const plural = t.plural && job.plurals ? Object.fromEntries(Object.entries(t.plural).filter(([cat]) => job.plurals!.includes(cat))) : t.plural;
        const why = gap.plural ? (plural ? checkPlural(gap.plural, plural, job.lang, job.plurals) : "plural forms missing")
          : t.value !== undefined ? checkTranslation(gap.source, t.value, job.lang) : "no value";
        wanted.delete(t.key);
        if (why) { dropped++; continue; }
        good.push(gap.plural ? { key: t.key, plural } : { key: t.key, value: t.value });
      }
      dropped += wanted.size; // not returned at all
      if (good.length) {
        job.write(good);
        translated += good.length;
        touched.add(job.resource.path);
      }
    });

    if (this.limits.fileIssues) {
      for (const site of newSiteLanguages) {
        await this.fileOnce(owner, name, `languages:${site.dir}:${site.langs.join(",")}`, `i18n: offer ${site.langs.length} more languages on the site (${site.dir})`,
          siteLanguagesBody(site.dir, site.langs, site.tooling));
      }
    }

    this.saveReport(repo, { missing, translated, dropped, pr: null });
    if (!translated && !copied) {
      if (failures.length) throw new Error(`no translations: ${failures.slice(0, 3).join("; ")}`);
      return null;
    }
    const changes: { path: string; content: string }[] = [];
    for (const [path, content] of files) {
      // Catalogs are listed up front; only write the ones that got translations.
      if (path.endsWith(".xcstrings") && !touched.has(path)) continue;
      changes.push({ path, content: content() });
    }
    const day = this.now().toISOString().slice(0, 10);
    const head = `isobot/i18n-${day}-${createHash("sha1").update(base).digest("hex").slice(0, 6)}`;
    const left = Math.max(0, missing - translated - copied);
    const langs = new Set([...tonight.map(c => c.job.lang), ...copiedLanguages]);
    const title = `i18n: ${translated} translations${copied ? `, ${copied} copied` : ""} (${langs.size} languages)`;
    const sha = await github.commitFiles(owner, name, head, base, `${title}\n\nBy the i18n train: model translations that passed placeholder, plural and markup checks.`, changes);
    const body = [
      `${I18N_MARKER} -->`,
      `The i18n train translated **${translated}** strings tonight into ${[...new Set(tonight.map(c => languageName(c.job.lang)))].join(", ") || "no language"}.`,
      ...(copied ? [`It copied ${copied} Android strings with no words in them (numbers, separators) into ${[...copiedLanguages].map(languageName).join(", ")} as they are.`] : []),
      `Every translation passed deterministic checks (placeholders such as \`%@\`/\`%lld\`/\`{count}\`, plural categories for the language, markup); ${dropped} that didn't were left out and come back next run.`,
      `${left} strings are still missing across ${languages.length} target languages${left ? "; later runs continue" : ""}.`,
      "",
      `isobot merges this once CI is green. Add \`isobot:stop\` to keep it open.`,
      skipped.length ? `\nLeft to the repo's own tools (generated resources): ${skipped.join(", ")}.` : "",
      failures.length ? `\nModel calls that failed: ${failures.slice(0, 5).join("; ")}` : "",
    ].join("\n");
    const pull = await github.createPull(owner, name, { head, base: branch, title, body });
    const open: OpenPr = { pr: pull.number, sha, branch: head, openedAt: this.now().toISOString(), strings: translated };
    store.setCursor(this.key(repo, "open"), JSON.stringify(open));
    // The train checks start now, beside CI, not at the next look.
    await this.deps.gate?.check(owner, name, { number: pull.number, sha, branch: head }, "i18n").catch(error => console.warn(`[i18n] ${repo}: train checks: ${(error as Error).message}`));
    for (const [path, sources] of ledgers) store.setCursor(this.key(repo, `ledger:${path}`), JSON.stringify(hashes(sources)));
    this.saveReport(repo, { missing, translated, dropped, pr: pull.number });
    store.event(null, "i18n_pr", `${repo}#${pull.number}: ${translated} translations, ${left} left`);
    return pull.number;
  }

  /** A repo whose last PRs kept failing CI (its own checks reject what the train writes) waits for the owner. */
  paused(repo: string): boolean {
    return Number(this.deps.store.cursor(this.key(repo, "fails")) ?? 0) >= I18N_MAX_FAILED_PRS;
  }

  /** Keys whose English changed since the last run (Android, JSON): retranslated in every language. */
  private staleKeys(repo: string, path: string, sources: Record<string, string>): Set<string> {
    const before = JSON.parse(this.deps.store.cursor(this.key(repo, `ledger:${path}`)) ?? "null") as Record<string, string> | null;
    if (!before) return new Set();
    const now = hashes(sources);
    return new Set(Object.keys(now).filter(k => before[k] !== undefined && before[k] !== now[k]));
  }

  /** An open i18n PR: merged once CI is green, closed if CI fails or never finishes (its strings come back next run). */
  private async follow(repo: string): Promise<void> {
    const raw = this.deps.store.cursor(this.key(repo, "open"));
    if (!raw) return;
    const open = JSON.parse(raw) as OpenPr;
    const [owner, name] = repo.split("/");
    const { github, store } = this.deps;
    // Started beside CI, so the two run at once.
    const gate = this.deps.gate ? await this.deps.gate.check(owner, name, { number: open.pr, sha: open.sha, branch: open.branch }, "i18n") : { state: "none" as const };
    const ci = await github.ciState(owner, name, open.sha);
    const done = (outcome: string, failed: boolean) => {
      store.deleteCursor(this.key(repo, "open"));
      store.event(null, "i18n_pr", `${repo}#${open.pr}: ${outcome}`);
      const fails = failed ? Number(store.cursor(this.key(repo, "fails")) ?? 0) + 1 : 0;
      store.setCursor(this.key(repo, "fails"), String(fails));
      if (failed && fails === I18N_MAX_FAILED_PRS) {
        void this.deps.notify(`🌐 **i18n** paused ${repo}: its last ${I18N_MAX_FAILED_PRS} translation PRs failed CI (last #${open.pr}). Its own checks reject what the train writes; ` +
          `fix the cause, then \`runner i18n resume ${repo}\`.`).catch(() => undefined);
      }
    };
    if (ci === "pending" || ci === "none") {
      if (ci === "pending" && this.now().getTime() - Date.parse(open.openedAt) < CI_TIMEOUT_MS) return;
      if (ci === "none" && this.now().getTime() - Date.parse(open.openedAt) < 15 * 60_000) return;
    }
    if (ci === "failure" || (ci === "pending")) {
      await github.closePull(owner, name, open.pr).catch(() => undefined);
      done(ci === "failure" ? "closed: CI failed" : "closed: CI didn't finish in 6 h", ci === "failure");
      await this.deps.notify(`🌐 **i18n** ${repo}: closed #${open.pr} (${ci === "failure" ? "CI failed" : "CI didn't finish"}); its strings come back next run.`).catch(() => undefined);
      return;
    }
    if (gate.state === "running") {
      if (this.now().getTime() - Date.parse(open.openedAt) < CI_TIMEOUT_MS) return;
      await github.closePull(owner, name, open.pr).catch(() => undefined);
      done("closed: train checks didn't finish in 6 h", false);
      return;
    }
    if (gate.state === "fail") {
      await github.comment?.(owner, name, open.pr, `❌ The repository's train checks failed on this PR, so it won't merge (its strings come back next run):\n\n${gate.summary ?? ""}`).catch(() => undefined);
      await github.closePull(owner, name, open.pr).catch(() => undefined);
      done(`closed: train checks failed after ${gate.seconds ?? "?"}s`, true);
      await this.deps.notify(`🌐 **i18n** ${repo}: closed #${open.pr}: its train checks failed; its strings come back next run.`).catch(() => undefined);
      return;
    }
    try {
      await github.merge(owner, name, open.pr, open.sha, `i18n: ${open.strings} translations (#${open.pr})`);
      done("merged", false);
    } catch (error) {
      const message = (error as Error).message;
      // Checks still settling (a required one not reported yet): try again on a later look, until the CI timeout.
      if (/required status checks?|is in progress|is queued|is expected|base branch was modified/i.test(message)
        && this.now().getTime() - Date.parse(open.openedAt) < CI_TIMEOUT_MS) return;
      await github.closePull(owner, name, open.pr).catch(() => undefined);
      done(`closed: ${message.slice(0, 200)}`, true);
    }
  }

  /** Files an issue (approved, built and merged by isobot) unless one with this marker is open or was filed before. */
  private async fileOnce(owner: string, repo: string, id: string, title: string, body: string): Promise<void> {
    if (!this.limits.fileIssues) return;
    const k = `i18n:filed:${owner}/${repo}:${id}`.toLowerCase();
    if (this.deps.store.cursor(k)) return;
    const marker = `${I18N_MARKER}:${id} -->`;
    if ((await this.deps.github.openIssues(owner, repo)).some(i => (i.body ?? "").includes(marker))) { this.deps.store.setCursor(k, "open"); return; }
    const labels = [this.deps.config.labels.ready, ...(this.deps.config.labels.auto ? [this.deps.config.labels.auto] : [])];
    const issue = await this.deps.github.createIssue(owner, repo, title, `${marker}\n${body}`, labels);
    this.deps.store.setCursor(k, String(issue.number));
    await this.deps.notify(`🌐 **i18n** ${owner}/${repo}: opened #${issue.number} ${title}`).catch(() => undefined);
  }

  /**
   * Lets a paused repository run again. Its source ledgers go too: they date from before the pause, and translations
   * fixed by hand since would be overwritten as stale. The next PR starts them anew; missing strings are found without them.
   */
  resume(repo: string): void {
    const { store } = this.deps;
    store.deleteCursor(this.key(repo, "fails"));
    for (const { key } of store.cursorsWithPrefix("i18n:ledger:")) if (key.endsWith(`:${repo.toLowerCase()}`)) store.deleteCursor(key);
  }

  private saveReport(repo: string, r: { missing: number; translated: number; dropped: number; pr: number | null }): void {
    this.deps.store.setCursor(this.key(repo, "report"), JSON.stringify({ at: this.now().toISOString(), ...r }));
  }
}

function hashes(sources: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, createHash("sha1").update(v).digest("hex").slice(0, 10)]));
}

async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

function setupBody(repo: string, languages: string[]): string {
  return [
    `${repo} has no string resources the i18n train can read, so it can't be translated yet.`,
    "",
    "Set up localization the way the platform expects, with English as the source language:",
    "- iOS/macOS (Swift): a String Catalog (`Localizable.xcstrings`, plus `InfoPlist.xcstrings` for permission texts) with the user-facing strings going through it (SwiftUI `Text(\"…\")` literals, `String(localized:)`).",
    "- Android: `res/values/strings.xml` with the UI's strings moved into it.",
    "- Web, Expo/React Native and Electron: one JSON message file per language in a `locales/` (or `messages/`, `i18n/`) folder, `en.json` as the source, with the UI reading strings from it and picking the language from the browser/device (falling back to English).",
    "",
    `Wire in all ${languages.length} target languages (${languages.join(", ")}); their files can start out as copies of the English or empty, since the i18n train fills them nightly. Don't translate anything yourself.`,
    "Keep product names (the app's name, Obsidian, iCloud, App Store…) untranslated, and keep checks passing.",
  ].join("\n");
}

/** A message catalog managed by its own script: metadata beside a `strings` object (Vox.md's build_locales.py). */
export function ownTooling(root: unknown): boolean {
  const r = root as Record<string, unknown> | null;
  return Boolean(r && typeof r === "object" && r.metadata && typeof r.metadata === "object" && r.strings && typeof r.strings === "object");
}

function siteLanguagesBody(dir: string, langs: string[], tooling = false): string {
  if (tooling) {
    return [
      `The site's message catalog in \`${dir}\` is missing ${langs.length} of isobot's target languages: ${langs.map(l => `${languageName(l)} (\`${l}\`)`).join(", ")}.`,
      "",
      "This catalog has its own tooling (see the repo's docs/scripts for the site's locales): add each language the way it expects, translating every string with it so its checks pass, and wire the languages into the site (locale list, routing, language switcher, `hreflang`, sitemap). Right-to-left languages (Arabic, Hebrew, Urdu) need `dir=\"rtl\"`.",
      "Do it in a few languages per PR if that keeps each one reviewable.",
    ].join("\n");
  }
  return [
    `The i18n train is adding message files for ${langs.length} languages the site doesn't offer yet in \`${dir}\`: ${langs.map(l => `${languageName(l)} (\`${l}\`)`).join(", ")}.`,
    "",
    "Wire them in so the site serves them: the locale list/routing, language switcher, `hreflang` alternates and sitemap entries, following how the existing languages are set up. Right-to-left languages (Arabic, Hebrew, Urdu) need `dir=\"rtl\"`.",
    "Don't translate strings yourself: the train fills the files nightly. A file that isn't there yet can fall back to English.",
  ].join("\n");
}
