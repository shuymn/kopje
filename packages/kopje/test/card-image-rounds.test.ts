import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import {
  CARD_IMAGE_BACKOFF_STEPS,
  CARD_IMAGE_EXPIRE_MS,
  CARD_IMAGE_HOLD_MS,
  CARD_IMAGE_ROUND_CLAIMS,
  cardImageBackoffMs,
  claimCardImages,
} from "../src/domain/card-images";
import { ORPHAN_GRACE_MS, RECONCILE_BATCH } from "../src/domain/media";
import {
  CARD_IMAGE_CLAIM_MS,
  CARD_IMAGE_FETCHES_MS,
  CARD_IMAGE_IMAGES_CALLS,
  CARD_IMAGE_OWN_STORE_CALLS,
  CARD_IMAGE_PUTS,
  CARD_IMAGE_ROUND_MS,
  CARD_IMAGE_STORE_CALLS,
  CARD_IMAGE_SUBREQUESTS,
  outstandingCardImageCalls,
} from "../src/federation/card-images";
import { reconcileMedia } from "../src/mastodon/media";
import { DeadlinePassed } from "../src/platform/deadline";
import { type CodecInput, imagesCodec } from "../src/platform/images";
import type { StoreStub } from "../src/platform/store-client";
import { storeMaintenanceError } from "../src/platform/store-errors";
import { CARD_IMAGE_BODY_LIMIT } from "../src/platform/stored-bounds";
import { bearer, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { cardWorld, type CardWorld, pageWith } from "./card-image-helpers";
import { BUILD, deferred } from "./helpers";
import { localRgba } from "./images-binding";
import { atStoreTime, r2Keys } from "./media-helpers";
import { encodeWebp } from "./webp-fixtures";

// The cron's card image round (federation/card-images.ts) over the Store's claim, admissions and record
// (domain/card-images.ts), the sink's image mode and the local Images binding.

const SHARE = { IMAGES_CARD_MONTHLY_TRANSFORMS: "1000" };
const IMAGE = "https://cdn.example/a.webp";
const SITE = "https://site.example/a";
const iso = (ms: number) => new Date(ms).toISOString();

const webp = (bytes: Uint8Array) => () => new Response(bytes, { headers: { "content-type": "image/webp" } });
// The URL of a stored card image as presented: the instance's served file of its token.
const STORED_IMAGE = /^https:\/\/kopje\.test\/media\/[A-Za-z0-9_-]+\/full\.webp$/;
// The 5-minute cron's tick.
const TICK = 300_000;

// A status of alice's linking `page`, whose card names `image` (routed to a WebP), attached through a card round.
async function postWithImage(w: CardWorld, page: string, image: string) {
  w.addRoutes({ [page]: pageWith(image), [image]: webp(await encodeWebp(64, 48)) });
  const id = await w.postLink(page);
  await w.cardRound();
  return id;
}

// The image status `id`'s card presents (GET /api/v1/statuses/:id, which must answer 200).
async function presentedImage(w: CardWorld, id: string) {
  const response = await w.h.request(`/api/v1/statuses/${id}`, bearer(w.alice.token));
  expect(response.status).toBe(200);
  return (await response.json<{ card?: { image?: string | null } | null }>()).card?.image;
}

// `n` statuses whose cards name images i.webp (attached through a card round), each image routed to a WebP.
async function withImages(w: CardWorld, n = 1, size: [number, number] = [64, 48]) {
  const body = await encodeWebp(...size);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const image = n === 1 ? IMAGE : `https://cdn.example/${i}.webp`;
    w.addRoutes({ [`${SITE}${i}`]: pageWith(image, `Alt ${i}`), [image]: webp(body) });
    ids.push(await w.postLink(`${SITE}${i}`));
  }
  await w.cardRound();
  w.requests.length = 0;
  return ids;
}

// A Store stub whose `method` calls are replaced by `replace` (the call's index among them, from 0).
function wrapped(
  store: StoreStub,
  method: string,
  replace: (n: number, real: () => Promise<unknown>, input: unknown) => Promise<unknown>,
): StoreStub {
  let n = 0;
  return new Proxy(store, {
    get: (target, key) => {
      const real = Reflect.get(target, key) as unknown;
      if (key !== method || typeof real !== "function") {
        return real;
      }
      const stub = target as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      return (...args: unknown[]) => replace(n++, () => stub[method]!(...args), args[1]);
    },
  });
}

// A codec over the local binding with its RGBA stand-in (localRgba) whose binding calls can be held, recording them:
// info() (the preflight and the WebP output's), the WebP output() ('encode') and the RGBA output() ('rgba'), which
// `rgba` answers in place of the stand-in when given.
function steeredCodec(
  steer: {
    holdEncode?: Promise<void> | undefined;
    holdInfo?: Promise<void> | undefined;
    holdRgba?: Promise<void> | undefined;
    rgba?: () => Promise<unknown>;
    input?: CodecInput;
  } = {},
) {
  const calls: string[] = [];
  const local = localRgba().binding;
  const binding = {
    info: async (stream: ReadableStream<Uint8Array>) => {
      calls.push("info");
      await steer.holdInfo;
      return local.info(stream);
    },
    input: (stream: ReadableStream<Uint8Array>) => {
      let real = local.input(stream);
      const transformer = {
        transform: (options: ImageTransform) => {
          real = real.transform(options);
          return transformer;
        },
        output: async (options: ImageOutputOptions) => {
          const rgba = options.format === "rgba";
          calls.push(rgba ? "rgba" : "encode");
          await (rgba ? steer.holdRgba : steer.holdEncode);
          return rgba && steer.rgba !== undefined ? steer.rgba() : real.output(options);
        },
      };
      return transformer;
    },
  } as unknown as ImagesBinding;
  return { codec: imagesCodec(binding, { input: steer.input ?? "stream" }), calls };
}

// A Store stub that moves the clock to 20 ms before the first claim's deadline once the `nth` `method` call returns,
// so the guard of the call after it gives up (in 20 ms) while that call is held.
function nearDeadline(w: CardWorld, method: string, nth = 0): StoreStub {
  return wrapped(w.h.store, method, async (n, real) => {
    const result = await real();
    if (n === nth) {
      w.clock.t = NOW + CARD_IMAGE_CLAIM_MS - 20;
    }
    return result;
  });
}

// The put of `url`'s image given up (DeadlinePassed) while shouldStop(), every other request and put as usual.
function stopPutFor(w: CardWorld, url: string, shouldStop: () => boolean) {
  let last = "";
  return {
    loader: {
      checkHost: () => Promise.resolve(),
      fetch(input: RequestInfo | URL, init?: RequestInit) {
        last = new Request(input, init).url;
        return w.fetch(input, init);
      },
    },
    bucket: () =>
      ({
        async put(key: string, bytes: Uint8Array, options: R2PutOptions) {
          if (last === url && shouldStop()) {
            throw new DeadlinePassed();
          }
          return env.MEDIA.put(key, bytes, options);
        },
      }) as unknown as R2Bucket,
  };
}

describe("the card image round", () => {
  it("fetches, re-encodes once and stores an image, its tombstone deleted", async () => {
    const w = await cardWorld(SHARE);
    const [id] = await withImages(w, 1, [1200, 500]);
    const headers: Headers[] = [];
    const fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      headers.push(new Request(input, init).headers);
      return w.fetch(input, init);
    };
    const result = await w.imageRound({ loader: { fetch, checkHost: () => Promise.resolve() } });
    expect(result).toEqual({ claimed: 1, stored: 1, none: 0, unattempted: 0, released: 0, lost: 0, stopped: false });
    expect(w.requests).toEqual([`GET ${IMAGE}`]);
    expect([...(headers[0] ?? [])]).toEqual([
      ["user-agent", expect.stringMatching(/^Kopje\/\S+ \(\+https:\/\/kopje\.test\/\) Bot$/)],
    ]);
    const [row] = await w.images();
    expect(row).toMatchObject({ source_url: IMAGE, due_at: null, attempts: 0, stored_at: NOW, height: 310 });
    expect(row!.width).toBeLessThanOrEqual(743);
    expect(row!.blurhash).toHaveLength(36);
    expect(await w.orphans()).toEqual([]);
    const object = await env.MEDIA.get(`files/${row!.token}/full`);
    expect(object?.httpMetadata?.contentType).toBe("image/webp");
    expect(new Uint8Array(await object!.arrayBuffer()).subarray(8, 12)).toEqual(new TextEncoder().encode("WEBP"));
    expect((await w.card(id!))!.image_id).toBe(row!.id);
    // The card counter is charged once before each output; the uploads' counter never.
    expect(await sql(w.h.store, "SELECT name, value FROM kopje_state WHERE name GLOB 'images_*'")).toEqual([
      { name: `images_card_transforms:${iso(NOW).slice(0, 7)}`, value: "2" },
    ]);
    await env.MEDIA.delete(`files/${row!.token}/full`);
  });

  it("charges each output to the month of its own start, read after the awaits before it", async () => {
    const w = await cardWorld(SHARE);
    // The round starts just before a UTC month ends, and the month turns between the two outputs, within the claim.
    const turn = Date.UTC(2026, 10, 1);
    expect(turn).toBeGreaterThan(NOW);
    w.clock.t = turn - 60_000;
    await withImages(w);
    w.clock.t = turn - 1_000;
    const store = wrapped(w.h.store, "startCardImage", async (n, real) => {
      const result = await real();
      if (n === 0) {
        w.clock.t = turn + 1_000;
      }
      return result;
    });
    expect(await w.imageRound({ store: () => store })).toMatchObject({ claimed: 1, stored: 1, stopped: false });
    expect(
      await sql(w.h.store, "SELECT name, value FROM kopje_state WHERE name GLOB 'images_*' ORDER BY name"),
    ).toEqual([
      { name: "images_card_transforms:2026-10", value: "1" },
      { name: "images_card_transforms:2026-11", value: "1" },
    ]);
    const [row] = await w.images();
    expect(row!.blurhash).toHaveLength(36);
    await env.MEDIA.delete(`files/${row!.token}/full`);
  });

  it("stores an image without a blurhash, and stops the round, when the share runs out between its outputs", async () => {
    const w = await cardWorld({ IMAGES_CARD_MONTHLY_TRANSFORMS: "1" });
    await withImages(w, 3);
    const steered = steeredCodec();
    expect(await w.imageRound({ images: () => steered.codec })).toEqual({
      claimed: 1,
      stored: 1,
      none: 0,
      unattempted: 0,
      released: 0,
      lost: 0,
      stopped: true,
    });
    expect(steered.calls).toEqual(["info", "encode", "info"]);
    const rows = await w.images();
    const stored = rows.filter((row) => row.stored_at !== null);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ blurhash: null, height: 48, width: 64 });
    expect(await sql(w.h.store, "SELECT value FROM kopje_state WHERE name GLOB 'images_card_transforms:*'")).toEqual([
      { value: "1" },
    ]);
    await env.MEDIA.delete(`files/${stored[0]!.token}/full`);
  });

  it("keeps processed.stop through a refused admission #3 and a failed put", async () => {
    for (const failing of ["admission", "put"] as const) {
      const w = await cardWorld({ IMAGES_CARD_MONTHLY_TRANSFORMS: "1" });
      await withImages(w);
      const store =
        failing === "admission"
          ? wrapped(w.h.store, "admitCardImage", (n, real) => (n === 1 ? Promise.resolve({ held: false }) : real()))
          : w.h.store;
      const puts: string[] = [];
      const bucket = {
        put: (key: string) => (puts.push(key), Promise.reject(new Error("put failed"))),
      } as unknown as R2Bucket;
      const steered = steeredCodec();
      const result = await w.imageRound({ images: () => steered.codec, store: () => store, bucket: () => bucket });
      // One claim only: the round's own queue never stops it, so `stopped` is the claim's.
      expect(result, failing).toMatchObject({ claimed: 1, unattempted: 1, stored: 0, stopped: true });
      expect(steered.calls).toEqual(["info", "encode", "info"]);
      expect(puts).toHaveLength(failing === "put" ? 1 : 0);
    }
  });

  it("stores the image without a blurhash over the local binding, which refuses the RGBA output (9520)", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w);
    expect(await w.imageRound({ images: () => imagesCodec(env.IMAGES) })).toMatchObject({ stored: 1, stopped: false });
    const [row] = await w.images();
    expect(row).toMatchObject({ width: 64, height: 48, blurhash: null });
    expect(await sql(w.h.store, "SELECT value FROM kopje_state WHERE name GLOB 'images_card_transforms:*'")).toEqual([
      { value: "2" },
    ]);
    await env.MEDIA.delete(`files/${row!.token}/full`);
  });

  it("at a share of 0 makes no Images call and no fetch, while expiry and the GC still run", async () => {
    const w = await cardWorld();
    await withImages(w);
    await sql(
      w.h.store,
      `INSERT INTO card_images (id, source_url, enqueued_at, token, width, height, stored_at)
			VALUES ('700000000000000001', 'https://cdn.example/old.webp', 1, ?, 1, 1, 1)`,
      `t${"0".repeat(42)}`,
    );
    const steered = steeredCodec();
    const claims = vi.fn();
    const store = wrapped(w.h.store, "claimCardImages", (_n, real, input) => {
      claims(input);
      return real();
    });
    expect(await w.imageRound({ images: () => steered.codec, store: () => store })).toMatchObject({ claimed: 0 });
    expect(claims).toHaveBeenCalledWith(expect.objectContaining({ tokens: [], share: 0 }));
    expect(steered.calls).toEqual([]);
    expect(w.requests).toEqual([]);
    expect((await w.images()).map((row) => row.id)).not.toContain("700000000000000001");
    expect((await w.orphans()).map((o) => o.media_id)).toEqual(["700000000000000001"]);
  });

  it("refuses a source the sink refuses, a failed GET, a body past the limit and a non-image", async () => {
    const w = await cardWorld(SHARE);
    const sources = [
      "https://cdn.example:8443/a.webp",
      "https://cdn.example/missing.webp",
      "https://cdn.example/large.webp",
      "https://cdn.example/page.webp",
    ];
    const exact = new Uint8Array(CARD_IMAGE_BODY_LIMIT);
    exact.set(await encodeWebp(4, 4));
    for (const [i, source] of sources.entries()) {
      w.addRoutes({ [`${SITE}${i}`]: pageWith(source) });
      await w.postLink(`${SITE}${i}`);
    }
    w.addRoutes({
      "https://cdn.example/large.webp": webp(exact),
      "https://cdn.example/page.webp": () =>
        new Response("<html></html>", { headers: { "content-type": "image/webp" } }),
    });
    await w.cardRound();
    w.requests.length = 0;
    const steered = steeredCodec();
    const first = await w.imageRound({ images: () => steered.codec });
    const second = await w.imageRound({ images: () => steered.codec });
    expect(first.none + second.none).toBe(4);
    // The port was refused before any network step; no Images call was made for any.
    // The card round claims the newest links first, so the images queue in that order; only the set matters here.
    expect(w.requests.toSorted()).toEqual(
      sources
        .slice(1)
        .map((s) => `GET ${s}`)
        .toSorted(),
    );
    expect(steered.calls).toEqual([]);
    expect(await w.images()).toEqual([]);
    // CARD_IMAGE_BODY_LIMIT is exclusive, as Mastodon's less_than.
    expect(exact.byteLength).toBe(8_388_608);
  });

  it("a policy RPC failure leaves the claim unattempted, its attempt given back", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w);
    const store = wrapped(w.h.store, "webHopRefused", () => Promise.reject(new Error("policy unreadable")));
    expect(await w.imageRound({ store: () => store })).toMatchObject({ claimed: 1, unattempted: 1 });
    expect(w.requests).toEqual([]);
    // Due again a hold after the claim's hold end, not at once.
    expect((await w.images())[0]).toMatchObject({ due_at: NOW + 2 * CARD_IMAGE_HOLD_MS, attempts: 0, claim: 1 });
  });

  it("9422 leaves the claim unattempted and releases the rest of the round, from info() and from encode", async () => {
    for (const failing of ["info", "encode"] as const) {
      const w = await cardWorld(SHARE);
      await withImages(w, 3);
      const quota = () => Promise.reject(Object.assign(new Error("quota"), { code: 9422 }));
      const binding = {
        info: (stream: ReadableStream<Uint8Array>) => (failing === "info" ? quota() : env.IMAGES.info(stream)),
        input: (stream: ReadableStream<Uint8Array>) => {
          if (failing === "info") {
            return env.IMAGES.input(stream);
          }
          const transformer = { transform: () => transformer, output: quota };
          return transformer;
        },
      } as unknown as ImagesBinding;
      const result = await w.imageRound({ images: () => imagesCodec(binding) });
      expect(result, failing).toMatchObject({ claimed: 3, unattempted: 1, released: 2, stopped: true });
      expect(w.requests).toHaveLength(1);
      expect((await w.images()).every((row) => row.attempts === 0 && row.stored_at === null)).toBe(true);
    }
  });

  it("fetches a newly queued image first under a backlog, and its card presents it", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w, CARD_IMAGE_ROUND_CLAIMS + 1);
    w.clock.t += 1000;
    const fresh = "https://cdn.example/new.webp";
    const id = await postWithImage(w, `${SITE}new`, fresh);
    w.requests.length = 0;
    await w.imageRound();
    // The backlog's rows share one rank (by id, test/card-images.test.ts); only the first request matters.
    expect(w.requests[0]).toBe(`GET ${fresh}`);
    expect(await presentedImage(w, id)).toMatch(STORED_IMAGE);
    for (const row of (await w.images()).filter((row) => row.stored_at !== null)) {
      await env.MEDIA.delete(`files/${row.token}/full`);
    }
  });

  it("gives the next round to a fresh image despite three refunds before their GET", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w, 3);
    let fresh = "";
    // The fresh image is recorded while the first round's claims run, after they were taken.
    const claimed = wrapped(w.h.store, "claimCardImages", async (n, real) => {
      const result = await real();
      if (n === 0) {
        w.clock.t = NOW + 50;
        fresh = await postWithImage(w, "https://site.example/new", "https://good.example/image.webp");
        w.clock.t = NOW + 100;
      }
      return result;
    });
    // The backlog's host policy cannot be read: each of its claims is refunded before its GET.
    const store = wrapped(claimed, "webHopRefused", (_n, real, input) =>
      (input as { host: string }).host === "cdn.example" ? Promise.reject(new Error("policy unavailable")) : real(),
    );
    expect(await w.imageRound({ store: () => store })).toMatchObject({ claimed: 3, unattempted: 3 });
    w.clock.t = NOW + TICK + 1_000;
    expect(await w.imageRound({ store: () => store })).toMatchObject({ stored: 1 });
    expect(await presentedImage(w, fresh)).toMatch(STORED_IMAGE);
    for (const row of (await w.images()).filter((row) => row.stored_at !== null)) {
      await env.MEDIA.delete(`files/${row.token}/full`);
    }
  });

  it("keeps an already-due image claimable across a concurrent card record", async () => {
    const w = await cardWorld(SHARE);
    const [original] = await withImages(w);
    // A millisecond from its day.
    await sql(w.h.store, "UPDATE card_images SET enqueued_at = ?1, due_at = ?1", NOW - CARD_IMAGE_EXPIRE_MS + 1);
    // A card naming the image is recorded at NOW + 1 while the claim, whose now is NOW, is on its way.
    const store = wrapped(w.h.store, "claimCardImages", async (n, real) => {
      if (n === 0) {
        w.clock.t = NOW + 1;
        await postWithImage(w, "https://site.example/second", IMAGE);
      }
      return real();
    });
    // Stored in that round: the record moved only the rank, so the due row stayed due.
    expect(await w.imageRound({ store: () => store })).toMatchObject({ stored: 1 });
    expect(await presentedImage(w, original!)).toMatch(STORED_IMAGE);
    const [row] = await w.images();
    await env.MEDIA.delete(`files/${row!.token}/full`);
  });

  it.each([
    ["before the hold end", NOW + TICK],
    ["seconds after the hold end", NOW + 20 + CARD_IMAGE_HOLD_MS + 3_000],
  ])(
    "fetches a fresh image despite three re-shares before their first claim and their refunds, next round %s",
    async (_when, next) => {
      const w = await cardWorld(SHARE);
      await withImages(w, 3);
      w.clock.t = NOW + 10;
      const fresh = await postWithImage(w, `${SITE}new`, "https://good.example/new.webp");
      // The three re-shared before any claim: the card round's donor copies join their images.
      w.clock.t = NOW + 20;
      for (let i = 0; i < 3; i++) {
        await w.postLink(`${SITE}${i}`);
      }
      await w.cardRound();
      // Each of the three is refunded before its GET, every round.
      const store = wrapped(w.h.store, "webHopRefused", (_n, real, input) =>
        (input as { host: string }).host === "cdn.example" ? Promise.reject(new Error("policy unavailable")) : real(),
      );
      expect(await w.imageRound({ store: () => store })).toMatchObject({ claimed: 3, unattempted: 3 });
      // The refunded three skip the next round whatever its jitter below one hold.
      w.clock.t = next;
      expect(await w.imageRound({ store: () => store })).toMatchObject({ claimed: 1, stored: 1 });
      expect(await presentedImage(w, fresh)).toMatch(STORED_IMAGE);
      for (const row of (await w.images()).filter((row) => row.stored_at !== null)) {
        await env.MEDIA.delete(`files/${row.token}/full`);
      }
    },
  );

  it("stores a recovered image a fresh card joins just before its day ends", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w);
    await sql(w.h.store, "UPDATE card_images SET enqueued_at = ?1, due_at = ?1", NOW - CARD_IMAGE_EXPIRE_MS + 2_000);
    // One refund (its claim tried once), then its source recovers.
    w.clock.t = NOW - 1_000;
    const refuse = wrapped(w.h.store, "webHopRefused", () => Promise.reject(new Error("one refund before recovery")));
    expect(await w.imageRound({ store: () => refuse })).toMatchObject({ unattempted: 1 });
    // Three healthy images queued, then a fresh card names the tried one.
    w.clock.t = NOW - 100;
    for (let i = 0; i < 3; i++) {
      await postWithImage(w, `${SITE}other${i}`, `https://good.example/${i}.webp`);
    }
    w.clock.t = NOW - 1;
    const copy = await postWithImage(w, `${SITE}copy`, IMAGE);
    w.clock.t = NOW;
    await w.imageRound();
    w.clock.t = NOW + TICK;
    await w.imageRound();
    // The refunded row is due a hold after its claim's hold end.
    w.clock.t = NOW + 2 * TICK;
    await w.imageRound();
    expect(await presentedImage(w, copy)).toMatch(STORED_IMAGE);
    for (const row of (await w.images()).filter((row) => row.stored_at !== null)) {
      await env.MEDIA.delete(`files/${row.token}/full`);
    }
  });

  it("gives an older healthy image a slot despite two cohorts of newer refunds, within the rounds the backoff allows", async () => {
    // The model, from the constants: 2 × CARD_IMAGE_ROUND_CLAIMS newer rows refunded at every claim, claimed newest
    // first, each due its hold and CARD_IMAGE_HOLD_MS × 2^min(claim − 1, CARD_IMAGE_BACKOFF_STEPS) after its claim;
    // the healthy row is claimed in the first round with a slot left (the 5th, with rounds one hold apart).
    const failing = Array.from({ length: 2 * CARD_IMAGE_ROUND_CLAIMS }, () => ({ due: 0, claim: 0 }));
    let bound = 0;
    for (let k = 1; bound === 0 && k <= 64; k++) {
      const t = k * TICK;
      let slots = CARD_IMAGE_ROUND_CLAIMS;
      for (const row of failing.filter((r) => r.due <= t).slice(0, slots)) {
        slots--;
        row.claim++;
        row.due = t + CARD_IMAGE_HOLD_MS + CARD_IMAGE_HOLD_MS * 2 ** Math.min(row.claim - 1, CARD_IMAGE_BACKOFF_STEPS);
      }
      bound = slots > 0 ? k : 0;
    }
    expect(bound).toBe(5);
    const w = await cardWorld(SHARE);
    await withImages(w, 2 * CARD_IMAGE_ROUND_CLAIMS);
    w.clock.t = NOW + 10;
    const healthy = await postWithImage(w, `${SITE}healthy`, "https://good.example/h.webp");
    w.clock.t = NOW + 20;
    for (let i = 0; i < 2 * CARD_IMAGE_ROUND_CLAIMS; i++) {
      await w.postLink(`${SITE}${i}`);
    }
    await w.cardRound();
    const store = wrapped(w.h.store, "webHopRefused", (_n, real, input) =>
      (input as { host: string }).host === "cdn.example" ? Promise.reject(new Error("policy unavailable")) : real(),
    );
    for (let k = 1; k <= bound; k++) {
      w.clock.t = NOW + 20 + (k - 1) * TICK;
      const round = await w.imageRound({ store: () => store });
      expect(round.stored, `round ${k}`).toBe(k === bound ? 1 : 0);
    }
    expect(await presentedImage(w, healthy)).toMatch(STORED_IMAGE);
    for (const row of (await w.images()).filter((row) => row.stored_at !== null)) {
      await env.MEDIA.delete(`files/${row.token}/full`);
    }
  });

  it("lets an unstarted healthy image run in the next round despite a newer image whose put stops every round", async () => {
    const w = await cardWorld(SHARE);
    const healthy = await postWithImage(w, `${SITE}healthy`, "https://good.example/h.webp");
    w.clock.t = NOW + 1;
    await postWithImage(w, `${SITE}stall`, IMAGE);
    const deps = stopPutFor(w, IMAGE, () => true);
    w.clock.t = NOW + 1;
    expect(await w.imageRound(deps)).toMatchObject({ claimed: 2, unattempted: 1, released: 1, stopped: true });
    w.clock.t = NOW + 1 + TICK;
    expect(await w.imageRound(deps)).toMatchObject({ stored: 1 });
    expect(await presentedImage(w, healthy)).toMatch(STORED_IMAGE);
    for (const row of (await w.images()).filter((row) => row.stored_at !== null)) {
      await env.MEDIA.delete(`files/${row.token}/full`);
    }
  });

  it("stores an unstarted image on the last tick of its day after one stopped round", async () => {
    const w = await cardWorld(SHARE);
    await postWithImage(w, `${SITE}stall`, IMAGE);
    const healthy = await postWithImage(w, `${SITE}healthy`, "https://good.example/h.webp");
    // The healthy image's day ends a minute after the next tick.
    const age = NOW - CARD_IMAGE_EXPIRE_MS + TICK + 60_000;
    await sql(w.h.store, "UPDATE card_images SET due_at = ?1, enqueued_at = ?1", age);
    await sql(w.h.store, "UPDATE card_images SET due_at = ?2, enqueued_at = ?2 WHERE source_url = ?1", IMAGE, age - 1);
    w.clock.t = NOW - 1;
    await postWithImage(w, `${SITE}stall-copy`, IMAGE);
    const deps = stopPutFor(w, IMAGE, () => w.clock.t === NOW);
    w.clock.t = NOW;
    expect(await w.imageRound(deps)).toMatchObject({ claimed: 2, released: 1, stopped: true });
    w.clock.t = NOW + TICK;
    await w.imageRound(deps);
    expect(await presentedImage(w, healthy)).toMatch(STORED_IMAGE);
    for (const row of (await w.images()).filter((row) => row.stored_at !== null)) {
      await env.MEDIA.delete(`files/${row.token}/full`);
    }
  });

  it("retries an image refunded once on the last tick of its day, with no backlog", async () => {
    const w = await cardWorld(SHARE);
    const [healthy] = await withImages(w);
    // Its day ends a minute after the next tick: the refund's wait is cut to its hold end.
    await sql(
      w.h.store,
      "UPDATE card_images SET due_at = ?1, enqueued_at = ?1",
      NOW - CARD_IMAGE_EXPIRE_MS + TICK + 60_000,
    );
    const refuse = wrapped(w.h.store, "webHopRefused", () => Promise.reject(new Error("one transient policy failure")));
    expect(await w.imageRound({ store: () => refuse })).toMatchObject({ claimed: 1, unattempted: 1 });
    w.clock.t = NOW + TICK;
    expect(await w.imageRound()).toMatchObject({ stored: 1 });
    expect(await presentedImage(w, healthy!)).toMatch(STORED_IMAGE);
    for (const row of (await w.images()).filter((row) => row.stored_at !== null)) {
      await env.MEDIA.delete(`files/${row.token}/full`);
    }
  });

  it("retries an image refunded once after a first tick a second late, on the next tick before its day ends", async () => {
    const w = await cardWorld(SHARE);
    const [healthy] = await withImages(w);
    await sql(
      w.h.store,
      "UPDATE card_images SET due_at = ?1, enqueued_at = ?1",
      NOW - CARD_IMAGE_EXPIRE_MS + TICK + 60_000,
    );
    const refuse = wrapped(w.h.store, "webHopRefused", () => Promise.reject(new Error("one transient policy failure")));
    w.clock.t = NOW + 1_000;
    expect(await w.imageRound({ store: () => refuse })).toMatchObject({ unattempted: 1 });
    w.clock.t = NOW + TICK;
    expect(await w.imageRound()).toMatchObject({ stored: 1 });
    expect(await presentedImage(w, healthy!)).toMatch(STORED_IMAGE);
    for (const row of (await w.images()).filter((row) => row.stored_at !== null)) {
      await env.MEDIA.delete(`files/${row.token}/full`);
    }
  });

  it("stores older healthy images despite a newer malformed pending row", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w, CARD_IMAGE_ROUND_CLAIMS + 1);
    // The rows share one rank, so the highest id comes first: it is past a bound no other term reads.
    const rows = await w.images();
    const [trigger] = await sql<{ sql: string }>(
      w.h.store,
      "SELECT sql FROM sqlite_master WHERE name = 'card_images_bounds_update'",
    );
    await sql(w.h.store, "DROP TRIGGER card_images_bounds_update");
    try {
      await sql(w.h.store, "UPDATE card_images SET width = 0 WHERE id = ?", rows.at(-1)!.id);
    } finally {
      await sql(w.h.store, trigger!.sql);
    }
    expect(await w.imageRound()).toMatchObject({ claimed: CARD_IMAGE_ROUND_CLAIMS, stored: CARD_IMAGE_ROUND_CLAIMS });
    const left = await w.images();
    expect(left.map((row) => row.id)).not.toContain(rows.at(-1)!.id);
    for (const row of left) {
      await env.MEDIA.delete(`files/${row.token}/full`);
    }
  });

  it("9422 from the RGBA output keeps the image without a blurhash and releases the rest of the round", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w, 3);
    const steered = steeredCodec({ rgba: () => Promise.reject(Object.assign(new Error("quota"), { code: 9422 })) });
    expect(await w.imageRound({ images: () => steered.codec })).toEqual({
      claimed: 3,
      stored: 1,
      none: 0,
      unattempted: 0,
      released: 2,
      lost: 0,
      stopped: true,
    });
    expect(w.requests).toHaveLength(1);
    expect(steered.calls).toEqual(["info", "encode", "info", "rgba"]);
    const stored = (await w.images()).filter((row) => row.stored_at !== null);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ blurhash: null, width: 64, height: 48 });
    await env.MEDIA.delete(`files/${stored[0]!.token}/full`);
  });
});

describe("a claim stopped by what is not the image's", () => {
  it.each(["R2", "import-in-progress"])("stores after two %s refusals", async (failure) => {
    const w = await cardWorld(SHARE);
    const [original] = await withImages(w);
    let puts = 0;
    const bucket = {
      put: (key: string, bytes: Uint8Array, options: R2PutOptions) =>
        failure === "R2" && ++puts <= 2
          ? Promise.reject(new Error("temporary R2 failure"))
          : env.MEDIA.put(key, bytes, options),
    } as unknown as R2Bucket;
    // Admission #3 is each claim's second admission.
    const store = wrapped(w.h.store, "admitCardImage", (n, real) =>
      failure === "import-in-progress" && (n === 1 || n === 3)
        ? Promise.reject(storeMaintenanceError("import-in-progress"))
        : real(),
    );
    // Each refund skips the round at its hold end.
    for (let k = 0; k < 2; k++) {
      w.clock.t = NOW + 2 * TICK * k;
      expect(await w.imageRound({ store: () => store, bucket: () => bucket }), failure).toMatchObject({
        claimed: 1,
        unattempted: 1,
      });
      expect((await w.images())[0], failure).toMatchObject({ attempts: 0, stored_at: null });
    }
    const copy = await w.postLink(`${SITE}0`);
    await w.cardRound();
    // The second refund waits two holds past its hold end.
    w.clock.t = NOW + 2 * TICK + CARD_IMAGE_HOLD_MS + cardImageBackoffMs(2);
    expect(await w.imageRound({ store: () => store, bucket: () => bucket })).toMatchObject({ stored: 1 });
    for (const id of [original!, copy]) {
      expect(await presentedImage(w, id), failure).toMatch(STORED_IMAGE);
    }
    const [row] = await w.images();
    await env.MEDIA.delete(`files/${row!.token}/full`);
  });
});

describe("a call given up keeps its slot", () => {
  it.each(["stream", "blob"] satisfies CodecInput[])(
    "on the %s path: no later claim and no claim of the next round starts until it settles",
    async (input) => {
      const w = await cardWorld(SHARE);
      await withImages(w, 3);
      const hold = deferred();
      const steered = steeredCodec({ holdEncode: hold.promise, input });
      const near = nearDeadline(w, "startCardImage");
      try {
        const first = await w.imageRound({ images: () => steered.codec, store: () => near });
        expect(first).toMatchObject({ claimed: 3, unattempted: 1, released: 2, stopped: true });
        expect(steered.calls).toEqual(["info", "encode"]);
        expect(outstandingCardImageCalls()).toBe(1);
        // The transformation stays charged (I10).
        expect(
          await sql(w.h.store, "SELECT value FROM kopje_state WHERE name GLOB 'images_card_transforms:*'"),
        ).toEqual([{ value: "1" }]);
        // The next round claims nothing while the call runs: its claim carries no token, expiry and GC still run.
        const tokens = vi.fn();
        const store = wrapped(w.h.store, "claimCardImages", (_n, real, given) => {
          tokens((given as { tokens: string[] }).tokens);
          return real();
        });
        w.clock.t = NOW + CARD_IMAGE_ROUND_MS * 2;
        expect(await w.imageRound({ images: () => steered.codec, store: () => store })).toMatchObject({
          claimed: 0,
          stopped: true,
        });
        expect(tokens).toHaveBeenCalledWith([]);
        expect(steered.calls).toEqual(["info", "encode"]);
      } finally {
        // A failed assertion must not leave the held call suppressing later claims, in this file or the next.
        hold.resolve();
        await vi.waitFor(() => expect(outstandingCardImageCalls()).toBe(0));
      }
      w.clock.t = NOW + 2 * CARD_IMAGE_HOLD_MS + 1;
      const after = await w.imageRound({ images: () => imagesCodec(env.IMAGES, { input }) });
      expect(after.claimed).toBe(3);
      expect(after.stored).toBe(3);
      for (const row of await w.images()) {
        await env.MEDIA.delete(`files/${row.token}/full`);
      }
    },
  );

  it("cancels an output read given up at the deadline: nothing stays outstanding, the next round claims the released one and the round a hold past the hold end the refunded one", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w, 2);
    const state = { cancelled: false, pulls: 0 };
    const output = () =>
      new ReadableStream<Uint8Array>({
        pull: () => {
          state.pulls++;
          // Stalls: no chunk ever comes.
          return new Promise<void>(() => {});
        },
        cancel: () => {
          state.cancelled = true;
        },
      });
    const binding = {
      info: (stream: ReadableStream<Uint8Array>) => env.IMAGES.info(stream),
      input: () => {
        const transformer = {
          transform: () => transformer,
          output: () => Promise.resolve({ image: output, contentType: () => "image/webp" }),
        };
        return transformer;
      },
    } as unknown as ImagesBinding;
    const near = nearDeadline(w, "startCardImage");
    const first = await w.imageRound({ images: () => imagesCodec(binding), store: () => near });
    expect(first).toMatchObject({ claimed: 2, unattempted: 1, released: 1, stopped: true });
    expect(state.pulls).toBeGreaterThan(0);
    expect(state.cancelled).toBe(true);
    await vi.waitFor(() => expect(outstandingCardImageCalls()).toBe(0));
    // The released one is due at once; the refunded one a hold past its claim's hold end.
    w.clock.t = NOW + TICK;
    expect(await w.imageRound({ images: () => imagesCodec(env.IMAGES) })).toMatchObject({ claimed: 1, stored: 1 });
    w.clock.t = NOW + 2 * CARD_IMAGE_HOLD_MS - 1;
    expect(await w.imageRound({ images: () => imagesCodec(env.IMAGES) })).toMatchObject({ claimed: 0 });
    w.clock.t = NOW + 2 * CARD_IMAGE_HOLD_MS;
    const next = await w.imageRound({ images: () => imagesCodec(env.IMAGES) });
    expect(next).toMatchObject({ claimed: 1, stored: 1, stopped: false });
    for (const row of await w.images()) {
      await env.MEDIA.delete(`files/${row.token}/full`);
    }
  });

  it.each(["stream", "blob"] satisfies CodecInput[])(
    "on the %s path: an RGBA output given up keeps its slot, and both charges stay",
    async (input) => {
      const w = await cardWorld(SHARE);
      await withImages(w, 3);
      const hold = deferred();
      const steered = steeredCodec({ holdRgba: hold.promise, input });
      // The clock is moved near the claim's deadline by the second charge, right before the RGBA output.
      const near = nearDeadline(w, "startCardImage", 1);
      try {
        const first = await w.imageRound({ images: () => steered.codec, store: () => near });
        expect(first).toMatchObject({ claimed: 3, unattempted: 1, released: 2, stopped: true });
        expect(steered.calls).toEqual(["info", "encode", "info", "rgba"]);
        expect(outstandingCardImageCalls()).toBe(1);
        expect(
          await sql(w.h.store, "SELECT value FROM kopje_state WHERE name GLOB 'images_card_transforms:*'"),
        ).toEqual([{ value: "2" }]);
        expect(await w.orphans()).toHaveLength(3);
        expect((await w.images()).every((row) => row.stored_at === null)).toBe(true);
        const tokens = vi.fn();
        const store = wrapped(w.h.store, "claimCardImages", (_n, real, given) => {
          tokens((given as { tokens: string[] }).tokens);
          return real();
        });
        w.clock.t = NOW + CARD_IMAGE_ROUND_MS * 2;
        expect(await w.imageRound({ images: () => steered.codec, store: () => store })).toMatchObject({
          claimed: 0,
          stopped: true,
        });
        expect(tokens).toHaveBeenCalledWith([]);
        expect(steered.calls).toEqual(["info", "encode", "info", "rgba"]);
      } finally {
        // A failed assertion must not leave the held call suppressing later claims.
        hold.resolve();
        await vi.waitFor(() => expect(outstandingCardImageCalls()).toBe(0));
      }
      w.clock.t = NOW + 2 * CARD_IMAGE_HOLD_MS + 1;
      const after = await w.imageRound({ images: () => imagesCodec(localRgba().binding, { input }) });
      expect(after).toMatchObject({ claimed: 3, stored: 3 });
      for (const row of await w.images()) {
        expect(row.blurhash).toHaveLength(36);
        await env.MEDIA.delete(`files/${row.token}/full`);
      }
    },
  );

  it("cancels an RGBA read given up at the deadline: nothing stays outstanding, the next round claims the released one and the round a hold past the hold end the refunded one", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w, 2);
    const state = { cancelled: false, pulls: 0 };
    const stalled = () =>
      new ReadableStream<Uint8Array>({
        pull: () => {
          state.pulls++;
          return new Promise<void>(() => {});
        },
        cancel: () => {
          state.cancelled = true;
        },
      });
    const steered = steeredCodec({
      rgba: () => Promise.resolve({ image: stalled, contentType: () => "application/octet-stream" }),
    });
    const near = nearDeadline(w, "startCardImage", 1);
    try {
      const first = await w.imageRound({ images: () => steered.codec, store: () => near });
      expect(first).toMatchObject({ claimed: 2, unattempted: 1, released: 1, stopped: true });
      expect(steered.calls).toEqual(["info", "encode", "info", "rgba"]);
      expect(state.pulls).toBeGreaterThan(0);
      expect(state.cancelled).toBe(true);
      expect(await sql(w.h.store, "SELECT value FROM kopje_state WHERE name GLOB 'images_card_transforms:*'")).toEqual([
        { value: "2" },
      ]);
    } finally {
      // A failed assertion must not leave the given-up read suppressing later claims.
      await vi.waitFor(() => expect(outstandingCardImageCalls()).toBe(0));
    }
    w.clock.t = NOW + TICK;
    expect(await w.imageRound()).toMatchObject({ claimed: 1, stored: 1 });
    w.clock.t = NOW + 2 * CARD_IMAGE_HOLD_MS - 1;
    expect(await w.imageRound()).toMatchObject({ claimed: 0 });
    w.clock.t = NOW + 2 * CARD_IMAGE_HOLD_MS;
    const next = await w.imageRound();
    expect(next).toMatchObject({ claimed: 1, stored: 1, stopped: false });
    for (const row of await w.images()) {
      await env.MEDIA.delete(`files/${row.token}/full`);
    }
  });

  it("a stalled put is unattempted, its tombstone kept and the round stopped", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w, 2);
    const hold = deferred();
    const bucket = {
      put: async () => {
        await hold.promise;
        return null;
      },
    } as unknown as R2Bucket;
    // The put's deadline is the claim's: the clock is moved near it by admission #3, the second admission.
    const near = nearDeadline(w, "admitCardImage", 1);
    try {
      const result = await w.imageRound({ bucket: () => bucket, store: () => near });
      expect(result).toMatchObject({ claimed: 2, unattempted: 1, released: 1, stopped: true });
      expect(outstandingCardImageCalls()).toBe(1);
      const rows = await w.images();
      expect(rows.every((row) => row.attempts === 0 && row.stored_at === null)).toBe(true);
      // Both claims' tombstones stay: the stalled write may still land.
      expect(await w.orphans()).toHaveLength(2);
    } finally {
      // As above: the stalled put must not outlive the test.
      hold.resolve();
      await vi.waitFor(() => expect(outstandingCardImageCalls()).toBe(0));
    }
  });
});

describe("the admissions", () => {
  it.each([
    ["#1, before the preflight info()", "fetch", []],
    ["#2, before the WebP output", "info", ["info"]],
    // The WebP output's info() is the third Images call (encodeChecked).
    ["#2 again, before the RGBA output", "encode", ["info", "encode", "info"]],
    ["#3, before the put", "rgba", ["info", "encode", "info", "rgba"]],
  ] as [string, "fetch" | "info" | "encode" | "rgba", string[]][])(
    "starts nothing further once the Store enters maintenance at %s",
    async (_name, at, calls) => {
      const w = await cardWorld(SHARE);
      await withImages(w);
      const gate = deferred();
      const hold = at === "fetch" ? undefined : gate.promise;
      const steered = steeredCodec(
        at === "info"
          ? { holdInfo: hold }
          : at === "encode"
            ? { holdEncode: hold }
            : at === "rgba"
              ? { holdRgba: hold }
              : {},
      );
      const reached = deferred();
      const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await w.fetch(input, init);
        if (at === "fetch") {
          await w.h.store.setMaintenance(BUILD, true);
        }
        reached.resolve();
        return response;
      };
      const puts: string[] = [];
      const bucket = { put: (key: string) => (puts.push(key), Promise.resolve(null)) } as unknown as R2Bucket;
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const running = w.imageRound({
        images: () => steered.codec,
        bucket: () => bucket,
        loader: { fetch, checkHost: () => Promise.resolve() },
      });
      await reached.promise;
      if (at !== "fetch") {
        await vi.waitFor(() => expect(steered.calls).toContain(at));
        await w.h.store.setMaintenance(BUILD, true);
        gate.resolve();
      }
      const result = await running;
      error.mockRestore();
      expect(result.stored).toBe(0);
      expect(steered.calls).toEqual(calls);
      expect(puts).toEqual([]);
      await w.h.store.setMaintenance(BUILD, false);
      // The claim stays open (its record was refused too) and is claimed again after its hold.
      expect((await w.images())[0]).toMatchObject({ attempts: 1, stored_at: null });
    },
  );

  it("follows no redirect and starts no request once maintenance is entered during a held DNS check", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w);
    const gate = deferred();
    const reached = deferred();
    const steered = steeredCodec();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const running = w.imageRound({
      images: () => steered.codec,
      loader: {
        fetch: w.fetch,
        checkHost: async () => {
          reached.resolve();
          await gate.promise;
        },
      },
    });
    await reached.promise;
    await w.h.store.setMaintenance(BUILD, true);
    gate.resolve();
    expect(await running).toMatchObject({ claimed: 1, stored: 0 });
    error.mockRestore();
    expect(w.requests).toEqual([]);
    expect(steered.calls).toEqual([]);
    await w.h.store.setMaintenance(BUILD, false);
  });
});

describe("the reconciliation gate", () => {
  it("keeps a held claim’s tombstone and object until delete_after, then both go and a late record is refused", async () => {
    const w = await cardWorld(SHARE);
    await withImages(w);
    const gate = deferred();
    const reached = deferred();
    const store = wrapped(w.h.store, "recordCardImage", async (_n, real) => {
      reached.resolve();
      await gate.promise;
      return real();
    });
    // The claim stamps its tombstone at the Store's time (one media clock), here NOW.
    const { running } = await atStoreTime(NOW, async () => {
      const round = w.imageRound({ store: () => store });
      await reached.promise;
      return { running: round };
    });
    const [tombstone] = await w.orphans();
    const key = `files/${tombstone!.file_token}/full`;
    expect(await r2Keys(key)).toEqual([key]);
    expect(tombstone!.delete_after).toBe(iso(NOW + CARD_IMAGE_HOLD_MS + ORPHAN_GRACE_MS));
    const reconcile = (at: number) =>
      atStoreTime(at, () => reconcileMedia(env, { build: () => BUILD, store: () => w.h.store }));
    // Past the hold, before delete_after: nothing is reconciled.
    for (const at of [NOW + CARD_IMAGE_HOLD_MS + 1, NOW + CARD_IMAGE_HOLD_MS + ORPHAN_GRACE_MS - 1]) {
      expect(await reconcile(at)).toBe(0);
      expect(await r2Keys(key)).toEqual([key]);
      expect(await w.orphans()).toHaveLength(1);
    }
    // Past it: the object and the tombstone go, and the late record finds no fence.
    expect(await reconcile(NOW + CARD_IMAGE_HOLD_MS + ORPHAN_GRACE_MS)).toBe(1);
    expect(await r2Keys(key)).toEqual([]);
    gate.resolve();
    expect(await running).toMatchObject({ stored: 0, lost: 1 });
    expect((await w.images())[0]).toMatchObject({ stored_at: null, token: null });
  });
});

describe("the reconciliation capacity", () => {
  it(
    "pauses the GC at the backlog while upload and claim tombstones drain, then resumes",
    { timeout: 180_000 },
    async () => {
      const w = await cardWorld(SHARE);
      await withImages(w, 3);
      // An image GC backlog of 10,000 unreferenced stored rows, and 250 upload tombstones due at once.
      await sql(
        w.h.store,
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
				INSERT INTO card_images (id, source_url, enqueued_at, token, width, height, stored_at)
				SELECT printf('7%017d', i), 'https://cdn.example/s/' || i, 1, printf('g%042d', i), 1, 1, 1 FROM n`,
      );
      await sql(
        w.h.store,
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
				INSERT INTO media_orphans (file_token, media_id, delete_after)
				SELECT printf('u%042d', i), printf('3%017d', i), ?1 FROM n`,
        iso(NOW),
      );
      const due = async (at: number) =>
        (
          await sql<{ n: number }>(
            w.h.store,
            "SELECT count(*) AS n FROM media_orphans WHERE delete_after <= ?",
            iso(at),
          )
        )[0]!.n;
      const counts = { paused: 0, collectedAfterPause: 0 };
      // Ticks every 5 minutes, then again from the claims' delete_after on.
      const ticks = [
        ...Array.from({ length: 10 }, (_, k) => NOW + k * 300_000),
        ...Array.from({ length: 10 }, (_, k) => NOW + CARD_IMAGE_HOLD_MS + ORPHAN_GRACE_MS + k * 300_000),
      ];
      for (const [k, at] of ticks.entries()) {
        w.clock.t = at;
        const before = await due(at);
        const claimed = await w.op(claimCardImages, {
          now: at,
          storeNow: at,
          tokens: k === 0 ? ["c".repeat(43), "d".repeat(43), "e".repeat(43)] : [],
          share: 1000,
        });
        if (k === 0) {
          expect(claimed.claims).toHaveLength(3);
        }
        if (claimed.paused) {
          counts.paused++;
          expect(before).toBeGreaterThanOrEqual(100);
        } else if (claimed.collected > 0) {
          // The GC adds at most one walk to a backlog below the drain's batch: 163 due at most of its own.
          expect(before).toBeLessThan(100);
          expect(await due(at)).toBeLessThanOrEqual(99 + 64);
          counts.collectedAfterPause += counts.paused > 0 ? 1 : 0;
        }
        await atStoreTime(at, () => reconcileMedia(env, { build: () => BUILD, store: () => w.h.store }));
      }
      expect(counts.paused).toBeGreaterThan(0);
      expect(counts.collectedAfterPause).toBeGreaterThan(0);
      // Every upload and claim tombstone was reconciled.
      expect(
        await sql(
          w.h.store,
          "SELECT file_token FROM media_orphans WHERE file_token GLOB 'u*' OR file_token GLOB '[cde]*'",
        ),
      ).toEqual([]);
      expect(RECONCILE_BATCH).toBe(100);
    },
  );
});

describe("the bounds of a round (RES-6)", () => {
  it("derives its budgets, windows and the daily claims", () => {
    expect({
      subrequests: CARD_IMAGE_SUBREQUESTS,
      policyReads: CARD_IMAGE_STORE_CALLS,
      images: CARD_IMAGE_IMAGES_CALLS,
      puts: CARD_IMAGE_PUTS,
      ownStoreCalls: CARD_IMAGE_OWN_STORE_CALLS,
    }).toEqual({ subrequests: 36, policyReads: 12, images: 12, puts: 3, ownStoreCalls: 16 });
    // 12 requests and 24 DNS lookups; 12 policy reads before the DNS checks and 12 after.
    expect(CARD_IMAGE_ROUND_CLAIMS * CARD_IMAGE_CLAIM_MS).toBeLessThanOrEqual(CARD_IMAGE_FETCHES_MS);
    expect(CARD_IMAGE_HOLD_MS).toBeGreaterThanOrEqual(2 * CARD_IMAGE_ROUND_MS);
    expect(CARD_IMAGE_ROUND_CLAIMS * ((24 * 60) / 5)).toBe(864);
    // The cron subtotal after this round (docs/threat-model.md RES-6): the other rounds' 484 requests, 136 DNS lookups,
    // 136 policy reads and 13 own Store calls, plus this round's.
    expect({
      requests: 484 + CARD_IMAGE_SUBREQUESTS / 3,
      dns: 136 + (2 * CARD_IMAGE_SUBREQUESTS) / 3,
      policy: 136 + 2 * CARD_IMAGE_STORE_CALLS,
      own: 13 + CARD_IMAGE_OWN_STORE_CALLS,
    }).toEqual({ requests: 496, dns: 160, policy: 160, own: 29 });
  });

  it("runs from the cron outside the env maintenance only", async () => {
    const { scheduledCardImages } = await import("../src/jobs/scheduled");
    const w = await cardWorld(SHARE);
    await withImages(w);
    await scheduledCardImages({ ...w.h.env, MAINTENANCE: "on" } as unknown as Env, w.imageDeps());
    expect((await w.images())[0]).toMatchObject({ attempts: 0 });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = wrapped(w.h.store, "claimCardImages", () => Promise.reject(new Error("boom")));
    await scheduledCardImages(
      { ...w.h.env, MAINTENANCE: "off" } as unknown as Env,
      w.imageDeps({ store: () => failing }),
    );
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: "kopje.scheduled.card_images_failed" }));
    error.mockRestore();
  });
});
