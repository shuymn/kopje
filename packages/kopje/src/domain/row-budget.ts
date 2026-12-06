import type { Db } from "../db/sql";

// A savepoint's rollback does not reduce SQLite's total_changes(), so a budget for a step that may roll back is created
// inside the step.
export function totalChanges(db: Db): number {
  return db.first<{ n: number }>("SELECT total_changes() AS n")?.n ?? 0;
}

// RES-6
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
