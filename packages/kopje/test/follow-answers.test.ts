import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type DeliveryOutcome,
  FOLLOW_ANSWER_CHUNKS,
  FOLLOW_ANSWER_CHUNKS_SQL,
  FOLLOW_ANSWER_CLASSES_SQL,
  FOLLOW_ANSWER_INTENTS,
  FOLLOW_ANSWER_INTENTS_SQL,
  FOLLOW_ANSWER_ROWS,
  FOLLOW_ANSWER_ROWS_SQL,
  followAnswersOf,
  LEASE_MS,
  MAX_ATTEMPTS,
} from "../src/domain/deliveries";
import { type InboundActivity, UNDONE_ANSWER_SIGNERS_SQL } from "../src/domain/inbox";
import { readOperation } from "../src/domain/operation";
import { MAX_RETRACTIONS_PER_ACTOR } from "../src/domain/retractions";
import { deliveryRound } from "../src/jobs/deliver";
import { ACTIVITY_ID_LIMIT } from "../src/platform/identity-bounds";
import type { StoreStub } from "../src/platform/store-client";
import { sha256Hex as tokenHash } from "../src/security/tokens";
import { bearer, json, settle, sql, userToken } from "./api-helpers";
import { NOW } from "./app-helpers";
import { LEGACY, signAsLegacy } from "./federation-helpers";
import { BUILD, claimAndSettle, runStoreJobs, deferred, drainDeliveries } from "./helpers";
import { mastodonActor } from "./inbox-helpers";
import { ALICE, ALICE_URI, AS, DAVE_URI, localStatus, nextId, setup as inboxSetup } from "./inbox-status-helpers";
import { storeReceive } from "./inbox-store-helpers";
import { deliveryDeps, gatedHost, quoting } from "./quote-helpers";
import { plannedRun, rowsRead, scansOf, staleStatistics } from "./read-helpers";
import { act, receive, toFollows, unsuspend, uriOf, world } from "./remote-suspension-helpers";
import { post, remoteAccount, remoteFollows } from "./status-helpers";

// Stale follow answers (cancelFollowAnswers in deliveries.ts; NET-2, RES-4, RES-5, RES-6, ID-7). Kopje's own send
// sequence is the oracle: a peer's application of what it receives is not observable.

const REMOTE = "https://remote.example";
const LATER = NOW + 24 * 60 * 60 * 1000;

afterEach(() => {
  vi.restoreAllMocks();
});

const OK: DeliveryOutcome = { kind: "delivered", status: 202 };
const FAIL: DeliveryOutcome = { kind: "failed", status: 503, error: "HTTP 503", permanent: false };
const FORBIDDEN: DeliveryOutcome = { kind: "failed", status: 403, error: "HTTP 403", permanent: true };
const missing = (status: number): DeliveryOutcome => ({
  kind: "failed",
  status,
  error: `HTTP ${status}`,
  permanent: true,
});

const STALE_EVENT = "kopje.delivery.stale_follow_answer";

type T = Awaited<ReturnType<typeof setup>>;

async function setup(options: { locked?: boolean } = {}) {
  const w = await world();
  const r = await remoteAccount(w.h.store, "r");
  const s = await remoteAccount(w.h.store, "s");
  await remoteFollows(w.h.store, s, w.alice.id);
  if (options.locked === true) {
    await sql(w.h.store, "UPDATE accounts SET locked = 1 WHERE id = ?", w.alice.id);
  }
  return { w, store: w.h.store, r, rUri: await uriOf(w.h.store, r), aliceUri: await uriOf(w.h.store, w.alice.id) };
}

let sequence = 0;
const followId = () => `${REMOTE}/follows/${++sequence}`;

async function followFrom(t: T, id = followId()) {
  return { id, result: await receive(t.store, t.rUri, { id, type: "Follow", object: t.aliceUri }) };
}

async function undoFrom(t: T, id: string) {
  return receive(t.store, t.rUri, { type: "Undo", object: { id, type: "Follow", actor: t.rUri, object: t.aliceUri } });
}

async function api(t: T, path: string) {
  const response = await t.w.h.request(path, bearer(t.w.alice.token, json({})));
  expect(response.status, path).toBe(200);
}

let lease = 0;

async function claimOnce(t: T, outcome: DeliveryOutcome | null, now = NOW): Promise<string[]> {
  const { sent } = await claimAndSettle(t.store, { now, leaseToken: `once-${++lease}`, outcome });
  return sent.map(({ body }) => (JSON.parse(body) as { type: string }).type);
}

// A claim took alice's lane head to remote.example and it failed, so every row behind it waits queued.
async function outage(t: T): Promise<void> {
  await post(t.w.h, t.w.alice, { status: "head" });
  expect(await claimOnce(t, FAIL)).toEqual(["Create"]);
}

type LaneRow = { id: string; type: string; object: string | null; state: string; exposed: number; superseded: number };

async function lane(t: T): Promise<LaneRow[]> {
  return sql<LaneRow>(
    t.store,
    `SELECT CAST(d.id AS TEXT) AS id, json_extract(o.body, '$.activity.type') AS type,
			coalesce(json_extract(o.body, '$.activity.object.id'), json_extract(o.body, '$.activity.object')) AS object,
			d.state, d.exposed, o.superseded
		FROM deliveries d JOIN outbound_activities o ON o.id = d.activity_id
		WHERE d.account_id = ? AND d.lane = ? ORDER BY d.id`,
    t.w.alice.id,
    REMOTE,
  );
}

function drain(t: T): Promise<[string, string | null][]> {
  return drainDeliveries(
    t.store,
    (row): [string, string | null] => {
      const body = JSON.parse(row.body) as { type: string; object: unknown };
      const object = typeof body.object === "string" ? body.object : (body.object as { id?: string }).id;
      return [body.type, object ?? null];
    },
    { now: LATER, until: "due", rounds: 1_000 },
  );
}

const answers = (sent: [string, string | null][]) => sent.filter(([type]) => type === "Accept" || type === "Reject");

async function snapshot(store: StoreStub) {
  const tables = [
    "accounts",
    "follows",
    "notifications",
    "outbound_activities",
    "outbound_targets",
    "deliveries",
    "inbound_retractions",
  ];
  return Promise.all(
    tables.map(async (table) =>
      (await sql(store, `SELECT * FROM ${table}`)).map((row) => JSON.stringify(row)).toSorted(),
    ),
  );
}

describe("each renewal path sends only its own answer and the Rejects of earlier generations", () => {
  it("block, unblock, re-follow: the old Accept goes, the withdrawing Reject and the new Accept are sent", async () => {
    const t = await setup();
    await outage(t);
    const first = await followFrom(t);
    await api(t, `/api/v1/accounts/${t.r}/block`);
    await api(t, `/api/v1/accounts/${t.r}/unblock`);
    expect((await lane(t)).map((row) => [row.type, row.object, row.state])).toEqual([
      ["Create", expect.any(String), "pending"],
      ["Accept", first.id, "queued"],
      ["Reject", first.id, "queued"],
      ["Block", t.rUri, "queued"],
      ["Undo", expect.any(String), "queued"],
    ]);
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ applied: true, reason: "followed" });
    const sent = await drain(t);
    expect(answers(sent)).toEqual([
      ["Reject", first.id],
      ["Accept", second.id],
    ]);
    expect(sent.map(([type]) => type)).toEqual(["Create", "Reject", "Block", "Undo", "Accept"]);
  });

  it.each([
    ["completed", true],
    ["interrupted before its follows", false],
  ])("remote suspension (%s), unsuspension, re-follow", async (_, completed) => {
    const t = await setup();
    await outage(t);
    const first = await followFrom(t);
    expect(await act(t.w, t.r, { type: "suspend" })).toMatchObject({ status: 200 });
    if (completed) {
      await settle(t.store);
    } else {
      await toFollows(t.store);
    }
    expect(await unsuspend(t.w, t.r)).toMatchObject({ status: 200 });
    await settle(t.store);
    const stale = (await lane(t)).filter((row) => row.type === "Accept" || row.type === "Reject");
    expect(stale.map((row) => [row.type, row.exposed])).toEqual(
      completed
        ? [
            ["Accept", 0],
            ["Reject", 0],
          ]
        : [["Accept", 0]],
    );
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ applied: true });
    expect(answers(await drain(t))).toEqual([...(completed ? [["Reject", first.id]] : []), ["Accept", second.id]]);
  });

  it("locked, authorized, then renewed: only the renewal’s Accept", async () => {
    const t = await setup({ locked: true });
    await outage(t);
    const first = await followFrom(t);
    expect(first.result).toMatchObject({ reason: "follow-requested" });
    await api(t, `/api/v1/follow_requests/${t.r}/authorize`);
    // The renewal keeps the follow's time, as Mastodon keeps the Follow it already has.
    await sql(t.store, "UPDATE follows SET created_at = '2026-01-01T00:00:00.000Z' WHERE account_id = ?", t.r);
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ reason: "follow-reaccepted" });
    expect(await sql(t.store, "SELECT created_at FROM follows WHERE account_id = ?", t.r)).toEqual([
      { created_at: "2026-01-01T00:00:00.000Z" },
    ]);
    expect(answers(await drain(t))).toEqual([["Accept", second.id]]);
  });

  it("locked, rejected, then asked again: the Reject is sent, and the new request waits for the owner", async () => {
    const t = await setup({ locked: true });
    await outage(t);
    const first = await followFrom(t);
    await api(t, `/api/v1/follow_requests/${t.r}/reject`);
    expect((await lane(t)).map((row) => [row.type, row.object])).toEqual([
      ["Create", expect.any(String)],
      ["Reject", first.id],
    ]);
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ reason: "follow-requested" });
    expect(answers(await drain(t))).toEqual([["Reject", first.id]]);
    expect(await sql(t.store, "SELECT state, uri FROM follows WHERE account_id = ?", t.r)).toEqual([
      { state: "pending", uri: second.id },
    ]);
    await api(t, `/api/v1/follow_requests/${t.r}/authorize`);
    expect(answers(await drain(t))).toEqual([["Accept", second.id]]);
  });

  it("an unlock acceptance not yet claimed is cancelled by Undo then Follow, which is accepted at once", async () => {
    const t = await setup({ locked: true });
    await outage(t);
    const first = await followFrom(t);
    expect(first.result).toMatchObject({ applied: true });
    const unlocked = await t.w.h.request(
      "/api/v1/accounts/update_credentials",
      bearer(t.w.alice.token, { ...json({ locked: false }), method: "PATCH" }),
    );
    expect(unlocked.status).toBe(200);
    await runStoreJobs(t.store, BUILD, { now: NOW });
    expect((await lane(t)).map((row) => [row.type, row.object])).toContainEqual(["Accept", first.id]);
    expect(await undoFrom(t, first.id)).toMatchObject({ applied: true });
    const second = await followFrom(t);
    expect(answers(await drain(t))).toEqual([["Accept", second.id]]);
  });

  it("Undo Follow, then Follow: only the new Accept", async () => {
    const t = await setup();
    await outage(t);
    const first = await followFrom(t);
    expect(await undoFrom(t, first.id)).toMatchObject({ applied: true });
    const second = await followFrom(t);
    expect(answers(await drain(t))).toEqual([["Accept", second.id]]);
  });

  it("a pending request renewed: the earlier generation’s Accept goes, and the request keeps waiting", async () => {
    const t = await setup();
    await outage(t);
    const first = await followFrom(t);
    const pending = followId();
    await sql(
      t.store,
      "UPDATE follows SET state = 'pending', uri = ? WHERE account_id = ? AND target_account_id = ?",
      pending,
      t.r,
      t.w.alice.id,
    );
    expect((await lane(t)).map((row) => [row.type, row.object])).toContainEqual(["Accept", first.id]);
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ reason: "follow-request-updated" });
    expect(answers(await drain(t))).toEqual([]);
    expect(await sql(t.store, "SELECT state, uri FROM follows WHERE account_id = ?", t.r)).toEqual([
      { state: "pending", uri: second.id },
    ]);
  });
});

// Mastodon's FollowService sends no new Follow while the follower follows or has requested, so one arriving then
// was sent before g; Mastodon delivers its own Reject of g as an independent job (remove_from_followers_service.rb).
describe("a Follow keeps the Reject of a generation Kopje no longer holds", () => {
  const blockId = () => `${REMOTE}/blocks/${++sequence}`;
  const ENDINGS: [string, (t: T) => Promise<{ g: string; others: string[] }>][] = [
    [
      "a removal from the followers",
      async (t) => {
        const g = await accepted(t);
        await api(t, `/api/v1/accounts/${t.r}/remove_from_followers`);
        return { g, others: [] };
      },
    ],
    [
      "a local block, then an unblock",
      async (t) => {
        const g = await accepted(t);
        await api(t, `/api/v1/accounts/${t.r}/block`);
        await api(t, `/api/v1/accounts/${t.r}/unblock`);
        return { g, others: ["Block", "Undo"] };
      },
    ],
    [
      "the owner's refusal of a request, then an unlock",
      async (t) => {
        await sql(t.store, "UPDATE accounts SET locked = 1 WHERE id = ?", t.w.alice.id);
        await outage(t);
        const { id: g } = await followFrom(t);
        await api(t, `/api/v1/follow_requests/${t.r}/reject`);
        await sql(t.store, "UPDATE accounts SET locked = 0 WHERE id = ?", t.w.alice.id);
        return { g, others: [] };
      },
    ],
    [
      "an inbound Block by the follower, then its Undo",
      async (t) => {
        const g = await accepted(t);
        const id = blockId();
        expect(await receive(t.store, t.rUri, { id, type: "Block", object: t.aliceUri })).toMatchObject({
          reason: "blocked",
        });
        expect(
          await receive(t.store, t.rUri, {
            type: "Undo",
            object: { id, type: "Block", actor: t.rUri, object: t.aliceUri },
          }),
        ).toMatchObject({ applied: true });
        return { g, others: [] };
      },
    ],
  ];

  async function accepted(t: T): Promise<string> {
    const { id } = await followFrom(t);
    expect(await claimOnce(t, OK)).toEqual(["Accept"]);
    await outage(t);
    return id;
  }

  it.each(ENDINGS)("%s: the older h's Follow keeps the Reject of g, and both answers are sent", async (_, end) => {
    const t = await setup();
    const { g, others } = await end(t);
    expect((await lane(t)).filter((row) => row.type === "Reject").map((row) => [row.object, row.state])).toEqual([
      [g, "queued"],
    ]);
    const h = await followFrom(t);
    expect(h.result).toMatchObject({ applied: true, reason: "followed" });
    const sent = await drain(t);
    expect(answers(sent)).toEqual([
      ["Reject", g],
      ["Accept", h.id],
    ]);
    expect(sent.map(([type]) => type)).toEqual(["Create", "Reject", ...others, "Accept"]);
    expect(await undoFrom(t, h.id)).toMatchObject({ applied: true, reason: "undone" });
    expect(await sql(t.store, "SELECT 1 FROM follows WHERE account_id = ?", t.r)).toEqual([]);
    expect(await drain(t)).toEqual([]);
  });

  // The inbox ignores such a Follow, so the accepted follow's id is rewritten to it, as an earlier release stored.
  it("keeps the Reject of a g whose id is longer than 4,096 bytes", async () => {
    const t = await setup();
    await accepted(t);
    const g = `${REMOTE}/follows/${"a".repeat(4_100)}`;
    expect(new TextEncoder().encode(g).length).toBeGreaterThan(ACTIVITY_ID_LIMIT);
    await sql(t.store, "UPDATE follows SET uri = ? WHERE account_id = ?", g, t.r);
    await api(t, `/api/v1/accounts/${t.r}/remove_from_followers`);
    const h = await followFrom(t);
    expect(h.result).toMatchObject({ applied: true, reason: "followed" });
    expect(answers(await drain(t))).toEqual([
      ["Reject", g],
      ["Accept", h.id],
    ]);
  });

  it("h's Undo arriving before any delivery cancels h's Accept and leaves the Reject of g", async () => {
    const t = await setup();
    const g = await accepted(t);
    await api(t, `/api/v1/accounts/${t.r}/remove_from_followers`);
    const h = await followFrom(t);
    expect(await undoFrom(t, h.id)).toMatchObject({ applied: true, reason: "undone" });
    expect(answers(await drain(t))).toEqual([["Reject", g]]);
    expect(await sql(t.store, "SELECT 1 FROM follows WHERE account_id = ?", t.r)).toEqual([]);
  });

  // Else the Reject could reach the newer request k through Mastodon's pair fallback (reject.rb).
  it("an Undo of g before a newer Follow k cancels the Reject of g; only k's Accept is sent", async () => {
    const t = await setup();
    const g = await accepted(t);
    await api(t, `/api/v1/accounts/${t.r}/remove_from_followers`);
    expect(await undoFrom(t, g)).toMatchObject({ applied: false, reason: "retracted" });
    const k = await followFrom(t);
    expect(answers(await drain(t))).toEqual([["Accept", k.id]]);
  });

  // Misskey undoes with the pair-shaped id, which names every generation of the pair.
  it("a pair-shaped Undo cancels the pair's Reject of g, whatever id g has", async () => {
    const t = await setup();
    await accepted(t);
    await api(t, `/api/v1/accounts/${t.r}/remove_from_followers`);
    expect(await undoFrom(t, `${REMOTE}/follows/r/alice`)).toMatchObject({ applied: true });
    const k = await followFrom(t);
    expect(answers(await drain(t))).toEqual([["Accept", k.id]]);
  });

  // Mastodon's Undo#handle_reference undoes a Follow named by its id alone, or embedded without a type.
  const untyped: [string, (t: T, g: string) => Record<string, unknown>][] = [
    ["embedded without a type", (t, g) => ({ id: g, type: null, actor: t.rUri, object: t.aliceUri })],
    ["named by its id alone", (_, g) => ({ id: g, type: null, actor: null, object: null })],
  ];
  it.each(
    untyped.flatMap(([shape, undo]) => [
      [shape, "recorded", undo, { applied: false, reason: "retracted" }] as const,
      [shape, "expired", undo, { applied: true, reason: "retraction-recorded" }] as const,
    ]),
  )("an Undo of g %s (its retraction %s), before a newer Follow k, cancels the Reject of g", async (...args) => {
    const [, retraction, undo, result] = args;
    const t = await setup();
    const g = await accepted(t);
    await api(t, `/api/v1/accounts/${t.r}/remove_from_followers`);
    if (retraction === "expired") {
      await sql(t.store, "DELETE FROM inbound_retractions WHERE target_uri = ?", g);
    }
    expect(await receive(t.store, t.rUri, { type: "Undo", object: undo(t, g) })).toMatchObject(result);
    const k = await followFrom(t);
    expect(answers(await drain(t))).toEqual([["Accept", k.id]]);
  });

  it("an Undo of g after a newer Follow k, before any delivery, cancels the Reject of g", async () => {
    const t = await setup();
    const g = await accepted(t);
    await api(t, `/api/v1/accounts/${t.r}/remove_from_followers`);
    const k = await followFrom(t);
    expect(await undoFrom(t, g)).toMatchObject({ applied: false, reason: "retracted" });
    expect(answers(await drain(t))).toEqual([["Accept", k.id]]);
  });

  // The accepted risk (docs/threat-model.md): k overtaking the Undo of g cannot be told from an older Follow.
  it("a newer Follow k and the Reject of g sent before the Undo of g arrives: Kopje keeps k", async () => {
    const t = await setup();
    const g = await accepted(t);
    await api(t, `/api/v1/accounts/${t.r}/remove_from_followers`);
    const k = await followFrom(t);
    expect(answers(await drain(t))).toEqual([
      ["Reject", g],
      ["Accept", k.id],
    ]);
    expect(await undoFrom(t, g)).toMatchObject({ applied: false, reason: "retracted" });
    expect(await drain(t)).toEqual([]);
    expect(await sql(t.store, "SELECT state, uri FROM follows WHERE account_id = ?", t.r)).toEqual([
      { state: "accepted", uri: k.id },
    ]);
  });

  // DATA-6: an imported id ending in the byte FF decodes as one ending in U+FFFD, but names another Follow.
  it("compares the Reject's Follow id byte for byte", async () => {
    const t = await setup();
    await outage(t);
    const prefix = `${REMOTE}/follows/`;
    await sql(
      t.store,
      `INSERT INTO outbound_activities (id, account_id, body, object_uri, created_at, follow_pair)
			VALUES (77, ?1, '{"activity":{"type":"Reject"},"audience":{"followers":false,"accounts":[]}}',
				CAST(CAST(?2 AS BLOB) || X'FF' AS TEXT), 0, ?3)`,
      t.w.alice.id,
      prefix,
      t.r,
    );
    expect(
      await sql(
        t.store,
        "SELECT object_uri FROM outbound_activities WHERE id = 77 AND object_uri = ?",
        `${prefix}\uFFFD`,
      ),
    ).toEqual([]);
    const k = await followFrom(t, `${prefix}\uFFFD`);
    expect(k.result).toMatchObject({ applied: true, reason: "followed" });
    expect(await sql(t.store, "SELECT superseded FROM outbound_activities WHERE id = 77")).toEqual([{ superseded: 0 }]);
  });

  it.each([
    ["a Misskey pair id", `${REMOTE}/follows/r/alice`],
    ["no Follow id", null],
  ])("cancels a Reject naming %s", async (_, uri) => {
    const t = await setup();
    await accepted(t);
    await sql(t.store, "UPDATE follows SET uri = ? WHERE account_id = ?", uri, t.r);
    await api(t, `/api/v1/accounts/${t.r}/remove_from_followers`);
    expect(
      await sql(
        t.store,
        "SELECT object_uri FROM outbound_activities WHERE json_extract(body, '$.activity.type') = 'Reject'",
      ),
    ).toEqual([{ object_uri: uri }]);
    const next = await followFrom(t);
    expect(next.result).toMatchObject({ applied: true, reason: "followed" });
    expect(answers(await drain(t))).toEqual([["Accept", next.id]]);
  });
});

describe("lanes after a cancellation", () => {
  it("deletes queued rows on both sides of a surviving row behind a surviving head; no promotion", async () => {
    const t = await setup();
    await outage(t);
    const first = await followFrom(t);
    await post(t.w.h, t.w.alice, { status: "between" });
    await api(t, `/api/v1/accounts/${t.r}/block`);
    await api(t, `/api/v1/accounts/${t.r}/unblock`);
    expect((await lane(t)).map((row) => [row.type, row.object === first.id, row.state])).toEqual([
      ["Create", false, "pending"],
      ["Accept", true, "queued"],
      ["Create", false, "queued"],
      ["Reject", true, "queued"],
      ["Block", false, "queued"],
      ["Undo", false, "queued"],
    ]);
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ applied: true });
    const after = await lane(t);
    expect(after.map((row) => [row.type, row.state, row.exposed])).toEqual([
      ["Create", "pending", 1],
      ["Create", "queued", 0],
      ["Reject", "queued", 0],
      ["Block", "queued", 0],
      ["Undo", "queued", 0],
      ["Accept", "queued", 0],
    ]);
    expect(answers(await drain(t))).toEqual([
      ["Reject", first.id],
      ["Accept", second.id],
    ]);
  });

  it("deletes a pending head never claimed and promotes the oldest row behind it; new work is admitted queued", async () => {
    const t = await setup();
    const first = await followFrom(t);
    await post(t.w.h, t.w.alice, { status: "behind" });
    expect((await lane(t)).map((row) => [row.type, row.object, row.state])).toEqual([
      ["Accept", first.id, "pending"],
      ["Create", expect.any(String), "queued"],
    ]);
    const second = await followFrom(t);
    expect((await lane(t)).map((row) => [row.type, row.object, row.state])).toEqual([
      ["Create", expect.any(String), "pending"],
      ["Accept", second.id, "queued"],
    ]);
    expect(await claimOnce(t, OK)).toEqual(["Create"]);
    expect(await claimOnce(t, OK)).toEqual(["Accept"]);
    expect(await lane(t)).toEqual([]);
  });

  it("removes an answer still in an unexpanded chunk; later expansion sends nothing older for the pair", async () => {
    const t = await setup();
    await wideFollow(t);
    const chunked = await sql<{ type: string }>(
      t.store,
      `SELECT json_extract(o.body, '$.activity.type') AS type FROM outbound_targets c
			JOIN outbound_activities o ON o.id = c.activity_id ORDER BY c.id`,
    );
    expect(chunked).toEqual([{ type: "Accept" }]);
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ applied: true });
    const sent = await drain(t);
    expect(answers(sent)).toEqual([["Accept", second.id]]);
    expect(await sql(t.store, "SELECT * FROM outbound_targets")).toEqual([]);
    expect(await sql(t.store, "SELECT * FROM outbound_activities")).toEqual([]);
    expect(sent.filter(([type]) => type === "Create")).toHaveLength(200);
  });
});

async function manyFollowers(t: T, count: number): Promise<void> {
  await sql(
    t.store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
		INSERT INTO accounts (id, uri, username, domain, inbox_url, shared_inbox_url)
		SELECT printf('%018d', 900000000000000000 + i), 'https://d' || printf('%03d', i) || '.example/u', 'u',
			'd' || printf('%03d', i) || '.example', 'https://d' || printf('%03d', i) || '.example/u/inbox',
			'https://d' || printf('%03d', i) || '.example/inbox'
		FROM n`,
    count,
  );
  await sql(
    t.store,
    `INSERT INTO follows (account_id, target_account_id, state)
		SELECT id, ?, 'accepted' FROM accounts WHERE domain GLOB 'd[0-9][0-9][0-9].example'`,
    t.w.alice.id,
  );
}

// The Create's second chunk uses up the Accept's expansion budget, so the Accept waits unexpanded.
async function wideFollow(t: T) {
  await manyFollowers(t, 199);
  await post(t.w.h, t.w.alice, { status: "wide" });
  return followFrom(t);
}

describe("a renewal cancels every answer of the pair that is not leased, claimed before or not", () => {
  it.each<[string, (t: T) => Promise<void>]>([
    ["failed and pending", async (t) => void (await claimOnce(t, FAIL))],
    ["given up after a claim", async (t) => void (await claimOnce(t, FORBIDDEN))],
    [
      "retried by the operator",
      async (t) => {
        await claimOnce(t, FORBIDDEN);
        const [row] = await sql<{ id: string }>(t.store, "SELECT CAST(id AS TEXT) AS id FROM deliveries");
        expect(await t.store.retryDeliveries(BUILD, { ids: [row!.id], now: NOW })).toMatchObject({ retried: 1 });
      },
    ],
    [
      "moved to the personal inbox after the shared one answered 404",
      async (t) => {
        await claimOnce(t, missing(404));
        expect(await sql(t.store, "SELECT inbox_url, state FROM deliveries")).toEqual([
          { inbox_url: `${t.rUri}/inbox`, state: "pending" },
        ]);
      },
    ],
  ])("%s", async (_, expose) => {
    const t = await setup();
    const first = await followFrom(t);
    await expose(t);
    const [old] = await lane(t);
    expect([old!.type, old!.object, old!.exposed, old!.superseded]).toEqual(["Accept", first.id, 1, 0]);
    const warn = vi.spyOn(console, "warn");
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ applied: true, reason: "follow-reaccepted" });
    expect((await lane(t)).map((row) => [row.object, row.exposed, row.superseded])).toEqual([[second.id, 0, 0]]);
    expect(await sql(t.store, "SELECT 1 FROM deliveries WHERE id = ?", old!.id)).toEqual([]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM outbound_activities WHERE follow_pair IS NOT NULL")).toEqual([
      { n: 1 },
    ]);
    expect(warn).toHaveBeenCalledWith({ event: STALE_EVENT, type: "Accept", at: "cancel" });
    expect(answers(await drain(t))).toEqual([["Accept", second.id]]);
  });

  it.each<[string, (t: T) => Promise<void>]>([
    ["leased", async (t) => void (await claimOnce(t, null))],
    [
      "claimed again after its lease expired",
      async (t) => {
        await claimOnce(t, null);
        expect(await claimOnce(t, null, NOW + LEASE_MS + 1)).toEqual(["Accept"]);
      },
    ],
  ])("keeps an answer %s, superseded, and the renewal’s Accept waits behind it", async (_, expose) => {
    const t = await setup();
    const first = await followFrom(t);
    await expose(t);
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ applied: true, reason: "follow-reaccepted" });
    expect((await lane(t)).map((row) => [row.object, row.state, row.exposed, row.superseded])).toEqual([
      [first.id, "leased", 1, 1],
      [second.id, "queued", 0, 0],
    ]);
  });

  it("leaves the operator nothing to retry of a cancelled answer", async () => {
    const t = await setup();
    await outage(t);
    await followFrom(t);
    const [row] = await sql<{ id: string }>(
      t.store,
      "SELECT CAST(d.id AS TEXT) AS id FROM deliveries d JOIN outbound_activities o ON o.id = d.activity_id WHERE o.follow_pair IS NOT NULL",
    );
    await followFrom(t);
    expect(await sql(t.store, "SELECT 1 FROM deliveries WHERE id = ?", row!.id)).toEqual([]);
    expect(await t.store.retryDeliveries(BUILD, { ids: [row!.id], now: NOW })).toMatchObject({ ok: true, retried: 0 });
  });

  it("cancels an exposed Accept before a locked account’s new request, which waits for the owner", async () => {
    const t = await setup();
    const first = await followFrom(t);
    expect(await claimOnce(t, FAIL)).toEqual(["Accept"]);
    expect(await undoFrom(t, first.id)).toMatchObject({ applied: true });
    await sql(t.store, "UPDATE accounts SET locked = 1 WHERE id = ?", t.w.alice.id);
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ reason: "follow-requested" });
    expect(answers(await drain(t))).toEqual([]);
    expect(await sql(t.store, "SELECT state FROM follows WHERE account_id = ?", t.r)).toEqual([{ state: "pending" }]);
    await api(t, `/api/v1/follow_requests/${t.r}/authorize`);
    expect(answers(await drain(t))).toEqual([["Accept", second.id]]);
  });

  it("an Undo of the ended generation cancels its exposed Accept and unexposed withdrawing Reject", async () => {
    const t = await setup();
    const first = await followFrom(t);
    expect(await claimOnce(t, FAIL)).toEqual(["Accept"]);
    await api(t, `/api/v1/accounts/${t.r}/block`);
    await api(t, `/api/v1/accounts/${t.r}/unblock`);
    await sql(t.store, "UPDATE accounts SET locked = 1 WHERE id = ?", t.w.alice.id);
    expect((await lane(t)).map((row) => [row.type, row.object, row.exposed])).toEqual([
      ["Accept", first.id, 1],
      ["Reject", first.id, 0],
      ["Block", t.rUri, 0],
      ["Undo", expect.any(String), 0],
    ]);
    expect(await undoFrom(t, first.id)).toMatchObject({ applied: false, reason: "retracted" });
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ reason: "follow-requested" });
    expect((await drain(t)).map(([type, object]) => [type, object === first.id])).toEqual([
      ["Block", false],
      ["Undo", false],
    ]);
    expect(await sql(t.store, "SELECT state FROM follows WHERE account_id = ?", t.r)).toEqual([{ state: "pending" }]);
  });
});

// Mastodon's ActivityPub::Activity::Block (block.rb:14-16) ends the blocker's accepted follow with UnfollowService,
// whose Reject (unfollow_service.rb:35-36) withdraws the Accept; an Accept of it still unsent never goes.
describe("an inbound Block by an accepted follower sends one withdrawing Reject and no Accept of it", () => {
  const blockFrom = (t: T) =>
    receive(t.store, t.rUri, { id: `${REMOTE}/blocks/${++sequence}`, type: "Block", object: t.aliceUri });

  it("an Accept queued and never claimed", async () => {
    const t = await setup();
    await outage(t);
    const first = await followFrom(t);
    expect(await blockFrom(t)).toMatchObject({ applied: true, reason: "blocked" });
    expect(answers(await drain(t))).toEqual([["Reject", first.id]]);
  });

  it("an Accept leased and not confirmed, which its confirmation drops", async () => {
    const t = await setup();
    const first = await followFrom(t);
    const token = `held-${++lease}`;
    const [delivery] = (await t.store.claimDeliveries(BUILD, { now: NOW, leaseToken: token })).deliveries;
    await blockFrom(t);
    expect(await t.store.confirmDelivery(BUILD, { id: delivery!.id, leaseToken: token, now: NOW })).toMatchObject({
      status: "dropped",
    });
    expect(answers(await drain(t))).toEqual([["Reject", first.id]]);
  });

  it("an Accept whose attempt failed, awaiting its retry", async () => {
    const t = await setup();
    const first = await followFrom(t);
    expect(await claimOnce(t, FAIL)).toEqual(["Accept"]);
    await blockFrom(t);
    expect(answers(await drain(t))).toEqual([["Reject", first.id]]);
  });

  // Fills r's retraction cap (ID-7), so the next generation alice must record cannot be.
  async function fillRetractions(t: T) {
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
			INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at) SELECT ?1, ?1 || '/gone/' || i, ?3 FROM n`,
      t.rUri,
      MAX_RETRACTIONS_PER_ACTOR,
      LATER,
    );
  }

  it("at the retraction cap: an accepted follow keeps the Block from changing anything", async () => {
    const t = await setup();
    await followFrom(t);
    await fillRetractions(t);
    const before = await snapshot(t.store);
    expect(await blockFrom(t)).toMatchObject({ applied: false, reason: "retraction-cap" });
    expect(await snapshot(t.store)).toEqual(before);
    expect(await sql(t.store, "SELECT 1 FROM blocks")).toEqual([]);
  });

  it("at the retraction cap: a pending request does not keep the Block from applying", async () => {
    const t = await setup({ locked: true });
    await followFrom(t);
    await fillRetractions(t);
    expect(await blockFrom(t)).toMatchObject({ applied: true, reason: "blocked" });
    expect(await sql(t.store, "SELECT state FROM follows WHERE account_id = ?", t.r)).toEqual([{ state: "pending" }]);
  });
});

describe("bounds and refusals (RES-6)", () => {
  async function history(t: T, intents: number) {
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
			INSERT INTO outbound_activities (id, account_id, body, object_uri, superseded, created_at, follow_pair)
			SELECT i, ?1, '{"activity":{"type":"Accept"},"audience":{"followers":false,"accounts":[]}}', 'x' || i, 1, 0, ?2
			FROM n`,
      t.w.alice.id,
      t.r,
      intents,
    );
    await sql(
      t.store,
      `INSERT INTO deliveries (activity_id, account_id, inbox_url, lane, state, next_attempt_at, updated_at, exposed)
			SELECT id, account_id, 'https://remote.example/inbox', 'https://remote.example', 'gave_up', 0, ?, 1
			FROM outbound_activities WHERE follow_pair IS NOT NULL`,
      NOW,
    );
  }

  it(
    "answers 503 with nothing written over the intent bound; the sweep clears given-up superseded answers",
    { timeout: 120_000 },
    async () => {
      const t = await setup();
      await history(t, FOLLOW_ANSWER_INTENTS + 1);
      const unsettled = await sql<{ superseded: number; state: string; exposed: number }>(
        t.store,
        `SELECT o.superseded, d.state, d.exposed FROM outbound_activities o JOIN deliveries d ON d.activity_id = o.id
				WHERE o.follow_pair = ?`,
        t.r,
      );
      expect(unsettled).toHaveLength(FOLLOW_ANSWER_INTENTS + 1);
      expect(unsettled.every((row) => row.superseded === 1 && row.state === "gave_up" && row.exposed === 1)).toBe(true);
      const before = await snapshot(t.store);
      const refused = await followFrom(t);
      expect(refused.result).toMatchObject({ applied: false, reason: "follow-answer-backlog", retry: true });
      expect(await snapshot(t.store)).toEqual(before);
      expect(await t.store.sweepDeliveries(BUILD, { now: NOW })).toEqual({ swept: FOLLOW_ANSWER_INTENTS + 1 });
      expect(await sql(t.store, "SELECT * FROM outbound_activities WHERE follow_pair IS NOT NULL")).toEqual([]);
      const again = await receive(t.store, t.rUri, { id: refused.id, type: "Follow", object: t.aliceUri });
      expect(again).toMatchObject({ applied: true, reason: "followed" });
      expect(answers(await drain(t))).toEqual([["Accept", refused.id]]);
    },
  );

  it("clears a given-up history within the intent bound at once: its rows and intents go with the Follow", async () => {
    const t = await setup();
    await history(t, FOLLOW_ANSWER_INTENTS);
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ applied: true, reason: "followed" });
    expect((await lane(t)).map((row) => [row.object, row.state, row.superseded])).toEqual([[second.id, "pending", 0]]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM deliveries")).toEqual([{ n: 1 }]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM outbound_activities")).toEqual([{ n: 1 }]);
    expect(answers(await drain(t))).toEqual([["Accept", second.id]]);
    expect(await t.store.sweepDeliveries(BUILD, { now: NOW })).toEqual({ swept: 0 });
  });

  it("shares the sweep budget with the 30-day retention, answers first", async () => {
    const t = await setup();
    const old = NOW - 31 * 24 * 60 * 60 * 1000;
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
			INSERT INTO outbound_activities (id, account_id, body, object_uri, superseded, created_at, follow_pair)
			SELECT i, ?1, '{"activity":{"type":"Accept"},"audience":{"followers":false,"accounts":[]}}', 'x' || i,
				i <= 300, 0, CASE WHEN i <= 300 THEN ?2 END
			FROM n`,
      t.w.alice.id,
      t.r,
    );
    await sql(
      t.store,
      `INSERT INTO deliveries (activity_id, account_id, inbox_url, lane, state, next_attempt_at, updated_at, exposed)
			SELECT id, account_id, 'https://remote.example/inbox', 'https://remote.example', 'gave_up', 0,
				CASE WHEN id <= 300 THEN ?1 ELSE ?2 END, 1
			FROM outbound_activities`,
      NOW,
      old,
    );
    const left = async () =>
      sql<{ answers: number; others: number }>(
        t.store,
        `SELECT count(*) FILTER (WHERE activity_id <= 300) AS answers,
					count(*) FILTER (WHERE activity_id > 300) AS others
				FROM deliveries`,
      );
    expect(await t.store.sweepDeliveries(BUILD, { now: NOW })).toEqual({ swept: 500 });
    expect(await left()).toEqual([{ answers: 0, others: 100 }]);
    expect(await t.store.sweepDeliveries(BUILD, { now: NOW })).toEqual({ swept: 100 });
    expect(await sql(t.store, "SELECT * FROM outbound_activities")).toEqual([]);
  });

  it.each([
    ["rows", FOLLOW_ANSWER_ROWS + 1, 0],
    ["unexpanded chunks", 0, FOLLOW_ANSWER_CHUNKS + 1],
  ])("answers 503 with nothing written over the bound of %s", async (_, rows, chunks) => {
    const t = await setup();
    await sql(
      t.store,
      `INSERT INTO outbound_activities (id, account_id, body, object_uri, created_at, follow_pair)
			VALUES (77, ?, '{"activity":{"type":"Accept"},"audience":{"followers":false,"accounts":[]}}', 'x', 0, ?)`,
      t.w.alice.id,
      t.r,
    );
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
			INSERT INTO deliveries (activity_id, account_id, inbox_url, lane, state, next_attempt_at, updated_at, exposed)
			SELECT 77, ?1, 'https://e' || i || '.example/inbox', 'https://e' || i || '.example', 'pending', 0, 0, 1
			FROM n WHERE ?2 > 0`,
      t.w.alice.id,
      rows,
    );
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO outbound_targets (activity_id, targets) SELECT 77, '[]' FROM n WHERE ?1 > 0`,
      chunks,
    );
    const before = await snapshot(t.store);
    expect((await followFrom(t)).result).toMatchObject({ reason: "follow-answer-backlog", retry: true });
    expect(await snapshot(t.store)).toEqual(before);
    await sql(t.store, "DELETE FROM deliveries WHERE id = (SELECT max(id) FROM deliveries)");
    await sql(t.store, "DELETE FROM outbound_targets WHERE id = (SELECT max(id) FROM outbound_targets)");
    expect((await followFrom(t)).result).toMatchObject({ applied: true });
    expect(await sql(t.store, "SELECT count(*) AS n FROM deliveries WHERE activity_id = 77")).toEqual([{ n: 0 }]);
    expect(await sql(t.store, "SELECT * FROM outbound_targets WHERE activity_id = 77")).toEqual([]);
    expect(await sql(t.store, "SELECT * FROM outbound_activities WHERE id = 77")).toEqual([]);
  });

  async function rejects(t: T, count: number, superseded = 0) {
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
			INSERT INTO outbound_activities (id, account_id, body, object_uri, superseded, created_at, follow_pair)
			SELECT 1000 + i, ?1, '{"activity":{"type":"Reject"},"audience":{"followers":false,"accounts":[]}}',
				'https://remote.example/follows/earlier-' || i, ?4, 0, ?2
			FROM n`,
      t.w.alice.id,
      t.r,
      count,
      superseded,
    );
    await sql(
      t.store,
      `INSERT INTO deliveries (activity_id, account_id, inbox_url, lane, state, next_attempt_at, updated_at)
			SELECT id, account_id, 'https://remote.example/inbox', 'https://remote.example', 'queued', 0, ?
			FROM outbound_activities WHERE follow_pair IS NOT NULL`,
      NOW,
    );
  }

  it("answers 503 with nothing written over the intent bound of kept Rejects", async () => {
    const t = await setup();
    await rejects(t, FOLLOW_ANSWER_INTENTS + 1);
    const before = await snapshot(t.store);
    expect((await followFrom(t)).result).toMatchObject({ reason: "follow-answer-backlog", retry: true });
    expect(await snapshot(t.store)).toEqual(before);
  });

  it("cancels an unleased superseded Reject of an unrelated Follow", async () => {
    const t = await setup();
    await rejects(t, 1, 1);
    expect((await followFrom(t)).result).toMatchObject({ applied: true, reason: "followed" });
    expect(await sql(t.store, "SELECT 1 FROM outbound_activities WHERE id = 1001")).toEqual([]);
    expect(await sql(t.store, "SELECT 1 FROM deliveries WHERE activity_id = 1001")).toEqual([]);
  });

  it.each([
    ["recorded as retracted", true],
    ["not recorded", false],
  ])("answers 503 with nothing written for an Undo over the bound, its Follow %s", async (_, recorded) => {
    const t = await setup();
    await rejects(t, FOLLOW_ANSWER_INTENTS + 1);
    const g = `${REMOTE}/follows/earlier-1`;
    if (recorded) {
      await sql(
        t.store,
        "INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at) VALUES (?, ?, ?)",
        t.rUri,
        g,
        LATER,
      );
    }
    const before = await snapshot(t.store);
    expect(await undoFrom(t, g)).toMatchObject({ reason: "follow-answer-backlog", retry: true });
    expect(await snapshot(t.store)).toEqual(before);
  });

  const idOnly = (id: string) => ({
    type: "Undo",
    object: { id, type: null, actor: null, object: null },
  });
  it.each([
    ["recorded as retracted", true],
    ["not recorded", false],
  ])("answers 503 with nothing written for an id-only Undo past the bound, its Follow %s", async (_, recorded) => {
    const t = await setup();
    const count = FOLLOW_ANSWER_INTENTS + 8;
    await rejects(t, count);
    const g = `${REMOTE}/follows/earlier-${count}`;
    if (recorded) {
      await sql(
        t.store,
        "INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at) VALUES (?, ?, ?)",
        t.rUri,
        g,
        LATER,
      );
    }
    const before = await snapshot(t.store);
    expect(await receive(t.store, t.rUri, idOnly(g))).toMatchObject({ reason: "follow-answer-backlog", retry: true });
    expect(await snapshot(t.store)).toEqual(before);
  });

  it("cancels the last answer of a pair at the bound for an id-only Undo", async () => {
    const t = await setup();
    await rejects(t, FOLLOW_ANSWER_INTENTS);
    const last = 1000 + FOLLOW_ANSWER_INTENTS;
    expect(await receive(t.store, t.rUri, idOnly(`${REMOTE}/follows/earlier-${FOLLOW_ANSWER_INTENTS}`))).toMatchObject({
      applied: true,
    });
    expect(await sql(t.store, "SELECT 1 FROM outbound_activities WHERE id = ?", last)).toEqual([]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM outbound_activities")).toEqual([
      { n: FOLLOW_ANSWER_INTENTS - 1 },
    ]);
  });

  it("cancels nothing for a duplicate Follow or a renewal at the retraction cap", async () => {
    const t = await setup();
    await outage(t);
    const first = await followFrom(t);
    const before = await snapshot(t.store);
    expect((await followFrom(t, first.id)).result).toMatchObject({ applied: false, reason: "duplicate" });
    expect(await snapshot(t.store)).toEqual(before);
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
			INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at) SELECT ?1, ?1 || '/gone/' || i, ?3 FROM n`,
      t.rUri,
      MAX_RETRACTIONS_PER_ACTOR,
      LATER,
    );
    const capped = await snapshot(t.store);
    expect((await followFrom(t)).result).toMatchObject({ applied: false, reason: "retraction-cap" });
    expect(await snapshot(t.store)).toEqual(capped);
    expect((await lane(t)).map((row) => [row.type, row.object])).toContainEqual(["Accept", first.id]);
  });

  it("cancels nothing for a Follow the target refuses (it blocks the follower)", async () => {
    const t = await setup();
    await outage(t);
    const first = await followFrom(t);
    await api(t, `/api/v1/accounts/${t.r}/block`);
    const refused = await followFrom(t);
    expect(refused.result).toMatchObject({ applied: true, reason: "follow-rejected" });
    expect((await lane(t)).map((row) => [row.type, row.object])).toEqual([
      ["Create", expect.any(String)],
      ["Accept", first.id],
      ["Reject", first.id],
      ["Block", t.rUri],
      ["Reject", refused.id],
    ]);
  });

  it("seeks the pair’s answers through their indexes, in the statements the discovery runs", async () => {
    const t = await setup();
    const plan = async (query: string, ...params: SqlStorageValue[]) =>
      (await sql<{ detail: string }>(t.store, `EXPLAIN QUERY PLAN ${query}`, ...params)).map((row) => row.detail);
    expect(await plan(FOLLOW_ANSWER_INTENTS_SQL, "1", "2", 33)).toEqual([
      "SEARCH o USING COVERING INDEX outbound_activities_follow_pair (account_id=? AND follow_pair=?)",
    ]);
    expect(await plan(FOLLOW_ANSWER_CLASSES_SQL, "[1]", "x", "1", 4096, "y")).toEqual([
      "SEARCH o USING INTEGER PRIMARY KEY (rowid=?)",
      "LIST SUBQUERY 2",
      "SCAN json_each VIRTUAL TABLE INDEX 1:",
      "SCALAR SUBQUERY 1",
      "SEARCH f USING INTEGER PRIMARY KEY (rowid=?)",
    ]);
    expect(await plan(UNDONE_ANSWER_SIGNERS_SQL, "2", "x", 33)).toEqual([
      "SCAN l USING COVERING INDEX sqlite_autoindex_local_accounts_1",
      "CORRELATED SCALAR SUBQUERY 2",
      "CO-ROUTINE (subquery-1)",
      "SEARCH o USING COVERING INDEX outbound_activities_follow_pair (account_id=? AND follow_pair=?)",
      "SCAN (subquery-1)",
      "CORRELATED SCALAR SUBQUERY 4",
      "CO-ROUTINE a",
      "SEARCH o USING INDEX outbound_activities_follow_pair (account_id=? AND follow_pair=?)",
      "SCAN a",
    ]);
    for (const query of [FOLLOW_ANSWER_ROWS_SQL, FOLLOW_ANSWER_CHUNKS_SQL]) {
      const detail = await plan(query, "[1]", 65);
      expect(detail.join("\n")).toMatch(/USING (COVERING )?INDEX (deliveries|outbound_targets)_activity/);
      expect(detail.join("\n")).not.toContain("TEMP B-TREE");
    }
  });

  it("keeps those seeks with statistics taken before other activities' rows grew (RES-7)", async () => {
    const t = await setup();
    await outage(t);
    await followFrom(t);
    const discovery = readOperation<{ signer: string; follower: string }, unknown>((db, { signer, follower }) =>
      followAnswersOf(db, signer, follower),
    );
    const run = () =>
      plannedRun(t.w.h, /FROM (deliveries|outbound_targets)\b/, discovery, { signer: t.w.alice.id, follower: t.r });
    const { before, after } = await staleStatistics(t.w.h, {
      capture: () => run(),
      grow: async () => {
        await sql(
          t.store,
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
					INSERT INTO outbound_activities (id, account_id, body, object_uri, superseded, created_at)
					SELECT 1000000 + i, ?1, '{"activity":{"type":"Like"},"audience":{"followers":false,"accounts":[]}}', 'x', 0, 0
					FROM n`,
          t.w.alice.id,
        );
        await sql(
          t.store,
          `INSERT INTO deliveries (activity_id, account_id, inbox_url, lane, state, next_attempt_at, updated_at)
					SELECT id, account_id, 'https://o' || id || '.example/inbox', 'https://o' || id || '.example', 'gave_up', 0, 0
					FROM outbound_activities WHERE id > 1000000`,
        );
        await sql(
          t.store,
          `INSERT INTO outbound_targets (activity_id, targets) SELECT id, '[]' FROM outbound_activities WHERE id > 1000000`,
        );
      },
    });
    expect(after.result).toEqual(before.result);
    expect(after.result).toMatchObject({ intents: [expect.any(String)], rows: [{ state: "queued" }] });
    expect(after.plans.map((p) => p.plan)).toEqual([
      [
        "SEARCH deliveries USING INDEX deliveries_activity (activity_id=?)",
        "LIST SUBQUERY 1",
        "SCAN json_each VIRTUAL TABLE INDEX 1:",
      ],
      [
        "SEARCH outbound_targets USING COVERING INDEX outbound_targets_activity (activity_id=?)",
        "LIST SUBQUERY 1",
        "SCAN json_each VIRTUAL TABLE INDEX 1:",
      ],
    ]);
    for (const [i, { plan, rows }] of after.plans.entries()) {
      expect(scansOf(plan, ["deliveries", "outbound_targets"])).toEqual([]);
      expect(rows - before.plans[i]!.rows).toBeLessThanOrEqual(1);
    }
  }, 60_000);

  it("reads a bounded number of rows however long the pair’s history is, before its 503", async () => {
    const discovery = readOperation<{ signer: string; follower: string }, unknown>((db, { signer, follower }) =>
      followAnswersOf(db, signer, follower),
    );
    const read = async (intents: number) => {
      const t = await setup();
      await history(t, intents);
      const rows = await rowsRead(t.w.h, discovery, { signer: t.w.alice.id, follower: t.r });
      expect((await followFrom(t)).result).toMatchObject({ reason: "follow-answer-backlog", retry: true });
      return rows;
    };
    const atBound = await read(FOLLOW_ANSWER_INTENTS + 1);
    expect(await read(5_000)).toBe(atBound);
    expect(atBound).toBeLessThanOrEqual(2 * (FOLLOW_ANSWER_INTENTS + 1));
  }, 120_000);
});

describe("a refused Follow rolls back the whole request", () => {
  it("keeps the actor document and keys a 503 Follow refreshed as they were", async () => {
    const t = await inboxSetup();
    const bob = await mastodonActor(t.web, "bob");
    await t.post(bob, {
      "@context": AS,
      id: `${bob.uri}#follows/dave`,
      type: "Follow",
      actor: bob.uri,
      object: DAVE_URI,
    });
    const [stored] = await sql<{ id: string }>(t.store, "SELECT id FROM accounts WHERE uri = ?", bob.uri);
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
			INSERT INTO outbound_activities (account_id, body, object_uri, superseded, created_at, follow_pair)
			SELECT ?1, '{"activity":{"type":"Accept"},"audience":{"followers":false,"accounts":[]}}', 'x' || i, 1, 0, ?2
			FROM n`,
      ALICE,
      stored!.id,
      FOLLOW_ANSWER_INTENTS + 1,
    );
    await sql(t.store, "UPDATE remote_keys SET fetched_at = 0");
    const accountsBefore = await sql(t.store, "SELECT * FROM accounts WHERE uri = ?", bob.uri);
    const keysBefore = await sql(t.store, "SELECT * FROM remote_keys");
    bob.document.name = "renamed";
    t.web.serve(bob.uri, bob.document);
    t.web.fetched.length = 0;
    const refused = {
      "@context": AS,
      id: `${bob.uri}#follows/alice`,
      type: "Follow",
      actor: bob.uri,
      object: ALICE_URI,
    };
    expect(await t.post(bob, refused)).toBe(503);
    expect(t.web.fetched).toContain(bob.uri);
    expect(await sql(t.store, "SELECT * FROM accounts WHERE uri = ?", bob.uri)).toEqual(accountsBefore);
    expect(await sql(t.store, "SELECT * FROM remote_keys")).toEqual(keysBefore);
    expect(await sql(t.store, "SELECT 1 FROM follows WHERE target_account_id = ?", ALICE)).toEqual([]);
  });
});

describe("cancellation against claims and expansion, in both serialized orders", () => {
  const testEnv = { ...env, USER_KEK: LEGACY.kek } as unknown as Env;

  async function signed(): Promise<T> {
    const t = await setup();
    await signAsLegacy(t.store, t.w.alice.id);
    return t;
  }

  function recording(answer: (count: number) => Promise<number> | number = () => 202) {
    const sent: { type: string; object: { id?: string } }[] = [];
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).origin !== REMOTE) {
        return new Response(null, { status: 202 });
      }
      sent.push(JSON.parse(await request.text()) as (typeof sent)[number]);
      return new Response(null, { status: await answer(sent.length) });
    };
    return { fetch, sent };
  }

  function heldRound(store: StoreStub, fetch: typeof globalThis.fetch, at: "claim" | "host") {
    const { resolveHost: hold, reached, release } = gatedHost();
    const gated = new Proxy(store, {
      get(target, name) {
        if (name === "claimDeliveries" && at === "claim") {
          return async (...args: Parameters<StoreStub["claimDeliveries"]>) => {
            await hold();
            return target.claimDeliveries(...args);
          };
        }
        if (typeof name !== "string" || name === "then") {
          return undefined;
        }
        const methods = target as unknown as Record<string, (...a: unknown[]) => unknown>;
        return (...args: unknown[]) => methods[name]!(...args);
      },
    });
    let hostHeld = false;
    const round = deliveryRound(testEnv, {
      ...deliveryDeps(
        () => gated,
        fetch,
        () => NOW,
      ),
      resolveHost: async () => {
        if (at === "host" && !hostHeld) {
          hostHeld = true;
          await hold();
        }
        return { kind: "public" } as const;
      },
    });
    return { reached, release, round };
  }

  async function nextRound(t: T): Promise<(string | undefined)[][]> {
    const { fetch, sent } = recording();
    await deliveryRound(
      testEnv,
      deliveryDeps(
        () => t.store,
        fetch,
        () => NOW,
        `next-${++lease}`,
      ),
    );
    return sent.map((body) => [body.type, body.object.id]);
  }

  // Releases the held round even when `body` throws, so a failed assertion never leaves it pending.
  async function whileHeld<R, B>(
    held: { release: () => void; round: Promise<R> },
    body: () => Promise<B>,
  ): Promise<{ value: B; round: R }> {
    let value: B;
    try {
      value = await body();
    } finally {
      held.release();
      await held.round.catch(() => undefined);
    }
    return { value, round: await held.round };
  }

  it("a claim that commits first leases the old Accept, which its confirmation drops unsent", async () => {
    const t = await signed();
    const first = await followFrom(t);
    const { fetch, sent } = recording();
    const held = heldRound(t.store, fetch, "host");
    const warn = vi.spyOn(console, "warn");
    const { value: second, round } = await whileHeld(held, async () => {
      await held.reached;
      const [old] = await lane(t);
      expect([old!.object, old!.state, old!.exposed]).toEqual([first.id, "leased", 1]);
      const renewal = await followFrom(t);
      expect(renewal.result).toMatchObject({ applied: true });
      return renewal;
    });
    expect(round.settled).toEqual(["dropped"]);
    expect(sent).toEqual([]);
    expect(warn).toHaveBeenCalledWith({ event: STALE_EVENT, type: "Accept", at: "confirm" });
    expect((await lane(t)).map((row) => [row.object, row.state])).toEqual([[second.id, "pending"]]);
    expect(await nextRound(t)).toEqual([["Accept", second.id]]);
  });

  function heldPost(status: number) {
    const reached = deferred();
    const release = deferred();
    const { fetch, sent } = recording(async (count) => {
      if (count > 1) {
        return 202;
      }
      reached.resolve();
      await release.promise;
      return status;
    });
    return { fetch, sent, reached: reached.promise, release: release.resolve };
  }

  it.each([
    [202, "delivered", "sent_in_flight"],
    [500, "dropped", "failure"],
  ])(
    "an answer confirmed before the renewal commits is POSTed once (answered %i), and the renewal waits for it",
    async (status, settled, at) => {
      const t = await signed();
      const first = await followFrom(t);
      const post = heldPost(status);
      const round = deliveryRound(
        testEnv,
        deliveryDeps(
          () => t.store,
          post.fetch,
          () => NOW,
        ),
      );
      const warn = vi.spyOn(console, "warn");
      const { value: second, round: result } = await whileHeld({ release: post.release, round }, async () => {
        await post.reached;
        const renewal = await followFrom(t);
        expect(renewal.result).toMatchObject({ applied: true });
        expect((await lane(t)).map((row) => [row.object, row.state, row.superseded])).toEqual([
          [first.id, "leased", 1],
          [renewal.id, "queued", 0],
        ]);
        return renewal;
      });
      expect(result.settled).toEqual([settled]);
      expect((await lane(t)).map((row) => [row.object, row.state])).toEqual([[second.id, "pending"]]);
      expect(warn).toHaveBeenCalledWith({ event: STALE_EVENT, type: "Accept", at });
      await deliveryRound(
        testEnv,
        deliveryDeps(
          () => t.store,
          post.fetch,
          () => NOW,
          `after-${++lease}`,
        ),
      );
      expect(post.sent.map((body) => [body.type, body.object.id])).toEqual([
        ["Accept", first.id],
        ["Accept", second.id],
      ]);
    },
  );

  it("a cancellation that commits first leaves the claim nothing older to send", async () => {
    const t = await signed();
    const first = await followFrom(t);
    const { fetch, sent } = recording();
    const held = heldRound(t.store, fetch, "claim");
    const { value: second } = await whileHeld(held, async () => {
      await held.reached;
      const renewal = await followFrom(t);
      expect(renewal.result).toMatchObject({ applied: true });
      expect((await lane(t)).map((row) => row.object)).toEqual([renewal.id]);
      return renewal;
    });
    expect(sent.map((body) => [body.type, body.object.id])).toEqual([["Accept", second.id]]);
    expect(sent.map((body) => body.object.id)).not.toContain(first.id);
  });

  it("an expansion that commits first leaves a queued row, which the cancellation deletes", async () => {
    const t = await signed();
    const first = await wideFollow(t);
    const { fetch, sent } = recording();
    const held = heldRound(t.store, fetch, "host");
    const { value: second } = await whileHeld(held, async () => {
      await held.reached;
      expect((await lane(t)).map((row) => [row.type, row.state, row.exposed])).toEqual([
        ["Create", "pending", 0],
        ["Accept", "queued", 0],
      ]);
      const renewal = await followFrom(t);
      expect(renewal.result).toMatchObject({ applied: true });
      expect((await lane(t)).map((row) => [row.type, row.object === first.id])).toEqual([
        ["Create", false],
        ["Accept", false],
      ]);
      return renewal;
    });
    expect(sent).toEqual([]);
    expect(answers(await drain(t))).toEqual([["Accept", second.id]]);
  });

  it("a cancellation that commits first deletes the unexpanded chunk before the claim expands it", async () => {
    const t = await signed();
    await wideFollow(t);
    const { fetch, sent } = recording();
    const held = heldRound(t.store, fetch, "claim");
    const { value: second } = await whileHeld(held, async () => {
      await held.reached;
      const renewal = await followFrom(t);
      expect(renewal.result).toMatchObject({ applied: true });
      return renewal;
    });
    expect(sent).toEqual([]);
    expect(answers(await drain(t))).toEqual([["Accept", second.id]]);
  });
});

describe("a superseded answer under lease gets no further attempt", () => {
  async function leased(t: T) {
    const first = await followFrom(t);
    const token = `held-${++lease}`;
    const claim = await t.store.claimDeliveries(BUILD, { now: NOW, leaseToken: token });
    expect(claim.deliveries).toHaveLength(1);
    return { first, token, id: claim.deliveries[0]!.id };
  }

  it.each([
    ["its lease expired", false],
    ["its lease expired with its attempts used up", true],
  ])("the claim drops it when %s, and the first lease is stale", async (_, exhausted) => {
    const t = await setup();
    const { token, id } = await leased(t);
    const second = await followFrom(t);
    if (exhausted) {
      await sql(t.store, "UPDATE deliveries SET attempts = ? WHERE id = ?", MAX_ATTEMPTS, id);
    }
    const warn = vi.spyOn(console, "warn");
    const later = NOW + LEASE_MS + 1;
    const claim = await t.store.claimDeliveries(BUILD, { now: later, leaseToken: `held-${++lease}` });
    expect(claim.deliveries).toEqual([]);
    expect(warn).toHaveBeenCalledWith({ event: STALE_EVENT, type: "Accept", at: "claim" });
    expect(await sql(t.store, "SELECT 1 FROM deliveries WHERE id = ?", id)).toEqual([]);
    expect((await lane(t)).map((row) => [row.object, row.state])).toEqual([[second.id, "pending"]]);
    expect(await t.store.confirmDelivery(BUILD, { id, leaseToken: token, now: later })).toEqual({ status: "stale" });
    expect(await t.store.completeDelivery(BUILD, { id, leaseToken: token, now: later, outcome: FAIL })).toMatchObject({
      status: "stale",
    });
  });

  it.each<[string, DeliveryOutcome, number]>([
    ["a transient failure", FAIL, 0],
    ["a permanent 403", FORBIDDEN, 0],
    ["the shared inbox answering 404", missing(404), 0],
    ["the shared inbox answering 405", missing(405), 0],
    ["the shared inbox answering 410", missing(410), 0],
    ["a transient failure of its last attempt", FAIL, MAX_ATTEMPTS - 1],
  ])("a completion drops it on %s", async (_, outcome, attempts) => {
    const t = await setup();
    const first = await followFrom(t);
    await sql(t.store, "UPDATE deliveries SET attempts = ?", attempts);
    const token = `held-${++lease}`;
    const [delivery] = (await t.store.claimDeliveries(BUILD, { now: NOW, leaseToken: token })).deliveries;
    const id = delivery!.id;
    expect(await t.store.confirmDelivery(BUILD, { id, leaseToken: token, now: NOW })).toMatchObject({ status: "send" });
    const second = await followFrom(t);
    expect((await lane(t)).map((row) => [row.object, row.state, row.superseded])).toEqual([
      [first.id, "leased", 1],
      [second.id, "queued", 0],
    ]);
    const warn = vi.spyOn(console, "warn");
    expect(await t.store.completeDelivery(BUILD, { id, leaseToken: token, now: NOW, outcome })).toEqual({
      status: "dropped",
      nextDueAt: NOW,
    });
    expect(warn).toHaveBeenCalledWith({ event: STALE_EVENT, type: "Accept", at: "failure" });
    expect(await sql(t.store, "SELECT 1 FROM deliveries WHERE id = ?", id)).toEqual([]);
    expect((await lane(t)).map((row) => [row.object, row.state])).toEqual([[second.id, "pending"]]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM outbound_activities WHERE follow_pair IS NOT NULL")).toEqual([
      { n: 1 },
    ]);
  });

  it("a block’s withdrawing Reject supersedes a leased Accept, which its confirmation drops; the Reject is sent", async () => {
    const t = await setup();
    const { first, token, id } = await leased(t);
    await api(t, `/api/v1/accounts/${t.r}/block`);
    expect((await lane(t)).map((row) => [row.type, row.object, row.state, row.superseded])).toEqual([
      ["Accept", first.id, "leased", 1],
      ["Reject", first.id, "queued", 0],
      ["Block", t.rUri, "queued", 0],
    ]);
    expect(await t.store.confirmDelivery(BUILD, { id, leaseToken: token, now: NOW })).toMatchObject({
      status: "dropped",
    });
    expect(await drain(t)).toEqual([
      ["Reject", first.id],
      ["Block", t.rUri],
    ]);
  });

  it("a withdrawing Reject (a retraction) that the follower's Undo superseded under its lease is dropped too", async () => {
    const t = await setup();
    const first = await followFrom(t);
    expect(await claimOnce(t, OK)).toEqual(["Accept"]);
    await api(t, `/api/v1/accounts/${t.r}/block`);
    const token = `held-${++lease}`;
    const [delivery] = (await t.store.claimDeliveries(BUILD, { now: NOW, leaseToken: token })).deliveries;
    await api(t, `/api/v1/accounts/${t.r}/unblock`);
    expect(await undoFrom(t, first.id)).toMatchObject({ applied: false, reason: "retracted" });
    const second = await followFrom(t);
    expect(second.result).toMatchObject({ applied: true, reason: "followed" });
    const [reject] = await lane(t);
    expect([reject!.id, reject!.type, reject!.object, reject!.state, reject!.superseded]).toEqual([
      delivery!.id,
      "Reject",
      first.id,
      "leased",
      1,
    ]);
    expect(
      await sql(
        t.store,
        "SELECT o.retracts FROM deliveries d JOIN outbound_activities o ON o.id = d.activity_id WHERE d.id = ?",
        delivery!.id,
      ),
    ).toEqual([{ retracts: 1 }]);
    expect(await t.store.confirmDelivery(BUILD, { id: delivery!.id, leaseToken: token, now: NOW })).toMatchObject({
      status: "dropped",
    });
    expect(await drain(t)).toEqual([
      ["Block", t.rUri],
      ["Undo", expect.any(String)],
      ["Accept", second.id],
    ]);
  });
});

type Leased = { store: StoreStub; id: string; token: string; now: number };
const STEPS = ["claim", "confirm", "failure"] as const;

async function step(name: (typeof STEPS)[number], { store, id, token, now }: Leased): Promise<string> {
  switch (name) {
    case "claim": {
      const claim = await store.claimDeliveries(BUILD, { now: now + LEASE_MS + 1, leaseToken: `held-${++lease}` });
      return claim.deliveries.some((d) => d.id === id) ? "leased" : "dropped";
    }
    case "confirm":
      return (await store.confirmDelivery(BUILD, { id, leaseToken: token, now })).status;
    case "failure":
      return (await store.completeDelivery(BUILD, { id, leaseToken: token, now, outcome: FAIL })).status;
  }
}

describe("a superseded imported answer without an activity type gets no further attempt", () => {
  const BODIES = {
    missing: { activity: { id: "https://kopje.test/answers/1", object: { type: "Follow" } } },
    null: { activity: { id: "https://kopje.test/answers/1", type: null, object: { type: "Follow" } } },
  };

  async function imported(body: unknown) {
    const t = await setup();
    await sql(
      t.store,
      `INSERT INTO outbound_activities (id, account_id, body, object_uri, superseded, created_at, follow_pair)
			VALUES (900, ?, json_set(?, '$.audience', json('{"followers":false,"accounts":[]}')), 'x', 1, 0, ?)`,
      t.w.alice.id,
      JSON.stringify(body),
      t.r,
    );
    const token = `held-${++lease}`;
    await sql(
      t.store,
      `INSERT INTO deliveries (id, activity_id, account_id, inbox_url, lane, state, lease_token, attempts,
				next_attempt_at, updated_at, exposed)
			VALUES (900, 900, ?, 'https://remote.example/inbox', 'https://remote.example', 'leased', ?, 1, ?, ?, 1)`,
      t.w.alice.id,
      token,
      NOW + LEASE_MS,
      NOW,
    );
    await post(t.w.h, t.w.alice, { status: "behind" });
    expect((await lane(t)).map((row) => [row.id, row.state])).toEqual([
      ["900", "leased"],
      [expect.any(String), "queued"],
    ]);
    return { t, row: { store: t.store, id: "900", token, now: NOW } };
  }

  it.each((["missing", "null"] as const).flatMap((type) => STEPS.map((name) => [type, name] as const)))(
    "type %s: dropped at the %s",
    async (type, name) => {
      const { t, row } = await imported(BODIES[type]);
      const warn = vi.spyOn(console, "warn");
      expect(await step(name, row)).toBe("dropped");
      expect(warn).toHaveBeenCalledWith({ event: STALE_EVENT, type: "other", at: name });
      expect(await sql(t.store, "SELECT 1 FROM deliveries WHERE id = 900")).toEqual([]);
      expect((await lane(t)).map((row) => [row.type, row.state])).toEqual([["Create", "pending"]]);
    },
  );
});

// The control gives the same row a follow_pair, and the same step then drops it.
describe("the follow-answer check leaves other superseded activities alone", () => {
  async function supersededUpdate(): Promise<Leased> {
    const t = await setup();
    const status = await post(t.w.h, t.w.alice, { status: "v1" });
    expect(answers(await drain(t))).toEqual([]);
    const edit = async (text: string) => {
      const response = await t.w.h.request(
        `/api/v1/statuses/${status.id}`,
        bearer(t.w.alice.token, json({ status: text }, { method: "PUT" })),
      );
      expect(response.status).toBe(200);
    };
    await edit("v2");
    const token = `held-${++lease}`;
    const claim = await t.store.claimDeliveries(BUILD, { now: LATER, leaseToken: token });
    expect(claim.deliveries).toHaveLength(1);
    await edit("v3");
    const id = claim.deliveries[0]!.id;
    expect(
      await sql(
        t.store,
        `SELECT json_extract(o.body, '$.activity.type') AS type, o.superseded, o.follow_pair
				FROM deliveries d JOIN outbound_activities o ON o.id = d.activity_id WHERE d.id = ?`,
        id,
      ),
    ).toEqual([{ type: "Update", superseded: 1, follow_pair: null }]);
    return { store: t.store, id, token, now: LATER };
  }

  async function supersededQuoteAccept(): Promise<Leased> {
    const t = await inboxSetup();
    const bob = await mastodonActor(t.web, "bob");
    const mine = await localStatus(t, { status: "quote me", visibility: "public" });
    const note = quoting(bob, mine.uri, null);
    t.web.serve(note.id, { "@context": AS, ...note });
    const request = {
      "@context": [AS, { QuoteRequest: "https://w3id.org/fep/044f#QuoteRequest" }],
      id: `${bob.uri}/quote_requests/${nextId()}`,
      type: "QuoteRequest",
      actor: bob.uri,
      object: mine.uri,
      instrument: note.id,
    };
    expect(await t.post(bob, request)).toBe(202);
    const token = `held-${++lease}`;
    const claim = await t.store.claimDeliveries(BUILD, { now: LATER, leaseToken: token });
    const [accept] = await sql<{ id: string }>(
      t.store,
      `SELECT CAST(d.id AS TEXT) AS id FROM deliveries d JOIN outbound_activities o ON o.id = d.activity_id
			WHERE json_extract(o.body, '$.activity.type') = 'Accept' AND d.state = 'leased'`,
    );
    expect(claim.deliveries.map((d) => d.id)).toContain(accept!.id);
    const [quote] = await sql<{ id: string }>(t.store, "SELECT id FROM statuses WHERE uri = ?", note.id);
    const revoked = await t.request(`/api/v1/statuses/${mine.id}/quotes/${quote!.id}/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    expect(revoked.status).toBe(200);
    expect(
      await sql(
        t.store,
        `SELECT json_extract(o.body, '$.activity.object.type') AS answers, o.superseded, o.follow_pair
				FROM deliveries d JOIN outbound_activities o ON o.id = d.activity_id WHERE d.id = ?`,
        accept!.id,
      ),
    ).toEqual([{ answers: "QuoteRequest", superseded: 1, follow_pair: null }]);
    return { store: t.store, id: accept!.id, token, now: LATER };
  }

  const kept = { claim: "leased", confirm: "send", failure: "retry" };

  it.each<[string, () => Promise<Leased>]>([
    ["an Update", supersededUpdate],
    ["an Accept of a QuoteRequest", supersededQuoteAccept],
  ])(
    "%s is claimed again, confirmed and retried; with a follow_pair, each step drops it",
    async (_, make) => {
      for (const control of [false, true]) {
        for (const name of STEPS) {
          const row = await make();
          if (control) {
            await sql(
              row.store,
              `UPDATE outbound_activities SET follow_pair = 'pair'
						WHERE id = (SELECT activity_id FROM deliveries WHERE id = ?)`,
              row.id,
            );
          }
          const label = `${name}, control ${control}`;
          expect(await step(name, row), label).toBe(control ? "dropped" : kept[name]);
          expect(await sql(row.store, "SELECT count(*) AS n FROM deliveries WHERE id = ?", row.id), label).toEqual([
            { n: control ? 0 : 1 },
          ]);
        }
      }
    },
    60_000,
  );
});

// The follow notification Mastodon's controller queues (follow_requests_controller.rb:16; VIS-10, PUSH-3).
describe("authorizing a request through the API notifies the new follower", () => {
  // Registered after the request, so only the authorization's rows are counted.
  async function subscribed(t: T) {
    const second = await userToken(t.w.h, "alice@example.com", "read write follow push");
    await sql(
      t.store,
      "INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user:notification', 1)",
      t.w.alice.id,
    );
    await sql(
      t.store,
      `INSERT INTO push_subscriptions (token_hash, endpoint, key_p256dh, key_auth, alerts, policy)
			VALUES (?, 'https://push.example/1', 'p', 'a', '{"follow":true}', 'follower'),
				(?, 'https://push.example/2', 'p', 'a', '{"follow":false,"follow_request":true}', 'all')`,
      await tokenHash(t.w.alice.token),
      await tokenHash(second),
    );
    expect(await sql(t.store, "SELECT count(*) AS n FROM push_subscriptions")).toEqual([{ n: 2 }]);
  }

  const rowsFrom = (t: T, from: string) =>
    sql<{ id: string; type: string; filtered: number }>(
      t.store,
      "SELECT CAST(id AS TEXT) AS id, type, filtered FROM notifications WHERE account_id = ? AND from_account_id = ?",
      t.w.alice.id,
      from,
    );

  async function written(t: T, from: string) {
    const rows = await rowsFrom(t, from);
    const events = await sql<{ subject: string }>(
      t.store,
      "SELECT subject FROM stream_events WHERE kind = 'notification'",
    );
    const pushes = await sql<{ notification: string; alerts: string }>(
      t.store,
      `SELECT CAST(d.notification_id AS TEXT) AS notification, p.alerts FROM push_deliveries d
			JOIN push_subscriptions p ON p.id = d.subscription_id`,
    );
    const response = await t.w.h.request("/api/v1/notifications?types[]=follow", bearer(t.w.alice.token));
    expect(response.status).toBe(200);
    const listed = (await response.json<{ id: string; type: string; account: { id: string } }[]>()).map((n) => ({
      id: n.id,
      type: n.type,
      from: n.account.id,
    }));
    return { rows, events: events.map((e) => e.subject), pushes, listed };
  }

  async function requested(remote: boolean) {
    const t = await setup({ locked: true });
    if (remote) {
      expect((await followFrom(t)).result).toMatchObject({ reason: "follow-requested" });
      return { t, from: t.r };
    }
    const bob = t.w.bob;
    const response = await t.w.h.request(`/api/v1/accounts/${t.w.alice.id}/follow`, bearer(bob.token, json({})));
    expect(await response.json()).toMatchObject({ requested: true });
    return { t, from: bob.id };
  }

  it.each([
    ["a remote", true],
    ["a local", false],
  ])(
    "%s requester admitted unfiltered: one follow, listed, streamed, pushed to the subscription that wants it",
    async (_, remote) => {
      const { t, from } = await requested(remote);
      expect((await rowsFrom(t, from)).map((n) => n.type)).toEqual(["follow_request"]);
      await subscribed(t);
      await api(t, `/api/v1/follow_requests/${from}/authorize`);
      const after = await written(t, from);
      expect(after.rows).toEqual([{ id: expect.any(String), type: "follow", filtered: 0 }]);
      const id = after.rows[0]!.id;
      expect(after.listed).toEqual([{ id, type: "follow", from }]);
      expect(after.events).toEqual([id]);
      expect(after.pushes).toEqual([{ notification: id, alerts: '{"follow":true}' }]);
    },
  );

  const DAY = 24 * 60 * 60 * 1000;

  const followOf = (t: T, from: string) =>
    sql<{ state: string; created_at: string }>(
      t.store,
      "SELECT state, created_at FROM follows WHERE account_id = ? AND target_account_id = ?",
      from,
      t.w.alice.id,
    );

  const ageFollow = (t: T, from: string, at: number) =>
    sql(
      t.store,
      "UPDATE follows SET created_at = ? WHERE account_id = ? AND target_account_id = ?",
      new Date(at).toISOString(),
      from,
      t.w.alice.id,
    );

  async function requestedUnder(choice: "filter" | "drop", remote: boolean) {
    const request = await requested(remote);
    await sql(
      request.t.store,
      "INSERT INTO notification_policies (account_id, for_not_followers) VALUES (?, ?)",
      request.t.w.alice.id,
      choice,
    );
    return request;
  }

  // Mastodon's new Follow is created at the authorization (follow_request.rb:33-45, notify_service.rb:45-48), so a
  // request older than three days is no older follow.
  it.each([
    ["filter", "a fresh", false],
    ["filter", "a four-day-old", true],
    ["drop", "a four-day-old", true],
  ] as const)("for_not_followers %s, %s request: the follow is a new follower's", async (choice, _, aged) => {
    const { t, from } = await requestedUnder(choice, false);
    if (aged) {
      await ageFollow(t, from, NOW - 4 * DAY);
    }
    await subscribed(t);
    await api(t, `/api/v1/follow_requests/${from}/authorize`);
    expect(await followOf(t, from)).toMatchObject([{ state: "accepted" }]);
    expect(await written(t, from)).toEqual({
      rows: choice === "filter" ? [{ id: expect.any(String), type: "follow", filtered: 1 }] : [],
      events: [],
      pushes: [],
      listed: [],
    });
  });

  // `from` favourites a fresh status of alice's at `at`, since a repeat favourite never reaches notify.
  async function favouritedAt(t: T, from: string, at: number): Promise<{ filtered: number }[]> {
    t.w.h.now.mockReturnValue(at);
    const status = await post(t.w.h, t.w.alice, { status: `status ${++sequence}` });
    if (from === t.r) {
      const result = await storeReceive(
        t.store,
        t.rUri,
        { id: `${REMOTE}/likes/${++sequence}`, type: "Like", object: status.uri } as InboundActivity,
        at,
      );
      expect(result).toMatchObject({ applied: true });
    } else {
      const response = await t.w.h.request(`/api/v1/statuses/${status.id}/favourite`, bearer(t.w.bob.token, json({})));
      expect(response.status).toBe(200);
    }
    expect(
      await sql(t.store, "SELECT 1 AS ok FROM favourites WHERE account_id = ? AND status_id = ?", from, status.id),
    ).toEqual([{ ok: 1 }]);
    return sql<{ filtered: number }>(
      t.store,
      "SELECT filtered FROM notifications WHERE account_id = ? AND type = 'favourite' AND status_id = ?",
      t.w.alice.id,
      status.id,
    );
  }

  it.each([
    ["a remote", "filter", true],
    ["a local", "filter", false],
    ["a remote", "drop", true],
    ["a local", "drop", false],
  ] as const)(
    "%s requester authorized after four days, for_not_followers %s: counts from the authorization",
    async (_, choice, remote) => {
      const { t, from } = await requestedUnder(choice, remote);
      await ageFollow(t, from, NOW - 4 * DAY);
      await api(t, `/api/v1/follow_requests/${from}/authorize`);
      expect(await followOf(t, from)).toEqual([{ state: "accepted", created_at: new Date(NOW).toISOString() }]);
      const judged = choice === "filter" ? [{ filtered: 1 }] : [];
      expect(await favouritedAt(t, from, NOW + 60 * 60 * 1000)).toEqual(judged);
      await ageFollow(t, from, NOW - 4 * DAY);
      expect(await favouritedAt(t, from, NOW + 2 * 60 * 60 * 1000)).toEqual([{ filtered: 0 }]);
    },
  );

  // The follow is a follower's from exactly NEW_FOLLOWER_DAYS after (`>`, notify_service.rb:45-48).
  it("counts the requester a follower exactly three days after the authorization, not a millisecond sooner", async () => {
    const { t, from } = await requestedUnder("filter", false);
    await ageFollow(t, from, NOW - 4 * DAY);
    await api(t, `/api/v1/follow_requests/${from}/authorize`);
    expect(await favouritedAt(t, from, NOW + 3 * DAY - 1)).toEqual([{ filtered: 1 }]);
    expect(await favouritedAt(t, from, NOW + 3 * DAY)).toEqual([{ filtered: 0 }]);
  });

  it("writes nothing while the requester blocks alice; the block reached the request", async () => {
    const { t } = await requested(true);
    const block = await receive(t.store, t.rUri, {
      id: `${REMOTE}/blocks/${++sequence}`,
      type: "Block",
      object: t.aliceUri,
    });
    expect(block).toMatchObject({ applied: true, reason: "blocked" });
    await subscribed(t);
    await api(t, `/api/v1/follow_requests/${t.r}/authorize`);
    expect(
      await sql(t.store, "SELECT state FROM follows WHERE account_id = ? AND target_account_id = ?", t.r, t.w.alice.id),
    ).toEqual([{ state: "accepted" }]);
    expect(await written(t, t.r)).toEqual({ rows: [], events: [], pushes: [], listed: [] });
  });
});
