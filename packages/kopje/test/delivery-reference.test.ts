import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LEASE_MS, retryDelay } from "../src/domain/deliveries";
import type { HostResolution } from "../src/federation/loader";
import { type DeliveryDeps, deliveryRound } from "../src/jobs/deliver";
import { endPolls } from "../src/jobs/scheduled";
import type { StoreStub } from "../src/platform/store-client";
import { createKeyring } from "../src/security/keyring";
import { type ApiHarness, bearer, json, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { LEGACY, signAsLegacy } from "./federation-helpers";
import { BUILD } from "./helpers";
import { mastodonActor } from "./inbox-helpers";
import { create, followed, localStatus, mastodonNote, nextId, setup, statusRow } from "./inbox-status-helpers";
import { QueueSim } from "./queue-sim";
import { deliveryDeps, quoteAccept } from "./quote-helpers";
import { community, post, remoteAccount, remoteFollows, type User } from "./status-helpers";

// By reference after 413 (domain/deliveries.ts bodyFor and referenceId, federation/delivery.ts postActivity): every
// copy is POSTed inline, and only an inbox's 413 to a Create or Update of a public or unlisted local Note sends the
// same copy once more, in the same attempt, with its object given by id, which the receiver fetches from /ap/o/:uuid
// (VIS-4). Misskey's inbox refuses a body over 64 KiB with 413. Each inbox here is a recording fetch with a script of
// answers; bodies carry U+0001, astral characters and `&`, and are measured in UTF-8 bytes.

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const ALICE_URI = "https://kopje.test/ap/users/alice";
const REMOTE_ORIGIN = "https://mastodon.example";
// Misskey 2026.11.0's inbox bodyLimit (ActivityPubServerService.ts): 413 above it.
const MISSKEY_LIMIT = 64 * 1024;
const utf8 = new TextEncoder();
const bytesOf = (text: string) => utf8.encode(text).byteLength;

afterEach(() => {
  vi.restoreAllMocks();
});

type Form = "cavage" | "rfc9421" | "unsigned";
type Kind = "inline" | "reference" | "other";
type Sent = { inbox: string; form: Form; kind: Kind; body: string; bytes: number; status: number };
type Script = (sent: Omit<Sent, "status">) => number | Promise<number>;

const formOf = (request: Request): Form =>
  request.headers.has("signature-input") ? "rfc9421" : request.headers.has("signature") ? "cavage" : "unsigned";

function kindOf(body: string): Kind {
  try {
    const object = (JSON.parse(body) as { object?: unknown }).object;
    return typeof object === "string"
      ? "reference"
      : typeof object === "object" && object !== null
        ? "inline"
        : "other";
  } catch {
    return "other";
  }
}

// Every POST, in order, answered by `script`.
function inboxes(script: Script) {
  const sent: Sent[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await request.text();
    const seen = { inbox: request.url, form: formOf(request), kind: kindOf(body), body, bytes: bytesOf(body) };
    const status = await script(seen);
    sent.push({ ...seen, status });
    return new Response(null, { status });
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

// Misskey's inbox: 413 for a body over its limit, else 202.
const misskey: Script = ({ bytes }) => (bytes > MISSKEY_LIMIT ? 413 : 202);
// An inbox that refuses every body that embeds its object, whatever its size.
const embedded: Script = ({ kind }) => (kind === "inline" ? 413 : 202);

const steps = (sent: Sent[]) => sent.map((s) => [s.form, s.kind, s.status]);

function roundDeps(store: StoreStub, fetch: typeof globalThis.fetch, now = () => NOW): DeliveryDeps {
  let n = 0;
  return {
    build: () => env.CF_VERSION_METADATA.id,
    store: () => store,
    now,
    fetch,
    resolveHost: () => Promise.resolve({ kind: "public" } as const),
    leaseToken: () => `lease-${++n}`,
  };
}

const testEnv = () => ({ ...env, USER_KEK: LEGACY.kek, QUEUE: new QueueSim().queue }) as unknown as Env;

function round(h: ApiHarness, fetch: typeof globalThis.fetch, deps: Partial<DeliveryDeps> = {}) {
  return deliveryRound(testEnv(), { ...roundDeps(h.store, fetch), ...deps });
}

type World = ApiHarness & { alice: User };

// alice, who signs with the legacy fixture key, and her remote followers at fans.example (a shared inbox), or at the
// servers given.
async function world(servers: readonly string[] = ["fans.example"]): Promise<World> {
  const h = await community(["alice"]);
  await signAsLegacy(h.store, h.users.alice.id);
  for (const [i, domain] of servers.entries()) {
    await remoteFollows(h.store, await remoteAccount(h.store, `fan${i}`, domain), h.users.alice.id);
  }
  return { ...h, alice: h.users.alice };
}

// Four uploads whose descriptions are 10,000 UTF-16 units each (U+0001, an astral character, `&`, then kanji): a
// Create of about 125 KB, as the issue's post.
const DESCRIPTION = `&\u0001\u{1F600}${"猫".repeat(9_996)}`;
const TEXT = `& \u{1F600} \u0001 ${"あ".repeat(490)}`;

async function uploads(w: World): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const id = String(900_000_000_000_000_000n + BigInt(i) + BigInt(Math.floor(Math.random() * 1e9)) * 10n);
    await sql(
      w.store,
      `INSERT INTO media_attachments (id, account_id, type, url, content_type, processed, gc_at, created_at,
				description, blurhash)
			VALUES (?1, ?2, 'image', 'https://kopje.test/media/' || ?1 || '.png', 'image/png', 1, ?3, ?4, ?5,
				'LEHV6nWB2yk8pyo0adR*.7kCMdnj')`,
      id,
      w.alice.id,
      new Date(Date.now() + 86_400_000).toISOString(),
      new Date(Date.now()).toISOString(),
      DESCRIPTION,
    );
    ids.push(id);
  }
  return ids;
}

// A post of about 125 KB.
async function large(w: World, extra: Record<string, unknown> = {}) {
  return post(w, w.alice, { status: TEXT, media_ids: await uploads(w), ...extra });
}

type Row = {
  inbox: string;
  type: string;
  state: string;
  attempts: number;
  last_status: number | null;
  last_error: string | null;
  next_attempt_at: number;
};

function rows(store: StoreStub): Promise<Row[]> {
  return sql<Row>(
    store,
    `SELECT d.inbox_url AS inbox, json_extract(o.body, '$.activity.type') AS type, d.state, d.attempts, d.last_status,
			d.last_error, d.next_attempt_at
		FROM deliveries d JOIN outbound_activities o ON o.id = d.activity_id ORDER BY d.id`,
  );
}

// The stored activities, as confirmDelivery reads them (json_extract of the intent's body).
async function stored(store: StoreStub): Promise<{ id: number; type: string; activity: string }[]> {
  return sql(
    store,
    `SELECT id, json_extract(body, '$.activity.type') AS type, json_extract(body, '$.activity') AS activity
		FROM outbound_activities ORDER BY id`,
  );
}

// The reference form of an inline body: the same members, its object replaced by its id.
function referenceOf(inline: string): string {
  const parsed = JSON.parse(inline) as { object: { id: string } };
  return JSON.stringify({ ...parsed, object: parsed.object.id });
}

const gaveUp413 = { state: "gave_up", attempts: 1, last_status: 413, last_error: "HTTP 413" };

describe("an inbox that accepts the inline body (AC7)", () => {
  it("R1: gets one POST, the stored activity byte for byte", async () => {
    const w = await world();
    await large(w);
    const [create] = await stored(w.store);
    expect(bytesOf(create!.activity)).toBeGreaterThan(120_000);
    const { fetch, sent } = inboxes(() => 202);
    expect(await round(w, fetch)).toMatchObject({ settled: ["delivered"] });
    expect(steps(sent)).toEqual([["cavage", "inline", 202]]);
    expect(sent[0]!.body).toBe(create!.activity);
    expect(await rows(w.store)).toEqual([]);
  });
});

describe("an inbox that answers 413 (Misskey's past 64 KiB)", () => {
  it("R2: receives a public Create once more, in the same attempt, with the Note by id", async () => {
    const w = await world();
    const status = await large(w);
    const events: string[] = [];
    const { fetch, sent } = inboxes((s) => {
      events.push(`POST ${s.kind}`);
      return misskey(s);
    });
    const store = recording(w.store, events);
    expect(await round(w, fetch, { store: () => store })).toMatchObject({ claimed: 1, settled: ["delivered"] });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 202],
    ]);
    const [inline, reference] = sent;
    expect(inline!.inbox).toBe("https://fans.example/inbox");
    expect(reference!.inbox).toBe("https://fans.example/inbox");
    expect(inline!.bytes).toBeGreaterThan(MISSKEY_LIMIT);
    expect(JSON.parse(reference!.body)).toMatchObject({ type: "Create", actor: ALICE_URI, object: status.uri });
    expect(reference!.body).toBe(referenceOf(inline!.body));
    expect(reference!.bytes).toBeLessThan(inline!.bytes);
    // Each POST is confirmed right before it (VIS-30).
    expect(events).toEqual([
      "claimDeliveries",
      "confirmDelivery",
      "POST inline",
      "confirmDelivery",
      "POST reference",
      "completeDelivery",
    ]);
    expect(await rows(w.store)).toEqual([]);
    // The delivered Create records its receipt, so a later Delete reaches that inbox.
    expect(await sql(w.store, "SELECT inbox_url FROM outbound_receipts WHERE status_id = ?", status.id)).toEqual([
      { inbox_url: "https://fans.example/inbox" },
    ]);
  });

  it("R3: receives an unlisted Create by reference, its Note public in cc only", async () => {
    const w = await world();
    const status = await large(w, { visibility: "unlisted" });
    const { fetch, sent } = inboxes(misskey);
    expect(await round(w, fetch)).toMatchObject({ settled: ["delivered"] });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 202],
    ]);
    const note = (JSON.parse(sent[0]!.body) as { object: { to: string[]; cc: string[] } }).object;
    expect(note.to).not.toContain(PUBLIC);
    expect(note.cc).toContain(PUBLIC);
    expect(JSON.parse(sent[1]!.body)).toMatchObject({ object: status.uri });
  });

  it("R4: sends a personal copy's reference with its addressee still in to", async () => {
    const w = await world([]);
    const carol = await remoteAccount(w.store, "carol", "carol.example");
    const parent = await seedRemoteStatus(w, carol);
    const reply = await large(w, { in_reply_to_id: parent });
    const [create] = await stored(w.store);
    const { fetch, sent } = inboxes(misskey);
    expect(await round(w, fetch)).toMatchObject({ settled: ["delivered"] });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 202],
    ]);
    const carolUri = "https://carol.example/users/carol";
    expect(sent.map((s) => s.inbox)).toEqual([`${carolUri}/inbox`, `${carolUri}/inbox`]);
    const [inline, reference] = sent.map((s) => JSON.parse(s.body) as { to: string[]; object: unknown });
    // The stored Create does not name carol; her copy does, and so does its reference.
    expect(create!.activity).not.toContain(carolUri);
    expect(inline!.to).toContain(carolUri);
    expect(reference!.to).toContain(carolUri);
    expect(reference!.object).toBe(reply.uri);
    expect(sent[1]!.body).toBe(referenceOf(sent[0]!.body));
  });

  it.each(["private", "direct", "limited"])("R5: gives a %s post up with 413, after one POST", async (visibility) => {
    const w = await world();
    await remoteAccount(w.store, "carol", "carol.example");
    const status = await large(w, {
      status: `@carol@carol.example & \u{1F600} \u0001 ${"あ".repeat(470)}`,
      visibility: visibility === "limited" ? "direct" : visibility,
    });
    if (visibility === "limited") {
      // A converted row: the status is limited, its recorded Create addresses its mentions only.
      await sql(w.store, "UPDATE statuses SET visibility = 'limited' WHERE id = ?", status.id);
    }
    const { fetch, sent } = inboxes(misskey);
    await round(w, fetch);
    expect(sent.length).toBeGreaterThan(0);
    expect(await rows(w.store)).toHaveLength(sent.length);
    for (const s of sent) {
      expect([s.form, s.kind, s.status]).toEqual(["cavage", "inline", 413]);
    }
    for (const row of await rows(w.store)) {
      expect(row).toMatchObject({ type: "Create", ...gaveUp413 });
    }
  });

  it("R5: settles an ineligible 413 as before, near the deadline and with a host check that would refuse", async () => {
    const w = await world();
    await large(w, { visibility: "private" });
    let clock = NOW;
    let checks = 0;
    const resolveHost = (): Promise<HostResolution> =>
      Promise.resolve(++checks > 1 ? { kind: "private" } : { kind: "public" });
    const { fetch, sent } = inboxes((s) => {
      clock = NOW + LEASE_MS - 10_000;
      return misskey(s);
    });
    expect(await round(w, fetch, { now: () => clock, resolveHost })).toMatchObject({ settled: ["gave_up"] });
    expect(steps(sent)).toEqual([["cavage", "inline", 413]]);
    expect(checks).toBe(1);
    expect(await rows(w.store)).toEqual([expect.objectContaining(gaveUp413)]);
  });
});

// Every Store call, in order, into `events`.
function recording(store: StoreStub, events: string[]): StoreStub {
  return new Proxy(store, {
    get: (target, name) => {
      const value = Reflect.get(target, name) as unknown;
      return typeof value === "function"
        ? (...args: unknown[]) => {
            events.push(String(name));
            return (target as unknown as Record<string, (...a: unknown[]) => unknown>)[String(name)]!(...args);
          }
        : value;
    },
  });
}

async function seedRemoteStatus(w: World, accountId: string): Promise<string> {
  const id = "800000000000000001";
  await sql(
    w.store,
    `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
		VALUES (?, 'https://carol.example/statuses/1', ?, 'public', '<p>parent</p>', ?)`,
    id,
    accountId,
    new Date(NOW - 60_000).toISOString(),
  );
  return id;
}

describe("the POSTs of one attempt (R8: at most three)", () => {
  it("sends cavage 413, cavage reference 401, then the reference signed with RFC 9421", async () => {
    const w = await world();
    await large(w);
    const { fetch, sent } = inboxes((s) => (s.kind === "inline" ? 413 : s.form === "cavage" ? 401 : 202));
    expect(await round(w, fetch)).toMatchObject({ settled: ["delivered"] });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 401],
      ["rfc9421", "reference", 202],
    ]);
    expect(sent[2]!.body).toBe(sent[1]!.body);
  });

  it("stops after cavage 401, RFC 9421 413 and an RFC 9421 reference answered 401, and starts inline next time", async () => {
    const w = await world();
    await large(w);
    const script: Script = (s) => (s.form === "cavage" ? 401 : s.kind === "inline" ? 413 : 401);
    const { fetch, sent } = inboxes(script);
    expect(await round(w, fetch)).toMatchObject({ settled: ["retry"], nextDueAt: NOW + retryDelay(1) });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 401],
      ["rfc9421", "inline", 413],
      ["rfc9421", "reference", 401],
    ]);
    expect(await rows(w.store)).toEqual([
      expect.objectContaining({
        state: "pending",
        attempts: 1,
        last_status: 401,
        next_attempt_at: NOW + retryDelay(1),
      }),
    ]);
    await round(w, fetch, { now: () => NOW + retryDelay(1) });
    expect(steps(sent.slice(3))).toEqual([
      ["cavage", "inline", 401],
      ["rfc9421", "inline", 413],
      ["rfc9421", "reference", 401],
    ]);
  });
});

describe("the reference POST's confirmation (R9, VIS-30)", () => {
  it("drops the row when the sender is suspended between the 413 and the reference", async () => {
    const w = await world();
    await large(w);
    const { fetch, sent } = inboxes(async (s) => {
      await suspend(w);
      return misskey(s);
    });
    expect(await round(w, fetch)).toMatchObject({ settled: ["dropped"] });
    expect(steps(sent)).toEqual([["cavage", "inline", 413]]);
    expect(await sql(w.store, "SELECT id FROM deliveries")).toEqual([]);
  });

  it("drops the row when the sender is suspended between the reference's 401 and its RFC 9421 retry", async () => {
    const w = await world();
    await large(w);
    const { fetch, sent } = inboxes(async (s) => {
      if (s.kind === "reference") {
        await suspend(w);
        return 401;
      }
      return 413;
    });
    expect(await round(w, fetch)).toMatchObject({ settled: ["dropped"] });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 401],
    ]);
  });

  it("sends the reference of a status deleted meanwhile, whose Note then answers 404", async () => {
    const w = await world();
    const status = await large(w);
    const { fetch, sent } = inboxes(async (s) => {
      if (s.kind === "inline") {
        const deleted = await w.request(`/api/v1/statuses/${status.id}`, bearer(w.alice.token, { method: "DELETE" }));
        expect(deleted.status).toBe(200);
      }
      return misskey(s);
    });
    expect(await round(w, fetch)).toMatchObject({ settled: ["delivered"] });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 202],
    ]);
    const response = await w.request(new URL(status.uri as string).pathname, AP_GET);
    expect(response.status).toBe(404);
  });

  it("sends no reference once the host check refuses before it, and retries", async () => {
    const w = await world();
    await large(w);
    let checks = 0;
    const resolveHost = (): Promise<HostResolution> =>
      Promise.resolve(++checks > 1 ? { kind: "private" } : { kind: "public" });
    const { fetch, sent } = inboxes(misskey);
    expect(await round(w, fetch, { resolveHost })).toMatchObject({ settled: ["retry"] });
    expect(steps(sent)).toEqual([["cavage", "inline", 413]]);
    expect(checks).toBe(2);
    expect(await rows(w.store)).toEqual([
      expect.objectContaining({ state: "pending", last_status: null, last_error: "refused or unresolved host" }),
    ]);
  });
});

async function suspend(w: World): Promise<void> {
  await sql(
    w.store,
    "UPDATE local_accounts SET suspended_at = ? WHERE account_id = ?",
    new Date(NOW).toISOString(),
    w.alice.id,
  );
}

const AP_GET = { headers: { accept: "application/activity+json" } };

describe("the reference's answer (R10, R11)", () => {
  it("gives up when the reference is answered 413 too", async () => {
    const w = await world();
    await large(w);
    const { fetch, sent } = inboxes(() => 413);
    expect(await round(w, fetch)).toMatchObject({ settled: ["gave_up"] });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 413],
    ]);
    expect(await rows(w.store)).toEqual([expect.objectContaining(gaveUp413)]);
  });

  it("retries a reference answered 503, and the next attempt starts inline again", async () => {
    const w = await world();
    await large(w);
    let down = true;
    const { fetch, sent } = inboxes((s) => (s.kind === "inline" ? 413 : down ? 503 : 202));
    expect(await round(w, fetch)).toMatchObject({ settled: ["retry"] });
    expect(await rows(w.store)).toEqual([
      expect.objectContaining({
        state: "pending",
        attempts: 1,
        last_status: 503,
        last_error: "HTTP 503",
        next_attempt_at: NOW + retryDelay(1),
      }),
    ]);
    down = false;
    expect(await round(w, fetch, { now: () => NOW + retryDelay(1) })).toMatchObject({ settled: ["delivered"] });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 503],
      ["cavage", "inline", 413],
      ["cavage", "reference", 202],
    ]);
  });

  it("R11: fails as transient when the 413 leaves no time for the reference", async () => {
    const w = await world();
    await large(w);
    let clock = NOW;
    const { fetch, sent } = inboxes((s) => {
      // The clock passes the deadline (the lease less its completion margin) while the 413 is answered; no timer
      // fires, so the outcome is the budget's, not a timeout's.
      clock = NOW + LEASE_MS - 10_000;
      return misskey(s);
    });
    expect(await round(w, fetch, { now: () => clock })).toMatchObject({ settled: ["retry"] });
    expect(steps(sent)).toEqual([["cavage", "inline", 413]]);
    expect(await rows(w.store)).toEqual([
      expect.objectContaining({ state: "pending", last_status: null, last_error: "lease budget exhausted" }),
    ]);
  });
});

describe("the stored intent (R14) and rows given up before the upgrade (R15)", () => {
  it("R14: keeps the Note embedded in the stored Create while its reference is sent", async () => {
    const w = await world();
    await large(w);
    const seen: string[] = [];
    const { fetch } = inboxes(async (s) => {
      if (s.kind === "reference") {
        const [create] = await stored(w.store);
        seen.push(kindOf(create!.activity));
      }
      return misskey(s);
    });
    expect(await round(w, fetch)).toMatchObject({ settled: ["delivered"] });
    expect(seen).toEqual(["inline"]);
  });

  it("R15: sends a row given up with 413 inline, then by reference, once the operator retries it", async () => {
    const w = await world();
    const status = await large(w);
    // What the release before this one left: the 413 given up.
    const before = inboxes(() => 403);
    expect(await round(w, before.fetch)).toMatchObject({ settled: ["gave_up"] });
    await sql(w.store, "UPDATE deliveries SET last_status = 413, last_error = 'HTTP 413'");
    const [row] = await sql<{ id: string }>(w.store, "SELECT CAST(id AS TEXT) AS id FROM deliveries");
    expect(await w.store.retryDeliveries(BUILD, { ids: [row!.id], now: NOW })).toMatchObject({ retried: 1 });
    const { fetch, sent } = inboxes(misskey);
    expect(await round(w, fetch)).toMatchObject({ settled: ["delivered"] });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 202],
    ]);
    expect(JSON.parse(sent[1]!.body)).toMatchObject({ object: status.uri });
  });
});

// The stored Create of the post rewritten as `edit` (SQL over its intent's body) says, as a restored or converted row
// may hold it.
async function restored(w: World, edit: string, ...params: SqlStorageValue[]): Promise<void> {
  const changed = await sql(w.store, `UPDATE outbound_activities SET body = ${edit} RETURNING id`, ...params);
  expect(changed).toHaveLength(1);
}

const at413 = () => 413;

// One round of a post whose stored Create `edit` rewrote, every inline body answered 413 (and a reference 202): the
// sent POSTs and the rows left.
async function refused(w: World, script: Script, edit: string, ...params: SqlStorageValue[]) {
  await restored(w, edit, ...params);
  const { fetch, sent } = inboxes(script);
  await round(w, fetch);
  return { sent: steps(sent), rows: await rows(w.store) };
}

const SAME_ORIGIN_IDS = [
  "https://kopje.test/statuses/1",
  "https://kopje.test/ap/o/a/b",
  "https://kopje.test/ap/o/x?y",
  "https://kopje.test/ap/o/x#f",
  "https://kopje.test/ap/o/a_b",
  `https://kopje.test/ap/o/${"a".repeat(65)}`,
];

describe("R6: each condition of the reference form on its own", () => {
  it.each<[string, string, SqlStorageValue[]]>([
    ["an Add embedding the Note", "json_set(body, '$.activity.type', 'Add')", []],
    ["an immutable Create", "json_set(body, '$.immutable', json('true'))", []],
    [
      "an Update embedding a Person",
      "json_set(body, '$.activity.type', 'Update', '$.activity.object.type', 'Person')",
      [],
    ],
    ["a Note attributed to another actor", "json_set(body, '$.activity.object.attributedTo', ?)", [`${ALICE_URI}x`]],
    ["a Note on another origin", "json_set(body, '$.activity.object.id', ?)", ["https://other.example/ap/o/x"]],
    ...SAME_ORIGIN_IDS.map((id): [string, string, SqlStorageValue[]] => [
      `a Note whose id is ${id}`,
      "json_set(body, '$.activity.object.id', ?)",
      [id],
    ]),
    [
      "an http actor (its Note's id and attribution on its origin)",
      `json_set(body, '$.activity.actor', 'http://kopje.test/ap/users/alice',
				'$.activity.object.attributedTo', 'http://kopje.test/ap/users/alice',
				'$.activity.object.id', 'http://kopje.test/ap/o/x')`,
      [],
    ],
  ])("gives %s up with 413, after one POST", async (_, edit, params) => {
    const w = await world();
    await large(w);
    expect(await refused(w, misskey, edit, ...params)).toEqual({
      sent: [["cavage", "inline", 413]],
      rows: [expect.objectContaining({ ...gaveUp413 })],
    });
  });

  it("sends a Note whose id is 64 characters by reference (the control of the 65)", async () => {
    const w = await world();
    await large(w);
    expect(
      await refused(
        w,
        misskey,
        "json_set(body, '$.activity.object.id', ?)",
        `https://kopje.test/ap/o/${"a".repeat(64)}`,
      ),
    ).toEqual({
      sent: [
        ["cavage", "inline", 413],
        ["cavage", "reference", 202],
      ],
      rows: [],
    });
  });

  it("gives a private Note up with 413 though a restored row's addressee is Public", async () => {
    const w = await world();
    await large(w, { visibility: "private" });
    // The addressee joins the copy's to and its Note's: eligibility is judged before, on the stored activity.
    expect(await sql(w.store, "UPDATE deliveries SET addressee = ? RETURNING id", PUBLIC)).toHaveLength(1);
    const { fetch, sent } = inboxes(misskey);
    await round(w, fetch);
    expect(steps(sent)).toEqual([["cavage", "inline", 413]]);
    expect((JSON.parse(sent[0]!.body) as { object: { to: string[] } }).object.to).toContain(PUBLIC);
    expect(await rows(w.store)).toEqual([expect.objectContaining(gaveUp413)]);
  });

  it("gives a QuoteRequest up with 413, after one POST", async () => {
    const w = await world([]);
    const carol = await remoteAccount(w.store, "carol", "carol.example");
    const quoted = await seedRemoteStatus(w, carol);
    // Anyone may quote it (Mastodon's automatic approval of public, in the high 16 bits).
    await sql(w.store, "UPDATE statuses SET quote_policy = ? WHERE id = ?", 2 << 16, quoted);
    await post(w, w.alice, { status: "look", quoted_status_id: quoted });
    const types = (await stored(w.store)).map((a) => a.type);
    expect(types).toContain("QuoteRequest");
    const { fetch, sent } = inboxes(at413);
    for (let i = 0; i < types.length; i++) {
      await round(w, fetch);
    }
    const requests = sent.filter((s) => (JSON.parse(s.body) as { type: string }).type === "QuoteRequest");
    // A QuoteRequest names its object by id already.
    expect(steps(requests)).toEqual([["cavage", "reference", 413]]);
    expect((await rows(w.store)).filter((r) => r.type === "QuoteRequest")).toEqual([
      expect.objectContaining(gaveUp413),
    ]);
  });
});

describe("R7: a copy that cannot be read keeps its 413, and nothing throws", () => {
  it.each<[string, string]>([
    ["an object that is an array", "json_set(body, '$.activity.object', json('[1]'))"],
    ["an object that is a number", "json_set(body, '$.activity.object', 5)"],
    ["an object that is null", "json_set(body, '$.activity.object', json('null'))"],
    ["a Note without an id", "json_remove(body, '$.activity.object.id')"],
    ["a null actor", "json_set(body, '$.activity.actor', json('null'))"],
    [
      "an actor and attribution that are not URLs",
      "json_set(body, '$.activity.actor', 'not a url', '$.activity.object.attributedTo', 'not a url')",
    ],
    [
      // It names the Public collection, so the copy is parsed for a reference form, which fails.
      "an activity that is not JSON",
      `json_set(body, '$.activity', '{"type":"Create","to":["${PUBLIC}"],"object":{"id":' || hex(zeroblob(40000)))`,
    ],
  ])("%s", async (_, edit) => {
    const w = await world();
    await large(w);
    const errors = vi.spyOn(console, "error");
    expect(await refused(w, at413, edit)).toEqual({
      sent: [["cavage", expect.any(String), 413]],
      rows: [expect.objectContaining({ ...gaveUp413 })],
    });
    expect(errors).not.toHaveBeenCalled();
  });

  it("a restored body that JSON.stringify would spell longer keeps its spelling, and its reference is smaller", async () => {
    const w = await world();
    const status = await post(w, w.alice, { status: "short & \u{1F600}" });
    // 1e20 is spelled 100000000000000000000 once parsed and stringified: a reference serialized from the parse would
    // grow past the inline copy; the stored text with its object replaced does not.
    const numbers = `[${Array.from({ length: 500 }, () => "1e20").join(",")}]`;
    await restored(w, "json_set(body, '$.activity.n', json(?))", numbers);
    const [create] = await stored(w.store);
    expect(create!.activity).toContain("1e20,1e20");
    const inline = bytesOf(create!.activity);
    expect(bytesOf(JSON.stringify({ ...(JSON.parse(create!.activity) as object), object: "x" }))).toBeGreaterThan(
      inline,
    );
    const { fetch, sent } = inboxes(at413);
    await round(w, fetch);
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 413],
    ]);
    expect(sent[1]!.body).toContain("1e20,1e20");
    expect(sent[1]!.bytes).toBeLessThan(sent[0]!.bytes);
    expect(JSON.parse(sent[1]!.body)).toMatchObject({ object: status.uri });
    expect(await rows(w.store)).toEqual([expect.objectContaining(gaveUp413)]);
  });
});

// An edit of a large post that keeps its uploads.
function edit(status: Record<string, unknown>) {
  return {
    status: `${TEXT.slice(0, -10)} edited`,
    media_ids: (status.media_attachments as { id: string }[]).map((m) => m.id),
  };
}

// Rounds until nothing is claimed (at most `limit`).
async function drain(w: World, fetch: typeof globalThis.fetch, limit = 6): Promise<void> {
  for (let i = 0; i < limit; i++) {
    if ((await round(w, fetch)).claimed === 0) {
      return;
    }
  }
  throw new Error("the deliveries did not drain");
}

// The POSTs of one activity type, as [inbox, kind, status].
const ofType = (sent: Sent[], type: string) =>
  sent.filter((s) => (JSON.parse(s.body) as { type: string }).type === type).map((s) => [s.inbox, s.kind, s.status]);

describe("R12: the other Creates and Updates of a Note", () => {
  it("an edit's Update", async () => {
    const w = await world();
    const status = await large(w);
    const { fetch, sent } = inboxes(misskey);
    await drain(w, fetch);
    const edited = await w.request(
      `/api/v1/statuses/${status.id}`,
      bearer(w.alice.token, json(edit(status), { method: "PUT" })),
    );
    expect(edited.status).toBe(200);
    await drain(w, fetch);
    expect(ofType(sent, "Update")).toEqual([
      ["https://fans.example/inbox", "inline", 413],
      ["https://fans.example/inbox", "reference", 202],
    ]);
    expect(JSON.parse(sent.at(-1)!.body)).toMatchObject({ type: "Update", object: status.uri });
  });

  it("a poll's Update when the cron closes it", async () => {
    const w = await world();
    const status = await post(w, w.alice, {
      status: "which? & \u{1F600}",
      poll: { options: ["x", "y"], expires_in: 3600 },
    });
    const { fetch, sent } = inboxes(embedded);
    await drain(w, fetch);
    await sql(w.store, "UPDATE polls SET expires_at = ?", new Date(NOW - 60_000).toISOString());
    await endPolls(testEnv(), { build: () => BUILD, now: () => NOW, store: () => w.store, doorbell: vi.fn() });
    await drain(w, fetch);
    expect(ofType(sent, "Update")).toEqual([
      ["https://fans.example/inbox", "inline", 413],
      ["https://fans.example/inbox", "reference", 202],
    ]);
    const update = sent.find((s) => s.kind === "inline" && (JSON.parse(s.body) as { type: string }).type === "Update");
    expect(JSON.parse(update!.body)).toMatchObject({ object: { type: "Question", id: status.uri } });
  });

  it("a quote policy change's Update", async () => {
    const w = await world();
    const status = await large(w);
    const { fetch, sent } = inboxes(misskey);
    await drain(w, fetch);
    const changed = await w.request(
      `/api/v1/statuses/${status.id}/interaction_policy`,
      bearer(w.alice.token, json({ quote_approval_policy: "nobody" }, { method: "PUT" })),
    );
    expect(changed.status).toBe(200);
    await drain(w, fetch);
    expect(ofType(sent, "Update")).toEqual([
      ["https://fans.example/inbox", "inline", 413],
      ["https://fans.example/inbox", "reference", 202],
    ]);
  });

  it("a quote stamp's Update, when the quoted author accepts", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const theirs = mastodonNote(bob, { interactionPolicy: { canQuote: { automaticApproval: [PUBLIC] } } });
    expect(await t.post(bob, create(bob, theirs))).toBe(202);
    const quoted = await statusRow(t.store, theirs.id);
    const mine = await localStatus(t, { status: "look & \u{1F600}", quoted_status_id: quoted!.id });
    const { fetch, sent } = inboxes(embedded);
    const rounds = async () => {
      const deps = deliveryDeps(
        () => t.store,
        fetch,
        () => NOW,
        `stamp-${sent.length}`,
      );
      for (let i = 0; i < 10; i++) {
        if ((await deliveryRound(t.env, deps)).claimed === 0) {
          return;
        }
      }
      throw new Error("the deliveries did not drain");
    };
    await rounds();
    const stamp = `${bob.uri}/quote_authorizations/${nextId()}`;
    expect(await t.post(bob, quoteAccept(bob, mine.uri, stamp))).toBe(202);
    await rounds();
    const updates = sent.filter((s) => /#updates\/quote-(?!policy)/.test((JSON.parse(s.body) as { id: string }).id));
    expect(updates.map((s) => [s.inbox, s.kind, s.status])).toEqual([
      [`${bob.uri}/inbox`, "inline", 413],
      [`${bob.uri}/inbox`, "reference", 202],
    ]);
    // The quoted author's own copy at its personal inbox, which names it.
    expect(JSON.parse(updates[0]!.body)).toMatchObject({ object: { quoteAuthorization: stamp } });
    expect((JSON.parse(updates[1]!.body) as { to: string[] }).to).toContain(bob.uri);
    expect(JSON.parse(updates[1]!.body)).toMatchObject({ type: "Update", object: mine.uri });
  });

  it("the companion Create an edit sends a server that has no receipt", async () => {
    const w = await world();
    const status = await large(w);
    const { fetch, sent } = inboxes(misskey);
    await drain(w, fetch);
    await remoteFollows(w.store, await remoteAccount(w.store, "late", "late.example"), w.alice.id);
    const edited = await w.request(
      `/api/v1/statuses/${status.id}`,
      bearer(w.alice.token, json(edit(status), { method: "PUT" })),
    );
    expect(edited.status).toBe(200);
    await drain(w, fetch);
    const late = sent.filter((s) => s.inbox === "https://late.example/inbox");
    expect(late.map((s) => [(JSON.parse(s.body) as { type: string }).type, s.kind, s.status])).toEqual([
      ["Create", "inline", 413],
      ["Create", "reference", 202],
      ["Update", "inline", 413],
      ["Update", "reference", 202],
    ]);
  });
});

// Misskey 2026.11.0's fetch (ApRequestService, HttpRequestService) and Mastodon 4.7's (JsonLdHelper).
const ACCEPTS = {
  misskey: 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
  // Mastodon 4.7.5's Dereferencer (dereferencer.rb:47).
  mastodon: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams", application/activity+json',
};

// A GET of `uri` from this instance, with `accept`, signed by a remote key (carol's) or not.
async function dereference(w: World, uri: string, accept: string, signed: boolean) {
  let headers = new Headers({ accept });
  if (signed) {
    const signer = await createKeyring(LEGACY.kek).signerFor({
      ...LEGACY,
      keyId: new URL("https://carol.example/users/carol#main-key"),
    });
    headers = (await signer.sign(new Request(uri, { headers }))).headers;
    expect(headers.get("signature")).not.toBeNull();
  }
  const url = new URL(uri);
  return w.request(`${url.pathname}${url.search}`, { headers });
}

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? (value as unknown[]) : value === undefined ? [] : [value];

type Fetched = { response: string; note: Record<string, unknown> };

// The reference's object fetched as Misskey and Mastodon fetch it, signed and unsigned: each answer as the receiver
// reads it, which is the same for all four.
async function fetchedFour(w: World, reference: string): Promise<Fetched> {
  const object = (JSON.parse(reference) as { object: string }).object;
  const answers: Fetched[] = [];
  for (const accept of Object.values(ACCEPTS)) {
    for (const signed of [false, true]) {
      const response = await dereference(w, object, accept, signed);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^application\/activity\+json/);
      const text = await response.text();
      answers.push({ response: text, note: JSON.parse(text) as Record<string, unknown> });
    }
  }
  for (const answer of answers.slice(1)) {
    expect(answer.note).toEqual(answers[0]!.note);
  }
  const note = answers[0]!.note;
  expect(note.id).toBe(object);
  expect(listOf(note["@context"])).toContain("https://www.w3.org/ns/activitystreams");
  return answers[0]!;
}

describe("R13: the Note a reference names dereferences", () => {
  it("as the Note the inline Create carried, its attachments' descriptions in full", async ({ annotate }) => {
    const w = await world();
    await large(w);
    const { fetch, sent } = inboxes(misskey);
    await round(w, fetch);
    const [inline, reference] = sent;
    const { response, note } = await fetchedFour(w, reference!.body);
    const carried = (JSON.parse(inline!.body) as { object: Record<string, unknown> }).object;
    expect(note.type).toBe("Note");
    expect(note.attributedTo).toBe(ALICE_URI);
    expect(listOf(note.to)).toEqual(listOf(carried.to));
    expect(listOf(note.cc)).toEqual(listOf(carried.cc));
    expect(note.content).toBe(carried.content);
    const names = listOf(note.attachment).map((a) => (a as { name?: unknown }).name);
    expect(names).toEqual([DESCRIPTION, DESCRIPTION, DESCRIPTION, DESCRIPTION]);
    await annotate(
      `GET /ap/o answer ${bytesOf(response)} B; stored object ${bytesOf(JSON.stringify(carried))} B; inline Create ${inline!.bytes} B; reference ${reference!.bytes} B`,
    );
  });

  it("as the Question a poll's Update carried, its options and tallies", async () => {
    const w = await world();
    await post(w, w.alice, { status: "which? & \u{1F600}", poll: { options: ["x", "y"], expires_in: 3600 } });
    const { fetch, sent } = inboxes(embedded);
    await drain(w, fetch);
    await sql(w.store, "UPDATE polls SET expires_at = ?, tallies = '[3,1]'", new Date(NOW - 60_000).toISOString());
    await endPolls(testEnv(), { build: () => BUILD, now: () => NOW, store: () => w.store, doorbell: vi.fn() });
    await drain(w, fetch);
    const update = sent.filter((s) => (JSON.parse(s.body) as { type: string }).type === "Update");
    expect(update.map((s) => s.kind)).toEqual(["inline", "reference"]);
    const { note } = await fetchedFour(w, update[1]!.body);
    const carried = (JSON.parse(update[0]!.body) as { object: Record<string, unknown> }).object;
    expect(note.type).toBe("Question");
    expect(note.attributedTo).toBe(ALICE_URI);
    expect(note.content).toBe(carried.content);
    expect(note.oneOf).toEqual(carried.oneOf);
    expect(listOf(note.oneOf).map((o) => (o as { replies: { totalItems: number } }).replies.totalItems)).toEqual([
      3, 1,
    ]);
    expect(note.closed).toBe(carried.closed);
  });
});

describe("R16: a Kopje inbox", () => {
  it("stores a reference Create from the Note it fetches", async () => {
    const w = await world();
    const status = await large(w);
    const { fetch, sent } = inboxes(misskey);
    await round(w, fetch);
    const reference = sent[1]!.body;
    const { response } = await fetchedFour(w, reference);
    // The sender, as another Kopje instance at mastodon.example: the same bodies on its origin.
    const elsewhere = (text: string) => text.replaceAll("https://kopje.test", REMOTE_ORIGIN);
    const t = await setup();
    const actor = await mastodonActor(t.web, "alice", {
      origin: REMOTE_ORIGIN,
      uri: `${REMOTE_ORIGIN}/ap/users/alice`,
    });
    await followed(t, actor);
    const uri = elsewhere(status.uri as string);
    t.web.serveRaw(uri, elsewhere(response));
    expect(await t.post(actor, elsewhere(reference))).toBe(202);
    expect(t.web.fetched).toContain(uri);
    const row = await statusRow(t.store, uri);
    expect(row).toMatchObject({ visibility: "public" });
    expect(row!.content).toContain("あ".repeat(490));
    const media = await sql<{ description: string }>(
      t.store,
      "SELECT m.description FROM media_attachments m JOIN statuses s ON s.id = m.status_id WHERE s.uri = ?",
      uri,
    );
    expect(media.map((m) => m.description)).toEqual([DESCRIPTION, DESCRIPTION, DESCRIPTION, DESCRIPTION]);
  });
});

describe("a restored body's spelling", () => {
  it.each(["public", "unlisted"])("references a restored %s Note whose Public URI is escaped", async (visibility) => {
    const w = await world();
    const status = await large(w, { visibility });
    const [original] = await stored(w.store);
    const escaped = original!.activity.replaceAll("#Public", "#\\u0050ublic");
    await restored(w, "json_set(body, '$.activity', json(?))", escaped);
    expect((await stored(w.store))[0]!.activity).not.toContain("activitystreams#Public");
    const { fetch, sent } = inboxes(misskey);
    expect(await round(w, fetch)).toMatchObject({ settled: ["delivered"] });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 202],
    ]);
    expect(JSON.parse(sent[1]!.body)).toMatchObject({ object: status.uri });
  });

  it("keeps every member but the object as written, a number past JavaScript's safe integers included", async () => {
    const w = await world();
    const status = await large(w);
    await restored(w, "json_set(body, '$.activity.n', json(?))", "9007199254740993");
    const { fetch, sent } = inboxes(misskey);
    expect(await round(w, fetch)).toMatchObject({ settled: ["delivered"] });
    const [inline, reference] = sent;
    expect(inline!.body).toContain('"n":9007199254740993');
    expect(reference!.body).toContain('"n":9007199254740993');
    // The reference is the inline text with its object's value replaced, nothing else.
    const object = JSON.stringify((JSON.parse(inline!.body) as { object: unknown }).object);
    expect(inline!.body).toContain(object);
    expect(reference!.body).toBe(inline!.body.replace(object, JSON.stringify(status.uri)));
  });
});

describe("a restored body SQLite reads otherwise than JSON.parse", () => {
  // The stored activity's text with `member` written first: a decoy that SQLite's `$.object` reaches, longer than
  // the id that would replace it, so the reference would be smaller.
  async function decoyed(w: World, member: string): Promise<void> {
    const [body] = await sql<{ body: string }>(w.store, "SELECT body FROM outbound_activities");
    expect(body!.body.split('"activity":{')).toHaveLength(2);
    await sql(
      w.store,
      `UPDATE outbound_activities SET body = replace(body, '"activity":{', '"activity":{' || ? || ',') RETURNING id`,
      `${member}:${JSON.stringify("d".repeat(300))}`,
    );
    const [create] = await stored(w.store);
    expect(create!.activity).toContain(member);
  }

  it.each([
    ["a duplicate object key, whose first SQLite takes and JSON.parse the last", '"object"'],
    ["an object key with an escaped NUL, which SQLite reads as object", '"object\\u0000x"'],
  ])("gives %s up with 413, after one POST", async (_, member) => {
    const w = await world();
    await large(w);
    await decoyed(w, member);
    const { fetch, sent } = inboxes(misskey);
    await round(w, fetch);
    expect(steps(sent)).toEqual([["cavage", "inline", 413]]);
    expect(await rows(w.store)).toEqual([expect.objectContaining(gaveUp413)]);
  });

  it("sends an activity that is a JSON number as its text, and gives it up with 413", async () => {
    const w = await world();
    await large(w);
    await restored(w, "json_set(body, '$.activity', 5)");
    const errors = vi.spyOn(console, "error");
    const { fetch, sent } = inboxes(at413);
    expect(await round(w, fetch)).toMatchObject({ settled: ["gave_up"] });
    expect(sent.map((s) => [s.body, s.status])).toEqual([["5", 413]]);
    expect(await rows(w.store)).toEqual([expect.objectContaining(gaveUp413)]);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("R9, R14: what the reference POST sends, and what stays stored", () => {
  it("sends the body its own confirmation reads, and leaves the stored intent as it is", async () => {
    const w = await world();
    await large(w);
    const snapshot = () => sql<{ body: string }>(w.store, "SELECT body FROM outbound_activities");
    let beforeReference: { body: string }[] = [];
    let afterReference: { body: string }[] = [];
    const { fetch, sent } = inboxes(async (s) => {
      if (s.kind === "inline") {
        // A change between the two confirmations (a staged rewrite, say): the second reads it.
        await restored(w, "json_set(body, '$.activity.reviewMarker', 'second confirmation')");
        beforeReference = await snapshot();
        return 413;
      }
      afterReference = await snapshot();
      return 202;
    });
    expect(await round(w, fetch)).toMatchObject({ settled: ["delivered"] });
    expect(steps(sent)).toEqual([
      ["cavage", "inline", 413],
      ["cavage", "reference", 202],
    ]);
    expect(JSON.parse(sent[0]!.body)).not.toHaveProperty("reviewMarker");
    expect(JSON.parse(sent[1]!.body)).toMatchObject({ reviewMarker: "second confirmation" });
    expect(afterReference).toEqual(beforeReference);
  });
});

describe("R16: a Kopje inbox, the explicit mentions", () => {
  it("stores the explicit local mention of a dereferenced unlisted Note", async () => {
    const w = await world();
    await remoteAccount(w.store, "dave", "recipient.example");
    const status = await large(w, {
      visibility: "unlisted",
      status: `@dave@recipient.example & \u{1F600} \u0001 ${"あ".repeat(460)}`,
    });
    const { fetch, sent } = inboxes(misskey);
    await drain(w, fetch);
    const reference = sent.find((s) => s.inbox.startsWith("https://recipient.example/") && s.kind === "reference");
    expect(reference).toBeDefined();
    const { response } = await fetchedFour(w, reference!.body);
    const elsewhere = (text: string) =>
      text
        .replaceAll("https://kopje.test", REMOTE_ORIGIN)
        .replaceAll("https://recipient.example/users/dave", "https://kopje.test/ap/users/dave");
    const t = await setup();
    const actor = await mastodonActor(t.web, "alice", {
      origin: REMOTE_ORIGIN,
      uri: `${REMOTE_ORIGIN}/ap/users/alice`,
    });
    await followed(t, actor);
    const uri = elsewhere(status.uri as string);
    t.web.serveRaw(uri, elsewhere(response));
    expect(await t.post(actor, elsewhere(reference!.body))).toBe(202);
    expect(t.web.fetched).toContain(uri);
    const row = await statusRow(t.store, uri);
    expect(row).toMatchObject({ visibility: "unlisted" });
    expect(
      await sql(
        t.store,
        `SELECT m.silent FROM status_mentions m JOIN accounts a ON a.id = m.account_id
			WHERE m.status_id = ? AND a.uri = 'https://kopje.test/ap/users/dave'`,
        row!.id,
      ),
    ).toEqual([{ silent: 0 }]);
  });
});
