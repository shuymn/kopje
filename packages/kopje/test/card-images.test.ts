import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { Db } from "../src/db/sql";
import {
  admitCardImage,
  CARD_IMAGE_BACKOFF_STEPS,
  CARD_IMAGE_CLAIM_WALK,
  CARD_IMAGE_EXPIRE_BATCH,
  CARD_IMAGE_EXPIRE_MS,
  CARD_IMAGE_GC_BACKLOG,
  CARD_IMAGE_GC_WALK,
  CARD_IMAGE_HOLD_MS,
  CARD_IMAGE_ROUND_CLAIMS,
  cardImageBackoffMs,
  claimCardImages,
  recordCardImage,
  startCardImage,
} from "../src/domain/card-images";
import { CARD_DONOR_CANDIDATES, CARD_FRESH_MS, claimCards, enqueueCard, recordCard } from "../src/domain/link-cards";
import { ORPHAN_GRACE_MS, RECONCILE_BATCH } from "../src/domain/media";
import { SAFE_INTEGER_MAX } from "../src/platform/stored-bounds";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { bypassingBounds, cardWorld, type CardWorld, pageWith } from "./card-image-helpers";
import { BUILD } from "./helpers";
import { atStoreTime } from "./media-helpers";
import { type PlannedStatement, plannedRun, scansOf, staleStatistics } from "./read-helpers";

// The Store's part of card images (domain/card-images.ts) and the card writers' link to it (domain/link-cards.ts).

const IMAGE = "https://cdn.example/a.png";
const SITE = "https://site.example/a";
const iso = (ms: number) => new Date(ms).toISOString();
const token = (n: number) => `t${String(n).padStart(42, "0")}`;

// A status whose attached card names IMAGE (through a card round), and the card_images row it links.
async function carded(w: CardWorld, url = SITE, image = IMAGE) {
  w.addRoutes({ [url]: pageWith(image, "An image") });
  const id = await w.postLink(url);
  await w.cardRound();
  return { id, card: (await w.card(id))! };
}

// Stored card_images rows `from`..`from + n - 1` (ids 7…, tokens t…), none referenced.
function seedStored(w: CardWorld, from: number, n: number, storedAt = NOW) {
  return sql(
    w.h.store,
    `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 + ?2 - 1)
		INSERT INTO card_images (id, source_url, enqueued_at, token, width, height, stored_at)
		SELECT printf('7%017d', i), 'https://cdn.example/s/' || i, 1, printf('t%042d', i), 1, 1, ?3 FROM n`,
    from,
    n,
    storedAt,
  );
}

// Pending card_images rows `from`..`from + n - 1` (ids 6…, sources https://cdn.example/p/<i>), due and enqueued at NOW,
// each named by the attached card of a status of its own (ids 9…). Their ids, in increasing order.
async function seedPending(w: CardWorld, from: number, n: number) {
  const each = (insert: string, value: SqlStorageValue) =>
    sql(
      w.h.store,
      `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 + ?2 - 1) ${insert}`,
      from,
      n,
      value,
    );
  await each(
    `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
		SELECT printf('9%017d', i), 'https://kopje.test/s/9' || i, ?3, 'public', 'x', '2026-10-12T00:00:00.000Z' FROM n`,
    w.alice.id,
  );
  await each(
    `INSERT INTO card_images (id, source_url, due_at, enqueued_at)
		SELECT printf('6%017d', i), 'https://cdn.example/p/' || i, ?3, ?3 FROM n`,
    NOW,
  );
  await each(
    `INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, fetched_at, image_url, image_id)
		SELECT printf('9%017d', i), 'https://site.example/' || i, ?3, 1, 't', ?3, 'https://cdn.example/p/' || i,
			printf('6%017d', i) FROM n`,
    NOW,
  );
  return Array.from({ length: n }, (_, k) => `6${String(from + k).padStart(17, "0")}`);
}

// Sets the rank of each card_images row of `ids`, its enqueued_at, to the matching one of `at`.
async function ranked(w: CardWorld, ids: readonly string[], at: readonly number[]) {
  for (const [k, id] of ids.entries()) {
    await sql(w.h.store, "UPDATE card_images SET enqueued_at = ?2 WHERE id = ?1", id, at[k]!);
  }
}

// Sets the due time of each card_images row of `ids` to the matching one of `dues`.
async function dueImages(w: CardWorld, ids: readonly string[], dues: readonly number[]) {
  for (const [k, id] of ids.entries()) {
    await sql(w.h.store, "UPDATE card_images SET due_at = ?2 WHERE id = ?1", id, dues[k]!);
  }
}

// Ranks the rows of `ids` (in increasing id order) against their ids and their due times: the first enqueued at
// NOW - 1, the last earliest, and due the other way round, so neither the id order nor the due order picks the latest.
async function rankOpposite(w: CardWorld, ids: readonly string[]) {
  for (const [rank, id] of ids.entries()) {
    await sql(
      w.h.store,
      "UPDATE card_images SET enqueued_at = ?2, due_at = ?3 WHERE id = ?1",
      id,
      NOW - rank - 1,
      NOW - ids.length + rank,
    );
  }
}

// The walk's index grown on both sides of its window: 5,000 unreferenced pending rows within their day but enqueued
// before every other row, all at one time (ids 5…, a group of equal rank ordered by id), and 5,000 past their day
// (ids 8…, enqueued at 0, due far later: only the expiry takes them, at most CARD_IMAGE_EXPIRE_BATCH a claim).
async function grownImages(w: CardWorld) {
  const GROWN_AT = NOW - 10_000;
  await sql(
    w.h.store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
			INSERT INTO card_images (id, source_url, due_at, enqueued_at)
			SELECT printf('5%017d', i), 'https://cdn.example/g/' || i, ?1, ?1 FROM n
			UNION ALL SELECT printf('8%017d', i), 'https://cdn.example/l/' || i, ?2, 0 FROM n`,
    GROWN_AT,
    NOW + CARD_IMAGE_EXPIRE_MS,
  );
}

const imageRow = async (w: CardWorld, id: string) => (await w.images()).find((row) => row.id === id);

// A link card's fields, without an image.
const FIELDS = {
  title: "Title",
  description: "",
  authorName: "",
  authorUrl: "",
  providerName: "",
  providerUrl: "",
  language: null,
  publishedAt: null,
  type: "link",
  width: 0,
  height: 0,
  embedSrc: "",
  iframeWidth: null,
  iframeHeight: null,
  imageUrl: "",
  imageDescription: "",
  linkType: "unknown",
  finalUrl: "",
  creator: null,
} as const;

// The walk's statement, matched without its range term.
const WALK = /^SELECT .* FROM card_images INDEXED BY card_images_expiry WHERE due_at IS NOT NULL/s;
const FALLBACK = /^SELECT .* FROM card_images INDEXED BY card_images_due WHERE due_at IS NOT NULL/s;

const claim = (w: CardWorld, tokens: string[], share = 1000) =>
  w.op(claimCardImages, { now: w.clock.t, storeNow: w.clock.t, tokens, share });

describe("the link from a card to its image (recordCard)", () => {
  it("links an attached card to a new pending row, then reuses it for the same URL", async () => {
    const w = await cardWorld();
    const first = await carded(w);
    expect(first.card).toMatchObject({ image_url: IMAGE, image_description: "An image", fetched_at: NOW });
    const [row] = await w.images();
    expect(row).toMatchObject({
      id: first.card.image_id,
      source_url: IMAGE,
      due_at: NOW,
      enqueued_at: NOW,
      attempts: 0,
    });
    // Another page of the same image: the pending row is reused (two seeks, nothing written).
    const second = await carded(w, "https://site.example/b");
    expect(second.card.image_id).toBe(first.card.image_id);
    expect(await w.images()).toHaveLength(1);
  });

  it("joins a pending image a fresh card names: its enqueued_at moves to now and nothing else", async () => {
    const w = await cardWorld();
    const first = await carded(w);
    const id = first.card.image_id!;
    await ranked(w, [id], [NOW - 1000]);
    // Three more images queued later than it: without the join, a claim of one takes the latest of them.
    const others = await seedPending(w, 1, 3);
    await ranked(w, others, [NOW - 10, NOW - 11, NOW - 12]);
    const was = (await imageRow(w, id))!;
    w.clock.t = NOW + 1000;
    const joined = await carded(w, "https://site.example/b");
    expect(joined.card.image_id).toBe(id);
    expect(await imageRow(w, id)).toEqual({ ...was, enqueued_at: NOW + 1000 });
    expect((await claim(w, [token(1)])).claims.map((c) => c.id)).toEqual([id]);

    // Held (claimed, its hold open): joined, its hold kept.
    const held = await cardWorld();
    const image = (await carded(held)).card.image_id!;
    await claim(held, [token(1)]);
    const holding = (await imageRow(held, image))!;
    held.clock.t = NOW + 1000;
    await carded(held, "https://site.example/b");
    expect(await imageRow(held, image)).toEqual({ ...holding, enqueued_at: NOW + 1000 });

    // Left as it is, the joining card attached to it all the same (so its record committed), when the row is:
    const cases: [string, (w: CardWorld, id: string) => Promise<unknown>][] = [
      // stored;
      [
        "stored",
        (w, id) =>
          sql(
            w.h.store,
            "UPDATE card_images SET due_at = NULL, token = ?2, width = 1, height = 1, stored_at = ?3 WHERE id = ?1",
            id,
            token(9),
            NOW,
          ),
      ],
      // enqueued after the join's now (a record by a later clock);
      ["enqueued later", (w, id) => ranked(w, [id], [NOW + 2000])],
      // past a stored bound no other term reads (a pending row with a width).
      [
        "past a bound",
        (w, id) =>
          bypassingBounds(w, "card_images_bounds_update", () =>
            sql(w.h.store, "UPDATE card_images SET width = 0 WHERE id = ?", id),
          ),
      ],
    ];
    for (const [name, setup] of cases) {
      const v = await cardWorld();
      const { card } = await carded(v);
      const image = card.image_id!;
      await setup(v, image);
      const before = await imageRow(v, image);
      v.clock.t = NOW + 1000;
      const later = await carded(v, "https://site.example/b");
      expect(later.card, name).toMatchObject({ image_id: image, fetched_at: NOW + 1000 });
      expect(await imageRow(v, image), name).toEqual(before);
    }
  });

  it("a re-shared tried image yields until a hold after its claim's hold end", async () => {
    const w = await cardWorld();
    const { card } = await carded(w);
    const a = card.image_id!;
    // A claimed and refunded: its attempt given back, due again a hold after its claim's hold end.
    const [c] = (await claim(w, [token(1)])).claims;
    await w.op(recordCardImage, {
      id: c!.id,
      claim: c!.claim,
      token: c!.token,
      outcome: { kind: "unattempted" },
      now: NOW,
    });
    // H, a new card's image, queued after A.
    const [h] = await seedPending(w, 1, 1);
    await ranked(w, [h!], [NOW + 500]);
    // A joined by a fresh card: it ranks first, but is not due yet, so H is claimed.
    w.clock.t = NOW + 1000;
    expect((await carded(w, "https://site.example/b")).card.image_id).toBe(a);
    expect(await imageRow(w, a)).toMatchObject({ enqueued_at: NOW + 1000, claim: 1, attempts: 0 });
    expect((await claim(w, [token(2)])).claims.map((x) => x.id)).toEqual([h]);
    // Not at its hold end; a hold after it A comes, ahead of the older rows.
    w.clock.t = NOW + CARD_IMAGE_HOLD_MS;
    expect((await claim(w, [token(3)])).claims).toEqual([]);
    w.clock.t = NOW + 2 * CARD_IMAGE_HOLD_MS;
    expect((await claim(w, [token(3)])).claims.map((x) => x.id)).toEqual([a]);
  });

  it("reuses a stored image within CARD_FRESH_MS of stored_at, and fetches a new one after (kept while referenced)", async () => {
    const w = await cardWorld();
    const first = await carded(w);
    await sql(
      w.h.store,
      "UPDATE card_images SET due_at = NULL, token = ?2, width = 1, height = 1, stored_at = ?3 WHERE id = ?1",
      first.card.image_id,
      token(1),
      NOW,
    );
    w.clock.t = NOW + CARD_FRESH_MS - 1;
    const fresh = await carded(w, "https://site.example/b");
    expect(fresh.card.image_id).toBe(first.card.image_id);
    w.clock.t = NOW + CARD_FRESH_MS;
    const stale = await carded(w, "https://site.example/c");
    expect(stale.card.image_id).not.toBe(first.card.image_id);
    expect((await w.images()).map((row) => [row.id, row.stored_at === null])).toEqual([
      [first.card.image_id, false],
      [stale.card.image_id, true],
    ]);
  });

  it("keeps no image of a source the strict https rule refuses, and the alt text all the same", async () => {
    const w = await cardWorld();
    for (const [i, refused] of ["http://cdn.example/a.png", "https://cdn.example/a|b.png"].entries()) {
      const { card } = await carded(w, `https://site.example/${i}`, refused);
      expect(card).toMatchObject({ image_url: "", image_id: null, image_description: "An image" });
    }
    expect(await w.images()).toEqual([]);
  });

  it("resets the image at an edit: the old row is then unreferenced and goes to the GC", async () => {
    const w = await cardWorld();
    const { id, card } = await carded(w);
    await runInDurableObject(w.h.store, (_instance, state) =>
      enqueueCard(new Db(state.storage.sql), id, "https://site.example/other", w.clock.t),
    );
    expect(await w.card(id)).toMatchObject({ image_url: "", image_id: null, image_description: "" });
    // The pending row is unreferenced now: the next claim's walk deletes it (C0).
    expect(await claim(w, [token(1)])).toMatchObject({ claims: [], dropped: 1 });
    expect(await w.images()).toEqual([]);
    expect(card.image_id).not.toBeNull();
  });

  it("copies a donor's image link, and fetches again when the donor's image is gone", async () => {
    const w = await cardWorld();
    const first = await carded(w);
    w.clock.t += 1000;
    const copy = await w.postLink(SITE);
    expect(await w.op(claimCards, { now: w.clock.t })).toMatchObject({ claims: [], attached: 1 });
    expect(await w.card(copy)).toMatchObject({ image_url: IMAGE, image_id: first.card.image_id, fetched_at: NOW });
    // The image failed (none deletes the row): a copy that would show none is not a donor; the card is fetched.
    await sql(w.h.store, "DELETE FROM card_images");
    const third = await w.postLink(SITE);
    const claimed = await w.op(claimCards, { now: w.clock.t });
    expect(claimed).toMatchObject({ attached: 0 });
    expect(claimed.claims.map((c) => c.statusId)).toEqual([third]);
  });

  it("copies a donor's stored image only while it is within CARD_FRESH_MS of stored_at (through a copy)", async () => {
    for (const [age, copied] of [
      [13, true],
      [20, false],
    ] as const) {
      const w = await cardWorld();
      const first = await carded(w);
      const day = 24 * 60 * 60 * 1000;
      w.clock.t = NOW + 20 * day;
      // The donor's card is fresh (fetched a week ago); its image was stored `age` days ago.
      await sql(
        w.h.store,
        "UPDATE status_cards SET fetched_at = ?2 WHERE status_id = ?1",
        first.id,
        w.clock.t - 7 * day,
      );
      await sql(
        w.h.store,
        "UPDATE card_images SET due_at = NULL, token = ?2, width = 1, height = 1, stored_at = ?3 WHERE id = ?1",
        first.card.image_id,
        token(1),
        w.clock.t - age * day,
      );
      const copy = await w.postLink(SITE);
      const claimed = await w.op(claimCards, { now: w.clock.t });
      expect(claimed.attached, `${age} days`).toBe(copied ? 1 : 0);
      expect(
        claimed.claims.map((c) => c.statusId),
        `${age} days`,
      ).toEqual(copied ? [] : [copy]);
      expect((await w.card(copy))?.image_id ?? null).toBe(copied ? first.card.image_id : null);
    }
  });

  it(
    "takes at most CARD_DONOR_CANDIDATES donor candidates by the fresh index, past 10,001 dangling copies, after ANALYZE and growth",
    { timeout: 120_000 },
    async () => {
      const w = await cardWorld();
      const first = await carded(w);
      const target = await w.postLink(SITE);
      const donor = /CROSS JOIN status_cards f INDEXED BY/;
      const { before, after } = await staleStatistics(w.h, {
        capture: async () => {
          await sql(
            w.h.store,
            "UPDATE status_cards SET due_at = 0, fetched_at = NULL, attempts = 0, public = 0 WHERE status_id = ?",
            target,
          );
          return (await plannedRun(w.h, donor, claimCards, { now: w.clock.t })).plans;
        },
        grow: async () => {
          await sql(w.h.store, "DELETE FROM card_images");
          await sql(
            w.h.store,
            `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10001)
						INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
						SELECT printf('9%017d', i), 'https://kopje.test/s/9' || i, ?1, 'public', 'x', '2026-10-12T00:00:00.000Z' FROM n`,
            w.alice.id,
          );
          // 10,001 copies of the URL, fresher than the first, each naming a deleted image.
          await sql(
            w.h.store,
            `INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, fetched_at, image_url, image_id)
						SELECT id, ?1, 0, 1, 't', ?2, ?3, '100000000000000999' FROM statuses WHERE id GLOB '9*'`,
            SITE,
            NOW + 1,
            IMAGE,
          );
        },
      });
      for (const plans of [before, after]) {
        const [lookup] = plans;
        expect(lookup?.query).toContain("status_cards_fresh");
        expect(scansOf(lookup?.plan ?? [], ["status_cards", "t", "f", "i"]), lookup?.plan.join("\n")).toEqual([]);
      }
      // The target row, at most CARD_DONOR_CANDIDATES candidates and their key seeks of card_images.
      expect(after[0]!.rows).toBeLessThanOrEqual(2 + 2 * CARD_DONOR_CANDIDATES);
      expect(CARD_DONOR_CANDIDATES).toBe(8);
      expect(first.card.image_id).not.toBeNull();
    },
  );
});

describe("the seeks of a record and of the walk, after ANALYZE and growth", () => {
  it(
    "reuses a stored and a pending row by its index, and walks the pending rows, reading a bounded number of rows",
    { timeout: 180_000 },
    async () => {
      const w = await cardWorld();
      const first = await carded(w);
      const { before, after } = await staleStatistics(w.h, {
        capture: async () => {
          // A record whose image URL has a stored row, and one whose URL has only a pending one.
          const id = await w.postLink(`https://site.example/${w.clock.t}`);
          const [c] = (await w.op(claimCards, { now: w.clock.t })).claims;
          const record = (
            await plannedRun(w.h, /card_images i INDEXED BY/, recordCard, {
              statusId: id,
              token: c!.token,
              generation: c!.generation,
              now: w.clock.t,
              outcome: { kind: "card", fields: { ...FIELDS, imageUrl: IMAGE } },
            })
          ).plans;
          const walk = (
            await plannedRun(w.h, WALK, claimCardImages, {
              now: w.clock.t,
              storeNow: w.clock.t,
              tokens: [token(w.clock.t)],
              share: 10,
            })
          ).plans;
          w.clock.t += 1;
          return { record, walk };
        },
        grow: async () => {
          // 100,000 stored rows and 100,000 pending ones of other URLs, and stale stored rows of the same URL.
          await seedStored(w, 1, 100_000);
          await sql(
            w.h.store,
            `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
					INSERT INTO card_images (id, source_url, due_at, enqueued_at) SELECT printf('6%017d', i), 'https://cdn.example/p/' || i, ?1, ?1 FROM n`,
            NOW + 10_000_000,
          );
          await sql(
            w.h.store,
            `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
					INSERT INTO card_images (id, source_url, enqueued_at, token, width, height, stored_at)
					SELECT printf('5%017d', i), ?1, 1, printf('s%042d', i), 1, 1, 1 FROM n`,
            IMAGE,
          );
        },
      });
      for (const { record, walk } of [before, after]) {
        for (const { query, plan } of [...record, ...walk]) {
          expect(scansOf(plan, ["card_images", "i", "c", "status_cards"]), `${query}\n${plan.join("\n")}`).toEqual([]);
        }
        // The stored lookup first, then the pending one when it misses, each reading the card row and at most one image
        // row past the stale stored rows of the URL; the walk at most its 64 rows.
        expect(record.length).toBeGreaterThan(0);
        expect(record[0]!.query).toContain("card_images_stored");
        for (const { rows } of record) {
          expect(rows).toBeLessThanOrEqual(2);
        }
        expect(walk[0]!.rows).toBeLessThanOrEqual(CARD_IMAGE_CLAIM_WALK);
      }
      expect(first.card.image_id).not.toBeNull();
    },
  );
});

describe("the claim (claimCardImages)", () => {
  it("claims with one tombstone each, due after the hold and the grace", async () => {
    const w = await cardWorld();
    const { card } = await carded(w);
    const claimed = await claim(w, [token(1), token(2), token(3)]);
    expect(claimed).toMatchObject({
      domain: "kopje.test",
      claims: [{ id: card.image_id, claim: 1, token: token(1), sourceUrl: IMAGE }],
    });
    expect((await w.images())[0]).toMatchObject({ claim: 1, attempts: 1, due_at: NOW + CARD_IMAGE_HOLD_MS });
    expect(await w.orphans()).toEqual([
      { file_token: token(1), media_id: card.image_id, delete_after: iso(NOW + CARD_IMAGE_HOLD_MS + ORPHAN_GRACE_MS) },
    ]);
    // Open: not walked again.
    expect((await claim(w, [token(4)])).claims).toEqual([]);
  });

  it("at a share of 0 expires and collects but claims nothing, and stops claiming at the share", async () => {
    const w = await cardWorld();
    await carded(w);
    await seedStored(w, 1, 3);
    const zero = await claim(w, [token(9)], 0);
    expect(zero).toMatchObject({ claims: [], collected: 3, paused: false });
    expect(await w.images()).toHaveLength(1);
    await sql(
      w.h.store,
      "INSERT INTO kopje_state (name, value) VALUES (?, '5')",
      `images_card_transforms:${iso(w.clock.t).slice(0, 7)}`,
    );
    expect((await claim(w, [token(9)], 5)).claims).toEqual([]);
    expect((await claim(w, [token(9)], 6)).claims).toHaveLength(1);
  });

  it("deletes an unreferenced row, one given up, and one enqueued more than a day ago", async () => {
    const w = await cardWorld();
    const a = await carded(w, "https://site.example/a", "https://cdn.example/a.png");
    const b = await carded(w, "https://site.example/b", "https://cdn.example/b.png");
    const c = await carded(w, "https://site.example/c", "https://cdn.example/c.png");
    await sql(w.h.store, "UPDATE status_cards SET image_url = '', image_id = NULL WHERE status_id = ?", a.id);
    await sql(w.h.store, "UPDATE card_images SET attempts = 2 WHERE id = ?", b.card.image_id);
    await sql(
      w.h.store,
      "UPDATE card_images SET enqueued_at = ?2 WHERE id = ?1",
      c.card.image_id,
      NOW - CARD_IMAGE_EXPIRE_MS - 1,
    );
    // The expiry takes c first; the walk deletes a (unreferenced) and b (given up).
    expect(await claim(w, [token(1)])).toMatchObject({ claims: [], expired: 1, dropped: 2 });
    expect(await w.images()).toEqual([]);
  });

  it.each(["card_images", "media_orphans", "media_attachments"] as const)(
    "C3: claims nothing with a token %s holds, and leaves the row due",
    async (owner) => {
      const w = await cardWorld();
      const { card } = await carded(w);
      const taken = token(5);
      if (owner === "card_images") {
        // Unreferenced, so the claim's GC may move its token to a tombstone first: held either way.
        await seedStored(w, 5, 1);
      } else if (owner === "media_orphans") {
        await sql(
          w.h.store,
          "INSERT INTO media_orphans (file_token, media_id, delete_after) VALUES (?, '100000000000000001', '2099-01-01T00:00:00.000Z')",
          taken,
        );
      } else {
        await sql(
          w.h.store,
          `INSERT INTO media_attachments (id, account_id, type, url, file_token, processed, gc_at, created_at)
					VALUES ('100000000000000001', ?, 'image', '', ?, 1, NULL, '2026-10-12T00:00:00.000Z')`,
          w.alice.id,
          taken,
        );
      }
      expect((await claim(w, [taken])).claims).toEqual([]);
      expect((await w.images()).find((row) => row.id === card.image_id)).toMatchObject({ attempts: 0, due_at: NOW });
      expect((await claim(w, [token(6)])).claims).toHaveLength(1);
    },
  );

  it("claims the CARD_IMAGE_ROUND_CLAIMS rows a card needed last and leaves the earliest untouched, ties by the higher id, open holds skipped", async () => {
    const w = await cardWorld();
    const ids = await seedPending(w, 1, CARD_IMAGE_ROUND_CLAIMS + 1);
    await rankOpposite(w, ids);
    expect((await claim(w, [token(1), token(2), token(3)])).claims.map((c) => c.id)).toEqual(
      ids.slice(0, CARD_IMAGE_ROUND_CLAIMS),
    );
    expect(await imageRow(w, ids.at(-1)!)).toMatchObject({ enqueued_at: NOW - ids.length, claim: 0, attempts: 0 });
    for (const id of ids.slice(0, CARD_IMAGE_ROUND_CLAIMS)) {
      expect(await imageRow(w, id)).toMatchObject({ due_at: NOW + CARD_IMAGE_HOLD_MS, claim: 1, attempts: 1 });
    }

    // Queued at the same time: the highest ids first.
    const tied = await cardWorld();
    const same = await seedPending(tied, 1, CARD_IMAGE_ROUND_CLAIMS + 1);
    expect((await claim(tied, [token(1), token(2), token(3)])).claims.map((c) => c.id)).toEqual(
      same.toReversed().slice(0, CARD_IMAGE_ROUND_CLAIMS),
    );
    expect(await imageRow(tied, same[0]!)).toMatchObject({ due_at: NOW, claim: 0, attempts: 0 });

    // The two latest held: read, skipped without a write, and the three older claimed.
    const held = await cardWorld();
    const rows = await seedPending(held, 1, 5);
    await rankOpposite(held, rows);
    expect((await claim(held, [token(1), token(2)])).claims.map((c) => c.id)).toEqual(rows.slice(0, 2));
    const before = await held.images();
    expect((await claim(held, [token(3), token(4), token(5)])).claims.map((c) => c.id)).toEqual(rows.slice(2));
    for (const id of rows.slice(0, 2)) {
      expect(await imageRow(held, id)).toEqual(before.find((row) => row.id === id));
    }
  });

  it("claims the row enqueued last whatever its id and due time", async () => {
    const w = await cardWorld();
    const ids = await seedPending(w, 1, 2 * CARD_IMAGE_CLAIM_WALK + 1);
    const target = ids[CARD_IMAGE_CLAIM_WALK]!;
    const others = ids.filter((id) => id !== target);
    // The others queued earlier in an order that is neither their id order nor its reverse (37 is coprime with 128,
    // so every time is distinct; the offset keeps the lowest id out of the first), and every row due at one time, so
    // an order by due time falls back to the ids, whose ends are not the expected claims.
    const ranks = others.map((_, k) => (k * 37 + 5) % others.length);
    await ranked(w, [target, ...others], [NOW, ...ranks.map((r) => NOW - 1 - r)]);
    await dueImages(
      w,
      ids,
      ids.map(() => NOW - 1000),
    );
    const next = others
      .map((id, k) => ({ id, rank: ranks[k]! }))
      .toSorted((a, b) => a.rank - b.rank)
      .slice(0, CARD_IMAGE_ROUND_CLAIMS - 1)
      .map(({ id }) => id);
    expect(next).not.toContain(ids[0]);
    expect(next).not.toContain(ids.at(-1));
    const { claims } = await claim(w, [token(1), token(2), token(3)]);
    expect(claims.map((c) => c.id)).toEqual([target, ...next]);
  });

  it(
    "walks at most CARD_IMAGE_CLAIM_WALK pending rows within their day from the latest, deleting each one dropped, then as many due rows behind them",
    { timeout: 120_000 },
    async () => {
      const w = await cardWorld();
      // Unreferenced pending rows enqueued NOW - i: each walked one is deleted (C0, progress), and the window holding
      // none to claim, the earliest by the due rows' fallback.
      await sql(
        w.h.store,
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO card_images (id, source_url, due_at, enqueued_at) SELECT printf('6%017d', i), 'https://cdn.example/p/' || i, ?2, ?2 - i FROM n`,
        CARD_IMAGE_CLAIM_WALK + 1,
        NOW,
      );
      const earliest = `6${String(CARD_IMAGE_CLAIM_WALK + 1).padStart(17, "0")}`;
      const { before, after } = await staleStatistics(w.h, {
        capture: async (phase) => {
          const { result, plans } = await plannedRun(w.h, WALK, claimCardImages, {
            now: NOW,
            storeNow: NOW,
            tokens: [token(phase === "before" ? 1 : 2)],
            share: 1000,
          });
          return { result, plans, earliest: await imageRow(w, earliest) };
        },
        grow: () => grownImages(w),
      });
      // The 64 latest deleted by the window, the earliest by the fallback; then 64 grown rows by the window and 64 more
      // by the fallback.
      expect(before.result).toMatchObject({ dropped: CARD_IMAGE_CLAIM_WALK + 1, claims: [] });
      expect(before.earliest).toBeUndefined();
      expect(after.result).toMatchObject({ dropped: 2 * CARD_IMAGE_CLAIM_WALK, claims: [] });
      for (const { plans } of [before, after]) {
        expect(plans).toHaveLength(1);
        const [{ plan, rows }] = plans as [PlannedStatement];
        // The expiry index walked backward over the day's range: no sort, no scan, and only the rows the walk takes.
        expect(plan[0]).toMatch(/^SEARCH card_images USING (COVERING )?INDEX card_images_expiry \(enqueued_at>\?\)$/);
        expect(plan.join(" | ")).not.toMatch(/TEMP B-TREE/);
        expect(scansOf(plan, ["card_images"])).toEqual([]);
        expect(rows).toBe(CARD_IMAGE_CLAIM_WALK);
      }
      const grown = await sql(w.h.store, "SELECT count(*) AS n FROM card_images WHERE id GLOB '5*'");
      expect(grown).toEqual([{ n: 5_000 - 2 * CARD_IMAGE_CLAIM_WALK }]);

      // Fewer rows within the day than the walk takes, and more past it than the expiry deletes: the walk reads none
      // of those past their day.
      const v = await cardWorld();
      await sql(
        v.h.store,
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
			INSERT INTO card_images (id, source_url, due_at, enqueued_at)
			SELECT printf('6%017d', i), 'https://cdn.example/p/' || i, ?1, CASE WHEN i <= 10 THEN ?1 ELSE 0 END FROM n`,
        NOW,
      );
      const { result, plans } = await plannedRun(v.h, WALK, claimCardImages, {
        now: NOW,
        storeNow: NOW,
        tokens: [token(3)],
        share: 1000,
      });
      expect(result).toMatchObject({ expired: CARD_IMAGE_EXPIRE_BATCH, dropped: 10, claims: [] });
      // The ten rows and the index entry that ends the range.
      expect(plans.map(({ rows }) => rows)).toEqual([10 + 1]);
    },
  );

  it("claims a due image behind 64 newer images refunded at every claim", { timeout: 120_000 }, async () => {
    const w = await cardWorld();
    const [healthy] = await seedPending(w, 1, CARD_IMAGE_CLAIM_WALK + 1);
    await sql(w.h.store, "UPDATE card_images SET enqueued_at = ?2, due_at = ?2 WHERE id = ?1", healthy!, NOW - 200);
    let stored = -1;
    for (let k = 0; stored < 0 && k < CARD_IMAGE_EXPIRE_MS / CARD_IMAGE_HOLD_MS; k++) {
      w.clock.t = NOW + k * CARD_IMAGE_HOLD_MS;
      const round = await claim(w, [token(3 * k + 1), token(3 * k + 2), token(3 * k + 3)]);
      for (const c of round.claims) {
        const outcome =
          c.id === healthy
            ? { kind: "stored" as const, width: 1, height: 1, blurhash: null }
            : { kind: "unattempted" as const };
        await w.op(recordCardImage, { ...c, outcome, now: w.clock.t });
        stored = c.id === healthy ? k : stored;
      }
    }
    // The newer rows take every slot while any of them is due; once all 64 wait out their refunds (round 131 here),
    // the fallback claims it, within its day.
    expect(stored).toBeGreaterThanOrEqual(0);
    expect(NOW + stored * CARD_IMAGE_HOLD_MS).toBeLessThan(NOW - 200 + CARD_IMAGE_EXPIRE_MS);
  });

  it(
    "falls back to the due rows by due time behind a window of 64 waiting rows, by card_images_due forward without a sort",
    { timeout: 120_000 },
    async () => {
      const w = await cardWorld();
      const [healthy, ...waiting] = await seedPending(w, 1, CARD_IMAGE_CLAIM_WALK + 1);
      // The 64 newer rows each waiting out a refund; the healthy one older and due.
      await ranked(w, [healthy!, ...waiting], [NOW - 1000, ...waiting.map((_, k) => NOW - k)]);
      await dueImages(w, [healthy!, ...waiting], [NOW - 20_000, ...waiting.map(() => NOW + CARD_IMAGE_HOLD_MS)]);
      const { before, after } = await staleStatistics(w.h, {
        capture: async (phase) =>
          plannedRun(w.h, FALLBACK, claimCardImages, {
            now: NOW,
            storeNow: NOW,
            tokens: [token(phase === "before" ? 1 : 2)],
            share: 1000,
          }),
        grow: () => grownImages(w),
      });
      // The healthy row claimed through the fallback; after growth (it held), 64 unreferenced due rows dropped.
      expect(before.result.claims.map((c) => c.id)).toEqual([healthy]);
      expect(after.result).toMatchObject({ dropped: CARD_IMAGE_CLAIM_WALK, claims: [] });
      for (const { plans } of [before, after]) {
        expect(plans).toHaveLength(1);
        const [{ plan, rows }] = plans as [PlannedStatement];
        expect(plan[0]).toMatch(
          /^SEARCH card_images USING (COVERING )?INDEX card_images_due \((due_at>\? AND )?due_at<\?\)$/,
        );
        expect(plan.join(" | ")).not.toMatch(/TEMP B-TREE/);
        expect(scansOf(plan, ["card_images"])).toEqual([]);
        expect(rows).toBeLessThanOrEqual(CARD_IMAGE_CLAIM_WALK);
      }
      expect(after.plans[0]!.rows).toBe(CARD_IMAGE_CLAIM_WALK);
    },
  );

  it("deletes a fallback row whose id fails its projection among the rows the fallback read, and claims the next", async () => {
    const w = await cardWorld();
    const [bad, healthy, ...waiting] = await seedPending(w, 1, CARD_IMAGE_CLAIM_WALK + 2);
    // The 64 newer rows each waiting out a refund; behind them two due rows, the earlier due one's id past its rule.
    await ranked(w, [bad!, healthy!, ...waiting], [NOW - 2000, NOW - 1000, ...waiting.map((_, k) => NOW - k)]);
    await dueImages(
      w,
      [bad!, healthy!, ...waiting],
      [NOW - 30_000, NOW - 20_000, ...waiting.map(() => NOW + CARD_IMAGE_HOLD_MS)],
    );
    await bypassingBounds(w, "card_images_bounds_update", () =>
      sql(w.h.store, "UPDATE card_images SET id = id || 'x' WHERE id = ?", bad!),
    );
    const result = await claim(w, [token(1)]);
    expect(result.claims.map((c) => c.id)).toEqual([healthy]);
    expect(await sql(w.h.store, "SELECT id FROM card_images WHERE id = ?", `${bad!}x`)).toEqual([]);
    expect(await sql(w.h.store, "SELECT count(*) AS n FROM card_images WHERE due_at > ?", NOW)).toEqual([
      { n: CARD_IMAGE_CLAIM_WALK + 1 },
    ]);
  });

  it(
    "deletes a walked row whose id fails its projection among the same rows the walk read, by the expiry index backward",
    { timeout: 120_000 },
    async () => {
      const w = await cardWorld();
      const ids = await seedPending(w, 1, CARD_IMAGE_CLAIM_WALK + CARD_IMAGE_ROUND_CLAIMS);
      await rankOpposite(w, ids);
      // ids[1] to ids[3] unreferenced: the before phase's loop drops them, so a delete after the loop would read 3
      // rows further.
      await sql(w.h.store, "UPDATE status_cards SET image_id = NULL WHERE image_id IN (?, ?, ?)", ...ids.slice(1, 4));
      // A row's id past its stored rule, as an import with the triggers bypassed leaves it: a character appended, so
      // it keeps its place among rows of its rank.
      const setId = (from: string, to: string) =>
        bypassingBounds(w, "card_images_bounds_update", () =>
          sql(w.h.store, "UPDATE card_images SET id = ?2 WHERE id = ?1", from, to),
        );
      const grownId = (i: number) => `5${String(i).padStart(17, "0")}`;
      const remove =
        /^DELETE FROM card_images WHERE id IN \(SELECT id FROM card_images INDEXED BY card_images_expiry WHERE due_at IS NOT NULL AND enqueued_at >= /;
      const { before, after } = await staleStatistics(w.h, {
        capture: async (phase) => {
          // Before: the latest, and outside, the 67th latest. After: past the three rows still held from before, the
          // latest grown row, the 64th of the window and the first of a group of equal rank that straddles its edge,
          // and outside, the earliest grown row.
          const [past, outside] = phase === "before" ? [ids[0]!, ids.at(-1)!] : [grownId(5000), grownId(1)];
          await setId(past, `${past}x`);
          await setId(outside, `${outside}x`);
          const k = phase === "before" ? 100 : 200;
          const { result, plans } = await plannedRun(w.h, remove, claimCardImages, {
            now: NOW,
            storeNow: NOW,
            tokens: [token(k + 1), token(k + 2), token(k + 3)],
            share: 1000,
          });
          const rows = new Set((await w.images()).map((row) => row.id));
          const found = { result, plans, gone: !rows.has(`${past}x`), kept: rows.has(`${outside}x`) };
          // The outside row as it was, so the after phase's window holds no other.
          await setId(`${outside}x`, outside);
          return found;
        },
        grow: () => grownImages(w),
      });
      const claimed = { before: ids.slice(4, 7), after: ids.slice(7, 10) };
      for (const [phase, { result, plans, gone, kept }] of Object.entries({ before, after })) {
        expect({ gone, kept }, phase).toEqual({ gone: true, kept: true });
        expect(
          result.claims.map((c) => c.id),
          phase,
        ).toEqual(claimed[phase as keyof typeof claimed]);
        expect(plans, phase).toHaveLength(1);
        expect(plans[0]!.plan.join(" | "), phase).toMatch(
          /SEARCH card_images USING (COVERING )?INDEX card_images_expiry \(enqueued_at>\?\)/,
        );
        expect(plans[0]!.plan.join(" | "), phase).not.toMatch(/TEMP B-TREE/);
      }
    },
  );

  it("C3 leaves the latest row due at its rank and claims the next with the next token", async () => {
    const w = await cardWorld();
    const [a, b, c] = await seedPending(w, 1, 3);
    await rankOpposite(w, [a!, b!, c!]);
    const taken = token(5);
    await sql(
      w.h.store,
      "INSERT INTO media_orphans (file_token, media_id, delete_after) VALUES (?, '100000000000000001', '2099-01-01T00:00:00.000Z')",
      taken,
    );
    const left = await imageRow(w, a!);
    expect((await claim(w, [taken, token(6)])).claims.map((x) => x.id)).toEqual([b]);
    expect(await imageRow(w, a!)).toEqual(left);
    expect((await claim(w, [token(7)])).claims.map((x) => x.id)).toEqual([a]);
    expect(await imageRow(w, c!)).toMatchObject({ attempts: 0, claim: 0 });
  });

  it("keeps a refunded row's rank: a row queued after it comes first, and it yields until a hold after its hold end", async () => {
    const w = await cardWorld();
    const [x, y] = await seedPending(w, 1, 2);
    await ranked(w, [x!, y!], [NOW - 2, NOW - 1]);
    const claimed = (await claim(w, [token(1), token(2)])).claims;
    expect(claimed.map((c) => c.id)).toEqual([y, x]);
    // Both refunded at NOW + 10: the attempts given back, each due a hold after its claim's hold end, ranks unchanged.
    for (const c of claimed) {
      const fence = { id: c.id, claim: c.claim, token: c.token };
      expect(await w.op(recordCardImage, { ...fence, outcome: { kind: "unattempted" }, now: NOW + 10 })).toEqual({
        held: true,
      });
    }
    expect(await imageRow(w, y!)).toMatchObject({
      due_at: NOW + 2 * CARD_IMAGE_HOLD_MS,
      enqueued_at: NOW - 1,
      attempts: 0,
    });
    // A new card's image, queued after them: claimed at once; the refunded rows are not due yet.
    const [z] = await seedPending(w, 3, 1);
    await ranked(w, [z!], [NOW + 5]);
    w.clock.t = NOW + 10;
    const [zc] = (await claim(w, [token(3)])).claims;
    expect(zc?.id).toBe(z);
    expect((await claim(w, [token(4)])).claims).toEqual([]);
    await w.op(recordCardImage, {
      id: zc!.id,
      claim: zc!.claim,
      token: zc!.token,
      outcome: { kind: "stored", width: 1, height: 1, blurhash: null },
      now: NOW + 10,
    });
    // Neither at the hold end; a hold later both are due at once: Y, by its rank, first.
    w.clock.t = NOW + CARD_IMAGE_HOLD_MS;
    expect((await claim(w, [token(5)])).claims).toEqual([]);
    w.clock.t = NOW + 2 * CARD_IMAGE_HOLD_MS;
    expect((await claim(w, [token(5)])).claims.map((c) => c.id)).toEqual([y]);
    // Y's hold ends unrecorded at NOW + 3 × CARD_IMAGE_HOLD_MS: then due again, and claimed before X, due since.
    w.clock.t = NOW + 3 * CARD_IMAGE_HOLD_MS - 1;
    expect((await claim(w, [token(6)])).claims.map((c) => c.id)).toEqual([x]);
    // X's claim given back by hand, so X is due as well.
    await sql(
      w.h.store,
      "UPDATE card_images SET attempts = 0, due_at = ?2 WHERE id = ?1",
      x!,
      NOW + 2 * CARD_IMAGE_HOLD_MS,
    );
    w.clock.t = NOW + 3 * CARD_IMAGE_HOLD_MS;
    expect((await claim(w, [token(7)])).claims.map((c) => c.id)).toEqual([y]);
    expect(await imageRow(w, y!)).toMatchObject({ attempts: 2, claim: 3 });
  });

  it("drops a pending row past a stored bound before any update, and skips one held, whose claim still stores over it", async () => {
    const w = await cardWorld();
    const ids = await seedPending(w, 1, CARD_IMAGE_ROUND_CLAIMS + 1);
    await rankOpposite(w, ids);
    // The latest past a bound no other term reads (a pending row with a width), as an import leaves it.
    const corrupt = (v: CardWorld, id: string) =>
      bypassingBounds(v, "card_images_bounds_update", () =>
        sql(v.h.store, "UPDATE card_images SET width = 0 WHERE id = ?", id),
      );
    await corrupt(w, ids[0]!);
    const claimed = await claim(w, [token(1), token(2), token(3)]);
    expect(claimed).toMatchObject({ dropped: 1 });
    expect(claimed.claims.map((c) => c.id)).toEqual(ids.slice(1));
    expect(await imageRow(w, ids[0]!)).toBeUndefined();

    // Held: corrupted during its hold, skipped by the next claim, and its claim's record stores over it.
    const v = await cardWorld();
    const rows = await seedPending(v, 1, CARD_IMAGE_ROUND_CLAIMS + 1);
    await rankOpposite(v, rows);
    const [first] = (await claim(v, [token(1)])).claims;
    expect(first?.id).toBe(rows[0]);
    await corrupt(v, rows[0]!);
    const next = await claim(v, [token(2), token(3), token(4)]);
    expect(next).toMatchObject({ dropped: 0 });
    expect(next.claims.map((c) => c.id)).toEqual(rows.slice(1));
    const fence = { id: first!.id, claim: first!.claim, token: first!.token };
    expect(
      await v.op(recordCardImage, {
        ...fence,
        outcome: { kind: "stored", width: 4, height: 3, blurhash: null },
        now: NOW,
      }),
    ).toEqual({ held: true });
    expect(await imageRow(v, rows[0]!)).toMatchObject({ width: 4, height: 3, stored_at: NOW, due_at: null });
  });

  it("drops 64 rows whose due time is past its stored rule, and the due rows' fallback takes the healthy row behind them", async () => {
    const w = await cardWorld();
    const [healthy, ...bad] = await seedPending(w, 1, CARD_IMAGE_CLAIM_WALK + 1);
    const edge = NOW - CARD_IMAGE_EXPIRE_MS + 1;
    await ranked(w, [healthy!], [edge]);
    await dueImages(w, [healthy!], [edge]);
    await bypassingBounds(w, "card_images_bounds_update", () =>
      sql(w.h.store, "UPDATE card_images SET due_at = 'invalid' WHERE id <> ?", healthy!),
    );
    const result = await claim(w, [token(1)]);
    expect(result).toMatchObject({ dropped: bad.length });
    expect(result.claims.map((c) => c.id)).toEqual([healthy]);
  });

  it("keeps a row whose key is past its stored rule while its hold is open, and deletes one not held", async () => {
    const w = await cardWorld();
    const [id, other] = await seedPending(w, 1, 2);
    await ranked(w, [id!, other!], [NOW - 1, NOW - 2]);
    expect((await claim(w, [token(1)])).claims.map((c) => c.id)).toEqual([id]);
    // Both keys past their rule: the held one (its claim in flight) and one not held, so the delete runs.
    await bypassingBounds(w, "card_images_bounds_update", () =>
      sql(w.h.store, "UPDATE card_images SET id = id || 'x' WHERE id IN (?, ?)", id!, other!),
    );
    await claim(w, [token(2)]);
    expect(await imageRow(w, `${id}x`)).toBeDefined();
    expect(await imageRow(w, `${other}x`)).toBeUndefined();
    // Once its hold has ended, the walk deletes it.
    w.clock.t = NOW + CARD_IMAGE_HOLD_MS;
    await claim(w, [token(3)]);
    expect(await imageRow(w, `${id}x`)).toBeUndefined();
  });

  it("expires past malformed due times: the expiry's hold is the walk's typed one", async () => {
    const w = await cardWorld();
    const [healthy] = await seedPending(w, 1, CARD_IMAGE_EXPIRE_BATCH + 1);
    const edge = NOW - CARD_IMAGE_EXPIRE_MS;
    await sql(w.h.store, "UPDATE card_images SET enqueued_at = ?1, due_at = ?1", edge - 1);
    await bypassingBounds(w, "card_images_bounds_update", () =>
      sql(
        w.h.store,
        "UPDATE card_images SET enqueued_at = ?2, due_at = 'invalid', attempts = 1, claim = 1 WHERE id <> ?1",
        healthy!,
        edge - 2,
      ),
    );
    // The batch's 500 malformed rows are not held, so they expire, and the next claim's batch reaches the healthy one.
    expect(await claim(w, [token(1)])).toMatchObject({ expired: CARD_IMAGE_EXPIRE_BATCH });
    expect(await claim(w, [token(2)])).toMatchObject({ expired: 1 });
    expect(await imageRow(w, healthy!)).toBeUndefined();
  });

  it("claims a due row queued exactly CARD_IMAGE_EXPIRE_MS ago", async () => {
    const w = await cardWorld();
    const [id] = await seedPending(w, 1, 1);
    await ranked(w, [id!], [NOW - CARD_IMAGE_EXPIRE_MS]);
    expect((await claim(w, [token(1)])).claims.map((c) => c.id)).toEqual([id]);
  });

  it("expires a pending image a day after the last card that names it", async () => {
    const day = CARD_IMAGE_EXPIRE_MS;
    const expire = (w: CardWorld, at: number) => {
      w.clock.t = at;
      return claim(w, [], 0);
    };
    // Never joined: dropped once it was queued more than a day ago.
    const lone = await cardWorld();
    await carded(lone);
    expect(await expire(lone, NOW + day)).toMatchObject({ expired: 0 });
    expect(await expire(lone, NOW + day + 1)).toMatchObject({ expired: 1 });

    // Joined 23 hours in: its day runs from the join, to the millisecond.
    const w = await cardWorld();
    const { card } = await carded(w);
    w.clock.t = NOW + 23 * 3_600_000;
    await carded(w, "https://site.example/b");
    const joined = NOW + 23 * 3_600_000;
    expect(await imageRow(w, card.image_id!)).toMatchObject({ enqueued_at: joined });
    expect(await expire(w, NOW + day + 1)).toMatchObject({ expired: 0 });
    expect(await expire(w, joined + day)).toMatchObject({ expired: 0 });
    expect(await expire(w, joined + day + 1)).toMatchObject({ expired: 1 });
    expect(await w.images()).toEqual([]);

    // A hold straddling the joined day's end: kept while it is open, dropped once it has ended.
    const v = await cardWorld();
    const held = await carded(v);
    v.clock.t = joined;
    await carded(v, "https://site.example/b");
    v.clock.t = joined + day - 1000;
    expect((await claim(v, [token(1)])).claims.map((c) => c.id)).toEqual([held.card.image_id]);
    expect(await expire(v, joined + day + 1)).toMatchObject({ expired: 0 });
    expect(await expire(v, joined + day - 1000 + CARD_IMAGE_HOLD_MS)).toMatchObject({ expired: 1 });
  });

  it("expires at most CARD_IMAGE_EXPIRE_BATCH rows a claim", { timeout: 60_000 }, async () => {
    const w = await cardWorld();
    await sql(
      w.h.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO card_images (id, source_url, due_at, enqueued_at) SELECT printf('6%017d', i), 'https://cdn.example/p/' || i, ?2, 0 FROM n`,
      CARD_IMAGE_EXPIRE_BATCH + 1,
      NOW + 1,
    );
    expect(await claim(w, [token(1)], 0)).toMatchObject({ expired: CARD_IMAGE_EXPIRE_BATCH });
    expect(await w.images()).toHaveLength(1);
    expect(CARD_IMAGE_ROUND_CLAIMS).toBe(3);
  });
});

describe("the image GC with backpressure", () => {
  it("collects at most CARD_IMAGE_GC_WALK unreferenced stored rows a claim, from a cursor that wraps", async () => {
    const w = await cardWorld();
    const { card } = await carded(w);
    await sql(
      w.h.store,
      "UPDATE card_images SET due_at = NULL, token = ?2, width = 1, height = 1, stored_at = ?3 WHERE id = ?1",
      card.image_id,
      token(999),
      NOW,
    );
    await seedStored(w, 1, CARD_IMAGE_GC_WALK + 10);
    // The referenced row's id sorts first: the walk's 64 rows are it and 63 unreferenced ones.
    expect(await claim(w, [], 0)).toMatchObject({ collected: CARD_IMAGE_GC_WALK - 1, paused: false });
    const tombstones = await w.orphans();
    expect(tombstones).toHaveLength(CARD_IMAGE_GC_WALK - 1);
    // Due at once: a stored row has no writer.
    expect(new Set(tombstones.map((t) => t.delete_after))).toEqual(new Set([iso(NOW)]));
    expect(tombstones[0]).toMatchObject({ file_token: token(1), media_id: "700000000000000001" });
    // The rest from the cursor, the referenced row kept; then the cursor wraps.
    await sql(w.h.store, "DELETE FROM media_orphans");
    expect(await claim(w, [], 0)).toMatchObject({ collected: 11 });
    await sql(w.h.store, "DELETE FROM media_orphans");
    expect(await claim(w, [], 0)).toMatchObject({ collected: 0 });
    expect((await w.images()).map((row) => row.id)).toEqual([card.image_id]);
  });

  it("pauses while CARD_IMAGE_GC_BACKLOG tombstones are due, and resumes below it", async () => {
    const w = await cardWorld();
    expect(CARD_IMAGE_GC_BACKLOG).toBe(RECONCILE_BATCH);
    await seedStored(w, 1, 5);
    await sql(
      w.h.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO media_orphans (file_token, media_id, delete_after) SELECT printf('u%042d', i), '100000000000000001', ?2 FROM n`,
      CARD_IMAGE_GC_BACKLOG,
      iso(NOW),
    );
    expect(await claim(w, [], 0)).toMatchObject({ collected: 0, paused: true });
    await sql(w.h.store, "DELETE FROM media_orphans WHERE file_token = (SELECT min(file_token) FROM media_orphans)");
    expect(await claim(w, [], 0)).toMatchObject({ collected: 5, paused: false });
  });

  it(
    "reads at most CARD_IMAGE_GC_WALK stored rows past 100,000 pending ones, and at most the backlog of tombstones, after ANALYZE and growth",
    { timeout: 180_000 },
    async () => {
      const w = await cardWorld();
      await seedStored(w, 1, 2);
      const gc = /card_images_stored_id|media_orphans_due/;
      const { before, after } = await staleStatistics(w.h, {
        capture: async () =>
          (await plannedRun(w.h, gc, claimCardImages, { now: NOW, storeNow: NOW, tokens: [], share: 0 })).plans,
        grow: async () => {
          await sql(
            w.h.store,
            `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
						INSERT INTO card_images (id, source_url, due_at, enqueued_at) SELECT printf('6%017d', i), 'https://cdn.example/p/' || i, ?1, ?1 FROM n`,
            NOW + 1,
          );
          await seedStored(w, 10, 1000);
          // More due tombstones than the backlog: the count stops at it. Then fewer, so the GC walks.
          await sql(
            w.h.store,
            `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
						INSERT INTO media_orphans (file_token, media_id, delete_after) SELECT printf('u%042d', i), '100000000000000001', ?1 FROM n`,
            iso(NOW + 1),
          );
        },
      });
      for (const plans of [before, after]) {
        for (const { query, plan } of plans) {
          expect(
            scansOf(plan, ["card_images", "i", "media_orphans", "status_cards"]),
            `${query}\n${plan.join("\n")}`,
          ).toEqual([]);
        }
      }
      const walk = after.find(({ query }) => query.includes("card_images_stored_id"))!;
      // The walk's rows and one seek of the link index each.
      expect(walk.rows).toBeLessThanOrEqual(2 * CARD_IMAGE_GC_WALK);
      const backlog = after.find(({ query }) => query.includes("media_orphans_due"))!;
      expect(backlog.rows).toBeLessThanOrEqual(CARD_IMAGE_GC_BACKLOG + 1);
      // Past the backlog the GC reads no stored row.
      await sql(w.h.store, "UPDATE media_orphans SET delete_after = ?", iso(NOW));
      const paused = await plannedRun(w.h, gc, claimCardImages, { now: NOW, storeNow: NOW, tokens: [], share: 0 });
      expect(paused.result.paused).toBe(true);
      expect(paused.plans.filter(({ query }) => query.includes("card_images_stored_id"))).toEqual([]);
      expect(paused.plans[0]!.rows).toBeLessThanOrEqual(CARD_IMAGE_GC_BACKLOG + 1);
    },
  );
});

describe("the fence of a claim (admitCardImage, startCardImage, recordCardImage)", () => {
  async function claimed(w: CardWorld) {
    await carded(w);
    const [c] = (await claim(w, [token(1)])).claims;
    return { id: c!.id, claim: c!.claim, token: c!.token };
  }

  it("admits and starts under the fence, charging the month’s card counter within the share", async () => {
    const w = await cardWorld();
    const fence = await claimed(w);
    expect(await w.op(admitCardImage, fence)).toEqual({ held: true });
    expect(await w.op(startCardImage, { ...fence, share: 1, now: NOW })).toEqual({ status: "ok" });
    expect(await w.op(startCardImage, { ...fence, share: 1, now: NOW })).toEqual({ status: "budget" });
    const [counter] = await sql<{ value: string }>(
      w.h.store,
      "SELECT value FROM kopje_state WHERE name GLOB 'images_card_transforms:*'",
    );
    expect(counter?.value).toBe("1");
    // The upload counter is never charged.
    expect(await sql(w.h.store, "SELECT name FROM kopje_state WHERE name GLOB 'images_transforms:*'")).toEqual([]);
  });

  it("is lost without its tombstone, with another media_id, another claim or a stored row", async () => {
    const w = await cardWorld();
    const fence = await claimed(w);
    for (const lost of [
      { ...fence, claim: fence.claim + 1 },
      { ...fence, token: token(2) },
      { ...fence, id: "100000000000000001" },
    ]) {
      expect(await w.op(admitCardImage, lost)).toEqual({ held: false });
      expect(await w.op(startCardImage, { ...lost, share: 9, now: NOW })).toEqual({ status: "lost" });
      expect(await w.op(recordCardImage, { ...lost, outcome: { kind: "none" }, now: NOW })).toEqual({ held: false });
    }
    await sql(
      w.h.store,
      "UPDATE media_orphans SET media_id = ? WHERE file_token = ?",
      "100000000000000001",
      fence.token,
    );
    expect(await w.op(admitCardImage, fence)).toEqual({ held: false });
  });

  it("releases an unstarted claim due at once, its attempt given back and its rank kept", async () => {
    const w = await cardWorld();
    const fence = await claimed(w);
    const [before] = await w.images();
    expect(await w.op(recordCardImage, { ...fence, outcome: { kind: "released" }, now: NOW + 5 })).toEqual({
      held: true,
    });
    expect((await w.images())[0]).toMatchObject({
      due_at: NOW + 5,
      enqueued_at: before!.enqueued_at,
      attempts: 0,
      claim: 1,
    });
    w.clock.t = NOW + 5;
    expect((await claim(w, [token(2)])).claims.map((c) => c.id)).toEqual([fence.id]);
  });

  it("derives CARD_IMAGE_BACKOFF_STEPS: the longest refund wait with its hold stays under CARD_IMAGE_EXPIRE_MS", () => {
    const longest = (steps: number) => CARD_IMAGE_HOLD_MS + CARD_IMAGE_HOLD_MS * 2 ** steps;
    expect(longest(CARD_IMAGE_BACKOFF_STEPS)).toBeLessThan(CARD_IMAGE_EXPIRE_MS);
    expect(longest(CARD_IMAGE_BACKOFF_STEPS + 1)).toBeGreaterThanOrEqual(CARD_IMAGE_EXPIRE_MS);
    // The claims of a row whose every claim is started and refunded at once, one round a hold from its enqueue at 0:
    // each refund due cardImageBackoffMs past its hold end, cut to two holds before the day ends (never before the
    // record); a claim is possible through the day's exact end (the walk takes enqueued_at >= now - the day).
    const starts: number[] = [];
    for (let t = 0, due = 0, n = 0; t <= CARD_IMAGE_EXPIRE_MS; t += CARD_IMAGE_HOLD_MS) {
      if (due <= t) {
        n++;
        starts.push(t);
        due = Math.min(
          t + CARD_IMAGE_HOLD_MS + cardImageBackoffMs(n),
          Math.max(t, CARD_IMAGE_EXPIRE_MS - 2 * CARD_IMAGE_HOLD_MS),
        );
      }
    }
    // 11 claims within 24 hours (the last two holds of the day take one a round) and a 12th at its exact end.
    expect(starts.filter((t) => t < CARD_IMAGE_EXPIRE_MS)).toHaveLength(11);
    expect(starts.at(-1)).toBe(CARD_IMAGE_EXPIRE_MS);
    expect(starts).toHaveLength(12);
  });

  it("waits a refunded claim CARD_IMAGE_HOLD_MS × 2^min(claim − 1, CARD_IMAGE_BACKOFF_STEPS) past its hold end", async () => {
    const w = await cardWorld();
    await carded(w);
    for (let n = 1; n <= CARD_IMAGE_BACKOFF_STEPS + 2; n++) {
      const [c] = (await claim(w, [token(n)])).claims;
      expect(c?.claim).toBe(n);
      await w.op(recordCardImage, { ...c!, outcome: { kind: "unattempted" }, now: w.clock.t });
      const wait = CARD_IMAGE_HOLD_MS * 2 ** Math.min(n - 1, CARD_IMAGE_BACKOFF_STEPS);
      expect(cardImageBackoffMs(n)).toBe(wait);
      const [row] = await w.images();
      expect(row!.due_at).toBe(w.clock.t + CARD_IMAGE_HOLD_MS + wait);
      w.clock.t = row!.due_at! - 1;
      expect((await claim(w, [token(100 + n)])).claims).toEqual([]);
      // Joined each time, so the row stays within its day.
      await sql(w.h.store, "UPDATE card_images SET enqueued_at = ?1", row!.due_at);
      w.clock.t = row!.due_at!;
    }
  });

  it("cuts a refund's wait to two holds before the row's day ends, never before the record's own time", async () => {
    const w = await cardWorld();
    const fence = await claimed(w);
    // A day ending three holds and a second after the claim: the wait (one hold past the hold end) is cut to two holds
    // before it.
    const at = (end: number) => sql(w.h.store, "UPDATE card_images SET enqueued_at = ?1", end - CARD_IMAGE_EXPIRE_MS);
    await at(NOW + 3 * CARD_IMAGE_HOLD_MS + 1000);
    await w.op(recordCardImage, { ...fence, outcome: { kind: "unattempted" }, now: NOW + 5 });
    expect((await w.images())[0]).toMatchObject({ due_at: NOW + CARD_IMAGE_HOLD_MS + 1000, attempts: 0 });
    // A day ending within the hold, recorded a second after the claim: due at the record, not at the hold end.
    w.clock.t = NOW + CARD_IMAGE_HOLD_MS + 1000;
    const [again] = (await claim(w, [token(2)])).claims;
    await at(w.clock.t + 60_000);
    await w.op(recordCardImage, { ...again!, outcome: { kind: "unattempted" }, now: w.clock.t + 1000 });
    expect((await w.images())[0]).toMatchObject({ due_at: w.clock.t + 1000, attempts: 0 });
  });

  it("caps an unattempted record's due time at the safe integer", async () => {
    const w = await cardWorld();
    const fence = await claimed(w);
    // Its day ending past the safe integer too, so neither the wait nor the day's end bounds it first.
    await sql(w.h.store, "UPDATE card_images SET due_at = ?1, enqueued_at = ?1", SAFE_INTEGER_MAX - 1);
    expect(await w.op(recordCardImage, { ...fence, outcome: { kind: "unattempted" }, now: NOW + 5 })).toEqual({
      held: true,
    });
    expect((await w.images())[0]).toMatchObject({ due_at: SAFE_INTEGER_MAX, attempts: 0 });
  });

  it("records stored (the token moved, the tombstone deleted), none (the row deleted) and unattempted", async () => {
    const w = await cardWorld();
    const fence = await claimed(w);
    expect(await w.op(recordCardImage, { ...fence, outcome: { kind: "unattempted" }, now: NOW + 5 })).toEqual({
      held: true,
    });
    // The attempt given back; due one hold after the claim's hold end: the ranked walk skips it until then.
    expect((await w.images())[0]).toMatchObject({ due_at: NOW + 2 * CARD_IMAGE_HOLD_MS, attempts: 0, claim: 1 });
    w.clock.t = NOW + 10;
    expect((await claim(w, [token(2)])).claims).toEqual([]);
    w.clock.t = NOW + CARD_IMAGE_HOLD_MS;
    expect((await claim(w, [token(2)])).claims).toEqual([]);
    w.clock.t = NOW + 2 * CARD_IMAGE_HOLD_MS;
    const [again] = (await claim(w, [token(2)])).claims;
    const second = { id: again!.id, claim: again!.claim, token: again!.token };
    const blurhash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
    expect(
      await w.op(recordCardImage, {
        ...second,
        outcome: { kind: "stored", width: 743, height: 309, blurhash },
        now: NOW + 20,
      }),
    ).toEqual({ held: true });
    expect((await w.images())[0]).toMatchObject({
      token: token(2),
      width: 743,
      height: 309,
      blurhash,
      stored_at: NOW + 20,
      due_at: null,
      attempts: 0,
    });
    // The first claim's tombstone stays (its put may still land); the second's went with the store.
    expect((await w.orphans()).map((o) => o.file_token)).toEqual([token(1)]);
    // A late record of the stored claim is refused.
    expect(await w.op(recordCardImage, { ...second, outcome: { kind: "none" }, now: NOW + 30 })).toEqual({
      held: false,
    });
  });

  it("drops a blurhash the stored rule refuses, and records none for a size it refuses, keeping the tombstone", async () => {
    const w = await cardWorld();
    const fence = await claimed(w);
    await w.op(recordCardImage, {
      ...fence,
      outcome: { kind: "stored", width: 4, height: 3, blurhash: "not a hash" },
      now: NOW,
    });
    expect((await w.images())[0]).toMatchObject({ blurhash: null, width: 4, stored_at: NOW });
    const other = await cardWorld();
    const f2 = await claimed(other);
    await other.op(recordCardImage, {
      ...f2,
      outcome: { kind: "stored", width: 0, height: 3, blurhash: null },
      now: NOW,
    });
    expect(await other.images()).toEqual([]);
    expect((await other.orphans()).map((o) => o.file_token)).toEqual([f2.token]);
  });
});

// One media clock (#1828 plan section 3, "PR4-1"): media_orphans is the media sweep's too, so the claim reads its due
// tombstones and writes its own at the Store's time, whatever time the Worker sends.
describe("the claim's tombstones on the Store's clock", () => {
  // CARD_IMAGE_GC_BACKLOG media tombstones due at `at`.
  function seedDue(w: CardWorld, at: number) {
    return sql(
      w.h.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO media_orphans (file_token, media_id, delete_after) SELECT printf('o%042d', i), printf('8%017d', i), ?2 FROM n`,
      CARD_IMAGE_GC_BACKLOG,
      iso(at),
    );
  }

  it("pauses the GC on a backlog due at the Store's time, the Worker 1 ms behind it", async () => {
    const w = await cardWorld();
    const due = NOW + 10_000;
    await seedDue(w, due);
    await seedStored(w, 1, 1);
    const claimed = await atStoreTime(due, () =>
      w.h.store.claimCardImages(BUILD, { now: due - 1, tokens: [], share: 0 }),
    );
    expect(claimed).toMatchObject({ paused: true, collected: 0 });
  });

  it("collects while the backlog is not due at the Store's time, the Worker 1 ms past it", async () => {
    const w = await cardWorld();
    const due = NOW + 10_000;
    await seedDue(w, due);
    await seedStored(w, 1, 1);
    const claimed = await atStoreTime(due - 1, () =>
      w.h.store.claimCardImages(BUILD, { now: due, tokens: [], share: 0 }),
    );
    expect(claimed).toMatchObject({ paused: false, collected: 1 });
    expect((await w.orphans()).find((o) => o.media_id === "700000000000000001")?.delete_after).toBe(iso(due - 1));
  });

  it("stamps a claim's tombstone from the Store's time, the Worker 10 s behind it", async () => {
    const w = await cardWorld();
    const { card } = await carded(w);
    const at = NOW + 20_000;
    const claimed = await atStoreTime(at, () =>
      w.h.store.claimCardImages(BUILD, { now: at - 10_000, tokens: [token(1)], share: 10 }),
    );
    expect(claimed.claims).toHaveLength(1);
    expect(await w.orphans()).toEqual([
      { file_token: token(1), media_id: card.image_id, delete_after: iso(at + CARD_IMAGE_HOLD_MS + ORPHAN_GRACE_MS) },
    ]);
  });
});
