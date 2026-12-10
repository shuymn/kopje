import { afterEach, describe, expect, it, vi } from "vitest";

import { DOMAIN_BLOCK_BATCHES_PER_RUN, DOMAIN_BLOCK_WINDOW, runDomainBlockCleanups } from "../src/domain/blocks";
import { runCollectionJobs } from "../src/domain/collection-jobs";
import { handshakeReplayStep } from "../src/domain/handshake-replays";
import { runInboundJobs } from "../src/domain/inbox";
import {
  COLLECTION_JOBS,
  DOMAIN_BLOCK_CLEANUPS,
  HANDSHAKE_REPLAYS,
  type JobTable,
  JOB_RETRY_DELAYS_MS,
  JOB_TABLES,
  MAX_JOB_ATTEMPTS,
  MODERATION_JOBS,
  NOTIFICATION_CLEARS,
  NOTIFICATION_DISMISSALS,
  NOTIFICATION_REQUEST_JOBS,
  QUOTE_REVOCATIONS,
  REJECT_REPLAYS,
  REMOTE_MODERATION_JOBS,
  RETRY_JOBS_LIMIT,
  retryParkedJobs,
  SAFE_MS,
} from "../src/domain/job-attempts";
import { dismissNotificationGroup } from "../src/domain/notification-groups";
import {
  acceptNotificationRequests,
  REQUEST_JOB_WINDOW,
  runNotificationRequestJobs,
} from "../src/domain/notification-requests";
import { clearNotifications } from "../src/domain/notifications";
import { remoteModerationRound } from "../src/domain/remote-suspension";
import { moderationRound, REACH_ROUND, runModerationJobs } from "../src/domain/suspension";
import type { StoreStub } from "../src/platform/store-client";
import type { StoreOperation } from "../src/platform/store-kernel";
import { sha256Hex } from "../src/security/tokens";
import { bearer, json, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { blockDomain, setSeverity, unblockDomain } from "./domain-block-helpers";
import { BUILD } from "./helpers";
import { writtenBy } from "./inbox-store-helpers";
import { failItem } from "./job-item-helpers";
import { plannedRun, scansOf, staleStatistics } from "./read-helpers";
import { act, world } from "./remote-suspension-helpers";
import { community, remoteAccount } from "./status-helpers";

// RES-5, RES-6: each item's batch or round runs in its own savepoint, and one that throws is recorded on its row.

type Key = readonly SqlStorageValue[];
type World = Awaited<ReturnType<typeof community<"alice">>>;

type Family = {
  t: JobTable;
  run: (store: StoreStub, now: number) => Promise<unknown>;
  seed: (w: World, n: number) => Promise<Key[]>;
  finished: (store: StoreStub, key: Key) => Promise<boolean>;
  state: (store: StoreStub, key: Key) => Promise<unknown>;
};

const match = (t: JobTable, alias = "") => t.key.map((column) => `${alias}${column} = ?`).join(" AND ");

const rowOf = async (store: StoreStub, t: JobTable, key: Key) =>
  (await sql<Record<string, SqlStorageValue>>(store, `SELECT * FROM ${t.table} WHERE ${match(t)}`, ...key))[0];

const gone = (t: JobTable) => async (store: StoreStub, key: Key) => (await rowOf(store, t, key)) === undefined;

const rowState = (t: JobTable) => async (store: StoreStub, key: Key) => {
  const row = await rowOf(store, t, key);
  if (row === undefined) {
    return undefined;
  }
  return Object.fromEntries(Object.entries(row).filter(([column]) => column !== "attempts" && column !== "due_at"));
};

async function retryState(store: StoreStub, t: JobTable, key: Key): Promise<[number, number | null]> {
  const [row] = await sql<{ attempts: number; due_at: number | null }>(
    store,
    `SELECT attempts, due_at FROM ${t.table} WHERE ${match(t)}`,
    ...key,
  );
  return [row!.attempts, row!.due_at];
}

const setRetry = (store: StoreStub, t: JobTable, key: Key, attempts: SqlStorageValue, due: SqlStorageValue) =>
  sql(store, `UPDATE ${t.table} SET attempts = ?, due_at = ? WHERE ${match(t)}`, attempts, due, ...key);

const failOn = (store: StoreStub, t: JobTable, key: Key, name: string) =>
  failItem(store, t.table, Object.fromEntries(t.key.map((column, i) => [column, key[i]!])), name);

async function localAccounts(w: World, n: number): Promise<string[]> {
  const ids = [w.users.alice.id];
  for (let i = 1; i < n; i++) {
    const id = `1${String(900 + i).padStart(17, "0")}`;
    await sql(
      w.store,
      "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/l' || ?2, 'l' || ?2, NULL)",
      id,
      i,
    );
    await sql(
      w.store,
      "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'l' || ?2 || '@example.com', X'00', X'00', 'k')",
      id,
      i,
    );
    ids.push(id);
  }
  return ids;
}

const STAGED = 3;

const stage = (store: StoreStub, id: string | number, n: number) =>
  sql(
    store,
    `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?2)
		INSERT INTO moderation_reach (job_id, inbox) SELECT CAST(?1 AS INTEGER), 'https://r' || i || '.example/inbox' FROM k`,
    String(id),
    n,
  );

const count = async (store: StoreStub, query: string, ...params: SqlStorageValue[]) =>
  (await sql(store, query, ...params)).length;

async function notifications(
  store: StoreStub,
  recipient: string,
  from: string,
  group: string | null,
  filtered: number,
): Promise<void> {
  for (const type of ["follow", "follow_request"]) {
    await sql(
      store,
      "INSERT INTO notifications (account_id, type, from_account_id, group_key, filtered) VALUES (?, ?, ?, ?, ?)",
      recipient,
      type,
      from,
      group,
      filtered,
    );
  }
}

const FAMILIES: Record<string, Family> = {
  local_moderation: {
    t: MODERATION_JOBS,
    run: (store, now) => store.runModerationJobs(BUILD, { now }),
    seed: async (w, n) => {
      const keys: Key[] = [];
      for (let i = 0; i < n; i++) {
        const [row] = await sql<{ id: number }>(
          w.store,
          `INSERT INTO moderation_jobs (kind, account_id, generation, phase) VALUES ('suspension', ?, ?, 'write')
					RETURNING id`,
          w.users.alice.id,
          100 + i,
        );
        for (let j = 0; j < STAGED; j++) {
          await sql(
            w.store,
            "INSERT INTO moderation_reach (job_id, inbox) VALUES (?, ?)",
            row!.id,
            `https://r${j}.example/inbox`,
          );
        }
        keys.push([row!.id]);
      }
      return keys;
    },
    finished: gone(MODERATION_JOBS),
    state: async (store, key) => ({
      row: await rowState(MODERATION_JOBS)(store, key),
      staged: await sql(store, "SELECT inbox FROM moderation_reach WHERE job_id = ? ORDER BY inbox", ...key),
    }),
  },
  collection_removals: {
    t: COLLECTION_JOBS,
    run: (store, now) => store.runCollectionJobs(BUILD, { now }),
    seed: async (w, n) => {
      const keys: Key[] = [];
      for (let i = 0; i < n; i++) {
        const [row] = await sql<{ id: number }>(
          w.store,
          "INSERT INTO collection_jobs (account_id, follow_bound, phase) VALUES (?, 0, 'drop') RETURNING id",
          w.users.alice.id,
        );
        for (let j = 0; j < STAGED; j++) {
          await sql(
            w.store,
            "INSERT INTO collection_reach (job_id, inbox) VALUES (?, ?)",
            row!.id,
            `https://r${j}.example/inbox`,
          );
        }
        keys.push([row!.id]);
      }
      return keys;
    },
    finished: gone(COLLECTION_JOBS),
    state: async (store, key) => ({
      row: await rowState(COLLECTION_JOBS)(store, key),
      staged: await sql(store, "SELECT inbox FROM collection_reach WHERE job_id = ? ORDER BY inbox", ...key),
    }),
  },
  remote_moderation: {
    t: REMOTE_MODERATION_JOBS,
    run: (store, now) => store.runModerationJobs(BUILD, { now }),
    seed: async (w, n) => {
      const keys: Key[] = [];
      for (let i = 0; i < n; i++) {
        const r = await remoteAccount(w.store, `r${i}`, "r.example");
        await sql(
          w.store,
          `UPDATE accounts SET suspended_at = '2026-10-01T00:00:00.000Z', suspension_source = 'account',
						inbox_url = uri || '/inbox' WHERE id = ?`,
          r,
        );
        await sql(
          w.store,
          "INSERT INTO follows (account_id, target_account_id, state, uri) VALUES (?, ?, 'accepted', ?)",
          r,
          w.users.alice.id,
          `https://r.example/follows/${i}`,
        );
        const [row] = await sql<{ id: number }>(
          w.store,
          `INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, phase)
					VALUES ('account', ?, 'account', (SELECT max(id) FROM follows), 'follows') RETURNING id`,
          r,
        );
        keys.push([row!.id]);
      }
      return keys;
    },
    finished: gone(REMOTE_MODERATION_JOBS),
    state: async (store, key) => {
      const row = await rowState(REMOTE_MODERATION_JOBS)(store, key);
      return {
        row,
        follows: await sql(
          store,
          "SELECT target_account_id, state FROM follows WHERE account_id = ?",
          row?.subject ?? "",
        ),
      };
    },
  },
  revocations: {
    t: QUOTE_REVOCATIONS,
    run: (store, now) => store.runInboundJobs(BUILD, { now }),
    seed: async (w, n) => {
      const keys: Key[] = [];
      const quoter = await remoteAccount(w.store, "quoter", "q.example");
      for (let i = 0; i < n; i++) {
        const author = await remoteAccount(w.store, `a${i}`, "q.example");
        const [{ uri }] = (await sql<{ uri: string }>(w.store, "SELECT uri FROM accounts WHERE id = ?", author)) as [
          { uri: string },
        ];
        const quoted = `7${String(2 * i).padStart(17, "0")}`;
        const quoting = `7${String(2 * i + 1).padStart(17, "0")}`;
        for (const [id, by] of [
          [quoted, author],
          [quoting, quoter],
        ] as const) {
          await sql(
            w.store,
            `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
						VALUES (?1, 'https://q.example/s/' || ?1, ?2, 'public', '', '2026-10-01T00:00:00.000Z')`,
            id,
            by,
          );
        }
        const stamp = `https://q.example/stamps/${i}`;
        await sql(
          w.store,
          `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, approval_uri, updated_at)
					VALUES (?1, 'https://q.example/s/' || ?2, ?2, ?3, 'pending', ?4, '2026-10-01T00:00:00.000Z')`,
          quoting,
          quoted,
          author,
          stamp,
        );
        await sql(
          w.store,
          "INSERT INTO quote_revocations (authorization, actor_uri, revoked_at, pending) VALUES (?, ?, ?, 1)",
          stamp,
          uri,
          NOW - 1000 + i,
        );
        keys.push([stamp, uri]);
      }
      return keys;
    },
    finished: async (store, key) => (await rowOf(store, QUOTE_REVOCATIONS, key))?.pending === 0,
    state: async (store, key) => ({
      row: await rowState(QUOTE_REVOCATIONS)(store, key),
      quotes: await sql(store, "SELECT status_id, state FROM quotes WHERE approval_uri = ?", key[0]!),
    }),
  },
  domain_block_cleanups: {
    t: DOMAIN_BLOCK_CLEANUPS,
    run: (store, now) => store.runDomainBlockCleanups(BUILD, { now }),
    seed: async (w, n) => {
      const keys: Key[] = [];
      for (let i = 0; i < n; i++) {
        const domain = `d${i}.example`;
        const other = await remoteAccount(w.store, "u", domain);
        await sql(w.store, "UPDATE accounts SET inbox_url = uri || '/inbox' WHERE id = ?", other);
        await sql(
          w.store,
          "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
          w.users.alice.id,
          other,
        );
        const [block] = await sql<{ id: number }>(
          w.store,
          "INSERT INTO domain_blocks (account_id, domain, created_at) VALUES (?, ?, ?) RETURNING id",
          w.users.alice.id,
          domain,
          new Date(NOW).toISOString(),
        );
        await sql(
          w.store,
          `INSERT INTO domain_block_cleanups (domain_block_id, bound, created_at)
					SELECT ?, max(id), ? FROM follows`,
          block!.id,
          NOW - 1000 + i,
        );
        keys.push([block!.id]);
      }
      return keys;
    },
    finished: gone(DOMAIN_BLOCK_CLEANUPS),
    state: async (store, key) => ({
      row: await rowState(DOMAIN_BLOCK_CLEANUPS)(store, key),
      follows: await count(
        store,
        `SELECT 1 FROM follows f JOIN accounts a ON a.id = f.target_account_id
				WHERE a.domain = (SELECT domain FROM domain_blocks WHERE id = ?)`,
        ...key,
      ),
    }),
  },
  notification_requests: {
    t: NOTIFICATION_REQUEST_JOBS,
    run: (store, now) => store.runNotificationRequestJobs(BUILD, { now }),
    seed: async (w, n) => {
      const keys: Key[] = [];
      for (let i = 0; i < n; i++) {
        const from = await remoteAccount(w.store, `n${i}`, "n.example");
        await notifications(w.store, w.users.alice.id, from, null, 1);
        const [row] = await sql<{ id: number }>(
          w.store,
          `INSERT INTO notification_request_jobs (account_id, from_account_id, kind, cursor)
					SELECT ?, ?, 'dismiss', max(id) + 1 FROM notifications RETURNING id`,
          w.users.alice.id,
          from,
        );
        keys.push([row!.id]);
      }
      return keys;
    },
    finished: gone(NOTIFICATION_REQUEST_JOBS),
    state: async (store, key) => ({
      row: await rowState(NOTIFICATION_REQUEST_JOBS)(store, key),
      notifications: await count(
        store,
        "SELECT 1 FROM notifications WHERE from_account_id = (SELECT from_account_id FROM notification_request_jobs WHERE id = ?)",
        ...key,
      ),
    }),
  },
  notification_clears: {
    t: NOTIFICATION_CLEARS,
    run: (store, now) => store.runNotificationRequestJobs(BUILD, { now }),
    seed: async (w, n) => {
      const keys: Key[] = [];
      const from = await remoteAccount(w.store, "csender", "n.example");
      for (const id of await localAccounts(w, n)) {
        await notifications(w.store, id, from, null, 0);
        await sql(
          w.store,
          "INSERT INTO notification_clears (account_id, max_id) SELECT ?1, max(id) FROM notifications WHERE account_id = ?1",
          id,
        );
        keys.push([id]);
      }
      return keys;
    },
    finished: gone(NOTIFICATION_CLEARS),
    state: async (store, key) => ({
      row: await rowState(NOTIFICATION_CLEARS)(store, key),
      notifications: await count(store, "SELECT 1 FROM notifications WHERE account_id = ?", ...key),
    }),
  },
  notification_dismissals: {
    t: NOTIFICATION_DISMISSALS,
    run: (store, now) => store.runNotificationRequestJobs(BUILD, { now }),
    seed: async (w, n) => {
      const keys: Key[] = [];
      for (let i = 0; i < n; i++) {
        const key = [w.users.alice.id, `g${i}`] as const;
        const from = await remoteAccount(w.store, `d${i}`, "n.example");
        await notifications(w.store, w.users.alice.id, from, key[1], 0);
        await sql(
          w.store,
          `INSERT INTO notification_dismissals (account_id, group_key, max_id)
					SELECT ?1, ?2, max(id) FROM notifications WHERE account_id = ?1 AND group_key = ?2`,
          ...key,
        );
        keys.push(key);
      }
      return keys;
    },
    finished: gone(NOTIFICATION_DISMISSALS),
    state: async (store, key) => ({
      row: await rowState(NOTIFICATION_DISMISSALS)(store, key),
      notifications: await count(store, "SELECT 1 FROM notifications WHERE account_id = ? AND group_key = ?", ...key),
    }),
  },
  handshake_replays: {
    t: HANDSHAKE_REPLAYS,
    run: (store, now) => store.runHandshakeReplays(BUILD, { now }),
    seed: async (w, n) => {
      const keys: Key[] = [];
      for (let i = 0; i < n; i++) {
        const target = await remoteAccount(w.store, `h${i}`, "h.example");
        const [edge] = await sql<{ id: string }>(
          w.store,
          `INSERT INTO follows (id, account_id, target_account_id, state, uri)
					VALUES (CAST(? AS INTEGER), ?, ?, 'pending', ?) RETURNING CAST(id AS TEXT) AS id`,
          `8800000000000001${String(i).padStart(2, "0")}`,
          w.users.alice.id,
          target,
          `https://kopje.test/ap/users/alice#follows/h${i}`,
        );
        await sql(w.store, "INSERT INTO handshake_replays (follow_id, check_at) VALUES (?, ?)", edge!.id, NOW - n + i);
        keys.push([edge!.id]);
      }
      return keys;
    },
    finished: gone(HANDSHAKE_REPLAYS),
    state: async (store, key) => ({
      row: await rowState(HANDSHAKE_REPLAYS)(store, key),
      follows: await count(
        store,
        `SELECT 1 FROM outbound_activities WHERE json_extract(body, '$.activity.id') =
					(SELECT uri FROM follows WHERE id = ?)`,
        ...key,
      ),
    }),
  },
  reject_replays: {
    t: REJECT_REPLAYS,
    run: (store, now) => store.runHandshakeReplays(BUILD, { now }),
    seed: async (w, n) => {
      const keys: Key[] = [];
      for (let i = 0; i < n; i++) {
        const follower = await remoteAccount(w.store, `j${i}`, "j.example");
        const [hold] = await sql<{ id: string }>(
          w.store,
          `INSERT INTO reject_replays (id, account_id, follower_id, follow_uri, check_at)
					VALUES (CAST(? AS INTEGER), ?, ?, ?, ?) RETURNING CAST(id AS TEXT) AS id`,
          `8900000000000001${String(i).padStart(2, "0")}`,
          w.users.alice.id,
          follower,
          `https://j.example/follows/j${i}`,
          NOW - n + i,
        );
        keys.push([hold!.id]);
      }
      return keys;
    },
    finished: gone(REJECT_REPLAYS),
    state: async (store, key) => ({
      row: await rowState(REJECT_REPLAYS)(store, key),
      rejects: await count(
        store,
        `SELECT 1 FROM outbound_activities WHERE json_extract(body, '$.activity.type') = 'Reject'
					AND follow_pair = (SELECT follower_id FROM reject_replays WHERE id = ?)`,
        ...key,
      ),
    }),
  },
};

const NAMES = Object.keys(FAMILIES);

const LOGGED = new Set(["event", "family", "outcome", "attempts", "parked", "error", "name", "reason"]);
const LATER = NOW + 10 * 365 * 86_400_000;

function itemLogs() {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const entries = () =>
    [...error.mock.calls, ...warn.mock.calls]
      .map((args) => args[0] as { event?: string; family?: string; parked?: boolean })
      .filter((entry) => typeof entry?.event === "string" && entry.event.startsWith("kopje.jobs.item."));
  const everything = () => JSON.stringify([...error.mock.calls, ...warn.mock.calls]);
  return { entries, everything };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(NAMES)("%s", (name) => {
  const f = FAMILIES[name]!;

  it("parks a permanently failing first item after MAX_JOB_ATTEMPTS while the item behind it finishes", async () => {
    const w = await community(["alice"]);
    const [failing, other] = await f.seed(w, 2);
    await failOn(w.store, f.t, failing!, "test_fail");
    const before = await f.state(w.store, failing!);
    const logs = itemLogs();
    const seen: [number, number | null][] = [];
    let at = NOW;
    for (let i = 0; i < MAX_JOB_ATTEMPTS; i++) {
      await f.run(w.store, at);
      if (i === 0) {
        expect(await f.finished(w.store, other!)).toBe(true);
      }
      const state = await retryState(w.store, f.t, failing!);
      seen.push([state[0], state[1] === null ? null : state[1] - at]);
      at = state[1] ?? at;
    }
    expect(seen).toEqual([...JOB_RETRY_DELAYS_MS.map((ms, i) => [i + 1, ms]), [MAX_JOB_ATTEMPTS, null]]);
    expect(await f.state(w.store, failing!)).toEqual(before);
    expect(await f.finished(w.store, failing!)).toBe(false);
    expect(logs.entries()).toEqual([
      ...Array.from({ length: MAX_JOB_ATTEMPTS }, (_, i): unknown =>
        expect.objectContaining({
          event: "kopje.jobs.item.failed",
          family: f.t.family,
          outcome: "error",
          attempts: i + 1,
          parked: i + 1 === MAX_JOB_ATTEMPTS,
        }),
      ),
      { event: "kopje.jobs.item.parked", family: f.t.family },
    ]);
    // DATA-5: the logs name the family, the outcome and the error's class, never the item.
    for (const entry of logs.entries()) {
      expect(
        Object.keys(entry).every((field) => LOGGED.has(field)),
        JSON.stringify(entry),
      ).toBe(true);
    }
    for (const value of failing!.filter((v) => typeof v === "string")) {
      expect(logs.everything()).not.toContain(value);
    }
    expect(await f.run(w.store, LATER)).toMatchObject({ pending: false });
    expect(await retryState(w.store, f.t, failing!)).toEqual([MAX_JOB_ATTEMPTS, null]);
    expect(logs.entries()).toHaveLength(MAX_JOB_ATTEMPTS + 1);
  });

  it("runs imported retry states as stored, and the CHECKs refuse every other pair", async () => {
    const w = await community(["alice"]);
    const keys = await f.seed(w, 4);
    const states: [number, number | null][] = [
      [5, NOW - 1],
      [6, null],
      [0, null],
      [3, SAFE_MS],
    ];
    for (const [i, key] of keys.entries()) {
      await setRetry(w.store, f.t, key, ...states[i]!);
      await failOn(w.store, f.t, key, `test_fail_${i}`);
    }
    itemLogs();
    await f.run(w.store, NOW);
    expect(await Promise.all(keys.map((key) => retryState(w.store, f.t, key)))).toEqual([
      [6, null],
      [6, null],
      [1, NOW + JOB_RETRY_DELAYS_MS[0]!],
      [3, SAFE_MS],
    ]);
    for (const i of keys.keys()) {
      await sql(w.store, `DROP TRIGGER test_fail_${i}_u`);
      await sql(w.store, `DROP TRIGGER test_fail_${i}_d`);
    }
    const fresh = keys[2]!;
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
      await expect(setRetry(w.store, f.t, fresh, attempts, due), JSON.stringify([attempts, due])).rejects.toThrow(
        /CHECK constraint failed/,
      );
    }
    await expect(setRetry(w.store, f.t, fresh, null, null)).rejects.toThrow(/NOT NULL constraint failed/);
    for (const [attempts, due] of [
      [0, null],
      [1, 0],
      [5, SAFE_MS],
      [6, null],
    ] as [number, number | null][]) {
      await setRetry(w.store, f.t, fresh, attempts, due);
    }
  });
});

describe("a new decision on a parked job", () => {
  const remoteJob = async (store: StoreStub, subject: string) =>
    (
      await sql<{ phase: string; attempts: number; due_at: number | null }>(
        store,
        "SELECT phase, attempts, due_at FROM remote_moderation_jobs WHERE subject = ?",
        subject,
      )
    )[0];

  async function drain(store: StoreStub): Promise<void> {
    for (let i = 0; i < 20; i++) {
      if (!(await store.runModerationJobs(BUILD, { now: NOW })).pending) {
        return;
      }
    }
    throw new Error("the moderation jobs did not finish");
  }

  it("makes a parked account job fresh when the admin suspends the account again", async () => {
    const w = await world();
    const store = w.h.store;
    const r = await remoteAccount(store, "r", "r.example");
    expect(await act(w, r, { type: "suspend" })).toMatchObject({ status: 200 });
    await sql(store, "UPDATE remote_moderation_jobs SET attempts = 6, due_at = NULL WHERE subject = ?", r);
    expect(await store.runModerationJobs(BUILD, { now: NOW })).toMatchObject({ pending: false });
    expect(await remoteJob(store, r)).toEqual({ phase: "reports", attempts: 6, due_at: null });
    expect(await act(w, r, { type: "suspend" })).toMatchObject({ status: 200 });
    expect(await remoteJob(store, r)).toEqual({ phase: "reports", attempts: 0, due_at: null });
    await drain(store);
    expect(await remoteJob(store, r)).toBeUndefined();
  });

  it("makes a parked domain job fresh at a transition, and keeps it parked through a change that is none", async () => {
    const w = await world();
    const store = w.h.store;
    const block = await blockDomain(store, "d.example");
    await sql(store, "UPDATE remote_moderation_jobs SET attempts = 6, due_at = NULL WHERE kind = 'domain'");
    await setSeverity(store, block.id, "suspend");
    expect(await remoteJob(store, "")).toEqual({ phase: "clear", attempts: 6, due_at: null });
    expect(await store.runModerationJobs(BUILD, { now: NOW })).toMatchObject({ pending: false });
    await unblockDomain(store, block.id);
    expect(await remoteJob(store, "")).toEqual({ phase: "clear", attempts: 0, due_at: null });
    await drain(store);
    expect(await remoteJob(store, "")).toBeUndefined();
  });
});

describe("a due retry that runs through (RES-5)", () => {
  it.each([
    [
      "remote_moderation",
      async (w: World) => {
        const r = await remoteAccount(w.store, "r", "r.example");
        await sql(w.store, "UPDATE accounts SET suspended_at = ?, suspension_source = 'account' WHERE id = ?", "x", r);
        const [row] = await sql<{ id: number }>(
          w.store,
          `INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, phase)
					VALUES ('account', ?, 'account', 0, 'reports') RETURNING id`,
          r,
        );
        return [row!.id] as Key;
      },
      (store: StoreStub) => writtenBy(store, (db) => remoteModerationRound(db, NOW)),
    ],
    [
      "domain_block_cleanups",
      async (w: World) => {
        const [block] = await sql<{ id: number }>(
          w.store,
          "INSERT INTO domain_blocks (account_id, domain, created_at) VALUES (?, 'd.example', '') RETURNING id",
          w.users.alice.id,
        );
        await sql(
          w.store,
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO accounts (id, uri, username, domain)
					SELECT printf('5%017d', i), 'https://o.example/u/' || i, 'o' || i, 'o.example' FROM n`,
          DOMAIN_BLOCK_BATCHES_PER_RUN * DOMAIN_BLOCK_WINDOW + 1,
        );
        await sql(
          w.store,
          "INSERT INTO follows (account_id, target_account_id, state) SELECT id, ?, 'accepted' FROM accounts WHERE domain = 'o.example'",
          w.users.alice.id,
        );
        await sql(
          w.store,
          "INSERT INTO domain_block_cleanups (domain_block_id, bound, created_at) SELECT ?, max(id), 0 FROM follows",
          block!.id,
        );
        return [block!.id] as Key;
      },
      (store: StoreStub) => FAMILIES.domain_block_cleanups!.run(store, NOW),
    ],
  ] as const)("%s", async (name, seed, run) => {
    const f = FAMILIES[name]!;
    const w = await community(["alice"]);
    const key = await seed(w);
    await setRetry(w.store, f.t, key, 3, NOW - 1);
    const before = await f.state(w.store, key);
    await run(w.store);
    expect(await f.state(w.store, key)).not.toEqual(before);
    expect(await retryState(w.store, f.t, key)).toEqual([0, null]);
  });
});

describe("retry-all over every job table (RES-5)", () => {
  it("makes the failing rows of every table fresh, RETRY_JOBS_LIMIT a call in JOB_TABLES order, keeping their state", async () => {
    const w = await community(["alice"]);
    const PER = 15;
    const keys = new Map<JobTable, Key[]>();
    for (const name of NAMES) {
      keys.set(FAMILIES[name]!.t, await FAMILIES[name]!.seed(w, PER));
    }
    await sql(
      w.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO inbound_jobs (kind, key, actor_uri, created_at) SELECT 'delete', printf('9%017d', i), 'https://x.example/u', i FROM n`,
      PER,
    );
    const tables = JOB_TABLES.map((t) => t.table);
    for (const table of tables) {
      const n = table === "quote_revocations" ? "revoked_at" : table === "inbound_jobs" ? "created_at" : "rowid";
      await sql(
        w.store,
        `UPDATE ${table} SET attempts = CASE WHEN ${n} % 2 = 0 THEN 6 ELSE 2 END,
					due_at = CASE WHEN ${n} % 2 = 0 THEN NULL ELSE ?1 + ${n} % 1000 END`,
        NOW + 3_600_000,
      );
    }
    const counts = async () =>
      Object.fromEntries(
        await Promise.all(
          tables.map(
            async (table) =>
              [
                table,
                (await sql<{ n: number }>(w.store, `SELECT count(*) AS n FROM ${table} WHERE attempts > 0`))[0]!.n,
              ] as const,
          ),
        ),
      );
    const before = await Promise.all(
      NAMES.map(async (name) => {
        const f = FAMILIES[name]!;
        return Promise.all(keys.get(f.t)!.map((key) => f.state(w.store, key)));
      }),
    );
    expect(Object.values(await counts())).toEqual(tables.map(() => PER));
    expect(await w.store.retryParkedJobs(BUILD, {})).toEqual({ reset: RETRY_JOBS_LIMIT, more: true });
    expect(Object.values(await counts())).toEqual([
      0,
      0,
      0,
      0,
      0,
      0,
      PER - (RETRY_JOBS_LIMIT - 6 * PER),
      PER,
      PER,
      PER,
      PER,
    ]);
    expect(await w.store.retryParkedJobs(BUILD, {})).toEqual({ reset: 11 * PER - RETRY_JOBS_LIMIT, more: false });
    expect(Object.values(await counts())).toEqual(tables.map(() => 0));
    expect(await w.store.retryParkedJobs(BUILD, {})).toEqual({ reset: 0, more: false });
    expect(
      await Promise.all(
        NAMES.map(async (name) => {
          const f = FAMILIES[name]!;
          return Promise.all(keys.get(f.t)!.map((key) => f.state(w.store, key)));
        }),
      ),
    ).toEqual(before);
  });
});

describe("the seeks under stale statistics (RES-7)", () => {
  const PARKED = "CASE WHEN i <= ?1 THEN 6 ELSE 3 END";
  const DUE = "CASE WHEN i <= ?1 THEN NULL ELSE ?3 + 3600000 END";
  const N = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2 * ?1)`;
  const GROW: Record<string, readonly string[]> = {
    revocations: [
      `${N} INSERT INTO quote_revocations (authorization, actor_uri, revoked_at, pending, attempts, due_at)
			SELECT 'https://p.example/s/' || i, 'https://p.example/u', i, 1, ${PARKED}, ${DUE} FROM n WHERE ?2 = ?2`,
    ],
    domain_block_cleanups: [
      `${N} INSERT INTO domain_blocks (id, account_id, domain, created_at)
			SELECT 100000 + i, ?2, 'g' || i || '.example', '' FROM n WHERE ?3 = ?3`,
      `${N} INSERT INTO domain_block_cleanups (domain_block_id, bound, created_at, attempts, due_at)
			SELECT 100000 + i, 0, i, ${PARKED}, ${DUE} FROM n WHERE ?2 = ?2`,
    ],
    notification_requests: [
      `${N} INSERT INTO accounts (id, uri, username, domain)
			SELECT printf('6%017d', i), 'https://p.example/u/' || i, 'p' || i, 'p.example' FROM n WHERE ?2 = ?2 AND ?3 = ?3`,
      `${N} INSERT INTO notification_request_jobs (account_id, from_account_id, kind, cursor, attempts, due_at)
			SELECT ?2, printf('6%017d', i), 'dismiss', 0, ${PARKED}, ${DUE} FROM n`,
    ],
    notification_clears: [
      `${N} INSERT INTO accounts (id, uri, username, domain)
			SELECT printf('2%017d', i), 'https://kopje.test/ap/users/p' || i, 'p' || i, NULL FROM n WHERE ?2 = ?2 AND ?3 = ?3`,
      `${N} INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
			SELECT printf('2%017d', i), 'p' || i || '@example.com', X'00', X'00', 'k' FROM n WHERE ?2 = ?2 AND ?3 = ?3`,
      `${N} INSERT INTO notification_clears (account_id, max_id, attempts, due_at)
			SELECT printf('2%017d', i), 0, ${PARKED}, ${DUE} FROM n WHERE ?2 = ?2`,
    ],
    notification_dismissals: [
      `${N} INSERT INTO notification_dismissals (account_id, group_key, max_id, attempts, due_at)
			SELECT ?2, 'pg' || i, 0, ${PARKED}, ${DUE} FROM n`,
    ],
    local_moderation: [
      `${N} INSERT INTO moderation_jobs (kind, account_id, generation, phase, attempts, due_at)
			SELECT 'tokens', ?2, 1000 + i, 'tokens', ${PARKED}, ${DUE} FROM n`,
    ],
    remote_moderation: [
      `${N} INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, phase, attempts, due_at)
			SELECT 'account', 'p' || i, 'account', 0, 'follows', ${PARKED}, ${DUE} FROM n WHERE ?2 = ?2`,
    ],
    collection_removals: [
      `${N} INSERT INTO collection_jobs (account_id, follow_bound, phase, attempts, due_at)
			SELECT ?2, 0, 'drop', ${PARKED}, ${DUE} FROM n`,
    ],
    handshake_replays: [
      `${N} INSERT INTO accounts (id, uri, username, domain)
			SELECT printf('7%017d', i), 'https://q.example/u/' || i, 'q' || i, 'q.example' FROM n WHERE ?2 = ?2 AND ?3 = ?3`,
      `${N} INSERT INTO follows (id, account_id, target_account_id, state, uri)
			SELECT 700000 + i, ?2, printf('7%017d', i), 'pending', 'https://kopje.test/f/' || i FROM n WHERE ?3 = ?3`,
      `${N} INSERT INTO handshake_replays (follow_id, check_at, attempts, due_at)
			SELECT 700000 + i, 0, ${PARKED}, ${DUE} FROM n WHERE ?2 = ?2`,
    ],
    reject_replays: [
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 100)
			INSERT INTO accounts (id, uri, username, domain)
			SELECT printf('5%017d', i), 'https://kopje.test/ap/users/k' || i, 'k' || i, NULL FROM k WHERE ?1 = ?1 AND ?2 = ?2 AND ?3 = ?3`,
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 100)
			INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
			SELECT printf('5%017d', i), 'k' || i || '@example.com', X'00', X'00', 'k' FROM k WHERE ?1 = ?1 AND ?2 = ?2 AND ?3 = ?3`,
      `${N} INSERT INTO accounts (id, uri, username, domain)
			SELECT printf('7%017d', i), 'https://q.example/u/' || i, 'q' || i, 'q.example' FROM n WHERE ?2 = ?2 AND ?3 = ?3`,
      `${N} INSERT INTO reject_replays (account_id, follower_id, follow_uri, check_at, attempts, due_at)
			SELECT printf('5%017d', i % 100 + 1), printf('7%017d', i), 'https://q.example/f/' || i, 0, ${PARKED}, ${DUE}
			FROM n WHERE ?2 = ?2`,
    ],
  };
  const handshakeRound: StoreOperation<{ now: number }, unknown> = {
    kind: "write",
    run: (sql, input, savepoint) => {
      for (let i = 0; i < 4; i++) {
        handshakeReplayStep.run(sql, input, savepoint);
      }
    },
  };
  const OPERATIONS: Record<string, StoreOperation<{ now: number }, unknown>> = {
    revocations: runInboundJobs,
    domain_block_cleanups: runDomainBlockCleanups,
    notification_requests: runNotificationRequestJobs,
    notification_clears: runNotificationRequestJobs,
    notification_dismissals: runNotificationRequestJobs,
    local_moderation: runModerationJobs,
    remote_moderation: runModerationJobs,
    collection_removals: runCollectionJobs,
    handshake_replays: handshakeRound,
    reject_replays: handshakeRound,
  };
  const PER_STATE = 5000;

  it.each(NAMES)(
    "%s: reads its next item, the retry walk and its keys by their indexes with 10,000 failing rows",
    async (name) => {
      const f = FAMILIES[name]!;
      const table = f.t.table;
      const w = await community(["alice"]);
      const items = await f.seed(w, 4);
      for (const key of items.slice(0, 2)) {
        await setRetry(w.store, f.t, key, 1, NOW - 1);
      }
      const credential = { tokenHash: await sha256Hex(w.users.alice.token), scope: "write" as const, now: NOW };
      let retry: Awaited<ReturnType<typeof plannedRun>>["plans"] = [];
      const { after } = await staleStatistics(w, {
        grow: async () => {
          for (const statement of GROW[name]!) {
            await sql(w.store, statement, PER_STATE, w.users.alice.id, NOW);
          }
        },
        capture: async (phase) => {
          if (phase === "before") {
            return [];
          }
          const pattern = new RegExp(`\\b${table}\\b`);
          const operation = OPERATIONS[name];
          if (operation === undefined) {
            throw new Error(`no operation for ${name}`);
          }
          const plans = [];
          for (let i = 0; i < 2; i++) {
            plans.push(...(await plannedRun(w, pattern, operation, { now: NOW }, true)).plans);
          }
          if (name === "notification_requests") {
            const input = { credential, ids: ["1"], now: NOW };
            plans.push(...(await plannedRun(w, pattern, acceptNotificationRequests, input, true)).plans);
          } else if (name === "notification_clears") {
            plans.push(...(await plannedRun(w, pattern, clearNotifications, { credential }, true)).plans);
          } else if (name === "notification_dismissals") {
            const input = { credential, groupKey: "pg1" };
            plans.push(...(await plannedRun(w, pattern, dismissNotificationGroup, input, true)).plans);
          }
          retry = (await plannedRun(w, pattern, retryParkedJobs, {}, true)).plans;
          plans.push(...retry);
          return plans;
        },
      });
      for (const key of items) {
        expect(await f.finished(w.store, key)).toBe(true);
      }
      for (const statement of after) {
        const scans = scansOf(statement.plan, [table, "j", "c"]).filter(
          (detail) => !new RegExp(`USING (?:COVERING )?INDEX ${table}_(?:fresh|failing)\\b`).test(detail),
        );
        expect(scans, statement.query).toEqual([]);
      }
      const seeks = after.filter(
        (s) =>
          s.query.includes(`INDEXED BY ${table}_`) &&
          /^\s*SELECT/.test(s.query) &&
          !s.query.startsWith("SELECT CAST(rowid AS TEXT) AS r"),
      );
      expect(seeks.some((s) => s.query.includes(`${table}_fresh`))).toBe(true);
      expect(seeks.some((s) => s.query.includes("due_at <= ?1"))).toBe(true);
      for (const seek of seeks) {
        expect(seek.rows, `${seek.query} ${seek.plan.join(" | ")}`).toBeLessThanOrEqual(2);
      }
      const walk = retry.filter(
        (s) =>
          s.query.startsWith(`UPDATE ${table} SET attempts = 0, due_at = NULL WHERE`) ||
          s.query.startsWith(`SELECT CAST(rowid AS TEXT) AS r FROM ${table} INDEXED BY ${table}_failing`),
      );
      expect(walk.length).toBeGreaterThan(0);
      expect(walk.reduce((sum, statement) => sum + statement.rows, 0)).toBeLessThanOrEqual(5 * RETRY_JOBS_LIMIT);
    },
    180_000,
  );
});

describe("job ids past 2^53 (DATA-6)", () => {
  const TWO_53 = "9007199254740992";
  const NEXT = "9007199254740993";
  const attemptsOf = async (store: StoreStub, table: string, id: string) =>
    (await sql<{ attempts: number }>(store, `SELECT attempts FROM ${table} WHERE id = CAST(? AS INTEGER)`, id))[0]
      ?.attempts;

  it("makes exactly the failing rows fresh, and retry-all ends", async () => {
    const w = await community(["alice"]);
    for (const id of [TWO_53, NEXT]) {
      await sql(
        w.store,
        `INSERT INTO remote_moderation_jobs (id, kind, subject, mode, follow_bound, phase, attempts)
				VALUES (CAST(?1 AS INTEGER), 'account', 's' || ?1, 'account', 0, 'follows', 0)`,
        id,
      );
    }
    await sql(w.store, "UPDATE remote_moderation_jobs SET attempts = 6 WHERE id = CAST(? AS INTEGER)", NEXT);
    expect(await w.store.retryParkedJobs(BUILD, {})).toEqual({ reset: 1, more: false });
    expect(await attemptsOf(w.store, "remote_moderation_jobs", NEXT)).toBe(0);
    expect(await attemptsOf(w.store, "remote_moderation_jobs", TWO_53)).toBe(0);
  });

  it("records a failed round on its own job, next to 2^53", async () => {
    const w = await community(["alice"]);
    for (const id of [TWO_53, NEXT]) {
      await sql(
        w.store,
        `INSERT INTO moderation_jobs (id, kind, account_id, generation, phase)
				VALUES (CAST(?1 AS INTEGER), 'suspension', ?2, CAST(substr(?1, -3) AS INTEGER), 'write')`,
        id,
        w.users.alice.id,
      );
      await stage(w.store, id, 4 * REACH_ROUND);
    }
    await failOn(w.store, MODERATION_JOBS, [NEXT], "test_big");
    itemLogs();
    await w.store.runModerationJobs(BUILD, { now: NOW });
    expect(await attemptsOf(w.store, "moderation_jobs", NEXT)).toBe(1);
    expect(await attemptsOf(w.store, "moderation_jobs", TWO_53)).toBe(0);
  });

  it("runs a bulk answer’s job after an imported one of 2^53", async () => {
    const w = await community(["alice"]);
    const { alice } = w.users;
    const imported = await remoteAccount(w.store, "imported", "n.example");
    const sender = await remoteAccount(w.store, "sender", "n.example");
    await notifications(w.store, alice.id, imported, null, 1);
    await notifications(w.store, alice.id, sender, null, 1);
    await sql(
      w.store,
      `INSERT INTO notification_request_jobs (id, account_id, from_account_id, kind, cursor, attempts, due_at)
			SELECT CAST(? AS INTEGER), ?, ?, 'accept', max(id) + 1, 2, ? FROM notifications`,
      TWO_53,
      alice.id,
      imported,
      NOW + 3_600_000,
    );
    const [request] = await sql<{ id: string }>(
      w.store,
      `INSERT INTO notification_requests (account_id, from_account_id, notifications_count) VALUES (?, ?, 2)
			RETURNING CAST(id AS TEXT) AS id`,
      alice.id,
      sender,
    );
    const answered = await w.request(
      "/api/v1/notifications/requests/accept",
      bearer(alice.token, json({ id: [request!.id] })),
    );
    expect(answered.status).toBe(200);
    const filtered = (from: string) =>
      sql(w.store, "SELECT filtered FROM notifications WHERE from_account_id = ? ORDER BY id", from);
    expect(await filtered(sender)).toEqual([{ filtered: 0 }, { filtered: 0 }]);
    expect(await filtered(imported)).toEqual([{ filtered: 1 }, { filtered: 1 }]);
    expect(
      await sql(w.store, "SELECT CAST(id AS TEXT) AS id, attempts FROM notification_request_jobs ORDER BY id"),
    ).toEqual([{ id: TWO_53, attempts: 2 }]);
  });

  it("records a failed first cleanup batch of a block on its own cleanup, next to 2^53", async () => {
    const w = await community(["alice"]);
    const { alice } = w.users;
    const other = await remoteAccount(w.store, "u", "new.example");
    await sql(
      w.store,
      "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
      alice.id,
      other,
    );
    await sql(
      w.store,
      "INSERT INTO domain_blocks (id, account_id, domain, created_at) VALUES (CAST(? AS INTEGER), ?, 'old.example', '')",
      TWO_53,
      alice.id,
    );
    await sql(
      w.store,
      `INSERT INTO domain_block_cleanups (domain_block_id, bound, created_at, attempts, due_at)
			VALUES (CAST(? AS INTEGER), 0, 0, 2, ?)`,
      TWO_53,
      NOW + 3_600_000,
    );
    await failOn(w.store, DOMAIN_BLOCK_CLEANUPS, [NEXT], "test_big");
    itemLogs();
    const blocked = await w.request("/api/v1/domain_blocks", bearer(alice.token, json({ domain: "new.example" })));
    expect(blocked.status).toBe(200);
    expect(
      await sql(
        w.store,
        "SELECT CAST(domain_block_id AS TEXT) AS id, attempts FROM domain_block_cleanups ORDER BY domain_block_id",
      ),
    ).toEqual([
      { id: TWO_53, attempts: 2 },
      { id: NEXT, attempts: 1 },
    ]);
  });

  it("ends a cleanup over follow ids past 2^53, in a round and in the request", async () => {
    const w = await community(["alice"]);
    const { alice } = w.users;
    const other = await remoteAccount(w.store, "u", "far.example");
    const PLUS = (n: bigint) => String(9007199254740992n + n);
    await sql(
      w.store,
      "INSERT INTO follows (id, account_id, target_account_id, state) VALUES (CAST(? AS INTEGER), ?, ?, 'accepted')",
      PLUS(1n),
      alice.id,
      other,
    );
    const [block] = await sql<{ id: number }>(
      w.store,
      "INSERT INTO domain_blocks (account_id, domain, created_at) VALUES (?, 'far.example', '') RETURNING id",
      alice.id,
    );
    await sql(
      w.store,
      `INSERT INTO domain_block_cleanups (domain_block_id, bound, cursor, created_at)
			VALUES (?, CAST(? AS INTEGER), CAST(? AS INTEGER), 0)`,
      block!.id,
      PLUS(4n),
      TWO_53,
    );
    const follows = () => sql(w.store, "SELECT 1 FROM follows WHERE account_id = ?", alice.id);
    expect(await w.store.runDomainBlockCleanups(BUILD, { now: NOW })).toMatchObject({ pending: false });
    expect(await follows()).toEqual([]);
    expect(await sql(w.store, "SELECT 1 FROM domain_block_cleanups")).toEqual([]);
    const another = await remoteAccount(w.store, "v", "near.example");
    await sql(
      w.store,
      "INSERT INTO follows (id, account_id, target_account_id, state) VALUES (CAST(? AS INTEGER), ?, ?, 'accepted')",
      PLUS(3n),
      alice.id,
      another,
    );
    const blocked = await w.request("/api/v1/domain_blocks", bearer(alice.token, json({ domain: "near.example" })));
    expect(blocked.status).toBe(200);
    expect(await follows()).toEqual([]);
    expect(await sql(w.store, "SELECT 1 FROM domain_block_cleanups")).toEqual([]);
  });

  it("ends every follow of a cleanup over a window ending at an id a number rounds up", async () => {
    const w = await community(["alice"]);
    const { alice } = w.users;
    const COUNT = DOMAIN_BLOCK_WINDOW + 1;
    await sql(
      w.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO accounts (id, uri, username, domain)
			SELECT printf('5%017d', i), 'https://wide.example/u/' || i, 'w' || i, 'wide.example' FROM n`,
      COUNT,
    );
    await sql(
      w.store,
      `INSERT INTO follows (id, account_id, target_account_id, state)
			SELECT CAST(?1 AS INTEGER) + 3 + CAST(substr(id, 2) AS INTEGER), ?2, id, 'accepted' FROM accounts
			WHERE domain = 'wide.example'`,
      TWO_53,
      alice.id,
    );
    const left = () => sql(w.store, "SELECT CAST(id AS TEXT) AS id FROM follows WHERE account_id = ?", alice.id);
    const blocked = await w.request("/api/v1/domain_blocks", bearer(alice.token, json({ domain: "wide.example" })));
    expect(blocked.status).toBe(200);
    expect(await left()).toEqual([{ id: String(9007199254740992n + 504n) }]);
    expect(await sql(w.store, "SELECT CAST(cursor AS TEXT) AS cursor FROM domain_block_cleanups")).toEqual([
      { cursor: String(9007199254740992n + 503n) },
    ]);
    await w.store.runDomainBlockCleanups(BUILD, { now: NOW });
    expect(await left()).toEqual([]);
    expect(await sql(w.store, "SELECT 1 FROM domain_block_cleanups")).toEqual([]);
  }, 60_000);

  it("accepts a request whose sender’s newest notification is at 2^53", async () => {
    const w = await community(["alice"]);
    const { alice } = w.users;
    const sender = await remoteAccount(w.store, "a", "n.example");
    await sql(
      w.store,
      `INSERT INTO notifications (id, account_id, type, from_account_id, filtered)
			VALUES (CAST(? AS INTEGER), ?, 'follow', ?, 1)`,
      TWO_53,
      alice.id,
      sender,
    );
    const [request] = await sql<{ id: string }>(
      w.store,
      `INSERT INTO notification_requests (account_id, from_account_id, notifications_count) VALUES (?, ?, 1)
			RETURNING CAST(id AS TEXT) AS id`,
      alice.id,
      sender,
    );
    const answered = await w.request(
      `/api/v1/notifications/requests/${request!.id}/accept`,
      bearer(alice.token, json({})),
    );
    expect(answered.status).toBe(200);
    expect(await sql(w.store, "SELECT filtered FROM notifications WHERE from_account_id = ?", sender)).toEqual([
      { filtered: 0 },
    ]);
  });

  it("runs an imported request job whose cursor is 2^53 + 1 in a round", async () => {
    const w = await community(["alice"]);
    const { alice } = w.users;
    const sender = await remoteAccount(w.store, "a", "n.example");
    await sql(
      w.store,
      `INSERT INTO notifications (id, account_id, type, from_account_id, filtered)
			VALUES (CAST(? AS INTEGER), ?, 'follow', ?, 1)`,
      TWO_53,
      alice.id,
      sender,
    );
    await sql(
      w.store,
      `INSERT INTO notification_request_jobs (account_id, from_account_id, kind, cursor)
			VALUES (?, ?, 'dismiss', CAST(? AS INTEGER))`,
      alice.id,
      sender,
      NEXT,
    );
    expect(await w.store.runNotificationRequestJobs(BUILD, { now: NOW })).toMatchObject({ pending: false });
    expect(await sql(w.store, "SELECT 1 FROM notifications WHERE from_account_id = ?", sender)).toEqual([]);
    expect(await sql(w.store, "SELECT 1 FROM notification_request_jobs")).toEqual([]);
  });

  it("answers a request whose sender’s notifications pass 2^53, and clears them", async () => {
    const w = await community(["alice"]);
    const { alice } = w.users;
    const senders = [await remoteAccount(w.store, "a", "n.example"), await remoteAccount(w.store, "d", "n.example")];
    const requests: string[] = [];
    for (const [i, sender] of senders.entries()) {
      await sql(
        w.store,
        `INSERT INTO notifications (id, account_id, type, from_account_id, filtered)
				VALUES (CAST(? AS INTEGER), ?, 'follow', ?, 1)`,
        String(9007199254740993n + 2n * BigInt(i)),
        alice.id,
        sender,
      );
      const [row] = await sql<{ id: string }>(
        w.store,
        `INSERT INTO notification_requests (account_id, from_account_id, notifications_count) VALUES (?, ?, 1)
				RETURNING CAST(id AS TEXT) AS id`,
        alice.id,
        sender,
      );
      requests.push(row!.id);
    }
    const answer = (id: string, how: string) =>
      w.request(`/api/v1/notifications/requests/${id}/${how}`, bearer(alice.token, json({})));
    expect((await answer(requests[0]!, "accept")).status).toBe(200);
    expect((await answer(requests[1]!, "dismiss")).status).toBe(200);
    const stored = () =>
      sql(
        w.store,
        "SELECT CAST(id AS TEXT) AS id, filtered FROM notifications WHERE account_id = ? ORDER BY id",
        alice.id,
      );
    expect(await stored()).toEqual([{ id: NEXT, filtered: 0 }]);
    expect(await sql(w.store, "SELECT 1 FROM notification_request_jobs")).toEqual([]);
    await sql(
      w.store,
      "INSERT INTO notifications (id, account_id, type, from_account_id) VALUES (CAST(? AS INTEGER), ?, 'mention', ?)",
      String(9007199254740992n + 5n),
      alice.id,
      senders[1]!,
    );
    expect((await w.request("/api/v1/notifications/clear", bearer(alice.token, json({})))).status).toBe(200);
    expect(await stored()).toEqual([]);
    expect(await sql(w.store, "SELECT 1 FROM notification_clears")).toEqual([]);
  });
});

describe("cursors and bounds past 2^53 in the moderation and notification jobs (DATA-6)", () => {
  const INT64_MAX = "9223372036854775807";
  const big = (n: number) => String(4611686018427387904n + BigInt(n));
  const inboxes = async (store: StoreStub) =>
    (
      await sql<{ inbox: string }>(
        store,
        `SELECT json_extract(t.value, '$.inbox') AS inbox FROM outbound_targets o, json_each(o.targets) t
				UNION SELECT inbox_url FROM deliveries ORDER BY 1`,
      )
    ).map((row) => row.inbox);
  const remote = async (store: StoreStub, name: string, host: string) => {
    const id = await remoteAccount(store, name, host);
    await sql(
      store,
      "UPDATE accounts SET inbox_url = 'https://' || ? || '/inbox/' || ?, shared_inbox_url = NULL WHERE id = ?",
      host,
      name,
      id,
    );
    return { id, inbox: `https://${host}/inbox/${name}` };
  };
  const follow = (store: StoreStub, id: string, from: string, to: string) =>
    sql(
      store,
      "INSERT INTO follows (id, account_id, target_account_id, state) VALUES (CAST(? AS INTEGER), ?, ?, 'accepted')",
      id,
      from,
      to,
    );
  async function drain(store: StoreStub): Promise<void> {
    for (let i = 0; i < 30; i++) {
      if (!(await store.runModerationJobs(BUILD, { now: NOW })).pending) {
        return;
      }
    }
    throw new Error("the moderation jobs did not finish");
  }

  it("stages a full page of followers past 2^62 and moves on to the next", async () => {
    const w = await world();
    const store = w.h.store;
    await sql(
      store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO accounts (id, uri, username, domain, inbox_url)
			SELECT printf('5%017d', i), 'https://p' || i || '.example/u', 'p', 'p' || i || '.example',
				'https://p' || i || '.example/inbox' FROM n`,
      REACH_ROUND + 1,
    );
    await sql(
      store,
      `INSERT INTO follows (id, account_id, target_account_id, state)
			SELECT CAST(?1 AS INTEGER) + CAST(substr(id, 2) AS INTEGER), id, ?2, 'accepted' FROM accounts WHERE id GLOB '5*'`,
      big(523),
      w.alice.id,
    );
    expect(await act(w, w.alice.id, { type: "suspend" })).toMatchObject({ status: 200 });
    await drain(store);
    expect((await inboxes(store)).filter((inbox) => inbox.endsWith(".example/inbox"))).toHaveLength(REACH_ROUND + 1);
  }, 60_000);

  it("reaches the followers and follows up to the frozen bound, and none past it, next to it", async () => {
    const w = await world();
    const store = w.h.store;
    // At the suspension the newest follow is 2^62 + 1, a follower's; then alice follows x at 2^62 + 2 and y follows her
    // at 2^62 + 3, past the bound, which a number reads as equal to it.
    const before = await remote(store, "f", "f.example");
    await follow(store, big(1), before.id, w.alice.id);
    expect(await act(w, w.alice.id, { type: "suspend" })).toMatchObject({ status: 200 });
    const followed = await remote(store, "x", "x.example");
    const after = await remote(store, "y", "y.example");
    await follow(store, big(2), w.alice.id, followed.id);
    await follow(store, big(3), after.id, w.alice.id);
    await drain(store);
    const reached = await inboxes(store);
    expect(reached).toContain(before.inbox);
    expect(reached).not.toContain(followed.inbox);
    expect(reached).not.toContain(after.inbox);
  });

  it("severs every follow of a domain job past 2^62 across rounds, and none past its bound", async () => {
    const w = await world();
    const store = w.h.store;
    const r = await remote(store, "r", "r.example");
    for (let i = 0; i < 40; i++) {
      const id = `1${String(800 + i).padStart(17, "0")}`;
      await sql(
        store,
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/s' || ?2, 's' || ?2, NULL)",
        id,
        i,
      );
      await sql(
        store,
        `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
				VALUES (?, 's' || ?2 || '@example.com', X'00', X'00', 'k')`,
        id,
        i,
      );
      await follow(store, big(900 + i), id, r.id);
    }
    await blockDomain(store, "r.example");
    await follow(store, big(940), w.bob.id, r.id);
    await drain(store);
    expect(
      await sql(store, "SELECT CAST(id AS TEXT) AS id FROM follows WHERE target_account_id = ? ORDER BY id", r.id),
    ).toEqual([{ id: big(940) }]);
  }, 60_000);

  it("removes a background clear and dismissal up to an imported mark past 2^53, keeping the newer next to it", async () => {
    const w = await community(["alice"]);
    const { alice } = w.users;
    const from = [await remoteAccount(w.store, "a", "n.example"), await remoteAccount(w.store, "b", "n.example")];
    const mark = String(9007199254740992n + 3n);
    const newer = String(9007199254740992n + 4n);
    const notify = (id: string, sender: string, group: string | null, type: string) =>
      sql(
        w.store,
        `INSERT INTO notifications (id, account_id, type, from_account_id, group_key)
				VALUES (CAST(? AS INTEGER), ?, ?, ?, ?)`,
        id,
        alice.id,
        type,
        sender,
        group,
      );
    await notify(mark, from[0]!, null, "follow");
    await notify(newer, from[0]!, null, "follow_request");
    await sql(
      w.store,
      "INSERT INTO notification_clears (account_id, max_id) VALUES (?, CAST(? AS INTEGER))",
      alice.id,
      mark,
    );
    await w.store.runNotificationRequestJobs(BUILD, { now: NOW });
    expect(await sql(w.store, "SELECT CAST(id AS TEXT) AS id FROM notifications ORDER BY id")).toEqual([{ id: newer }]);
    expect(await sql(w.store, "SELECT 1 FROM notification_clears")).toEqual([]);
    const low = String(9007199254740992n + 7n);
    const high = String(9007199254740992n + 8n);
    await notify(low, from[1]!, "g", "follow");
    await notify(high, from[1]!, "g", "follow_request");
    await sql(
      w.store,
      "INSERT INTO notification_dismissals (account_id, group_key, max_id) VALUES (?, 'g', CAST(? AS INTEGER))",
      alice.id,
      low,
    );
    await w.store.runNotificationRequestJobs(BUILD, { now: NOW });
    expect(await sql(w.store, "SELECT CAST(id AS TEXT) AS id FROM notifications WHERE group_key = 'g'")).toEqual([
      { id: high },
    ]);
    expect(await sql(w.store, "SELECT 1 FROM notification_dismissals")).toEqual([]);
  });

  it("answers requests after a restored notification at INT64_MAX, through accept and dismiss", async () => {
    const w = await community(["alice"]);
    const { alice } = w.users;
    const accepted = await remoteAccount(w.store, "a", "n.example");
    const dismissed = await remoteAccount(w.store, "d", "n.example");
    for (const [id, sender] of [
      ["100", accepted],
      ["101", dismissed],
      [INT64_MAX, dismissed],
    ] as const) {
      await sql(
        w.store,
        `INSERT INTO notifications (id, account_id, type, from_account_id, filtered)
				VALUES (CAST(? AS INTEGER), ?, ?, ?, 1)`,
        id,
        alice.id,
        id === INT64_MAX ? "follow_request" : "follow",
        sender,
      );
    }
    const requests: string[] = [];
    for (const sender of [accepted, dismissed]) {
      const [row] = await sql<{ id: string }>(
        w.store,
        `INSERT INTO notification_requests (account_id, from_account_id, notifications_count) VALUES (?, ?, 1)
				RETURNING CAST(id AS TEXT) AS id`,
        alice.id,
        sender,
      );
      requests.push(row!.id);
    }
    const answer = (id: string, how: string) =>
      w.request(`/api/v1/notifications/requests/${id}/${how}`, bearer(alice.token, json({})));
    expect((await answer(requests[0]!, "accept")).status).toBe(200);
    expect((await answer(requests[1]!, "dismiss")).status).toBe(200);
    expect(
      await sql(w.store, "SELECT CAST(id AS TEXT) AS id, filtered FROM notifications WHERE account_id = ?", alice.id),
    ).toEqual([{ id: "100", filtered: 0 }]);
    expect(await sql(w.store, "SELECT 1 FROM notification_request_jobs")).toEqual([]);
  });

  it("ends an accept job whose window reaches INT64_MIN", async () => {
    const w = await community(["alice"]);
    const { alice } = w.users;
    const sender = await remoteAccount(w.store, "a", "n.example");
    await sql(
      w.store,
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO notifications (id, account_id, type, from_account_id, filtered)
			SELECT -9223372036854775807 - 1 + i, ?2, 'follow' || i, ?3, 1 FROM n`,
      REQUEST_JOB_WINDOW,
      alice.id,
      sender,
    );
    const [request] = await sql<{ id: string }>(
      w.store,
      `INSERT INTO notification_requests (account_id, from_account_id, notifications_count) VALUES (?, ?, 1)
			RETURNING CAST(id AS TEXT) AS id`,
      alice.id,
      sender,
    );
    const accepted = await w.request(
      `/api/v1/notifications/requests/${request!.id}/accept`,
      bearer(alice.token, json({})),
    );
    expect(accepted.status).toBe(200);
    expect(await sql(w.store, "SELECT 1 FROM notification_request_jobs")).toEqual([]);
  });

  it("keeps a notification at INT64_MAX that arrives after a job over INT64_MAX - 1 failed its first batch", async () => {
    const w = await community(["alice"]);
    const { alice } = w.users;
    const sender = await remoteAccount(w.store, "a", "n.example");
    const below = String(9223372036854775806n);
    const notify = (id: string, type: string) =>
      sql(
        w.store,
        `INSERT INTO notifications (id, account_id, type, from_account_id, filtered)
				VALUES (CAST(? AS INTEGER), ?, ?, ?, 1)`,
        id,
        alice.id,
        type,
        sender,
      );
    await notify(below, "follow");
    const [request] = await sql<{ id: string }>(
      w.store,
      `INSERT INTO notification_requests (account_id, from_account_id, notifications_count) VALUES (?, ?, 1)
			RETURNING CAST(id AS TEXT) AS id`,
      alice.id,
      sender,
    );
    await sql(
      w.store,
      `CREATE TRIGGER test_dismiss_fails BEFORE DELETE ON notifications WHEN OLD.from_account_id = '${sender}'
			BEGIN SELECT RAISE(ABORT, 'test: the batch fails'); END`,
    );
    itemLogs();
    const dismissed = await w.request(
      `/api/v1/notifications/requests/${request!.id}/dismiss`,
      bearer(alice.token, json({})),
    );
    expect(dismissed.status).toBe(200);
    expect(
      await sql(w.store, "SELECT CAST(cursor AS TEXT) AS cursor, attempts FROM notification_request_jobs"),
    ).toEqual([{ cursor: below, attempts: 1 }]);
    await notify(INT64_MAX, "follow_request");
    await sql(w.store, "DROP TRIGGER test_dismiss_fails");
    await w.store.runNotificationRequestJobs(BUILD, { now: NOW + JOB_RETRY_DELAYS_MS[0]! });
    expect(
      await sql(w.store, "SELECT CAST(id AS TEXT) AS id FROM notifications WHERE from_account_id = ?", sender),
    ).toEqual([{ id: INT64_MAX }]);
    expect(await sql(w.store, "SELECT 1 FROM notification_request_jobs")).toEqual([]);
  });
});

describe("the selection order (RES-5)", () => {
  async function jobs(w: World, n: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const [row] = await sql<{ id: string }>(
        w.store,
        `INSERT INTO moderation_jobs (kind, account_id, generation, phase) VALUES ('suspension', ?, ?, 'end')
				RETURNING CAST(id AS TEXT) AS id`,
        w.users.alice.id,
        100 + i,
      );
      await stage(w.store, row!.id, 3 * REACH_ROUND);
      ids.push(row!.id);
    }
    return ids;
  }
  const roundsRan = async (store: StoreStub, ids: readonly string[]) =>
    Promise.all(
      ids.map(
        async (id) =>
          3 -
          (await sql<{ n: number }>(store, "SELECT count(*) AS n FROM moderation_reach WHERE job_id = ?", id))[0]!.n /
            REACH_ROUND,
      ),
    );

  it("runs a due retry before an older fresh job", async () => {
    const w = await community(["alice"]);
    const [older, retry] = await jobs(w, 2);
    await setRetry(w.store, MODERATION_JOBS, [retry!], 1, NOW - 1);
    const ran = await writtenBy(w.store, (db) => moderationRound(db, NOW));
    expect(ran.result).toMatchObject({ id: retry, fresh: false });
    expect(await roundsRan(w.store, [older!, retry!])).toEqual([0, 1]);
  });

  it("runs a due retry below the turn, past fresh jobs above it", async () => {
    const w = await community(["alice"]);
    const ids = await jobs(w, 4);
    await setRetry(w.store, MODERATION_JOBS, [ids[0]!], 1, NOW - 1);
    const ran = await writtenBy(w.store, (db) => moderationRound(db, NOW, ids[2]));
    expect(ran.result).toMatchObject({ id: ids[0], fresh: false });
    expect(await roundsRan(w.store, ids)).toEqual([1, 0, 0, 0]);
  });

  it("moves the turn past fresh jobs only: a due retry leaves it where it was", async () => {
    const w = await community(["alice"]);
    const ids = await jobs(w, 4);
    await setRetry(w.store, MODERATION_JOBS, [ids[0]!], 1, NOW - 1);
    await w.store.runModerationJobs(BUILD, { now: NOW });
    expect(await roundsRan(w.store, ids)).toEqual([2, 1, 1, 0]);
  });
});
