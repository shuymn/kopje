import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import { VALUE_BYTES } from "../../src/db/sql";
import { FEATURE_APPROVAL_COLUMNS } from "../../src/domain/audience";
import { statusRowBoundSql } from "../../src/domain/status-rows";
import { boundedWindow, type MergedRow, type Window } from "../../src/domain/windows";
import { migratedStore } from "../helpers";
import { statementId } from "../plan-audit";
import { type Baseline, type Count, expectBeside, PlanWitness, STATISTICS } from "../plan-witness";
import type { SqlRow } from "../read-helpers";
import { normalized } from "../sql-text";
import { ADDED_STATEMENTS, MAIN_PARAMETERS, ROW_ALLOWANCES } from "./main-allowances";
import RECORDED from "./recorded.json";
import { buildWorld, FLOWS, POPULATIONS, WORLDS, worldName } from "./witness-world";

// docs/engineering.md, "Queries": on the runtime whose SQLite (3.53.4) prepares main's statements, each rewritten
// statement returns, writes and changes main's rows and reads no more, in every world of witness-world.ts. Main's text
// is recorded at the commit recorded.json names (test-node/witness-recording.test.ts checks it).

type Recorded = { statements: string[]; runs: Record<string, { main: number[]; mine: number[] }> };
const { statements, runs } = RECORDED as Recorded;
const ROLLBACK = new Error("rolled back");

// main's mergedWindow, its two lines copied.
function windowResult(main: string, mine: string): NonNullable<Baseline["result"]> {
  const shape = (text: string, order: RegExp) => {
    const [, direction, limit] = order.exec(text) ?? [];
    if (direction === undefined || limit === undefined) {
      throw new Error(`not a window statement: ${text.slice(0, 80)}`);
    }
    return { ascending: direction === "ASC", size: Number(limit) - 1 };
  };
  const m = shape(main, /ORDER BY id (ASC|DESC) LIMIT (\d+)$/);
  const r = shape(mine, /ORDER BY 1 (ASC|DESC) LIMIT (\d+)$/);
  return {
    main: (rows: SqlRow[]): Window => {
      const typed = rows as { id: string; o: number; bound: string | null }[];
      const cut = typed.length > m.size || (typed[0]?.bound ?? null) !== null;
      return { candidates: typed.slice(0, m.size).map(({ id, o }) => ({ id, o })), cut };
    },
    mine: (rows: SqlRow[]): Window => boundedWindow(rows as MergedRow[], r.ascending, r.size),
  };
}

// Columns added since main's base (0097_profile_descriptions, 0115_feature_policies), which main cannot read.
const ADDED_DEFAULTS = {
  avatar_description: "",
  header_description: "",
  show_featured: 1,
  show_media: 1,
  show_media_replies: 1,
  feature_policy: 0,
} as const;
const ADDED_COLUMNS = Object.keys(ADDED_DEFAULTS);
// fixedNumeric (src/db/columns.ts): R counts each as one digit without reading it; no world holds a reject_media block.
const ADDED_VERDICTS = ["media_rejected"] as const;
// fixedNumeric too: STATUS_VERDICT_BYTES per status row; no world holds an attachment.
const STATUS_VERDICTS = ["author_media_rejected", "owner_media_rejected"] as const;
const STATUS_VERDICT_BYTES = VALUE_BYTES + 2;
const reads = (text: string, column: string) => new RegExp(`\\bAS ${column}(?![A-Za-z0-9_])`).test(text);
const addedSinceBase = (main: string, mine: string) =>
  [...ADDED_COLUMNS, ...ADDED_VERDICTS, ...STATUS_VERDICTS].filter(
    (column) => reads(mine, column) && !reads(main, column),
  );
function withoutAdded(columns: readonly string[]): NonNullable<Baseline["result"]> {
  return {
    main: (rows: SqlRow[]) => rows,
    mine: (rows: SqlRow[]) =>
      rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !columns.includes(key)))),
  };
}

// createdAtSql presents a stored time at its day's midnight, where main reads it as stored. Every world stores times as
// Date#toISOString writes them.
const CREATED_AT_MIDNIGHT = "|| 'T00:00:00.000Z', a.created_at) AS created_at";
const STORED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function atMidnight(base: Baseline["result"]): NonNullable<Baseline["result"]> {
  return {
    main: (rows: SqlRow[], params: readonly SqlStorageValue[]) =>
      ((base?.main(rows, params) ?? rows) as SqlRow[]).map((row) =>
        typeof row.created_at === "string" && STORED_TIME.test(row.created_at)
          ? { ...row, created_at: `${row.created_at.slice(0, 10)}T00:00:00.000Z` }
          : row,
      ),
    mine: base?.mine ?? ((rows: SqlRow[]) => rows),
  };
}

// R counts the added columns of each author account row, which main does not: ADDED_ROW_BYTES per account row and, for
// a viewer, FEATURE_ROW_BYTES per status row.
const ADDED_ROW_BYTES =
  Object.values(ADDED_DEFAULTS).reduce<number>(
    (sum, value) => sum + VALUE_BYTES + 2 * new TextEncoder().encode(String(value)).length,
    0,
  ) +
  ADDED_VERDICTS.length * (VALUE_BYTES + 2);
const FEATURE_ROW_BYTES = 2 * FEATURE_APPROVAL_COLUMNS.rowHeap;
const R_TEXT = normalized(statusRowBoundSql());
const counts = (text: string, column: string) => text.includes(`octet_length(a.${column})`);
type ItemRows = { authors: number; statuses: number };
function rWithoutAdded(itemRows: (ids: readonly string[]) => readonly ItemRows[]): NonNullable<Baseline["result"]> {
  return {
    main: (rows: SqlRow[]) => rows,
    mine: (rows: SqlRow[], params: readonly SqlStorageValue[]) => {
      const items = itemRows(JSON.parse(params[0] as string) as string[]);
      const viewer = params[1] !== null;
      return (rows as { k: number; bytes: number }[]).map((row) => {
        const n = items[row.k];
        if (n === undefined) {
          throw new Error(`R: no item at ${row.k}`);
        }
        return {
          ...row,
          bytes:
            row.bytes -
            n.authors * ADDED_ROW_BYTES -
            n.statuses * STATUS_VERDICT_BYTES -
            (viewer ? n.statuses * FEATURE_ROW_BYTES : 0),
        };
      });
    },
  };
}

// Each holds the added columns' defaults and has not moved, so ADDED_ROW_BYTES is its whole difference. Under singleton
// statistics a join of these tables scans them for each item, so each is read by its primary key.
const OTHER_THAN_DEFAULTS = [
  ...Object.entries(ADDED_DEFAULTS).map(
    ([column, value]) => `a.${column} IS NOT ${typeof value === "string" ? `'${value}'` : value}`,
  ),
  "a.moved_to_account_id IS NOT NULL",
].join(" OR ");
function itemRowsIn(sql: SqlStorage, ids: readonly string[]): ItemRows[] {
  const status = (id: string | null) =>
    id === null
      ? undefined
      : sql
          .exec<{ reblog: string | null; account: string }>(
            "SELECT reblog_of_id AS reblog, account_id AS account FROM statuses WHERE id = ?",
            id,
          )
          .toArray()[0];
  const quoted = (id: string) =>
    sql
      .exec<{ quoted: string | null }>("SELECT quoted_status_id AS quoted FROM quotes WHERE status_id = ?", id)
      .toArray()[0]?.quoted ?? null;
  const other = (account: string) =>
    sql
      .exec<{ other: number }>(`SELECT (${OTHER_THAN_DEFAULTS}) AS other FROM accounts a WHERE a.id = ?`, account)
      .toArray()[0]?.other;
  return ids.map((id) => {
    const item = status(id);
    if (item === undefined) {
      return { authors: 0, statuses: 1 };
    }
    const quotedId = quoted(item.reblog ?? id);
    const accounts = [item, status(item.reblog), status(quotedId)]
      .map((row) => (row === undefined ? undefined : other(row.account)))
      .filter((flag) => flag !== undefined);
    if (accounts.some((flag) => flag !== 0)) {
      throw new Error(`R: an author account of ${id} holds other than the added columns' defaults, or has moved`);
    }
    return { authors: accounts.length, statuses: 1 + (item.reblog === null ? 0 : 1) + (quotedId === null ? 0 : 1) };
  });
}

let caseWorld: SqlStorage | undefined;
const itemRows = (ids: readonly string[]) => {
  if (caseWorld === undefined) {
    throw new Error("R: no world");
  }
  return itemRowsIn(caseWorld, ids);
};

// Any other statement that counts an added column fails.
function resultOf(key: string, main: string, mine: string): Baseline["result"] {
  if (main.includes("f(bound) AS")) {
    return windowResult(main, mine);
  }
  const counted = ADDED_COLUMNS.filter((column) => counts(mine, column) && !counts(main, column));
  if (counted.length > 0) {
    if (mine !== R_TEXT || counted.length !== ADDED_COLUMNS.length) {
      throw new Error(`${key}: a statement other than R counts ${counted.join(", ")} beside main's`);
    }
    return rWithoutAdded(itemRows);
  }
  const added = addedSinceBase(main, mine);
  const result = added.length > 0 ? withoutAdded(added) : undefined;
  return mine.includes(CREATED_AT_MIDNIGHT) && !main.includes(CREATED_AT_MIDNIGHT) ? atMidnight(result) : result;
}

type Plan = { witness: PlanWitness; expected: string[] };
const plans = new Map<string, Plan>();

async function planOf(key: string, writes: string | undefined): Promise<Plan> {
  const recorded = runs[key];
  if (recorded === undefined) {
    throw new Error(`no recording of ${key}`);
  }
  const baselines: Record<string, Baseline> = {};
  const allowed: Record<string, Count> = {};
  const expected: string[] = [];
  // ADDED_STATEMENTS: allowed as often as recorded, paired with none.
  const paired: string[] = [];
  for (const n of recorded.mine) {
    const mine = statements[n]!;
    if (ADDED_STATEMENTS[await statementId(mine)] === undefined) {
      paired.push(mine);
    } else {
      allowed[mine] = ((allowed[mine] as number | undefined) ?? 0) + 1;
    }
  }
  expect(paired.length, `${key}: as many statements as main's, besides the added ones`).toBe(recorded.main.length);
  for (const [i, n] of recorded.main.entries()) {
    const main = statements[n]!;
    const mine = paired[i]!;
    if (main === mine) {
      allowed[main] = ((allowed[main] as number | undefined) ?? 0) + 1;
      continue;
    }
    const id = await statementId(main);
    if (baselines[id] !== undefined && baselines[id].text !== mine) {
      throw new Error(`${key}: main's ${id} has two rewrites`);
    }
    const leading = MAIN_PARAMETERS[id]?.count;
    const result = resultOf(key, main, mine);
    baselines[id] = {
      sql: main,
      text: mine,
      ...(leading === undefined ? {} : { params: (params: readonly SqlStorageValue[]) => params.slice(0, leading) }),
      ...(writes === undefined ? {} : { writes }),
      ...(result === undefined ? {} : { result }),
    };
    expected.push(id);
  }
  return { witness: new PlanWitness(baselines, undefined, allowed), expected };
}

beforeAll(async () => {
  for (const world of WORLDS) {
    for (const [flow, { writes }] of Object.entries(FLOWS)) {
      const key = `${worldName(world)} ${flow}`;
      plans.set(key, await planOf(key, writes));
    }
  }
});

describe("the rewritten statements beside main's", () => {
  it("compare a pair's rows without only the columns the rewrite reads and main's text does not", () => {
    const main = "SELECT a.id AS id, a.show_media AS show_media FROM accounts a";
    const mine =
      "SELECT a.id AS id, a.show_media AS show_media, a.show_media_replies AS show_media_replies FROM accounts a";
    expect(addedSinceBase(main, mine)).toEqual(["show_media_replies"]);
    expect(addedSinceBase(mine, mine)).toEqual([]);
    const { mine: shown } = withoutAdded(["show_media_replies"]);
    expect(shown([{ id: "1", show_media: 0, show_media_replies: 1 }], [])).toEqual([{ id: "1", show_media: 0 }]);
  });

  it("compare R's items with exactly ADDED_ROW_BYTES more for each author account row of each, and STATUS_VERDICT_BYTES for each status row", () => {
    const { main: of, mine: shown } = rWithoutAdded(() => [
      { authors: 2, statuses: 3 },
      { authors: 1, statuses: 1 },
    ]);
    const params = [JSON.stringify(["1", "2"]), null, 0];
    const main = [
      { k: 0, bytes: 7_442 },
      { k: 1, bytes: 3_696 },
    ];
    const plus = (perRow: number, rows: readonly number[], perStatus = STATUS_VERDICT_BYTES) =>
      main.map(({ k, bytes }) => ({ k, bytes: bytes + perRow * rows[k]! + perStatus * [3, 1][k]! }));
    expect(shown(plus(ADDED_ROW_BYTES, [2, 1]), params)).toEqual(of(main, params));
    expect(shown(plus(ADDED_ROW_BYTES - 1, [2, 1]), params)).not.toEqual(of(main, params));
    expect(shown(plus(ADDED_ROW_BYTES, [3, 1]), params)).not.toEqual(of(main, params));
    expect(shown(plus(ADDED_ROW_BYTES, [2, 1]).toReversed(), params)).not.toEqual(of(main, params));
    expect(shown(plus(ADDED_ROW_BYTES, [2, 1], STATUS_VERDICT_BYTES - 1), params)).not.toEqual(of(main, params));
    expect(() => shown([{ k: 2, bytes: 0 }], params)).toThrow("no item at 2");
  });

  it("compare R's items for a viewer with FEATURE_ROW_BYTES more for each status row of each besides", () => {
    const { main: of, mine: shown } = rWithoutAdded(() => [
      { authors: 2, statuses: 3 },
      { authors: 1, statuses: 1 },
    ]);
    const params = [JSON.stringify(["1", "2"]), "9", 0];
    const main = [
      { k: 0, bytes: 7_442 },
      { k: 1, bytes: 3_696 },
    ];
    const plus = (statusRow: number, rows: readonly number[]) =>
      main.map(({ k, bytes }) => ({
        k,
        bytes: bytes + [2, 1][k]! * ADDED_ROW_BYTES + [3, 1][k]! * STATUS_VERDICT_BYTES + statusRow * rows[k]!,
      }));
    expect(shown(plus(FEATURE_ROW_BYTES, [3, 1]), params)).toEqual(of(main, params));
    expect(shown(plus(FEATURE_ROW_BYTES, [2, 1]), params)).not.toEqual(of(main, params));
    expect(shown(plus(FEATURE_ROW_BYTES - 1, [3, 1]), params)).not.toEqual(of(main, params));
  });

  it("count R's status and author account rows in the world, each author holding the added columns' defaults", async () => {
    const store = await migratedStore();
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      buildWorld(sql, WORLDS[0]!);
      const { id, account } = sql
        .exec<{ id: string; account: string }>(
          `SELECT id, account_id AS account FROM statuses
						WHERE reblog_of_id IS NULL AND id NOT IN (SELECT status_id FROM quotes) ORDER BY id LIMIT 1`,
        )
        .one();
      expect(itemRowsIn(sql, [id, "0"])).toEqual([
        { authors: 1, statuses: 1 },
        { authors: 0, statuses: 1 },
      ]);
      sql.exec("UPDATE accounts SET avatar_description = 'A cat' WHERE id = ?", account);
      expect(() => itemRowsIn(sql, [id])).toThrow("holds other than the added columns' defaults");
    });
  });

  it("are main's audited statements, each paired with one rewrite", async () => {
    // So no allowance outlives the statement it was given for.
    const baselineIds = new Set([...plans.values()].flatMap(({ expected }) => expected));
    const allowed = [...Object.keys(ROW_ALLOWANCES), ...Object.keys(MAIN_PARAMETERS)];
    expect(
      allowed.filter((id) => !baselineIds.has(id)),
      [...baselineIds].join(" "),
    ).toEqual([]);
    for (const { witness, expected } of plans.values()) {
      expect(expected.length).toBeGreaterThan(0);
      await witness.expectAudited();
      for (const baseline of Object.values(witness.baselines)) {
        expect(normalized(baseline.sql)).toBe(baseline.sql);
      }
    }
  });

  it.each(WORLDS.flatMap((world) => STATISTICS.map((statistics) => [worldName(world), statistics, world] as const)))(
    "%s, %s statistics",
    { timeout: 900_000 },
    async (name, statistics, world) => {
      const store = await migratedStore();
      const figures = await runInDurableObject(store, (_instance, state) => {
        const sql = state.storage.sql;
        const transact = <T>(fn: () => T): T => state.storage.transactionSync(fn);
        const context = buildWorld(sql, world);
        caseWorld = sql;
        const lines: string[] = [];
        let populations: Record<string, number> = {};
        for (const [flow, { run }] of Object.entries(FLOWS)) {
          const { witness, expected } = plans.get(`${name} ${flow}`)!;
          try {
            transact(() => {
              const measured = witness.measure(state, {
                statistics,
                expected,
                populations: POPULATIONS,
                run: (wrapped, inner) => run(wrapped, inner, context),
              });
              populations = measured.populations;
              expectBeside(statistics, measured, { singletonRows: true, rowAllowances: ROW_ALLOWANCES });
              for (const side of measured.sides) {
                lines.push(`FIG\t${name}\t${statistics}\t${flow}\t${side.id}\t${side.main.rows}\t${side.mine.rows}`);
              }
              throw ROLLBACK;
            });
          } catch (error) {
            if (error !== ROLLBACK) {
              throw error;
            }
          }
        }
        return { lines, populations };
      });
      expect(figures.populations.suspends).toBe({ none: 0, noncovering: 100, covering: 2 }[world.blocks]);
      if (world.shape === "max") {
        expect(figures.populations.notifications).toBeGreaterThan(2_000 + 240 + 500);
        expect(figures.populations.filtered).toBeGreaterThan(500);
        expect(figures.populations.locals).toBeGreaterThan(50);
      }
      console.log(figures.lines.join("\n"));
    },
  );
});

it("has a recording of each flow in each world", () => {
  expect(Object.keys(runs).toSorted()).toEqual(
    WORLDS.flatMap((world) => Object.keys(FLOWS).map((flow) => `${worldName(world)} ${flow}`)).toSorted(),
  );
});
