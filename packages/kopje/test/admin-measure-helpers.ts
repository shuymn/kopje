import { expect } from "vitest";

import { MEASURE_DAYS, MEASURE_ROWS, type MeasureInput, MEDIA_FILES } from "../src/domain/admin-measures";
import { MAX_MEASURE_KEYS } from "../src/mastodon/admin";
import { STILL_CHARGE_MAX } from "../src/platform/stored-bounds";
import { sha256Hex } from "../src/security/tokens";
import { type ApiHarness, bearer, json, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import type { World } from "./remote-suspension-helpers";

// Fixtures of the admin measure tests (test/admin-measures*.test.ts): requests, and rows inserted in bulk.

export const ADMIN_SCOPES = "read write admin:read admin:write";
export const MEASURES = "/api/v1/admin/measures";

export type Measure = {
  key: string;
  unit: string | null;
  total: string;
  human_value?: string;
  previous_total?: string;
  data: { date: string; value: string }[];
};

// The admin's token and the harness it requests through.
type Admin = { h: Pick<ApiHarness, "request">; admin: string };

// The response of a measure request with `token` (null: none).
export function measureResponse(w: Admin, body: Record<string, unknown>, token: string | null = w.admin) {
  const init = json(body);
  return w.h.request(MEASURES, token === null ? init : bearer(token, init));
}

export async function measure(w: Admin, body: Record<string, unknown>, token: string | null = w.admin) {
  const response = await measureResponse(w, body, token);
  return { status: response.status, body: await response.json<unknown>() };
}

// The one measure a 200 answer holds.
export async function only(w: Admin, body: Record<string, unknown>): Promise<Measure> {
  const answer = await measure(w, body);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  const measures = answer.body as Measure[];
  expect(measures).toHaveLength(1);
  return measures[0]!;
}

// The most one counted instance_media_attachments slot's bytes can be: its file at the largest reservation
// (MEDIA_FILES) and a video's recorded still at STILL_CHARGE_MAX.
export const MEDIA_CHARGE_MAX = Math.max(...MEDIA_FILES.map((file) => file.max)) + STILL_CHARGE_MAX;

// The largest answer, from each field's own maximum: MAX_MEASURE_KEYS measures, each with the longest key and unit, a
// total and every point's value at MEASURE_ROWS slots of MEDIA_CHARGE_MAX bytes (a walk counts no more candidates, and
// no slot more bytes; a count, active_users' distinct accounts included, is at most MEASURE_ROWS), the longest
// human_value ("1023 Bytes"), previous_total at MEASURE_ROWS, and MEASURE_DAYS points in the longer date form,
// active_users' YYYY-MM-DDT00:00:00Z (a four-digit year: dates outside 1583 to 9998 are refused), as JSON bytes: all
// ASCII, nothing escapes. No one measure has all of them.
const LARGEST_SUM = String(MEASURE_ROWS * MEDIA_CHARGE_MAX);
export const ANSWER_MAXIMUM = JSON.stringify(
  Array.from({ length: MAX_MEASURE_KEYS }, () => ({
    key: "instance_media_attachments",
    unit: "bytes",
    total: LARGEST_SUM,
    human_value: "1023 Bytes",
    previous_total: String(MEASURE_ROWS),
    data: Array.from({ length: MEASURE_DAYS }, () => ({ date: "9998-12-31T00:00:00Z", value: LARGEST_SUM })),
  })),
).length;

// The distinct domains of the Store's accounts.
export async function knownDomains(w: Pick<World, "h">): Promise<number> {
  return (
    await sql<{ n: number }>(w.h.store, "SELECT count(DISTINCT domain) AS n FROM accounts WHERE domain IS NOT NULL")
  )[0]!.n;
}

// `n` new domains, unrelated to any other, each with one account.
export async function padDomains(w: Pick<World, "h">, n: number): Promise<void> {
  await sql(
    w.h.store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
		INSERT INTO accounts (id, uri, username, domain)
		SELECT printf('%018d', 8000000000000 + ?2 + i), 'https://p' || (?2 + i) || '.example/u', 'u', 'p' || (?2 + i) || '.example' FROM n`,
    n,
    await knownDomains(w),
  );
}

// The admin's credential and a measure's input, for a Store operation run directly (outside the kernel, so the
// Store's time is given: NOW, or `storeNow`).
export async function measureInput(w: Pick<World, "admin">, input: MeasureInput, storeNow = NOW) {
  const credential = { tokenHash: await sha256Hex(w.admin), scope: "admin:read" as const, now: NOW };
  return { credential, storeNow, ...input };
}

let next = 7_000_000_000_000;

// `n` new remote accounts on `domain`, with ids after the returned base.
export async function remoteAccountsOn(w: Pick<World, "h">, n: number, domain: string): Promise<number> {
  const base = next;
  next += 1_000_000;
  await sql(
    w.h.store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
		INSERT INTO accounts (id, uri, username, domain)
		SELECT printf('%018d', ?2 + i), 'https://' || ?3 || '/users/u' || (?2 + i), 'u' || (?2 + i), ?3 FROM n`,
    n,
    base,
    domain,
  );
  return base;
}

// The accounts remoteAccountsOn made after `base`, as a SQL condition on `column` (?1 base, ?2 n).
const NEW_IDS = (column: string) => `${column} > printf('%018d', ?1) AND ${column} <= printf('%018d', ?1 + ?2)`;

// `n` new remote accounts on `domain`, each with a follow in `state`: of the account by `local` (out), or of `local`
// by the account (in).
async function followsOf(
  w: Pick<World, "h">,
  direction: "out" | "in",
  local: string,
  n: number,
  domain: string,
  state: string,
): Promise<void> {
  const base = await remoteAccountsOn(w, n, domain);
  const pair = direction === "out" ? "?3, id" : "id, ?3";
  await sql(
    w.h.store,
    `INSERT INTO follows (account_id, target_account_id, state)
		SELECT ${pair}, ?4 FROM accounts WHERE ${NEW_IDS("id")}`,
    base,
    n,
    local,
    state,
  );
}

// `n` new remote accounts on `domain`, followed by `follower` in `state`.
export const followed = (w: Pick<World, "h">, follower: string, n: number, domain: string, state = "accepted") =>
  followsOf(w, "out", follower, n, domain, state);

// `n` new remote accounts on `domain`, each following `local` in `state`.
export const followersOn = (w: Pick<World, "h">, local: string, n: number, domain: string, state = "accepted") =>
  followsOf(w, "in", local, n, domain, state);

let reportSequence = 0;

// `n` reports by `reporter` of `target`, filed at `createdAt` and resolved at `actionTakenAt` (null: unresolved).
export async function reportsOf(
  w: Pick<World, "h">,
  n: number,
  reporter: string,
  target: string,
  createdAt: string,
  actionTakenAt: string | null = null,
): Promise<void> {
  const base = reportSequence;
  reportSequence += n;
  await sql(
    w.h.store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
		INSERT INTO reports (account_id, target_account_id, uri, created_at, action_taken_at)
		SELECT ?2, ?3, 'https://kopje.test/reports/' || (?4 + i), ?5, ?6 FROM n`,
    n,
    reporter,
    target,
    base,
    createdAt,
    actionTakenAt,
  );
}

let localSequence = 0;

// `n` new local accounts (rows only: no credentials), created at `createdAt`.
export async function localAccounts(w: Pick<World, "h">, n: number, createdAt: string): Promise<void> {
  const base = 6_000_000_000_000 + localSequence;
  localSequence += n;
  await sql(
    w.h.store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
		INSERT INTO accounts (id, uri, username)
		SELECT printf('%018d', ?2 + i), 'https://kopje.test/ap/users/l' || (?2 + i), 'l' || (?2 + i) FROM n`,
    n,
    base,
  );
  await sql(
    w.h.store,
    `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey, created_at)
		SELECT id, username || '@local.example', X'00', X'00', 'test', ?3 FROM accounts WHERE ${NEW_IDS("id")}`,
    base,
    n,
    createdAt,
  );
}

let fileSequence = 0;

const CONTENT: Record<string, { type: string; ext: string; content: string }> = {
  image: { type: "image", ext: "png", content: "image/png" },
  video: { type: "video", ext: "mp4", content: "video/mp4" },
  audio: { type: "audio", ext: "mp3", content: "audio/mpeg" },
};

export type CachedFile = { slot: number; token: string; attachment: string };

// A remote file the cache (domain/remote-media.ts) holds for `account`, as its writers leave it: a slot of `kind`
// showing a stored object charged `charge`, and for an attachment or thumbnail its media_attachments row (a new one
// created at `createdAt`, or `attachment`'s), with `still` a row of remote_media_stills for the object.
export async function cachedFile(
  w: Pick<World, "h">,
  account: string,
  options: {
    kind?: "attachment" | "thumbnail" | "avatar" | "header";
    category?: "image" | "video" | "audio";
    charge: number;
    createdAt?: string;
    attachment?: string;
    still?: { state: "queued" | "stored"; charge: number; claims?: number; outcome?: "retry" | "park" };
  },
): Promise<CachedFile> {
  const { kind = "attachment", category = "image", charge, createdAt = "2026-10-01T10:00:00.000Z", still } = options;
  fileSequence += 1;
  const token = `f${String(fileSequence).padStart(31, "0")}`;
  const content = CONTENT[category]!;
  let attachment = options.attachment ?? String(710_000_000_000_000_000n + BigInt(fileSequence));
  if (kind === "avatar" || kind === "header") {
    attachment = account;
  } else if (options.attachment === undefined) {
    await sql(
      w.h.store,
      "INSERT INTO media_attachments (id, account_id, type, url, created_at) VALUES (?, ?, ?, ?, ?)",
      attachment,
      account,
      content.type,
      `https://files.example/${token}`,
      createdAt,
    );
  }
  const [slot] = await sql<{ id: number }>(
    w.h.store,
    `INSERT INTO remote_media (kind, owner_id, account_id, url, host, category, lane, generation, enqueued_at, token,
			ext, stored_at)
		VALUES (?1, ?2, ?3, 'https://files.example/' || ?4, 'files.example', ?5, 0, 0, 1, ?4, ?6, 1) RETURNING id`,
    kind,
    attachment,
    account,
    token,
    category,
    content.ext,
  );
  await sql(
    w.h.store,
    `INSERT INTO remote_media_objects (token, slot_id, state, charge, kind, content_type, claimed_at, stored_at)
		VALUES (?, ?, 'stored', ?, ?, ?, 1, 1)`,
    token,
    slot!.id,
    charge,
    kind,
    content.content,
  );
  if (still !== undefined) {
    const claims = still.claims ?? (still.state === "stored" ? 1 : 0);
    await sql(
      w.h.store,
      `INSERT INTO remote_media_stills (token, state, claims, due_at, claimed_at, attempt, outcome, still_charge)
			VALUES (?1, ?2, ?3, CASE WHEN ?2 = 'queued' THEN 1 END, CASE WHEN ?3 > 0 THEN 1 END,
				CASE WHEN ?3 > 0 THEN printf('%032d', ?5) END, ?4, ?6)`,
      token,
      still.state,
      claims,
      still.outcome ?? null,
      fileSequence,
      still.charge,
    );
  }
  return { slot: slot!.id, token, attachment };
}

// For each account `where` selects (a condition on accounts a, its parameters from ?1), one stored video attachment
// slot charged 1,000 bytes with its attachment row and a queued still, as the measure's saturation reads them. An
// account takes one at most: the rows are keyed by its id.
export async function videosOf(w: Pick<World, "h">, where: string, ...params: SqlStorageValue[]): Promise<void> {
  const key = "CAST(a.id AS INTEGER)";
  const statements = [
    `INSERT INTO media_attachments (id, account_id, type, url)
			SELECT printf('%018d', 720000000000000000 + ${key}), a.id, 'video', 'https://files.example/v' || a.id
			FROM accounts a WHERE ${where}`,
    `INSERT INTO remote_media (kind, owner_id, account_id, url, host, category, lane, generation, enqueued_at, token, ext,
				stored_at)
			SELECT 'attachment', printf('%018d', 720000000000000000 + ${key}), a.id, 'https://files.example/v' || a.id,
				'files.example', 'video', 0, 0, 1, printf('v%031d', ${key}), 'mp4', 1
			FROM accounts a WHERE ${where}`,
    `INSERT INTO remote_media_objects (token, slot_id, state, charge, kind, content_type, claimed_at, stored_at)
			SELECT m.token, m.id, 'stored', 1000, 'attachment', 'video/mp4', 1, 1 FROM accounts a
			CROSS JOIN remote_media m ON m.account_id = a.id AND m.token = printf('v%031d', ${key}) WHERE ${where}`,
    `INSERT INTO remote_media_stills (token, state, claims, due_at, still_charge)
			SELECT printf('v%031d', ${key}), 'queued', 0, 1, 0 FROM accounts a WHERE ${where}`,
  ];
  for (const statement of statements) {
    await sql(w.h.store, statement, ...params);
  }
}
