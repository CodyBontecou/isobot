import { DurableObject } from "cloudflare:workers";
import { decodeCursor, encodeCursor, MAX_PAGE, type StateChange, type StatePage, type StateStats } from "./runnerStateCore.js";

/**
 * One runner's state, mirrored from its runner.sqlite (runner/src/stateMirror.ts): the latest copy of every row
 * of its own tables (jobs, events, cursors, seen, followups, effects), one Durable Object per runner id. The
 * runner sends what changed every minute; `state restore` reads it all back into an empty store, so the runner
 * can start again somewhere else (a new Mac, or the always-on Container) with its jobs and its place kept.
 *
 * Rows are stored as the runner wrote them (JSON), under their table and primary key, so a new column or table
 * in the runner's schema needs nothing here.
 */

export class RunnerState extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS rows (tbl TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (tbl, key))");
  }

  /** Applies a batch in order, in one transaction: a row replaces the old copy, null deletes it. */
  apply(changes: StateChange[]): { applied: number } {
    this.ctx.storage.transactionSync(() => {
      for (const { table, key, row } of changes) {
        if (row) this.ctx.storage.sql.exec("INSERT OR REPLACE INTO rows (tbl, key, data) VALUES (?, ?, ?)", table, key, JSON.stringify(row));
        else this.ctx.storage.sql.exec("DELETE FROM rows WHERE tbl = ? AND key = ?", table, key);
      }
      this.ctx.storage.kv.put("updatedAt", new Date().toISOString());
    });
    return { applied: changes.length };
  }

  /** Every row, in (table, key) order, a page at a time. */
  page(cursor: string | null, limit: number): StatePage {
    const [table, key] = decodeCursor(cursor);
    const size = Math.min(Math.max(Math.trunc(limit) || MAX_PAGE, 1), MAX_PAGE);
    const rows = this.ctx.storage.sql.exec<{ tbl: string; key: string; data: string }>(
      "SELECT tbl, key, data FROM rows WHERE tbl > ? OR (tbl = ? AND key > ?) ORDER BY tbl, key LIMIT ?", table, table, key, size,
    ).toArray().map(r => ({ table: r.tbl, key: r.key, row: JSON.parse(r.data) as Record<string, unknown> }));
    const last = rows.at(-1);
    return { rows, next: rows.length === size && last ? encodeCursor(last.table, last.key) : null };
  }

  stats(): StateStats {
    const tables: Record<string, number> = {};
    for (const r of this.ctx.storage.sql.exec<{ tbl: string; n: number }>("SELECT tbl, count(*) AS n FROM rows GROUP BY tbl").toArray()) tables[r.tbl] = r.n;
    return { tables, updatedAt: this.ctx.storage.kv.get<string>("updatedAt") ?? null };
  }

  /** Drops the whole copy (a runner retired for good). */
  forget(): void {
    this.ctx.storage.sql.exec("DELETE FROM rows");
    this.ctx.storage.kv.delete("updatedAt");
  }
}
