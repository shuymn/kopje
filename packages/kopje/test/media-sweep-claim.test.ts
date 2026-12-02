import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DOOMED_AT, SWEPT_AT } from "../src/domain/media-gc";
import { MAX_ATTEMPTS, publishScheduled as publishOne, recordPublishFailure } from "../src/domain/scheduled-statuses";
import { sweepMedia } from "../src/mastodon/media";
import { restoreMarkerKey } from "../src/platform/media-files";
import type { StoreStub } from "../src/platform/store-client";
import { storeMaintenanceError } from "../src/platform/store-errors";
import { bearer, json, sql } from "./api-helpers";
import { BUILD, deferred, migratedStore } from "./helpers";
import {
  ACTIVE,
  type AvWorld,
  avWorld,
  clock,
  completed,
  held,
  HOUR,
  MINUTE,
  queue,
  reserve,
  SECOND,
  started,
  T0,
  type Up,
  VIDEO,
} from "./media-processing-helpers";
import { imageChild, objects, putObjects, updateThumbnail } from "./media-thumbnail-helpers";
import { ACCESS, copyConfig, dumpViaRpc, importViaRpc, setAccess } from "./ops-helpers";
import { mediaNotFound } from "./status-helpers";

// The sweep's claim (#1843 item 1, MEDIA-2; src/domain/media-gc.ts): a row expiredMedia returns is SWEPT_AT from its
// selection's transaction until its purge, so no reference, completion or start made afterwards, at any Store time,
// reaches an upload whose files the sweep is deleting. Each concurrency case holds the sweep at its R2 delete
// (heldSweep) while the other actor runs, and moves the Store's clock back where the case says.

afterEach(() => {
  vi.useRealTimers();
});

const DAY = 24 * HOUR;
const PRE_EPOCH = "1969-12-31T23:59:59.999Z";
const BUDGETS = { instance: 1_000_000, account: 1_000_000 };

// The media bucket with its deletes held: `deleted` resolves once the sweep's R2 delete is done, and the sweep waits
// there, before its purge, until `release`.
function heldSweep(w: AvWorld, store: StoreStub = w.store) {
  const deleted = deferred();
  const purge = deferred();
  const bucket = new Proxy(env.MEDIA, {
    get(target, property) {
      if (property === "delete") {
        return async (keys: string | string[]) => {
          await target.delete(keys);
          deleted.resolve();
          await purge.promise;
        };
      }
      const value = Reflect.get(target, property) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  const sweep = sweepMedia({ ...env, MEDIA: bucket }, { build: () => BUILD, store: () => store });
  return { sweep, selected: deleted.promise, release: purge.resolve };
}

function sweepNow(w: AvWorld, store: StoreStub = w.store) {
  return sweepMedia(env, { build: () => BUILD, store: () => store });
}

async function gcAt(w: AvWorld, id: string): Promise<string | null | undefined> {
  return (await held(w.store, id)).att?.gc_at;
}

// A completed image of alice's at the Store's time `at`, its files in R2.
async function image(w: AvWorld, at: number): Promise<Up & { gcAt: string }> {
  clock(at);
  const up = await imageChild(w);
  await putObjects(up);
  return { ...up, gcAt: (await gcAt(w, up.id))! };
}

function request(w: AvWorld, path: string, body: Record<string, unknown>, method = "POST") {
  return w.h.request(path, bearer(w.h.users.alice.token, json(body, { method })));
}

async function answer(response: Response): Promise<{ status: number; body: unknown }> {
  return { status: response.status, body: await response.json() };
}

// Every route that references an upload: a post, an edit of `status`, a scheduled post, the avatar, and the link as the
// thumbnail of `parent`, each answer reduced to 200 or "ok" when it took the upload.
type Context = { status: string; parent: Up };
const ROUTES: Record<string, (w: AvWorld, c: Context, up: Up) => Promise<unknown>> = {
  post: async (w, _c, up) => taken(await request(w, "/api/v1/statuses", { status: "x", media_ids: [up.id] })),
  edit: async (w, c, up) =>
    taken(await request(w, `/api/v1/statuses/${c.status}`, { status: "edited", media_ids: [up.id] }, "PUT")),
  scheduled: async (w, _c, up) =>
    taken(
      await request(w, "/api/v1/statuses", {
        status: "later",
        media_ids: [up.id],
        scheduled_at: new Date(Date.now() + 2 * DAY).toISOString(),
      }),
    ),
  profile: async (w, _c, up) => {
    const updated = await w.store.updateCredentials(BUILD, {
      credential: { ...w.alice, scope: "write" },
      changes: {},
      images: { avatar: up.id },
      present: { origin: "https://kopje.test" },
      now: Date.now(),
    });
    return (updated as { value: { status: string } }).value.status;
  },
  link: async (w, c, up) => (await updateThumbnail(w, c.parent, up)).status,
};

async function taken(response: Response): Promise<unknown> {
  const answered = await answer(response);
  return answered.status === 200 ? 200 : answered;
}

// The media every status and scheduled status names, and whether each one's files are all in R2.
async function referenced(w: AvWorld): Promise<{ id: string; files: boolean }[]> {
  const rows = await sql<{ id: string; file_token: string }>(
    w.store,
    "SELECT id, file_token FROM media_attachments WHERE status_id IS NOT NULL OR scheduled_status_id IS NOT NULL ORDER BY id",
  );
  const out = [];
  for (const row of rows) {
    const found = await objects({ id: row.id, token: row.file_token });
    out.push({ id: row.id, files: found.original && found.full && found.small });
  }
  return out;
}

// A video of alice's that the thumbnail links attach to, kept live past every case's sweep (a test write: its own
// gc_at would fall due with the rest).
async function linkParent(w: AvWorld): Promise<Up> {
  const parent = await completed(w);
  await sql(
    w.store,
    "UPDATE media_attachments SET gc_at = ? WHERE id = ?",
    new Date(T0 + 10 * DAY).toISOString(),
    parent.id,
  );
  return parent;
}

describe("the sweep's claim: every reference to a selected upload is refused (T1, T1-profile, T15b)", () => {
  // `due`: A falls due at G and the references run at G - 1 ms, a Store clock gone back across the R2 delete; on main
  // they take A, and the purge then skips the attached row. `pre-epoch` and `doomed` (as an import may carry them) are
  // past at any time.
  it.each(["due", "pre-epoch", "doomed"] as const)("%s", async (shape) => {
    const w = await avWorld();
    const parent = await linkParent(w);
    clock(T0 + 10 * SECOND);
    const status = (await (await request(w, "/api/v1/statuses", { status: "to edit" })).json<{ id: string }>()).id;
    const a = await image(w, T0 + 20 * SECOND);
    // The controls, one per route, completed 2 ms after A: not due when A is.
    const controls = [];
    for (let i = 0; i < 5; i++) {
      controls.push(await image(w, T0 + 20 * SECOND + 2));
    }
    if (shape === "pre-epoch") {
      await sql(w.store, "UPDATE media_attachments SET gc_at = ? WHERE id = ?", PRE_EPOCH, a.id);
    } else if (shape === "doomed") {
      expect(await w.store.deleteMedia(BUILD, { credential: w.alice, id: a.id })).toEqual({
        status: "ok",
        value: "deleted",
      });
    }
    const G = Date.parse(a.gcAt);
    clock(G);
    const { sweep, selected, release } = heldSweep(w);
    try {
      await selected;
      expect(await gcAt(w, a.id)).toBe(shape === "doomed" ? DOOMED_AT : SWEPT_AT);
      clock(G - 1);
      const context = { status, parent };
      const refused: Record<string, unknown> = {};
      const controlled: Record<string, unknown> = {};
      for (const [i, [name, route]] of Object.entries(ROUTES).entries()) {
        refused[name] = await route(w, context, a);
        // The guarded branch ran: the same route takes an upload that is not selected.
        controlled[name] = await route(w, context, controls[i]!);
      }
      expect(refused).toEqual({
        post: mediaNotFound(a.id),
        edit: mediaNotFound(a.id),
        scheduled: mediaNotFound(a.id),
        profile: "upload_gone",
        link: "gone",
      });
      expect(controlled).toEqual({ post: 200, edit: 200, scheduled: 200, profile: "ok", link: "ok" });
      clock(G);
    } finally {
      release();
    }
    expect(await sweep).toBe(1);
    expect((await held(w.store, a.id)).att).toBeNull();
    expect(await objects(a)).toEqual({ original: false, full: false, small: false });
    expect(await sql(w.store, "SELECT 1 FROM media_orphans WHERE media_id = ?", a.id)).toEqual([]);
    expect((await referenced(w)).every((row) => row.files)).toBe(true);
    expect((await referenced(w)).map((row) => row.id)).not.toContain(a.id);
  });
});

describe("what the claim leaves to the AV operations (T2, T4)", () => {
  it("a doomed unfinished AV upload and a completed image due together: D and S at the selection, S11 not found, both purged", async () => {
    const w = await avWorld();
    const av = await started(w);
    clock(T0 + 4 * SECOND);
    expect(await w.store.deleteAvUpload(BUILD, { credential: w.alice, id: av.id })).toEqual({
      status: "ok",
      value: "deleted",
    });
    const a = await image(w, T0 + 5 * SECOND);
    clock(Date.parse(a.gcAt));
    const { sweep, selected, release } = heldSweep(w);
    try {
      await selected;
      expect([await gcAt(w, av.id), await gcAt(w, a.id)]).toEqual([DOOMED_AT, SWEPT_AT]);
      expect(await w.store.deleteAvUpload(BUILD, { credential: w.alice, id: av.id })).toEqual({
        status: "ok",
        value: "not_found",
      });
    } finally {
      release();
    }
    expect(await sweep).toBe(2);
    expect(await sql(w.store, "SELECT media_id FROM media_orphans")).toEqual([{ media_id: av.id }]);
  });

  // X is claimed, Y not; the Store's clock then reads before both deadline_at (it went back). Under a clock that never
  // goes back K4 has ended X before any of these reads it.
  it("refuses S5 and S6 for a claimed running upload under a clock gone back, and grants them for one not claimed", async () => {
    const w = await avWorld();
    const x = await started(w);
    const y = await started(w);
    await sql(
      w.store,
      "UPDATE media_attachments SET gc_at = ? WHERE id = ?",
      new Date(T0 + 2 * HOUR).toISOString(),
      y.id,
    );
    clock(T0 + HOUR);
    expect((await w.store.expiredMedia(BUILD, { limit: 100 })).map((m) => m.id)).toEqual([x.id]);
    expect(await gcAt(w, x.id)).toBe(SWEPT_AT);
    clock(T0 + 4 * SECOND);
    const s5 = (up: typeof x) => w.store.confirmAvWrite(BUILD, { id: up.id, startId: up.startId, write: "original" });
    const s6 = (up: typeof x) =>
      w.store.completeAvUpload(BUILD, { id: up.id, token: up.token, startId: up.startId, facts: VIDEO });
    expect([await s5(x), await s6(x)]).toEqual([{ status: "refused" }, { status: "refused" }]);
    expect(await answer(await request(w, "/api/v1/statuses", { status: "x", media_ids: [x.id] }))).toMatchObject({
      status: 422,
    });
    expect((await held(w.store, x.id)).row?.state).toBe("running");
    expect([await s5(y), await s6(y)]).toEqual([{ status: "grant", ms: 2 * SECOND }, { status: "done" }]);
  });
});

describe("completion and the image path's start of a selected reservation (T3)", () => {
  it("refuses them under a clock gone back, and purges both reservations with their tombstones", async () => {
    const w = await avWorld();
    await setAccess(w.store, { admin_email: "alice@example.com" });
    const authority = { ...ACCESS, email: "alice@example.com" };
    const reserveImage = async (at: number) => {
      clock(at);
      const token = `img${crypto.randomUUID().replaceAll("-", "")}${"x".repeat(8)}`;
      const reserved = await w.store.reserveMedia(BUILD, {
        credential: w.alice,
        token,
        monthlyTransforms: BUDGETS,
        now: at,
      });
      if (reserved.status !== "ok" || reserved.value.status !== "ok") {
        throw new Error("not reserved");
      }
      return { id: reserved.value.id, token };
    };
    const reserveEmoji = async (at: number, shortcode: string) => {
      clock(at);
      const token = `emo${crypto.randomUUID().replaceAll("-", "")}${"x".repeat(8)}`;
      const reserved = await w.store.reserveEmoji(BUILD, {
        authority,
        token,
        shortcode,
        replace: false,
        limit: 5000,
        now: at,
      });
      if (!reserved.ok) {
        throw new Error(reserved.code);
      }
      return { id: reserved.id, token };
    };
    const S = T0 + 10 * SECOND;
    const r = await reserveImage(S);
    const e = await reserveEmoji(S, "claimed");
    const r2 = await reserveImage(S + 2);
    const e2 = await reserveEmoji(S + 2, "control");
    clock(S + SECOND);
    for (const up of [r, r2]) {
      expect(
        await w.store.startTransforms(BUILD, { credential: w.alice, id: up.id, monthlyTransforms: BUDGETS, now: S }),
      ).toEqual({
        status: "ok",
        value: { status: "ok" },
      });
    }
    clock(S + HOUR);
    const { sweep, selected, release } = heldSweep(w);
    const charges = async () =>
      sql(w.store, "SELECT name, value FROM kopje_state WHERE name LIKE 'images_%' ORDER BY name");
    try {
      await selected;
      expect([await gcAt(w, r.id), await gcAt(w, e.id), await gcAt(w, r2.id)]).toEqual([
        SWEPT_AT,
        SWEPT_AT,
        new Date(S + 2 + HOUR).toISOString(),
      ]);
      clock(S + MINUTE);
      const before = await charges();
      const completion = (up: Up) => ({
        credential: w.alice,
        id: up.id,
        contentType: "image/webp",
        original: { width: 10, height: 10 },
        small: { width: 10, height: 10 },
        animated: false,
        blurhash: null,
        description: "",
        focus: undefined,
      });
      const emoji = (up: Up, shortcode: string) =>
        w.store.completeEmoji(BUILD, {
          authority,
          id: up.id,
          token: up.token,
          shortcode,
          category: null,
          visibleInPicker: true,
          replace: false,
          contentType: "image/png",
          original: { width: 16, height: 16 },
          small: { width: 16, height: 16 },
        });
      // An image reservation selected before its start: a fresh one of alice's, its start refused.
      expect(await w.store.completeMedia(BUILD, completion(r))).toEqual({ status: "ok", value: null });
      expect(await emoji(e, "claimed")).toMatchObject({ ok: false, code: "upload-expired" });
      expect(await sql(w.store, "SELECT id FROM custom_emojis")).toEqual([]);
      expect(await charges()).toEqual(before);
      // The controls.
      expect(await w.store.completeMedia(BUILD, completion(r2))).toMatchObject({ value: { id: r2.id } });
      expect(await emoji(e2, "control")).toMatchObject({ ok: true });
      clock(S + HOUR);
    } finally {
      release();
    }
    expect(await sweep).toBe(2);
    expect(
      (await sql<{ media_id: string }>(w.store, "SELECT media_id FROM media_orphans ORDER BY media_id")).map(
        (row) => row.media_id,
      ),
    ).toEqual([r.id, e.id].toSorted());
  });

  it("refuses the image path's start of a selected candidate, charging nothing", async () => {
    const w = await avWorld();
    const up = await reserve(w, T0);
    const control = await reserve(w, T0 + 2);
    clock(T0 + HOUR);
    expect((await w.store.expiredMedia(BUILD, { limit: 100 })).map((m) => m.id)).toEqual([up.id]);
    clock(T0 + MINUTE);
    const start = (id: string) =>
      w.store.startTransforms(BUILD, { credential: w.alice, id, monthlyTransforms: BUDGETS, now: T0 + MINUTE });
    expect(await start(up.id)).toEqual({ status: "ok", value: { status: "expired" } });
    expect(await sql(w.store, "SELECT name FROM kopje_state WHERE name LIKE 'images_%'")).toEqual([]);
    expect(await start(control.id)).toEqual({ status: "ok", value: { status: "ok" } });
  });
});

// The store stub with `name` failing once, as `fail` throws.
function failingOnce(store: StoreStub, name: string, fail: () => never): StoreStub {
  return wrapping(store, name, (call, n) => (n === 1 ? fail() : call()));
}

// The store stub with each call of `name` passed to `wrap` (its call and its count).
function wrapping(store: StoreStub, name: string, wrap: (call: () => Promise<unknown>, n: number) => Promise<unknown>) {
  const stub = store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  let calls = 0;
  return new Proxy(store, {
    get(_target, key: string) {
      return (...args: unknown[]) => (key === name ? wrap(() => stub[key]!(...args), ++calls) : stub[key]!(...args));
    },
  });
}

describe("a failed sweep keeps its claim, and a later one finishes it (T5)", () => {
  it("the purge refused once: the post is refused at an earlier time, and the next sweep there purges", async () => {
    const w = await avWorld();
    const a = await image(w, T0);
    const G = Date.parse(a.gcAt);
    const stub = failingOnce(w.store, "purgeMedia", () => {
      throw storeMaintenanceError("transient");
    });
    clock(G);
    expect(await sweepNow(w, stub)).toBe(0);
    expect(await gcAt(w, a.id)).toBe(SWEPT_AT);
    clock(G - 1);
    expect(await answer(await request(w, "/api/v1/statuses", { status: "x", media_ids: [a.id] }))).toEqual(
      mediaNotFound(a.id),
    );
    expect(await sweepNow(w, stub)).toBe(1);
    expect((await held(w.store, a.id)).att).toBeNull();
  });

  it("the R2 delete failed after the original: no purge, the post refused, and the next sweep deletes again", async () => {
    const w = await avWorld();
    const a = await image(w, T0);
    const G = Date.parse(a.gcAt);
    const purges = vi.fn();
    const store = wrapping(w.store, "purgeMedia", (call) => {
      purges();
      return call();
    });
    let failed = false;
    const bucket = new Proxy(env.MEDIA, {
      get(target, property) {
        if (property === "delete" && !failed) {
          return async (keys: string[]) => {
            failed = true;
            await target.delete(keys.filter((key) => key.startsWith("originals/")));
            throw new Error("R2 delete failed");
          };
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    clock(G);
    await expect(sweepMedia({ ...env, MEDIA: bucket }, { build: () => BUILD, store: () => store })).rejects.toThrow(
      "R2 delete failed",
    );
    expect(purges).not.toHaveBeenCalled();
    expect(await objects(a)).toEqual({ original: false, full: true, small: true });
    clock(G - 1);
    expect(await answer(await request(w, "/api/v1/statuses", { status: "x", media_ids: [a.id] }))).toEqual(
      mediaNotFound(a.id),
    );
    expect(await sweepNow(w)).toBe(1);
    expect(await objects(a)).toEqual({ original: false, full: false, small: false });
  });
});

// T8 (P6): S5 and S6's refusal of a claimed row changes no answer under a Store clock that never goes back: each RPC
// run in two fresh worlds at the same later time, X claimed at its gc_at, Y not, with the same answers and state but
// SWEPT_AT against Y's gc_at.
describe("S5 and S6 under a monotonic clock (T8)", () => {
  type Built = Up & { startId: string };
  const STATES: Record<string, (w: AvWorld) => Promise<Built>> = {
    "v1 pending": async (w) => {
      const up = await reserve(w, T0);
      clock(T0 + SECOND);
      const taken = await w.store.takeAvSlot(BUILD, {
        id: up.id,
        token: up.token,
        kind: "video",
        v1Left: 120 * SECOND,
        activation: ACTIVE,
      });
      if (taken.status !== "taken") {
        throw new Error(taken.status);
      }
      clock(T0 + 2 * SECOND);
      await queue(w, up, taken.stagedAt);
      return { ...up, startId: "none" };
    },
    "v2 running": (w) => started(w),
    "v2 running, restored": async (w) => {
      const up = await started(w);
      await env.MEDIA.put(restoreMarkerKey(w.store.id.toString()), JSON.stringify({ at: T0 + 10 * SECOND }));
      return up;
    },
    "AV completed": (w) => completed(w),
  };
  const OPS: Record<string, (w: AvWorld, b: Built) => Promise<unknown>> = {
    S5: (w, b) => w.store.confirmAvWrite(BUILD, { id: b.id, startId: b.startId, write: "full" }),
    S6: (w, b) => w.store.completeAvUpload(BUILD, { id: b.id, token: b.token, startId: b.startId, facts: VIDEO }),
    S10: async (w, b) => (await w.store.v1Final(BUILD, { id: b.id, token: b.token })).status,
    S11: (w, b) => w.store.deleteAvUpload(BUILD, { credential: w.alice, id: b.id }),
  };
  const cases = Object.keys(STATES).flatMap((state) => Object.keys(OPS).map((op) => [state, op] as const));

  it.each(cases)("%s, %s", async (state, op) => {
    const run = async (claimed: boolean) => {
      const w = await avWorld();
      try {
        const built = await STATES[state]!(w);
        const due = Date.parse((await gcAt(w, built.id))!);
        const t = due + MINUTE;
        if (claimed) {
          clock(due);
          expect((await w.store.expiredMedia(BUILD, { limit: 100 })).map((m) => m.id)).toEqual([built.id]);
          expect(await gcAt(w, built.id)).toBe(SWEPT_AT);
        }
        clock(t);
        const answered = await OPS[op]!(w, built);
        const { att, row, slot } = await held(w.store, built.id);
        // The record without its per-world identities (the file token in the URL, the teardown_id).
        const record = att && { processed: att.processed, url: att.url !== "", type: att.type, gc_at: att.gc_at };
        return {
          answered,
          state: { att: record, row: row && { state: row.state, failure: row.failure }, slot: slot?.phase },
        };
      } finally {
        await env.MEDIA.delete(restoreMarkerKey(w.store.id.toString()));
      }
    };
    const x = await run(true);
    const y = await run(false);
    expect(x.answered).toEqual(y.answered);
    const xs =
      x.state.att?.gc_at === SWEPT_AT && y.state.att?.gc_at !== DOOMED_AT
        ? { ...x.state, att: { ...x.state.att, gc_at: y.state.att?.gc_at } }
        : x.state;
    expect(xs).toEqual(y.state);
  });
});

// T16: an imported scheduled-held upload (status_id NULL, scheduled_status_id P) with a past, a doomed or a pre-epoch
// gc_at is selected; each route that detaches it then keeps its sentinel, and a later post is refused. B, held by
// another scheduled status with gc_at NULL, is never selected.
describe("an imported scheduled-held upload the sweep selects (T16)", () => {
  const SHAPES: Record<string, string | null> = { past: null, doomed: DOOMED_AT, "pre-epoch": PRE_EPOCH };
  const ROUTES = ["DELETE", "publication", "last attempt"] as const;
  const cases = Object.keys(SHAPES).flatMap((shape) => ROUTES.map((route) => [shape, route] as const));

  it.each(cases)("%s, %s", async (shape, route) => {
    const w = await avWorld();
    const a = await image(w, T0);
    const b = await image(w, T0 + 2);
    const G = Date.parse(a.gcAt);
    const P = "600000000000000001";
    const Q = "600000000000000002";
    const params = (text: string, media: string) =>
      JSON.stringify({
        text,
        spoiler_text: "",
        sensitive: null,
        language: null,
        visibility: null,
        in_reply_to_id: null,
        media_ids: [media],
      });
    for (const [id, media, at] of [
      [P, a.id, G - MINUTE],
      [Q, b.id, G + 10 * DAY],
    ] as const) {
      await sql(
        w.store,
        "INSERT INTO scheduled_statuses (id, account_id, scheduled_at, params) VALUES (?, ?, ?, ?)",
        id,
        w.h.users.alice.id,
        new Date(at).toISOString(),
        params("held", media),
      );
    }
    await sql(
      w.store,
      "UPDATE media_attachments SET scheduled_status_id = ?, gc_at = ? WHERE id = ?",
      P,
      SHAPES[shape] ?? a.gcAt,
      a.id,
    );
    await sql(w.store, "UPDATE media_attachments SET scheduled_status_id = ?, gc_at = NULL WHERE id = ?", Q, b.id);
    if (route === "last attempt") {
      await sql(
        w.store,
        "UPDATE scheduled_statuses SET attempts = ?, next_attempt_at = ? WHERE id = ?",
        MAX_ATTEMPTS - 1,
        new Date(G - MINUTE).toISOString(),
        P,
      );
    }
    clock(G);
    const { sweep, selected, release } = heldSweep(w);
    try {
      await selected;
      const claim = shape === "doomed" ? DOOMED_AT : SWEPT_AT;
      expect(await gcAt(w, a.id)).toBe(claim);
      expect(await gcAt(w, b.id)).toBeNull();
      if (route === "DELETE") {
        expect(
          (await w.h.request(`/api/v1/scheduled_statuses/${P}`, bearer(w.h.users.alice.token, { method: "DELETE" })))
            .status,
        ).toBe(200);
      } else if (route === "publication") {
        expect(
          await runInDurableObject(w.store, (_instance, state) =>
            publishOne.run(state.storage.sql, { id: P, now: G, storeNow: G, objectId: crypto.randomUUID() }),
          ),
        ).toEqual({ status: "dropped", reason: "invalid" });
      } else {
        expect(
          await runInDurableObject(w.store, (_instance, state) =>
            recordPublishFailure.run(state.storage.sql, { id: P, now: G, storeNow: G }),
          ),
        ).toEqual({ status: "dropped" });
      }
      expect(await sql(w.store, "SELECT id FROM scheduled_statuses ORDER BY id")).toEqual([{ id: Q }]);
      expect(await sql(w.store, "SELECT scheduled_status_id, gc_at FROM media_attachments WHERE id = ?", a.id)).toEqual(
        [{ scheduled_status_id: null, gc_at: claim }],
      );
      clock(G + 1);
      expect(await answer(await request(w, "/api/v1/statuses", { status: "x", media_ids: [a.id] }))).toEqual(
        mediaNotFound(a.id),
      );
      expect(await gcAt(w, a.id)).toBe(claim);
    } finally {
      release();
    }
    expect(await sweep).toBe(1);
    expect((await held(w.store, a.id)).att).toBeNull();
    expect(await objects(a)).toEqual({ original: false, full: false, small: false });
    expect(await objects(b)).toEqual({ original: true, full: true, small: true });
  });
});

// T18 (amendment B1): a scheduled-held AV candidate, as an import accepts it, driven to v1 pending by the real S1 and
// S3, selected, doomed by S10 past its deadline, then unscheduled: it stays DOOMED_AT and cannot be attached.
describe("claim, doom, then the scheduled post removed (T18)", () => {
  it("keeps the doom through the detach, and purges it with a tombstone", async () => {
    const w = await avWorld();
    const up = await reserve(w, T0);
    const P = "600000000000000003";
    await sql(
      w.store,
      "INSERT INTO scheduled_statuses (id, account_id, scheduled_at, params) VALUES (?, ?, ?, json_object('text', 'held', 'spoiler_text', '', 'sensitive', NULL, 'language', NULL, 'visibility', NULL, 'in_reply_to_id', NULL, 'media_ids', NULL))",
      P,
      w.h.users.alice.id,
      new Date(T0 + 10 * DAY).toISOString(),
    );
    await sql(w.store, "UPDATE media_attachments SET scheduled_status_id = ? WHERE id = ?", P, up.id);
    clock(T0 + SECOND);
    const taken = await w.store.takeAvSlot(BUILD, {
      id: up.id,
      token: up.token,
      kind: "video",
      v1Left: 120 * SECOND,
      activation: ACTIVE,
    });
    expect(taken.status).toBe("taken");
    clock(T0 + 2 * SECOND);
    expect(await queue(w, up, (taken as { stagedAt: number }).stagedAt)).toMatchObject({ status: "queued" });
    expect((await held(w.store, up.id)).row?.state).toBe("pending");
    clock(T0 + HOUR);
    const { sweep, selected, release } = heldSweep(w);
    try {
      await selected;
      expect(await gcAt(w, up.id)).toBe(SWEPT_AT);
      expect(await w.store.v1Final(BUILD, { id: up.id, token: up.token })).toEqual({ status: 503 });
      expect(await held(w.store, up.id)).toMatchObject({ row: null, att: { gc_at: DOOMED_AT } });
      expect(
        (await w.h.request(`/api/v1/scheduled_statuses/${P}`, bearer(w.h.users.alice.token, { method: "DELETE" })))
          .status,
      ).toBe(200);
      expect(
        await sql(w.store, "SELECT scheduled_status_id, gc_at FROM media_attachments WHERE id = ?", up.id),
      ).toEqual([{ scheduled_status_id: null, gc_at: DOOMED_AT }]);
      expect(await answer(await request(w, "/api/v1/statuses", { status: "x", media_ids: [up.id] }))).toEqual(
        mediaNotFound(up.id),
      );
    } finally {
      release();
    }
    expect(await sweep).toBe(1);
    expect((await held(w.store, up.id)).att).toBeNull();
    expect(await sql(w.store, "SELECT media_id FROM media_orphans")).toEqual([{ media_id: up.id }]);
  });
});

// T7: a claimed row and a doomed one survive a dump and an import with their sentinels.
describe("the sentinels in a dump (T7)", () => {
  it("round-trip exactly", async () => {
    const w = await avWorld();
    await setAccess(w.store);
    const a = await image(w, T0);
    const d = await image(w, T0 + 1);
    expect(await w.store.deleteMedia(BUILD, { credential: w.alice, id: d.id })).toEqual({
      status: "ok",
      value: "deleted",
    });
    clock(Date.parse(a.gcAt));
    expect((await w.store.expiredMedia(BUILD, { limit: 100 })).map((m) => m.id)).toEqual([d.id, a.id]);
    const { text } = await dumpViaRpc(w.store);
    const target = await migratedStore();
    await copyConfig(w.store, target);
    await setAccess(target);
    expect((await importViaRpc(target, text)).report).toMatchObject({ ok: true, problems: [] });
    expect(
      await sql(target, "SELECT id, gc_at FROM media_attachments WHERE id IN (?, ?) ORDER BY gc_at", a.id, d.id),
    ).toEqual([
      { id: d.id, gc_at: DOOMED_AT },
      { id: a.id, gc_at: SWEPT_AT },
    ]);
  });
});
