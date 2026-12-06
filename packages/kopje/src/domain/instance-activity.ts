import type { Db } from "../db/sql";
import { toStoreUnavailable } from "../platform/store-errors";
import type { StoreKernel } from "../platform/store-kernel";
import {
  ACTIVITY_KINDS,
  ACTIVITY_VALUE_MAX,
  isActivityAccountId,
  settingProjectionSql,
  utcDay,
} from "../platform/stored-bounds";
import { isDistributable, type Visibility } from "./audience";
import { authorize, type Credential, type Judged, refuseSuspended, type Suspended } from "./auth";
import { readOperation, sessionOperation, writeOperation } from "./operation";

// Mastodon's ActivityController and ActivityTracker; this module alone reads and writes the tables of
// 0072_activity_tracking. Mastodon 4.5.21 sums week_edge_days inclusively (activity_controller.rb:34-36,
// activity_tracker.rb:41-42), so week i holds days D-7i to D-7i+6 and week 0 today only.

export const ACTIVITY_WEEKS = 12;
export const ACTIVITY_WINDOW_DAYS = 7;

// RES-4: Mastodon's 6-month expiry, plus tomorrow for a clock ahead of the Store's.
export const ACTIVITY_RETENTION_DAYS = 184;
export const ACTIVITY_PRUNE_ROWS = 500;

// RES-7: 7 days of 100 accounts.
export const ACTIVITY_LOGIN_ROWS = 700;

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

type Kind = (typeof ACTIVITY_KINDS)[number];

// A time outside the CHECK's days counts nothing, so the write never fails on it.
function count(db: Db, kind: Kind, now: number): void {
  const day = utcDay(now);
  if (day === null) {
    return;
  }
  db.run(
    `INSERT INTO activity_counts (kind, day, value) VALUES (?1, ?2, 1)
		ON CONFLICT (kind, day) DO UPDATE SET value = MIN(value + 1, ?3)`,
    kind,
    day,
    ACTIVITY_VALUE_MAX,
  );
}

// Status#distributable?.
export function countStatus(db: Db, visibility: Visibility, now: number): void {
  if (isDistributable(visibility)) {
    count(db, "statuses", now);
  }
}

export function countRegistration(db: Db, now: number): void {
  count(db, "registrations", now);
}

// An id outside the CHECK's form (a converted account's) is not recorded, so the write never fails on it.
export function recordLogin(db: Db, accountId: string, now: number): void {
  const day = utcDay(now);
  if (day === null || !isActivityAccountId(accountId)) {
    return;
  }
  db.run("INSERT INTO activity_logins (day, account_id) VALUES (?, ?) ON CONFLICT DO NOTHING", day, accountId);
}

// Mastodon's default is on.
function enabled(db: Db): boolean {
  const row = db.first<{ value: string | null }>(
    `SELECT ${settingProjectionSql("activity_api_enabled", "value")} AS value FROM instance_settings
		WHERE name = 'activity_api_enabled'`,
  );
  return row?.value !== "false";
}

export const ACTIVITY_WINDOW_SQL = `SELECT
	(SELECT SUM(value) FROM activity_counts WHERE kind = 'statuses' AND day >= ?1 AND day < ?2) AS statuses,
	(SELECT COUNT(DISTINCT account_id) FROM (SELECT account_id FROM activity_logins
		WHERE day >= ?1 AND day < ?2 ORDER BY day, account_id LIMIT ?3)) AS logins,
	(SELECT SUM(value) FROM activity_counts WHERE kind = 'registrations' AND day >= ?1 AND day < ?2) AS registrations`;

export type ActivityWeek = { week: string; statuses: string; logins: string; registrations: string };

// ActivityController#activity. Mastodon's week 0 also names the 6 days after today; an imported later day is never
// read here.
export function activityWeeks(db: Db, now: number): ActivityWeek[] {
  return Array.from({ length: ACTIVITY_WEEKS }, (_, i) => {
    const start = now - i * WEEK_MS;
    const first = utcDay(start);
    const end = utcDay(Math.min(start + ACTIVITY_WINDOW_DAYS * DAY_MS, now + DAY_MS));
    const row =
      first === null || end === null
        ? undefined
        : db.first<{ statuses: number | null; logins: number; registrations: number | null }>(
            ACTIVITY_WINDOW_SQL,
            first,
            end,
            ACTIVITY_LOGIN_ROWS,
          );
    return {
      week: String(Math.floor(start / 1000)),
      statuses: String(row?.statuses ?? 0),
      logins: String(row?.logins ?? 0),
      registrations: String(row?.registrations ?? 0),
    };
  });
}

// Mastodon's render_with_cache keeps the answer a day.

const ANSWER = "activity_answer";

// Keyed also by the publication state, so an empty Store's answer is not served once an import into it is published.
type AnswerKey = { day: string | null; flags: string };

function answerKey(db: Db, now: number): AnswerKey {
  const flags = db.all<{ name: string; value: string }>(
    "SELECT name, CAST(value AS TEXT) AS value FROM kopje_state WHERE name IN ('published', 'unpublished') ORDER BY name",
  );
  return { day: utcDay(now), flags: JSON.stringify(flags) };
}

// A request whose time is behind is served the newer answer and never replaces it, so a day has one answer.
function keptAnswer(db: Db, key: AnswerKey): string | null {
  const row = db.first<{ value: SqlStorageValue }>("SELECT value FROM kopje_state WHERE name = ?", ANSWER);
  if (typeof row?.value !== "string" || key.day === null) {
    return null;
  }
  try {
    const kept = JSON.parse(row.value) as { day?: unknown; flags?: unknown; body?: unknown };
    return typeof kept.day === "string" &&
      kept.day >= key.day &&
      kept.flags === key.flags &&
      typeof kept.body === "string"
      ? kept.body
      : null;
  } catch {
    return null;
  }
}

export function forgetActivityAnswer(db: Db): void {
  db.run("DELETE FROM kopje_state WHERE name = ?", ANSWER);
}

type ActivityLookup = Suspended | { status: "disabled" } | { status: "kept"; body: string } | { status: "stale" };

// A suspended token owner is refused first (AUTH-2's anonymous routes), before either keep path can write.
export const instanceActivity = readOperation<{ now: number; credential: Credential | null }, ActivityLookup>(
  (db, { now, credential }) => {
    const refused = refuseSuspended(db, credential);
    if (refused !== null) {
      return refused;
    }
    if (!enabled(db)) {
      return { status: "disabled" };
    }
    const body = keptAnswer(db, answerKey(db, now));
    return body === null ? { status: "stale" } : { status: "kept", body };
  },
);

export const keepInstanceActivity = sessionOperation<{ now: number }, string | null>((db, { now }) => {
  if (!enabled(db)) {
    return null;
  }
  const key = answerKey(db, now);
  const kept = keptAnswer(db, key);
  if (kept !== null) {
    return kept;
  }
  const body = JSON.stringify(activityWeeks(db, now));
  if (key.day !== null) {
    db.run(
      "INSERT OR REPLACE INTO kopje_state (name, value) VALUES (?, ?)",
      ANSWER,
      JSON.stringify({ day: key.day, flags: key.flags, body }),
    );
  }
  return body;
});

export const madeInstanceActivity = readOperation<{ now: number }, string | null>((db, { now }) => {
  if (!enabled(db)) {
    return null;
  }
  return keptAnswer(db, answerKey(db, now)) ?? JSON.stringify(activityWeeks(db, now));
});

type ActivityKernel = Pick<StoreKernel, "execute" | "executeProbing">;

export async function answerInstanceActivity(
  kernel: ActivityKernel,
  callerBuild: string,
  input: { now: number; credential: Credential | null },
): Promise<Judged<string | null>> {
  const { output, refused } = await kernel.executeProbing(callerBuild, instanceActivity, input, "session");
  if (output.status === "suspended") {
    return output;
  }
  if (output.status !== "stale") {
    return { status: "ok", value: output.status === "kept" ? output.body : null };
  }
  const day = { now: input.now };
  if (refused === null) {
    try {
      return { status: "ok", value: await kernel.execute(callerBuild, keepInstanceActivity, day) };
    } catch (error) {
      if (toStoreUnavailable(error)?.reason !== "dump-in-progress") {
        throw error;
      }
    }
  }
  return { status: "ok", value: await kernel.execute(callerBuild, madeInstanceActivity, day) };
}

// RES-6, as Mastodon's UserTrackingConcern. The day only moves forward, so a delayed request never moves it back. No
// stream turn follows it (StreamHub#written skips it).
export const noteActivity = sessionOperation<{ tokenHash: string; now: number }, void>((db, { tokenHash, now }) => {
  const auth = authorize(db, { tokenHash, scope: null, now });
  if (auth.status !== "ok" || auth.viewer.accountId === null) {
    return;
  }
  db.run(
    "UPDATE local_accounts SET active_on = ?1 WHERE account_id = ?2 AND (active_on IS NULL OR active_on < ?1)",
    new Date(now).toISOString().slice(0, 10),
    auth.viewer.accountId,
  );
  recordLogin(db, auth.viewer.accountId, now);
});

// RES-4, judged on the Store's clock at admission by the prune and active_users alike, so a measure never reads a day
// a prune before it may have deleted while the Store's UTC day does not go back.
function activityKeptDays(now: number): { oldest: string; latest: string } | null {
  const oldest = utcDay(now - ACTIVITY_RETENTION_DAYS * DAY_MS);
  const latest = utcDay(now + DAY_MS);
  return oldest === null || latest === null ? null : { oldest, latest };
}

type ActivityPruned = { counts: number; logins: number };

// RES-4. The deleted rows are the cursor.
export const pruneActivity = writeOperation.atStoreTime("now")<{ now: number }, ActivityPruned>((db, { now }) => {
  const kept = activityKeptDays(now);
  if (kept === null) {
    return { counts: 0, logins: 0 };
  }
  const { oldest, latest } = kept;
  let counts = 0;
  for (const kind of ACTIVITY_KINDS) {
    for (const range of ["day < ?2", "day > ?3"]) {
      counts += db.all(
        `DELETE FROM activity_counts WHERE kind = ?1 AND day IN
					(SELECT day FROM activity_counts WHERE kind = ?1 AND ${range} ORDER BY day LIMIT ?4)
				RETURNING day`,
        kind,
        oldest,
        latest,
        ACTIVITY_PRUNE_ROWS - counts,
      ).length;
    }
  }
  let logins = 0;
  for (const range of ["day < ?1", "day > ?2"]) {
    logins += db.all(
      `DELETE FROM activity_logins WHERE (day, account_id) IN
				(SELECT day, account_id FROM activity_logins WHERE ${range} ORDER BY day, account_id LIMIT ?3)
			RETURNING day`,
      oldest,
      latest,
      ACTIVITY_PRUNE_ROWS - logins,
    ).length;
  }
  return { counts, logins };
});

export const ACTIVITY_LOGINS_SQL =
  "SELECT day, account_id FROM activity_logins WHERE day >= ?1 AND day <= ?2 ORDER BY day, account_id LIMIT ?3";

export type ActivityLogin = { day: string; account_id: string };

export function activeLogins(db: Db, first: string, last: string, storeNow: number, limit: number): ActivityLogin[] {
  const kept = activityKeptDays(storeNow);
  if (kept === null) {
    return [];
  }
  const lo = first > kept.oldest ? first : kept.oldest;
  const hi = last < kept.latest ? last : kept.latest;
  return lo > hi ? [] : db.all<ActivityLogin>(ACTIVITY_LOGINS_SQL, lo, hi, limit);
}
