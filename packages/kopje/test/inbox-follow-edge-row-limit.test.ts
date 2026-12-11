import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { storeSqlView } from "../src/db/sql";
import { type InboundActivity, type ReceiveResult, receiveActivity } from "../src/domain/inbox";
import { ACTIVITY_ID_LIMIT } from "../src/platform/identity-bounds";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { LOCAL } from "./inbox-helpers";
import { type SqlRow, observedSql } from "./read-helpers";
import { uriOf, world } from "./remote-suspension-helpers";
import { remoteAccount } from "./status-helpers";

// docs/threat-model.md, RES-3 ("a stored Follow or Block id").

const ORIGIN = "https://remote.example";
const HEAD = `${ORIGIN}/edges/`;
const USERINFO_HEAD = "https://";
const USERINFO_TAIL = "@remote.example/edge";
const PAIR_HEAD = `${ORIGIN}/follows/a/`;
const PAIR_TAIL = "/third";
const ENCODER = new TextEncoder();

type Table = "follows" | "blocks";
type Fill = "ascii" | "pair" | "malformed";

async function setup() {
  const w = await world();
  const store = w.h.store;
  const r = await remoteAccount(store, "r", "remote.example");
  return { store, r, rUri: await uriOf(store, r), alice: w.alice.id, aliceUri: await uriOf(store, w.alice.id) };
}
type T = Awaited<ReturnType<typeof setup>>;

const INSERT: Record<Table, string> = {
  follows: "INSERT INTO follows (account_id, target_account_id, state, uri) VALUES (?, ?, 'accepted', CAST(? AS TEXT))",
  blocks: "INSERT INTO blocks (account_id, target_account_id, uri) VALUES (?, ?, CAST(? AS TEXT))",
};

function filled(bytes: number, byte: number, head: string, tail = ""): ArrayBuffer {
  const out = new Uint8Array(new ArrayBuffer(bytes)).fill(byte);
  out.set(ENCODER.encode(head));
  out.set(ENCODER.encode(tail), bytes - tail.length);
  return out.buffer;
}

// ascii: a userinfo fills it, so its first ACTIVITY_ID_LIMIT bytes have another origin than the whole.
// pair: its first ACTIVITY_ID_LIMIT bytes are a Misskey pair id (/follows/a/aaa…), the whole is not (/third).
// malformed: stray continuation bytes, each decoded to U+FFFD.
function idBytes(bytes: number, fill: Fill): ArrayBuffer {
  if (fill === "ascii") {
    return filled(bytes, 0x75, USERINFO_HEAD, USERINFO_TAIL);
  }
  return fill === "pair" ? filled(bytes, 0x61, PAIR_HEAD, PAIR_TAIL) : filled(bytes, 0x80, HEAD);
}

function largestId(t: T, table: Table): Promise<{ bytes: number; next: string }> {
  return runInDurableObject(t.store, (_instance, state) => {
    const refusal = (bytes: number): string | null => {
      try {
        state.storage.transactionSync(() => {
          state.storage.sql.exec(INSERT[table], t.r, t.alice, idBytes(bytes, "ascii"));
          throw new Error("rolled back");
        });
      } catch (error) {
        return String(error).includes("rolled back") ? null : String(error);
      }
      return null;
    };
    let fits = ACTIVITY_ID_LIMIT;
    let refused = 64 * 1024 * 1024;
    while (refused - fits > 1) {
      const middle = Math.floor((fits + refused) / 2);
      if (refusal(middle) === null) {
        fits = middle;
      } else {
        refused = middle;
      }
    }
    return { bytes: fits, next: refusal(fits + 1) ?? "" };
  });
}

function receive(t: T, sqlView: SqlStorage, state: DurableObjectState, activity: InboundActivity) {
  return receiveActivity.run(
    sqlView,
    { now: NOW, storeNow: NOW, origin: LOCAL, actorUri: t.rUri, actor: null, actorRevision: null, activity },
    (fn) => state.storage.transactionSync(fn),
  );
}

// Every value over ACTIVITY_ID_LIMIT UTF-16 code units (or bytes, for a BLOB) that a statement returns, and the uri the
// pair seek returns.
type Returned = { units: number; utf8: number; href: number };
type Observed = {
  result: Pick<ReceiveResult, "applied" | "reason">;
  returned: Returned[];
  seeks: string[];
};

function observedReceive(t: T, activity: InboundActivity): Promise<Observed> {
  return runInDurableObject(t.store, (_instance, state) => {
    const returned: Returned[] = [];
    const seeks: string[] = [];
    const observed = observedSql(state.storage.sql, (rows: readonly SqlRow[], query: string) => {
      for (const row of rows) {
        if (query.includes(" AS form,")) {
          const uri = row.uri;
          seeks.push(uri === null ? "null" : uri instanceof ArrayBuffer ? `blob ${uri.byteLength}` : typeof uri);
        }
        for (const value of Object.values(row)) {
          if (typeof value === "string" && value.length > ACTIVITY_ID_LIMIT) {
            returned.push({
              units: value.length,
              utf8: ENCODER.encode(value).length,
              href: new URL(value).href.length,
            });
          } else if (value instanceof ArrayBuffer && value.byteLength > ACTIVITY_ID_LIMIT) {
            returned.push({ units: value.byteLength, utf8: value.byteLength, href: 0 });
          }
        }
      }
    });
    const result = state.storage.transactionSync(() => receive(t, observed, state, activity));
    return { result: { applied: result.applied, reason: result.reason }, returned, seeks };
  });
}

const tombstones = (t: T, id: ArrayBuffer) =>
  sql<{ bytes: number; same: number }>(
    t.store,
    "SELECT octet_length(target_uri) AS bytes, CAST(target_uri AS BLOB) = ? AS same FROM inbound_retractions WHERE actor_uri = ?",
    id,
    t.rUri,
  );

const edgeOf = (t: T, table: Table, id: ArrayBuffer) =>
  sql<{ bytes: number; same: number }>(
    t.store,
    `SELECT octet_length(uri) AS bytes, CAST(uri AS BLOB) = ? AS same FROM ${table} WHERE account_id = ? AND target_account_id = ?`,
    id,
    t.r,
    t.alice,
  );

const counts = (t: T) =>
  sql<{ follows: number; blocks: number; outbound: number; retractions: number }>(
    t.store,
    `SELECT (SELECT count(*) FROM follows) AS follows, (SELECT count(*) FROM blocks) AS blocks,
			(SELECT count(*) FROM outbound_activities) AS outbound, (SELECT count(*) FROM inbound_retractions) AS retractions`,
  );

const PATHS = [
  ["Follow", "follows", { applied: true, reason: "follow-reaccepted" }],
  ["Block", "blocks", { applied: true, reason: "block-updated" }],
  ["Block", "follows", { applied: false, reason: "id-past-bound" }],
] as const;

describe("a stored edge id at the row limit (#1947)", () => {
  it.each([
    ...PATHS.flatMap(([type, table, outcome]) =>
      (["ascii", "malformed"] as const).map((fill) => [type, table, fill, outcome] as const),
    ),
    ["Follow", "follows", "pair", PATHS[0][2]] as const,
  ])(
    "a %s over a %s row whose %s id fills it: today's outcome, and one whole read, the seek returning SQL NULL",
    async (type, table, fill, outcome) => {
      const t = await setup();
      const { bytes, next } = await largestId(t, table);
      expect(next).toContain("SQLITE_TOOBIG");
      const id = idBytes(bytes, fill);
      await sql(t.store, INSERT[table], t.r, t.alice, id);
      const before = await counts(t);

      const observed = await observedReceive(t, { type, id: `${ORIGIN}/new/${type}`, object: t.aliceUri });

      expect(observed.result).toEqual(outcome);
      expect(observed.seeks).toEqual(["null"]);
      const serialized = fill === "malformed" ? HEAD.length + 9 * (bytes - HEAD.length) : bytes;
      const utf8 = fill === "malformed" ? HEAD.length + 3 * (bytes - HEAD.length) : bytes;
      expect(observed.returned).toEqual([{ units: bytes, utf8, href: serialized }]);
      if (outcome.applied) {
        expect(await tombstones(t, id)).toEqual([{ bytes, same: 1 }]);
        const replaced = `${ORIGIN}/new/${type}`;
        expect(await edgeOf(t, table, filled(replaced.length, 0x61, replaced))).toEqual([
          { bytes: replaced.length, same: 1 },
        ]);
      } else {
        expect(await edgeOf(t, table, id)).toEqual([{ bytes, same: 1 }]);
        expect(await counts(t)).toEqual(before);
      }
    },
    600_000,
  );
});

type Attempt = { applied: true; undoRow: number } | { applied: false; error: string; statement: string; undo: boolean };

// Every row of every table but workerd's own (_cf_*), sqlite_sequence included, as each value's type and bytes.
function snapshot(state: DurableObjectState): Record<string, string[]> {
  const tables = state.storage.sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'")
    .toArray()
    .map((row) => row.name)
    .filter((name) => !name.startsWith("_cf_"));
  const rows: Record<string, string[]> = {};
  for (const name of tables) {
    const columns = state.storage.sql
      .exec<{ name: string }>(`SELECT name FROM pragma_table_info('${name}')`)
      .toArray()
      .flatMap((column, at) => [`typeof("${column.name}") AS t${at}`, `hex("${column.name}") AS h${at}`])
      .join(", ");
    rows[name] = state.storage.sql
      .exec(`SELECT ${columns} FROM "${name}"`)
      .toArray()
      .map((row) => Object.values(row).map(String).join(","))
      .toSorted();
  }
  return rows;
}

describe("the reverse Undo of an inbound Block at the row limit (#1947)", () => {
  it("fails at the Undo's delivery insert one byte past the largest local follow id its Undo row admits, rolling back every table, both follows, the notification and the list membership included", async () => {
    const t = await setup();
    const { bytes: rowLimit } = await largestId(t, "blocks");
    const local = (bytes: number) => filled(bytes, 0x61, `${t.aliceUri}#follows/`);
    const block: InboundActivity = { type: "Block", id: `${ORIGIN}/new/block`, object: t.aliceUri };
    await sql(t.store, INSERT.follows, t.r, t.alice, filled(`${ORIGIN}/follows/1`.length, 0x61, `${ORIGIN}/follows/1`));
    await sql(
      t.store,
      "INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'follow', ?)",
      t.alice,
      t.r,
    );
    await sql(t.store, "INSERT INTO lists (id, account_id, title) VALUES ('100000000000000001', ?, 'list')", t.alice);
    await sql(t.store, "INSERT INTO list_accounts (list_id, account_id) VALUES ('100000000000000001', ?)", t.r);
    const result = await runInDurableObject(t.store, (_instance, state) => {
      let statement = "";
      let undo = false;
      const watched = storeSqlView(state.storage.sql, (query, ...params) => {
        statement = query;
        undo = params.some(
          (param) =>
            typeof param === "string" &&
            param.startsWith("{") &&
            (JSON.parse(param) as { activity?: { type?: unknown } }).activity?.type === "Undo",
        );
        return state.storage.sql.exec(query, ...params);
      });
      const attempt = (bytes: number | null): Attempt => {
        let undoRow = 0;
        try {
          state.storage.transactionSync(() => {
            if (bytes !== null) {
              state.storage.sql.exec(INSERT.follows, t.alice, t.r, local(bytes));
            }
            receive(t, watched, state, block);
            undoRow = state.storage.sql
              .exec<{ bytes: number }>(
                `SELECT octet_length(body) + octet_length(object_uri) AS bytes FROM outbound_activities
									WHERE json_extract(body, '$.activity.type') = 'Undo'`,
              )
              .one().bytes;
            throw new Error("rolled back");
          });
        } catch (error) {
          if (!String(error).includes("rolled back")) {
            return { applied: false, error: String(error), statement, undo };
          }
        }
        return { applied: true, undoRow };
      };
      const small = 5_000;
      const growth =
        (attempt(small + 1_000) as { undoRow: number }).undoRow - (attempt(small) as { undoRow: number }).undoRow;
      const fixed = (attempt(small) as { undoRow: number }).undoRow - 3 * small;
      let fits = Math.floor((rowLimit - fixed - ACTIVITY_ID_LIMIT) / 3);
      let fails = Math.ceil((rowLimit - fixed + ACTIVITY_ID_LIMIT) / 3);
      const below = attempt(fits);
      const above = attempt(fails);
      while (fails - fits > 1) {
        const middle = Math.floor((fits + fails) / 2);
        if (attempt(middle).applied) {
          fits = middle;
        } else {
          fails = middle;
        }
      }
      const applied = attempt(fits);
      state.storage.sql.exec(INSERT.follows, t.alice, t.r, local(fits + 1));
      const before = snapshot(state);
      const failed = attempt(null);
      const after = snapshot(state);
      return { growth, below, above, applied, failed, before, same: JSON.stringify(after) === JSON.stringify(before) };
    });
    expect(result.growth).toBe(3 * 1_000);
    expect(result.below.applied).toBe(true);
    expect(result.above.applied).toBe(false);
    expect(result.applied).toMatchObject({ applied: true });
    expect(result.failed).toMatchObject({ applied: false, error: expect.stringContaining("SQLITE_TOOBIG") });
    expect(result.failed).toMatchObject({
      statement: expect.stringContaining("INSERT INTO outbound_activities"),
      undo: true,
    });
    expect(result.before.follows).toHaveLength(2);
    expect(result.before.notifications).toHaveLength(1);
    expect(result.before.list_accounts).toHaveLength(1);
    expect(Object.keys(result.before)).toContain("sqlite_sequence");
    expect(result.same).toBe(true);
  }, 600_000);
});
