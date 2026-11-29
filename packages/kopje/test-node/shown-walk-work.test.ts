import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { ADDED_STATEMENTS, MAIN_PARAMETERS } from "../test/main-runtime/main-allowances.js";
import { statementId } from "../test/plan-audit.js";
import { normalized } from "../test/sql-text.js";
import { countingInstr } from "./instr-counter.js";
import { nodeStorage, rolledBack, transaction, type World, witnessDatabase, witnessWorld } from "./witness-store.js";

// The cursor-rule rewrite's statements (docs/engineering.md "Queries") walk no more domain suffixes than main's: in
// every world of test/main-runtime/witness-world.ts, each flow walks no more than main's flow does, counted by the
// calls of a counting instr() (instr-counter.ts `walks`), which a walk makes at every label it steps and at the host
// it reads from an actor id.
// The worlds and flows run on Node's SQLite (3.54.1) (witness-store.ts); main's side runs the same flow with main's
// literal text in place of each statement the rewrite changed (test/main-runtime/recorded.json, whose provenance
// witness-recording.test.ts checks), bound to the same parameters, or to the leading ones main's statement takes where
// main-allowances.ts says so; a statement main's flows never ran (ADDED_STATEMENTS there) runs on both sides as it is.

type Recorded = { statements: string[]; runs: Record<string, { main: number[]; mine: number[] }> };
const { statements, runs } = JSON.parse(
  readFileSync(new URL("../test/main-runtime/recorded.json", import.meta.url), "utf8"),
) as Recorded;

const { buildWorld, FLOWS, WORLDS, worldName } = await witnessWorld(new URL("../", import.meta.url));

// The number of leading parameters each recorded statement of main's takes where it takes fewer than the rewrite's.
const leading = new Map(
  await Promise.all(statements.map(async (text) => [text, MAIN_PARAMETERS[await statementId(text)]?.count] as const)),
);

// The statements main's flows never ran (main-allowances.ts ADDED_STATEMENTS): each runs as it is on both sides, its
// walks counted on both, and pairs with none of main's.
const added = new Set(
  (await Promise.all(statements.map(async (text) => [text, ADDED_STATEMENTS[await statementId(text)]] as const)))
    .filter(([, allowance]) => allowance !== undefined)
    .map(([text]) => text),
);

// A statement main's code read through its own post-processing: a candidate window (src/domain/windows.ts), whose
// rows the rewrite's code reads in another shape.
const reshaped = (main: string) => main.includes("f(bound) AS");

const columnsOf = (db: DatabaseSync, text: string) =>
  db
    .prepare(text)
    .columns()
    .map((column) => column.name);

// The rows main's statement `main` gives the code in place of `query`, main's run counted: its own; or the rewrite's,
// read uncounted, for a reshaped statement, and for a read with a column added since main's base (an account's
// profile descriptions and settings, migration 0097_profile_descriptions), which main's code never read. The latter
// holds only when main's columns are some of the rewrite's and both read the same rows (the same ids, where they read
// one); any other difference in columns throws.
function mainRows(
  db: DatabaseSync,
  counter: ReturnType<typeof countingInstr>,
  main: string,
  query: string,
  mainParams: SQLInputValue[],
  params: SQLInputValue[],
): Record<string, SQLOutputValue>[] {
  const rows = db.prepare(main).all(...mainParams);
  if (reshaped(main)) {
    return counter.uncounted(() => db.prepare(query).all(...params));
  }
  const mainColumns = columnsOf(db, main);
  const columns = columnsOf(db, query);
  if (mainColumns.length === columns.length && mainColumns.every((column) => columns.includes(column))) {
    return rows;
  }
  const extra = mainColumns.filter((column) => !columns.includes(column));
  if (extra.length > 0) {
    throw new Error(`main's statement reads ${extra.join(", ")}, which the current one does not: ${main}`);
  }
  const current = counter.uncounted(() => db.prepare(query).all(...params));
  const ids = (of: typeof rows) => (mainColumns.includes("id") ? of.map((row) => row.id) : of.length);
  if (JSON.stringify(ids(current)) !== JSON.stringify(ids(rows))) {
    throw new Error(`main's statement reads other rows than the current one with a column added: ${main}`);
  }
  return current;
}

// The Store over `db`, running main's text in place of a statement where `swap` gives one (from its normalized text):
// its walks are counted, and the code reads the rows mainRows gives.
function swapping(
  db: DatabaseSync,
  counter: ReturnType<typeof countingInstr>,
  swap: (text: string) => string | undefined,
) {
  return nodeStorage(db, (query, params) => {
    const main = swap(normalized(query));
    if (main === undefined) {
      return db.prepare(query).all(...params);
    }
    const count = leading.get(main);
    return mainRows(db, counter, main, query, count === undefined ? params : params.slice(0, count), params);
  });
}

// The instr() calls of each flow of `world`, run on main's statements and on the rewrite's, each flow from the world as
// built.
function walks(world: World): Record<string, { main: number; mine: number }> {
  const db = witnessDatabase();
  const counter = countingInstr(db, { walks: true });
  const transact = transaction(db);
  const context = transact(() => buildWorld(nodeStorage(db), world));
  const counted: Record<string, { main: number; mine: number }> = {};
  for (const [flow, { run }] of Object.entries(FLOWS)) {
    const recorded = runs[`${worldName(world)} ${flow}`]!;
    const side = (main: boolean): number => {
      let position = 0;
      let paired = 0;
      const swap = (text: string) => {
        const at = position++;
        expect(text, `${flow}: statement ${at} as recorded`).toBe(statements[recorded.mine[at]!]);
        if (added.has(text)) {
          return undefined;
        }
        const of = paired++;
        return main ? statements[recorded.main[of]!] : undefined;
      };
      counter.reset();
      rolledBack(db, () => run(swapping(db, counter, swap), transact, context));
      expect(position, `${flow}: statements as recorded`).toBe(recorded.mine.length);
      return counter.calls();
    };
    counted[flow] = { main: side(true), mine: side(false) };
  }
  db.close();
  return counted;
}

// Each world's walks on main's statements, over its flows.
const totals = new Map<string, number>();

describe("the walks of each flow beside main's", () => {
  it.each(WORLDS.map((world) => [worldName(world), world] as const))("%s", { timeout: 300_000 }, (name, world) => {
    let total = 0;
    for (const [flow, { main, mine }] of Object.entries(walks(world))) {
      expect(mine, `${name} ${flow}`).toBeLessThanOrEqual(main);
      total += main;
    }
    totals.set(name, total);
  });

  // The meter's positive control: in each shape, suspend blocks make main's flows walk the accounts' domains.
  it("counts the walks suspend blocks add", () => {
    for (const shape of new Set(WORLDS.map((world) => world.shape))) {
      const none = totals.get(`none/${shape}`)!;
      expect(totals.get(`noncovering/${shape}`)!, shape).toBeGreaterThan(none);
      expect(totals.get(`covering/${shape}`)!, shape).toBeGreaterThan(none);
    }
  });
});

describe("main's rows in place of a read with a column added since main's base", () => {
  const world = () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT); INSERT INTO t VALUES (1, 'x', 'p'), (2, 'y', 'q')",
    );
    return { db, counter: countingInstr(db) };
  };
  const current = "SELECT id, a, b FROM t WHERE instr(a, ?) >= 0 ORDER BY id";

  it("gives the current statement's rows, main's counted and the current one's not", () => {
    const { db, counter } = world();
    const rows = mainRows(db, counter, "SELECT id, a FROM t WHERE instr(a, ?) >= 0 ORDER BY id", current, [""], [""]);
    expect(rows).toEqual([
      { id: 1, a: "x", b: "p" },
      { id: 2, a: "y", b: "q" },
    ]);
    expect(counter.calls()).toBe(2);
  });

  it("refuses main's statement with a column the current one lacks, or other rows", () => {
    const { db, counter } = world();
    const rows = (main: string) => () => mainRows(db, counter, main, current, [""], [""]);
    expect(rows("SELECT id, a, 1 AS c FROM t WHERE instr(a, ?) >= 0 ORDER BY id")).toThrow(
      "which the current one does not",
    );
    expect(rows("SELECT id, a FROM t WHERE instr(a, ?) >= 0 AND id = 1")).toThrow("other rows");
    expect(rows("SELECT id, a FROM t WHERE instr(a, ?) >= 0 ORDER BY id DESC")).toThrow("other rows");
    expect(rows("SELECT a FROM t WHERE instr(a, ?) >= 0 AND id = 1")).toThrow("other rows");
  });
});
