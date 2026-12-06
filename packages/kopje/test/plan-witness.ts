import { expect } from "vitest";

import { storeSqlView } from "../src/db/sql";
import { statementId } from "./plan-audit";
import { singletonStatistics } from "./plan-audit-store";
import { type SqlRow, watchedCursor } from "./read-helpers";
import { normalized } from "./sql-text";

// RES-7: main's statement is its own literal baseline, guarded by its audited identity.

export const STATISTICS = ["singleton", "analyzed"] as const;
export type Statistics = (typeof STATISTICS)[number];

export type Baseline = {
  sql: string;
  pins?: (text: string) => string;
  text?: string;
  writes?: string;
  result?: {
    main: (rows: SqlRow[], params: readonly SqlStorageValue[]) => unknown;
    mine: (rows: SqlRow[], params: readonly SqlStorageValue[]) => unknown;
  };
  params?: (mine: readonly SqlStorageValue[]) => SqlStorageValue[];
};

type Measure = { rows: number; written: number; result: unknown; removed: string[]; added: string[] };

export type Side = { id: string; query: string; fault?: string; mine: Measure; main: Measure };

export type Count = number | { readonly perCandidate: number; readonly constant: number };

export type Run = {
  expected: readonly string[];
  sides: Side[];
  populations: Record<string, number>;
  result: unknown;
  counts?: { executed: Record<string, number>; due: Record<string, number> };
};

const ROLLBACK = new Error("rolled back");
const empty = (): Measure => ({ rows: 0, written: 0, result: [], removed: [], added: [] });

export class PlanWitness {
  readonly #allowed: ReadonlySet<string> | undefined;
  readonly counted: ReadonlyMap<string, Count> | undefined;

  constructor(
    readonly baselines: Readonly<Record<string, Baseline>>,
    readonly family?: RegExp,
    allowed?: readonly string[] | Readonly<Record<string, Count>>,
  ) {
    if (allowed === undefined || Array.isArray(allowed)) {
      this.#allowed = allowed === undefined ? undefined : new Set(allowed.map(normalized));
    } else {
      this.counted = new Map(Object.entries(allowed).map(([sql, count]) => [normalized(sql), count]));
      this.#allowed = new Set(this.counted.keys());
    }
  }

  async expectAudited(): Promise<void> {
    expect(Object.keys(this.baselines).length).toBeGreaterThan(0);
    for (const [id, baseline] of Object.entries(this.baselines)) {
      expect(await statementId(baseline.sql), baseline.sql).toBe(id);
      expect((baseline.pins === undefined) !== (baseline.text === undefined), id).toBe(true);
    }
  }

  kindOf(text: string): { id: string; main: boolean } | undefined {
    for (const [id, baseline] of Object.entries(this.baselines)) {
      const main = normalized(baseline.sql);
      if (text === main) {
        return { id, main: true };
      }
      if (baseline.pins !== undefined ? baseline.pins(text) === main : text === baseline.text) {
        return { id, main: false };
      }
    }
    return undefined;
  }

  sideBySide(
    real: SqlStorage,
    transact: <T>(fn: () => T) => T,
    expected: readonly string[],
    sides: Side[],
    counts: Record<string, number> = {},
  ): SqlStorage {
    return storeSqlView(real, (query: string, ...params: SqlStorageValue[]) => {
      const text = normalized(query);
      if (this.counted?.has(text) === true) {
        counts[text] = (counts[text] ?? 0) + 1;
      }
      const kind = this.kindOf(text);
      if (kind === undefined) {
        if (this.family?.test(text) === true) {
          sides.push({ id: text, query, fault: "no baseline's", mine: empty(), main: empty() });
        } else if (this.#allowed !== undefined && !this.#allowed.has(text)) {
          sides.push({ id: text, query, fault: "not allowed", mine: empty(), main: empty() });
        }
        return real.exec(query, ...params);
      }
      const side: Side = { id: kind.id, query, mine: empty(), main: empty() };
      const next = expected[sides.length];
      sides.push(side);
      if (kind.main || next !== kind.id) {
        side.fault = kind.main ? "main's own" : next === undefined ? "past the sequence" : `not ${next}`;
        return real.exec(query, ...params);
      }
      side.fault = "incomplete";
      let measured = false;
      const baseline = this.baselines[kind.id]!;
      const rows = () =>
        baseline.writes === undefined
          ? []
          : real
              .exec<SqlRow>(baseline.writes)
              .toArray()
              .map((row) => JSON.stringify(row));
      const before = rows();
      const changes = (into: Measure) => {
        const after = rows();
        into.removed = before.filter((row) => !after.includes(row));
        into.added = after.filter((row) => !before.includes(row));
      };
      try {
        transact(() => {
          const bound = baseline.params?.(params) ?? params;
          const cursor = real.exec<SqlRow>(baseline.sql, ...bound);
          const rows = cursor.toArray();
          side.main.result = baseline.result === undefined ? rows : baseline.result.main(rows, bound);
          side.main.rows = cursor.rowsRead;
          side.main.written = cursor.rowsWritten;
          changes(side.main);
          measured = true;
          throw ROLLBACK;
        });
      } catch (error) {
        if (error !== ROLLBACK) {
          throw error;
        }
      }
      const cursor = real.exec<SqlRow>(query, ...params);
      return watchedCursor(
        cursor,
        () => {
          side.mine.rows += cursor.rowsRead;
          side.mine.written = cursor.rowsWritten;
          changes(side.mine);
          if (measured) {
            delete side.fault;
          }
        },
        (result) => (side.mine.result = baseline.result === undefined ? result : baseline.result.mine(result, params)),
      );
    });
  }

  measure(
    state: DurableObjectState,
    spec: {
      statistics: Statistics;
      expected: readonly string[];
      populations: Readonly<Record<string, string>>;
      candidates?: number;
      run: (sql: SqlStorage, transact: <T>(fn: () => T) => T) => unknown;
    },
  ): Run {
    const sql = state.storage.sql;
    const transact = <T>(fn: () => T): T => state.storage.transactionSync(fn);
    const populations = Object.fromEntries(
      Object.entries(spec.populations).map(([name, count]) => [name, sql.exec<{ n: number }>(count).one().n]),
    );
    if (spec.statistics === "singleton") {
      singletonStatistics(sql);
    } else {
      sql.exec("ANALYZE");
    }
    const sides: Side[] = [];
    const counts: Record<string, number> = {};
    const result = transact(() => spec.run(this.sideBySide(sql, transact, spec.expected, sides, counts), transact));
    if (this.counted === undefined) {
      return { expected: spec.expected, sides, populations, result };
    }
    const candidates = spec.candidates ?? 0;
    const due = Object.fromEntries(
      [...this.counted].map(([text, count]) => [
        text,
        typeof count === "number" ? count : count.constant + count.perCandidate * candidates,
      ]),
    );
    const executed = Object.fromEntries([...this.counted.keys()].map((text) => [text, counts[text] ?? 0]));
    return { expected: spec.expected, sides, populations, result, counts: { executed, due } };
  }
}

const total = (counts: Record<string, number>) => Object.values(counts).reduce((sum, n) => sum + n, 0);

export type RowAllowance = { readonly rows: number; readonly reason: string };

export function expectBeside(
  statistics: Statistics,
  run: Run,
  options: { singletonRows?: true; rowAllowances?: Readonly<Record<string, RowAllowance>> } = {},
): void {
  expect(
    run.sides.map((side) => (side.fault === undefined ? side.id : `${side.id} (${side.fault})`)),
    "main's statements, every one in order",
  ).toEqual(run.expected);
  if (run.counts !== undefined) {
    expect(run.counts.executed, "each counted statement's executions").toEqual(run.counts.due);
    expect(run.sides.length + total(run.counts.executed), "the flow's statements, as main's").toBe(
      run.expected.length + total(run.counts.due),
    );
  }
  for (const side of run.sides) {
    expect(side.mine.result, side.query).toEqual(side.main.result);
    expect(side.mine.written, side.query).toBe(side.main.written);
    expect(side.mine.removed, side.query).toEqual(side.main.removed);
    expect(side.mine.added, side.query).toEqual(side.main.added);
    if (statistics === "analyzed" || options.singletonRows === true) {
      expect(side.mine.rows, side.query).toBeLessThanOrEqual(
        side.main.rows + (options.rowAllowances?.[side.id]?.rows ?? 0),
      );
    }
  }
}

export function gain(base: Run, grown: Run, population: string): number {
  return grown.populations[population]! - base.populations[population]!;
}

export function expectGrowth(
  base: Run,
  grown: Run,
  spec: {
    populations: readonly string[];
    perSide?: Readonly<Record<string, { population: string; perRun: number }>>;
    total?: { atLeast: number | "gain"; walks?: number };
  },
): void {
  if (base.counts !== undefined || grown.counts !== undefined) {
    const growth = (run: Run, key: "executed" | "due") =>
      Object.fromEntries(
        Object.entries(grown.counts?.[key] ?? {}).map(([text, n]) => [text, n - (run.counts?.[key][text] ?? 0)]),
      );
    expect(growth(base, "executed"), "each counted statement's executions grow as main's").toEqual(growth(base, "due"));
  }
  for (const population of spec.populations) {
    expect(gain(base, grown, population), `${population} grows`).toBeGreaterThan(0);
  }
  if (spec.perSide !== undefined) {
    expect(grown.sides.map((side) => side.id)).toEqual(base.sides.map((side) => side.id));
    for (const [i, side] of grown.sides.entries()) {
      const walk = spec.perSide[side.id] ?? spec.perSide["*"];
      const allowed = walk === undefined ? 0 : walk.perRun * gain(base, grown, walk.population);
      const rows = side.mine.rows - base.sides[i]!.mine.rows;
      expect(rows, `${side.id} reads no fewer`).toBeGreaterThanOrEqual(0);
      expect(rows, `${side.id} reads at most its walk`).toBeLessThanOrEqual(allowed);
    }
  }
  if (spec.total !== undefined) {
    const read = (run: Run) => run.sides.reduce((sum, side) => sum + side.mine.rows, 0);
    const rows = read(grown) - read(base);
    const gained = spec.populations.reduce((sum, population) => sum + gain(base, grown, population), 0);
    expect(rows, "the flow reads at least").toBeGreaterThanOrEqual(
      spec.total.atLeast === "gain" ? gained : spec.total.atLeast,
    );
    if (spec.total.walks !== undefined) {
      expect(rows, "the flow reads at most its walks").toBeLessThanOrEqual(spec.total.walks * gained);
    }
  }
}
