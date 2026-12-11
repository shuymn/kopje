import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { type InboundActivity, type ReceiveResult, receiveActivity } from "../src/domain/inbox";
import { ACTIVITY_ID_LIMIT } from "../src/platform/identity-bounds";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { LOCAL } from "./inbox-helpers";
import { type SqlRow, observedSql } from "./read-helpers";
import { uriOf, world } from "./remote-suspension-helpers";
import { remoteAccount } from "./status-helpers";

// docs/threat-model.md, RES-3 ("Identities are bounded").

const ORIGIN = "https://remote.example";
const HEAD = `${ORIGIN}/edges/`;
const ENCODER = new TextEncoder();

type Table = "follows" | "blocks";
type Fill = "ascii" | "malformed";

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

function idBytes(bytes: number, fill: Fill, head = HEAD): ArrayBuffer {
  const out = new Uint8Array(new ArrayBuffer(bytes)).fill(fill === "ascii" ? 0x61 : 0x80);
  out.set(ENCODER.encode(head));
  return out.buffer;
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

type Returned = { units: number; utf8: number; href: number };
type Observed = { result: Pick<ReceiveResult, "applied" | "reason">; returned: Returned[] };

function observedReceive(t: T, activity: InboundActivity): Promise<Observed> {
  return runInDurableObject(t.store, (_instance, state) => {
    const returned: Returned[] = [];
    const observed = observedSql(state.storage.sql, (rows: readonly SqlRow[]) => {
      for (const row of rows) {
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
    const result = state.storage.transactionSync(() =>
      receiveActivity.run(
        observed,
        { now: NOW, storeNow: NOW, origin: LOCAL, actorUri: t.rUri, actor: null, actorRevision: null, activity },
        (fn) => state.storage.transactionSync(fn),
      ),
    );
    return { result: { applied: result.applied, reason: result.reason }, returned };
  });
}

const tombstones = (t: T, id: ArrayBuffer) =>
  sql<{ bytes: number; same: number }>(
    t.store,
    "SELECT octet_length(target_uri) AS bytes, CAST(target_uri AS BLOB) = ? AS same FROM inbound_retractions WHERE actor_uri = ?",
    id,
    t.rUri,
  );

const edgeOf = (t: T, table: Table, id: ArrayBuffer, from = t.r, to = t.alice) =>
  sql<{ bytes: number; same: number }>(
    t.store,
    `SELECT octet_length(uri) AS bytes, CAST(uri AS BLOB) = ? AS same FROM ${table} WHERE account_id = ? AND target_account_id = ?`,
    id,
    from,
    to,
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
  it.each(
    PATHS.flatMap(([type, table, outcome]) =>
      (["ascii", "malformed"] as const).map((fill) => [type, table, fill, outcome] as const),
    ),
  )(
    "a %s over a %s row whose %s id fills it: today's outcome, one whole read, at most 11 bytes materialized a stored byte (byte counts, no heap measure in workerd)",
    async (type, table, fill, outcome) => {
      const t = await setup();
      const { bytes, next } = await largestId(t, table);
      expect(next).toContain("SQLITE_TOOBIG");
      const id = idBytes(bytes, fill);
      await sql(t.store, INSERT[table], t.r, t.alice, id);
      const before = await counts(t);

      const observed = await observedReceive(t, { type, id: `${ORIGIN}/new/${type}`, object: t.aliceUri });

      expect(observed.result).toEqual(outcome);
      expect(observed.returned).toHaveLength(1);
      const [read] = observed.returned;
      expect(read!.units).toBe(bytes);
      expect(read!.utf8).toBe(fill === "ascii" ? bytes : 3 * bytes - 2 * HEAD.length);
      expect(2 * read!.units + read!.href).toBeLessThanOrEqual(11 * bytes);
      if (outcome.applied) {
        expect(await tombstones(t, id)).toEqual([{ bytes, same: 1 }]);
        const replaced = `${ORIGIN}/new/${type}`;
        expect(await edgeOf(t, table, idBytes(replaced.length, "ascii", replaced))).toEqual([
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

describe("the reverse Undo of an inbound Block at the row limit (#1947)", () => {
  it("fails an inbound Block whose reverse Undo delivery, 3 bytes a stored id byte, passes the row limit, leaving the Store unchanged", async () => {
    const probe = await setup();
    const { bytes: rowLimit } = await largestId(probe, "blocks");
    const deliveryBytes = async (size: number) => {
      const t = await setup();
      await sql(t.store, INSERT.follows, t.alice, t.r, idBytes(size, "ascii", `${t.aliceUri}#follows/`));
      expect(
        (await observedReceive(t, { type: "Block", id: `${ORIGIN}/new/block`, object: t.aliceUri })).result,
      ).toEqual({
        applied: true,
        reason: "blocked",
      });
      const [row] = await sql<{ bytes: number }>(
        t.store,
        "SELECT octet_length(body) + octet_length(object_uri) AS bytes FROM outbound_activities WHERE json_extract(body, '$.activity.type') = 'Undo'",
      );
      return row!.bytes;
    };
    const small = 5_000;
    const growth = (await deliveryBytes(small + 1_000)) - (await deliveryBytes(small));
    expect(growth).toBe(3 * 1_000);
    const fixed = (await deliveryBytes(small)) - 3 * small;
    const failing = Math.ceil((rowLimit + ACTIVITY_ID_LIMIT - fixed) / 3);
    const passing = Math.floor((rowLimit - ACTIVITY_ID_LIMIT - fixed) / 3);

    expect(await deliveryBytes(passing)).toBeLessThan(rowLimit);

    const t = await setup();
    const local = idBytes(failing, "ascii", `${t.aliceUri}#follows/`);
    await sql(t.store, INSERT.follows, t.alice, t.r, local);
    await sql(
      t.store,
      "INSERT INTO follows (account_id, target_account_id, state, uri) VALUES (?, ?, 'accepted', ?)",
      t.r,
      t.alice,
      `${ORIGIN}/follows/1`,
    );
    const before = await counts(t);
    await expect(observedReceive(t, { type: "Block", id: `${ORIGIN}/new/block`, object: t.aliceUri })).rejects.toThrow(
      "SQLITE_TOOBIG",
    );
    expect(await counts(t)).toEqual(before);
    expect(await edgeOf(t, "follows", local, t.alice, t.r)).toEqual([{ bytes: failing, same: 1 }]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM blocks")).toEqual([{ n: 0 }]);
  }, 600_000);
});
