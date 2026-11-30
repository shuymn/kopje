import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Db } from "../src/db/sql";
import {
  createActivity,
  flagActivity,
  followActivity,
  quoteRequestActivity,
  statusFacts,
  updateActivity,
} from "../src/domain/activities";
import { moderationUpdate, recordActorUpdate } from "../src/domain/actor-update";
import { DELIVERY_BYTES } from "../src/domain/answer-bytes";
import { beginStagedUpdate, deliveredBytes, PERSONAL_COPY_BYTES, stageTargets } from "../src/domain/deliveries";
import { noteQuote } from "../src/domain/quotes";
import { DELIVERY_ADMISSION, isPrepared, preparePost, writeNoteRows } from "../src/domain/statuses";
import { deliveryRound } from "../src/jobs/deliver";
import { endPolls } from "../src/jobs/scheduled";
import { ACTIVITY_ID_LIMIT, ACTOR_URI_LIMIT } from "../src/platform/identity-bounds";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { LEGACY_EMPTY_KEK } from "./federation-helpers";
import { BUILD } from "./helpers";
import { mastodonActor } from "./inbox-helpers";
import { ALICE, AS, create, DAVE, followed, mastodonNote, nextId, PUBLIC, statusRow } from "./inbox-status-helpers";
import { mentionWorld, type MentionWorld, plainActor } from "./mention-helpers";
import { deliveryDeps, quoteAccept } from "./quote-helpers";
import { remoteAccount, remoteFollows, seedStatus } from "./status-helpers";

// RES-3's DELIVERY_BYTES (src/domain/answer-bytes.ts): what the author starts (a post, a schedule, a content edit) is
// refused with TOO_LONG when an activity it would send passes the bound for a copy to an addressee within
// ACTOR_URI_LIMIT (deliveries.ts deliveredBytes); what the author does not start is delivered best effort and logged
// (kopje.delivery.oversized_activity). Each case reaches the bound exactly, through the descriptions of three uploads
// whose ASCII bytes move the activity one byte at a time (calibrated), and shows the branch ran with a case one byte
// lower that passes.

const TOO_LONG = { error: "Validation failed: Text character limit of 500 exceeded" };
const ZWJ = "‍";
const MINUTE = 60_000;
const at = (ms: number) => new Date(ms).toISOString();
const utf8 = new TextEncoder();
const bytesOf = (text: string) => utf8.encode(text).byteLength;

// The remote accounts the fill mentions, each with an actor id of ACTOR_URI_LIMIT bytes and a domain of the same
// length (d000.example …), so each mention adds the same bytes.
const FILL = 160;
const FILL_BASE = 950_000_000_000_000_000n;
const fillId = (i: number) => String(FILL_BASE + BigInt(i));
const fillDomain = (i: number) => `d${String(i).padStart(3, "0")}.example`;
// The uploads: the first described by U+0001 (written \u0001 in JSON), the other three by ASCII of the lengths a case
// gives, at most MAX_DESCRIPTION code points each (MAX_MEDIA_DESCRIPTION_LENGTH).
const MEDIA = ["900000000000000000", "900000000000000001", "900000000000000002", "900000000000000003"];
const MAX_DESCRIPTION = 10_000;
const FIXED_DESCRIPTION = "\u0001".repeat(MAX_DESCRIPTION);
const MAX_LENGTHS = [MAX_DESCRIPTION, MAX_DESCRIPTION, MAX_DESCRIPTION] as const;

afterEach(() => {
  DELIVERY_ADMISSION.measured = undefined;
  vi.restoreAllMocks();
});

type Measured = { type: string; bytes: number; activity: Record<string, unknown> };

// Records each activity the admission measures (statuses.ts withinDeliveryBound) while `run` runs.
async function measuring<T>(run: () => Promise<T>): Promise<{ value: T; measured: Measured[] }> {
  const measured: Measured[] = [];
  DELIVERY_ADMISSION.measured = (activity, bytes) => {
    measured.push({
      type: String(activity.type),
      bytes,
      activity: structuredClone(activity) as Record<string, unknown>,
    });
  };
  try {
    return { value: await run(), measured };
  } finally {
    DELIVERY_ADMISSION.measured = undefined;
  }
}

// The text that mentions the first `n` fill accounts, with `&` and an astral character before them.
function fillText(n: number, extra = ""): string {
  const mentions = Array.from({ length: n }, (_, i) => `@a@${fillDomain(i)}`).join(ZWJ);
  return `& \u{1F600} ${extra}${mentions}`;
}

type World = MentionWorld & { fan: string };

// alice, a remote follower at fan.example (a shared inbox), `fill` fill accounts and alice's four uploads.
async function world(fill = FILL): Promise<World> {
  const w = await mentionWorld();
  const fan = await remoteAccount(w.t.store, "fan", "fan.example");
  await remoteFollows(w.t.store, fan, ALICE);
  if (fill > 0) {
    await sql(
      w.t.store,
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
		INSERT INTO accounts (id, uri, username, domain, url)
		SELECT CAST(?2 + i AS TEXT), substr('https://d' || printf('%03d', i) || '.example/users/' || ?3, 1, ?4), 'a',
			'd' || printf('%03d', i) || '.example', 'https://d' || printf('%03d', i) || '.example/@a'
		FROM n`,
      fill,
      String(FILL_BASE),
      "u".repeat(ACTOR_URI_LIMIT),
      ACTOR_URI_LIMIT,
    );
  }
  for (const id of MEDIA) {
    await sql(
      w.t.store,
      `INSERT INTO media_attachments (id, account_id, type, url, content_type, processed, gc_at, created_at,
				description, blurhash)
			VALUES (?1, ?2, 'image', 'https://kopje.test/media/' || ?1 || '.png', 'image/png', 1, ?3, ?4, '',
				'LEHV6nWB2yk8pyo0adR*.7kCMdnj')`,
      id,
      ALICE,
      at(Date.now() + 86_400_000),
      at(Date.now()),
    );
  }
  return { ...w, fan };
}

// The uploads' descriptions: the fixed one, then ASCII of `lengths`.
async function describe3(w: World, lengths: readonly number[]): Promise<void> {
  const descriptions = [FIXED_DESCRIPTION, ...lengths.map((n) => "x".repeat(n))];
  for (const [i, id] of MEDIA.entries()) {
    await sql(w.t.store, "UPDATE media_attachments SET description = ? WHERE id = ?", descriptions[i]!, id);
  }
}

type Answer = { status: number; body: Record<string, unknown>; measured: Measured[] };

async function answer(response: Promise<Response>): Promise<{ status: number; body: Record<string, unknown> }> {
  const answered = await response;
  return { status: answered.status, body: await answered.json<Record<string, unknown>>() };
}

// One attempt of a case: the fill's first `mentions` accounts and the three lengths; `ready` runs once the uploads
// are described, right before the request.
type Attempt = (mentions: number, lengths: readonly number[], ready?: () => Promise<void>) => Promise<Answer>;

// The size the admission measured for the last activity of `type`.
function sizeOf(answered: Answer, type: string): number {
  const found = answered.measured.filter((m) => m.type === type).at(-1);
  if (found === undefined) {
    throw new Error(`no ${type} measured: ${JSON.stringify(answered.body)}`);
  }
  return found.bytes;
}

// The three lengths at least 1 each, of `total` bytes in all.
function spread(total: number): number[] {
  expect(total).toBeGreaterThanOrEqual(3);
  expect(total).toBeLessThanOrEqual(3 * MAX_DESCRIPTION);
  const rest = total - 3;
  return [0, 1, 2].map((i) => 1 + Math.min(MAX_DESCRIPTION - 1, Math.max(0, rest - i * (MAX_DESCRIPTION - 1))));
}

// The fill that puts the activity of `type` past the bound at the three lengths' maxima by at most one mention's bytes,
// from two refused attempts at FILL and FILL - 10 mentions; `lengths(size)` makes it measure `size`.
async function calibrate(attempt: Attempt, type: string) {
  const full = await attempt(FILL, MAX_LENGTHS);
  const fewer = await attempt(FILL - 10, MAX_LENGTHS);
  expect(full.body).toEqual(TOO_LONG);
  expect(fewer.body).toEqual(TOO_LONG);
  const most = sizeOf(full, type);
  const perMention = (most - sizeOf(fewer, type)) / 10;
  expect(Number.isInteger(perMention)).toBe(true);
  const excess = ((most - DELIVERY_BYTES - 1) % perMention) + 1;
  const mentions = FILL - (most - DELIVERY_BYTES - excess) / perMention;
  const atMost = DELIVERY_BYTES + excess;
  return { mentions, lengths: (size: number) => spread(3 * MAX_DESCRIPTION - (atMost - size)), perMention };
}

// Calibrates the case's attempts on the activity they measure, from the fill's sizes at the lengths' maxima.
async function atBound(attempt: Attempt, type: string, mentions?: number) {
  if (mentions === undefined) {
    return calibrate(attempt, type);
  }
  const full = await attempt(mentions, MAX_LENGTHS);
  expect(full.body).toEqual(TOO_LONG);
  const atMost = sizeOf(full, type);
  return { mentions, lengths: (size: number) => spread(3 * MAX_DESCRIPTION - (atMost - size)), perMention: 0 };
}

const posting =
  (w: World, extra: Record<string, unknown> = {}, prefix = ""): Attempt =>
  async (mentions, lengths, ready) => {
    await describe3(w, lengths);
    await ready?.();
    const { value, measured } = await measuring(() =>
      answer(w.post({ status: fillText(mentions, prefix), visibility: "public", media_ids: MEDIA, ...extra })),
    );
    return { ...value, measured };
  };

// The rows a refused write must leave as they were, by content.
const SNAPSHOT_TABLES = [
  "kopje_state",
  "statuses",
  "status_mentions",
  "quotes",
  "status_tags",
  "polls",
  "status_collections",
  "media_attachments",
  "notifications",
  "stream_events",
  "outbound_activities",
  "outbound_targets",
  "deliveries",
  "status_edits",
  "status_cards",
  "conversation_statuses",
  "scheduled_statuses",
  "featured_tags",
] as const;

async function snapshot(w: World): Promise<Record<string, unknown[]>> {
  const tables: Record<string, unknown[]> = {};
  for (const table of SNAPSHOT_TABLES) {
    tables[table] = await sql(w.t.store, `SELECT * FROM ${table} ORDER BY 1`);
  }
  return tables;
}

type Stored = { id: string; activity: Record<string, unknown> & { type: string; to?: unknown } };

async function storedActivities(w: World): Promise<Stored[]> {
  const rows = await sql<{ id: string; activity: string }>(
    w.t.store,
    "SELECT CAST(id AS TEXT) AS id, json_extract(body, '$.activity') AS activity FROM outbound_activities ORDER BY id",
  );
  return rows.map((row) => ({ id: row.id, activity: JSON.parse(row.activity) as Stored["activity"] }));
}

// A remote account `username` of `domain` whose actor id is `bytes` bytes of ASCII and whose only inbox is its
// personal one: its copies are personal copies.
async function longAccount(
  w: World,
  username: string,
  domain: string,
  bytes: number,
): Promise<{ id: string; uri: string }> {
  const id = await remoteAccount(w.t.store, username, domain);
  const prefix = `https://${domain}/users/${username}/`;
  const uri = prefix + "u".repeat(bytes - prefix.length);
  await sql(
    w.t.store,
    "UPDATE accounts SET uri = ?, inbox_url = ?, shared_inbox_url = NULL WHERE id = ?",
    uri,
    `https://${domain}/users/${username}/inbox`,
    id,
  );
  return { id, uri };
}

// A fetch that answers every POST 202 and keeps its URL and body.
function recordingFetch() {
  const sent: { url: string; body: string }[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    sent.push({ url: request.url, body: await request.text() });
    return new Response(null, { status: 202 });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, sent };
}

const roundEnv = { ...env, USER_KEK: LEGACY_EMPTY_KEK.kek } as unknown as Env;

// One delivery round over the world's Store, every POST answered 202.
async function deliver(w: World) {
  const recording = recordingFetch();
  await deliveryRound(
    roundEnv,
    deliveryDeps(
      () => w.t.store,
      recording.fetch,
      () => NOW,
    ),
  );
  return recording.sent;
}

// bodyFor's personal copy, written independently: the addressee appended to to and the object's to.
function personalCopy(activity: Record<string, unknown>, addressee: string): string {
  const copy = structuredClone(activity) as Record<string, unknown> & { to: string[]; object: { to: string[] } };
  copy.to = [...copy.to.filter((uri) => uri !== addressee), addressee];
  copy.object.to = [...copy.object.to.filter((uri) => uri !== addressee), addressee];
  return JSON.stringify(copy);
}

const oversized = (warn: { mock: { calls: unknown[][] } }) =>
  warn.mock.calls
    .map(([entry]) => entry as { event?: string })
    .filter((entry) => entry.event === "kopje.delivery.oversized_activity");

describe("a post (AC1)", () => {
  // A public reply, to a remote status whose author's actor id is ACTOR_URI_LIMIT bytes: its personal copy is the
  // largest a bounded addressee receives.
  async function replying() {
    const w = await world();
    const parent = await longAccount(w, "p", "parent.example", ACTOR_URI_LIMIT);
    const parentStatus = await seedStatus(w.t.store, { accountId: parent.id, visibility: "public" });
    return { w, parent, attempt: posting(w, { in_reply_to_id: parentStatus }) };
  }

  it("is written at DELIVERY_BYTES and refused one byte past it, leaving the Store as it was (P1, P2, P4, P5)", async () => {
    const { w, parent, attempt } = await replying();
    const { mentions, lengths } = await atBound(attempt, "Create");
    let before: Record<string, unknown[]> = {};
    const past = await attempt(mentions, lengths(DELIVERY_BYTES + 1), async () => {
      before = await snapshot(w);
    });
    expect(past.status).toBe(422);
    expect(past.body).toEqual(TOO_LONG);
    expect(sizeOf(past, "Create")).toBe(DELIVERY_BYTES + 1);
    expect(await snapshot(w)).toEqual(before);
    // At the bound: written, its Create recorded, which measures DELIVERY_BYTES with its personal copy's reserve.
    const within = await attempt(mentions, lengths(DELIVERY_BYTES));
    expect(within.status).toBe(200);
    const admitted = sizeOf(within, "Create");
    expect(admitted).toBe(DELIVERY_BYTES);
    const [stored] = await storedActivities(w);
    expect(stored?.activity.type).toBe("Create");
    expect(deliveredBytes(stored!.activity, false)).toBe(DELIVERY_BYTES);
    const text = JSON.stringify(stored!.activity);
    expect(text).toContain("\\u0001");
    expect(text).toContain("&amp;");
    expect(text).toContain("\u{1F600}");
    // The copies sent: the neutral one to fan.example is the bytes admitted less the reserve, and the personal one to
    // the parent's author is bodyFor's, within the bound.
    const sent = await deliver(w);
    const neutral = sent.find((s) => s.url === "https://fan.example/inbox");
    const personal = sent.find((s) => s.url === "https://parent.example/users/p/inbox");
    expect(bytesOf(neutral!.body) + PERSONAL_COPY_BYTES).toBe(admitted);
    expect(personal!.body).toBe(personalCopy(JSON.parse(neutral!.body) as Record<string, unknown>, parent.uri));
    expect(bytesOf(personal!.body)).toBe(bytesOf(neutral!.body) + PERSONAL_COPY_BYTES);
    expect(bytesOf(personal!.body)).toBeLessThanOrEqual(DELIVERY_BYTES);
  }, 300_000);

  it("keeps the accounts it resolved when it is refused (P3)", async () => {
    const w = await world();
    const bob = await plainActor(w.t.web, "bob");
    const attempt = posting(w, {}, "@bob@mastodon.example ");
    const refused = await attempt(FILL, MAX_LENGTHS);
    expect(refused.body).toEqual(TOO_LONG);
    expect(sizeOf(refused, "Create")).toBeGreaterThan(DELIVERY_BYTES);
    const [account] = await sql<{ id: string }>(w.t.store, "SELECT id FROM accounts WHERE uri = ?", bob.uri);
    expect(account).toBeDefined();
    expect(await sql(w.t.store, "SELECT id FROM statuses WHERE account_id = ?", ALICE)).toEqual([]);
    // Control: the same post at the bound is written, mentioning bob.
    const { mentions, lengths } = await atBound(attempt, "Create");
    const within = await attempt(mentions, lengths(DELIVERY_BYTES));
    expect(within.status).toBe(200);
    expect((within.body.mentions as { acct: string }[]).map((m) => m.acct)).toContain("bob@mastodon.example");
  }, 300_000);
});

describe("a post quoting a dump-restored remote status (AC1, D9)", () => {
  // A remote status whose raw uri is `bytes` long (no CHECK holds statuses.uri), quotable by anyone.
  async function quoting(bytes: number) {
    const w = await world();
    const author = await remoteAccount(w.t.store, "q", "quoted.example");
    const uri = "https://quoted.example/o/" + "x".repeat(bytes - "https://quoted.example/o/".length);
    const quoted = await seedStatus(w.t.store, { accountId: author, visibility: "public", uri });
    await sql(w.t.store, "UPDATE statuses SET quote_policy = ?1 WHERE id = ?2", 0xffff << 16, quoted);
    // The Create and the QuoteRequest the post would send, built from its rows in a transaction rolled back, and
    // measured here.
    const built = await runInDurableObject(w.t.store, (_instance, state) => {
      let sizes: { create: Record<string, unknown>; quoteRequest: Record<string, unknown> } | undefined;
      try {
        state.storage.transactionSync(() => {
          const db = new Db(state.storage.sql, (fn) => state.storage.transactionSync(fn));
          const input = { text: "hello", spoilerText: "", visibility: "public" as const, mediaIds: [], now: NOW };
          const prepared = preparePost(db, ALICE, { ...input, quotedStatusId: quoted }, null, NOW);
          if (!isPrepared(prepared)) {
            throw new Error(JSON.stringify(prepared));
          }
          const { id } = writeNoteRows(
            db,
            ALICE,
            { ...input, quotedStatusId: quoted, objectId: crypto.randomUUID(), applicationId: null },
            prepared,
          );
          const facts = statusFacts(db, id, noteQuote)!;
          sizes = {
            create: createActivity(facts).activity,
            quoteRequest: quoteRequestActivity(facts, { uri, authorId: author }).activity,
          };
          throw new Error("rolled back");
        });
      } catch (error) {
        if (sizes === undefined) {
          throw error;
        }
      }
      return sizes!;
    });
    return { w, quoted, built };
  }

  it("is refused when its QuoteRequest passes the bound while its Create does not (P6, P7)", async () => {
    const { w, quoted, built } = await quoting(280_000);
    const create = bytesOf(JSON.stringify(built.create));
    const quoteRequest = bytesOf(JSON.stringify(built.quoteRequest));
    expect(create + PERSONAL_COPY_BYTES).toBeLessThanOrEqual(DELIVERY_BYTES);
    expect(quoteRequest).toBeGreaterThan(DELIVERY_BYTES);
    // P7: an unaddressed activity takes no reserve, an addressed one PERSONAL_COPY_BYTES.
    expect(deliveredBytes(built.quoteRequest, false)).toBe(quoteRequest);
    expect(deliveredBytes(built.create, false)).toBe(create + PERSONAL_COPY_BYTES);
    const before = await snapshot(w);
    const refused = await answer(w.post({ status: "hello", visibility: "public", quoted_status_id: quoted }));
    expect(refused).toEqual({ status: 422, body: TOO_LONG });
    expect(await snapshot(w)).toEqual(before);
  }, 120_000);

  it("is written when both are within the bound", async () => {
    const { w, quoted, built } = await quoting(240_000);
    expect(bytesOf(JSON.stringify(built.quoteRequest))).toBeLessThanOrEqual(DELIVERY_BYTES);
    const posted = await answer(w.post({ status: "hello", visibility: "public", quoted_status_id: quoted }));
    expect(posted.status).toBe(200);
    expect((await storedActivities(w)).map((s) => s.activity.type)).toEqual(["Create", "QuoteRequest"]);
  }, 120_000);
});

describe("the reserve of an activity (P7)", () => {
  it("is taken by an addressed activity only", () => {
    const follow = followActivity({
      followUri: "https://kopje.test/ap/users/alice#follows/1",
      actorUri: "https://kopje.test/ap/users/alice",
      targetUri: "https://remote.example/users/bob",
      targetId: "1",
    }).activity;
    const flag = flagActivity({
      id: "https://kopje.test/flags/1",
      actorUri: "https://kopje.test/actor",
      targetUri: "https://remote.example/users/bob",
      statusUris: ["https://remote.example/o/1"],
      collectionUris: [],
      comment: "spam & more \u0001",
      recipients: [],
    }).activity;
    for (const activity of [follow, flag]) {
      expect(Array.isArray((activity as { to?: unknown }).to)).toBe(false);
      expect(deliveredBytes(activity, false)).toBe(bytesOf(JSON.stringify(activity)));
    }
    const addressed = { type: "Create", to: [PUBLIC], cc: [], object: { to: [PUBLIC] } };
    expect(deliveredBytes(addressed, false)).toBe(bytesOf(JSON.stringify(addressed)) + PERSONAL_COPY_BYTES);
    expect(deliveredBytes(addressed, true)).toBe(bytesOf(JSON.stringify(addressed)));
  });
});

// A content edit of alice's status `id`: the fill's text and the uploads, their last three described by ASCII of the
// lengths given (media_attributes).
const editing =
  (w: World, id: string, mentions: number): Attempt =>
  async (_mentions, lengths, ready) => {
    await ready?.();
    const { value, measured } = await measuring(() =>
      answer(
        w.edit(id, {
          status: fillText(mentions),
          media_ids: MEDIA,
          media_attributes: MEDIA.slice(1).map((media, i) => ({ id: media, description: "x".repeat(lengths[i]!) })),
        }),
      ),
    );
    return { ...value, measured };
  };

describe("a content edit (AC2)", () => {
  it("is refused one byte past the bound, leaving the Store as it was, and written at it (P8, P12)", async () => {
    const w = await world();
    const { mentions } = await atBound(posting(w), "Create");
    const first = await posting(w)(mentions, [1, 1, 1]);
    expect(first.status).toBe(200);
    const id = first.body.id as string;
    // A follower on a server that has not received the status: an Update to it is preceded by a Create (P12).
    await remoteFollows(w.t.store, await remoteAccount(w.t.store, "fresh", "fresh.example"), ALICE);
    const attempt = editing(w, id, mentions);
    const { lengths } = await atBound(attempt, "Update", mentions);
    let before: Record<string, unknown[]> = {};
    const past = await attempt(mentions, lengths(DELIVERY_BYTES + 1), async () => {
      before = await snapshot(w);
    });
    expect(past).toMatchObject({ status: 422, body: TOO_LONG });
    expect(sizeOf(past, "Update")).toBe(DELIVERY_BYTES + 1);
    expect(await snapshot(w)).toEqual(before);
    const within = await attempt(mentions, lengths(DELIVERY_BYTES));
    expect(within.status).toBe(200);
    expect(sizeOf(within, "Update")).toBe(DELIVERY_BYTES);
    const stored = await storedActivities(w);
    const update = stored.find((s) => s.activity.type === "Update")!;
    expect(deliveredBytes(update.activity, false)).toBe(DELIVERY_BYTES);
    // P12: the edit's two intents, the Update and the companion Create of the current version (its Note edited) for
    // the servers that have not received the status, which replaces the first Create still waiting for them; the
    // Create is no larger than the Update.
    expect(stored.map((s) => s.activity.type).toSorted()).toEqual(["Create", "Update"]);
    const companion = stored.find((s) => s.activity.type === "Create")!;
    expect((companion.activity.object as { updated?: string }).updated).toBeDefined();
    expect(deliveredBytes(companion.activity, false)).toBeLessThanOrEqual(deliveredBytes(update.activity, false));
  }, 300_000);
});

// alice's status written as the cutover converts one: addressed to the first `mentions` fill accounts, its text
// "hello", its quote policy nobody; past the bound.
async function convertedStatus(w: World, mentions: number): Promise<string> {
  const id = await seedStatus(w.t.store, {
    accountId: ALICE,
    visibility: "public",
    uri: `https://kopje.test/ap/o/${crypto.randomUUID()}`,
    content: "<p>hello</p>",
    mentions: Array.from({ length: mentions }, (_, i) => ({ accountId: fillId(i) })),
  });
  await sql(w.t.store, "UPDATE statuses SET source_text = 'hello', quote_policy = 0 WHERE id = ?", id);
  const update = await runInDurableObject(w.t.store, (_instance, state) => {
    const facts = statusFacts(new Db(state.storage.sql), id, noteQuote)!;
    return deliveredBytes(updateActivity(facts, "measure").activity, false);
  });
  expect(update).toBeGreaterThan(DELIVERY_BYTES);
  return id;
}

async function api(w: World, method: string, path: string, body: unknown) {
  return answer(
    w.h.request(path, {
      method,
      headers: { authorization: `Bearer ${w.t.tokens.alice}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("a quote policy change (AC3)", () => {
  it.each([
    [
      "the interaction policy",
      (w: World, id: string) =>
        api(w, "PUT", `/api/v1/statuses/${id}/interaction_policy`, { quote_approval_policy: "public" }),
    ],
    [
      "a policy-only edit",
      (w: World, id: string) =>
        api(w, "PUT", `/api/v1/statuses/${id}`, { status: "hello", quote_approval_policy: "public" }),
    ],
  ])(
    "is applied past the bound, its Update recorded and logged, through %s (P9)",
    async (_route, change) => {
      const w = await world(200);
      const id = await convertedStatus(w, 200);
      const warn = vi.spyOn(console, "warn");
      const changed = await change(w, id);
      expect(changed.status).toBe(200);
      expect((changed.body as { quote_approval?: { automatic?: string[] } }).quote_approval?.automatic).toEqual([
        "public",
      ]);
      const [row] = await sql<{ quote_policy: number }>(
        w.t.store,
        "SELECT quote_policy FROM statuses WHERE id = ?",
        id,
      );
      expect(row?.quote_policy).not.toBe(0);
      // The Update, and the Create of the current version for fan.example, which has not received the status.
      expect((await storedActivities(w)).map((s) => s.activity.type)).toEqual(["Create", "Update"]);
      expect(oversized(warn)).toEqual([
        { event: "kopje.delivery.oversized_activity", type: "Create", bytes: expect.any(Number), copy: "any" },
        { event: "kopje.delivery.oversized_activity", type: "Update", bytes: expect.any(Number), copy: "any" },
      ]);
      for (const logged of oversized(warn) as unknown as { bytes: number }[]) {
        expect(logged.bytes).toBeGreaterThan(DELIVERY_BYTES);
      }
    },
    120_000,
  );
});

const LATER = at(NOW + 10 * MINUTE);
const PUBLISHED_AT = NOW + 20 * MINUTE;

// The Store's publication round at PUBLISHED_AT (jobs/scheduled.ts publishScheduled's call).
const publishRound = (w: World) =>
  w.t.store.publishScheduled(BUILD, { now: PUBLISHED_AT, objectIds: [crypto.randomUUID()] });

describe("a schedule's trial (AC1, D5)", () => {
  it("leaves the Store and the log as they were but for the schedule, when admitted (P10)", async () => {
    const w = await world();
    // A featured hashtag (its counter), a public remote parent whose author has no inbox (a stray recordOutbound
    // warns kopje.delivery.no_personal_inbox), a local mention and a local quote (their notifications).
    await sql(
      w.t.store,
      "INSERT INTO featured_tags (id, account_id, name, display_name) VALUES ('800000000000000001', ?, 'trial', 'trial')",
      ALICE,
    );
    const lone = await remoteAccount(w.t.store, "lone", "lone.example");
    await sql(w.t.store, "UPDATE accounts SET inbox_url = NULL, shared_inbox_url = NULL WHERE id = ?", lone);
    const parent = await seedStatus(w.t.store, { accountId: lone, visibility: "public" });
    const daves = await seedStatus(w.t.store, {
      accountId: DAVE,
      visibility: "public",
      uri: `https://kopje.test/ap/o/${crypto.randomUUID()}`,
    });
    await sql(w.t.store, "UPDATE statuses SET quote_policy = ?1 WHERE id = ?2", 0xffff << 16, daves);
    const before = await snapshot(w);
    const warn = vi.spyOn(console, "warn");
    const { value: scheduled, measured } = await measuring(() =>
      answer(
        w.post({
          status: "#trial @dave hello",
          visibility: "public",
          in_reply_to_id: parent,
          quoted_status_id: daves,
          media_ids: [MEDIA[0]],
          scheduled_at: LATER,
        }),
      ),
    );
    expect(scheduled.status).toBe(200);
    expect(scheduled.body.scheduled_at).toBe(LATER);
    // The trial ran: it measured the Create (no QuoteRequest for a local quote).
    expect(measured.map((m) => m.type)).toEqual(["Create"]);
    expect(warn).not.toHaveBeenCalled();
    const after = await snapshot(w);
    expect(after.scheduled_statuses).toHaveLength(1);
    const held = (after.media_attachments as Record<string, unknown>[]).find((m) => m.id === MEDIA[0])!;
    expect(held).toMatchObject({ scheduled_status_id: scheduled.body.id, gc_at: null, status_id: null });
    // Everything else as before: no status, mention, quote, tag, notification, counter or outbound row.
    const expected = {
      ...before,
      kopje_state: after.kopje_state,
      scheduled_statuses: after.scheduled_statuses,
      media_attachments: (before.media_attachments as Record<string, unknown>[]).map((m) =>
        m.id === MEDIA[0] ? { ...m, scheduled_status_id: held.scheduled_status_id, gc_at: null, position: 0 } : m,
      ),
    };
    expect(after).toEqual(expected);
    expect(after.kopje_state).not.toEqual(before.kopje_state);
  }, 120_000);

  it("schedules beside a stored status of any uri, its trial's status taking a fresh one", async () => {
    const w = await world();
    // The uri a trial with a fixed object id would take.
    await seedStatus(w.t.store, {
      accountId: DAVE,
      visibility: "public",
      uri: "https://kopje.test/ap/o/00000000-0000-4000-8000-000000000000",
    });
    const scheduled = await answer(w.post({ status: "hello", scheduled_at: LATER }));
    expect(scheduled.status).toBe(200);
    expect(scheduled.body.scheduled_at).toBe(LATER);
  }, 120_000);

  const scheduling = (w: World, extra: Record<string, unknown> = {}) => posting(w, { scheduled_at: LATER, ...extra });

  it("refuses a schedule past the bound after every other check, and holds one at it (P11)", async () => {
    const w = await world();
    const attempt = scheduling(w);
    const { mentions, lengths } = await atBound(attempt, "Create");
    const warn = vi.spyOn(console, "warn");
    const past = await attempt(mentions, lengths(DELIVERY_BYTES + 1));
    expect(past).toMatchObject({ status: 422, body: TOO_LONG });
    expect(sizeOf(past, "Create")).toBe(DELIVERY_BYTES + 1);
    expect(warn).not.toHaveBeenCalled();
    expect(await sql(w.t.store, "SELECT id FROM scheduled_statuses")).toEqual([]);
    expect(await sql(w.t.store, "SELECT id FROM statuses WHERE account_id = ?", ALICE)).toEqual([]);
    expect(await sql(w.t.store, "SELECT id FROM outbound_activities")).toEqual([]);
    expect(
      await sql(
        w.t.store,
        "SELECT id FROM media_attachments WHERE status_id IS NOT NULL OR scheduled_status_id IS NOT NULL",
      ),
    ).toEqual([]);
    // The checks before it keep their answers: a time too soon, and params past their bound.
    const soon = await posting(w, { scheduled_at: at(NOW + MINUTE) })(mentions, lengths(DELIVERY_BYTES + 1));
    expect(soon).toMatchObject({
      status: 422,
      body: { error: "Validation failed: Scheduled at date must be in the future" },
    });
    const allowed = Array.from({ length: 7_000 }, (_, i) => fillId(i % FILL));
    const params = await scheduling(w, { allowed_mentions: allowed })(mentions, lengths(DELIVERY_BYTES + 1));
    expect(params).toMatchObject({ status: 422, body: { error: "Record invalid" } });
    // At the bound: held.
    const within = await attempt(mentions, lengths(DELIVERY_BYTES));
    expect(within.status).toBe(200);
    expect(sizeOf(within, "Create")).toBe(DELIVERY_BYTES);
    expect(await sql(w.t.store, "SELECT id FROM scheduled_statuses")).toHaveLength(1);
  }, 300_000);

  it("measures the Note its publication sends (P17)", async () => {
    const w = await world();
    await sql(
      w.t.store,
      `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, created_at, updated_at)
			VALUES ('500000000000000001', ?, 1, 'picks', 0, 1, ?, ?)`,
      DAVE,
      at(NOW),
      at(NOW),
    );
    const fan = await sql<{ uri: string }>(w.t.store, "SELECT uri FROM accounts WHERE id = ?", w.fan);
    const { value: scheduled, measured } = await measuring(() =>
      answer(
        w.post({
          status: "#picked @fan@fan.example https://kopje.test/collections/500000000000000001",
          visibility: "public",
          scheduled_at: LATER,
        }),
      ),
    );
    expect(scheduled.status).toBe(200);
    const [trial] = measured;
    const note = trial!.activity.object as { tag: Record<string, unknown>[]; featuredCollections?: unknown };
    expect(note.tag).toEqual(
      expect.arrayContaining([
        { type: "Hashtag", name: "#picked", href: "https://kopje.test/tags/picked" },
        { type: "Mention", name: "@fan@fan.example", href: fan[0]!.uri },
      ]),
    );
    expect(JSON.stringify(note)).toContain("https://kopje.test/ap/users/dave/collections/500000000000000001");
    expect(await publishRound(w)).toMatchObject({ published: 1, dropped: 0, failed: 0 });
    const [create] = await storedActivities(w);
    expect(deliveredBytes(create!.activity, false)).toBe(trial!.bytes);
  }, 120_000);
});

describe("a scheduled status's publication (AC5)", () => {
  it("is written past the bound after the default language changed, and logged (P15)", async () => {
    const w = await world();
    const attempt = posting(w, { scheduled_at: LATER });
    const { mentions, lengths } = await atBound(attempt, "Create");
    const within = await attempt(mentions, lengths(DELIVERY_BYTES));
    expect(within.status).toBe(200);
    await sql(w.t.store, "UPDATE local_accounts SET default_language = 'en' WHERE account_id = ?", ALICE);
    const warn = vi.spyOn(console, "warn");
    expect(await publishRound(w)).toEqual({ published: 1, dropped: 0, failed: 0, gone: 0 });
    const [status] = await sql<{ id: string; source_text: string; language: string }>(
      w.t.store,
      "SELECT id, source_text, language FROM statuses WHERE account_id = ?",
      ALICE,
    );
    expect(status).toMatchObject({ source_text: fillText(mentions), language: "en" });
    expect(await sql(w.t.store, "SELECT id FROM scheduled_statuses")).toEqual([]);
    expect(
      (
        await sql<{ id: string }>(
          w.t.store,
          "SELECT id FROM media_attachments WHERE status_id = ? ORDER BY id",
          status!.id,
        )
      ).map((m) => m.id),
    ).toEqual(MEDIA);
    const [create] = await storedActivities(w);
    expect(create?.activity.type).toBe("Create");
    expect(deliveredBytes(create!.activity, false)).toBeGreaterThan(DELIVERY_BYTES);
    expect(await sql(w.t.store, "SELECT id FROM deliveries WHERE activity_id = ?", Number(create!.id))).not.toEqual([]);
    expect(oversized(warn)).toEqual([
      {
        event: "kopje.delivery.oversized_activity",
        type: "Create",
        bytes: deliveredBytes(create!.activity, false),
        copy: "any",
      },
    ]);
  }, 300_000);

  it("is written past the bound after a held upload's description was revised (P15)", async () => {
    const w = await world();
    const attempt = posting(w, { scheduled_at: LATER });
    const { mentions, lengths } = await atBound(attempt, "Create");
    const within = await attempt(mentions, lengths(DELIVERY_BYTES - 15_000));
    expect(within.status).toBe(200);
    expect(sizeOf(within, "Create")).toBe(DELIVERY_BYTES - 15_000);
    // The three ASCII descriptions, of fewer than 15,000 bytes in all, revised to MAX_DESCRIPTION each.
    const revised = "y".repeat(MAX_DESCRIPTION);
    for (const [i, method] of ["PUT", "PATCH", "PUT"].entries()) {
      expect((await api(w, method, `/api/v1/media/${MEDIA[i + 1]}`, { description: revised })).status).toBe(200);
    }
    const warn = vi.spyOn(console, "warn");
    expect(await publishRound(w)).toEqual({ published: 1, dropped: 0, failed: 0, gone: 0 });
    const [create] = await storedActivities(w);
    const attachment = (create!.activity.object as { attachment: { name?: string; url: string }[] }).attachment;
    expect(attachment.map((a) => a.url)).toEqual(MEDIA.map((id) => `https://kopje.test/media/${id}.png`));
    expect(attachment.slice(1).map((a) => a.name)).toEqual([revised, revised, revised]);
    expect(deliveredBytes(create!.activity, false)).toBeGreaterThan(DELIVERY_BYTES);
    expect(oversized(warn)).toHaveLength(1);
  }, 300_000);
});

describe("an activity the author does not start (AC4)", () => {
  it("is enqueued and logged once per intent, the companion Create included (P13)", async () => {
    const w = await world(200);
    const id = await convertedStatus(w, 200);
    await sql(
      w.t.store,
      `INSERT INTO polls (status_id, options, tallies, expires_at) VALUES (?, '["yes","no"]', '[0,0]', ?)`,
      id,
      at(NOW - MINUTE),
    );
    const warn = vi.spyOn(console, "warn");
    await endPolls(roundEnv, { build: () => BUILD, now: () => NOW, store: () => w.t.store, doorbell: vi.fn() });
    const stored = await storedActivities(w);
    expect(stored.map((s) => s.activity.type)).toEqual(["Create", "Update"]);
    for (const intent of stored) {
      expect(await sql(w.t.store, "SELECT id FROM deliveries WHERE activity_id = ?", Number(intent.id))).not.toEqual(
        [],
      );
    }
    expect(oversized(warn)).toEqual(
      stored.map((s) => ({
        event: "kopje.delivery.oversized_activity",
        type: s.activity.type,
        bytes: deliveredBytes(s.activity, false),
        copy: "any",
      })),
    );
  }, 120_000);

  it("is logged once it is recorded, and not when its insert fails", async () => {
    const w = await world(200);
    const id = await convertedStatus(w, 200);
    await sql(
      w.t.store,
      `CREATE TRIGGER refuse_outbound BEFORE INSERT ON outbound_activities BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    const warn = vi.spyOn(console, "warn");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const changed = await api(w, "PUT", `/api/v1/statuses/${id}/interaction_policy`, {
      quote_approval_policy: "public",
    });
    expect(changed.status).toBe(500);
    expect(oversized(warn)).toEqual([]);
    // Control: without the trigger, the same change records and logs.
    await sql(w.t.store, "DROP TRIGGER refuse_outbound");
    expect(
      (await api(w, "PUT", `/api/v1/statuses/${id}/interaction_policy`, { quote_approval_policy: "public" })).status,
    ).toBe(200);
    expect(oversized(warn).length).toBeGreaterThan(0);
  }, 120_000);

  it("is logged when a retraction staged in steps passes the bound (an unboost)", async () => {
    const w = await world(0);
    const author = await remoteAccount(w.t.store, "r", "restored.example");
    const prefix = "https://restored.example/o/";
    const quoted = await seedStatus(w.t.store, {
      accountId: author,
      visibility: "public",
      uri: prefix + "x".repeat(984_000 - prefix.length),
    });
    expect((await api(w, "POST", `/api/v1/statuses/${quoted}/reblog`, {})).status).toBe(200);
    const warn = vi.spyOn(console, "warn");
    expect((await api(w, "POST", `/api/v1/statuses/${quoted}/unreblog`, {})).status).toBe(200);
    const undo = (await storedActivities(w)).find((s) => s.activity.type === "Undo");
    expect(undo).toBeDefined();
    expect(oversized(warn)).toEqual([
      {
        event: "kopje.delivery.oversized_activity",
        type: "Undo",
        bytes: deliveredBytes(undo!.activity, false),
        copy: "any",
      },
    ]);
    expect(deliveredBytes(undo!.activity, false)).toBeGreaterThan(DELIVERY_BYTES);
  }, 120_000);

  it("is logged when a staged profile Update takes a newer document past the bound", async () => {
    const w = await world(0);
    await sql(w.t.store, "DELETE FROM follows WHERE target_account_id = ?", ALICE);
    await sql(w.t.store, "UPDATE accounts SET created_at = ?, note = '' WHERE id = ?", "x".repeat(970_000), ALICE);
    const warn = vi.spyOn(console, "warn");
    const staged = await runInDurableObject(w.t.store, (_instance, state) =>
      state.storage.transactionSync(() => {
        const db = new Db(state.storage.sql);
        const before = moderationUpdate(db, ALICE, NOW)!;
        expect(deliveredBytes(before.activity, false)).toBeLessThanOrEqual(DELIVERY_BYTES);
        const id = beginStagedUpdate(db, ALICE, before, NOW);
        db.run("UPDATE accounts SET note = ? WHERE id = ?", `<p>${"&amp;".repeat(4_000)}</p>`, ALICE);
        recordActorUpdate(db, ALICE, null, NOW);
        stageTargets(db, id, ["https://fan.example/inbox"]);
        return id;
      }),
    );
    const [stored] = (await storedActivities(w)).filter((s) => s.id === staged);
    expect(deliveredBytes(stored!.activity, false)).toBeGreaterThan(DELIVERY_BYTES);
    expect(oversized(warn)).toEqual([
      {
        event: "kopje.delivery.oversized_activity",
        type: "Update",
        bytes: deliveredBytes(stored!.activity, false),
        copy: "any",
      },
    ]);
  }, 120_000);

  it("is sent to an imported addressee past ACTOR_URI_LIMIT and logged at send (P14)", async () => {
    const w = await world();
    const parent = await longAccount(w, "p", "parent.example", 3_000);
    const parentStatus = await seedStatus(w.t.store, { accountId: parent.id, visibility: "public" });
    const attempt = posting(w, { in_reply_to_id: parentStatus });
    const { mentions, lengths } = await atBound(attempt, "Create");
    expect((await attempt(mentions, lengths(DELIVERY_BYTES))).status).toBe(200);
    const warn = vi.spyOn(console, "warn");
    const sent = await deliver(w);
    const personal = sent.find((s) => s.url === "https://parent.example/users/p/inbox");
    expect(personal).toBeDefined();
    expect(bytesOf(personal!.body)).toBe(DELIVERY_BYTES - PERSONAL_COPY_BYTES + 2 * (3_000 + 3));
    expect(oversized(warn)).toEqual([
      { event: "kopje.delivery.oversized_activity", type: "Create", bytes: bytesOf(personal!.body), copy: "personal" },
    ]);
  }, 300_000);
});

describe("an Accept of our QuoteRequest (AC6)", () => {
  it("is ignored with a result past ACTIVITY_ID_LIMIT, and applied at it (P16)", async () => {
    const w = await world();
    const bob = await mastodonActor(w.t.web, "bob");
    await followed(w.t, bob);
    const theirs = mastodonNote(bob, { interactionPolicy: { canQuote: { automaticApproval: [PUBLIC] } } });
    expect(await w.t.post(bob, create(bob, theirs))).toBe(202);
    w.t.web.serve(theirs.id, { "@context": AS, ...theirs });
    const quoted = (await statusRow(w.t.store, theirs.id))!.id;
    const mine = await answer(w.post({ status: "look", visibility: "public", quoted_status_id: quoted }));
    expect(mine.status).toBe(200);
    const quote = () =>
      sql<{ state: string; approval_uri: string | null }>(
        w.t.store,
        "SELECT state, approval_uri FROM quotes WHERE status_id = ?",
        mine.body.id as string,
      );
    expect(await quote()).toEqual([{ state: "pending", approval_uri: null }]);
    const updates = async () => (await storedActivities(w)).filter((s) => s.activity.type === "Update");
    const stamp = (bytes: number) => {
      const prefix = `${bob.uri}/quote_authorizations/${nextId()}-`;
      return prefix + "s".repeat(bytes - prefix.length);
    };
    expect(await w.t.post(bob, quoteAccept(bob, mine.body.uri as string, stamp(ACTIVITY_ID_LIMIT + 1)))).toBe(202);
    expect(await quote()).toEqual([{ state: "pending", approval_uri: null }]);
    expect(await updates()).toEqual([]);
    const within = stamp(ACTIVITY_ID_LIMIT);
    expect(await w.t.post(bob, quoteAccept(bob, mine.body.uri as string, within))).toBe(202);
    expect(await quote()).toEqual([{ state: "accepted", approval_uri: within }]);
    expect(await updates()).toHaveLength(1);
  }, 120_000);
});

describe("a realistic heavy post (P20)", () => {
  it("is written, its Create measured as the design's R2 fill", async () => {
    const w = await world(0);
    const count = 250;
    const pad = (prefix: string, bytes: number, ch: string) => prefix + ch.repeat(bytes - prefix.length);
    for (let i = 0; i < count; i++) {
      const domain = `d${i}.example`;
      await sql(
        w.t.store,
        "INSERT INTO accounts (id, uri, username, domain, url) VALUES (?, ?, 'a', ?, ?)",
        fillId(i),
        pad(`https://${domain}/users/${i}/`, 120, "u"),
        domain,
        pad(`https://${domain}/@a/`, 120, "p"),
      );
    }
    for (const id of MEDIA) {
      await sql(w.t.store, "UPDATE media_attachments SET description = ? WHERE id = ?", "\u{1F600}".repeat(10_000), id);
    }
    const text = Array.from({ length: count }, (_, i) => `@a@d${i}.example`).join(ZWJ);
    const posted = await answer(w.post({ status: text, visibility: "public", media_ids: MEDIA, language: "en" }));
    expect(posted.status).toBe(200);
    const [stored] = await storedActivities(w);
    expect(bytesOf(JSON.stringify(stored!.activity))).toBe(362_850);
  }, 120_000);
});
