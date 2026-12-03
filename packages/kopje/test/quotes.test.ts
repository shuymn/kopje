import { exportSpki, signJsonLd, signObject } from "@fedify/fedify";
import { CryptographicKey, Delete, Multikey, Person } from "@fedify/vocab";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Db, type Savepoint } from "../src/db/sql";
import { stampDeleteActivity } from "../src/domain/activities";
import { PURGE_BATCH, receiveActivity, runInboundJobs } from "../src/domain/inbox";
import { JOB_BOOKKEEPING_ROWS, JOB_RETRY_DELAYS_MS } from "../src/domain/job-attempts";
import { readOperation } from "../src/domain/operation";
import { completeQuote } from "../src/domain/quote-verification";
import {
  MAX_LINKED_QUOTES,
  QUOTE_BACKOFF_MS,
  QUOTE_HOPS,
  QUOTE_LEASE_MS,
  QUOTE_ROUND,
  QUOTE_STAGES,
  type QuoteVerification,
  type QuoteWork,
  REVOCATION_BATCHES,
  STAMP_HOLDER_CANDIDATES,
  stampHolder,
} from "../src/domain/quotes";
import { ACCOUNT_STALE_MS } from "../src/domain/remote-actors";
import { RETRACTION_TTL_MS } from "../src/domain/retractions";
import { syncCollections } from "../src/federation/collections";
import { BudgetExceededError, REQUEST_DEADLINE_MS, REQUEST_MAX_FETCHES } from "../src/federation/loader";
import { verifyQuotes } from "../src/federation/quotes";
import { parseRemoteStatus } from "../src/federation/remote-status";
import { handleQueue } from "../src/jobs/queue";
import type { StoreStub } from "../src/platform/store-client";
import { StoreUnavailableError } from "../src/platform/store-errors";
import { RSA_ALGORITHM } from "../src/security/key-wrap";
import { remoteLoaders } from "./actor-witness";
import { settle, sql } from "./api-helpers";
import { harness, inboxDeps, NOW } from "./app-helpers";
import {
  MASTODON_47_FORWARDED_CONTEXT,
  MASTODON_FORWARDED_CONTEXTS,
  mastodon47Signed,
  mastodonForwarded,
  mastodonSigned,
  mastodonStampDelete,
  signTime,
} from "./author-proof-helpers";
import { fixtureKeyGen } from "./federation-helpers";
import { BUILD, deferred } from "./helpers";
import {
  actorDefaults,
  confirmedAs,
  LOCAL,
  loggedRefusals,
  MASTODON,
  mastodonActor,
  MISSKEY_CONTEXT,
  misskeyActor,
  type RemoteWeb,
  serveOwnHandle,
  signedInit,
  type TestActor,
} from "./inbox-helpers";
import {
  accountId,
  ALICE,
  ALICE_URI,
  announce,
  AS,
  create,
  DAVE,
  followed,
  localStatus,
  mastodonNote,
  misskeyNote,
  type Note,
  nextId,
  PUBLIC,
  remove,
  type Setup,
  setup,
  statusRow,
  update,
} from "./inbox-status-helpers";
import { contexts, QUOTE_CONTEXT, quoting, serveFeatured, serveStamp } from "./quote-helpers";
import { measuredRead, rowsRead, watchedCursor } from "./read-helpers";

// Quotes received from remote servers (Mastodon 4.5's Quote, StatusParser's quote properties, VerifyQuoteService and the
// Delete of a QuoteAuthorization; FEP-044f): stored with every status that names one, verified inline or by the job
// rounds, and revoked by the quoted author's Delete of the stamp, also when another server relays it with the author's
// proof. What clients are shown of them is test/quotes-api.test.ts.

const OTHER = "https://other.example";
const RELAY = "https://relay.example";
const THIRD = "https://third.example";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

type Json = Record<string, unknown>;

type QuoteRow = {
  quoted_uri: string | null;
  quoted_status_id: string | null;
  state: string;
  legacy: number;
  approval_uri: string | null;
  verify_after: number | null;
  attempts: number;
  hops: number;
  fetch_as: string | null;
};

async function quoteOf(t: Setup, uri: string): Promise<QuoteRow | undefined> {
  return (
    await sql<QuoteRow>(
      t.store,
      `SELECT q.quoted_uri, q.quoted_status_id, q.state, q.legacy, q.approval_uri, q.verify_after, q.attempts, q.hops,
				q.fetch_as
			FROM quotes q JOIN statuses s ON s.id = q.status_id WHERE s.uri = ?`,
      uri,
    )
  )[0];
}

async function quotesCount(t: Setup, uri: string): Promise<number | undefined> {
  return (await sql<{ n: number }>(t.store, "SELECT quotes_count AS n FROM statuses WHERE uri = ?", uri))[0]?.n;
}

// Job rounds as the Queue and cron run them, until no quote's work is due at `now`.
async function rounds(t: Setup, now: number): Promise<number> {
  const deps = { ...inboxDeps(() => t.store, t.web.loader), now: () => now };
  let n = 1;
  while (await verifyQuotes(t.env, deps)) {
    n++;
    expect(n).toBeLessThan(20);
  }
  return n;
}

function stampUri(quoted: TestActor): string {
  return `${quoted.uri}/quote_authorizations/${nextId()}`;
}

// The app, where each inbox request is followed by the job rounds it asks the Queue for (only rounds verify quotes);
// postOnly posts without them.
async function settled(clock = { now: NOW }) {
  const t = await setup(clock);
  const postOnly = t.post;
  const post = async (...args: Parameters<typeof postOnly>) => {
    const status = await postOnly(...args);
    await rounds(t, clock.now);
    return status;
  };
  return Object.assign(t, { post, postOnly });
}

// bob (followed by alice) and carol, a quoted author on another server.
async function world(clock = { now: NOW }) {
  const t = await settled(clock);
  const bob = await mastodonActor(t.web, "bob");
  await followed(t, bob);
  const carol = await mastodonActor(t.web, "carol", { origin: OTHER, key: 2 });
  return { t, bob, carol, clock };
}

// carol's public Note, served (not stored), and bob's quote of it with a valid stamp.
function quotedPair(t: Setup, bob: TestActor, carol: TestActor) {
  const target = mastodonNote(carol);
  t.web.serve(target.id, { "@context": AS, ...target });
  const stamp = stampUri(carol);
  const quote = quoting(bob, target.id, stamp);
  serveStamp(t.web, stamp, carol, quote.id, target.id);
  return { target, stamp, quote };
}

describe("parsing quotes (StatusParser#quote_uri, #legacy_quote?, #deleted_quote?, #quote_approval_uri)", () => {
  const bob = { uri: `${MASTODON}/users/bob` } as TestActor;
  const parse = (extra: Record<string, unknown>) => parseRemoteStatus(mastodonNote(bob, extra))!.quote;
  const q = "https://other.example/users/carol/statuses/1";
  const stamp = "https://other.example/users/carol/quote_authorizations/1";

  it("reads every property form in Mastodon’s order", () => {
    expect(parse({})).toBeNull();
    expect(parse({ quote: q, quoteAuthorization: stamp })).toEqual({
      uri: q,
      legacy: false,
      tombstone: false,
      approvalUri: stamp,
      embedded: null,
    });
    // An object stands for its id; quote wins over the others.
    expect(parse({ quote: { id: q, type: "Note" }, _misskey_quote: `${q}x` })).toMatchObject({ uri: q, legacy: false });
    // Misskey's and Fedibird's properties only: a legacy quote.
    for (const key of ["_misskey_quote", "quoteUrl", "quoteUri"]) {
      expect(parse({ [key]: q })).toEqual({
        uri: q,
        legacy: true,
        tombstone: false,
        approvalUri: null,
        embedded: null,
      });
    }
    expect(parse({ quoteUrl: `${q}a`, _misskey_quote: `${q}b` })?.uri).toBe(`${q}b`);
    // Only http(s): an unusable quote falls through to the next property, and an unusable stamp is dropped.
    expect(parse({ quote: "ftp://x.example/1", quoteUri: q })).toMatchObject({ uri: q, legacy: false });
    expect(parse({ quote: q, quoteAuthorization: "did:web:x" })?.approvalUri).toBeNull();
    expect(parse({ quote: q, quoteAuthorization: [stamp, `${stamp}2`] })?.approvalUri).toBe(stamp);
  });

  it("keeps an embedded quoted Note one level deep, and nothing else embedded", () => {
    const carol = { uri: "https://other.example/users/carol" } as TestActor;
    const inner = mastodonNote(carol, { id: q, quote: { ...mastodonNote(carol), id: `${q}/deeper` } });
    const read = parse({ quote: inner });
    expect(read).toMatchObject({ uri: q, embedded: { uri: q, attributedTo: carol.uri } });
    // The embedded Note's own embedded quote is not kept: one level only.
    expect(read?.embedded?.quote).toMatchObject({ uri: `${q}/deeper`, embedded: null });
    // A Link or an id is no embedded Note.
    expect(parse({ quote: { type: "Link", href: q, id: q } })?.embedded).toBeNull();
  });

  it("reads a Tombstone as a deleted quote, with or without an id", () => {
    expect(parse({ quote: { type: "Tombstone" } })).toEqual({
      uri: null,
      legacy: false,
      tombstone: true,
      approvalUri: null,
    });
    expect(parse({ quote: { type: "Tombstone", id: q } })).toMatchObject({ uri: q, tombstone: true });
    expect(parse({ quote: { type: "Tombstone" }, _misskey_quote: q, quoteAuthorization: stamp })).toEqual({
      uri: q,
      legacy: false,
      tombstone: true,
      approvalUri: null,
    });
  });
});

describe("storing and verifying a received quote (VerifyQuoteService)", () => {
  it("accepts a quote whose stamp passes every check, inline, fetching the quoted status and its author", async () => {
    const { t, bob, carol } = await world();
    const { target, stamp, quote } = quotedPair(t, bob, carol);
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    const target_ = (await statusRow(t.store, target.id))!;
    expect(await quoteOf(t, quote.id)).toMatchObject({
      quoted_uri: target.id,
      quoted_status_id: target_.id,
      state: "accepted",
      legacy: 0,
      approval_uri: stamp,
      verify_after: null,
    });
    expect(t.web.fetched).toEqual(expect.arrayContaining([target.id, carol.uri, stamp]));
    expect(await quotesCount(t, target.id)).toBe(1);
  });

  it("accepts a self-quote without a stamp, and only once its target is known", async () => {
    const { t, bob } = await world();
    const own = mastodonNote(bob);
    const quote = quoting(bob, own.id, null);
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    // The quoted status is not served: the quote stays pending, its work done.
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "pending", quoted_status_id: null, verify_after: null });
    // Delivered later, it is linked, and the quote verified as a root's.
    expect(await t.post(bob, create(bob, own))).toBe(202);
    await rounds(t, NOW);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", verify_after: null });
    expect(await quotesCount(t, own.id)).toBe(1);
  });

  type Forgery = [string, (pair: ReturnType<typeof quotedPair>, t: Setup, bob: TestActor, carol: TestActor) => void];
  const forgeries: Forgery[] = [
    ["attributed to another actor", (p, t, bob) => serveStamp(t.web, p.stamp, bob, p.quote.id, p.target.id)],
    [
      "on another host than its author",
      (p, t, _bob, carol) => {
        const elsewhere = `https://third.example/stamps/${nextId()}`;
        serveStamp(t.web, elsewhere, carol, p.quote.id, p.target.id);
        p.quote.quoteAuthorization = elsewhere;
      },
    ],
    [
      "naming another quoting status",
      (p, t, _bob, carol) => serveStamp(t.web, p.stamp, carol, `${p.quote.id}0`, p.target.id),
    ],
    [
      "naming another quoted status",
      (p, t, _bob, carol) => serveStamp(t.web, p.stamp, carol, p.quote.id, `${p.target.id}0`),
    ],
    [
      "of another type",
      (p, t, _bob, carol) => serveStamp(t.web, p.stamp, carol, p.quote.id, p.target.id, { type: "Note" }),
    ],
    [
      "with another id",
      (p, t, _bob, carol) => serveStamp(t.web, p.stamp, carol, p.quote.id, p.target.id, { id: `${p.stamp}0` }),
    ],
    [
      "without the ActivityStreams context",
      (p, t, _bob, carol) =>
        serveStamp(t.web, p.stamp, carol, p.quote.id, p.target.id, { "@context": QUOTE_CONTEXT[1] }),
    ],
  ];

  it.each(forgeries)("leaves a quote pending when its stamp is %s", async (_name, forge) => {
    const { t, bob, carol } = await world();
    const pair = quotedPair(t, bob, carol);
    forge(pair, t, bob, carol);
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending", verify_after: null });
    expect(await quotesCount(t, pair.target.id)).toBe(0);
  });

  it("rejects a quote whose stamp is gone, and retries one that may pass", async () => {
    const clock = { now: NOW };
    const { t, bob, carol } = await world(clock);
    const gone = quotedPair(t, bob, carol);
    t.web.fail(gone.stamp, 410);
    expect(await t.post(bob, create(bob, gone.quote))).toBe(202);
    expect(await quoteOf(t, gone.quote.id)).toMatchObject({ state: "rejected", verify_after: null });

    const flaky = quotedPair(t, bob, carol);
    const served = t.web.served.get(flaky.stamp)!;
    t.web.fail(flaky.stamp, 503);
    // The inbox request only records the work; the round it asks for charges the failure.
    expect(await t.postOnly(bob, create(bob, flaky.quote))).toBe(202);
    expect(await quoteOf(t, flaky.quote.id)).toMatchObject({ state: "pending", attempts: 0, verify_after: NOW });
    expect(await rounds(t, NOW)).toBe(1);
    expect(await quoteOf(t, flaky.quote.id)).toMatchObject({
      state: "pending",
      attempts: 1,
      verify_after: NOW + QUOTE_BACKOFF_MS[0]!,
    });
    // Not due yet: a round takes nothing. Once due, it is fetched again and accepted.
    t.web.served.set(flaky.stamp, served);
    await rounds(t, NOW + QUOTE_BACKOFF_MS[0]! - 1);
    expect(await quoteOf(t, flaky.quote.id)).toMatchObject({ state: "pending", attempts: 1 });
    await rounds(t, NOW + QUOTE_BACKOFF_MS[0]!);
    expect(await quoteOf(t, flaky.quote.id)).toMatchObject({ state: "accepted", verify_after: null });
  });

  // A write that keeps a quote's state still sets it (the trigger stream_quote_state's event, UPDATE OF state), so the
  // trigger's guard decides: a retry and a pending quote's write-back journal no status.update; the decision after them
  // journals one (migration 0102_quote_state_stream).
  it("journals nothing for a retry or a write-back that keeps a quote pending, and one row for its decision", async () => {
    const { t, bob, carol } = await world();
    await sql(
      t.store,
      "INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user', 1)",
      ALICE,
    );
    const pair = quotedPair(t, bob, carol);
    t.web.fail(pair.stamp, 503);
    expect(await t.postOnly(bob, create(bob, pair.quote))).toBe(202);
    const quoting = (await statusRow(t.store, pair.quote.id))!.id;
    const edits = async () =>
      sql(t.store, "SELECT subject FROM stream_events WHERE kind = 'edit' ORDER BY id").then((rows) =>
        rows.map((row) => row.subject),
      );
    // The round's retry: finish writes the state, pending, and the attempt.
    await rounds(t, NOW);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending", attempts: 1 });
    expect(await edits()).toEqual([]);
    // A same-version Update naming another stamp: written back pending (recordQuote's upsert), with new work.
    const second = stampUri(carol);
    serveStamp(t.web, second, carol, pair.quote.id, pair.target.id);
    const restamp = { ...update(bob, { ...pair.quote, quoteAuthorization: second }, ""), id: `${pair.quote.id}#u1` };
    expect(await t.postOnly(bob, restamp)).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending", approval_uri: second, attempts: 0 });
    expect(await edits()).toEqual([]);
    // The decision moves it: one row, the quoting status's.
    await rounds(t, NOW);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted" });
    expect(await edits()).toEqual([quoting]);
  });

  it("gives a quote up after five failed attempts until its status arrives again", async () => {
    const { t, bob, carol } = await world();
    const pair = quotedPair(t, bob, carol);
    t.web.fail(pair.stamp, 503);
    // The round after the inbox request is the first try; five retries follow.
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    let at = NOW;
    for (const delay of QUOTE_BACKOFF_MS) {
      at += delay;
      await rounds(t, at);
    }
    // The first try and five retries (Mastodon's RefetchAndVerifyQuoteWorker retries five times).
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({
      state: "pending",
      attempts: QUOTE_BACKOFF_MS.length + 1,
      verify_after: null,
    });
    // Delivered again (a root), it starts over.
    expect(await t.postOnly(bob, create(bob, pair.quote))).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ attempts: 0, verify_after: NOW, hops: QUOTE_HOPS });
  });

  it("stores a legacy quote (no quote property) pending, and accepts it only as a self-quote", async () => {
    const t = await settled();
    const neko = await misskeyActor(t.web, "9abcdefghi", "neko");
    await followed(t, neko);
    const own = misskeyNote(neko, { _misskey_quote: undefined, quoteUrl: undefined, quoteUri: undefined });
    t.web.serve(own.id, { "@context": MISSKEY_CONTEXT, ...own });
    const self = misskeyNote(neko, { _misskey_quote: own.id, quoteUrl: own.id, quoteUri: own.id });
    expect(await t.post(neko, create(neko, self, MISSKEY_CONTEXT))).toBe(202);
    expect(await quoteOf(t, self.id)).toMatchObject({ state: "accepted", legacy: 1 });
    const carol = await mastodonActor(t.web, "carol", { origin: OTHER, key: 2 });
    const other = mastodonNote(carol);
    t.web.serve(other.id, { "@context": AS, ...other });
    const legacy = misskeyNote(neko, { _misskey_quote: other.id, quoteUrl: other.id, quoteUri: other.id });
    expect(await t.post(neko, create(neko, legacy, MISSKEY_CONTEXT))).toBe(202);
    expect(await quoteOf(t, legacy.id)).toMatchObject({ state: "pending", legacy: 1, verify_after: null });
  });

  it("stores a quote of a Tombstone as deleted, with no work, whether or not it has an id", async () => {
    const { t, bob } = await world();
    const anonymous = mastodonNote(bob, { quote: { type: "Tombstone" } });
    const named = mastodonNote(bob, { quote: { type: "Tombstone", id: `${OTHER}/users/carol/statuses/9` } });
    expect(await t.post(bob, create(bob, anonymous))).toBe(202);
    expect(await t.post(bob, create(bob, named))).toBe(202);
    expect(await quoteOf(t, anonymous.id)).toMatchObject({ quoted_uri: null, state: "deleted", verify_after: null });
    expect(await quoteOf(t, named.id)).toMatchObject({
      quoted_uri: `${OTHER}/users/carol/statuses/9`,
      state: "deleted",
    });
    expect(t.web.fetched).not.toContain(`${OTHER}/users/carol/statuses/9`);
  });

  it("follows an Update: a new stamp is verified again, a new target starts over, no quote removes it", async () => {
    const { t, bob, carol } = await world();
    const { target, stamp, quote } = quotedPair(t, bob, carol);
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    expect(await quotesCount(t, target.id)).toBe(1);
    // An implicit Update (no newer version) with another stamp: pending again, verified again (gone: rejected).
    const second = stampUri(carol);
    t.web.fail(second, 404);
    expect(
      await t.post(bob, { ...update(bob, { ...quote, quoteAuthorization: second }, ""), id: `${quote.id}#u1` }),
    ).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ approval_uri: second, state: "rejected" });
    expect(await quotesCount(t, target.id)).toBe(0);
    // An explicit Update that names no quote removes it.
    const { quote: _q, _misskey_quote: _m, quoteUri: _u, quoteAuthorization: _a, ...plain } = quote;
    expect(await t.post(bob, update(bob, plain as Note, "2026-10-11T12:30:00Z"))).toBe(202);
    expect(await quoteOf(t, quote.id)).toBeUndefined();
    expect(stamp).not.toBe(second);
  });

  // Mastodon changes `legacy` only with a reset (process_status_update_service.rb:346, :368 in v4.7.5).
  it("keeps an accepted quote accepted, and its stored form, when an Update changes only the legacy form", async () => {
    const { t, bob, carol } = await world();
    const { target, stamp, quote } = quotedPair(t, bob, carol);
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    const kept = { state: "accepted", legacy: 0, approval_uri: stamp };
    expect(await quoteOf(t, quote.id)).toMatchObject({ ...kept, verify_after: null });
    t.web.fetched.length = 0;
    // The same stamp, the quote named by _misskey_quote and quoteUri only (a legacy form): a same-version Update, then
    // a newer one, whose content shows the explicit branch ran. Each keeps the quote and its stored form; the first
    // renews its verification (reverifyQuote), which the second leaves running.
    const legacy = { ...quote, quote: undefined } as Note;
    expect(await t.postOnly(bob, update(bob, legacy, quote.published as string))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ ...kept, verify_after: NOW });
    const edited = { ...legacy, content: "<p>edited</p>" };
    expect(await t.postOnly(bob, update(bob, edited, "2026-10-11T12:30:00Z"))).toBe(202);
    expect(await statusRow(t.store, quote.id)).toMatchObject({ content: "<p>edited</p>" });
    expect(await quoteOf(t, quote.id)).toMatchObject({ ...kept, verify_after: NOW });
    await rounds(t, NOW);
    expect(await quoteOf(t, quote.id)).toMatchObject({ ...kept, verify_after: null });
    expect(t.web.fetched.filter((url) => url === stamp)).toHaveLength(1);
    expect(await quotesCount(t, target.id)).toBe(1);
  });

  // A self-quote needs no approval (FEP-044f): a departure from v4.7.5, which fetches its stamp
  // (verify_quote_service.rb:40-51; docs/mastodon-deviations.md, "Quote verification").
  it("keeps an accepted self-quote when an Update names a stamp, and never fetches it", async () => {
    const { t, bob } = await world();
    const own = mastodonNote(bob);
    t.web.serve(own.id, { "@context": AS, ...own });
    const quote = quoting(bob, own.id, null);
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", approval_uri: null });
    const stamp = stampUri(bob);
    t.web.fail(stamp, 404);
    t.web.fetched.length = 0;
    // Right after the Update: no write-back (the stamp not recorded), its verification renewed (reverifyQuote), whose
    // decision accepts a self-quote before any stamp stage.
    expect(await t.postOnly(bob, update(bob, { ...quote, quoteAuthorization: stamp }, quote.published as string))).toBe(
      202,
    );
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", approval_uri: null, verify_after: NOW });
    await rounds(t, NOW);
    expect(t.web.fetched).not.toContain(stamp);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", approval_uri: null, verify_after: null });
  });

  it("verifies a chain two levels below the status that arrived, however long the chain", async () => {
    async function chain(length: number) {
      const { t, bob, carol } = await world();
      // carol's statuses n-1 ... 0, each quoting the next (self-quotes: no stamps), served; bob quotes the first.
      const notes = Array.from({ length }, () => mastodonNote(carol));
      notes.forEach((note, i) => {
        const next = notes[i + 1];
        const body = next === undefined ? note : { ...note, quote: next.id };
        t.web.serve(note.id, { "@context": AS, ...body });
      });
      const quote = quoting(bob, notes[0]!.id, null);
      expect(await t.post(bob, create(bob, quote))).toBe(202);
      await rounds(t, NOW);
      return new Set(t.web.fetched.filter((url) => notes.some((note) => note.id === url))).size;
    }
    const short = await chain(3);
    const long = await chain(50);
    expect(short).toBe(2);
    expect(long).toBe(short);
  });
});

describe("durable work on every ingestion path", () => {
  it("leaves an inbox Create’s quote due and asks for a round, which verifies it", async () => {
    const { t, bob, carol } = await world();
    const { target, quote } = quotedPair(t, bob, carol);
    // The Store's part: the work is recorded with the status, and a job round asked for.
    const result = await t.store.receiveActivity(BUILD, {
      now: NOW,
      origin: LOCAL,
      actorUri: bob.uri,
      actor: null,
      actorRevision: null,
      activity: { type: "Create", id: `${quote.id}/activity`, object: parseRemoteStatus(quote)! },
    });
    expect(result).toMatchObject({ applied: true, jobsPending: true });
    expect(await quoteOf(t, quote.id)).toMatchObject({
      state: "pending",
      verify_after: NOW,
      hops: QUOTE_HOPS,
      fetch_as: ALICE,
    });
    // Through the inbox: nothing is fetched for the quote in the request; the Queue is asked for a round.
    const other = quotedPair(t, bob, carol);
    t.send.mockClear();
    t.web.fetched.length = 0;
    expect(await t.postOnly(bob, create(bob, other.quote))).toBe(202);
    expect(t.web.fetched).not.toContain(other.stamp);
    expect(await quoteOf(t, other.quote.id)).toMatchObject({ state: "pending", verify_after: NOW, attempts: 0 });
    expect(t.send).toHaveBeenCalledWith({ kind: "inbound-jobs" }, expect.anything());
    await rounds(t, NOW);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", verify_after: null });
    expect(await quoteOf(t, other.quote.id)).toMatchObject({ state: "accepted", verify_after: null });
    expect(await quotesCount(t, target.id)).toBe(1);
    expect(await quotesCount(t, other.target.id)).toBe(1);
  });

  it("records work for a boosted original and a search result, and asks for a round", async () => {
    const { t, bob, carol } = await world();
    const pair = quotedPair(t, bob, carol);
    // erin's boost of bob's quote, the original fetched: verified by the round the request asks for.
    const erin = await mastodonActor(t.web, "erin", { key: 3 });
    await followed(t, erin);
    t.web.serve(pair.quote.id, { "@context": AS, ...pair.quote });
    expect(await t.post(erin, announce(erin, pair.quote.id))).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted" });

    // A status resolved by search: stored with due work, and a job round asked for.
    const searched = quotedPair(t, bob, carol);
    t.web.serve(searched.quote.id, { "@context": AS, ...searched.quote });
    const found = await t.api<{ statuses: { uri: string }[] }>(
      `/api/v2/search?q=${encodeURIComponent(searched.quote.id)}&resolve=true&type=statuses`,
    );
    expect(found.body.statuses.map((status) => status.uri)).toEqual([searched.quote.id]);
    expect(await quoteOf(t, searched.quote.id)).toMatchObject({ state: "pending", verify_after: NOW });
    expect(t.send).toHaveBeenCalledWith({ kind: "inbound-jobs" }, expect.anything());
    await rounds(t, NOW);
    expect(await quoteOf(t, searched.quote.id)).toMatchObject({ state: "accepted" });
  });

  it("verifies a followers-only self-quote with its recipient’s key when the instance actor is refused", async () => {
    const { t, bob } = await world();
    const followers = `${bob.uri}/followers`;
    const own = mastodonNote(bob, { to: [followers], cc: [] });
    t.web.serve(own.id, { "@context": AS, ...own });
    t.web.signedOnly.set(own.id, `${ALICE_URI}#main-key`);
    t.web.fail(`${own.id}x`, 404);
    const quote = quoting(bob, own.id, null, { to: [followers], cc: [] });
    // Received at alice's inbox: the work is due, with alice to fetch it.
    expect(await t.postOnly(bob, create(bob, quote), { path: "/ap/users/alice/inbox" })).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "pending", verify_after: NOW, fetch_as: ALICE });
    t.web.signers.length = 0;
    t.web.fetched.length = 0;
    await rounds(t, NOW);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
    expect(t.web.signers[t.web.fetched.indexOf(own.id)]).toBe(`${ALICE_URI}#main-key`);
  });
});

describe("gives or renews a quote budget only from outside paths", () => {
  // A status's quote is given its budget when the status is stored (recordQuote) and renewed when a stored one arrives
  // again (promoteQuote): QUOTE_HOPS for a delivered activity or a user's request, nothing from a collection sync,
  // which stores the synced account's own statuses only (RES-6). Each row of a path that renews is against a quote
  // pending at 0 hops with no work; each row of a path that gives is a new status's quote.

  type Paths = Awaited<ReturnType<typeof world>>;

  // Job rounds' collection syncs until none waits, through `loader`.
  async function syncs(t: Setup, loader = t.web.loader) {
    const deps = inboxDeps(() => t.store, loader);
    for (let round = 0; round < 5 && (await syncCollections(t.env, deps)); round++) {
      // Another phase waits.
    }
    expect(await sql(t.store, "SELECT count(*) AS n FROM collection_syncs")).toEqual([{ n: 0 }]);
  }

  function add(actor: TestActor, object: string) {
    return {
      "@context": AS,
      id: `${actor.uri}#add-${nextId()}`,
      type: "Add",
      actor: actor.uri,
      target: `${actor.uri}/collections/featured`,
      object,
    };
  }

  function search(t: Setup, uri: string) {
    return t.api<{ statuses: { uri: string }[] }>(
      `/api/v2/search?q=${encodeURIComponent(uri)}&resolve=true&type=statuses`,
    );
  }

  // carol's status quotes dan's (both on the other server, with a valid stamp); cache() stores it only as the target of
  // bob's quote, its own quote then pending at 0 hops with no work, as a status two levels down has.
  async function quotedTarget() {
    const paths = await world();
    const { t, bob, carol } = paths;
    const dan = await mastodonActor(t.web, "dan", { origin: OTHER, key: 4 });
    const deep = mastodonNote(dan);
    t.web.serve(deep.id, { "@context": AS, ...deep });
    const stamp = stampUri(dan);
    const middle = quoting(carol, deep.id, stamp);
    serveStamp(t.web, stamp, dan, middle.id, deep.id);
    t.web.serve(middle.id, { "@context": AS, ...middle });
    const cache = async () => {
      expect(await t.post(bob, create(bob, quoting(bob, middle.id, null)))).toBe(202);
      await sql(
        t.store,
        "UPDATE quotes SET state = 'pending', hops = 0, verify_after = NULL WHERE status_id = (SELECT id FROM statuses WHERE uri = ?)",
        middle.id,
      );
      await sql(t.store, "UPDATE statuses SET quotes_count = 0 WHERE uri = ?", deep.id);
      expect(await quoteOf(t, middle.id)).toMatchObject({ state: "pending", hops: 0, verify_after: null });
      t.web.fetched.length = 0;
    };
    return { ...paths, middle, stamp, cache };
  }

  const renewals: [string, boolean, (target: Awaited<ReturnType<typeof quotedTarget>>) => Promise<void>][] = [
    [
      "a delivered Create of it",
      true,
      async ({ t, carol, middle, cache }) => {
        await cache();
        await followed(t, carol);
        expect(await t.postOnly(carol, create(carol, middle))).toBe(202);
      },
    ],
    [
      "an Update of it naming no newer version",
      true,
      async ({ t, carol, middle, cache }) => {
        await cache();
        const activity = { ...update(carol, middle, "2026-10-11T13:00:00Z"), object: middle };
        expect(await t.postOnly(carol, activity)).toBe(202);
      },
    ],
    [
      "an Update of it to a newer version",
      true,
      async ({ t, carol, middle, cache }) => {
        await cache();
        expect(await t.postOnly(carol, update(carol, middle, "2026-10-11T13:00:00Z"))).toBe(202);
      },
    ],
    [
      "a boost of it",
      true,
      async ({ t, middle, cache }) => {
        await cache();
        const erin = await mastodonActor(t.web, "erin", { key: 3 });
        await followed(t, erin);
        expect(await t.postOnly(erin, announce(erin, middle.id))).toBe(202);
      },
    ],
    [
      "an Add of it to its author’s featured collection",
      true,
      async ({ t, carol, middle, cache }) => {
        await cache();
        expect(await t.postOnly(carol, add(carol, middle.id))).toBe(202);
      },
    ],
    [
      "a search resolving it through the fetched answer",
      true,
      async ({ t, middle, cache }) => {
        await cache();
        expect((await search(t, middle.id)).body.statuses.map((status) => status.uri)).toEqual([middle.id]);
      },
    ],
    [
      "a search resolving it as stored (nothing fetched)",
      true,
      async ({ t, middle, cache }) => {
        await cache();
        t.web.fail(middle.id, 404);
        expect((await search(t, middle.id)).body.statuses.map((status) => status.uri)).toEqual([middle.id]);
      },
    ],
    [
      "a sync of its author’s featured collection listing it",
      false,
      async ({ t, carol, middle, cache }) => {
        await cache();
        await followed(t, carol);
        serveFeatured(t.web, carol, [middle.id]);
        await syncs(t);
        expect(await sql(t.store, "SELECT count(*) AS n FROM status_pins")).toEqual([{ n: 1 }]);
      },
    ],
    [
      "a sync storing it as a pin after another path stored it",
      false,
      async ({ t, carol, middle, cache }) => {
        // The sync lists it while Kopje does not have it; the quote round stores it while the sync fetches it.
        await followed(t, carol);
        serveFeatured(t.web, carol, [middle.id]);
        let cached = false;
        const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          if (new Request(input, init).url === middle.id && !cached) {
            cached = true;
            await cache();
          }
          return t.web.fetch(input, init);
        }) as typeof globalThis.fetch;
        await syncs(t, { ...t.web.loader, fetch });
        expect(cached).toBe(true);
        expect(await sql(t.store, "SELECT count(*) AS n FROM status_pins")).toEqual([{ n: 1 }]);
      },
    ],
  ];

  it.each(renewals)("a held status’s quote, on %s: renewed %s", async (_name, outside, arrive) => {
    const target = await quotedTarget();
    const { t, middle, stamp } = target;
    await arrive(target);
    if (outside) {
      expect(await quoteOf(t, middle.id)).toMatchObject({ hops: QUOTE_HOPS, verify_after: NOW });
      await rounds(t, NOW);
      expect(await quoteOf(t, middle.id)).toMatchObject({ state: "accepted" });
      expect(t.web.fetched).toContain(stamp);
    } else {
      expect(await quoteOf(t, middle.id)).toMatchObject({ state: "pending", hops: 0, verify_after: null });
      await rounds(t, NOW);
      expect(await quoteOf(t, middle.id)).toMatchObject({ state: "pending", hops: 0 });
      expect(t.web.fetched).not.toContain(stamp);
    }
  });

  const gifts: [string, number, (paths: Paths, quote: Note) => Promise<void>][] = [
    [
      "a delivered Create",
      QUOTE_HOPS,
      async ({ t, bob }, quote) => {
        expect(await t.postOnly(bob, create(bob, quote))).toBe(202);
      },
    ],
    [
      "an Update of an unknown recent status",
      QUOTE_HOPS,
      async ({ t, bob }, quote) => {
        expect(await t.postOnly(bob, update(bob, quote, "2026-10-11T13:00:00Z"))).toBe(202);
      },
    ],
    [
      "a boost embedding its booster’s own status",
      QUOTE_HOPS,
      async ({ t, bob }, quote) => {
        expect(await t.postOnly(bob, announce(bob, quote.id, { object: quote }))).toBe(202);
      },
    ],
    [
      "a boost of a status fetched",
      QUOTE_HOPS,
      async ({ t }, quote) => {
        const erin = await mastodonActor(t.web, "erin", { key: 3 });
        await followed(t, erin);
        expect(await t.postOnly(erin, announce(erin, quote.id))).toBe(202);
      },
    ],
    [
      "an Add of a status fetched",
      QUOTE_HOPS,
      async ({ t, bob }, quote) => {
        expect(await t.postOnly(bob, add(bob, quote.id))).toBe(202);
      },
    ],
    [
      "a search resolving a status fetched",
      QUOTE_HOPS,
      async ({ t }, quote) => {
        expect((await search(t, quote.id)).body.statuses.map((status) => status.uri)).toEqual([quote.id]);
      },
    ],
    [
      "a sync of its author’s featured collection, as a new pin",
      0,
      async ({ t, bob }, quote) => {
        serveFeatured(t.web, bob, [quote.id]);
        await syncs(t);
        expect(await sql(t.store, "SELECT count(*) AS n FROM status_pins")).toEqual([{ n: 1 }]);
      },
    ],
  ];

  it.each(gifts)("a new status’s quote, on %s: %i hops", async (_name, hops, arrive) => {
    const paths = await world();
    const { t, bob, carol } = paths;
    const { target, quote } = quotedPair(t, bob, carol);
    t.web.serve(quote.id, { "@context": AS, ...quote });
    await arrive(paths, quote);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "pending", hops, verify_after: hops > 0 ? NOW : null });
    await rounds(t, NOW);
    if (hops > 0) {
      expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
    } else {
      expect(await quoteOf(t, quote.id)).toMatchObject({ state: "pending", verify_after: null });
      expect(t.web.fetched).not.toContain(target.id);
    }
  });

  it("a new status’s quote, on a QuoteRequest naming it as the instrument: QUOTE_HOPS", async () => {
    const { t, bob } = await world();
    const mine = await localStatus(t, { status: "quote me", visibility: "public" });
    const quote = quoting(bob, mine.uri, null);
    t.web.serve(quote.id, { "@context": AS, ...quote });
    const request = {
      "@context": [AS, { QuoteRequest: "https://w3id.org/fep/044f#QuoteRequest" }],
      id: `${bob.uri}/quote_requests/${nextId()}`,
      type: "QuoteRequest",
      actor: bob.uri,
      object: mine.uri,
      instrument: quote.id,
    };
    expect(await t.postOnly(bob, request)).toBe(202);
    // A quote of a local status gets no verification work (Kopje's answer decides it), but the budget it is given.
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", hops: QUOTE_HOPS });
  });
});

describe("revocation: the Delete of a stamp", () => {
  async function accepted() {
    const w = await world();
    const pair = quotedPair(w.t, w.bob, w.carol);
    expect(await w.t.post(w.bob, create(w.bob, pair.quote))).toBe(202);
    expect(await quoteOf(w.t, pair.quote.id)).toMatchObject({ state: "accepted" });
    return { ...w, ...pair };
  }

  const revocations = (t: Setup) =>
    sql(t.store, "SELECT authorization, actor_uri, pending FROM quote_revocations ORDER BY authorization");

  it("revokes an accepted quote once, for good: a repeated Delete adds nothing, a later quote never verifies", async () => {
    const { t, bob, carol, target, stamp, quote, clock } = await accepted();
    expect(await t.post(carol, remove(carol, stamp))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "revoked", verify_after: null });
    expect(await quotesCount(t, target.id)).toBe(0);
    expect(await revocations(t)).toEqual([{ authorization: stamp, actor_uri: carol.uri, pending: 0 }]);
    expect(await t.post(carol, remove(carol, stamp))).toBe(202);
    expect(await revocations(t)).toHaveLength(1);
    // The stamp is still served (as a server that keeps it would): another quote naming it stays pending.
    const again = quoting(bob, target.id, stamp);
    serveStamp(t.web, stamp, carol, again.id, target.id);
    expect(await t.post(bob, create(bob, again))).toBe(202);
    expect(await quoteOf(t, again.id)).toMatchObject({ state: "pending" });
    expect(t.web.fetched.filter((url) => url === stamp)).toHaveLength(1);
    // Also once the retraction has expired: the revocation is permanent.
    clock.now = NOW + RETRACTION_TTL_MS + 1;
    const later = quoting(bob, target.id, stamp);
    serveStamp(t.web, stamp, carol, later.id, target.id);
    expect(await t.post(bob, create(bob, later))).toBe(202);
    expect(await quoteOf(t, later.id)).toMatchObject({ state: "pending" });
  });

  it("wins over a quote that arrives after it (the retraction)", async () => {
    const { t, bob, carol } = await world();
    const pair = quotedPair(t, bob, carol);
    expect(await t.post(carol, remove(carol, pair.stamp))).toBe(202);
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending" });
    expect(await revocations(t)).toEqual([]);
  });

  it("is not taken from anyone but the quoted author", async () => {
    const { t, bob, stamp, quote } = await accepted();
    const mallory = await mastodonActor(t.web, "mallory", { origin: OTHER, key: 5 });
    await followed(t, mallory);
    expect(await t.post(mallory, remove(mallory, stamp))).toBe(202);
    expect(await t.post(bob, remove(bob, stamp))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
    expect(await revocations(t)).toEqual([]);
  });

  // `count` more quotes naming the stamp in `state`, by bob's server's other accounts, quoting carol's `target`.
  async function naming(t: Setup, carol: TestActor, target: Note, stamp: string, count: number, state: string) {
    const carolId = (await sql<{ id: string }>(t.store, "SELECT id FROM accounts WHERE uri = ?", carol.uri))[0]!.id;
    const targetId = (await statusRow(t.store, target.id))!.id;
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			SELECT printf('7%017d', i), 'https://mastodon.example/users/bob/statuses/q' || i,
				(SELECT id FROM accounts WHERE uri = ?2), 'public', '', '2026-10-11T12:00:00.000Z' FROM n`,
      count,
      `${MASTODON}/users/bob`,
    );
    await sql(
      t.store,
      `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, approval_uri, updated_at)
			SELECT id, ?1, ?2, ?4, ?5, ?3, '2026-10-11T12:00:00.000Z' FROM statuses WHERE id GLOB '7*'`,
      target.id,
      targetId,
      stamp,
      carolId,
      state,
    );
  }

  // `run` in one transaction of the Store, and the rows it changed (total_changes(), triggers included).
  const changes = async (t: Setup, run: (sql: SqlStorage, savepoint: Savepoint) => unknown) =>
    runInDurableObject(t.store, (_instance, state) => {
      const db = new Db(state.storage.sql);
      const total = () => db.first<{ n: number }>("SELECT total_changes() AS n")!.n;
      const before = total();
      const result = state.storage.transactionSync(() =>
        run(state.storage.sql, (fn) => state.storage.transactionSync(fn)),
      );
      return { wrote: total() - before, result };
    });

  // carol's Delete of the stamp, received, in one transaction.
  const deleteStamp = (t: Setup, carol: TestActor, stamp: string) =>
    changes(t, (sql, savepoint) =>
      receiveActivity.run(
        sql,
        {
          now: NOW,
          storeNow: NOW,
          origin: LOCAL,
          actorUri: carol.uri,
          actor: null,
          actorRevision: null,
          activity: { type: "Delete", id: remove(carol, stamp).id, object: stamp },
        },
        savepoint,
      ),
    );

  const jobRound = (t: Setup) => changes(t, (sql, savepoint) => runInboundJobs.run(sql, { now: NOW }, savepoint));

  it.each([3, 3000])(
    "processes %i quotes naming the stamp in bounded batches",
    async (count) => {
      const { t, carol, target, stamp } = await accepted();
      await naming(t, carol, target, stamp, count, "pending");
      const request = await deleteStamp(t, carol, stamp);
      expect(request.wrote).toBeLessThanOrEqual(PURGE_BATCH);
      let jobRounds = 0;
      for (let more = (request.result as { jobsPending: boolean }).jobsPending; more; jobRounds++) {
        const round = await jobRound(t);
        expect(round.wrote).toBeLessThanOrEqual(PURGE_BATCH);
        more = (round.result as { pending: boolean }).pending;
        expect(jobRounds).toBeLessThan(count);
      }
      // Each batch takes a third of its budget in rows (a row, the count trigger and the journal row it may fire).
      expect(jobRounds).toBe(Math.max(0, Math.ceil((count + 1) / (PURGE_BATCH / 3)) - 1));
      expect(
        await sql(
          t.store,
          "SELECT state, count(*) AS n FROM quotes WHERE approval_uri = ? GROUP BY state ORDER BY state",
          stamp,
        ),
      ).toEqual([
        { state: "rejected", n: count },
        { state: "revoked", n: 1 },
      ]);
      expect(await revocations(t)).toEqual([{ authorization: stamp, actor_uri: carol.uri, pending: 0 }]);
    },
    60_000,
  );

  // Every quote at its most rows (accepted: the count trigger fires) and someone listening (the journal trigger,
  // stream_quote_state): a batch's room is a third of its rows (revocationBatch), the rows of one job round at most
  // PURGE_BATCH, its retry state's row reserved first.
  it("writes at most its allowance in each batch while someone listens: three rows a quote", async () => {
    const { t, carol, target, stamp } = await accepted();
    await naming(t, carol, target, stamp, 400, "accepted");
    await sql(
      t.store,
      "INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user', 1)",
      ALICE,
    );
    const moved = async () => ({
      quotes: (
        await sql<{ n: number }>(
          t.store,
          "SELECT count(*) AS n FROM quotes WHERE approval_uri = ? AND state = 'revoked'",
          stamp,
        )
      )[0]!.n,
      journaled: (await sql<{ n: number }>(t.store, "SELECT count(*) AS n FROM stream_events WHERE kind = 'edit'"))[0]!
        .n,
    });
    const request = await deleteStamp(t, carol, stamp);
    expect(request.wrote).toBeLessThanOrEqual(PURGE_BATCH);
    const first = await moved();
    expect(first.journaled).toBe(first.quotes);
    const round = await jobRound(t);
    expect(round.wrote).toBeLessThanOrEqual(PURGE_BATCH);
    const second = await moved();
    expect(second.quotes - first.quotes).toBe(Math.floor((PURGE_BATCH - JOB_BOOKKEEPING_ROWS) / 3));
    expect(second.journaled - first.journaled).toBe(second.quotes - first.quotes);
    expect(round.wrote).toBeGreaterThanOrEqual(3 * (second.quotes - first.quotes));
  }, 60_000);
});

describe("a revocation’s failing batch, and a call’s allowance (RES-5)", () => {
  async function accepted() {
    const w = await world();
    const pair = quotedPair(w.t, w.bob, w.carol);
    expect(await w.t.post(w.bob, create(w.bob, pair.quote))).toBe(202);
    expect(await quoteOf(w.t, pair.quote.id)).toMatchObject({ state: "accepted" });
    return { ...w, ...pair };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const quiet = () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  };

  it("commits the Delete and its revocation when the first batch fails, and the round at its due time revokes", async () => {
    const { t, bob, carol, stamp, quote, target } = await accepted();
    // bob's other quote names the stamp, which does not name it: pending, for the batch alone.
    const other = quoting(bob, target.id, stamp);
    expect(await t.post(bob, create(bob, other))).toBe(202);
    expect(await quoteOf(t, other.id)).toMatchObject({ state: "pending" });
    // The batch rejects the pending quote, then fails at the revocation's end.
    await sql(
      t.store,
      `CREATE TRIGGER test_revocation_fails BEFORE UPDATE OF pending ON quote_revocations WHEN NEW.pending = 0
			BEGIN SELECT RAISE(ABORT, 'test: the batch fails'); END`,
    );
    quiet();
    expect(await quotesCount(t, target.id)).toBe(1);
    expect(await t.post(carol, remove(carol, stamp))).toBe(202);
    // The quote the stamp approved was revoked before the batch (revokeStamp), and stays so; the batch's writes were
    // rolled back; the Delete's retraction and its revocation committed, backing off.
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "revoked" });
    expect(await quotesCount(t, target.id)).toBe(0);
    expect(await quoteOf(t, other.id)).toMatchObject({ state: "pending" });
    expect(
      await sql(
        t.store,
        "SELECT 1 AS x FROM inbound_retractions WHERE actor_uri = ? AND target_uri = ?",
        carol.uri,
        stamp,
      ),
    ).toEqual([{ x: 1 }]);
    expect(await sql(t.store, "SELECT pending, attempts, due_at FROM quote_revocations")).toEqual([
      { pending: 1, attempts: 1, due_at: NOW + JOB_RETRY_DELAYS_MS[0]! },
    ]);
    await sql(t.store, "DROP TRIGGER test_revocation_fails");
    // Not due: a round leaves it. At its due time, it rejects, and the revocation is done and fresh.
    expect(await t.store.runInboundJobs(BUILD, { now: NOW })).toMatchObject({ pending: false });
    expect(await quoteOf(t, other.id)).toMatchObject({ state: "pending" });
    await t.store.runInboundJobs(BUILD, { now: NOW + JOB_RETRY_DELAYS_MS[0]! });
    expect(await quoteOf(t, other.id)).toMatchObject({ state: "rejected" });
    expect(await sql(t.store, "SELECT pending, attempts, due_at FROM quote_revocations")).toEqual([
      { pending: 0, attempts: 0, due_at: null },
    ]);
  });

  // `n` pending revocations by an actor Kopje does not store, oldest first: a batch of each only ends it (one row).
  async function revocations(store: StoreStub, n: number): Promise<void> {
    await sql(
      store,
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?1)
			INSERT INTO quote_revocations (authorization, actor_uri, revoked_at, pending)
			SELECT 'https://gone.example/stamps/' || i, 'https://gone.example/users/y', i, 1 FROM k`,
      n,
    );
  }

  // One round of the inbound jobs as the kernel runs it: its answer, the rows it changed and the rows it read.
  const measuredRound = (store: StoreStub, now = NOW) =>
    runInDurableObject(store, (_instance, state) => {
      let read = 0;
      const real = state.storage.sql;
      const counting = {
        exec: (query: string, ...params: SqlStorageValue[]) => {
          const cursor = real.exec(query, ...params);
          return watchedCursor(cursor, () => (read += cursor.rowsRead));
        },
      } as unknown as SqlStorage;
      const total = () => real.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
      const before = total();
      const result = state.storage.transactionSync(() =>
        runInboundJobs.run(counting, { now }, (fn) => state.storage.transactionSync(fn)),
      );
      return { result, wrote: total() - before, read };
    });

  const left = (store: StoreStub) =>
    sql<{ pending: number; failing: number }>(
      store,
      "SELECT sum(pending = 1) AS pending, sum(attempts > 0) AS failing FROM quote_revocations",
    );

  it("ends 3,000 completable revocations REVOCATION_BATCHES a call, each call reading the same rows", async () => {
    const t = await setup();
    const COUNT = 3000;
    await revocations(t.store, COUNT);
    const calls: { wrote: number; read: number }[] = [];
    for (let more = true; more;) {
      const round = await measuredRound(t.store);
      more = round.result.pending;
      calls.push({ wrote: round.wrote, read: round.read });
      expect(calls.length).toBeLessThanOrEqual(COUNT);
    }
    // At the batch cap each call (the rows, one a revocation, are not at their PURGE_BATCH).
    expect(calls).toHaveLength(COUNT / REVOCATION_BATCHES);
    expect(calls.every((call) => call.wrote === REVOCATION_BATCHES)).toBe(true);
    // The reads do not grow with what is left: the first call (3,000 pending) reads what the one with 200 left does
    // (the last reads its end, with none left, apart).
    expect(calls[0]!.read).toBe(calls.at(-2)!.read);
    expect(await left(t.store)).toEqual([{ pending: 0, failing: 0 }]);
  }, 120_000);

  it("stops a run of revocations that each fail before any write at REVOCATION_BATCHES, each recorded once", async () => {
    const t = await setup();
    const COUNT = REVOCATION_BATCHES + 50;
    await revocations(t.store, COUNT);
    await sql(
      t.store,
      `CREATE TRIGGER test_revocation_fails BEFORE UPDATE OF pending ON quote_revocations WHEN NEW.pending = 0
			BEGIN SELECT RAISE(ABORT, 'test: the batch fails'); END`,
    );
    quiet();
    const first = await measuredRound(t.store);
    // Each failed batch changed no row but its attempt: REVOCATION_BATCHES rows, within PURGE_BATCH.
    expect(first).toMatchObject({ result: { pending: true }, wrote: REVOCATION_BATCHES });
    expect(await left(t.store)).toEqual([{ pending: COUNT, failing: REVOCATION_BATCHES }]);
    const second = await measuredRound(t.store);
    expect(second).toMatchObject({ result: { pending: false }, wrote: COUNT - REVOCATION_BATCHES });
    expect(await left(t.store)).toEqual([{ pending: COUNT, failing: COUNT }]);
    expect(REVOCATION_BATCHES).toBeLessThanOrEqual(PURGE_BATCH);
  }, 60_000);

  // `n` more accepted quotes of carol's target naming the stamp, each by an account of bob's server, and alice
  // listening on `user`: revoking one writes its row, its target's count and its journal row (stream_quote_state), the
  // most a quote writes. Then carol's revocation, recorded without its request's batch.
  async function acceptedQuotes(n: number, retry: [number, number | null]) {
    const w = await accepted();
    await sql(
      w.t.store,
      "INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user', 1)",
      ALICE,
    );
    const carolId = (await sql<{ id: string }>(w.t.store, "SELECT id FROM accounts WHERE uri = ?", w.carol.uri))[0]!.id;
    const targetId = (await statusRow(w.t.store, w.target.id))!.id;
    await sql(
      w.t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			SELECT printf('7%017d', i), 'https://mastodon.example/users/bob/statuses/a' || i,
				(SELECT id FROM accounts WHERE uri = ?2), 'public', '', '2026-10-11T12:00:00.000Z' FROM n`,
      n,
      `${MASTODON}/users/bob`,
    );
    await sql(
      w.t.store,
      `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, approval_uri, updated_at)
			SELECT id, ?1, ?2, ?4, 'accepted', ?3, '2026-10-11T12:00:00.000Z' FROM statuses WHERE id GLOB '7*'`,
      w.target.id,
      targetId,
      w.stamp,
      carolId,
    );
    await sql(
      w.t.store,
      `INSERT INTO quote_revocations (authorization, actor_uri, revoked_at, pending, attempts, due_at)
			VALUES (?, ?, ?, 1, ?, ?)`,
      w.stamp,
      w.carol.uri,
      NOW,
      ...retry,
    );
    const states = () =>
      sql(
        w.t.store,
        "SELECT state, count(*) AS n FROM quotes WHERE approval_uri = ? GROUP BY state ORDER BY state",
        w.stamp,
      );
    return { ...w, targetId, states };
  }

  it("keeps a due retry that runs through within the allowance, its reset included", async () => {
    // More accepted quotes than a call's allowance revokes: the batch takes all the rows the allowance gives it.
    const t = await acceptedQuotes(PURGE_BATCH, [1, NOW - 1]);
    const round = await measuredRound(t.t.store);
    expect(round.wrote).toBeLessThanOrEqual(PURGE_BATCH);
    // Three rows a quote, within the allowance less the reserved row; then the reset.
    const revoked = Math.floor((PURGE_BATCH - 1) / 3);
    expect(round.wrote).toBe(3 * revoked + 1);
    expect(await sql(t.t.store, "SELECT pending, attempts, due_at FROM quote_revocations")).toEqual([
      { pending: 1, attempts: 0, due_at: null },
    ]);
  });

  it("shares a call’s allowance among heavy revocations, each finishing across calls", async () => {
    // Three of carol's stamps, each named by 100 accepted quotes of her target (300 rows to revoke each, 900 in all).
    const t = await acceptedQuotes(0, [0, null]);
    const carolId = (await sql<{ id: string }>(t.t.store, "SELECT id FROM accounts WHERE uri = ?", t.carol.uri))[0]!.id;
    const stamps = [1, 2, 3].map((i) => `${t.stamp}/heavy/${i}`);
    for (const [i, stamp] of stamps.entries()) {
      await sql(
        t.t.store,
        `WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM n WHERE k < 100)
				INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				SELECT printf('8%02d%015d', ?1, k), 'https://mastodon.example/users/bob/statuses/h' || ?1 || '-' || k,
					(SELECT id FROM accounts WHERE uri = ?2), 'public', '', '2026-10-11T12:00:00.000Z' FROM n`,
        i,
        `${MASTODON}/users/bob`,
      );
      await sql(
        t.t.store,
        `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, approval_uri, updated_at)
				SELECT id, ?1, ?2, ?4, 'accepted', ?3, '2026-10-11T12:00:00.000Z' FROM statuses WHERE id GLOB printf('8%02d*', ?5)`,
        t.target.id,
        t.targetId,
        stamp,
        carolId,
        i,
      );
      await sql(
        t.t.store,
        "INSERT INTO quote_revocations (authorization, actor_uri, revoked_at, pending) VALUES (?, ?, ?, 1)",
        stamp,
        t.carol.uri,
        NOW + 1 + i,
      );
    }
    const calls: number[] = [];
    for (let more = true; more;) {
      const round = await measuredRound(t.t.store);
      calls.push(round.wrote);
      more = round.result.pending;
      expect(calls.length).toBeLessThan(10);
    }
    // Every call within its allowance; together they revoke all 300 quotes and end the four revocations.
    expect(calls.every((wrote) => wrote <= PURGE_BATCH)).toBe(true);
    expect(calls.length).toBeGreaterThanOrEqual(Math.ceil(900 / PURGE_BATCH));
    expect(
      await sql(
        t.t.store,
        "SELECT count(*) AS n FROM quotes WHERE approval_uri IN (?, ?, ?) AND state = ?",
        ...stamps,
        "revoked",
      ),
    ).toEqual([{ n: 300 }]);
    expect(await sql(t.t.store, "SELECT count(*) AS n FROM quote_revocations WHERE pending = 1")).toEqual([{ n: 0 }]);
    // A call shared its allowance: one ended a revocation (its 301 rows) and went on with the next.
    expect(Math.max(...calls)).toBeGreaterThan(3 * 100 + 1);
  });

  it("keeps a batch that fails after its writes within the allowance, its attempt included, and rolls them back", async () => {
    // As many quotes as the batch revokes: it revokes them all, then fails at the revocation's end.
    const revoked = Math.floor((PURGE_BATCH - 1) / 3);
    const t = await acceptedQuotes(revoked - 1, [0, null]);
    await sql(
      t.t.store,
      `CREATE TRIGGER test_revocation_fails BEFORE UPDATE OF pending ON quote_revocations WHEN NEW.pending = 0
			BEGIN SELECT RAISE(ABORT, 'test: the batch fails'); END`,
    );
    quiet();
    const before = { states: await t.states(), count: await quotesCount(t.t, t.target.id) };
    const round = await measuredRound(t.t.store);
    expect(round.wrote).toBeLessThanOrEqual(PURGE_BATCH);
    expect(round.wrote).toBe(3 * revoked + 1);
    expect({ states: await t.states(), count: await quotesCount(t.t, t.target.id) }).toEqual(before);
    expect(await sql(t.t.store, "SELECT pending, attempts FROM quote_revocations")).toEqual([
      { pending: 1, attempts: 1 },
    ]);
  });
});

// A server relaying carol's Delete of her stamp (Mastodon forwards it signed with a local sharer's key): dan's.
describe("relayed revocations (ID-1’s exception)", () => {
  async function relayWorld() {
    const w = await world();
    const pair = quotedPair(w.t, w.bob, w.carol);
    expect(await w.t.post(w.bob, create(w.bob, pair.quote))).toBe(202);
    const dan = await mastodonActor(w.t.web, "dan", { origin: RELAY, key: 6 });
    return { ...w, ...pair, dan };
  }

  function deletion(actor: TestActor, object: string) {
    return {
      "@context": [AS, "https://w3id.org/security/v1"],
      id: `${actor.uri}#delete-${nextId()}`,
      type: "Delete",
      actor: actor.uri,
      to: [PUBLIC],
      object,
    };
  }

  // An RsaSignature2017 as Mastodon's always_sign writes it, by `signer`'s key under `keyId`.
  function ldSigned(json: Record<string, unknown>, signer: TestActor, keyId = signer.keyId) {
    return signJsonLd(json, signer.privateKey, new URL(keyId), { contextLoader: contexts }) as Promise<
      Record<string, unknown>
    >;
  }

  it("applies Mastodon's stamp Delete, its QuoteAuthorization embedded, as the author's", async () => {
    const { t, carol, dan, stamp, quote, target } = await relayWorld();
    const body = mastodonStampDelete(carol, { uri: stamp, quoting: quote.id, quoted: target.id });
    expect(await t.post(dan, await mastodonSigned(body, carol))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "revoked" });
  });

  it("applies Mastodon 4.7's stamp Delete, its signature with expires, as the author's", async () => {
    const { t, carol, dan, stamp, quote, target } = await relayWorld();
    const body = mastodonStampDelete(carol, { uri: stamp, quoting: quote.id, quoted: target.id });
    expect(await t.post(dan, await mastodon47Signed(body, carol))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "revoked" });
  });

  it("applies the author’s LD-signed Delete as the author’s", async () => {
    const { t, carol, dan, stamp, quote, target } = await relayWorld();
    const signed = await ldSigned(deletion(carol, stamp), carol);
    expect(await t.post(dan, signed)).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "revoked" });
    expect(await quotesCount(t, target.id)).toBe(0);
  });

  it.each([
    ["a forged signature (another key under the author’s key id)", "forged"],
    ["a proof by another actor’s key", "other"],
    ["a proof covering another object", "tampered"],
  ])("drops %s, the quote kept though its stamp is gone", async (_name, kind) => {
    const { t, carol, dan, stamp, quote } = await relayWorld();
    // Gone: handed on unproven, the relay would have the quote verified again and revoked.
    t.web.fail(stamp, 404);
    let body: Record<string, unknown>;
    if (kind === "forged") {
      body = await ldSigned(deletion(carol, stamp), { ...carol, privateKey: dan.privateKey });
    } else if (kind === "other") {
      body = await ldSigned(deletion(carol, stamp), dan);
    } else {
      body = { ...(await ldSigned(deletion(carol, `${stamp}0`), carol)), object: stamp };
    }
    expect(await t.post(dan, body)).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
  });

  it("drops a proof whose signed graph is not a Delete, a `type` added under a context that drops it", async () => {
    const { t, carol, dan, stamp, quote } = await relayWorld();
    t.web.fail(stamp, 404);
    const { type: _type, ...untyped } = deletion(carol, stamp);
    const signed = await ldSigned(untyped, carol);
    const relayed = { ...signed, "@context": [...(signed["@context"] as unknown[]), { type: null }], type: "Delete" };
    expect(await t.post(dan, relayed)).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
  });

  it("drops a signed Update of the stamp relayed as a Delete through a context that nests the signature", async () => {
    const { t, carol, dan, stamp, quote } = await relayWorld();
    t.web.fail(stamp, 404);
    const update = { ...deletion(carol, stamp), id: `${stamp}#updates/${nextId()}`, type: "Update" };
    const signed = await ldSigned(update, carol);
    // `type` read as Update, and the signature, nested into the activity, adding its own type read as Delete.
    const nest = { Delete: "as:Update", signature: "@nest", RsaSignature2017: "as:Delete" };
    const relayed = { ...signed, "@context": [...(signed["@context"] as unknown[]), nest], type: "Delete" };
    expect(await t.post(dan, relayed)).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
  });

  it("drops an author proof on any other activity, and applies one on a status as the author's Delete", async () => {
    const { t, carol, dan, target, quote } = await relayWorld();
    const boost = await ldSigned({ ...deletion(carol, target.id), type: "Announce" }, carol);
    // No relay of another type is applied: 202, logged, nothing changed.
    expect(await loggedRefusals(() => t.post(dan, boost))).toEqual({
      status: 202,
      refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "relay-not-applied" }]],
    });
    expect(await statusRow(t.store, target.id)).toBeDefined();
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
    // carol's Delete of her public status, relayed with her proof: the status goes and the quote of it is detached, as
    // by her own Delete (test/relayed-delete.test.ts).
    const statusDelete = await ldSigned(deletion(carol, target.id), carol);
    expect(await t.post(dan, statusDelete)).toBe(202);
    await settle(t.store);
    expect(await statusRow(t.store, target.id)).toBeUndefined();
    expect(await quoteOf(t, quote.id)).toMatchObject({ quoted_status_id: null, state: "deleted" });
  });

  it("without a proof, only verifies the quote again: kept while the stamp holds, revoked once it is gone", async () => {
    const { t, carol, dan, stamp, quote } = await relayWorld();
    expect(await t.post(dan, deletion(carol, stamp))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", verify_after: null });
    expect(await sql(t.store, "SELECT count(*) AS n FROM quote_revocations")).toEqual([{ n: 0 }]);
    t.web.fail(stamp, 404);
    expect(await t.post(dan, deletion(carol, stamp))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "revoked" });
  });

  it("applies the author’s FEP-8b32 proof", async () => {
    const { t, bob, dan } = await relayWorld();
    // erin, whose document carries an Ed25519 assertion method (Multikey), quoted by bob with a stamp.
    const rsa = (await crypto.subtle.generateKey(
      { ...RSA_ALGORITHM, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const ed = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    const uri = `${OTHER}/users/erin`;
    const person = new Person({
      id: new URL(uri),
      preferredUsername: "erin",
      inbox: new URL(`${uri}/inbox`),
      publicKey: new CryptographicKey({
        id: new URL(`${uri}#main-key`),
        owner: new URL(uri),
        publicKey: rsa.publicKey,
      }),
      assertionMethods: [
        new Multikey({ id: new URL(`${uri}#ed25519-key`), controller: new URL(uri), publicKey: ed.publicKey }),
      ],
    });
    const document = await person.toJsonLd({ format: "compact", contextLoader: contexts });
    t.web.serve(uri, document);
    serveOwnHandle(t.web, document as Record<string, unknown>);
    const erin: TestActor = {
      uri,
      keyId: `${uri}#main-key`,
      privateKey: rsa.privateKey,
      pem: await exportSpki(rsa.publicKey),
      document: document as Record<string, unknown>,
    };
    const pair = quotedPair(t, bob, erin);
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted" });
    const unsigned = new Delete({
      id: new URL(`${uri}#delete-${nextId()}`),
      actor: new URL(uri),
      object: new URL(pair.stamp),
    });
    const signed = await signObject(unsigned, ed.privateKey, new URL(`${uri}#ed25519-key`), {
      contextLoader: contexts,
      documentLoader: contexts,
    });
    const json = (await signed.toJsonLd({ format: "compact", contextLoader: contexts })) as Record<string, unknown>;
    // Tampered, it is dropped, the quote kept though its stamp is gone; as signed, applied.
    t.web.fail(pair.stamp, 404);
    expect(await t.post(dan, { ...json, object: `${pair.stamp}0` })).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted" });
    expect(await t.post(dan, json)).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "revoked" });
  });

  // carol's stamp Delete as a Mastodon holding the quoting status forwards it (Activity::Delete#revoke_quote): her
  // body and signature, its @context replaced by the forwarder's full_context (author-proof.ts PROFILES).
  const revocations = (t: Setup) => sql(t.store, "SELECT authorization, actor_uri FROM quote_revocations");
  const retractions = (t: Setup, actor: TestActor) =>
    sql(t.store, "SELECT target_uri FROM inbound_retractions WHERE actor_uri = ?", actor.uri);
  type Pair = { stamp: string; quote: Note; target: Note };
  const stampDelete = (carol: TestActor, { stamp, quote, target }: Pair) =>
    mastodonStampDelete(carol, { uri: stamp, quoting: quote.id, quoted: target.id });
  const SENDERS = [
    ["Mastodon's", (carol: TestActor, pair: Pair) => mastodonSigned(stampDelete(carol, pair), carol)],
    [
      "Mastodon 4.7's with expires",
      (carol: TestActor, pair: Pair) => mastodon47Signed(stampDelete(carol, pair), carol),
    ],
    ["Kopje's", (carol: TestActor, pair: Pair) => ldSigned(stampDeleteActivity(carol.uri, pair.stamp), carol)],
  ] as const;

  it.each(
    MASTODON_FORWARDED_CONTEXTS.flatMap(([release, context]) =>
      SENDERS.map(([name, sign]) => [name, release, context, sign] as const),
    ),
  )(
    "applies a stamp's Delete as a Mastodon forwards it, its author's signature kept, with no fetch of the stamp: %s, under %s",
    async (_name, _release, context, sign) => {
      const { t, carol, dan, stamp, quote, target } = await relayWorld();
      const body = mastodonForwarded(await sign(carol, { stamp, quote, target }), context);
      const from = t.web.fetched.length;
      expect(await loggedRefusals(() => t.post(dan, body))).toEqual({ status: 202, refused: [] });
      await settle(t.store);
      expect(await quoteOf(t, quote.id)).toMatchObject({ state: "revoked" });
      expect(await revocations(t)).toEqual([{ authorization: stamp, actor_uri: carol.uri }]);
      expect(await retractions(t, carol)).toEqual([{ target_uri: stamp }]);
      // The job rounds included: carol's document once, the stamp never.
      expect(t.web.fetched.slice(from).filter((url) => url === carol.uri)).toHaveLength(1);
      expect(t.web.fetched.slice(from)).not.toContain(stamp);
      // Another server holding the quoting status forwards it too: one more author fetch, no row added.
      const eve = await mastodonActor(t.web, "eve", { origin: THIRD, key: 7 });
      expect(await t.post(eve, body)).toBe(202);
      await settle(t.store);
      expect(await revocations(t)).toEqual([{ authorization: stamp, actor_uri: carol.uri }]);
      expect(await retractions(t, carol)).toEqual([{ target_uri: stamp }]);
      expect(t.web.fetched.slice(from).filter((url) => url === carol.uri)).toHaveLength(2);
      expect(t.web.fetched.slice(from)).not.toContain(stamp);
    },
  );

  it.each([
    [
      "the object changed after signing",
      async (carol: TestActor, _dan: TestActor, pair: Pair) => {
        const signed = mastodonForwarded(
          await mastodonSigned(stampDelete(carol, pair), carol),
          MASTODON_47_FORWARDED_CONTEXT,
        );
        return { ...signed, object: { ...(signed.object as Json), interactingObject: `${pair.quote.id}0` } };
      },
    ],
    [
      "signed by the relayer's key under the author's key id",
      async (carol: TestActor, dan: TestActor, pair: Pair) =>
        mastodonForwarded(
          await mastodonSigned(stampDelete(carol, pair), { ...carol, privateKey: dan.privateKey }),
          MASTODON_47_FORWARDED_CONTEXT,
        ),
    ],
    [
      "a Mastodon 4.7 signature whose expires is earlier than the request",
      async (carol: TestActor, _dan: TestActor, pair: Pair) =>
        mastodonForwarded(
          await mastodon47Signed(stampDelete(carol, pair), carol, {
            created: signTime(NOW - 2 * DAY),
            expires: signTime(NOW - 1000),
          }),
          MASTODON_47_FORWARDED_CONTEXT,
        ),
    ],
  ])(
    "drops a forwarded stamp Delete whose proof does not hold, the quote kept though its stamp is gone: %s",
    async (_name, build) => {
      const { t, carol, dan, stamp, quote, target } = await relayWorld();
      // Gone: handed on unproven, the relay would have the quote verified again and revoked.
      t.web.fail(stamp, 404);
      const body = await build(carol, dan, { stamp, quote, target });
      const from = t.web.fetched.length;
      expect(await loggedRefusals(() => t.post(dan, body))).toEqual({
        status: 202,
        refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "proof-invalid" }]],
      });
      await settle(t.store);
      expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
      expect(await revocations(t)).toEqual([]);
      expect(await retractions(t, carol)).toEqual([]);
      expect(t.web.fetched.slice(from)).not.toContain(stamp);
    },
  );

  // ldSignedBodyReadable drops it before its proof is read: a stamp term redefined is not Mastodon's vocabulary.
  it("drops a forwarded stamp Delete whose 4.7 context redefines a stamp term, the quote kept though its stamp is gone", async () => {
    const { t, carol, dan, stamp, quote, target } = await relayWorld();
    t.web.fail(stamp, 404);
    const context = [
      ...MASTODON_47_FORWARDED_CONTEXT.slice(0, -1),
      { ...(MASTODON_47_FORWARDED_CONTEXT.at(-1) as Json), interactingObject: { "@id": "as:object", "@type": "@id" } },
    ];
    // Signed under that context, so that its signature verifies.
    const body = await mastodonSigned({ ...stampDelete(carol, { stamp, quote, target }), "@context": context }, carol);
    const from = t.web.fetched.length;
    expect(await loggedRefusals(() => t.post(dan, body))).toEqual({
      status: 202,
      refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "ld-context" }]],
    });
    await settle(t.store);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
    expect(await revocations(t)).toEqual([]);
    expect(await retractions(t, carol)).toEqual([]);
    expect(t.web.fetched.slice(from)).not.toContain(stamp);
  });

  // OPS-1: carol's stamp Delete as Mastodon 4.7.5 forwards it, her signature expiring at NOW + 1 h, spooled by dan at
  // `at` and replayed at NOW + 3 h.
  it("judges a forwarded stamp Delete's expires at its spool time", async () => {
    const replayed = async (at: number) => {
      const { t, carol, dan, stamp, quote, target } = await relayWorld();
      const signed = await mastodon47Signed(stampDelete(carol, { stamp, quote, target }), carol, {
        expires: signTime(NOW + HOUR),
      });
      const maintenance = harness(
        t.store,
        { MAINTENANCE: "readonly" },
        BUILD,
        { keygen: fixtureKeyGen, loader: t.web.loader },
        () => at,
      );
      const body = mastodonForwarded(signed, MASTODON_47_FORWARDED_CONTEXT);
      const spooled = await maintenance.request("/inbox", await signedInit(dan, "/inbox", body, { at }));
      expect(spooled.status).toBe(202);
      expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
      const deps = { ...inboxDeps(() => t.store, t.web.loader), now: () => NOW + 3 * HOUR };
      const { refused } = await loggedRefusals(async () => {
        await maintenance.queue.deliver((batch) => handleQueue(batch, { ...t.env, MAINTENANCE: "off" } as Env, deps));
        return 202;
      });
      expect(maintenance.queue.pending).toEqual([]);
      return { state: (await quoteOf(t, quote.id))?.state, refused };
    };
    expect(await replayed(NOW)).toEqual({ state: "revoked", refused: [] });
    expect(await replayed(NOW + 2 * HOUR)).toEqual({
      state: "accepted",
      refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "proof-invalid" }]],
    });
  });
});

// The detached quote of a local status `uri` that is gone or withdrawn stays as it is under implicit and explicit Updates
// (the latter at `minute`:01-:03) that name `uri` with Kopje's stamp, with another server's stamp, and in a legacy form
// (VIS-28, R35).
async function keepsDetached(t: Setup, bob: TestActor, carol: TestActor, quote: Note, uri: string, minute: string) {
  const detached = { quoted_uri: uri, quoted_status_id: null, state: "deleted", approval_uri: null, legacy: 0 };
  expect(await quoteOf(t, quote.id)).toMatchObject(detached);
  const { quote: _q, ...legacy } = quote;
  const variants = [
    { ...quote, quoteAuthorization: `${ALICE_URI}/quote_authorizations/1` },
    { ...quote, quoteAuthorization: stampUri(carol) },
    legacy,
  ];
  for (const [i, note] of variants.entries()) {
    expect(await t.post(bob, { ...update(bob, note, ""), id: `${quote.id}#implicit-${i}` })).toBe(202);
    expect(await quoteOf(t, quote.id), `implicit ${i}`).toMatchObject(detached);
    expect(await t.post(bob, update(bob, note, `${minute}:0${i + 1}Z`))).toBe(202);
    expect(await quoteOf(t, quote.id), `explicit ${i}`).toMatchObject(detached);
  }
}

describe("deleting a quoted or quoting status", () => {
  it("detaches the quotes of a remote status its author deletes, and removes its own", async () => {
    const { t, bob, carol } = await world();
    const { target, quote } = quotedPair(t, bob, carol);
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    await followed(t, carol);
    expect(await t.post(carol, remove(carol, target.id))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ quoted_status_id: null, state: "deleted", verify_after: null });
    // bob deletes his quote: its row goes with it.
    expect(await t.post(bob, remove(bob, quote.id))).toBe(202);
    expect(await sql(t.store, "SELECT count(*) AS n FROM quotes")).toEqual([{ n: 0 }]);
  });

  it("detaches the quotes of a local status deleted by its author, and uncounts a quote it made", async () => {
    const { t, bob } = await world();
    const mine = await localStatus(t, { status: "quotable", visibility: "public" });
    const theirs = mastodonNote(bob);
    expect(await t.post(bob, create(bob, theirs))).toBe(202);
    // bob's accepted quote of alice's status (as a QuoteRequest's acceptance writes it), and a pending one; and
    // alice's status quoting bob's (as authoring writes it), accepted.
    const accepted = quoting(bob, mine.uri, null);
    const pending = quoting(bob, mine.uri, null);
    expect(await t.post(bob, create(bob, accepted))).toBe(202);
    expect(await t.post(bob, create(bob, pending))).toBe(202);
    await sql(
      t.store,
      "UPDATE quotes SET state = 'accepted' WHERE status_id = (SELECT id FROM statuses WHERE uri = ?)",
      accepted.id,
    );
    await sql(
      t.store,
      `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, updated_at)
			SELECT ?1, uri, id, account_id, 'accepted', '2026-10-12T00:00:00.000Z' FROM statuses WHERE uri = ?2`,
      mine.id,
      theirs.id,
    );
    expect(await quotesCount(t, mine.uri)).toBe(1);
    expect(await quotesCount(t, theirs.id)).toBe(1);
    const deleted = await t.request(`/api/v1/statuses/${mine.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    expect(deleted.status).toBe(200);
    // Its own quote leaves its target's count at once; the quotes of it are detached by its job.
    expect(await quotesCount(t, theirs.id)).toBe(0);
    await settle(t.store);
    expect(await quoteOf(t, accepted.id)).toMatchObject({
      quoted_status_id: null,
      state: "deleted",
      verify_after: null,
    });
    expect(await quoteOf(t, pending.id)).toMatchObject({
      quoted_status_id: null,
      state: "pending",
      verify_after: null,
    });
    expect(await quotesCount(t, theirs.id)).toBe(0);
  });

  it("keeps a detached quote of a local status deleted under any Update that names it (VIS-28, R35)", async () => {
    const { t, bob, carol } = await world();
    const mine = await localStatus(t, { status: "quotable", visibility: "public" });
    const other = await localStatus(t, { status: "kept", visibility: "public" });
    const quote = quoting(bob, mine.uri, null);
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    await sql(
      t.store,
      "UPDATE quotes SET state = 'accepted' WHERE status_id = (SELECT id FROM statuses WHERE uri = ?)",
      quote.id,
    );
    const deleted = await t.request(`/api/v1/statuses/${mine.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    expect(deleted.status).toBe(200);
    await settle(t.store);
    await keepsDetached(t, bob, carol, quote, mine.uri, "2026-10-11T12:30");
    // A Tombstone stays deleted, another quoted status starts over, and no quote removes it, as before.
    const tombstone = { ...quote, quote: { type: "Tombstone", id: mine.uri } };
    expect(await t.post(bob, update(bob, tombstone, "2026-10-11T12:31:00Z"))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ quoted_uri: mine.uri, state: "deleted" });
    const moved = { ...quote, quote: other.uri, _misskey_quote: other.uri, quoteUri: other.uri };
    expect(await t.post(bob, update(bob, moved, "2026-10-11T12:32:00Z"))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ quoted_uri: other.uri, state: "pending" });
    const { quote: _q, _misskey_quote: _m, quoteUri: _u, ...plain } = quote;
    expect(await t.post(bob, update(bob, plain as Note, "2026-10-11T12:33:00Z"))).toBe(202);
    expect(await quoteOf(t, quote.id)).toBeUndefined();
    // A Tombstone of a local status that still exists, then a Note naming it: pending again, with its target.
    const gone = { ...plain, quote: { type: "Tombstone", id: other.uri } };
    expect(await t.post(bob, update(bob, gone, "2026-10-11T12:34:00Z"))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ quoted_uri: other.uri, state: "deleted" });
    expect(await t.post(bob, update(bob, moved, "2026-10-11T12:35:00Z"))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ quoted_uri: other.uri, state: "pending" });
    expect((await quoteOf(t, quote.id))?.quoted_status_id).not.toBeNull();
  });

  it("keeps a quote detached while its local status's removal runs deleted under any Update that names it", async () => {
    const { t, bob, carol } = await world();
    const mine = await localStatus(t, { status: "quotable", visibility: "public" });
    const quote = quoting(bob, mine.uri, null);
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    const deleted = await t.request(`/api/v1/statuses/${mine.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    expect(deleted.status).toBe(200);
    expect(await sql(t.store, "SELECT withdrawn FROM statuses WHERE id = ?", mine.id)).toEqual([{ withdrawn: 1 }]);
    // A batch of the removal detached the quote; the status row is still there, withdrawn.
    await sql(
      t.store,
      `UPDATE quotes SET quoted_status_id = NULL, quoted_account_id = NULL, state = 'deleted', verify_after = NULL
			WHERE quoted_status_id = ?`,
      mine.id,
    );
    await keepsDetached(t, bob, carol, quote, mine.uri, "2026-10-11T12:30");
  });
});

describe("verifying quotes in stages: rounds, budgets, leases, generations and races", () => {
  // A redirect chain of `hops` same-origin hops ending at `document`, served at `uri`.
  function redirected(web: RemoteWeb, uri: string, document: unknown, hops: number) {
    for (let i = 0; i < hops; i++) {
      web.redirect(i === 0 ? uri : `${uri}/r${i}`, `${uri}/r${i + 1}`);
    }
    web.serve(`${uri}/r${hops}`, document);
  }

  it("keys a revocation by the author: another actor’s Delete of the same stamp URI revokes nothing of theirs", async () => {
    const { t, bob, carol } = await world();
    const mallory = await mastodonActor(t.web, "mallory", { origin: OTHER, key: 5 });
    await followed(t, mallory);
    const pair = quotedPair(t, bob, carol);
    // Before the legitimate quote: mallory self-quotes naming carol's stamp URI, then deletes that URI.
    const own = mastodonNote(mallory);
    expect(await t.post(mallory, create(mallory, own))).toBe(202);
    const poison = quoting(mallory, own.id, pair.stamp);
    expect(await t.post(mallory, create(mallory, poison))).toBe(202);
    expect(await t.post(mallory, remove(mallory, pair.stamp))).toBe(202);
    expect(await quoteOf(t, poison.id)).toMatchObject({ state: "revoked" });
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted" });
    // After it: poisoned again (a second self-quote), then checked again through an unproven relay of carol's
    // Delete, while carol's stamp still holds: still accepted.
    const again = quoting(mallory, own.id, pair.stamp);
    expect(await t.post(mallory, create(mallory, again))).toBe(202);
    expect(await t.post(mallory, remove(mallory, pair.stamp))).toBe(202);
    const dan = await mastodonActor(t.web, "dan", { origin: RELAY, key: 6 });
    const relay = {
      "@context": AS,
      id: `${carol.uri}#delete-${nextId()}`,
      type: "Delete",
      actor: carol.uri,
      object: pair.stamp,
    };
    expect(await t.post(dan, relay)).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: null });
    expect(await quotesCount(t, pair.target.id)).toBe(1);
  });

  it("makes progress across rounds when the stages need more than a budget, and starves no other quote", async () => {
    const { t, bob } = await world();
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 7 });
    // erin's status and her actor document each behind five redirects (six fetches each), her stamp behind two.
    const target = mastodonNote(erin);
    redirected(t.web, target.id, { "@context": AS, ...target }, 5);
    redirected(t.web, erin.uri, erin.document, 5);
    const stamp = stampUri(erin);
    const heavy = quoting(bob, target.id, stamp);
    redirected(
      t.web,
      stamp,
      {
        "@context": QUOTE_CONTEXT,
        type: "QuoteAuthorization",
        id: stamp,
        attributedTo: erin.uri,
        interactingObject: heavy.id,
        interactionTarget: target.id,
      },
      2,
    );
    expect(await t.postOnly(bob, create(bob, heavy))).toBe(202);
    // A healthy self-quote of bob's, due too, behind the heavy one.
    const own = mastodonNote(bob);
    const healthy = quoting(bob, own.id, null);
    t.web.serve(own.id, { "@context": AS, ...own });
    expect(await t.postOnly(bob, create(bob, healthy))).toBe(202);
    const deps = { ...inboxDeps(() => t.store, t.web.loader), now: () => NOW };
    // One round, each stage with a whole budget: the heavy quote (due first) is accepted, and the healthy one beside it.
    await verifyQuotes(t.env, deps);
    expect(await quoteOf(t, heavy.id)).toMatchObject({ state: "accepted", verify_after: null, attempts: 0 });
    expect(await quoteOf(t, healthy.id)).toMatchObject({ state: "accepted" });
    expect(await quotesCount(t, target.id)).toBe(1);
  });

  it("gives up a stage that never fits a whole budget, asking for no round until the backoff ends", async () => {
    const { t, bob } = await world();
    // erin's document behind four redirects, each hop answering a draft-cavage signature 401 and the RFC 9421 retry
    // with the next hop: ten fetches in one stage, each load within MAX_REDIRECTS, two more than a budget.
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 7 });
    redirected(t.web, erin.uri, erin.document, 4);
    const hops = [erin.uri, ...Array.from({ length: 4 }, (_, i) => `${erin.uri}/r${i + 1}`)];
    for (const hop of hops) {
      t.web.rfc9421Only.add(hop);
    }
    expect(2 * hops.length).toBeGreaterThan(REQUEST_MAX_FETCHES);
    const pair = quotedPair(t, bob, erin);
    expect(await t.postOnly(bob, create(bob, pair.quote))).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ attempts: 0, verify_after: NOW });
    let at = NOW;
    const round = () => verifyQuotes(t.env, { ...inboxDeps(() => t.store, t.web.loader), now: () => at });
    // A round that only fails asks for no other: the backoff says when the work is due again.
    t.web.fetched.length = 0;
    expect(await round()).toBe(false);
    // The stage's fetches: each hop twice, until the budget refuses the ninth.
    expect(t.web.fetched.filter((url) => hops.includes(url))).toEqual(
      hops.flatMap((hop) => [hop, hop]).slice(0, REQUEST_MAX_FETCHES),
    );
    // The same load within one budget, signed as a stage's: refused by the budget itself.
    const fetchedBefore = t.web.fetched.length;
    const l = (await remoteLoaders(t.web))();
    await expect(l.document(erin.uri)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(t.web.fetched.slice(fetchedBefore)).toEqual(hops.flatMap((hop) => [hop, hop]).slice(0, REQUEST_MAX_FETCHES));
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ attempts: 1, verify_after: NOW + QUOTE_BACKOFF_MS[0]! });
    for (const delay of QUOTE_BACKOFF_MS) {
      at += delay;
      expect(await round()).toBe(false);
    }
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({
      state: "pending",
      attempts: QUOTE_BACKOFF_MS.length + 1,
      verify_after: null,
    });
  });

  it("charges a failing author fetch an attempt, and gives up after the last", async () => {
    const { t, bob } = await world();
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 7 });
    const pair = quotedPair(t, bob, erin);
    t.web.fail(erin.uri, 503);
    // The round after the inbox request is the first try; five retries follow.
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending", attempts: 1 });
    let at = NOW;
    for (const delay of QUOTE_BACKOFF_MS) {
      at += delay;
      await rounds(t, at);
    }
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({
      state: "pending",
      attempts: QUOTE_BACKOFF_MS.length + 1,
      verify_after: null,
    });
    expect(await sql(t.store, "SELECT count(*) AS n FROM quotes WHERE need_author IS NOT NULL")).toEqual([{ n: 0 }]);
  });

  it("verifies with the local follower’s key a followers-only self-quote received at the shared inbox", async () => {
    const { t, bob } = await world();
    const followers = `${bob.uri}/followers`;
    const own = mastodonNote(bob, { to: [followers], cc: [] });
    t.web.serve(own.id, { "@context": AS, ...own });
    t.web.signedOnly.set(own.id, `${ALICE_URI}#main-key`);
    const quote = quoting(bob, own.id, null, { to: [followers], cc: [] });
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", fetch_as: ALICE });
    expect(t.web.signers[t.web.fetched.indexOf(own.id)]).toBe(`${ALICE_URI}#main-key`);
  });

  it.each([
    ["a Tombstone", () => ({ type: "Tombstone" })],
    ["a status Kopje does not have", () => `${OTHER}/users/carol/statuses/unknown`],
  ])("takes an accepted quote off its target when an Update replaces it with %s", async (_name, replacement) => {
    const { t, bob, carol } = await world();
    const { target, quote } = quotedPair(t, bob, carol);
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    expect(await quotesCount(t, target.id)).toBe(1);
    const replaced = { ...quote, quote: replacement(), _misskey_quote: undefined, quoteUri: undefined };
    expect(await t.post(bob, update(bob, replaced as Note, "2026-10-11T12:30:00Z"))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ quoted_status_id: null });
    expect(await quotesCount(t, target.id)).toBe(0);
  });

  it("verifies the quotes past the linking window by their uri", async () => {
    const { t, carol } = await world();
    await followed(t, carol);
    const target = mastodonNote(carol);
    const carolId = (await sql<{ id: string }>(t.store, "SELECT id FROM accounts WHERE uri = ?", carol.uri))[0]!.id;
    // 101 self-quotes of carol's that arrived before the status they quote, their work done for now.
    const count = MAX_LINKED_QUOTES + 1;
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			SELECT printf('8%017d', i), ?2 || '/q' || i, ?3, 'public', '', '2026-10-11T12:00:00.000Z' FROM n`,
      count,
      `${carol.uri}/statuses`,
      carolId,
    );
    await sql(
      t.store,
      `INSERT INTO quotes (status_id, quoted_uri, state, hops, updated_at)
			SELECT id, ?1, 'pending', 2, '2026-10-11T12:00:00.000Z' FROM statuses WHERE id GLOB '8*'`,
      target.id,
    );
    t.web.serve(target.id, { "@context": AS, ...target });
    expect(await t.post(carol, create(carol, target))).toBe(202);
    expect(await sql(t.store, "SELECT count(*) AS n FROM quotes WHERE quoted_status_id IS NULL")).toEqual([{ n: 1 }]);
    // The last one's work comes due (its status arriving again, say).
    await sql(t.store, "UPDATE quotes SET verify_after = ? WHERE quoted_status_id IS NULL", NOW);
    await rounds(t, NOW);
    expect(await sql(t.store, "SELECT state, count(*) AS n FROM quotes GROUP BY state")).toEqual([
      { state: "accepted", n: count },
    ]);
    expect(await quotesCount(t, target.id)).toBe(count);
  }, 60_000);

  it("stores an embedded quoted Note of the sender’s own, and only that", async () => {
    const { t, bob, carol } = await world();
    const followers = `${bob.uri}/followers`;
    // bob's followers-only status, served to nobody, embedded in his quote of it.
    const own = mastodonNote(bob, { to: [followers], cc: [] });
    const quote = quoting(bob, own.id, null, { quote: own, to: [followers], cc: [] });
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    expect(await statusRow(t.store, own.id)).toMatchObject({ visibility: "private" });
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
    expect(t.web.fetched).not.toContain(own.id);
    // carol's Note embedded in bob's quote is not bob's to vouch for: it is fetched (gone here), never stored.
    const hers = mastodonNote(carol);
    const foreign = quoting(bob, hers.id, null, { quote: hers });
    expect(await t.post(bob, create(bob, foreign))).toBe(202);
    expect(await statusRow(t.store, hers.id)).toBeUndefined();
    expect(await quoteOf(t, foreign.id)).toMatchObject({ state: "pending", quoted_status_id: null });
    expect(t.web.fetched).toContain(hers.id);
  });

  it("stores a quoted status from a fresh fetch only: a stage never resumes from an old copy", async () => {
    const { t, bob } = await world();
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 7 });
    const pair = quotedPair(t, bob, erin);
    // The status is public when first fetched; its author cannot be fetched yet.
    t.web.fail(erin.uri, 503);
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending", attempts: 1 });
    expect(await sql(t.store, "SELECT need_author FROM quotes")).toEqual([{ need_author: erin.uri }]);
    // Before the next round its server makes it followers-only (and keeps the stamp).
    t.web.serve(erin.uri, erin.document);
    t.web.serve(pair.target.id, { "@context": AS, ...pair.target, to: [`${erin.uri}/followers`], cc: [] });
    await rounds(t, NOW + QUOTE_BACKOFF_MS[0]!);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending", verify_after: null });
    expect(await statusRow(t.store, pair.target.id)).toBeUndefined();
    expect(await quotesCount(t, pair.target.id)).toBeUndefined();
  });

  it("fails only the quote whose stage the Store cannot apply, charged and given up, and verifies the others", async () => {
    const { t, bob, carol } = await world();
    const bad = quotedPair(t, bob, carol);
    const good = quotedPair(t, bob, carol);
    // Both stored with their work due, without inline verification (as a Worker that died would leave them).
    for (const quote of [bad.quote, good.quote]) {
      await t.store.receiveActivity(BUILD, {
        now: NOW,
        origin: LOCAL,
        actorUri: bob.uri,
        actor: null,
        actorRevision: null,
        activity: { type: "Create", id: `${quote.id}/activity`, object: parseRemoteStatus(quote)! },
      });
    }
    const badId = (await statusRow(t.store, bad.quote.id))!.id;
    // A Store that cannot apply the bad quote's stage (as a document past the row size limit would make it).
    const stub = t.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const failing = new Proxy(t.store, {
      get(_target, key: string) {
        return (...args: unknown[]) =>
          key === "completeQuote" && (args[1] as { statusId: string }).statusId === badId
            ? Promise.reject(new Error("string or blob too big: SQLITE_TOOBIG"))
            : stub[key]!(...args);
      },
    });
    let at = NOW;
    const round = () => verifyQuotes(t.env, { ...inboxDeps(() => failing, t.web.loader), now: () => at });
    await round();
    expect(await quoteOf(t, good.quote.id)).toMatchObject({ state: "accepted" });
    expect(await quoteOf(t, bad.quote.id)).toMatchObject({ state: "pending", attempts: 1 });
    for (const delay of QUOTE_BACKOFF_MS) {
      at += delay;
      await round();
    }
    expect(await quoteOf(t, bad.quote.id)).toMatchObject({
      state: "pending",
      attempts: QUOTE_BACKOFF_MS.length + 1,
      verify_after: null,
    });
  });

  it("takes an embedded target an Update brings for a quote it does not change", async () => {
    const { t, bob } = await world();
    const followers = `${bob.uri}/followers`;
    // A self-quote naming bob's followers-only status by URI: unfetchable, so pending.
    const own = mastodonNote(bob, { to: [followers], cc: [] });
    const quote = quoting(bob, own.id, null, { to: [followers], cc: [] });
    expect(await t.post(bob, create(bob, quote))).toBe(202);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "pending", verify_after: null });
    // A newer Update embeds it, the quote otherwise unchanged.
    expect(await t.post(bob, update(bob, { ...quote, quote: own }, "2026-10-11T12:30:00Z"))).toBe(202);
    expect(await statusRow(t.store, own.id)).toMatchObject({ visibility: "private" });
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
  });

  it("refetches the quoted status for the stage that stores it, never from the first stage’s fetch", async () => {
    const { t, bob } = await world();
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 7 });
    const pair = quotedPair(t, bob, erin);
    // Stored without inline verification; the round runs every stage. Right after the first fetch of the status, its
    // server makes it followers-only.
    await t.store.receiveActivity(BUILD, {
      now: NOW,
      origin: LOCAL,
      actorUri: bob.uri,
      actor: null,
      actorRevision: null,
      activity: { type: "Create", id: `${pair.quote.id}/activity`, object: parseRemoteStatus(pair.quote)! },
    });
    const loader = {
      ...t.web.loader,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const response = t.web.fetch(input, init);
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (url.href === pair.target.id) {
          t.web.serve(pair.target.id, { "@context": AS, ...pair.target, to: [`${erin.uri}/followers`], cc: [] });
        }
        return response;
      }) as typeof fetch,
    };
    await verifyQuotes(t.env, { ...inboxDeps(() => t.store, loader), now: () => NOW });
    expect(t.web.fetched.filter((url) => url === pair.target.id)).toHaveLength(2);
    expect(await statusRow(t.store, pair.target.id)).toBeUndefined();
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending" });
  });

  // The quote stored with its work due and no inline verification, and the Store's calls a verifier makes.
  async function stored(t: Setup, quote: Note) {
    await t.store.receiveActivity(BUILD, {
      now: NOW,
      origin: LOCAL,
      actorUri: quote.attributedTo as string,
      actor: null,
      actorRevision: null,
      activity: { type: "Create", id: `${quote.id}/activity`, object: parseRemoteStatus(quote)! },
    });
    const id = (await statusRow(t.store, quote.id))!.id;
    const work = async () => (await t.store.quoteWork(BUILD, { statusId: id, now: NOW }))!;
    const complete = async (read: QuoteWork, outcome: Partial<QuoteVerification>) =>
      t.store.completeQuote(BUILD, {
        statusId: id,
        now: NOW,
        origin: LOCAL,
        quotedUri: read.quotedUri,
        approvalUri: read.approvalUri,
        generation: read.generation,
        stage: read.stage,
        fetch: read.fetch,
        signer: read.signer,
        ...outcome,
      });
    return { id, work, complete };
  }

  it("discards a stage’s outcome once another path moved the stage on, and leaves the new stage due", async () => {
    const { t, bob } = await world();
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 7 });
    const pair = quotedPair(t, bob, erin);
    const { work, complete, fetching } = await atAuthorStage(t, pair, erin);
    // While that verifier fetches erin, another request stores her: the stage is now the quoted status again.
    await sql(
      t.store,
      `INSERT INTO accounts (id, uri, username, domain, fetched_at)
			VALUES ('977000000000000001', ?, 'erin', 'other.example', ?)`,
      erin.uri,
      new Date(NOW).toISOString(),
    );
    expect(await work()).toMatchObject({ stage: "quoted", generation: fetching.generation });
    // Its late 404 for erin is an outcome of a stage the work left: discarded, the work due.
    await complete(fetching, { author: { kind: "gone" } });
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending", verify_after: NOW, attempts: 0 });
    await rounds(t, NOW);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted" });
  });

  it("redraws the generation when a relayed Delete renews the check: an older fetch’s outcome is discarded", async () => {
    const { t, bob, carol } = await world();
    const pair = quotedPair(t, bob, carol);
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    const id = (await statusRow(t.store, pair.quote.id))!.id;
    // A verifier reads the accepted quote's stamp stage (an earlier check), and its fetch is still on its way.
    const old = (await t.store.quoteWork(BUILD, { statusId: id, now: NOW }))!;
    expect(old.stage).toBe("stamp");
    // An unproven relay of carol's Delete renews the check; the stamp is gone now.
    await t.store.receiveActivity(BUILD, {
      now: NOW,
      origin: LOCAL,
      actorUri: carol.uri,
      actor: null,
      actorRevision: null,
      activity: { type: "RelayedDelete", id: `${carol.uri}#delete-${nextId()}`, object: pair.stamp, proven: false },
    });
    t.web.fail(pair.stamp, 404);
    // The older fetch's valid stamp arrives first: discarded, so the renewed check still runs.
    const stamp = { context: true, types: ["QuoteAuthorization"], id: pair.stamp, attributedTo: carol.uri };
    await t.store.completeQuote(BUILD, {
      statusId: id,
      now: NOW,
      origin: LOCAL,
      quotedUri: old.quotedUri,
      approvalUri: old.approvalUri,
      generation: old.generation,
      stage: old.stage,
      fetch: old.fetch,
      signer: old.signer,
      stamp: {
        kind: "ok",
        value: { ...stamp, interactingObject: pair.quote.id, interactionTarget: pair.target.id },
      },
    });
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: NOW });
    await rounds(t, NOW);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "revoked" });
  });

  it("keeps the generation when a promotion meets a due work: a fetch in flight still charges its failure", async () => {
    const { t, bob, carol } = await world();
    await followed(t, carol);
    const pair = quotedPair(t, bob, carol);
    const { work, complete } = await stored(t, pair.quote);
    await complete(await work(), {
      quoted: { kind: "ok", value: parseRemoteStatus({ "@context": AS, ...pair.target })! },
    });
    // A verifier fetches the stamp; the fetch will fail.
    const fetching = await work();
    expect(fetching.stage).toBe("stamp");
    // Meanwhile the quote's status arrives again as a root (the Store's part alone): the live work is left as it is.
    await t.store.receiveActivity(BUILD, {
      now: NOW,
      origin: LOCAL,
      actorUri: bob.uri,
      actor: null,
      actorRevision: null,
      activity: { type: "Create", id: `${pair.quote.id}/activity`, object: parseRemoteStatus(pair.quote)! },
    });
    expect((await work()).generation).toBe(fetching.generation);
    // The fetch's failure applies to the work it belongs to.
    await complete(fetching, { stamp: { kind: "transient" } });
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({
      state: "pending",
      attempts: 1,
      verify_after: NOW + QUOTE_BACKOFF_MS[0]!,
    });
  });

  // A pending quote's work as a root arrival may change it (promoteQuote).
  type Live = {
    state: string;
    verify_after: number | null;
    lease_until: number | null;
    generation: number;
    attempts: number;
    author_fetches: number;
    hops: number;
    fetch_as: string | null;
  };
  const liveOf = async (t: Setup, uri: string) =>
    (
      await sql<Live>(
        t.store,
        `SELECT q.state, q.verify_after, q.lease_until, q.generation, q.attempts, q.author_fetches, q.hops, q.fetch_as
				FROM quotes q JOIN statuses s ON s.id = q.status_id WHERE s.uri = ?`,
        uri,
      )
    )[0]!;
  // `quote`'s same-version Update (handle_implicit_update!), the n-th: it keeps the quote and promotes it.
  const sameVersion = (bob: TestActor, quote: Note, n: number) => ({
    ...update(bob, quote, quote.published as string),
    id: `${quote.id}#same-${n}`,
  });

  it("leaves a pending quote's verification in flight to finish when its status arrives again", async () => {
    const { t, bob, carol } = await world();
    const pair = quotedPair(t, bob, carol);
    expect(await t.postOnly(bob, create(bob, pair.quote))).toBe(202);
    const gate = t.web.hold(pair.stamp);
    const round = verifyQuotes(t.env, { ...inboxDeps(() => t.store, t.web.loader), now: () => NOW });
    await gate.reached;
    const claimed = await liveOf(t, pair.quote.id);
    expect(claimed).toMatchObject({ state: "pending", attempts: 0, verify_after: NOW + QUOTE_LEASE_MS });
    // Twenty Updates while the round fetches the stamp: the claim, its generation and its lease stay.
    for (let n = 0; n < 20; n++) {
      expect(await t.postOnly(bob, sameVersion(bob, pair.quote, n))).toBe(202);
      expect(await liveOf(t, pair.quote.id)).toEqual({ ...claimed, hops: QUOTE_HOPS });
    }
    gate.release();
    await round;
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: null, hops: QUOTE_HOPS });
    expect(t.web.fetched.filter((url) => url === pair.stamp)).toHaveLength(1);
  });

  it("leaves a pending quote's backoff to run out when its status arrives again", async () => {
    const { t, bob, carol } = await world();
    const pair = quotedPair(t, bob, carol);
    const served = t.web.served.get(pair.stamp)!;
    t.web.fail(pair.stamp, 503);
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    const backingOff = await liveOf(t, pair.quote.id);
    expect(backingOff).toMatchObject({ state: "pending", attempts: 1, verify_after: NOW + QUOTE_BACKOFF_MS[0]! });
    t.web.served.set(pair.stamp, served);
    t.web.fetched.length = 0;
    // The Update's own rounds find nothing due: the retry answers it.
    expect(await t.post(bob, sameVersion(bob, pair.quote, 0))).toBe(202);
    expect(await liveOf(t, pair.quote.id)).toEqual(backingOff);
    expect(t.web.fetched).not.toContain(pair.stamp);
    await rounds(t, NOW + QUOTE_BACKOFF_MS[0]!);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: null });
  });

  it("renews an idle pending quote's work when its status arrives again", async () => {
    const { t, bob, carol } = await world();
    const pair = quotedPair(t, bob, carol);
    t.web.fail(pair.stamp, 503);
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    let at = NOW;
    for (const delay of QUOTE_BACKOFF_MS) {
      at += delay;
      await rounds(t, at);
    }
    // Given up after its last attempt: idle, with its attempts and the author fetch of its first round spent.
    const idle = await liveOf(t, pair.quote.id);
    expect(idle).toMatchObject({
      state: "pending",
      verify_after: null,
      attempts: QUOTE_BACKOFF_MS.length + 1,
      author_fetches: 1,
    });
    expect(await t.postOnly(bob, sameVersion(bob, pair.quote, 0))).toBe(202);
    const renewed = await liveOf(t, pair.quote.id);
    expect(renewed).toMatchObject({ state: "pending", verify_after: NOW, attempts: 0, author_fetches: 0 });
    expect(renewed.generation).not.toBe(idle.generation);
  });

  // An accepted quote's verification renewed by Updates (reverifyQuote): one work answers every Update that keeps the
  // quote while it is due, leased or backing off (docs/threat-model.md RES-6).
  it("adds no stamp fetch for Updates that reach an accepted quote's live verification", async () => {
    const { t, bob, carol } = await world();
    const pair = quotedPair(t, bob, carol);
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    const fetches = () => t.web.fetched.filter((url) => url === pair.stamp).length;
    const recheck = async () =>
      (
        await sql<{ recheck: number }>(
          t.store,
          "SELECT q.recheck FROM quotes q JOIN statuses s ON s.id = q.status_id WHERE s.uri = ?",
          pair.quote.id,
        )
      )[0]!.recheck;
    // Twenty before the round: one due work, one fetch.
    t.web.fetched.length = 0;
    for (let n = 0; n < 20; n++) {
      expect(await t.postOnly(bob, sameVersion(bob, pair.quote, n))).toBe(202);
    }
    expect(await liveOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: NOW, attempts: 0 });
    await rounds(t, NOW);
    expect(fetches()).toBe(1);
    // Twenty while the round waits on the stamp: its claim kept, no recheck, its outcome applied.
    t.web.fetched.length = 0;
    expect(await t.postOnly(bob, sameVersion(bob, pair.quote, 20))).toBe(202);
    const gate = t.web.hold(pair.stamp);
    const round = verifyQuotes(t.env, { ...inboxDeps(() => t.store, t.web.loader), now: () => NOW });
    await gate.reached;
    const claimed = await liveOf(t, pair.quote.id);
    expect(claimed).toMatchObject({ verify_after: NOW + QUOTE_LEASE_MS });
    for (let n = 21; n < 41; n++) {
      expect(await t.postOnly(bob, sameVersion(bob, pair.quote, n))).toBe(202);
      expect(await liveOf(t, pair.quote.id)).toEqual(claimed);
    }
    expect(await recheck()).toBe(0);
    gate.release();
    await round;
    expect(await liveOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: null });
    expect(fetches()).toBe(1);
    // Twenty while it backs off: its due time and attempts kept, one fetch at the retry.
    const served = t.web.served.get(pair.stamp)!;
    t.web.fail(pair.stamp, 503);
    t.web.fetched.length = 0;
    expect(await t.postOnly(bob, sameVersion(bob, pair.quote, 41))).toBe(202);
    await rounds(t, NOW);
    const backingOff = await liveOf(t, pair.quote.id);
    expect(backingOff).toMatchObject({ state: "accepted", attempts: 1, verify_after: NOW + QUOTE_BACKOFF_MS[0]! });
    for (let n = 42; n < 62; n++) {
      expect(await t.postOnly(bob, sameVersion(bob, pair.quote, n))).toBe(202);
      expect(await liveOf(t, pair.quote.id)).toEqual(backingOff);
    }
    t.web.served.set(pair.stamp, served);
    await rounds(t, NOW + QUOTE_BACKOFF_MS[0]!);
    expect(await liveOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: null });
    expect(fetches()).toBe(2);
  });

  // The quote's fetch_as changes while its first fetch is in flight: a refusal under the instance actor is no answer of
  // the work's current signer.
  it("retries a fetch refused under a signer the quote no longer names, with the current one", async () => {
    const { t } = await world();
    const erin = await mastodonActor(t.web, "erin", { key: 7 });
    const followers = `${erin.uri}/followers`;
    const own = mastodonNote(erin, { to: [followers], cc: [] });
    t.web.serve(own.id, { "@context": AS, ...own });
    t.web.signedOnly.set(own.id, `${ALICE_URI}#main-key`);
    const quote = quoting(erin, own.id, null);
    t.web.serve(quote.id, { "@context": AS, ...quote });
    // Stored by a search while no local account follows erin: the instance actor fetches for it.
    const found = await t.api<{ statuses: { uri: string }[] }>(
      `/api/v2/search?q=${encodeURIComponent(quote.id)}&resolve=true&type=statuses`,
    );
    expect(found.body.statuses.map((status) => status.uri)).toEqual([quote.id]);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "pending", verify_after: NOW, fetch_as: null });
    const gate = t.web.hold(own.id);
    const round = verifyQuotes(t.env, { ...inboxDeps(() => t.store, t.web.loader), now: () => NOW });
    await gate.reached;
    const claimed = await liveOf(t, quote.id);
    // alice follows erin, and the Create reaches her inbox: the work now names alice, its claim kept.
    await followed(t, erin);
    expect(await t.postOnly(erin, create(erin, quote), { path: "/ap/users/alice/inbox" })).toBe(202);
    expect(await liveOf(t, quote.id)).toEqual({ ...claimed, fetch_as: ALICE });
    t.web.signers.length = 0;
    t.web.fetched.length = 0;
    gate.release();
    await round;
    expect(t.web.signers[t.web.fetched.indexOf(own.id)]).not.toBe(`${ALICE_URI}#main-key`);
    expect(await quoteOf(t, quote.id)).toMatchObject({
      state: "pending",
      attempts: 1,
      verify_after: NOW + QUOTE_BACKOFF_MS[0]!,
    });
    await rounds(t, NOW + QUOTE_BACKOFF_MS[0]!);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted" });
    expect(t.web.signers[t.web.fetched.lastIndexOf(own.id)]).toBe(`${ALICE_URI}#main-key`);
  });

  it("ends the work when the signer the quote still names is refused", async () => {
    const { t, bob } = await world();
    const followers = `${bob.uri}/followers`;
    const own = mastodonNote(bob, { to: [followers], cc: [] });
    t.web.serve(own.id, { "@context": AS, ...own });
    t.web.signedOnly.set(own.id, `${LOCAL}/ap/users/dave#main-key`);
    const quote = quoting(bob, own.id, null, { to: [followers], cc: [] });
    expect(await t.postOnly(bob, create(bob, quote), { path: "/ap/users/alice/inbox" })).toBe(202);
    t.web.signers.length = 0;
    t.web.fetched.length = 0;
    await rounds(t, NOW);
    expect(t.web.signers[t.web.fetched.indexOf(own.id)]).toBe(`${ALICE_URI}#main-key`);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "pending", attempts: 0, verify_after: null });
  });

  // The stamp's fetch answers 404 under the signer the work named when it began, and 200 to the one it names when the
  // answer arrives: a server that refuses one viewer (Mastodon's StatusPolicy, a block) rejects no quote for others.
  const goneToOneSigner = async (t: Setup, stamp: string, signs: () => Promise<void>) => {
    const served = t.web.served.get(stamp)!;
    t.web.fail(stamp, 404);
    const gate = t.web.hold(stamp, { snapshot: true });
    const round = rounds(t, NOW);
    await gate.reached;
    t.web.served.set(stamp, served);
    await signs();
    t.web.signers.length = 0;
    t.web.fetched.length = 0;
    gate.release();
    await round;
    return t.web.signers[t.web.fetched.indexOf(stamp)];
  };

  it("retries a stamp gone to a signer the quote no longer names, with the current one", async () => {
    const { t, bob, carol } = await world();
    await followed(t, bob, DAVE);
    const pair = quotedPair(t, bob, carol);
    expect(await t.postOnly(bob, create(bob, pair.quote), { path: "/ap/users/alice/inbox" })).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending", fetch_as: ALICE });
    const refusedTo = await goneToOneSigner(t, pair.stamp, async () => {
      const again = { ...create(bob, pair.quote), id: `${pair.quote.id}/activity-dave` };
      expect(await t.postOnly(bob, again, { path: "/ap/users/dave/inbox" })).toBe(202);
      expect(await quoteOf(t, pair.quote.id)).toMatchObject({ fetch_as: DAVE });
    });
    expect(refusedTo).toBe(`${ALICE_URI}#main-key`);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({
      state: "pending",
      attempts: 1,
      verify_after: NOW + QUOTE_BACKOFF_MS[0]!,
    });
    await rounds(t, NOW + QUOTE_BACKOFF_MS[0]!);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted" });
    expect(t.web.signers[t.web.fetched.lastIndexOf(pair.stamp)]).toBe(`${LOCAL}/ap/users/dave#main-key`);
  });

  it("retries a stamp gone to the instance actor once the quote names a recipient", async () => {
    const { t, carol } = await world();
    const erin = await mastodonActor(t.web, "erin", { key: 7 });
    const pair = quotedPair(t, erin, carol);
    t.web.serve(pair.quote.id, { "@context": AS, ...pair.quote });
    // Stored by a search while no local account follows erin: the instance actor fetches for it.
    const found = await t.api<{ statuses: { uri: string }[] }>(
      `/api/v2/search?q=${encodeURIComponent(pair.quote.id)}&resolve=true&type=statuses`,
    );
    expect(found.body.statuses.map((status) => status.uri)).toEqual([pair.quote.id]);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending", fetch_as: null });
    const refusedTo = await goneToOneSigner(t, pair.stamp, async () => {
      await followed(t, erin);
      expect(await t.postOnly(erin, create(erin, pair.quote), { path: "/ap/users/alice/inbox" })).toBe(202);
      expect(await quoteOf(t, pair.quote.id)).toMatchObject({ fetch_as: ALICE });
    });
    expect(refusedTo).not.toBe(`${ALICE_URI}#main-key`);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({
      state: "pending",
      attempts: 1,
      verify_after: NOW + QUOTE_BACKOFF_MS[0]!,
    });
    await rounds(t, NOW + QUOTE_BACKOFF_MS[0]!);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted" });
    expect(t.web.signers[t.web.fetched.lastIndexOf(pair.stamp)]).toBe(`${ALICE_URI}#main-key`);
  });

  it("charges a failed Store stage only to the work and stage it read", async () => {
    const { t, bob } = await world();
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 7 });
    const pair = quotedPair(t, bob, erin);
    const { id, work } = await stored(t, pair.quote);
    const read = await work();
    // An Update replaces the quote before the charge.
    const other = mastodonNote(erin);
    expect(
      await t.post(
        bob,
        update(
          bob,
          { ...pair.quote, quote: other.id, _misskey_quote: other.id, quoteUri: other.id },
          "2026-10-11T12:30:00Z",
        ),
      ),
    ).toBe(202);
    const before = await quoteOf(t, pair.quote.id);
    await t.store.chargeQuote(BUILD, {
      statusId: id,
      generation: read.generation,
      stage: read.stage,
      fetch: read.fetch,
      now: NOW,
    });
    expect(await quoteOf(t, pair.quote.id)).toEqual(before);
    expect(before).toMatchObject({ quoted_uri: other.id, attempts: 0 });
  });

  it("stops a round on a Store refusal inside a loader, charging nothing", async () => {
    const { t, bob } = await world();
    const followers = `${bob.uri}/followers`;
    const own = mastodonNote(bob, { to: [followers], cc: [] });
    t.web.serve(own.id, { "@context": AS, ...own });
    const quote = quoting(bob, own.id, null, { to: [followers], cc: [] });
    // Stored for alice's personal inbox, so alice's key signs its fetches; no inline verification.
    await t.store.receiveActivity(BUILD, {
      now: NOW,
      origin: LOCAL,
      actorUri: bob.uri,
      actor: null,
      actorRevision: null,
      recipient: "alice",
      activity: { type: "Create", id: `${quote.id}/activity`, object: parseRemoteStatus(quote)! },
    });
    expect(await quoteOf(t, quote.id)).toMatchObject({ fetch_as: ALICE, attempts: 0 });
    // The Store refuses the signing key's read (maintenance) but would take the outcome.
    const stub = t.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const refusing = new Proxy(t.store, {
      get(_target, key: string) {
        return (...args: unknown[]) =>
          key === "fetchSigner" ? Promise.reject(new StoreUnavailableError("maintenance")) : stub[key]!(...args);
      },
    });
    await expect(
      verifyQuotes(t.env, { ...inboxDeps(() => refusing, t.web.loader), now: () => NOW }),
    ).rejects.toBeInstanceOf(StoreUnavailableError);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "pending", attempts: 0 });
  });

  type Work = {
    verify_after: number | null;
    lease_until: number | null;
    generation: number;
    attempts: number;
    recheck: number;
  };
  const workOf = async (t: Setup, uri: string) =>
    (
      await sql<Work>(
        t.store,
        `SELECT q.verify_after, q.lease_until, q.generation, q.attempts, q.recheck
				FROM quotes q JOIN statuses s ON s.id = q.status_id WHERE s.uri = ?`,
        uri,
      )
    )[0]!;

  // An accepted quote, and an unproven relay of carol's Delete of its stamp through the inbox (dan relays it).
  async function relayed() {
    const w = await world();
    const pair = quotedPair(w.t, w.bob, w.carol);
    expect(await w.t.post(w.bob, create(w.bob, pair.quote))).toBe(202);
    expect(await quoteOf(w.t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: null });
    const dan = await mastodonActor(w.t.web, "dan", { origin: RELAY, key: 6 });
    const replay = async () =>
      expect(
        await w.t.postOnly(dan, {
          "@context": AS,
          id: `${w.carol.uri}#delete-${nextId()}`,
          type: "Delete",
          actor: w.carol.uri,
          object: pair.stamp,
        }),
      ).toBe(202);
    return { ...w, ...pair, replay };
  }

  // A round whose every fetch of the stamp first runs `during` (the work leased), then answers as the web does.
  function roundWith(t: Setup, stamp: string, during: () => Promise<void>, now = NOW) {
    const loader = {
      ...t.web.loader,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (url.href === stamp) {
          await during();
        }
        return t.web.fetch(input, init);
      }) as typeof fetch,
    };
    return () => verifyQuotes(t.env, { ...inboxDeps(() => t.store, loader), now: () => now });
  }

  it("coalesces replayed unproven Deletes: a 404 revokes, whatever is replayed during each fetch", async () => {
    const { t, quote, stamp, replay } = await relayed();
    // The first relay renews the idle check.
    await replay();
    const due = await workOf(t, quote.id);
    expect(due).toMatchObject({ verify_after: NOW, attempts: 0, recheck: 0 });
    // Replays while it is due change nothing.
    await replay();
    expect(await workOf(t, quote.id)).toEqual(due);
    // Each round's fetch is preceded by a replay, which leaves the lease, generation and due time as they were and only
    // marks the recheck. The first round's fetch fails in a way that may pass; the second finds the stamp gone.
    let leased: Work | undefined;
    const during = async () => {
      const before = await workOf(t, quote.id);
      expect(before.lease_until).not.toBeNull();
      expect(before.verify_after).toBe(before.lease_until);
      await replay();
      const after = await workOf(t, quote.id);
      expect(after).toEqual({ ...before, recheck: 1 });
      leased = after;
    };
    t.web.fail(stamp, 503);
    await roundWith(t, stamp, during)();
    // The claim drew a new generation; the replay during the fetch kept it.
    expect(leased?.generation).not.toBe(due.generation);
    expect(await quoteOf(t, quote.id)).toMatchObject({
      state: "accepted",
      attempts: 1,
      verify_after: NOW + QUOTE_BACKOFF_MS[0]!,
    });
    // Backing off, a replay changes nothing either.
    const backingOff = await workOf(t, quote.id);
    await replay();
    expect(await workOf(t, quote.id)).toEqual(backingOff);
    t.web.fail(stamp, 404);
    await roundWith(t, stamp, during, NOW + QUOTE_BACKOFF_MS[0]!)();
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "revoked", verify_after: null });
  });

  it("checks a valid stamp once more when a relayed Delete raced its leased fetch, and then stops", async () => {
    const { t, quote, stamp, replay } = await relayed();
    await replay();
    let raced = false;
    const round = roundWith(t, stamp, async () => {
      if (!raced) {
        raced = true;
        const before = await workOf(t, quote.id);
        await replay();
        expect(await workOf(t, quote.id)).toEqual({ ...before, recheck: 1 });
      }
    });
    // The round's fetch finds the stamp valid; the Delete that raced it asks for one more check, due at once.
    expect(await round()).toBe(true);
    expect(raced).toBe(true);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", verify_after: NOW, attempts: 0 });
    expect((await workOf(t, quote.id)).recheck).toBe(0);
    expect(await round()).toBe(false);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", verify_after: null });
  });

  // A pending quote of carol's (known) status, stored with its work due and no round run yet.
  async function pendingQuote() {
    const w = await world();
    await followed(w.t, w.carol);
    const pair = quotedPair(w.t, w.bob, w.carol);
    expect(await w.t.postOnly(w.bob, create(w.bob, pair.quote))).toBe(202);
    expect(await quoteOf(w.t, pair.quote.id)).toMatchObject({
      state: "pending",
      quoted_status_id: null,
      verify_after: NOW,
    });
    return { ...w, ...pair };
  }

  it("keeps a round’s lease when its own stage stores the quoted status and links the quote", async () => {
    const { t, quote, stamp } = await pendingQuote();
    let checked = false;
    await roundWith(t, stamp, async () => {
      // The round's first stage stored the quoted status, which linked this quote: the lease still holds, and no other
      // round can claim the work.
      expect(await quoteOf(t, quote.id)).toMatchObject({ quoted_status_id: expect.any(String) });
      const work = await workOf(t, quote.id);
      expect(work.lease_until).not.toBeNull();
      expect(work.verify_after).toBe(work.lease_until);
      expect(await t.store.claimQuotes(BUILD, { now: NOW, limit: QUOTE_ROUND })).toMatchObject({ ids: [] });
      checked = true;
    })();
    expect(checked).toBe(true);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", verify_after: null });
  });

  it("discards the late outcome of a round whose lease expired and whose work another round claimed", async () => {
    const { t, quote, stamp } = await pendingQuote();
    const later = NOW + QUOTE_LEASE_MS + 1;
    const claimedAgain = deferred();
    const firstDone = deferred();
    let second: Promise<boolean> | undefined;
    // The second round claims the work once the first's lease has expired, and its fetch finds the stamp gone, but only
    // after the first round, whose fetch found it valid, has finished.
    const secondRound = roundWith(
      t,
      stamp,
      async () => {
        claimedAgain.resolve();
        await firstDone.promise;
        t.web.fail(stamp, 404);
      },
      later,
    );
    await roundWith(t, stamp, async () => {
      const before = await workOf(t, quote.id);
      second = secondRound();
      await claimedAgain.promise;
      // Claimed again: a new generation and a new lease.
      const after = await workOf(t, quote.id);
      expect(after.generation).not.toBe(before.generation);
      expect(after.lease_until).toBe(later + QUOTE_LEASE_MS);
    })();
    // The first round's valid stamp was for a generation that is gone: nothing changed.
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "pending", verify_after: later + QUOTE_LEASE_MS });
    firstDone.resolve();
    await second;
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "rejected", verify_after: null });
  });

  it("checks a pending quote once more when a relayed Delete raced its first stamp fetch", async () => {
    const { t, carol, quote, stamp } = await pendingQuote();
    const dan = await mastodonActor(t.web, "dan", { origin: RELAY, key: 6 });
    let raced = false;
    const round = roundWith(t, stamp, async () => {
      if (raced) {
        return;
      }
      raced = true;
      const before = await workOf(t, quote.id);
      const relay = {
        "@context": AS,
        id: `${carol.uri}#delete-${nextId()}`,
        type: "Delete",
        actor: carol.uri,
        object: stamp,
      };
      expect(await t.postOnly(dan, relay)).toBe(202);
      // Leased: the generation, lease and due time are kept; only the recheck is marked.
      expect(await workOf(t, quote.id)).toEqual({ ...before, recheck: 1 });
    });
    // The fetch found the stamp valid: accepted, and checked once more at once.
    expect(await round()).toBe(true);
    expect(raced).toBe(true);
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", verify_after: NOW });
    t.web.fail(stamp, 404);
    await round();
    expect(await quoteOf(t, quote.id)).toMatchObject({ state: "revoked", verify_after: null });
  });

  it("concludes two quotes of one claimed batch that name the same target, which the first one stores", async () => {
    const { t, bob, carol } = await world();
    await followed(t, carol);
    const target = mastodonNote(carol);
    t.web.serve(target.id, { "@context": AS, ...target });
    const quotes = [0, 1].map(() => {
      const stamp = stampUri(carol);
      const quote = quoting(bob, target.id, stamp);
      serveStamp(t.web, stamp, carol, quote.id, target.id);
      return quote;
    });
    for (const quote of quotes) {
      expect(await t.postOnly(bob, create(bob, quote))).toBe(202);
    }
    // One round claims both; the first stores the target, and the second, held by the same round, is not stranded.
    await verifyQuotes(t.env, { ...inboxDeps(() => t.store, t.web.loader), now: () => NOW });
    for (const quote of quotes) {
      expect(await quoteOf(t, quote.id)).toMatchObject({ state: "accepted", verify_after: null });
    }
    expect(await quotesCount(t, target.id)).toBe(2);
  });

  it("marks a leased pending quote for a recheck however many idle pending quotes name the stamp", async () => {
    const { t, bob, carol } = await world();
    await followed(t, carol);
    const carolId = (await sql<{ id: string }>(t.store, "SELECT id FROM accounts WHERE uri = ?", carol.uri))[0]!.id;
    const bobId = (await sql<{ id: string }>(t.store, "SELECT id FROM accounts WHERE uri = ?", bob.uri))[0]!.id;
    const pair = quotedPair(t, bob, carol);
    // Before the quote arrives, 150 idle pending quotes of another of carol's statuses name the same stamp.
    await sql(
      t.store,
      `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			VALUES ('978000000000000000', ?, ?, 'public', '', '2026-10-11T12:00:00.000Z')`,
      `${carol.uri}/statuses/other`,
      carolId,
    );
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			SELECT printf('979%015d', i), ?1 || '/idle' || i, ?2, 'public', '', '2026-10-11T12:00:00.000Z' FROM n`,
      `${bob.uri}/statuses`,
      bobId,
    );
    await sql(
      t.store,
      `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, approval_uri, updated_at)
			SELECT id, ?1, '978000000000000000', ?2, 'pending', ?3, '2026-10-11T12:00:00.000Z' FROM statuses WHERE id GLOB '979*'`,
      `${carol.uri}/statuses/other`,
      carolId,
      pair.stamp,
    );
    expect(await t.postOnly(bob, create(bob, pair.quote))).toBe(202);
    const dan = await mastodonActor(t.web, "dan", { origin: RELAY, key: 6 });
    let marked = false;
    await roundWith(t, pair.stamp, async () => {
      const relay = {
        "@context": AS,
        id: `${carol.uri}#delete-${nextId()}`,
        type: "Delete",
        actor: carol.uri,
        object: pair.stamp,
      };
      expect(await t.postOnly(dan, relay)).toBe(202);
      marked = (await workOf(t, pair.quote.id)).recheck === 1;
    })();
    expect(marked).toBe(true);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: NOW });
    // The idle ones are left as they were.
    expect(
      await sql(
        t.store,
        "SELECT count(*) AS n FROM quotes WHERE status_id GLOB '979*' AND recheck = 0 AND verify_after IS NULL",
      ),
    ).toEqual([{ n: 150 }]);
  });

  it("marks the second quote of a batch, held with its target found by its uri, when a relayed Delete races its fetch", async () => {
    const { t, bob, carol } = await world();
    await followed(t, carol);
    const target = mastodonNote(carol);
    t.web.serve(target.id, { "@context": AS, ...target });
    const pairs = [0, 1].map(() => {
      const stamp = stampUri(carol);
      const quote = quoting(bob, target.id, stamp);
      serveStamp(t.web, stamp, carol, quote.id, target.id);
      return { stamp, quote };
    });
    for (const { quote } of pairs) {
      expect(await t.postOnly(bob, create(bob, quote))).toBe(202);
    }
    const [, second] = pairs as [unknown, { stamp: string; quote: Note }];
    const dan = await mastodonActor(t.web, "dan", { origin: RELAY, key: 6 });
    let marked = false;
    await roundWith(t, second.stamp, async () => {
      // The first quote stored the target; this one is held by the round, its target not linked yet.
      expect(
        await sql(
          t.store,
          "SELECT quoted_account_id FROM quotes q JOIN statuses s ON s.id = q.status_id WHERE s.uri = ?",
          second.quote.id,
        ),
      ).toEqual([{ quoted_account_id: null }]);
      const relay = {
        "@context": AS,
        id: `${carol.uri}#delete-${nextId()}`,
        type: "Delete",
        actor: carol.uri,
        object: second.stamp,
      };
      expect(await t.postOnly(dan, relay)).toBe(202);
      marked = (await workOf(t, second.quote.id)).recheck === 1;
    })();
    expect(marked).toBe(true);
    // The valid stamp accepted it, and the raced Delete has it checked once more.
    expect(await quoteOf(t, second.quote.id)).toMatchObject({ state: "accepted", verify_after: NOW });
  });

  it("rechecks the quote a stamp accepted, not a self-quote that names the same stamp", async () => {
    const { t, bob, carol } = await world();
    await followed(t, carol);
    const pair = quotedPair(t, bob, carol);
    // carol's self-quote names the stamp too (accepted without it), and arrives first.
    const own = mastodonNote(carol);
    expect(await t.post(carol, create(carol, own))).toBe(202);
    const self = quoting(carol, own.id, pair.stamp);
    expect(await t.post(carol, create(carol, self))).toBe(202);
    expect(await quoteOf(t, self.id)).toMatchObject({ state: "accepted", verify_after: null });
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: null });
    // An unproven relay of carol's Delete renews the check of bob's quote, the one the stamp accepted.
    const dan = await mastodonActor(t.web, "dan", { origin: RELAY, key: 6 });
    const relay = {
      "@context": AS,
      id: `${carol.uri}#delete-${nextId()}`,
      type: "Delete",
      actor: carol.uri,
      object: pair.stamp,
    };
    expect(await t.postOnly(dan, relay)).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: NOW });
    expect(await quoteOf(t, self.id)).toMatchObject({ verify_after: null });
  });

  // erin, a quoted author on another server stored by an accepted quote of hers, aged a day; her document served again
  // with a new avatar.
  async function staleQuoted(t: Setup, bob: TestActor) {
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 7 });
    const first = quotedPair(t, bob, erin);
    expect(await t.post(bob, create(bob, first.quote))).toBe(202);
    expect(await quoteOf(t, first.quote.id)).toMatchObject({ state: "accepted" });
    await sql(
      t.store,
      "UPDATE accounts SET fetched_at = ? WHERE uri = ?",
      new Date(NOW - ACCOUNT_STALE_MS).toISOString(),
      erin.uri,
    );
    const avatar = `${OTHER}/system/avatars/erin-2.png`;
    await mastodonActor(t.web, "erin", {
      origin: OTHER,
      key: 7,
      extra: { icon: { type: "Image", mediaType: "image/png", url: avatar } },
    });
    t.web.fetched.length = 0;
    return { erin, avatar };
  }
  const erinRow = async (t: Setup, uri: string) =>
    (
      await sql<{ avatar_url: string | null; fetched_at: string | null }>(
        t.store,
        "SELECT avatar_url, fetched_at FROM accounts WHERE uri = ?",
        uri,
      )
    )[0]!;

  // The quote of `pair` stored with its work due (stored), its quoted stage completed with the target: the work is at
  // the author stage for `author`, read by `fetching`.
  async function atAuthorStage(t: Setup, pair: ReturnType<typeof quotedPair>, author: TestActor) {
    const { work, complete } = await stored(t, pair.quote);
    await complete(await work(), {
      quoted: { kind: "ok", value: parseRemoteStatus({ "@context": AS, ...pair.target })! },
    });
    const fetching = await work();
    expect(fetching).toMatchObject({ stage: "author", fetch: author.uri });
    return { work, complete, fetching };
  }

  // One job round whose quoteWork reads are recorded as stage:fetch.
  async function recordedRound(t: Setup, now = NOW): Promise<string[]> {
    const { stages, round } = recording(t, now);
    await round;
    return stages;
  }

  // One job round started (not awaited), its quoteWork reads recorded as stage:fetch; round: whether more is due.
  function recording(t: Setup, now = NOW): { stages: string[]; round: Promise<boolean> } {
    const stages: string[] = [];
    const store = t.store;
    const spy = new Proxy(store, {
      get(target, property) {
        if (property === "quoteWork") {
          return async (build: string, input: { statusId: string; now: number }) => {
            const work = await target.quoteWork(build, input);
            stages.push(work === null ? "none" : `${work.stage}:${work.fetch}`);
            return work;
          };
        }
        // The stub's RPC methods are called on the stub itself.
        return (...args: unknown[]) =>
          (target as unknown as Record<PropertyKey, (...args: unknown[]) => unknown>)[property]!(...args);
      },
    });
    return { stages, round: verifyQuotes(t.env, { ...inboxDeps(() => spy, t.web.loader), now: () => now }) };
  }

  it("refreshes a stale quoted author before storing the quoted status", async () => {
    const { t, bob } = await world();
    const { erin, avatar } = await staleQuoted(t, bob);
    const pair = quotedPair(t, bob, erin);
    await stored(t, pair.quote);
    expect(await recordedRound(t)).toEqual([
      `quoted:${pair.target.id}`,
      `author:${erin.uri}`,
      `quoted:${pair.target.id}`,
      `stamp:${pair.stamp}`,
    ]);
    expect(t.web.fetched).toEqual([pair.target.id, erin.uri, pair.target.id, pair.stamp]);
    expect(await erinRow(t, erin.uri)).toEqual({ avatar_url: avatar, fetched_at: new Date(NOW).toISOString() });
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", attempts: 0 });
    const quote = (await statusRow(t.store, pair.quote.id))!;
    const shown = await t.api<{ quote: { quoted_status: { account: { avatar: string } } } }>(
      `/api/v1/statuses/${quote.id}`,
    );
    expect(shown.body.quote.quoted_status.account.avatar).toBe(avatar);
  });

  it.each([
    ["a 500", (web: RemoteWeb, uri: string) => web.fail(uri, 500)],
    ["unusable", (web: RemoteWeb, uri: string) => web.serve(uri, { id: `${uri}/other`, type: "Person" })],
  ])(
    "a stale quoted author’s refresh that is %s stores the status under the stored profile, uncharged",
    async (_name, failure) => {
      const { t, bob } = await world();
      const { erin } = await staleQuoted(t, bob);
      const profile = await erinRow(t, erin.uri);
      failure(t.web, erin.uri);
      const pair = quotedPair(t, bob, erin);
      await stored(t, pair.quote);
      expect(await recordedRound(t)).toContain(`author:${erin.uri}`);
      expect(await erinRow(t, erin.uri)).toEqual({ ...profile, fetched_at: new Date(NOW).toISOString() });
      expect(await statusRow(t.store, pair.target.id)).toBeDefined();
      expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", attempts: 0 });
    },
  );

  // A 410 at the author's URI deletes the author (test/inbox-gone.test.ts).
  it.each([404])(
    "a stale quoted author’s refresh answering %i leaves the quote pending, its work done, and stamps nothing",
    async (status) => {
      const { t, bob } = await world();
      const { erin } = await staleQuoted(t, bob);
      const profile = await erinRow(t, erin.uri);
      t.web.fail(erin.uri, status);
      const pair = quotedPair(t, bob, erin);
      await stored(t, pair.quote);
      expect(await recordedRound(t)).toEqual([`quoted:${pair.target.id}`, `author:${erin.uri}`]);
      expect(await erinRow(t, erin.uri)).toEqual(profile);
      expect(await statusRow(t.store, pair.target.id)).toBeUndefined();
      expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending", attempts: 0, verify_after: null });
    },
  );

  it("an outcome of a stale-author stage whose generation was replaced stamps and upserts nothing", async () => {
    const { t, bob } = await world();
    const { erin } = await staleQuoted(t, bob);
    const profile = await erinRow(t, erin.uri);
    const pair = quotedPair(t, bob, erin);
    const { work, complete, fetching } = await atAuthorStage(t, pair, erin);
    // A round claims the work meanwhile: a new generation.
    await t.store.claimQuotes(BUILD, { now: NOW, limit: QUOTE_ROUND });
    expect((await work()).generation).not.toBe(fetching.generation);
    await complete(fetching, { author: { kind: "transient" } });
    const document = {
      ...actorDefaults(),
      uri: erin.uri,
      ...confirmedAs("erin", "other.example"),
      displayName: "erin 2",
      inboxUrl: `${erin.uri}/inbox`,
      avatarUrl: `${OTHER}/system/avatars/erin-3.png`,
    };
    await complete(fetching, { author: { kind: "ok", value: document } });
    expect(await erinRow(t, erin.uri)).toEqual(profile);
  });

  it("an inbound refresh during the stale-author stage moves the work on", async () => {
    const { t, bob } = await world();
    const { erin, avatar } = await staleQuoted(t, bob);
    const pair = quotedPair(t, bob, erin);
    const { work, complete, fetching } = await atAuthorStage(t, pair, erin);
    // While that verifier fetches erin, a boost of another note of hers refreshes her.
    const other = mastodonNote(erin);
    t.web.serve(other.id, { "@context": AS, ...other });
    expect(await t.postOnly(bob, announce(bob, other.id))).toBe(202);
    expect(await erinRow(t, erin.uri)).toEqual({ avatar_url: avatar, fetched_at: new Date(NOW).toISOString() });
    expect(await work()).toMatchObject({ stage: "quoted", generation: fetching.generation });
    // The late outcome belongs to a stage the work left: discarded, the work due, nothing charged.
    await complete(fetching, { author: { kind: "gone" } });
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "pending", verify_after: NOW, attempts: 0 });
    await rounds(t, NOW);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted" });
  });

  // A documented limitation (docs/mastodon-deviations.md, Accounts): a 404 that arrives after another request's failed
  // refetch of the same author finds her stamped, and the quoted status is stored under the stored row.
  it("a 404 for a stale-author stage that a failure stamp moved on is not applied", async () => {
    const { t, bob } = await world();
    const { erin } = await staleQuoted(t, bob);
    const profile = await erinRow(t, erin.uri);
    const pair = quotedPair(t, bob, erin);
    const { complete, fetching } = await atAuthorStage(t, pair, erin);
    // A boost's refetch of erin fails meanwhile and stamps her.
    t.web.fail(erin.uri, 500);
    const other = mastodonNote(erin);
    t.web.serve(other.id, { "@context": AS, ...other });
    expect(await t.postOnly(bob, announce(bob, other.id))).toBe(202);
    expect(await erinRow(t, erin.uri)).toEqual({ ...profile, fetched_at: new Date(NOW).toISOString() });
    t.web.fail(erin.uri, 404);
    await complete(fetching, { author: { kind: "gone" } });
    await rounds(t, NOW);
    expect(await statusRow(t.store, pair.target.id)).toBeDefined();
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted" });
  });

  it("a round whose stale-author fetch is overtaken by an inbound refresh still completes, uncharged", async () => {
    const { t, bob } = await world();
    const { erin, avatar } = await staleQuoted(t, bob);
    const pair = quotedPair(t, bob, erin);
    await stored(t, pair.quote);
    // The round reaches its fetch of erin and waits there.
    const gate = t.web.hold(erin.uri);
    const { stages, round } = recording(t);
    await gate.reached;
    expect(stages).toEqual([`quoted:${pair.target.id}`, `author:${erin.uri}`]);
    // Meanwhile a boost of another note of hers refreshes her.
    const other = mastodonNote(erin);
    t.web.serve(other.id, { "@context": AS, ...other });
    expect(await t.postOnly(bob, announce(bob, other.id))).toBe(202);
    gate.release();
    expect(await round).toBe(false);
    // The late author outcome moved the work on within the round's stages.
    expect(stages).toEqual([
      `quoted:${pair.target.id}`,
      `author:${erin.uri}`,
      `quoted:${pair.target.id}`,
      `stamp:${pair.stamp}`,
    ]);
    expect(stages.length).toBeLessThanOrEqual(QUOTE_STAGES);
    expect(await erinRow(t, erin.uri)).toEqual({ avatar_url: avatar, fetched_at: new Date(NOW).toISOString() });
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", attempts: 0, verify_after: null });
  });

  it("keeps a Move committed during a stale-author stage’s fetch, which changed the revision but not fetched_at", async () => {
    const { t, bob } = await world();
    const { erin } = await staleQuoted(t, bob);
    const pair = quotedPair(t, bob, erin);
    await stored(t, pair.quote);
    // The round's refetch of erin answers her document as it was before the Move (no movedTo), and is held.
    const gate = t.web.hold(erin.uri, { snapshot: true });
    const { stages, round } = recording(t);
    try {
      await gate.reached;
      expect(stages).toEqual([`quoted:${pair.target.id}`, `author:${erin.uri}`]);
      // Her Move, signed with her fresh stored key, stores no document of her.
      const frank = await mastodonActor(t.web, "frank", {
        origin: OTHER,
        key: 8,
        extra: { alsoKnownAs: [erin.uri] },
      });
      const move = {
        "@context": AS,
        id: `${erin.uri}#moves/${nextId()}`,
        type: "Move",
        actor: erin.uri,
        object: erin.uri,
        target: frank.uri,
      };
      expect(await t.postOnly(erin, move)).toBe(202);
      const frankId = await accountId(t.store, frank.uri);
      expect(frankId).toBeDefined();
      const moved = await sql(
        t.store,
        "SELECT moved_to_account_id, fetched_at, document_revision FROM accounts WHERE uri = ?",
        erin.uri,
      );
      expect(moved).toEqual([
        {
          moved_to_account_id: frankId,
          fetched_at: new Date(NOW - ACCOUNT_STALE_MS).toISOString(),
          document_revision: expect.any(Number),
        },
      ]);
      // Her next fetch fails in a way that may pass, so a refetch after the Move stores no document either.
      t.web.fail(erin.uri, 500);
      gate.release();
      await round;
      // The superseded document stored nothing: the move stands. The work moved on to the author stage again (the row
      // is still stale), whose failure only stamped fetched_at.
      expect(stages.slice(0, 3)).toEqual([`quoted:${pair.target.id}`, `author:${erin.uri}`, `author:${erin.uri}`]);
      expect(
        await sql(
          t.store,
          "SELECT moved_to_account_id, fetched_at, document_revision FROM accounts WHERE uri = ?",
          erin.uri,
        ),
      ).toEqual([{ ...moved[0], fetched_at: new Date(NOW).toISOString() }]);
    } finally {
      gate.release();
      await round.catch(() => {});
    }
  });

  it("a quoted author fetched within a day takes no author stage", async () => {
    const { t, bob } = await world();
    const { erin } = await staleQuoted(t, bob);
    await sql(
      t.store,
      "UPDATE accounts SET fetched_at = ? WHERE uri = ?",
      new Date(NOW - ACCOUNT_STALE_MS + 1).toISOString(),
      erin.uri,
    );
    const pair = quotedPair(t, bob, erin);
    await stored(t, pair.quote);
    expect(await recordedRound(t)).toEqual([`quoted:${pair.target.id}`, `stamp:${pair.stamp}`]);
    expect(t.web.fetched).not.toContain(erin.uri);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted" });
  });

  it("leases a claim for longer than a round can run", () => {
    // A round: QUOTE_ROUND quotes of QUOTE_STAGES stages, each stage's fetches ending by its budget's deadline.
    expect(QUOTE_LEASE_MS).toBeGreaterThanOrEqual(2 * QUOTE_ROUND * QUOTE_STAGES * REQUEST_DEADLINE_MS);
  });
});

describe("the quoted status of a quote being verified (RES-7)", () => {
  // completeQuote reads the target by its key, its withdrawal with it, whatever the statistics: the store grows by
  // 50,000 statuses after ANALYZE, and the rows read stay those of the store as it was.
  it("reads it by its key past statuses grown after ANALYZE", async () => {
    const { t, bob, carol } = await world();
    const pair = quotedPair(t, bob, carol);
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    const id = (await statusRow(t.store, pair.quote.id))!.id;
    const read = async () => {
      const work = (await t.store.quoteWork(BUILD, { statusId: id, now: NOW }))!;
      return rowsRead(t, completeQuote, {
        statusId: id,
        now: NOW,
        origin: LOCAL,
        quotedUri: work.quotedUri,
        approvalUri: work.approvalUri,
        generation: work.generation,
        stage: work.stage,
        fetch: work.fetch,
        signer: work.signer,
        stamp: { kind: "transient" },
      });
    };
    await sql(t.store, "ANALYZE");
    const few = await read();
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50000)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			SELECT printf('3%017d', i), 'https://other.example/n/' || i, (SELECT id FROM accounts WHERE uri = ?), 'public', '',
				'2026-10-12T00:00:00.000Z' FROM n`,
      carol.uri,
    );
    const many = await read();
    expect(many).toBeLessThanOrEqual(few + 10);
  }, 60_000);
});

describe("the holder of a stamp (stampHolder, RES-6)", () => {
  // carol's stamp accepted bob's quote; `ahead` self-quotes of carol's naming the same stamp (accepted without it, as
  // only a flood of carol's own or an import makes them) stand before it in quotes_approval's order (lower rowids).
  async function flooded() {
    const { t, bob, carol } = await world();
    await followed(t, carol);
    const pair = quotedPair(t, bob, carol);
    const own = mastodonNote(carol);
    expect(await t.post(carol, create(carol, own))).toBe(202);
    expect(await t.post(bob, create(bob, pair.quote))).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", approval_uri: pair.stamp });
    const carolId = (await accountId(t.store, carol.uri))!;
    const ownId = (await statusRow(t.store, own.id))!.id;
    const holderId = (await statusRow(t.store, pair.quote.id))!.id;
    let ahead = 0;
    const flood = async (to: number) => {
      await sql(
        t.store,
        `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
				INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				SELECT printf('979%015d', i), ?3 || '/self' || i, ?4, 'public', '', '2026-10-11T12:00:00.000Z' FROM n`,
        ahead + 1,
        to,
        carol.uri,
        carolId,
      );
      await sql(
        t.store,
        `INSERT INTO quotes (rowid, status_id, quoted_uri, quoted_status_id, quoted_account_id, state, approval_uri,
					updated_at)
				SELECT -CAST(substr(id, 4) AS INTEGER), id, ?1, ?2, ?3, 'accepted', ?4, '2026-10-11T12:00:00.000Z'
				FROM statuses WHERE id > printf('979%015d', ?5) AND id <= printf('979%015d', ?6)`,
        own.id,
        ownId,
        carolId,
        pair.stamp,
        ahead,
        to,
      );
      ahead = to;
    };
    const holder = readOperation<{ actor: string; stamp: string }, string | null>(
      (db, input) => stampHolder(db, { id: input.actor }, input.stamp, NOW)?.status_id ?? null,
    );
    const read = () => measuredRead(t, holder, { actor: carolId, stamp: pair.stamp });
    return { t, carol, pair, holderId, flood, read };
  }

  it("reads at most STAMP_HOLDER_CANDIDATES quotes naming the stamp, past statistics taken before they grew", async () => {
    const { t, holderId, flood, read } = await flooded();
    // Statistics taken with three self-quotes ahead; then the candidates at their cap (STAMP_HOLDER_CANDIDATES ahead of
    // the holder), and 2,000 ahead, each passing the seek and failing the author filter.
    await flood(3);
    await sql(t.store, "ANALYZE");
    const before = { atCap: await read() };
    await flood(STAMP_HOLDER_CANDIDATES);
    const atCap = await read();
    await flood(2000);
    const after = { atCap, grown: await read() };
    // Within the cap, the holder is found past the self-quotes; at the cap or past it, it is not.
    expect(before.atCap.output).toBe(holderId);
    expect(after.atCap.output).toBeNull();
    expect(after.grown.output).toBeNull();
    // The rows read stay those of a full cap: the seek's candidates and one status key each.
    expect(after.grown.rows).toBe(after.atCap.rows);
    expect(after.grown.rows).toBe(2 * STAMP_HOLDER_CANDIDATES);
  }, 60_000);

  it("fans out the holder on the stamp's Delete only within the cap, and revokes every quote naming it", async () => {
    for (const [ahead, notified] of [
      [3, [{ account_id: DAVE }]],
      [2000, []],
    ] as const) {
      const { t, carol, pair, holderId, flood } = await flooded();
      const boosted = await t.request(`/api/v1/statuses/${holderId}/reblog`, {
        method: "POST",
        headers: { authorization: `Bearer ${t.tokens.dave}` },
      });
      expect(boosted.status).toBe(200);
      await flood(ahead);
      expect(await t.post(carol, remove(carol, pair.stamp))).toBe(202);
      for (let more = true, round = 0; more; round++) {
        expect(round).toBeLessThan(50);
        more = (await t.store.runInboundJobs(BUILD, { now: NOW })).pending;
      }
      expect(
        await sql(t.store, "SELECT state, count(*) AS n FROM quotes WHERE approval_uri = ? GROUP BY state", pair.stamp),
      ).toEqual([{ state: "revoked", n: ahead + 1 }]);
      expect(
        await sql(t.store, "SELECT account_id FROM notifications WHERE type = 'update' AND status_id = ?", holderId),
      ).toEqual(notified);
    }
  }, 120_000);

  it("renews the holder's check on a relayed Delete only when it is within the cap", async () => {
    const { t, carol, pair, flood } = await flooded();
    const dan = await mastodonActor(t.web, "dan", { origin: RELAY, key: 6 });
    const relay = () =>
      t.postOnly(dan, {
        "@context": AS,
        id: `${carol.uri}#delete-${nextId()}`,
        type: "Delete",
        actor: carol.uri,
        object: pair.stamp,
      });
    await flood(STAMP_HOLDER_CANDIDATES);
    expect(await relay()).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: null });
    await sql(t.store, "DELETE FROM quotes WHERE status_id GLOB '979*' AND rowid < -3");
    expect(await relay()).toBe(202);
    expect(await quoteOf(t, pair.quote.id)).toMatchObject({ state: "accepted", verify_after: NOW });
  }, 60_000);
});
