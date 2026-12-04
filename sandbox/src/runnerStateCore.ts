/** Pure helpers for the RunnerState Durable Object (runnerState.ts), testable without the Workers runtime. */

export interface StateChange { table: string; key: string; row: Record<string, unknown> | null }
export interface StateRow { table: string; key: string; row: Record<string, unknown> }
export interface StatePage { rows: StateRow[]; next: string | null }
export interface StateStats { tables: Record<string, number>; updatedAt: string | null }

const TABLE = /^\w{1,64}$/;
const MAX_CHANGES = 1000;
export const MAX_PAGE = 1000;

/** Checks a batch from the runner: known shapes only, so a bad request can't write junk. */
export function parseChanges(body: unknown): StateChange[] {
  const changes = (body as { changes?: unknown } | null)?.changes;
  if (!Array.isArray(changes) || changes.length > MAX_CHANGES) throw new Error(`changes must be an array of at most ${MAX_CHANGES}`);
  return changes.map((change, i) => {
    const { table, key, row } = (change ?? {}) as Partial<StateChange>;
    if (typeof table !== "string" || !TABLE.test(table)) throw new Error(`change ${i}: bad table`);
    if (typeof key !== "string" || !key.length || key.length > 2048) throw new Error(`change ${i}: bad key`);
    if (row !== null && (typeof row !== "object" || Array.isArray(row))) throw new Error(`change ${i}: row must be an object or null`);
    return { table, key, row: row as Record<string, unknown> | null };
  });
}

/** A page cursor: the last (table, key) returned, opaque to the runner. */
export function encodeCursor(table: string, key: string): string {
  return btoa(JSON.stringify([table, key]));
}

export function decodeCursor(cursor: string | null): [string, string] {
  if (!cursor) return ["", ""];
  const value = JSON.parse(atob(cursor)) as unknown;
  if (!Array.isArray(value) || value.length !== 2 || value.some(v => typeof v !== "string")) throw new Error("bad cursor");
  return value as [string, string];
}
