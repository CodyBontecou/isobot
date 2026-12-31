/**
 * Minimal client for a decision model (TypeSafe's Jev) through OpenRouter's Decisions endpoint. The endpoint is alpha
 * ("the shape may change"), so everything provider-specific stays in this file: callers send a state and named
 * questions and get typed answers back. Jev answers in a few hundred milliseconds for about $0.00003 a call, gives no
 * reasons, can't do arithmetic and reads text only. Questions in one request are answered independently.
 * Docs: https://openrouter.ai/docs/guides/community/jev-tutorial. Used by decisions.ts.
 */
export const DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";
/** Pinned so answers stay comparable over the shadow period; the response names the dated snapshot. */
export const DECISION_MODEL = "typesafe/jev-1.13";
export const DECISION_TIMEOUT_MS = 10_000;

/**
 * noul: the probability that `instructions` (a positive statement) is true. choice: one of `criteria`'s keys, each
 * described by a full sentence. score: an index into `criteria`, ordered lowest to highest.
 */
export type Question =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions?: string; criteria: Record<string, string> }
  | { type: "score"; instructions?: string; criteria: string[] };

export type Answer =
  | { type: "noul"; noul: number; confidence?: number }
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence?: number }
  | { type: "score"; score: number; probabilities: Record<string, number>; confidence?: number }
  | { type: "refusal" }
  /** An answer type or shape this client doesn't know (the API is alpha): kept, not fatal to the other answers. */
  | { type: "unknown" };

export interface Decision {
  /** The dated snapshot that answered, e.g. typesafe/jev-1.13-20260917. */
  model: string;
  answers: Record<string, Answer>;
  /** USD, as OpenRouter reports it. */
  cost: number | null;
  inputTokens: number | null;
  latencyMs: number;
}

export type Decider = (state: unknown, questions: Record<string, Question>) => Promise<Decision>;

export class DecisionError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function probabilities(value: unknown): Record<string, number> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value).filter(([, p]) => isNumber(p)) as [string, number][];
  return entries.length ? Object.fromEntries(entries) : null;
}

/** One answer, read with tolerance: anything unexpected becomes `unknown`. */
export function parseAnswer(raw: unknown): Answer {
  if (!isRecord(raw)) return { type: "unknown" };
  const confidence = isNumber(raw.confidence) ? { confidence: raw.confidence } : {};
  switch (raw.type) {
    case "noul":
      return isNumber(raw.noul) ? { type: "noul", noul: raw.noul, ...confidence } : { type: "unknown" };
    case "choice": {
      const p = probabilities(raw.probabilities) ?? {};
      return typeof raw.choice === "string" ? { type: "choice", choice: raw.choice, probabilities: p, ...confidence } : { type: "unknown" };
    }
    case "score": {
      const p = probabilities(raw.probabilities) ?? {};
      return isNumber(raw.score) ? { type: "score", score: raw.score, probabilities: p, ...confidence } : { type: "unknown" };
    }
    case "refusal":
      return { type: "refusal" };
    default:
      return { type: "unknown" };
  }
}

export async function decide(apiKey: string, state: unknown, questions: Record<string, Question>,
  options: { fetcher?: typeof fetch; timeoutMs?: number } = {}): Promise<Decision> {
  const started = Date.now();
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(DECISIONS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: DECISION_MODEL, state, questions }),
      signal: AbortSignal.timeout(options.timeoutMs ?? DECISION_TIMEOUT_MS),
    });
  } catch (error) {
    throw new DecisionError(`decision request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw new DecisionError(`decision response unreadable: ${error instanceof Error ? error.message : String(error)}`, response.status);
  }
  if (!response.ok) {
    let message = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } };
      if (parsed?.error?.message !== undefined) message = String(parsed.error.message).slice(0, 300);
    } catch {
      // Not JSON: the start of the body says enough.
    }
    throw new DecisionError(`decision API ${response.status}: ${message}`, response.status);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new DecisionError("decision API returned something that isn't JSON", response.status);
  }
  if (!isRecord(body) || !isRecord(body.answers)) throw new DecisionError("decision API returned no answers", response.status);
  const usage = isRecord(body.usage) ? body.usage : {};
  return {
    model: typeof body.model === "string" ? body.model : DECISION_MODEL,
    answers: Object.fromEntries(Object.entries(body.answers).map(([name, raw]) => [name, parseAnswer(raw)])),
    cost: isNumber(usage.cost) ? usage.cost : null,
    inputTokens: isNumber(usage.input_tokens) ? usage.input_tokens : null,
    latencyMs: Date.now() - started,
  };
}

/** A Decider bound to a key, or null without one: everything that asks Jev is a no-op then. */
export function jevDecider(apiKey: string | undefined, fetcher?: typeof fetch): Decider | null {
  const key = apiKey?.trim();
  if (!key) return null;
  return (state, questions) => decide(key, state, questions, { fetcher });
}

/** The key with the highest probability, or null when there are none. Ties go to the first listed. */
export function topOf(probabilities: Record<string, number>): { key: string; p: number } | null {
  let best: { key: string; p: number } | null = null;
  for (const [key, p] of Object.entries(probabilities)) if (!best || p > best.p) best = { key, p };
  return best;
}
