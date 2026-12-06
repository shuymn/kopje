import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Db } from "../src/db/sql";
import { JOB_BATCHES_PER_RUN, JOB_RETENTION_MS, MOVE_BATCH, PURGE_BATCH, runInboundJobs } from "../src/domain/inbox";
import {
  INBOUND_JOBS,
  JOB_RETRY_DELAYS_MS,
  MAX_JOB_ATTEMPTS,
  recordJobAttempt,
  RETRY_JOBS_LIMIT,
  retryParkedJobs,
  SAFE_MS,
} from "../src/domain/job-attempts";
import { SWEEP_BATCH } from "../src/domain/remote-actors";
import { jobsRound } from "../src/jobs/queue";
import type { StoreStub } from "../src/platform/store-client";
import { type AccessTeam, adminClaims, adminHarness, adminTeam, setTeamAccess } from "./access-helpers";
import { bearer, sql } from "./api-helpers";
import { inboxDeps, NOW } from "./app-helpers";
import { BUILD, rejectionOf } from "./helpers";
import { mastodonActor } from "./inbox-helpers";
import {
  ALICE,
  announce,
  AS,
  create,
  DAVE,
  followed,
  mastodonNote,
  remove,
  type Setup,
  setup,
  statusRow,
  undo,
} from "./inbox-status-helpers";
import { storeReceive } from "./inbox-store-helpers";
import { accessAdminStore } from "./ops-helpers";
import { QueueSim } from "./queue-sim";
import { plannedRun, scansOf, staleStatistics } from "./read-helpers";

// RES-5, RES-6: each inbound job's batch runs in its own savepoint, so one job's failure or stall holds back no other.

const MINUTE = 60_000;
const FAIL = "test: the batch fails";

type JobRow = { kind: string; key: string; attempts: number; due_at: number | null; done: number };

const jobs = (store: StoreStub) =>
  sql<JobRow>(
    store,
    "SELECT kind, key, attempts, due_at, done_at IS NOT NULL AS done FROM inbound_jobs ORDER BY created_at, kind, key",
  );

const job = async (store: StoreStub, kind: string, key: string) =>
  (
    await sql<JobRow>(
      store,
      "SELECT kind, key, attempts, due_at, done_at IS NOT NULL AS done FROM inbound_jobs WHERE kind = ? AND key = ?",
      kind,
      key,
    )
  )[0];

const round = (store: StoreStub, now: number) => store.runInboundJobs(BUILD, { now });

async function remoteAccount(store: StoreStub, n: number, host = "jobs.example"): Promise<{ id: string; uri: string }> {
  const id = `4${String(n).padStart(17, "0")}`;
  const uri = `https://${host}/users/u${n}`;
  await sql(store, "INSERT INTO accounts (id, uri, username, domain) VALUES (?, ?, ?, ?)", id, uri, `u${n}`, host);
  return { id, uri };
}

async function status(store: StoreStub, n: number, author: string, of?: string): Promise<string> {
  const id = `6${String(n).padStart(17, "0")}`;
  await sql(
    store,
    `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, content, published_at)
		VALUES (?1, 'https://jobs.example/s/' || ?1, ?2, ?3, 'public', CASE WHEN ?3 IS NULL THEN 'text' ELSE '' END, ?4)`,
    id,
    author,
    of ?? null,
    "2026-10-11T00:00:00.000Z",
  );
  return id;
}

async function insertJob(
  store: StoreStub,
  row: { kind: "purge" | "delete" | "move"; key: string; actor: string; at: number; extra?: Record<string, unknown> },
): Promise<void> {
  const extra = row.extra ?? {};
  const columns = ["kind", "key", "actor_uri", "created_at", ...Object.keys(extra)];
  await sql(
    store,
    `INSERT INTO inbound_jobs (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    row.kind,
    row.key,
    row.actor,
    row.at,
    ...(Object.values(extra) as SqlStorageValue[]),
  );
}

async function failingDelete(store: StoreStub, n: number, at: number): Promise<{ id: string; author: string }> {
  const author = await remoteAccount(store, n);
  const mentioned = await remoteAccount(store, n + 1);
  const id = await status(store, n, author.id);
  await sql(store, "INSERT INTO status_mentions (status_id, account_id) VALUES (?, ?)", id, mentioned.id);
  await sql(
    store,
    `CREATE TRIGGER test_fail_${n} BEFORE DELETE ON status_mentions WHEN old.status_id = '${id}'
		BEGIN SELECT RAISE(ABORT, '${FAIL}'); END`,
  );
  await insertJob(store, { kind: "delete", key: id, actor: author.uri, at });
  return { id, author: author.uri };
}

function itemLogs() {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const entries = () =>
    [...error.mock.calls, ...warn.mock.calls]
      .map((args) => args[0] as { event?: string })
      .filter((entry) => typeof entry?.event === "string" && entry.event.startsWith("kopje.jobs.item."));
  const everything = () => JSON.stringify([...error.mock.calls, ...warn.mock.calls]);
  return { entries, everything };
}

afterEach(() => {
  vi.restoreAllMocks();
});

async function untilParked(store: StoreStub, kind: string, key: string, start = NOW): Promise<number[]> {
  const seen: number[] = [];
  let at = start;
  for (let i = 0; i < 20; i++) {
    await round(store, at);
    const row = (await job(store, kind, key))!;
    seen.push(row.attempts);
    if (row.attempts === MAX_JOB_ATTEMPTS || row.done === 1) {
      return seen;
    }
    at = row.due_at ?? at;
  }
  throw new Error(`the ${kind} job did not park`);
}

describe("a failing job is isolated, backs off and parks", () => {
  it("parks a permanently failing first job after MAX_JOB_ATTEMPTS while a purge, a Move and a delete behind it finish", async () => {
    const t = await setup();
    const logs = itemLogs();
    const failing = await failingDelete(t.store, 1, NOW - 10);
    expect(await sql(t.store, "SELECT withdrawn, visibility FROM statuses WHERE id = ?", failing.id)).toEqual([
      { withdrawn: 0, visibility: "public" },
    ]);
    const carol = await remoteAccount(t.store, 10);
    await status(t.store, 10, carol.id);
    await insertJob(t.store, { kind: "purge", key: carol.uri, actor: carol.uri, at: NOW - 9 });
    const dan = await remoteAccount(t.store, 20);
    const erin = await remoteAccount(t.store, 21);
    const [edge] = await sql<{ id: string }>(
      t.store,
      "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted') RETURNING CAST(id AS TEXT) AS id",
      ALICE,
      dan.id,
    );
    const move = `${dan.uri}#move`;
    await insertJob(t.store, {
      kind: "move",
      key: move,
      actor: dan.uri,
      at: NOW - 8,
      extra: { target_account_id: erin.id, bound: edge!.id, cursor: "0" },
    });
    const bare = await status(t.store, 30, (await remoteAccount(t.store, 30)).id);
    await insertJob(t.store, { kind: "delete", key: bare, actor: "https://jobs.example/users/u30", at: NOW - 7 });

    expect(JOB_BATCHES_PER_RUN).toBe(4);
    expect(await round(t.store, NOW)).toMatchObject({ pending: false });
    expect(await jobs(t.store)).toEqual([
      { kind: "delete", key: failing.id, attempts: 1, due_at: NOW + JOB_RETRY_DELAYS_MS[0]!, done: 0 },
      { kind: "purge", key: carol.uri, attempts: 0, due_at: null, done: 1 },
      { kind: "move", key: move, attempts: 0, due_at: null, done: 1 },
      { kind: "delete", key: bare, attempts: 0, due_at: null, done: 1 },
    ]);
    expect(await sql(t.store, "SELECT 1 FROM accounts WHERE id = ?", carol.id)).toEqual([]);
    expect(
      await sql(t.store, "SELECT target_account_id AS target FROM follows WHERE account_id = ? ORDER BY 1", ALICE),
    ).toEqual([{ target: erin.id }]);
    expect(await sql(t.store, "SELECT 1 FROM statuses WHERE id = ?", bare)).toEqual([]);

    const hidden = [{ withdrawn: 1, visibility: "direct", content: "" }];
    const shown = () => sql(t.store, "SELECT withdrawn, visibility, content FROM statuses WHERE id = ?", failing.id);
    expect(await shown()).toEqual(hidden);
    expect(await round(t.store, NOW + JOB_RETRY_DELAYS_MS[0]! - 1)).toMatchObject({ pending: false });
    expect((await job(t.store, "delete", failing.id))!.attempts).toBe(1);
    const attempts = await untilParked(t.store, "delete", failing.id, NOW + JOB_RETRY_DELAYS_MS[0]!);
    expect(attempts).toEqual([2, 3, 4, 5, 6]);
    expect(await job(t.store, "delete", failing.id)).toEqual({
      kind: "delete",
      key: failing.id,
      attempts: MAX_JOB_ATTEMPTS,
      due_at: null,
      done: 0,
    });
    expect(await round(t.store, NOW + 365 * 24 * 60 * MINUTE)).toMatchObject({ pending: false });
    expect((await job(t.store, "delete", failing.id))!.attempts).toBe(MAX_JOB_ATTEMPTS);
    expect(await shown()).toEqual(hidden);
    expect(await sql(t.store, "SELECT count(*) AS n FROM status_mentions WHERE status_id = ?", failing.id)).toEqual([
      { n: 1 },
    ]);

    // Logged by family, outcome and count, never by key (DATA-5).
    expect(logs.entries()).toEqual([
      ...[1, 2, 3, 4, 5].map((n) => ({
        event: "kopje.jobs.item.failed",
        family: "inbound",
        outcome: "error",
        attempts: n,
        parked: false,
        error: "Error",
      })),
      {
        event: "kopje.jobs.item.failed",
        family: "inbound",
        outcome: "error",
        attempts: 6,
        parked: true,
        error: "Error",
      },
      { event: "kopje.jobs.item.parked", family: "inbound" },
    ]);
    for (const secret of [failing.id, failing.author, FAIL]) {
      expect(logs.everything()).not.toContain(secret);
    }
  }, 60_000);

  it("runs imported retry states as stored, and the CHECKs refuse every other pair", async () => {
    const t = await setup();
    const states: Record<string, [number, number | null]> = {
      due: [5, NOW - 1],
      parked: [6, null],
      fresh: [0, null],
      far: [3, SAFE_MS],
    };
    const ids: Record<string, string> = {};
    let n = 100;
    for (const [name, [attempts, due]] of Object.entries(states)) {
      const failing = await failingDelete(t.store, n, NOW - 100 + n);
      ids[name] = failing.id;
      await sql(
        t.store,
        "UPDATE inbound_jobs SET attempts = ?, due_at = ? WHERE kind = 'delete' AND key = ?",
        attempts,
        due,
        failing.id,
      );
      n += 10;
    }
    expect(await round(t.store, NOW)).toMatchObject({ pending: false });
    const after = Object.fromEntries(
      await Promise.all(
        Object.entries(ids).map(async ([name, id]) => {
          const row = (await job(t.store, "delete", id))!;
          return [name, [row.attempts, row.due_at]] as const;
        }),
      ),
    );
    expect(after).toEqual({
      due: [6, null],
      parked: [6, null],
      fresh: [1, NOW + JOB_RETRY_DELAYS_MS[0]!],
      far: [3, SAFE_MS],
    });
    const set = (attempts: SqlStorageValue, due: SqlStorageValue) =>
      sql(
        t.store,
        "UPDATE inbound_jobs SET attempts = ?, due_at = ? WHERE kind = 'delete' AND key = ?",
        attempts,
        due,
        ids.fresh!,
      );
    for (const [attempts, due] of [
      [6, NOW],
      [0, NOW],
      [3, null],
      [1, 1.5],
      [1, -1],
      [1, SAFE_MS + 1],
      [1, "soon"],
      [7, null],
      [-1, null],
      [1.5, NOW],
      ["x", null],
    ] as [SqlStorageValue, SqlStorageValue][]) {
      await expect(set(attempts, due), JSON.stringify([attempts, due])).rejects.toThrow(/CHECK constraint failed/);
    }
    await expect(set(null, null)).rejects.toThrow(/NOT NULL constraint failed/);
    for (const [attempts, due] of [
      [0, null],
      [1, 0],
      [5, SAFE_MS],
      [6, null],
    ] as [number, number | null][]) {
      await set(attempts, due);
    }
  });

  it("clamps a delay to SAFE_MS, counts from 0 before the epoch, and parks at the last attempt", async () => {
    const t = await setup();
    const delayed = await failingDelete(t.store, 200, NOW);
    const parked = await failingDelete(t.store, 210, NOW);
    await sql(t.store, "UPDATE inbound_jobs SET attempts = 5, due_at = 0 WHERE key = ?", parked.id);
    const attempt = (key: string, now: number) =>
      runInDurableObject(t.store, (_instance, state) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        state.storage.transactionSync(() =>
          recordJobAttempt(new Db(state.storage.sql), INBOUND_JOBS, ["delete", key], now, { outcome: "stall" }),
        );
      });
    await attempt(delayed.id, -5);
    expect((await job(t.store, "delete", delayed.id))!.due_at).toBe(JOB_RETRY_DELAYS_MS[0]);
    await attempt(delayed.id, SAFE_MS - 1);
    expect(await job(t.store, "delete", delayed.id)).toMatchObject({ attempts: 2, due_at: SAFE_MS });
    await attempt(parked.id, NOW);
    expect(await job(t.store, "delete", parked.id)).toMatchObject({ attempts: 6, due_at: null });
    await attempt(parked.id, NOW);
    expect(await job(t.store, "delete", parked.id)).toMatchObject({ attempts: 6, due_at: null });
  });

  it("counts no attempt while the Store is in maintenance (RES-5)", async () => {
    const t = await setup();
    const failing = await failingDelete(t.store, 300, NOW);
    const version = (t.env as unknown as { CF_VERSION_METADATA: { id: string } }).CF_VERSION_METADATA.id;
    expect(await t.store.setMaintenance(version, true)).toEqual({ maintenance: true });
    expect(String(await rejectionOf(round(t.store, NOW)))).toMatch(/maintenance/);
    expect((await job(t.store, "delete", failing.id))!.attempts).toBe(0);
    expect(await t.store.setMaintenance(version, false)).toEqual({ maintenance: false });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await round(t.store, NOW);
    expect((await job(t.store, "delete", failing.id))!.attempts).toBe(1);
  });
});

// R32: a registry row is enough for the capture; no socket is needed.
const listen = (store: StoreStub) =>
  sql(store, "INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user', 1)", ALICE);

const captures = (store: StoreStub) =>
  sql<{ subject: string; account_id: string }>(
    store,
    `SELECT e.subject, v.account_id FROM stream_events e JOIN stream_delete_viewers v ON v.event_id = e.id
		WHERE e.kind = 'delete' ORDER BY e.id, v.account_id`,
  );

describe("a request’s first batch", () => {
  async function tagged() {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob, {
      content: "<p>#kopje @alice</p>",
      tag: [
        { type: "Hashtag", name: "#kopje", href: "https://mastodon.example/tags/kopje" },
        { type: "Mention", name: "@alice@kopje.test", href: "https://kopje.test/ap/users/alice" },
      ],
    });
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    return { t, bob, note, id: row.id };
  }

  it("rolls a failing first batch back after its writes, and commits the Delete’s retraction and hide (202)", async () => {
    const { t, bob, note, id } = await tagged();
    await listen(t.store);
    expect(await sql(t.store, "SELECT account_id FROM status_mentions WHERE status_id = ?", id)).toEqual([
      { account_id: ALICE },
    ]);
    expect(await sql(t.store, "SELECT public FROM status_tags WHERE status_id = ?", id)).toEqual([{ public: 1 }]);
    await sql(
      t.store,
      `CREATE TRIGGER test_untag BEFORE UPDATE ON status_tags WHEN old.status_id = '${id}'
			BEGIN SELECT RAISE(ABORT, '${FAIL}'); END`,
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await t.post(bob, remove(bob, note.id))).toBe(202);
    expect(await sql(t.store, "SELECT account_id FROM status_mentions WHERE status_id = ?", id)).toEqual([
      { account_id: ALICE },
    ]);
    expect(await sql(t.store, "SELECT 1 AS x FROM inbound_retractions WHERE target_uri = ?", note.id)).not.toEqual([]);
    expect(await captures(t.store)).toEqual([{ subject: id, account_id: ALICE }]);
    expect(await sql(t.store, "SELECT withdrawn, visibility, content FROM statuses WHERE id = ?", id)).toEqual([
      { withdrawn: 1, visibility: "direct", content: "" },
    ]);
    expect(await job(t.store, "delete", id)).toEqual({
      kind: "delete",
      key: id,
      attempts: 1,
      due_at: NOW + JOB_RETRY_DELAYS_MS[0]!,
      done: 0,
    });
  });

  it("runs no batch for a redelivered Delete of a job a round failed while the redelivery awaited its key fetch", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const id = (await statusRow(t.store, note.id))!.id;
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
			INSERT INTO accounts (id, uri, username, domain) SELECT printf('4%017d', i), 'https://many.example/u/' || i,
				'u' || i, 'many.example' FROM n`,
      id,
      PURGE_BATCH + 100,
    );
    await sql(
      t.store,
      "INSERT INTO status_mentions (status_id, account_id) SELECT ?, id FROM accounts WHERE domain = 'many.example'",
      id,
    );
    const deletion = remove(bob, note.id);
    expect(await t.post(bob, deletion)).toBe(202);
    expect(await job(t.store, "delete", id)).toMatchObject({ attempts: 0, done: 0 });
    await sql(
      t.store,
      `CREATE TRIGGER test_fail_mentions BEFORE DELETE ON status_mentions WHEN old.status_id = '${id}'
			BEGIN SELECT RAISE(ABORT, '${FAIL}'); END`,
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    await sql(t.store, "UPDATE remote_keys SET fetched_at = 0");
    const fetches = () => t.web.fetched.filter((url) => url === bob.uri).length;
    const before = fetches();
    const held = t.web.hold(bob.uri);
    const redelivery = t.post(bob, deletion);
    await held.reached;
    await round(t.store, NOW);
    expect(await job(t.store, "delete", id)).toMatchObject({ attempts: 1, due_at: NOW + JOB_RETRY_DELAYS_MS[0]! });
    held.release();
    expect(await redelivery).toBe(202);
    expect(await job(t.store, "delete", id)).toMatchObject({ attempts: 1, due_at: NOW + JOB_RETRY_DELAYS_MS[0]! });
    expect(fetches()).toBe(before + 1);
  });
});

describe("what a batch counts as progress", () => {
  it("advances a purge by its slot retirement, then stalls on a row it cannot remove and parks", async () => {
    const t = await setup();
    const logs = itemLogs();
    const carol = await remoteAccount(t.store, 400);
    const slots = PURGE_BATCH + 100;
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
			INSERT INTO remote_media (kind, owner_id, account_id, url, host, category, lane, generation, enqueued_at, failed_at)
			SELECT 'attachment', printf('5%017d', i), ?1, 'https://files.example/m/' || i, 'files.example', 'image', 1, 0, 1, 1
			FROM n`,
      carol.id,
      slots,
    );
    const other = await remoteAccount(t.store, 401);
    await insertJob(t.store, {
      kind: "delete",
      key: await status(t.store, 401, other.id),
      actor: other.uri,
      at: NOW + 1,
      extra: { target_account_id: carol.id, done_at: NOW, expires_at: NOW + JOB_RETENTION_MS },
    });
    await sql(t.store, "UPDATE accounts SET deleted_at = '2026-10-11T00:00:00.000Z' WHERE id = ?", carol.id);
    await insertJob(t.store, { kind: "purge", key: carol.uri, actor: carol.uri, at: NOW });
    await round(t.store, NOW);
    expect(await sql(t.store, "SELECT count(*) AS n FROM remote_media WHERE account_id = ?", carol.id)).toEqual([
      { n: 0 },
    ]);
    expect(await job(t.store, "purge", carol.uri)).toMatchObject({ attempts: 1, done: 0 });
    expect(await untilParked(t.store, "purge", carol.uri, NOW + JOB_RETRY_DELAYS_MS[0]!)).toEqual([2, 3, 4, 5, 6]);
    expect(logs.entries().filter((e) => e.event === "kopje.jobs.item.failed")).toEqual(
      [1, 2, 3, 4, 5, 6].map((n) => ({
        event: "kopje.jobs.item.failed",
        family: "inbound",
        outcome: "stall",
        attempts: n,
        parked: n === 6,
      })),
    );
    expect(await sql(t.store, "SELECT deleted_at IS NOT NULL AS deleted FROM accounts WHERE id = ?", carol.id)).toEqual(
      [{ deleted: 1 }],
    );
  });

  it("advances a delete by retiring its attachments’ cached files alone, batch after batch, and finishes", async () => {
    const t = await setup();
    const logs = itemLogs();
    const frank = await remoteAccount(t.store, 410);
    const id = await status(t.store, 410, frank.id);
    await sql(t.store, "UPDATE statuses SET withdrawn = 1, visibility = 'direct', content = '' WHERE id = ?", id);
    const rows = 400;
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
			INSERT INTO media_attachments (id, account_id, status_id, position, type, url, preview_url)
			SELECT printf('5%017d', i), ?1, ?2, i, 'image', 'https://files.example/m/' || i, 'https://files.example/p/' || i
			FROM n`,
      frank.id,
      id,
      rows,
    );
    await sql(
      t.store,
      `INSERT INTO remote_media (kind, owner_id, account_id, url, host, category, lane, generation, enqueued_at, due_at)
			SELECT k.kind, m.id, m.account_id, CASE k.kind WHEN 'attachment' THEN m.url ELSE m.preview_url END,
				'files.example', 'image', k.kind = 'attachment', 0, 1, 1
			FROM media_attachments m CROSS JOIN (SELECT 'attachment' AS kind UNION ALL SELECT 'thumbnail') k
			WHERE m.status_id = ?1`,
      id,
    );
    await sql(
      t.store,
      `INSERT INTO remote_media_objects (token, slot_id, state, charge, kind, claimed_at)
			SELECT 'T' || printf('%042d', id), id, 'reserved', 1, kind, 1 FROM remote_media`,
    );
    await sql(t.store, "UPDATE remote_media_usage SET bytes = bytes + ?1, pending = pending + ?1", 2 * rows);
    await insertJob(t.store, { kind: "delete", key: id, actor: frank.uri, at: NOW });
    const slots = async () =>
      (await sql<{ n: number }>(t.store, "SELECT count(*) AS n FROM remote_media WHERE kind <> 'emoji'"))[0]!.n;
    expect(await slots()).toBe(2 * rows);
    await round(t.store, NOW);
    expect(await slots()).toBeGreaterThan(0);
    expect(await slots()).toBeLessThan(2 * rows);
    expect(await job(t.store, "delete", id)).toMatchObject({ attempts: 0, done: 0 });
    expect((await untilParked(t.store, "delete", id)).every((attempts) => attempts === 0)).toBe(true);
    expect(await job(t.store, "delete", id)).toMatchObject({ attempts: 0, done: 1 });
    expect(await slots()).toBe(0);
    expect(await sql(t.store, "SELECT count(*) AS n FROM statuses WHERE id = ?", id)).toEqual([{ n: 0 }]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM remote_media_objects WHERE state <> 'doomed'")).toEqual([
      { n: 0 },
    ]);
    expect(logs.entries()).toEqual([]);
  });

  it("advances a Move by its cursor compared in SQL, over followers it cannot move, ids past 2^53", async () => {
    const t = await setup();
    const dan = await remoteAccount(t.store, 500);
    const erin = await remoteAccount(t.store, 501);
    // Follow ids from 2^60 + 1: a JavaScript number reads the first MOVE_BATCH + 20 of them as one value.
    const base = 2n ** 60n;
    const followers = MOVE_BATCH + 20;
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO accounts (id, uri, username, domain) SELECT printf('3%017d', i),
				'https://kopje.test/ap/users/m' || i, 'm' || i, NULL FROM n`,
      followers,
    );
    await sql(
      t.store,
      `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
			SELECT id, username || '@mail.example', X'00', X'00', 'k' FROM accounts WHERE id GLOB '3*'`,
    );
    await sql(
      t.store,
      `INSERT INTO follows (id, account_id, target_account_id, state)
			SELECT CAST(?1 AS INTEGER) + CAST(substr(id, 2) AS INTEGER), id, ?2, 'accepted' FROM accounts WHERE id GLOB '3*'`,
      base.toString(),
      dan.id,
    );
    await sql(
      t.store,
      "INSERT INTO blocks (account_id, target_account_id, created_at) SELECT id, ?, '2026-10-01T00:00:00.000Z' FROM accounts WHERE id GLOB '3*'",
      erin.id,
    );
    expect(Number(base + 1n)).toBe(Number(base + BigInt(MOVE_BATCH)));
    const key = `${dan.uri}#move`;
    await insertJob(t.store, {
      kind: "move",
      key,
      actor: dan.uri,
      at: NOW,
      extra: { target_account_id: erin.id, bound: (base + BigInt(followers)).toString(), cursor: base.toString() },
    });
    const batch = () =>
      runInDurableObject(t.store, (_instance, state) =>
        state.storage.transactionSync(() =>
          runInboundJobs.run(state.storage.sql, { now: NOW }, (fn) => state.storage.transactionSync(fn)),
        ),
      );
    await batch();
    expect(await job(t.store, "move", key)).toMatchObject({ attempts: 0, done: 1 });
    expect(await sql(t.store, "SELECT count(*) AS n FROM follows WHERE target_account_id = ?", dan.id)).toEqual([
      { n: followers },
    ]);
  });
});

describe("a boost of a boost (#1247)", () => {
  type Chain = { t: Setup; job: { kind: string; key: string }; start: () => Promise<void> };

  async function localChain(): Promise<Chain> {
    const t = await setup();
    const posted = await t.request("/api/v1/statuses", {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.alice}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "O" }),
    });
    const o = await posted.json<{ id: string }>();
    const b0 = await status(t.store, 600, DAVE, o.id);
    await status(t.store, 601, ALICE, b0);
    return {
      t,
      job: { kind: "delete", key: o.id },
      start: async () => {
        const deleted = await t.request(`/api/v1/statuses/${o.id}`, bearer(t.tokens.alice, { method: "DELETE" }));
        expect(deleted.status).toBe(200);
      },
    };
  }

  async function remoteChain(purge: boolean): Promise<Chain> {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const s = (await statusRow(t.store, note.id))!.id;
    const carol = await remoteAccount(t.store, 610);
    const erin = await remoteAccount(t.store, 611);
    const r = await status(t.store, 610, carol.id, s);
    await status(t.store, 611, erin.id, r);
    return {
      t,
      job: purge ? { kind: "purge", key: bob.uri } : { kind: "delete", key: s },
      start: async () => {
        if (purge) {
          t.web.fail(bob.uri, 410);
          expect(
            await t.post(bob, {
              "@context": AS,
              id: `${bob.uri}#delete`,
              type: "Delete",
              actor: bob.uri,
              object: bob.uri,
            }),
          ).toBe(202);
        } else {
          expect(await t.post(bob, remove(bob, note.id))).toBe(202);
        }
      },
    };
  }

  it.each([
    ["a local status’s delete", () => localChain()],
    ["a remote status’s delete", () => remoteChain(false)],
    ["a purge", () => remoteChain(true)],
  ])(
    "parks %s that a chain stalls, as a stall, while another job finishes",
    async (_name, make) => {
      const chain = await make();
      const { t } = chain;
      const logs = itemLogs();
      const zed = await remoteAccount(t.store, 690);
      await status(t.store, 690, zed.id);
      await insertJob(t.store, { kind: "purge", key: zed.uri, actor: zed.uri, at: NOW + 1 });
      await chain.start();
      const attempts = await untilParked(t.store, chain.job.kind, chain.job.key);
      expect(attempts.at(-1)).toBe(MAX_JOB_ATTEMPTS);
      expect(await job(t.store, "purge", zed.uri)).toMatchObject({ done: 1, attempts: 0 });
      const failed = logs.entries().filter((e) => e.event === "kopje.jobs.item.failed") as { outcome: string }[];
      expect(failed.map((e) => e.outcome)).toEqual(Array<string>(MAX_JOB_ATTEMPTS).fill("stall"));
    },
    60_000,
  );
});

describe("a remote boost that a status boosts", () => {
  async function boosted(depth: number) {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const carol = await mastodonActor(t.web, "carol");
    await followed(t, carol);
    const note = mastodonNote(bob);
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const announcement = announce(carol, note.id);
    expect(await t.post(carol, announcement)).toBe(202);
    const r = (await sql<{ id: string }>(t.store, "SELECT id FROM statuses WHERE uri = ?", announcement.id))[0]!.id;
    const erin = await remoteAccount(t.store, 700);
    await sql(
      t.store,
      `WITH RECURSIVE n(i, id, of) AS (SELECT 1, printf('6%017d', 1), ?1
				UNION ALL SELECT i + 1, printf('6%017d', i + 1), printf('6%017d', i) FROM n WHERE i < ?2)
			INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, published_at)
			SELECT id, 'https://jobs.example/b/' || i, ?3, of, 'public', '2026-10-11T00:00:00.000Z' FROM n`,
      r,
      depth,
      erin.id,
    );
    return { t, bob, carol, note, announcement, r };
  }

  const kept = async (store: StoreStub, id: string) =>
    (await sql<{ withdrawn: number }>(store, "SELECT withdrawn FROM statuses WHERE id = ?", id))[0];

  it("hides a boosted boost at its Delete and removes it with its boost through the job", async () => {
    const { t, carol, announcement, r } = await boosted(1);
    expect(await t.post(carol, remove(carol, announcement.id))).toBe(202);
    // Not deleted at once (which would cascade into its boost): hidden, its job written.
    expect(await kept(t.store, r)).toEqual({ withdrawn: 1 });
    expect(await job(t.store, "delete", r)).toMatchObject({ attempts: 0, done: 0 });
    expect(await round(t.store, NOW)).toMatchObject({ pending: false });
    expect(await kept(t.store, r)).toBeUndefined();
    expect(await sql(t.store, "SELECT 1 FROM statuses WHERE uri GLOB 'https://jobs.example/b/*'")).toEqual([]);
    expect(await job(t.store, "delete", r)).toMatchObject({ done: 1 });
  });

  it("answers an Undo of a boost atop a chain deeper than SQLite’s trigger depth, whose job parks while another finishes", async () => {
    const { t, carol, announcement, r } = await boosted(1_100);
    const logs = itemLogs();
    const zed = await remoteAccount(t.store, 790);
    await status(t.store, 5_000, zed.id);
    await insertJob(t.store, { kind: "purge", key: zed.uri, actor: zed.uri, at: NOW + 1 });
    expect(await t.post(carol, undo(carol, announcement))).toBe(202);
    expect(await kept(t.store, r)).toEqual({ withdrawn: 1 });
    expect(await untilParked(t.store, "delete", r)).toContain(MAX_JOB_ATTEMPTS);
    expect(await job(t.store, "purge", zed.uri)).toMatchObject({ done: 1 });
    expect(await sql(t.store, "SELECT count(*) AS n FROM statuses WHERE uri GLOB 'https://jobs.example/b/*'")).toEqual([
      { n: 1_100 },
    ]);
    expect(logs.entries().at(-1)).toEqual({ event: "kopje.jobs.item.parked", family: "inbound" });
  }, 60_000);

  it("runs no immediate delete for a replay once the job removed the boost’s boosts", async () => {
    const { t, carol, announcement, r } = await boosted(1);
    const deletion = remove(carol, announcement.id);
    expect(await t.post(carol, deletion)).toBe(202);
    await sql(t.store, "DELETE FROM statuses WHERE uri GLOB 'https://jobs.example/b/*'");
    await sql(t.store, "UPDATE statuses SET withdrawn = 0, visibility = 'public' WHERE id = ?", r);
    const captured = async () => (await sql(t.store, "SELECT count(*) AS n FROM stream_delete_viewers"))[0];
    const before = await captured();
    expect(await t.post(carol, deletion)).toBe(202);
    expect(await kept(t.store, r)).toEqual({ withdrawn: 1 });
    expect(await captured()).toEqual(before);
    expect(await round(t.store, NOW)).toMatchObject({ pending: false });
    expect(await kept(t.store, r)).toBeUndefined();
  });
});

describe("the seeks under stale statistics (RES-7)", () => {
  it("reads the next job, the retry walk and the due checks by their indexes and keys with 20,000 failing jobs", async () => {
    const t = await setup();
    const { after } = await staleStatistics(t, {
      grow: async () => {
        await sql(
          t.store,
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20020)
					INSERT INTO inbound_jobs (kind, key, actor_uri, created_at, attempts, due_at)
					SELECT 'delete', printf('9%017d', i), 'https://jobs.example/users/x', i,
						CASE WHEN i <= 10000 THEN 6 WHEN i <= 20000 THEN 3 WHEN i <= 20010 THEN 1 ELSE 0 END,
						CASE WHEN i <= 10000 THEN NULL WHEN i <= 20000 THEN ?1 + 3600000 WHEN i <= 20010 THEN ?1 - i END
					FROM n`,
          NOW,
        );
      },
      capture: async (phase) => {
        if (phase === "before") {
          return [];
        }
        const rounds = [];
        for (let i = 0; i < 6; i++) {
          rounds.push(...(await plannedRun(t, /inbound_jobs/, runInboundJobs, { now: NOW }, true)).plans);
        }
        const retry = await plannedRun(t, /inbound_jobs/, retryParkedJobs, {}, true);
        return [...rounds, ...retry.plans];
      },
    });
    expect(
      await sql(t.store, "SELECT count(*) AS n FROM inbound_jobs WHERE done_at IS NOT NULL AND key GLOB '9*'"),
    ).toEqual([{ n: 20 }]);
    for (const statement of after) {
      const scans = scansOf(statement.plan, ["inbound_jobs"]).filter(
        (detail) => !/USING (?:COVERING )?INDEX inbound_jobs_(?:fresh|failing)\b/.test(detail),
      );
      expect(scans, statement.query).toEqual([]);
    }
    const seeks = after.filter(
      (s) => /INDEXED BY inbound_jobs_(?:failing|fresh)/.test(s.query) && /^\s*SELECT/.test(s.query),
    );
    expect(seeks.some((s) => s.query.includes("inbound_jobs_fresh"))).toBe(true);
    expect(seeks.some((s) => s.query.includes("due_at <= ?1"))).toBe(true);
    for (const seek of seeks) {
      expect(seek.rows, seek.query).toBeLessThanOrEqual(2);
    }
    const walk = after.find((s) =>
      /^\s*UPDATE inbound_jobs SET attempts = 0, due_at = NULL WHERE \(kind/.test(s.query),
    )!;
    expect(walk.rows).toBeLessThanOrEqual(5 * RETRY_JOBS_LIMIT);
    const keyed = after.filter((s) => /WHERE kind = \?2 AND key = \?3/.test(s.query));
    expect(keyed.length).toBeGreaterThan(0);
    for (const read of keyed) {
      expect(read.plan.join(" | "), read.query).toMatch(/SEARCH inbound_jobs USING PRIMARY KEY/);
    }
  }, 120_000);
});

describe("retry-all (RES-5)", () => {
  let team: AccessTeam;

  beforeEach(async () => {
    team = await adminTeam();
  });

  async function admin() {
    const store = await accessAdminStore();
    await setTeamAccess(store, team);
    return { store, ...adminHarness(store, team) };
  }

  async function failing(store: StoreStub, n: number): Promise<void> {
    await sql(
      store,
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?1 + 1)
			INSERT INTO inbound_jobs (kind, key, actor_uri, cursor, bound, created_at, attempts, due_at)
			SELECT 'delete', printf('9%017d', i), 'https://jobs.example/users/x', 'c' || i, 'b' || i, i,
				CASE WHEN i > ?1 THEN 0 WHEN i <= ?1 / 2 THEN 6 ELSE 2 END,
				CASE WHEN i > ?1 OR i <= ?1 / 2 THEN NULL ELSE ?2 + i END
			FROM k`,
      n,
      NOW + 60 * MINUTE,
    );
  }

  const states = (store: StoreStub) =>
    sql<{ fresh: number; failing: number; kept: number }>(
      store,
      `SELECT sum(attempts = 0 AND due_at IS NULL) AS fresh, sum(attempts > 0) AS failing,
				sum(cursor = 'c' || CAST(substr(key, 2) AS INTEGER) AND bound = 'b' || CAST(substr(key, 2) AS INTEGER)
					AND done_at IS NULL) AS kept
			FROM inbound_jobs`,
    );

  it("makes 150 failing jobs fresh, 100 then 50 a call, keeping their state, with one nudge per call that reset any", async () => {
    const { store, post, request, jobs: nudges } = await admin();
    await failing(store, 150);
    expect(await states(store)).toEqual([{ fresh: 1, failing: 150, kept: 151 }]);
    expect((await request("/admin/jobs/retry", { method: "POST" })).status).toBe(401);
    expect(await states(store)).toEqual([{ fresh: 1, failing: 150, kept: 151 }]);
    const call = async () => (await post(adminClaims(), "/admin/jobs/retry")).json();
    expect(await call()).toEqual({ reset: RETRY_JOBS_LIMIT, more: true });
    expect(nudges).toHaveBeenCalledTimes(1);
    expect(await states(store)).toEqual([{ fresh: 101, failing: 50, kept: 151 }]);
    expect(await call()).toEqual({ reset: 50, more: false });
    expect(nudges).toHaveBeenCalledTimes(2);
    expect(await call()).toEqual({ reset: 0, more: false });
    expect(nudges).toHaveBeenCalledTimes(2);
    expect(await states(store)).toEqual([{ fresh: 151, failing: 0, kept: 151 }]);
  });

  it("resets a job a held round failed, and the next round runs it again", async () => {
    const { store, post } = await admin();
    const failed = await failingDelete(store, 900, NOW);
    vi.spyOn(console, "error").mockImplementation(() => {});
    let reached!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = new Proxy(store, {
      get(target, name, receiver) {
        if (name === "runDomainBlockCleanups") {
          return async (...args: Parameters<StoreStub["runDomainBlockCleanups"]>) => {
            reached();
            await gate;
            return target.runDomainBlockCleanups(...args);
          };
        }
        return Reflect.get(target, name, receiver) as unknown;
      },
    });
    const sim = new QueueSim();
    const env = { ...testEnv, QUEUE: sim.queue, MAINTENANCE: "off" } as unknown as Env;
    const running = jobsRound(
      env,
      inboxDeps(() => held),
    );
    await arrived;
    expect(await job(store, "delete", failed.id)).toMatchObject({ attempts: 1 });
    expect(await (await post(adminClaims(), "/admin/jobs/retry")).json()).toEqual({ reset: 1, more: false });
    release();
    await running;
    expect(await job(store, "delete", failed.id)).toMatchObject({ attempts: 0, due_at: null });
    await round(store, NOW);
    expect(await job(store, "delete", failed.id)).toMatchObject({ attempts: 1 });
  });
});

describe("the retry state’s resets", () => {
  it("makes a due failing job that advances fresh, so its next failure is its first", async () => {
    const t = await setup();
    const author = await remoteAccount(t.store, 1_000);
    const id = await status(t.store, 1_000, author.id);
    const mentions = JOB_BATCHES_PER_RUN * PURGE_BATCH + 500;
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO accounts (id, uri, username, domain) SELECT printf('2%017d', i), 'https://many.example/u/' || i,
				'u' || i, 'many.example' FROM n`,
      mentions,
    );
    await sql(
      t.store,
      "INSERT INTO status_mentions (status_id, account_id) SELECT ?, id FROM accounts WHERE domain = 'many.example'",
      id,
    );
    await insertJob(t.store, {
      kind: "delete",
      key: id,
      actor: author.uri,
      at: NOW,
      extra: { attempts: 3, due_at: NOW - 1 },
    });
    expect(await round(t.store, NOW)).toMatchObject({ pending: true });
    expect(await job(t.store, "delete", id)).toEqual({ kind: "delete", key: id, attempts: 0, due_at: null, done: 0 });
    await sql(
      t.store,
      `CREATE TRIGGER test_fail_reset BEFORE DELETE ON status_mentions WHEN old.status_id = '${id}'
			BEGIN SELECT RAISE(ABORT, '${FAIL}'); END`,
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    await round(t.store, NOW);
    expect(await job(t.store, "delete", id)).toMatchObject({ attempts: 1, due_at: NOW + JOB_RETRY_DELAYS_MS[0]! });
  }, 60_000);

  it("makes a job fresh when a due retry finishes it", async () => {
    const t = await setup();
    await insertJob(t.store, {
      kind: "delete",
      key: "600000000000099999",
      actor: "https://jobs.example/users/x",
      at: NOW,
      extra: { attempts: 2, due_at: NOW - 1 },
    });
    await round(t.store, NOW);
    expect(await job(t.store, "delete", "600000000000099999")).toMatchObject({ attempts: 0, due_at: null, done: 1 });
  });

  it("makes a finished purge fresh when its actor deletes itself again after the tombstone expired", async () => {
    const t = await setup();
    const carol = await remoteAccount(t.store, 1_100);
    await insertJob(t.store, {
      kind: "purge",
      key: carol.uri,
      actor: carol.uri,
      at: NOW - 10,
      extra: { done_at: NOW - 10, expires_at: NOW - 1, attempts: 3, due_at: NOW - 1 },
    });
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO inbound_jobs (kind, key, actor_uri, done_at, expires_at, created_at)
			SELECT 'delete', printf('9%017d', i), 'https://jobs.example/users/x', 1, 1 + i, 1 FROM n`,
      SWEEP_BATCH,
    );
    const other = await remoteAccount(t.store, 1_101);
    await insertJob(t.store, {
      kind: "delete",
      key: await status(t.store, 1_101, other.id),
      actor: other.uri,
      at: NOW,
      extra: { target_account_id: carol.id, done_at: NOW, expires_at: NOW + JOB_RETENTION_MS },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await storeReceive(t.store, carol.uri, { type: "DeleteActor", id: `${carol.uri}#delete` })).toMatchObject({
      applied: true,
      reason: "actor-deleted",
    });
    expect(await job(t.store, "purge", carol.uri)).toMatchObject({
      attempts: 1,
      due_at: NOW + JOB_RETRY_DELAYS_MS[0]!,
      done: 0,
    });
  });
});

describe("the hide of a shown status before a deletion’s batch", () => {
  const visibility = (store: StoreStub, id: string) =>
    sql<{ withdrawn: number; visibility: string }>(
      store,
      "SELECT withdrawn, visibility FROM statuses WHERE id = ?",
      id,
    );

  it("charges the hide of a shown status to its batch, a saturated round within its rows", async () => {
    const t = await setup();
    const author = await remoteAccount(t.store, 1_200);
    const id = await status(t.store, 1_200, author.id);
    await sql(
      t.store,
      "INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, fetched_at) VALUES (?, 'https://site.example/a', 1, 1, 't', 1)",
      id,
    );
    expect(await sql(t.store, "SELECT last_status_id AS last FROM accounts WHERE id = ?", author.id)).toEqual([
      { last: id },
    ]);
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO accounts (id, uri, username, domain) SELECT printf('2%017d', i), 'https://many.example/u/' || i,
				'u' || i, 'many.example' FROM n`,
      JOB_BATCHES_PER_RUN * PURGE_BATCH + 500,
    );
    await sql(
      t.store,
      "INSERT INTO status_mentions (status_id, account_id) SELECT ?, id FROM accounts WHERE domain = 'many.example'",
      id,
    );
    await insertJob(t.store, { kind: "delete", key: id, actor: author.uri, at: NOW });
    const written = await runInDurableObject(t.store, (_instance, state) => {
      const total = () => state.storage.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
      const before = total();
      state.storage.transactionSync(() =>
        runInboundJobs.run(state.storage.sql, { now: NOW }, (fn) => state.storage.transactionSync(fn)),
      );
      return total() - before;
    });
    expect(await visibility(t.store, id)).toEqual([{ withdrawn: 1, visibility: "direct" }]);
    expect(await sql(t.store, "SELECT 1 FROM status_cards WHERE status_id = ?", id)).toEqual([]);
    expect(await sql(t.store, "SELECT last_status_id AS last FROM accounts WHERE id = ?", author.id)).not.toEqual([
      { last: id },
    ]);
    expect(await job(t.store, "delete", id)).toMatchObject({ attempts: 0, done: 0 });
    expect(written).toBeLessThanOrEqual(JOB_BATCHES_PER_RUN * PURGE_BATCH);
    expect(written).toBeGreaterThan(JOB_BATCHES_PER_RUN * PURGE_BATCH - 10);
  }, 60_000);

  it("captures no streaming delete for a redelivered Delete whose job exists, and hides its status (R32)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    await listen(t.store);
    const notes = [mastodonNote(bob), mastodonNote(bob)];
    const ids: string[] = [];
    for (const note of notes) {
      expect(await t.post(bob, create(bob, note))).toBe(202);
      ids.push((await statusRow(t.store, note.id))!.id);
    }
    await insertJob(t.store, { kind: "delete", key: ids[0]!, actor: bob.uri, at: NOW });
    for (const note of notes) {
      expect(await t.post(bob, remove(bob, note.id))).toBe(202);
    }
    for (const id of ids) {
      expect(await visibility(t.store, id)).not.toEqual([{ withdrawn: 0, visibility: "public" }]);
    }
    expect(await captures(t.store)).toEqual([{ subject: ids[1], account_id: ALICE }]);
  });

  it("leaves an imported parked job’s status shown until a delivery or retry-all reaches it", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const notes = [mastodonNote(bob), mastodonNote(bob)];
    const ids: string[] = [];
    for (const note of notes) {
      expect(await t.post(bob, create(bob, note))).toBe(202);
      const id = (await statusRow(t.store, note.id))!.id;
      ids.push(id);
      await insertJob(t.store, { kind: "delete", key: id, actor: bob.uri, at: NOW, extra: { attempts: 6 } });
    }
    await round(t.store, NOW);
    const shown = [{ withdrawn: 0, visibility: "public" }];
    const hidden = [{ withdrawn: 1, visibility: "direct" }];
    // No round selects them: both stay shown (the exception RES-5 names).
    expect(await visibility(t.store, ids[0]!)).toEqual(shown);
    expect(await visibility(t.store, ids[1]!)).toEqual(shown);
    expect(await t.post(bob, remove(bob, notes[0]!.id))).toBe(202);
    expect(await visibility(t.store, ids[0]!)).toEqual(hidden);
    expect(await job(t.store, "delete", ids[0]!)).toMatchObject({ attempts: 6, done: 0 });
    expect(await visibility(t.store, ids[1]!)).toEqual(shown);
    expect(await t.store.retryParkedJobs(BUILD, {})).toMatchObject({ reset: 2 });
    await round(t.store, NOW);
    expect(await visibility(t.store, ids[1]!)).not.toEqual(shown);
    expect(await job(t.store, "delete", ids[1]!)).toMatchObject({ done: 1 });
  });
});
