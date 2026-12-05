import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { storeSqlView } from "../src/db/sql";
import { homeTimeline } from "../src/domain/timelines";
import { readWindow } from "../src/domain/windows";
import { verifyQuotes } from "../src/federation/quotes";
import type { StoreStub } from "../src/platform/store-client";
import { sha256Hex } from "../src/security/tokens";
import { sql } from "./api-helpers";
import { countingStore, inboxDeps, NOW } from "./app-helpers";
import { type Answer, answer, bigStatus, expectByteCutWalk, walk } from "./budget-helpers";
import { mastodonActor, type TestActor } from "./inbox-helpers";
import {
  announce,
  AS,
  create,
  followed,
  mastodonNote,
  nextId,
  remove,
  type Setup,
  setup,
} from "./inbox-status-helpers";
import { quoting, serveStamp } from "./quote-helpers";
import { type PlannedStatement, plannedRun } from "./read-helpers";
import { community, mute, remoteAccount, seedStatus, type User } from "./status-helpers";

// GET /api/v1/timelines/home's exclude_direct, exclude_reblogs, exclude_quotes and exclude_replies (Mastodon 5.0's
// Feed#from_redis): request conditions on the candidates of home's own window (timelines.ts homeRequestTerms), read
// as Rails booleans, so a page they thin is short or empty and its Link continues from the window
// (docs/mastodon-deviations.md, "Paged status lists with request conditions"; docs/visibility.md "Read bounds").
// Each test asserts its rows' unfiltered membership first, so a filter cannot pass on a row home never showed. No
// fixture holds a boost of the viewer's own.

const PRESENT = { origin: "https://kopje.test" };
const BASE = 700000000000000000n;
const ORIGINALS = 600000000000000000n;

type Seed = {
  id: string;
  account: string;
  visibility?: string;
  reblogOf?: string;
  reply?: { uri: string; id?: string; account?: string };
  tags?: string[];
  mentions?: string[];
};

// Status rows written straight into the Store, in shapes ingestion leaves (a reply whose parent was deleted keeps its
// uri and partner, one whose parent was never fetched has no partner), with their mentions and hashtag rows.
async function seed(store: StoreStub, rows: readonly Seed[]): Promise<void> {
  await runInDurableObject(store, (_instance, state) => {
    const db = state.storage.sql;
    const at = new Date(NOW).toISOString();
    for (const row of rows) {
      const visibility = row.visibility ?? "public";
      db.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, published_at, content, reblog_of_id, in_reply_to_uri,
					in_reply_to_id, in_reply_to_account_id)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        `https://remote.example/objects/${row.id}`,
        row.account,
        visibility,
        at,
        row.reblogOf === undefined ? `<p>status ${row.id}</p>` : "",
        row.reblogOf ?? null,
        row.reply?.uri ?? null,
        row.reply?.id ?? null,
        row.reply?.account ?? null,
      );
      for (const mentioned of row.mentions ?? []) {
        db.exec(
          `INSERT INTO status_mentions (status_id, account_id, silent, requires_mention, author_id)
					VALUES (?, ?, 0, ?, ?)`,
          row.id,
          mentioned,
          visibility === "direct" || visibility === "limited" ? 1 : 0,
          row.account,
        );
      }
      for (const tag of row.tags ?? []) {
        db.exec(
          "INSERT INTO status_tags (status_id, name, public) VALUES (?, ?, ?)",
          row.id,
          tag,
          visibility === "public" ? 1 : 0,
        );
      }
    }
  });
}

async function follows(store: StoreStub, viewer: string, target: string, showReblogs = true): Promise<void> {
  await sql(
    store,
    "INSERT INTO follows (account_id, target_account_id, state, show_reblogs) VALUES (?, ?, 'accepted', ?)",
    viewer,
    target,
    showReblogs ? 1 : 0,
  );
}

const ids = (page: Answer<{ id: string }[]>) => page.body.map((status) => status.id);

// A Link path's query: its cursors, and every other parameter.
function query(path: string | null): Record<string, string> | null {
  return path === null ? null : Object.fromEntries(new URLSearchParams(path.split("?")[1] ?? ""));
}

// A Link path's cursor parameters (max_id, min_id, since_id), so a comparison shows any beside its own.
function cursorOf(path: string | null): Record<string, string> | null {
  const all = query(path);
  return all === null
    ? null
    : Object.fromEntries(Object.entries(all).filter(([key]) => ["max_id", "min_id", "since_id"].includes(key)));
}

// The kinds world: alice follows bob, dan and eve (eve with show_reblogs off), follows #cats, and mutes mallory; carol
// and tagger are not followed. Every kind each filter tests, by name.
async function kindsWorld() {
  const h = await community(["alice"]);
  const { alice } = h.users;
  const [bob, carol, dan, eve, tagger, mallory] = await Promise.all(
    ["bob", "carol", "dan", "eve", "tagger", "mallory"].map((name) => remoteAccount(h.store, name)),
  );
  await follows(h.store, alice.id, bob!);
  await follows(h.store, alice.id, dan!);
  await follows(h.store, alice.id, eve!, false);
  await sql(h.store, "INSERT INTO tag_follows (account_id, name) VALUES (?, 'cats')", alice.id);
  await mute(h.store, alice.id, mallory!);
  let n = 0n;
  const id = () => String(BASE + ++n);
  const C1 = id();
  const C2 = id();
  const k = {
    public: id(),
    private: id(),
    direct: id(),
    limited: id(),
    ownDirect: id(),
    ownPublic: id(),
    boost: id(),
    reply: id(),
    replyDeletedParent: id(),
    replyByTag: id(),
    ownReplyDeletedParent: id(),
    boostShowReblogsOff: id(),
    mentionsMuted: id(),
  };
  await seed(h.store, [
    { id: C1, account: carol! },
    { id: C2, account: carol! },
    { id: k.public, account: bob! },
    { id: k.private, account: bob!, visibility: "private" },
    { id: k.direct, account: bob!, visibility: "direct", mentions: [alice.id] },
    { id: k.limited, account: bob!, visibility: "limited", mentions: [alice.id] },
    { id: k.ownDirect, account: alice.id, visibility: "direct", mentions: [bob!] },
    { id: k.ownPublic, account: alice.id },
    { id: k.boost, account: bob!, reblogOf: C1 },
    {
      id: k.reply,
      account: bob!,
      reply: { uri: `https://remote.example/objects/${k.public}`, id: k.public, account: bob! },
    },
    { id: k.replyDeletedParent, account: bob!, reply: { uri: "https://remote.example/objects/gone", account: dan! } },
    { id: k.replyByTag, account: tagger!, tags: ["cats"], reply: { uri: "https://elsewhere.example/never-fetched" } },
    {
      id: k.ownReplyDeletedParent,
      account: alice.id,
      reply: { uri: "https://remote.example/objects/gone-too", account: dan! },
    },
    { id: k.boostShowReblogsOff, account: eve!, reblogOf: C2 },
    { id: k.mentionsMuted, account: bob!, mentions: [mallory!] },
  ]);
  const hidden = [k.boostShowReblogsOff, k.mentionsMuted];
  // Home, unfiltered, newest first.
  const shown = Object.values(k)
    .filter((status) => !hidden.includes(status))
    .toSorted()
    .toReversed();
  // What home shows of each, by the seed: its id, content and boosted original.
  const body = shown.map((status) => ({
    id: status,
    content: status === k.boost ? "" : `<p>status ${status}</p>`,
    reblog: status === k.boost ? C1 : null,
  }));
  return { h, alice, k, shown, body };
}

async function home(h: Awaited<ReturnType<typeof kindsWorld>>["h"], user: User, params: string) {
  const page = await answer(h, `/api/v1/timelines/home?${params}`, user.token);
  expect(page.status).toBe(200);
  return page;
}

describe("home's exclude_* leave out their kinds and nothing else", () => {
  it("exclude_reblogs drops boosts (H1), exclude_direct direct statuses and not limited ones (H2)", async () => {
    const { h, alice, k, shown } = await kindsWorld();
    expect(ids(await home(h, alice, "limit=40"))).toEqual(shown);
    expect(shown).toEqual(expect.arrayContaining([k.boost, k.direct, k.ownDirect, k.limited]));
    expect(ids(await home(h, alice, "limit=40&exclude_reblogs=true"))).toEqual(
      shown.filter((status) => status !== k.boost),
    );
    expect(ids(await home(h, alice, "limit=40&exclude_direct=true"))).toEqual(
      shown.filter((status) => status !== k.direct && status !== k.ownDirect),
    );
  });

  it("exclude_replies drops every reply, whatever its parent or partner (H4)", async () => {
    const { h, alice, k, shown } = await kindsWorld();
    const replies = [k.reply, k.replyDeletedParent, k.replyByTag, k.ownReplyDeletedParent];
    expect(ids(await home(h, alice, "limit=40"))).toEqual(shown);
    expect(shown).toEqual(expect.arrayContaining(replies));
    expect(ids(await home(h, alice, "limit=40&exclude_replies=true"))).toEqual(
      shown.filter((status) => !replies.includes(status)),
    );
    // All four at once.
    expect(
      ids(await home(h, alice, "limit=40&exclude_replies=1&exclude_reblogs=1&exclude_direct=1&exclude_quotes=1")),
    ).toEqual(shown.filter((status) => ![...replies, k.boost, k.direct, k.ownDirect].includes(status)));
  });

  it("reads the values as Rails booleans (H10)", async () => {
    const { h, alice, k, shown } = await kindsWorld();
    for (const value of ["exclude_reblogs=false", "exclude_reblogs=0", "exclude_reblogs=f", "exclude_reblogs=off"]) {
      expect([value, ids(await home(h, alice, `limit=40&${value}`))]).toEqual([value, shown]);
    }
    for (const value of ["exclude_reblogs=FALSE", "exclude_reblogs=", "exclude_reblogs"]) {
      expect([value, ids(await home(h, alice, `limit=40&${value}`))]).toEqual([value, shown]);
    }
    for (const value of ["exclude_reblogs=true", "exclude_reblogs=1", "exclude_reblogs=yes", "exclude_reblogs=%20"]) {
      const page = ids(await home(h, alice, `limit=40&${value}`));
      expect([value, page]).toEqual([value, shown.filter((status) => status !== k.boost)]);
    }
  });

  it("narrows the home rule and never replaces it (H13)", async () => {
    const { h, alice, k, shown } = await kindsWorld();
    // Neither is home's unfiltered, and the rule left them out, not their absence from the Store.
    expect(
      await sql(
        h.store,
        "SELECT count(*) AS n FROM statuses WHERE id IN (?, ?)",
        k.boostShowReblogsOff,
        k.mentionsMuted,
      ),
    ).toEqual([{ n: 2 }]);
    expect(ids(await home(h, alice, "limit=40"))).toEqual(shown);
    const filtered = ids(await home(h, alice, "limit=40&exclude_quotes=true"));
    expect(filtered).toEqual(shown);
    expect(filtered).not.toContain(k.boostShowReblogsOff);
    expect(filtered).not.toContain(k.mentionsMuted);
  });

  it("answers today's pages and links with no filter or only inactive ones (H11)", async () => {
    const { h, alice, shown, body } = await kindsWorld();
    // Every page of limit 3 by next: each body and its links' cursors.
    const pages = async (params: string) => {
      const walked: { body: unknown; next: Record<string, string> | null; prev: Record<string, string> | null }[] = [];
      const kept: Answer<{ id: string }[]>[] = [];
      for (let at: string | null = `/api/v1/timelines/home?limit=3${params}`; at !== null;) {
        const page: Answer<{ id: string }[]> = await answer(h, at, alice.token);
        expect(page.status).toBe(200);
        walked.push({ body: page.body, next: cursorOf(page.next), prev: cursorOf(page.prev) });
        kept.push(page);
        at = page.next;
        expect(walked.length).toBeLessThan(10);
      }
      return { walked, kept };
    };
    const omitted = await pages("");
    // Today's pages: every status once, three a page, next at each page's last and prev at its first; the last page,
    // short and its window not cut, prev alone. Each status has its id, content and reblog, null on an original.
    expect(omitted.kept.flatMap(ids)).toEqual(shown);
    type Shown = { id: string; content: string; reblog?: { id: string } | null };
    const fields = (page: Answer<{ id: string }[]>) =>
      (page.body as Shown[]).map((status) => ({
        id: status.id,
        content: status.content,
        reblog: !("reblog" in status) ? "absent" : status.reblog === null ? null : status.reblog?.id,
      }));
    expect(omitted.kept.flatMap(fields)).toEqual(body);
    const chunks = Array.from({ length: Math.ceil(shown.length / 3) }, (_, i) => shown.slice(3 * i, 3 * i + 3));
    expect(chunks.at(-1)!.length).toBeLessThan(3);
    expect(omitted.walked.map(({ next, prev }) => ({ next, prev }))).toEqual(
      chunks.map((chunk, i) => ({
        next: i < chunks.length - 1 ? { max_id: chunk.at(-1) } : null,
        prev: { min_id: chunk[0] },
      })),
    );
    for (const inactive of [
      "exclude_reblogs=false",
      "exclude_direct=0",
      "exclude_replies=",
      "exclude_quotes",
      "exclude_reblogs=off&exclude_direct=f&exclude_replies=FALSE&exclude_quotes=0",
      // Active, but rejecting nothing of home (it holds no quote).
      "exclude_quotes=true",
    ]) {
      const { walked, kept } = await pages(`&${inactive}`);
      expect([inactive, walked]).toEqual([inactive, omitted.walked]);
      // Its links keep the parameters as sent (a bare name as blank).
      for (const page of kept) {
        for (const link of [page.next, page.prev].filter((path) => path !== null)) {
          const names = [...new URLSearchParams(inactive).keys()];
          expect([inactive, names.filter((name) => !(name in query(link)!))]).toEqual([inactive, []]);
        }
      }
    }
  });
});

// Ingestion, for exclude_quotes (H3): alice follows bob, who quotes carol on another server.
const OTHER = "https://other.example";

// Job rounds until no quote's work is due (only rounds verify a quote an inbox request left due).
async function rounds(t: Setup): Promise<void> {
  const deps = { ...inboxDeps(() => t.store, t.web.loader), now: () => NOW };
  for (let n = 0; await verifyQuotes(t.env, deps); n++) {
    expect(n).toBeLessThan(20);
  }
}

async function received(t: Setup, actor: TestActor, activity: unknown): Promise<void> {
  expect(await t.post(actor, activity)).toBe(202);
  await rounds(t);
}

// carol's public Note, served, and bob's quote of it with carol's stamp, served naming `forge.target` when given (a
// stamp naming another status, which leaves the quote pending).
function quotedPair(t: Setup, bob: TestActor, carol: TestActor, forge: Record<string, unknown> = {}) {
  const target = mastodonNote(carol);
  t.web.serve(target.id, { "@context": AS, ...target });
  const stamp = `${carol.uri}/quote_authorizations/${nextId()}`;
  const quote = quoting(bob, target.id, stamp);
  serveStamp(t.web, stamp, carol, quote.id, typeof forge.target === "string" ? forge.target : target.id);
  return { target, stamp, quote };
}

describe("exclude_quotes", () => {
  it("drops a status with a quote in any state and keeps a boost of a quote (H3)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const carol = await mastodonActor(t.web, "carol", { origin: OTHER, key: 2 });

    const accepted = quotedPair(t, bob, carol);
    await received(t, bob, create(bob, accepted.quote));
    const pending = quotedPair(t, bob, carol, { target: `${OTHER}/users/carol/statuses/elsewhere` });
    await received(t, bob, create(bob, pending.quote));
    const rejected = quotedPair(t, bob, carol);
    t.web.fail(rejected.stamp, 410);
    await received(t, bob, create(bob, rejected.quote));
    const revoked = quotedPair(t, bob, carol);
    await received(t, bob, create(bob, revoked.quote));
    await received(t, carol, remove(carol, revoked.stamp));
    const tombstone = mastodonNote(bob, { quote: { type: "Tombstone" } });
    await received(t, bob, create(bob, tombstone));
    // A Tombstone naming the status itself is a deleted quote all the same (no self-reference rule for a Tombstone).
    const selfTombstone = mastodonNote(bob);
    selfTombstone.quote = { type: "Tombstone", id: selfTombstone.id };
    await received(t, bob, create(bob, selfTombstone));
    const legacy = mastodonNote(bob, { _misskey_quote: accepted.target.id });
    await received(t, bob, create(bob, legacy));
    const boost = announce(bob, accepted.quote.id);
    await received(t, bob, boost);
    // What Kopje stores no quote for (the recorded differences): a quote naming no http(s) URI, and one naming the
    // status itself.
    const unusable = mastodonNote(bob, { quote: "ftp://x.example/1" });
    await received(t, bob, create(bob, unusable));
    const self = mastodonNote(bob);
    self.quote = self.id;
    await received(t, bob, create(bob, self));
    const plain = mastodonNote(bob);
    await received(t, bob, create(bob, plain));

    const stored = await sql<{ uri: string; id: string; state: string | null; legacy: number | null }>(
      t.store,
      `SELECT s.uri, s.id, q.state, q.legacy FROM statuses s LEFT JOIN quotes q ON q.status_id = s.id
			WHERE s.account_id = (SELECT id FROM accounts WHERE uri = ?)`,
      bob.uri,
    );
    const row = (uri: string) => stored.find((status) => status.uri === uri)!;
    const quotes = {
      accepted: accepted.quote.id,
      pending: pending.quote.id,
      rejected: rejected.quote.id,
      revoked: revoked.quote.id,
      deleted: tombstone.id,
      deletedSelf: selfTombstone.id,
      legacy: legacy.id,
    };
    expect(Object.entries(quotes).map(([state, uri]) => [state, row(uri).state])).toEqual([
      ["accepted", "accepted"],
      ["pending", "pending"],
      ["rejected", "rejected"],
      ["revoked", "revoked"],
      ["deleted", "deleted"],
      ["deletedSelf", "deleted"],
      ["legacy", "pending"],
    ]);
    expect(row(legacy.id).legacy).toBe(1);
    const kept = [boost.id, unusable.id, self.id, plain.id];
    for (const uri of kept) {
      expect([uri, row(uri)?.state]).toEqual([uri, null]);
    }

    const page = async (params: string) =>
      (await t.api<{ id: string }[]>(`/api/v1/timelines/home?limit=40${params}`)).body.map((status) => status.id);
    const quoting = Object.values(quotes).map((uri) => row(uri).id);
    const passing = kept.map((uri) => row(uri).id);
    const unfiltered = await page("");
    expect(unfiltered.toSorted()).toEqual([...quoting, ...passing].toSorted());
    expect((await page("&exclude_quotes=true")).toSorted()).toEqual(passing.toSorted());
  });
});

// One followed author's statuses, s[0] the newest, each an original or a boost (of a public status of carol's, whom
// the viewer does not follow): `kinds` gives each, o or b.
async function authorWorld(kinds: string, deps: Parameters<typeof community>[2] = {}) {
  const h = await community(["alice"], undefined, deps);
  const { alice } = h.users;
  const author = await remoteAccount(h.store, "author");
  const carol = await remoteAccount(h.store, "carol");
  await follows(h.store, alice.id, author);
  const s = Array.from({ length: kinds.length }, (_, i) => String(BASE + BigInt(kinds.length - i)));
  await seed(h.store, [
    ...s.map((id, i) => ({ id: String(ORIGINALS + BigInt(i)), account: carol })),
    ...s.map((id, i) =>
      kinds[i] === "b" ? { id, account: author, reblogOf: String(ORIGINALS + BigInt(i)) } : { id, account: author },
    ),
  ]);
  const originals = s.filter((_, i) => kinds[i] === "o");
  return { h, alice, s, originals };
}

describe("a filtered page ends and continues from home's window (H5, RES-7)", () => {
  it("continues a short page from its window's end, an empty one from both ends, and walks every status once", async () => {
    // limit 20: each stream reads streamWindow(20) = 40, so the window is the author's next 40 statuses.
    const { h, alice, s, originals } = await authorWorld(`o${"b".repeat(50)}${"o".repeat(30)}`);
    const path = "/api/v1/timelines/home?limit=20&exclude_reblogs=true";
    expect(ids(await answer(h, "/api/v1/timelines/home?limit=40", alice.token))).toEqual(s.slice(0, 40));
    // Short and cut: the original alone, next at the window's end (the 40th status).
    const first = await answer(h, path, alice.token);
    expect(ids(first)).toEqual([s[0]]);
    expect(cursorOf(first.next)).toEqual({ max_id: s[39] });
    expect(cursorOf(first.prev)).toEqual({ min_id: s[0] });
    // Full: next at its last row.
    const second = await answer(h, first.next!, alice.token);
    expect(ids(second)).toEqual(s.slice(51, 71));
    expect(cursorOf(second.next)).toEqual({ max_id: s[70] });
    // The last: short, its window not cut, no next.
    const last = await answer(h, second.next!, alice.token);
    expect(ids(last)).toEqual(s.slice(71, 81));
    expect(last.next).toBeNull();
    expect([...ids(first), ...ids(second), ...ids(last)]).toEqual(originals);
    // Empty and cut: a window of boosts only links next at its end and prev at its first candidate.
    const empty = await answer(h, `${path}&max_id=${s[0]}`, alice.token);
    expect(empty.body).toEqual([]);
    expect(cursorOf(empty.next)).toEqual({ max_id: s[40] });
    expect(cursorOf(empty.prev)).toEqual({ min_id: s[1] });
  });
});

describe("filtered pages by cursor (H6, H7, H12)", () => {
  // s[0..99] alternate original and boost; then 45 boosts and 5 originals. limit 3: each window is the 40 statuses
  // from the cursor (streamWindow, readWindow 40).
  const KINDS = `${"ob".repeat(50)}${"b".repeat(45)}${"o".repeat(5)}`;

  it("answers each cursor form's passing statuses, newest first, with the links of §2.A", async () => {
    const { h, alice, s } = await authorWorld(KINDS);
    expect(ids(await answer(h, "/api/v1/timelines/home?limit=4", alice.token))).toEqual(s.slice(0, 4));
    const at = (i: number) => s[i]!;
    const cases: [string, string[], Record<string, string> | null, Record<string, string> | null][] = [
      ["", [at(0), at(2), at(4)], { max_id: at(4) }, { min_id: at(0) }],
      [`max_id=${at(10)}`, [at(12), at(14), at(16)], { max_id: at(16) }, { min_id: at(12) }],
      // since_id: the newest above it.
      [`since_id=${at(20)}`, [at(0), at(2), at(4)], { max_id: at(4) }, { min_id: at(0) }],
      // min_id: the nearest above it, newest first.
      [`min_id=${at(20)}`, [at(14), at(16), at(18)], { max_id: at(18) }, { min_id: at(14) }],
      // Both bounds: next drops since_id, prev drops max_id.
      [`max_id=${at(2)}&since_id=${at(20)}`, [at(4), at(6), at(8)], { max_id: at(8) }, { min_id: at(4) }],
      [`max_id=${at(2)}&min_id=${at(20)}`, [at(14), at(16), at(18)], { max_id: at(18) }, { min_id: at(14) }],
      // min_id wins over since_id.
      [`since_id=${at(20)}&min_id=${at(30)}`, [at(24), at(26), at(28)], { max_id: at(28) }, { min_id: at(24) }],
      // All three: min_id wins over since_id, within max_id; the range holds one passing status and is not cut.
      [`max_id=${at(26)}&since_id=${at(20)}&min_id=${at(30)}`, [at(28)], null, { min_id: at(28) }],
      // Empty and cut, each direction: both links, from the window's first candidate and its end.
      [`max_id=${at(99)}`, [], { max_id: at(139) }, { min_id: at(100) }],
      [`min_id=${at(145)}`, [], { max_id: at(144) }, { min_id: at(105) }],
      // Short and cut ascending: next at its oldest row, prev at the window's end.
      [`min_id=${at(146)}`, [at(145)], { max_id: at(145) }, { min_id: at(106) }],
      // Short and not cut ascending (terminal): prev at its newest row, no next.
      [`min_id=${at(3)}`, [at(0), at(2)], null, { min_id: at(0) }],
      // Empty and not cut, the window holding only rejected candidates, each direction: none.
      [`max_id=${at(141)}&since_id=${at(144)}`, [], null, null],
      [`max_id=${at(141)}&min_id=${at(144)}`, [], null, null],
      [`since_id=${at(0)}`, [], null, null],
    ];
    for (const [cursor, expected, next, prev] of cases) {
      const page = await answer(h, `/api/v1/timelines/home?limit=3&exclude_reblogs=true&${cursor}`, alice.token);
      expect([cursor, ids(page), cursorOf(page.next), cursorOf(page.prev)]).toEqual([cursor, expected, next, prev]);
      // H7: each link keeps the filter and the limit, and no cursor but its own.
      for (const link of [page.next, page.prev]) {
        if (link !== null) {
          const { max_id: _max, min_id: _min, since_id: _since, ...rest } = query(link)!;
          expect([cursor, rest]).toEqual([cursor, { limit: "3", exclude_reblogs: "true" }]);
        }
      }
    }
    const none = await answer(h, "/api/v1/timelines/home?limit=0&exclude_reblogs=true", alice.token);
    expect([none.body, none.link]).toEqual([[], null]);
  });

  it("continues a page cut by bytes from its last admitted status, both ways (H12)", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const author = await remoteAccount(h.store, "big");
    const carol = await remoteAccount(h.store, "carol");
    await follows(h.store, alice.id, author);
    const big: string[] = [];
    for (let i = 0; i < 20; i++) {
      const published = NOW - (40 - 2 * i) * 60_000;
      big.push(await bigStatus(h, author, published));
      const original = await seedStatus(h.store, { accountId: carol, visibility: "public", published: published - 1 });
      await seedStatus(h.store, {
        accountId: author,
        visibility: "public",
        reblogOfId: original,
        published: published + 1,
      });
    }
    const V = big.toReversed();
    const size = Math.min(
      ...(await Promise.all(V.map(async (id) => (await answer(h, `/api/v1/statuses/${id}`, alice.token)).bytes))),
    );
    // Unfiltered, the boosts are home's: the first page holds both kinds.
    const unfiltered = ids(await answer(h, "/api/v1/timelines/home?limit=40", alice.token));
    expect(unfiltered.some((id) => !V.includes(id)) && unfiltered.some((id) => V.includes(id))).toBe(true);
    const path = "/api/v1/timelines/home?limit=40&exclude_reblogs=true";
    expectByteCutWalk("home", await walk(h, path, "next", alice.token), V, "next", size);
    expectByteCutWalk("home", await walk(h, `${path}&min_id=1`, "prev", alice.token), V.toReversed(), "prev", size);
  }, 120_000);
});

describe("no row the audience hides is a cursor under filters (H8)", () => {
  it("keeps a hidden boost at either end of the window out of the page and the links", async () => {
    // The author's newest status and its 40th are public boosts of a private status of an account the viewer does not
    // follow (stored directly); the rest boosts of public statuses. Every filter on, so the page is empty and cut.
    const h = await community(["alice"]);
    const { alice } = h.users;
    const author = await remoteAccount(h.store, "author");
    const carol = await remoteAccount(h.store, "carol");
    await follows(h.store, alice.id, author);
    const count = 60;
    const s = Array.from({ length: count }, (_, i) => String(BASE + BigInt(count - i)));
    const hidden = [s[0]!, s[39]!];
    await seed(h.store, [
      ...s.map((id, i) => ({
        id: String(ORIGINALS + BigInt(i)),
        account: carol,
        visibility: hidden.includes(id) ? "private" : "public",
      })),
      ...s.map((id, i) => ({ id, account: author, reblogOf: String(ORIGINALS + BigInt(i)) })),
    ]);
    const visible = s.filter((id) => !hidden.includes(id));
    expect(ids(await answer(h, "/api/v1/timelines/home?limit=40", alice.token))).toEqual(visible.slice(0, 40));
    const path =
      "/api/v1/timelines/home?limit=20&exclude_reblogs=true&exclude_direct=true&exclude_quotes=true&exclude_replies=true";
    const first = await answer(h, path, alice.token);
    expect(first.body).toEqual([]);
    // The window is the 40 visible statuses from the top: its first candidate and its end are visible ones.
    expect([cursorOf(first.prev), cursorOf(first.next)]).toEqual([{ min_id: visible[0] }, { max_id: visible[39] }]);
    const seen = [first.next, first.prev];
    for (let at = first.next; at !== null;) {
      const page = await answer(h, at, alice.token);
      expect(ids(page)).toEqual([]);
      seen.push(page.next, page.prev);
      at = page.next;
    }
    const cursors = seen.flatMap((link) => Object.values(cursorOf(link) ?? {}));
    expect(cursors.filter((id) => hidden.includes(id))).toEqual([]);
  });
});

// H9 (RES-7): the filters add nothing to the candidate selection. A filtered request makes the Store calls an unfiltered
// one makes, and its Store operation runs every statement the unfiltered one runs, with the same parameters, in the
// same order, and no other, the candidate select's text differing only by the filter's terms: where the filters reject
// nothing, against the unfiltered request itself; where they reject candidates (the selection world), against an
// unfiltered request whose select passes what the filtered one does, so the page and its presentation are the same.
// The select's plan adds only the quotes key. On the selection world the merged window is the same statement, plan and
// rows as unfiltered, and the select reads at most one quotes key per candidate more. The selection world is the worst
// the window meets: one author with most of the history, behind a long range of boosts the
// audience hides; 1,100 eligible followed authors (over 2,000 streams); 300 followed accounts muted and 300 in an
// exclusive list (rejected as authors); a followed hashtag whose newest 500 rows are stale (public boosts of private
// originals); and statuses of each kind the filters test.
const SELECTION = /json_group_array\(id\) AS members|json_each\(\?3\) c CROSS JOIN/;
const MERGED_WINDOW = "json_group_array(id) AS members";
const CANDIDATE_SELECT = "json_each(?3) c CROSS JOIN";

async function selectionWorld() {
  const h = await community(["alice"]);
  const { alice } = h.users;
  const dominant = await remoteAccount(h.store, "dominant");
  const carol = await remoteAccount(h.store, "carol");
  await follows(h.store, alice.id, dominant);
  await sql(h.store, "INSERT INTO tag_follows (account_id, name) VALUES (?, 'cats')", alice.id);
  await runInDurableObject(h.store, (_instance, state) => {
    const db = state.storage.sql;
    const at = new Date(NOW).toISOString();
    const each = (count: number, query: string, ...params: SqlStorageValue[]) =>
      db.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1) ${query}`,
        count,
        ...params,
      );
    // Accounts: 1,100 eligible (61…), 300 muted (62…), 300 exclusive members (63…), all followed.
    for (const [base, count] of [
      [610000000000000000n, 1_100],
      [620000000000000000n, 300],
      [630000000000000000n, 300],
    ] as const) {
      each(
        count,
        `INSERT INTO accounts (id, uri, username, domain)
				SELECT CAST(?2 + i AS TEXT), 'https://f.example/u' || (?2 + i), 'u' || (?2 + i), 'f.example' FROM n`,
        String(base),
      );
      each(
        count,
        "INSERT INTO follows (account_id, target_account_id, state) SELECT ?3, CAST(?2 + i AS TEXT), 'accepted' FROM n",
        String(base),
        alice.id,
      );
    }
    each(
      300,
      "INSERT INTO mutes (account_id, target_account_id) SELECT ?2, CAST(620000000000000000 + i AS TEXT) FROM n",
      alice.id,
    );
    db.exec(
      "INSERT INTO lists (id, account_id, title, exclusive) VALUES ('640000000000000000', ?, 'close', 1)",
      alice.id,
    );
    each(
      300,
      "INSERT INTO list_accounts (list_id, account_id) SELECT '640000000000000000', CAST(630000000000000000 + i AS TEXT) FROM n",
    );
    // Originals the boosts name: private (hidden from alice) and public.
    each(
      3_000,
      `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
			SELECT CAST(500000000000000000 + i AS TEXT), 'https://c.example/s' || i, ?2, CASE WHEN i < 1000 THEN 'private' ELSE 'public' END, ?3 FROM n`,
      carol,
      at,
    );
    // The dominant author: 5,000 statuses, the newest 1,000 boosts of private originals (a range the audience hides),
    // below them a mix of the kinds the filters test (a reply to the author's own status, which home shows).
    each(
      5_000,
      `INSERT INTO statuses (id, uri, account_id, visibility, published_at, reblog_of_id, in_reply_to_uri,
				in_reply_to_account_id, content)
			SELECT CAST(900000000000000000 - i AS TEXT), 'https://d.example/s' || i, ?2,
				CASE WHEN NOT boost AND i % 7 = 0 THEN 'direct' ELSE 'public' END, ?3,
				CASE WHEN boost THEN CAST(500000000000000000 + i AS TEXT) END,
				CASE WHEN NOT boost AND i % 3 = 0 THEN 'https://d.example/parent' END,
				CASE WHEN NOT boost AND i % 3 = 0 THEN ?2 END,
				CASE WHEN boost THEN '' ELSE '<p>d</p>' END
			FROM (SELECT i, i < 1000 OR (i < 3000 AND i % 5 = 0) AS boost FROM n)`,
      dominant,
      at,
    );
    db.exec(
      `INSERT INTO status_mentions (status_id, account_id, silent, requires_mention, author_id)
			SELECT id, ?1, 0, 1, account_id FROM statuses WHERE account_id = ?2 AND visibility = 'direct'`,
      alice.id,
      dominant,
    );
    db.exec(
      `INSERT INTO quotes (status_id, quoted_uri, state, updated_at)
			SELECT id, 'https://c.example/q', 'pending', ?2 FROM statuses
			WHERE account_id = ?1 AND reblog_of_id IS NULL AND CAST(substr(id, -2) AS INTEGER) % 4 = 0`,
      dominant,
      at,
    );
    // Two public statuses of each eligible author, below the dominant's newest.
    each(
      2_200,
      `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
			SELECT CAST(800000000000000000 + i AS TEXT), 'https://f.example/s' || i, CAST(610000000000000000 + i / 2 AS TEXT),
				'public', ?2 FROM n`,
      at,
    );
    // #cats: 500 stale public rows (the dominant's newest, public boosts of private originals) above 100 good ones.
    db.exec(
      `INSERT INTO status_tags (status_id, name, public)
			SELECT id, 'cats', 1 FROM statuses WHERE account_id = ?1 ORDER BY id DESC LIMIT 500`,
      dominant,
    );
    db.exec(
      `INSERT INTO status_tags (status_id, name, public)
			SELECT id, 'cats', 1 FROM statuses WHERE id GLOB '80*' ORDER BY id DESC LIMIT 100`,
    );
  });
  return { h, alice };
}

// Each filter's term in the candidate select (timelines.ts homeRequestTerms).
const TERMS = {
  direct: "s.visibility <> 'direct'",
  reblogs: "s.reblog_of_id IS NULL",
  quotes: "NOT EXISTS (SELECT 1 FROM main.quotes hq INDEXED BY sqlite_autoindex_quotes_1 WHERE hq.status_id = s.id)",
  replies: "s.in_reply_to_uri IS NULL",
} as const;
const EXCLUSIONS = [
  { direct: true },
  { reblogs: true },
  { quotes: true },
  { replies: true },
  { direct: true, reblogs: true, quotes: true, replies: true },
] as const;

type Statement = { query: string; params: SqlStorageValue[] };

const isSelect = (query: string) => query.includes(CANDIDATE_SELECT);

// The Store operation of a home page (homeTimeline.run, the credential's lookup included): its result and every
// statement it runs, with its parameters, in order. With `select`, the candidate select runs that text in place of its
// own (the transcript keeps its own), so the selection passes what that text passes.
function transcript(
  h: Pick<Awaited<ReturnType<typeof community>>, "store">,
  credential: { tokenHash: string; scope: string; now: number },
  limit: number,
  exclude: Record<string, boolean>,
  select?: string,
) {
  return runInDurableObject(h.store, (_instance, state) => {
    const statements: Statement[] = [];
    const recorded = storeSqlView(state.storage.sql, (query, ...params) => {
      statements.push({ query, params });
      return state.storage.sql.exec(select !== undefined && isSelect(query) ? select : query, ...params);
    });
    const input = { credential, now: NOW, page: { limit }, present: PRESENT, exclude } as never;
    const result = homeTimeline.run(recorded, input, (fn) => state.storage.transactionSync(fn));
    return { result: result as { status: string; value: { items: { id: string }[] } }, statements };
  });
}

// `filtered` is `unfiltered` statement by statement, but for the candidate select's text: the unfiltered one with each
// term of `exclude` added to its last conjunct (StatusSelect's `AND (<and>)`, the select's closing parenthesis).
function expectSameTranscript(exclude: object, filtered: Statement[], unfiltered: Statement[]): void {
  const name = JSON.stringify(exclude);
  const added = Object.keys(exclude)
    .map((key) => ` AND ${TERMS[key as keyof typeof TERMS]}`)
    .join("");
  expect(unfiltered.filter(({ query }) => isSelect(query))).toHaveLength(1);
  expect([name, filtered.length]).toEqual([name, unfiltered.length]);
  filtered.forEach((statement, i) => {
    const before = unfiltered[i]!;
    const close = before.query.lastIndexOf(")");
    const query = isSelect(before.query)
      ? before.query.slice(0, close) + added + before.query.slice(close)
      : before.query;
    expect([name, i, statement]).toEqual([name, i, { ...before, query }]);
  });
}

// What these tests cannot see: selection work keyed to the filters' result, how many candidates passed or which (a step
// that reads more when a page comes out short, or when a given candidate is left out), as the replay in the second test
// passes the same candidates as the filtered request. Home's selection is one window and one candidate select, and a
// short or empty filtered page is answered and continued from the window with no further read (docs/visibility.md
// "Read bounds"), so such a step would change that rule and be reviewed as such.
describe("the filters add no read to home's candidate selection (H9, RES-7)", () => {
  it("runs every statement an unfiltered page runs and no other, the select with the filter's terms", async () => {
    // Public originals without a reply or a quote, of a followed account and a followed hashtag, and a limited status
    // mentioning the viewer: no filter rejects any of them. Each request makes the same Store calls, and its Store
    // operation runs the same statements.
    let counting: ReturnType<typeof countingStore> | undefined;
    const { h, alice, s } = await authorWorld("o".repeat(60), {
      wrapStore: (store) => (counting ??= countingStore(store)).stub,
    });
    const tagger = await remoteAccount(h.store, "tagger");
    const bob = await remoteAccount(h.store, "bob");
    await follows(h.store, alice.id, bob);
    await sql(h.store, "INSERT INTO tag_follows (account_id, name) VALUES (?, 'cats')", alice.id);
    const extra = [String(BASE + 1000n), String(BASE + 1001n)];
    await seed(h.store, [
      { id: extra[0]!, account: tagger, tags: ["cats"] },
      { id: extra[1]!, account: bob, visibility: "limited", mentions: [alice.id] },
    ]);
    const credential = { tokenHash: await sha256Hex(alice.token), scope: "read", now: NOW } as const;
    const calls = async (params: string) => {
      const from = counting?.calls.length ?? 0;
      expect((await answer(h, `/api/v1/timelines/home?limit=20${params}`, alice.token)).status).toBe(200);
      return counting!.calls.slice(from);
    };
    // The first request of the day also records the activity (noteActivity).
    await calls("");
    const unfilteredCalls = await calls("");
    expect(unfilteredCalls.filter((name) => name === "homeTimeline")).toHaveLength(1);
    const unfiltered = await transcript(h, credential, 20, {});
    expect(unfiltered.result.status).toBe("ok");
    expect(unfiltered.result.value.items.map((status) => status.id)).toEqual([
      ...extra.toReversed(),
      ...s.slice(0, 18),
    ]);
    for (const exclude of EXCLUSIONS) {
      const name = JSON.stringify(exclude);
      const query = Object.keys(exclude)
        .map((key) => `&exclude_${key}=true`)
        .join("");
      expect([name, await calls(query)]).toEqual([name, unfilteredCalls]);
      const filtered = await transcript(h, credential, 20, exclude);
      // The same page, statuses and link ends.
      expect([name, filtered.result]).toEqual([name, unfiltered.result]);
      expectSameTranscript(exclude, filtered.statements, unfiltered.statements);
    }
  });

  it("runs, where the filters reject candidates, the statements unfiltered does, the select planned alike", async () => {
    // Each filtered page against the unfiltered request whose select passes what the filtered one passes: the same
    // page, so the same presentation, and the same statements but for the select's terms.
    const { h, alice } = await selectionWorld();
    const credential = { tokenHash: await sha256Hex(alice.token), scope: "read", now: NOW } as const;
    const limit = 40;
    const select = (statements: Statement[]) => statements.find(({ query }) => isSelect(query))!;
    // A select's rows and plan, run on their own.
    const measured = (statement: Statement) =>
      runInDurableObject(h.store, (_instance, state) => ({
        rows: state.storage.sql.exec(statement.query, ...statement.params).toArray().length,
        plan: state.storage.sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement.query}`, ...statement.params)
          .toArray()
          .map((row) => row.detail),
      }));
    const before = await measured(select((await transcript(h, credential, limit, {})).statements));
    for (const exclude of EXCLUSIONS) {
      const name = JSON.stringify(exclude);
      const filtered = await transcript(h, credential, limit, exclude);
      const after = await measured(select(filtered.statements));
      // The filter rejects candidates the rule passes.
      expect([name, after.rows < before.rows]).toEqual([name, true]);
      const unfiltered = await transcript(h, credential, limit, {}, select(filtered.statements).query);
      expect([name, filtered.result]).toEqual([name, unfiltered.result]);
      expectSameTranscript(exclude, filtered.statements, unfiltered.statements);
      // The plan's steps beyond the unfiltered plan's: with exclude_quotes, the quotes key alone (the subquery that
      // holds it, and its search by key).
      const extraSteps = [...after.plan];
      for (const step of before.plan) {
        const at = extraSteps.indexOf(step);
        expect([name, step, at >= 0]).toEqual([name, step, true]);
        extraSteps.splice(at, 1);
      }
      expect([name, extraSteps]).toEqual([
        name,
        "quotes" in exclude
          ? [
              expect.stringMatching(/^CORRELATED SCALAR SUBQUERY \d+$/),
              expect.stringMatching(/^SEARCH hq USING (COVERING )?INDEX sqlite_autoindex_quotes_1 \(status_id=\?\)$/),
            ]
          : [],
      ]);
    }
  }, 300_000);

  it("runs the same window statement, and the select over it with at most a quotes key per candidate more", async () => {
    const { h, alice } = await selectionWorld();
    const credential = { tokenHash: await sha256Hex(alice.token), scope: "read", now: NOW } as const;
    const limit = 40;
    const run = async (exclude: Record<string, boolean>) => {
      const { result, plans } = await plannedRun(h, SELECTION, homeTimeline, {
        credential,
        now: NOW,
        page: { limit },
        present: PRESENT,
        exclude,
      } as never);
      const authorized = result as { status: string; value: { items: unknown[] } };
      expect(authorized.status).toBe("ok");
      const window = plans.filter((plan) => plan.query.includes(MERGED_WINDOW));
      const select = plans.filter((plan) => plan.query.includes(CANDIDATE_SELECT));
      expect([window.length, select.length]).toEqual([1, 1]);
      return { items: authorized.value.items, window: window[0]!, select: select[0]! };
    };
    const unfiltered = await run({});
    expect(unfiltered.items.length).toBeGreaterThan(0);
    const shape = (plan: PlannedStatement) => ({ query: plan.query, plan: plan.plan, rows: plan.rows });
    for (const exclude of EXCLUSIONS) {
      const filtered = await run(exclude);
      const name = JSON.stringify(exclude);
      expect([name, shape(filtered.window)]).toEqual([name, shape(unfiltered.window)]);
      // The candidates the select tests, its ?3 (windowJson): at most readWindow(limit), the same set unfiltered.
      const candidates = JSON.parse(filtered.select.params[2] as string) as unknown[];
      expect([name, candidates]).toEqual([name, JSON.parse(unfiltered.select.params[2] as string)]);
      expect(candidates.length).toBeLessThanOrEqual(readWindow(limit));
      const probes = "quotes" in exclude ? candidates.length : 0;
      expect([name, filtered.select.rows <= unfiltered.select.rows + probes]).toEqual([name, true]);
      if ("quotes" in exclude) {
        expect([name, filtered.select.plan.filter((detail) => / hq /.test(` ${detail} `))]).toEqual([
          name,
          [expect.stringMatching(/^SEARCH hq USING (COVERING )?INDEX sqlite_autoindex_quotes_1 \(status_id=\?\)$/)],
        ]);
      }
    }
  }, 300_000);
});
