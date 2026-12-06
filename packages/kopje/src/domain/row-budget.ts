import type { Db } from "../db/sql";

// SQLite's total_changes(): cascades and trigger writes included. A savepoint's rollback does not reduce it
// (job-attempts.ts isolated), so a budget for a step that may roll back is created inside the step.
export function totalChanges(db: Db): number {
  return db.first<{ n: number }>("SELECT total_changes() AS n")?.n ?? 0;
}

// RES-6: the rows a step may change, counted from the budget's creation. left() is clamped at zero; a caller keeping a
// reserve computes its room from spent().
export class RowBudget {
  readonly #start: number;

  constructor(
    protected readonly db: Db,
    readonly limit: number,
  ) {
    this.#start = totalChanges(db);
  }

  spent(): number {
    return totalChanges(this.db) - this.#start;
  }

  left(): number {
    return Math.max(this.limit - this.spent(), 0);
  }
}
