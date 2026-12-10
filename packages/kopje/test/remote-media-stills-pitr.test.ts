import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { selectSql } from "../src/db/columns";
import { probeName } from "../src/domain/media-probes";
import {
  LATE_PUT_MS,
  maintainRemoteMedia,
  recordRemoteMediaValidation,
  remoteMediaOrphans,
  REMOTE_SETTLE_MS,
  VALIDATION_FAILURES,
  type ValidationHead,
} from "../src/domain/remote-media";
import { type MediaRow, presentMedia } from "../src/domain/status-presenter";
import { STATUS_MEDIA_COLUMN_MAP } from "../src/domain/status-rows";
import { remoteStillsRound } from "../src/jobs/remote-stills";
import { type RemoteVariant, remoteMediaPath, restoreMarkerKey } from "../src/platform/media-files";
import type { RemoteStillMaker } from "../src/platform/media-transcoder";
import { sql } from "./api-helpers";
import { harness } from "./app-helpers";
import { BUILD } from "./helpers";
import { TestCodec } from "./media-helpers";
import { stillPng } from "./media-job-helpers";
import { type Bookmark, forgetRestore, putTablesBack, snapshotTables } from "./media-processing-helpers";
import { mp4 } from "./remote-media-fixtures";
import { auditBehind, bucketWith, mediaWorld, type MediaWorld } from "./remote-media-helpers";

// PITR validation of remote stills (domain/remote-media.ts validationBatch, recordRemoteMediaValidation): a result
// applies only for the batch of the restore the marker and the walk both name.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 10, 1));
});

afterEach(() => {
  vi.useRealTimers();
});

const CAP = 4 * 1024 * 1024 * 1024;
const VARS = { MEDIA_PROCESSOR: {}, MEDIA_STILL_MONTHLY_JOBS: "5" };
let videos = 0;

function at(w: MediaWorld, ms: number): void {
  w.clock.now = ms;
  vi.setSystemTime(ms);
}

const stills: RemoteStillMaker = {
  remote: async () => ({ ok: true, png: await stillPng(), image: null }),
};

const stillsRound = (w: MediaWorld) =>
  remoteStillsRound({
    build: BUILD,
    store: w.t.store,
    bucket: env.MEDIA,
    stills,
    images: new TestCodec(),
    budget: 5,
    cap: CAP,
    maintenance: () => false,
    now: () => Date.now(),
  });

async function cachedVideo(w: MediaWorld, record = true) {
  await sql(
    w.t.store,
    "INSERT OR REPLACE INTO kopje_state (name, value) VALUES (?, ?)",
    probeName("record", "still@standard-1"),
    JSON.stringify({ version: BUILD, imageTag: null, at: Date.now(), ok: true, imagesVerified: true }),
  );
  const author = await w.remote({ avatar: null });
  const url = `https://files.example/p/${++videos}.mp4`;
  const { media } = await w.attach(author.id, url, { type: "video" });
  const file = mp4({ mdat: 1000 });
  w.serve(url, file, { "content-length": String(file.length) });
  expect(await w.round({}, VARS)).toMatchObject({ stored: 1 });
  const [object] = (await w.objects()).filter((o) => o.kind === "attachment").slice(-1);
  const token = object!.token;
  const [slot] = await sql<{ id: number }>(w.t.store, "SELECT id FROM remote_media WHERE token = ?", token);
  const charge = object!.charge;
  if (!record) {
    return { media, token, slot: String(slot!.id), charge, attempt: null, key: null };
  }
  const made = await stillsRound(w);
  expect(made).toMatchObject({ status: "recorded", token });
  const attempt = (made as { attempt: string }).attempt;
  return { media, token, slot: String(slot!.id), charge, attempt, key: `remote/${token}/s${attempt}` };
}

const stillRow = async (w: MediaWorld, token: string) =>
  (
    await sql<{ state: string; claims: number; due_at: number | null; attempt: string | null; still_charge: number }>(
      w.t.store,
      "SELECT state, claims, due_at, attempt, still_charge FROM remote_media_stills WHERE token = ?",
      token,
    )
  )[0];
const slotStill = async (w: MediaWorld, slot: string) =>
  (
    await sql<{ token: string | null; still_key: string | null; still_ext: string | null }>(
      w.t.store,
      "SELECT token, still_key, still_ext FROM remote_media WHERE id = ?",
      slot,
    )
  )[0];

// The restore puts the tables back (children emptied first, parents filled first) and writes the marker.
const REWOUND = ["remote_media", "remote_media_objects", "remote_media_stills", "remote_media_usage", "kopje_state"];

const bookmark = (w: MediaWorld): Promise<Bookmark> => snapshotTables(w.t.store, REWOUND);

async function restoreTo(w: MediaWorld, taken: Bookmark): Promise<number> {
  await putTablesBack(w.t.store, taken, { deletes: REWOUND.toReversed(), inserts: REWOUND });
  return mark(w);
}

async function mark(w: MediaWorld): Promise<number> {
  const restoredAt = Date.now();
  await env.MEDIA.put(restoreMarkerKey(w.t.store.id.toString()), JSON.stringify({ at: restoredAt }));
  return restoredAt;
}

const unmark = (w: MediaWorld) => forgetRestore(w.t.store);

const served = async (w: MediaWorld, token: string, variant: RemoteVariant, type: string) =>
  (
    await harness(w.t.store, { MAINTENANCE: "readonly", MEDIA: env.MEDIA }).request(
      remoteMediaPath(token, variant, type),
    )
  ).status;

const ORIGIN = "https://kopje.test";
const presented = async (w: MediaWorld, media: string) => {
  const [row] = await sql<MediaRow>(
    w.t.store,
    `SELECT ${selectSql(STATUS_MEDIA_COLUMN_MAP)} FROM media_attachments m WHERE m.id = ?`,
    media,
  );
  return presentMedia({ ...row!, description: row!.description ?? "" }, ORIGIN);
};

async function expectStillReset(w: MediaWorld, v: Awaited<ReturnType<typeof cachedVideo>>, restoredAt: number) {
  const video = `${ORIGIN}/media/r/${v.token}/full.mp4`;
  const restored = `${ORIGIN}/media/r/${v.token}/s${v.attempt}.webp`;
  expect(await presented(w, v.media)).toMatchObject({ url: video, preview_url: restored });
  at(w, restoredAt + REMOTE_SETTLE_MS);
  expect((await w.round({}, VARS)).validated).toBe(1);
  expect(await slotStill(w, v.slot)).toEqual({ token: v.token, still_key: null, still_ext: null });
  expect(await stillRow(w, v.token)).toEqual({
    state: "queued",
    claims: 0,
    due_at: restoredAt + REMOTE_SETTLE_MS,
    attempt: null,
    still_charge: 0,
  });
  expect(await w.objects()).toMatchObject([{ token: v.token, state: "stored", charge: v.charge }]);
  expect(await served(w, v.token, "full", "video/mp4")).toBe(200);
  expect(await presented(w, v.media)).toMatchObject({ url: video, preview_url: `${ORIGIN}/assets/video-poster.png` });
  await w.exact();
  // Claims wait for the walk to end (remote_media_validated_at), which the next maintenance records.
  expect(await stillsRound(w)).toEqual({ status: "unclaimed", claim: { status: "restoring" } });
  expect((await w.round({}, VARS)).validated).toBe(0);
  const again = await stillsRound(w);
  expect(again).toMatchObject({ status: "recorded", token: v.token });
  expect((again as { attempt: string }).attempt).not.toBe(v.attempt);
}

describe("validation of named stills after a restore (P-PITR2, W-S9)", () => {
  it("resets a restored stored still whose key is missing, keeping the video cached and served", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    await env.MEDIA.delete(v.key!);
    const restoredAt = await mark(w);
    try {
      await expectStillReset(w, v, restoredAt);
    } finally {
      await unmark(w);
    }
  });

  it("releases the still's charge through an audit past its token, and clears the slot's still and blurhash", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    expect(await sql(w.t.store, "SELECT still_blurhash FROM remote_media WHERE id = ?", v.slot)).not.toEqual([
      { still_blurhash: null },
    ]);
    const restoredAt = await mark(w);
    try {
      at(w, restoredAt + REMOTE_SETTLE_MS);
      await w.op(maintainRemoteMedia, { now: Date.now(), restoredAt, cap: CAP, retentionDays: 14 });
      await auditBehind(w);
      const answer = await w.op(recordRemoteMediaValidation, {
        restore: restoredAt,
        restoredAt,
        results: [
          {
            token: v.token,
            heads: [
              { variant: "full", head: "present" },
              { variant: `s${v.attempt}`, head: "missing" },
            ],
          },
        ],
        now: Date.now(),
      });
      expect(answer).toEqual({ status: "recorded", reset: 0, stills: 1 });
      expect(
        await sql(w.t.store, "SELECT still_key, still_ext, still_blurhash FROM remote_media WHERE id = ?", v.slot),
      ).toEqual([{ still_key: null, still_ext: null, still_blurhash: null }]);
      await w.exact();
      const done = await w.op(maintainRemoteMedia, { now: Date.now(), restoredAt: null, cap: CAP, retentionDays: 14 });
      expect(done.drift).toBeNull();
    } finally {
      await unmark(w);
    }
  });

  it("resets a still whose heads fail VALIDATION_FAILURES times with `full` present, and keeps `full`", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    const restoredAt = await mark(w);
    const failing = bucketWith({
      head: (key, real) => (key === v.key ? Promise.reject(new Error("head failed")) : real()),
    });
    try {
      at(w, restoredAt + REMOTE_SETTLE_MS);
      for (let n = 1; n < VALIDATION_FAILURES; n++) {
        expect((await w.round({ bucket: () => failing }, VARS)).validated).toBe(0);
        expect(await slotStill(w, v.slot)).toMatchObject({ still_key: `s${v.attempt}` });
      }
      expect((await w.round({ bucket: () => failing }, VARS)).validated).toBe(0);
      expect(await slotStill(w, v.slot)).toEqual({ token: v.token, still_key: null, still_ext: null });
      expect(await stillRow(w, v.token)).toMatchObject({ state: "queued", claims: 0 });
      expect(await env.MEDIA.head(`remote/${v.token}/full`)).not.toBeNull();
      expect(await w.objects()).toMatchObject([{ token: v.token, state: "stored" }]);
      await w.exact();
    } finally {
      await unmark(w);
    }
  });

  it("finishes validation when full HEAD errors interrupt a failing still HEAD", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    const restore = await mark(w);
    const full = `remote/${v.token}/full`;
    let failing = v.key!;
    const bucket = bucketWith({
      head: (key, real) => (key === failing ? Promise.reject(new Error("HEAD failed")) : real()),
    });
    try {
      const start = restore + REMOTE_SETTLE_MS;
      for (let tick = 0; tick < 2 * VALIDATION_FAILURES - 1; tick++) {
        at(w, start + tick * 5 * 60_000);
        failing = tick % 2 === 0 ? v.key! : full;
        await w.round({ bucket: () => bucket }, VARS);
      }
      expect(await slotStill(w, v.slot)).toEqual({ token: v.token, still_key: null, still_ext: null });
      expect(await stillRow(w, v.token)).toMatchObject({ state: "queued", claims: 0 });
      expect((await w.objects()).find((o) => o.token === v.token)?.state).toBe("stored");
    } finally {
      await unmark(w);
    }
  });

  const times = (n: number, path: "still" | "full") => Array.from({ length: n }, () => path);
  const below = VALIDATION_FAILURES - 1;
  it.each([
    [
      "the still's last failure resets the still",
      [...times(below, "still"), ...times(below, "full"), "still"],
      "still",
    ],
    [
      "the object's last failure dooms the video, the still's failures before it spending none of its allowance",
      [...times(below, "still"), ...times(VALIDATION_FAILURES, "full")],
      "object",
    ],
    [
      "a still failure observed `full`: the object's count starts again",
      [...times(below, "full"), "still", "full"],
      "none",
    ],
  ] as const)("%s", async (_name, ticks, decided) => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    const restore = await mark(w);
    const full = `remote/${v.token}/full`;
    let failing = v.key!;
    const bucket = bucketWith({
      head: (key, real) => (key === failing ? Promise.reject(new Error("HEAD failed")) : real()),
    });
    try {
      const start = restore + REMOTE_SETTLE_MS;
      for (const [n, path] of ticks.entries()) {
        at(w, start + n * 5 * 60_000);
        failing = path === "still" ? v.key! : full;
        expect((await w.round({ bucket: () => bucket }, VARS)).validated).toBe(0);
        if (n < ticks.length - 1) {
          expect(await slotStill(w, v.slot)).toMatchObject({ still_key: `s${v.attempt}` });
          expect((await w.objects()).find((o) => o.token === v.token)?.state).toBe("stored");
        }
      }
      const object = (await w.objects()).find((o) => o.token === v.token);
      if (decided === "still") {
        expect(object?.state).toBe("stored");
        expect(await stillRow(w, v.token)).toMatchObject({ state: "queued", claims: 0 });
      } else if (decided === "none") {
        expect(object?.state).toBe("stored");
        expect(await slotStill(w, v.slot)).toMatchObject({ still_key: `s${v.attempt}` });
      } else {
        expect(object?.state).toBe("doomed");
      }
    } finally {
      await unmark(w);
    }
  });

  it("drops the still's count when the attempt it named is no longer the row's", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    const restore = await mark(w);
    const later = "d".repeat(32);
    const laterKey = `remote/${v.token}/s${later}`;
    await env.MEDIA.put(laterKey, new Uint8Array([1]));
    const failing = bucketWith({
      head: (key, real) => (key === v.key || key === laterKey ? Promise.reject(new Error("HEAD failed")) : real()),
    });
    try {
      const start = restore + REMOTE_SETTLE_MS;
      for (let n = 0; n < VALIDATION_FAILURES - 1; n++) {
        at(w, start + n * 5 * 60_000);
        await w.round({ bucket: () => failing }, VARS);
      }
      await sql(w.t.store, "UPDATE remote_media_stills SET attempt = ? WHERE token = ?", later, v.token);
      await sql(w.t.store, "UPDATE remote_media SET still_key = ? WHERE id = ?", `s${later}`, v.slot);
      at(w, start + VALIDATION_FAILURES * 5 * 60_000);
      await w.round({ bucket: () => failing }, VARS);
      expect(await slotStill(w, v.slot)).toMatchObject({ still_key: `s${later}` });
      expect(await stillRow(w, v.token)).toMatchObject({ state: "stored", attempt: later });
    } finally {
      await unmark(w);
    }
  });

  it("heads no still for a row that names none, and the sweep deletes a forgotten key past its bound", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w, false);
    const forgotten = `remote/${v.token}/s${"c".repeat(32)}`;
    await env.MEDIA.put(forgotten, new Uint8Array([1]));
    const uploaded = (await env.MEDIA.head(forgotten))!.uploaded.getTime();
    const restoredAt = await mark(w);
    const heads: string[] = [];
    const recording = bucketWith({ head: (key, real) => (heads.push(key), real()) });
    try {
      at(w, restoredAt + REMOTE_SETTLE_MS);
      expect((await w.round({ bucket: () => recording }, { MEDIA_STILL_MONTHLY_JOBS: "0" })).validated).toBe(1);
      expect(heads).toEqual([`remote/${v.token}/full`]);
      const sweep = (now: number) =>
        w.op(remoteMediaOrphans, { keys: [{ key: forgotten, uploaded }], cursor: null, now });
      expect(await sweep(uploaded + LATE_PUT_MS)).toEqual({ orphans: [] });
      expect(await sweep(uploaded + LATE_PUT_MS + 1)).toEqual({ orphans: [forgotten] });
    } finally {
      await unmark(w);
    }
  });

  it("validates the named still beside `full` in the batch, and keeps it when present", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    const restoredAt = await mark(w);
    try {
      at(w, restoredAt + REMOTE_SETTLE_MS);
      const batch = await w.op(maintainRemoteMedia, { now: Date.now(), restoredAt, cap: CAP, retentionDays: 14 });
      expect(batch.validation).toEqual([{ token: v.token, keys: [`remote/${v.token}/full`, v.key] }]);
      expect(batch.validationRestore).toBe(restoredAt);
      const answer = await w.op(recordRemoteMediaValidation, {
        restore: restoredAt,
        restoredAt,
        results: [
          {
            token: v.token,
            heads: [
              { variant: "full", head: "present" },
              { variant: `s${v.attempt}`, head: "present" },
            ],
          },
        ],
        now: Date.now(),
      });
      expect(answer).toEqual({ status: "recorded", reset: 0, stills: 0 });
      expect(await slotStill(w, v.slot)).toMatchObject({ still_key: `s${v.attempt}` });
    } finally {
      await unmark(w);
    }
  });

  it("applies nothing from an earlier restore's batch once the marker names a later one", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    const a = await mark(w);
    try {
      at(w, a + REMOTE_SETTLE_MS);
      const batch = await w.op(maintainRemoteMedia, { now: Date.now(), restoredAt: a, cap: CAP, retentionDays: 14 });
      expect(batch.validationRestore).toBe(a);
      const input = {
        restore: a,
        results: [
          {
            token: v.token,
            heads: [
              { variant: "full", head: "present" as const },
              { variant: `s${v.attempt}`, head: "missing" as const },
            ],
          },
        ],
      };
      at(w, Date.now() + 1);
      await mark(w);
      expect(await w.t.store.recordRemoteMediaValidation(BUILD, input)).toEqual({ status: "stale" });
      expect(await slotStill(w, v.slot)).toMatchObject({ still_key: `s${v.attempt}` });
      expect(await stillRow(w, v.token)).toMatchObject({ state: "stored", attempt: v.attempt });
      await env.MEDIA.put(restoreMarkerKey(w.t.store.id.toString()), JSON.stringify({ at: a }));
      expect(await w.t.store.recordRemoteMediaValidation(BUILD, input)).toEqual({
        status: "recorded",
        reset: 0,
        stills: 1,
      });
    } finally {
      await unmark(w);
    }
  });

  it("resets nothing for a result naming an attempt the stored row no longer names", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    const later = "d".repeat(32);
    await sql(w.t.store, "UPDATE remote_media_stills SET attempt = ? WHERE token = ?", later, v.token);
    await sql(w.t.store, "UPDATE remote_media SET still_key = ? WHERE id = ?", `s${later}`, v.slot);
    const restoredAt = await mark(w);
    try {
      at(w, restoredAt + REMOTE_SETTLE_MS);
      await w.op(maintainRemoteMedia, { now: Date.now(), restoredAt, cap: CAP, retentionDays: 14 });
      const answer = await w.op(recordRemoteMediaValidation, {
        restore: restoredAt,
        restoredAt,
        results: [
          {
            token: v.token,
            heads: [
              { variant: "full", head: "present" },
              { variant: `s${v.attempt}`, head: "missing" },
            ],
          },
        ],
        now: Date.now(),
      });
      expect(answer).toEqual({ status: "recorded", reset: 0, stills: 0 });
      expect(await stillRow(w, v.token)).toMatchObject({ state: "stored", attempt: later });
      expect(await slotStill(w, v.slot)).toMatchObject({ still_key: `s${later}` });
    } finally {
      await unmark(w);
    }
  });
});

// Results of batches delivered late, after the walk completed and the restore was marked validated, are stale.
describe("a result delivered after its restore's walk completed", () => {
  it.each([
    ["the named still", "still"],
    ["`full`", "full"],
  ] as const)("is stale for failed heads of %s, the video and its still untouched", async (_name, path) => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    const restoredAt = await mark(w);
    try {
      at(w, restoredAt + REMOTE_SETTLE_MS);
      const batch = await w.op(maintainRemoteMedia, { now: Date.now(), restoredAt, cap: CAP, retentionDays: 14 });
      expect(batch.validationRestore).toBe(restoredAt);
      const result = (full: ValidationHead, still: ValidationHead) => ({
        restore: restoredAt,
        results: [
          {
            token: v.token,
            heads: [
              { variant: "full", head: full },
              ...(full === "unknown" ? [] : [{ variant: `s${v.attempt}`, head: still }]),
            ],
          },
        ],
        now: Date.now(),
      });
      const delayed = path === "still" ? result("present", "unknown") : result("unknown", "unknown");
      expect(await w.op(recordRemoteMediaValidation, { ...result("present", "present"), restoredAt })).toEqual({
        status: "recorded",
        reset: 0,
        stills: 0,
      });
      await w.op(maintainRemoteMedia, { now: Date.now(), restoredAt, cap: CAP, retentionDays: 14 });
      expect(await sql(w.t.store, "SELECT value FROM kopje_state WHERE name = 'remote_media_validated_at'")).toEqual([
        { value: String(restoredAt) },
      ]);
      for (let n = 0; n < VALIDATION_FAILURES; n++) {
        expect(await w.op(recordRemoteMediaValidation, { ...delayed, restoredAt: "unread" })).toEqual({
          status: "stale",
        });
      }
      expect(await slotStill(w, v.slot)).toMatchObject({ still_key: `s${v.attempt}` });
      expect(await stillRow(w, v.token)).toMatchObject({ state: "stored", attempt: v.attempt });
      expect(await w.objects()).toMatchObject([{ token: v.token, state: "stored" }]);
    } finally {
      await unmark(w);
    }
  });
});

describe("a stale attempt's result", () => {
  it("counts nothing for a failed head of an attempt the stored row no longer names, and the walk moves on", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    const later = "d".repeat(32);
    await sql(w.t.store, "UPDATE remote_media_stills SET attempt = ? WHERE token = ?", later, v.token);
    await sql(w.t.store, "UPDATE remote_media SET still_key = ? WHERE id = ?", `s${later}`, v.slot);
    const restoredAt = await mark(w);
    try {
      at(w, restoredAt + REMOTE_SETTLE_MS);
      await w.op(maintainRemoteMedia, { now: Date.now(), restoredAt, cap: CAP, retentionDays: 14 });
      const answer = await w.op(recordRemoteMediaValidation, {
        restore: restoredAt,
        restoredAt,
        results: [
          {
            token: v.token,
            heads: [
              { variant: "full", head: "present" },
              { variant: `s${v.attempt}`, head: "unknown" },
            ],
          },
        ],
        now: Date.now(),
      });
      expect(answer).toEqual({ status: "recorded", reset: 0, stills: 0 });
      const next = await w.op(maintainRemoteMedia, { now: Date.now(), restoredAt, cap: CAP, retentionDays: 14 });
      expect(next.validation).toEqual([]);
      expect(await stillRow(w, v.token)).toMatchObject({ state: "stored", attempt: later });
    } finally {
      await unmark(w);
    }
  });
});

// The accepted limitation (docs/threat-model.md): a named still whose key is gone answers 404 until validation.
describe("a named still lost across a restore", () => {
  it("a sweep delete classified before a restore and landing after it: 404 until validation, then the reset", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    const taken = await bookmark(w);
    await sql(w.t.store, "DELETE FROM remote_media_stills WHERE token = ?", v.token);
    await sql(
      w.t.store,
      "UPDATE remote_media SET still_ext = NULL, still_key = NULL, still_blurhash = NULL WHERE id = ?",
      v.slot,
    );
    const uploaded = Date.now();
    at(w, uploaded + LATE_PUT_MS + 1);
    const classified = await w.op(remoteMediaOrphans, {
      keys: [{ key: v.key!, uploaded }],
      cursor: null,
      now: Date.now(),
    });
    expect(classified.orphans).toEqual([v.key]);
    const restoredAt = await restoreTo(w, taken);
    await env.MEDIA.delete(classified.orphans);
    try {
      expect(await slotStill(w, v.slot)).toMatchObject({ still_key: `s${v.attempt}` });
      expect(await served(w, v.token, `s${v.attempt!}` as RemoteVariant, "image/webp")).toBe(404);
      await expectStillReset(w, v, restoredAt);
    } finally {
      await unmark(w);
    }
  });

  it("a restore to a bookmark naming a key swept earlier: 404 until validation, then the reset", async () => {
    const w = await mediaWorld();
    const v = await cachedVideo(w);
    const taken = await bookmark(w);
    await env.MEDIA.delete(v.key!);
    at(w, Date.now() + 60_000);
    const restoredAt = await restoreTo(w, taken);
    try {
      expect(await served(w, v.token, `s${v.attempt!}` as RemoteVariant, "image/webp")).toBe(404);
      await expectStillReset(w, v, restoredAt);
    } finally {
      await unmark(w);
    }
  });
});
