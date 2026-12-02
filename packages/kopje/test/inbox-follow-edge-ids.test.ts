import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { followAnswerActivity, recordOutbound } from "../src/domain/activities";
import { type InboundActivity, type ReceiveResult, receiveActivity } from "../src/domain/inbox";
import { SWEEP_BATCH } from "../src/domain/remote-actors";
import { MAX_RETRACTIONS_PER_ACTOR, RETRACTION_TTL_MS } from "../src/domain/retractions";
import { parseActivity } from "../src/federation/inbound";
import { INBOX_BODY_LIMIT } from "../src/platform/body";
import { textLiteral } from "../src/platform/dump-literals";
import { ACTIVITY_ID_LIMIT } from "../src/platform/identity-bounds";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { drainDeliveries } from "./helpers";
import { LOCAL } from "./inbox-helpers";
import { retractionsAtCap } from "./inbox-status-helpers";
import { storeReceive, writtenBy } from "./inbox-store-helpers";
import { type SqlRow, observedSql } from "./read-helpers";
import { uriOf, world } from "./remote-suspension-helpers";
import { remoteAccount } from "./status-helpers";

// #1779: the follow handler and the block handler's two branches keep a stored edge's id in SQL. They compare it with
// the new id by bytes, count it against the retraction cap and copy its retraction from the row, for every stored form
// (NULL, TEXT, malformed TEXT an import stored, a BLOB); the pair seek reads it into the Worker only within
// ACTIVITY_ID_LIMIT raw bytes, and a longer one is read whole once, only to classify it with main's own rules (its
// origin, a Misskey pair id). Every valid stored id keeps main's outcome; a malformed one is counted and recorded as its
// stored bytes (ID-7; engineering.md, "Imported TEXT").

const REMOTE = "https://remote.example";
const OTHER = "https://other.example";
const LATER = NOW + 24 * 60 * 60 * 1000;
const RENEWED = NOW + RETRACTION_TTL_MS;
const ENCODER = new TextEncoder();
const bytesOf = (text: string) => ENCODER.encode(text).length;

type Table = "follows" | "blocks";

// r (on `domain`) and alice (local).
async function setup(domain = "remote.example") {
  const w = await world();
  const store = w.h.store;
  const r = await remoteAccount(store, "r", domain);
  return { store, r, rUri: await uriOf(store, r), alice: w.alice.id, aliceUri: await uriOf(store, w.alice.id) };
}
type T = Awaited<ReturnType<typeof setup>>;

let sequence = 0;
const nextId = (t: T, kind: string) => `${new URL(t.rUri).origin}/${kind}/new-${++sequence}`;

// r's edge to alice in `table`, its uri the SQL expression `uri`.
const edge = (t: T, table: Table, uri: string, state: "accepted" | "pending" = "accepted") =>
  sql(
    t.store,
    table === "follows"
      ? `INSERT INTO follows (account_id, target_account_id, state, uri) VALUES (?, ?, '${state}', ${uri})`
      : `INSERT INTO blocks (account_id, target_account_id, uri) VALUES (?, ?, ${uri})`,
    t.r,
    t.alice,
  );

// alice's follow of r, which an accepted Block ends (unfollowRemote).
const aliceFollows = (t: T) =>
  sql(
    t.store,
    "INSERT INTO follows (account_id, target_account_id, state, uri) VALUES (?, ?, 'accepted', ?)",
    t.alice,
    t.r,
    `${t.aliceUri}#follows/1`,
  );

// r's retraction of the SQL expression `uri`, expiring at `expiresAt`.
const tombstone = (t: T, uri: string, expiresAt = LATER) =>
  sql(
    t.store,
    `INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at) VALUES (?, ${uri}, ?)`,
    t.rUri,
    expiresAt,
  );

// The cap reached: MAX_RETRACTIONS_PER_ACTOR live retractions of r expiring at LATER, `tomb` (an SQL expression) one
// of them.
async function atCap(t: T, tomb?: string): Promise<void> {
  await retractionsAtCap(t, { uri: t.rUri }, MAX_RETRACTIONS_PER_ACTOR - (tomb === undefined ? 0 : 1));
  if (tomb !== undefined) {
    await tombstone(t, tomb);
  }
}

// r's retractions, the fillers left out: each target's bytes (hex, or its size past 20,000 bytes) and expiry.
const retractions = (t: T) =>
  sql<{ target: string; expires_at: number }>(
    t.store,
    `SELECT CASE WHEN length(CAST(target_uri AS BLOB)) <= 20000 THEN hex(target_uri)
			ELSE 'bytes:' || length(CAST(target_uri AS BLOB)) END AS target, expires_at
		FROM inbound_retractions WHERE actor_uri = ? AND instr(CAST(target_uri AS BLOB), CAST('/filler/' AS BLOB)) = 0
		ORDER BY 1`,
    t.rUri,
  );

const hexOf = async (t: T, uri: string) => (await sql<{ hex: string }>(t.store, `SELECT hex(${uri}) AS hex`))[0]!.hex;

const edgeUri = async (t: T, table: Table) =>
  (await sql<{ hex: string | null }>(t.store, `SELECT hex(uri) AS hex FROM ${table} WHERE account_id = ?`, t.r))[0]
    ?.hex;

// What a refused activity must leave as it was.
async function state(t: T) {
  return {
    follows: await sql(t.store, "SELECT id, account_id, target_account_id, state, hex(uri) AS uri FROM follows"),
    blocks: await sql(t.store, "SELECT id, hex(uri) AS uri FROM blocks"),
    outbound: await sql(t.store, "SELECT count(*) AS n FROM outbound_activities"),
    retractions: await retractions(t),
  };
}

// An activity of r's through the Store's receive, observed: its result, the uri column of every pair seek (its UTF-8
// bytes, or null) in order, and how many whole-value seeks ran, with their position among the statements.
type Observed = {
  result: Pick<ReceiveResult, "applied" | "reason">;
  seeks: (number | null)[];
  wholeReads: number;
  seekBeforeWhole: boolean;
};
function observedReceive(t: T, activity: InboundActivity): Promise<Observed> {
  return runInDurableObject(t.store, (_instance, storage) => {
    const seeks: (number | null)[] = [];
    let wholeReads = 0;
    let seekBeforeWhole = true;
    const observed = observedSql(storage.storage.sql, (rows: readonly SqlRow[], query: string) => {
      if (query.includes(" AS form,")) {
        for (const row of rows) {
          seeks.push(typeof row.uri === "string" ? bytesOf(row.uri) : null);
        }
      } else if (query.includes("SELECT CAST(uri AS TEXT) AS uri FROM")) {
        wholeReads++;
        seekBeforeWhole &&= seeks.length > 0;
      }
    });
    const result = receiveActivity.run(
      observed,
      { now: NOW, storeNow: NOW, origin: LOCAL, actorUri: t.rUri, actor: null, actorRevision: null, activity },
      (fn) => storage.storage.transactionSync(fn),
    );
    return {
      result: { applied: result.applied, reason: result.reason },
      seeks,
      wholeReads,
      seekBeforeWhole,
    };
  });
}

const followOf = (t: T, id: string): InboundActivity => ({ type: "Follow", id, object: t.aliceUri });
const blockOf = (t: T, id: string): InboundActivity => ({ type: "Block", id, object: t.aliceUri });

// An id of `bytes` UTF-8 bytes: `head` padded with `pad`.
function padded(head: string, bytes: number, pad = "a", tail = ""): string {
  const id = `${head}${pad.repeat((bytes - bytesOf(head) - bytesOf(tail)) / bytesOf(pad))}${tail}`;
  expect(bytesOf(id)).toBe(bytes);
  return id;
}

// Stored ids, as SQL expressions.
const MALFORMED = `'${REMOTE}/edges/malformed' || CAST(X'80' AS TEXT)`;
const DECODED = textLiteral(`${REMOTE}/edges/malformed\u{FFFD}`);
// Of r's origin, past ACTIVITY_ID_LIMIT bytes, with its malformed byte after byte 4,096.
const LONG_MALFORMED = `${textLiteral(padded(`${REMOTE}/edges/`, ACTIVITY_ID_LIMIT + 100))} || CAST(X'80' AS TEXT)`;
const LONG_DECODED = textLiteral(`${padded(`${REMOTE}/edges/`, ACTIVITY_ID_LIMIT + 100)}\u{FFFD}`);
const VALID = textLiteral(`${REMOTE}/edges/old`);
const LONG = padded(`${REMOTE}/edges/`, ACTIVITY_ID_LIMIT + 1);
const LONG_OTHER = padded(`${OTHER}/edges/`, ACTIVITY_ID_LIMIT + 1);
const LONG_PAIR = padded(`${REMOTE}/follows/a/b?`, ACTIVITY_ID_LIMIT + 1);
// Ids whose classification needs the whole value, past byte 4,096. Two end in a percent-encoded dot segment, `/%2e`,
// split at byte 4,096 after `%2` or after `%`: their first 4,096 bytes look like a pair id, and the whole path is not
// one. The third's host, 0a.example.test, continues past byte 4,096, where its first 4,096 bytes name host 0.
const DOT_SPLIT_AFTER_PCT2 = `${padded(`${REMOTE}/follows/`, ACTIVITY_ID_LIMIT, "p", "/%2")}e`;
const DOT_SPLIT_AFTER_PCT = `${padded(`${REMOTE}/follows/`, ACTIVITY_ID_LIMIT, "p", "/%")}2e`;
const HOST_PAST_BOUND = `https://${"u".repeat(4086)}@0a.example.test/edge`;

describe("a Follow from a follower whose edge has another id (#1779)", () => {
  // T2: a malformed id is recorded as its stored bytes, for an accepted follow and a request.
  it.each([
    ["accepted", "follow-reaccepted"],
    ["pending", "follow-request-updated"],
  ] as const)("records a malformed %s edge id as its stored bytes", async (edgeState, reason) => {
    const t = await setup();
    await edge(t, "follows", MALFORMED, edgeState);
    const stored = await edgeUri(t, "follows");
    expect(stored).toMatch(/80$/);
    const n = nextId(t, "follows");
    expect(await storeReceive(t.store, t.rUri, followOf(t, n))).toMatchObject({ applied: true, reason });
    expect(await edgeUri(t, "follows")).toBe(await hexOf(t, textLiteral(n)));
    expect(await retractions(t)).toEqual([{ target: stored, expires_at: RENEWED }]);
  });

  // T3: compared by bytes, so the U+FFFD spelling of a malformed id is a new generation.
  it("takes the U+FFFD spelling of a malformed edge id for a new generation", async () => {
    const t = await setup();
    await edge(t, "follows", MALFORMED);
    const stored = await edgeUri(t, "follows");
    const n = `${REMOTE}/edges/malformed\u{FFFD}`;
    expect(await storeReceive(t.store, t.rUri, followOf(t, n))).toMatchObject({
      applied: true,
      reason: "follow-reaccepted",
    });
    expect(await retractions(t)).toEqual([{ target: stored, expires_at: RENEWED }]);
  });

  // T4: the pair seek returns a stored id only within ACTIVITY_ID_LIMIT raw bytes, not characters: two-byte characters
  // of exactly 4,096 bytes come back; 4,098 bytes do not, before the whole-value seek runs. Both are recorded, as on
  // main.
  it.each([
    [ACTIVITY_ID_LIMIT, ACTIVITY_ID_LIMIT, 0],
    [ACTIVITY_ID_LIMIT + 2, null, 1],
  ])("reads an id of %i bytes of two-byte characters in the pair seek as %s", async (bytes, seen, whole) => {
    const t = await setup();
    const head = `${REMOTE}/edges/${"a".repeat((bytes - `${REMOTE}/edges/`.length) % 2)}`;
    const old = padded(head, bytes, "é");
    await edge(t, "follows", textLiteral(old));
    const observed = await observedReceive(t, followOf(t, nextId(t, "follows")));
    expect(observed).toEqual({
      result: { applied: true, reason: "follow-reaccepted" },
      seeks: [seen],
      wholeReads: whole,
      seekBeforeWhole: true,
    });
    expect(await retractions(t)).toEqual([{ target: await hexOf(t, textLiteral(old)), expires_at: RENEWED }]);
  });

  // T5: a stored id past the bound keeps main's outcome: read whole once, to classify it, and counted and recorded from
  // the row.
  it("records a long id of r's origin, read whole once", async () => {
    const t = await setup();
    await edge(t, "follows", textLiteral(LONG));
    const observed = await observedReceive(t, followOf(t, nextId(t, "follows")));
    expect(observed).toEqual({
      result: { applied: true, reason: "follow-reaccepted" },
      seeks: [null],
      wholeReads: 1,
      seekBeforeWhole: true,
    });
    expect(await retractions(t)).toEqual([{ target: await hexOf(t, textLiteral(LONG)), expires_at: RENEWED }]);
  });

  it("refuses a long id of r's origin at the cap, writing nothing", async () => {
    const t = await setup();
    await edge(t, "follows", textLiteral(LONG));
    await atCap(t);
    const before = await state(t);
    expect(await storeReceive(t.store, t.rUri, followOf(t, nextId(t, "follows")))).toMatchObject({
      applied: false,
      reason: "retraction-cap",
    });
    expect(await state(t)).toEqual(before);
  });

  it("renews a long id's live tombstone at the cap", async () => {
    const t = await setup();
    await edge(t, "follows", textLiteral(LONG));
    await atCap(t, textLiteral(LONG));
    expect(await storeReceive(t.store, t.rUri, followOf(t, nextId(t, "follows")))).toMatchObject({
      applied: true,
      reason: "follow-reaccepted",
    });
    expect(await retractions(t)).toEqual([{ target: await hexOf(t, textLiteral(LONG)), expires_at: RENEWED }]);
  });

  it.each([
    ["of another origin", LONG_OTHER, "remote.example", false],
    ["shaped as a pair id", LONG_PAIR, "remote.example", false],
    ["a dot segment split after %2", DOT_SPLIT_AFTER_PCT2, "remote.example", true],
    ["a dot segment split after %", DOT_SPLIT_AFTER_PCT, "remote.example", true],
    ["a host past byte 4,096", HOST_PAST_BOUND, "0a.example.test", true],
  ])("a long id, %s, as on main", async (_, old, domain, recorded) => {
    const t = await setup(domain);
    await edge(t, "follows", textLiteral(old));
    expect(await storeReceive(t.store, t.rUri, followOf(t, nextId(t, "follows")))).toMatchObject({
      applied: true,
      reason: "follow-reaccepted",
    });
    expect(await retractions(t)).toEqual(
      recorded ? [{ target: await hexOf(t, textLiteral(old)), expires_at: RENEWED }] : [],
    );
  });

  // T6: the cap, counted on the stored bytes.
  it.each([
    ["(i) a malformed id with an exact-bytes tombstone", MALFORMED, MALFORMED, "follow-reaccepted"],
    ["(ii) a malformed id with a tombstone of its decoded spelling", MALFORMED, DECODED, "retraction-cap"],
    ["(iii) no id", "NULL", undefined, "follow-reaccepted"],
    ["(iv) an id of r's origin", VALID, undefined, "retraction-cap"],
    ["(v) an id of r's origin with a live tombstone", VALID, VALID, "follow-reaccepted"],
    ["(vii) an id of another origin", textLiteral(`${OTHER}/edges/old`), undefined, "follow-reaccepted"],
    ["(viii) a pair id", textLiteral(`${REMOTE}/follows/r/alice`), undefined, "follow-reaccepted"],
    ["(x) a long malformed id with an exact-bytes tombstone", LONG_MALFORMED, LONG_MALFORMED, "follow-reaccepted"],
    [
      "(x) a long malformed id with a tombstone of its decoded spelling",
      LONG_MALFORMED,
      LONG_DECODED,
      "retraction-cap",
    ],
  ])("at the cap, %s", async (_, old, tomb, reason) => {
    const t = await setup();
    await edge(t, "follows", old);
    await atCap(t, tomb);
    const before = await state(t);
    const result = await storeReceive(t.store, t.rUri, followOf(t, nextId(t, "follows")));
    expect(result).toMatchObject({ applied: reason !== "retraction-cap", reason });
    if (reason === "retraction-cap") {
      expect(await state(t)).toEqual(before);
    } else {
      expect(await retractions(t)).toEqual(
        tomb === undefined ? [] : [{ target: await hexOf(t, tomb), expires_at: RENEWED }],
      );
    }
  });

  // (vi): an expired tombstone counts as missing, also when the pre-dispatch sweep leaves it (behind SWEEP_BATCH
  // earlier expired rows).
  it("at the cap, (vi) an id of r's origin with an expired tombstone the sweep left: retraction-cap", async () => {
    const t = await setup();
    await edge(t, "follows", VALID);
    await atCap(t);
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
			INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at) SELECT ?, ? || '/expired/' || i, ? FROM n`,
      SWEEP_BATCH,
      t.rUri,
      t.rUri,
      NOW - 2000,
    );
    await tombstone(t, VALID, NOW - 1000);
    expect(await storeReceive(t.store, t.rUri, followOf(t, nextId(t, "follows")))).toMatchObject({
      applied: false,
      reason: "retraction-cap",
    });
    expect(await sql(t.store, `SELECT expires_at FROM inbound_retractions WHERE target_uri = ${VALID}`)).toEqual([
      { expires_at: NOW - 1000 },
    ]);
  });

  // (ix): a BLOB of the new id's bytes is not the new id.
  it("at the cap, (ix) a BLOB of the new id's bytes: a new generation, not recorded", async () => {
    const t = await setup();
    const n = nextId(t, "follows");
    await edge(t, "follows", `CAST(${textLiteral(n)} AS BLOB)`);
    await atCap(t);
    expect(await storeReceive(t.store, t.rUri, followOf(t, n))).toMatchObject({
      applied: true,
      reason: "follow-reaccepted",
    });
    expect(await retractions(t)).toEqual([]);
    expect(await edgeUri(t, "follows")).toBe(await hexOf(t, textLiteral(n)));
  });
});

describe("a Block from a blocker whose block has another id (#1779)", () => {
  // T7: as the follow, with no pair exemption, and another origin or a BLOB refused.
  it.each([
    ["a malformed id, with room", MALFORMED, false, undefined, "block-updated", MALFORMED],
    ["a malformed id, its exact bytes' tombstone", MALFORMED, true, MALFORMED, "block-updated", MALFORMED],
    ["a malformed id, its decoded spelling's tombstone", MALFORMED, true, DECODED, "retraction-cap", null],
    [
      "a long malformed id, its exact bytes' tombstone",
      LONG_MALFORMED,
      true,
      LONG_MALFORMED,
      "block-updated",
      LONG_MALFORMED,
    ],
    [
      "a long malformed id, its decoded spelling's tombstone",
      LONG_MALFORMED,
      true,
      LONG_DECODED,
      "retraction-cap",
      null,
    ],
    ["no id, at the cap", "NULL", true, undefined, "block-updated", undefined],
    ["an id of r's origin, at the cap", VALID, true, undefined, "retraction-cap", null],
    ["an id of another origin, with room", textLiteral(`${OTHER}/edges/old`), false, undefined, "retraction-cap", null],
    ["a BLOB", `CAST(${VALID} AS BLOB)`, false, undefined, "retraction-cap", null],
    ["a long id of r's origin, with room", textLiteral(LONG), false, undefined, "block-updated", textLiteral(LONG)],
    ["a long id of r's origin, at the cap", textLiteral(LONG), true, undefined, "retraction-cap", null],
    ["a long id of another origin, with room", textLiteral(LONG_OTHER), false, undefined, "retraction-cap", null],
  ])("%s", async (_, old, cap, tomb, reason, recorded) => {
    const t = await setup();
    await edge(t, "blocks", old);
    if (cap) {
      await atCap(t, tomb);
    }
    const before = await state(t);
    const n = nextId(t, "blocks");
    expect(await storeReceive(t.store, t.rUri, blockOf(t, n))).toMatchObject({
      applied: reason !== "retraction-cap",
      reason,
    });
    if (recorded === null) {
      expect(await state(t)).toEqual(before);
      return;
    }
    expect(await edgeUri(t, "blocks")).toBe(await hexOf(t, textLiteral(n)));
    expect(await retractions(t)).toEqual(
      recorded === undefined ? [] : [{ target: await hexOf(t, recorded), expires_at: RENEWED }],
    );
  });

  it("takes the U+FFFD spelling of a malformed block id for a new id", async () => {
    const t = await setup();
    await edge(t, "blocks", MALFORMED);
    const n = `${REMOTE}/edges/malformed\u{FFFD}`;
    expect(await storeReceive(t.store, t.rUri, blockOf(t, n))).toMatchObject({
      applied: true,
      reason: "block-updated",
    });
    expect(await retractions(t)).toEqual([{ target: await hexOf(t, MALFORMED), expires_at: RENEWED }]);
  });

  // A BLOB of the new id's own bytes is not that id, and cannot be recorded: retraction-cap, as on main.
  it("refuses a block stored as a BLOB of the new id's bytes", async () => {
    const t = await setup();
    const n = nextId(t, "blocks");
    await edge(t, "blocks", `CAST(${textLiteral(n)} AS BLOB)`);
    const before = await state(t);
    expect(await storeReceive(t.store, t.rUri, blockOf(t, n))).toMatchObject({
      applied: false,
      reason: "retraction-cap",
    });
    expect(await state(t)).toEqual(before);
  });

  // The existing-block seek reads a long id only as its form, and the id is read whole once, to classify it.
  it("records a long block id of r's origin, read whole once", async () => {
    const t = await setup();
    await edge(t, "blocks", textLiteral(LONG));
    const observed = await observedReceive(t, blockOf(t, nextId(t, "blocks")));
    expect(observed).toEqual({
      result: { applied: true, reason: "block-updated" },
      seeks: [null],
      wholeReads: 1,
      seekBeforeWhole: true,
    });
    expect(await retractions(t)).toEqual([{ target: await hexOf(t, textLiteral(LONG)), expires_at: RENEWED }]);
  });

  it("records an id whose host continues past byte 4,096 as of the sender's origin", async () => {
    const t = await setup("0a.example.test");
    await edge(t, "blocks", textLiteral(HOST_PAST_BOUND));
    expect(await storeReceive(t.store, t.rUri, blockOf(t, nextId(t, "blocks")))).toMatchObject({
      applied: true,
      reason: "block-updated",
    });
    expect(await retractions(t)).toEqual([
      { target: await hexOf(t, textLiteral(HOST_PAST_BOUND)), expires_at: RENEWED },
    ]);
  });
});

describe("a Block that ends the blocker's accepted follow (#1779)", () => {
  // T8: as the follow, with pair ids of any origin exempt, another origin or a BLOB refused, and the Reject naming the
  // id as read.
  it.each([
    ["a malformed id, with room", MALFORMED, false, undefined, "blocked", MALFORMED],
    ["a malformed id, its exact bytes' tombstone", MALFORMED, true, MALFORMED, "blocked", MALFORMED],
    ["a malformed id, its decoded spelling's tombstone", MALFORMED, true, DECODED, "retraction-cap", null],
    [
      "a long malformed id, its exact bytes' tombstone",
      LONG_MALFORMED,
      true,
      LONG_MALFORMED,
      "blocked",
      LONG_MALFORMED,
    ],
    [
      "a long malformed id, its decoded spelling's tombstone",
      LONG_MALFORMED,
      true,
      LONG_DECODED,
      "retraction-cap",
      null,
    ],
    ["no id, at the cap", "NULL", true, undefined, "blocked", undefined],
    ["a pair id, at the cap", textLiteral(`${OTHER}/follows/r/alice`), true, undefined, "blocked", undefined],
    ["an id of another origin", textLiteral(`${OTHER}/edges/old`), false, undefined, "retraction-cap", null],
    ["a BLOB", `CAST(${VALID} AS BLOB)`, false, undefined, "retraction-cap", null],
    ["an id of r's origin, at the cap", VALID, true, undefined, "retraction-cap", null],
    ["a long id of r's origin, at the cap", textLiteral(LONG), true, undefined, "retraction-cap", null],
    ["a long id of another origin, at the cap", textLiteral(LONG_OTHER), true, undefined, "retraction-cap", null],
    [
      "a dot segment split after %2, at the cap",
      textLiteral(DOT_SPLIT_AFTER_PCT2),
      true,
      undefined,
      "retraction-cap",
      null,
    ],
  ])("%s", async (_, old, cap, tomb, reason, recorded) => {
    const t = await setup();
    await edge(t, "follows", old);
    await aliceFollows(t);
    if (cap) {
      await atCap(t, tomb);
    }
    const before = await state(t);
    expect(await storeReceive(t.store, t.rUri, blockOf(t, nextId(t, "blocks")))).toMatchObject({
      applied: reason !== "retraction-cap",
      reason,
    });
    if (recorded === null) {
      expect(await state(t)).toEqual(before);
      return;
    }
    expect(await sql(t.store, "SELECT account_id FROM follows")).toEqual([]);
    expect(await retractions(t)).toEqual(
      recorded === undefined ? [] : [{ target: await hexOf(t, recorded), expires_at: RENEWED }],
    );
  });

  it("records a long id of r's origin read once, names it in the Reject, and withdraws its waiting Accept", async () => {
    const t = await setup();
    await edge(t, "follows", textLiteral(LONG));
    const [row] = await sql<{ id: string }>(
      t.store,
      "SELECT CAST(id AS TEXT) AS id FROM follows WHERE account_id = ?",
      t.r,
    );
    await writtenBy(t.store, (db) =>
      recordOutbound(
        db,
        t.alice,
        followAnswerActivity("Accept", {
          localActorUri: t.aliceUri,
          followerUri: t.rUri,
          followerId: t.r,
          followUri: LONG,
          edgeId: row!.id,
        }),
        NOW,
      ),
    );
    const observed = await observedReceive(t, blockOf(t, nextId(t, "blocks")));
    expect(observed).toEqual({
      result: { applied: true, reason: "blocked" },
      seeks: [null],
      wholeReads: 1,
      seekBeforeWhole: true,
    });
    expect(await retractions(t)).toEqual([{ target: await hexOf(t, textLiteral(LONG)), expires_at: RENEWED }]);
    const sent = await drainDeliveries(
      t.store,
      (row) => JSON.parse(row.body) as { type: string; object: { id?: string } },
      { now: LATER, until: "due", rounds: 100 },
    );
    expect(
      sent.filter((body) => body.type === "Accept" || body.type === "Reject").map((b) => [b.type, b.object.id]),
    ).toEqual([["Reject", LONG]]);
  });

  // The Reject would carry the id: one whose JSON form is past the inbox body bound, which no inbound Follow could
  // have carried (only an import's), is refused before any write. One that a Follow could have carried applies.
  it("refuses an imported id whose JSON form is past the inbox body bound, writing nothing", async () => {
    const t = await setup();
    const huge = `'${REMOTE}/edges/' || replace(hex(zeroblob(200000)), '00', char(1)) || CAST(X'80' AS TEXT)`;
    await edge(t, "follows", huge);
    await aliceFollows(t);
    await atCap(t, huge);
    const before = await state(t);
    expect(await storeReceive(t.store, t.rUri, blockOf(t, nextId(t, "blocks")))).toMatchObject({
      applied: false,
      reason: "id-past-bound",
    });
    expect(await state(t)).toEqual(before);
    expect(before.retractions).toEqual([{ target: "bytes:200030", expires_at: LATER }]);
  });

  it("applies an id an inbound Follow could have carried, its JSON form within the inbox body bound", async () => {
    const t = await setup();
    const big = `'${REMOTE}/edges/' || replace(hex(zeroblob(500000)), '0', 'a')`;
    await edge(t, "follows", big);
    expect(await storeReceive(t.store, t.rUri, blockOf(t, nextId(t, "blocks")))).toMatchObject({
      applied: true,
      reason: "blocked",
    });
    expect(await retractions(t)).toEqual([{ target: "bytes:1000029", expires_at: RENEWED }]);
  });

  // The size check's boundary: an ASCII id whose JSON form is exactly INBOX_BODY_LIMIT bytes applies; one byte more is
  // refused with nothing written.
  it.each([
    [INBOX_BODY_LIMIT, "blocked"],
    [INBOX_BODY_LIMIT + 1, "id-past-bound"],
  ])("an id whose JSON form is %i bytes: %s", async (jsonBytes, reason) => {
    const t = await setup();
    const head = `${REMOTE}/edges/`;
    const uri = `'${head}' || substr(replace(hex(zeroblob(600000)), '0', 'a'), 1, ${jsonBytes - 2 - head.length})`;
    expect(await sql(t.store, `SELECT length(CAST(${uri} AS BLOB)) + 2 AS n`)).toEqual([{ n: jsonBytes }]);
    await edge(t, "follows", uri);
    await aliceFollows(t);
    const before = await state(t);
    expect(await storeReceive(t.store, t.rUri, blockOf(t, nextId(t, "blocks")))).toMatchObject({
      applied: reason === "blocked",
      reason,
    });
    if (reason === "blocked") {
      expect(await retractions(t)).toEqual([{ target: `bytes:${jsonBytes - 2}`, expires_at: RENEWED }]);
    } else {
      expect(await state(t)).toEqual(before);
    }
  });
});

// T9: the generation fence of a long id: F renewed under N is recorded, so neither a typed nor an untyped Undo of F
// reaches N. The same as main.
describe("the generation fence of a long stored Follow id (#1779)", () => {
  const undo = async (t: T, id: string, typed: boolean): Promise<ReceiveResult> => {
    const body = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `${t.rUri}#undo-${++sequence}`,
      type: "Undo",
      actor: t.rUri,
      object: typed ? { id, type: "Follow", actor: t.rUri, object: t.aliceUri } : id,
    };
    const read = await parseActivity(ENCODER.encode(JSON.stringify(body)));
    if (!read.ok) {
      throw new Error(`refused at the inbox: ${read.reason}`);
    }
    return storeReceive(t.store, t.rUri, read.activity as InboundActivity);
  };

  it.each([
    ["a long id, with room", LONG, "remote.example", false],
    ["a long id, its live tombstone at the cap", LONG, "remote.example", true],
    ["a host past byte 4,096, with room", HOST_PAST_BOUND, "0a.example.test", false],
  ])("%s", async (_, f, domain, cap) => {
    for (const typed of [true, false]) {
      const t = await setup(domain);
      await edge(t, "follows", textLiteral(f));
      if (cap) {
        await atCap(t, textLiteral(f));
      }
      const n = nextId(t, "follows");
      expect(await storeReceive(t.store, t.rUri, followOf(t, n))).toMatchObject({
        applied: true,
        reason: "follow-reaccepted",
      });
      expect(await retractions(t)).toEqual([{ target: await hexOf(t, textLiteral(f)), expires_at: RENEWED }]);
      expect(await undo(t, f, typed)).toMatchObject({ applied: false, reason: "retracted" });
      expect(await sql(t.store, "SELECT uri FROM follows WHERE account_id = ?", t.r)).toEqual([{ uri: n }]);
    }
  });
});
