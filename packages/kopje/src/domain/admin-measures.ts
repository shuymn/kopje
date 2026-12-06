import { ACCOUNTS_ID_INDEX, MEDIA_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { STILL_OUTPUT_LIMIT } from "../platform/av-bytes";
import { isoTimeSql, REMOTE_MEDIA_ACCOUNT_INDEX, STILL_CHARGE_MAX } from "../platform/stored-bounds";
import { deletingSql } from "./audience";
import { ADMIN_PERMISSION, adminReadOperation } from "./auth";
import { activeLogins } from "./instance-activity";
import { reservationOf } from "./remote-media";

// Mastodon's Admin::Metrics::Measure (measure/*.rb, v4.7.5), to the OAuth admin with view_dashboard (VIS-29). Each is
// exact or refused: a walk reads at most MEASURE_ROWS + 1 raw candidates, and one past MEASURE_ROWS answers `too_many`
// (422), never an undercount.
//
// - active_users: distinct local accounts with a login per UTC day (activity_logins), counted where Mastodon's
//   HyperLogLog estimates: one read of at most MEASURE_ROWS + 1 login rows of the days kept at the Store's clock
//   (activeLogins; edges: RES-4).
// - new_users: local accounts by local_accounts.created_at.
// - opened_reports: reports, local and inbound, by created_at.
// - resolved_reports: by action_taken_at; an unresolved report's NULL is no time, not an unreadable one.
// - instance_accounts: the domain's accounts not being deleted, by created_at.
// - instance_follows / instance_followers: accepted follows between local accounts and the domain's, by
//   follows.created_at. A follow that began as a request takes its acceptance's time, as Mastodon creates the Follow
//   then (follow_request.rb:33-45); older rows: docs/mastodon-deviations.md, "Admin measures and retention".
// - instance_reports: reports whose target is on the domain.
// - instance_media_attachments: the bytes Kopje's cache (MEDIA-7) holds for the domain's accounts' attachments, by the
//   attachment row's created_at: each file and thumbnail slot's object charge less a queued still's reservation, so a
//   recorded video still counts where Mastodon counts the original and custom thumbnail (media_attachment.rb:317-319).
//   Nothing is excluded for account, suspension or block: the cache retires the bytes. Slots are found by their
//   account_id, which every writer copies from the attachment row and none changes; on a Store edited to break that,
//   the slot's domain refuses (B5) while the attachment owner's domain answers without those bytes.
//
// Ranges (base_measure.rb:95-105): an in-range measure totals its rows from the start date's 00:00 UTC to the end
// date's 00:00 UTC, both included, the dates as written (DateTime#to_date keeps the offset); previous_total is that
// window moved back by L + 1 days, L = end − start. active_users counts whole days, one point per day as written. The
// other series use QueryHelper's axis (measurePeriod), each day with its rows. The handler builds and caps the axis at
// MEASURE_DAYS only when a key other than active_users is requested, and caps active_users' window only when it is
// requested. instance_* totals count all time, with include_subdomains the subdomains too; their series count the
// domain itself only, as account_domain_sql's LIKE has no wildcard (query_helper.rb:26-32).
//
// Stored times are read through isoTimeSql: a candidate whose needed time is anything else (an import's 'now', a NUL,
// an oversized value) makes the measure `unreadable` (422) rather than drop it. A time is needed only for a window or a
// point. A value instance_media_attachments sums is judged with or without dates (MEDIA_VALUE's B1 to B9).
//
// The walks (RES-7) take raw candidates by one index in an inner query capped at MEASURE_ROWS + 1 and judge them
// outside it, so no residual predicate lets a walk read past its cap. CROSS JOIN fixes the loop order and INDEXED BY
// the index.
// - new_users: local_accounts. Reports: reports, each target read by key.
// - instance_accounts: the domain's range of accounts_domain_username; with include_subdomains, the distinct domains by
//   a skip-scan of that index, each visited counted up to MEASURE_DOMAINS (one more answers `too_many`), then each
//   matching domain's range, under the one cap.
// - instance_follows by follows_pair, instance_followers by follows_target, from each local account, the other side
//   read by key. Neither index is partial and the inner query has no term on follows but the join, so SQLite builds no
//   Bloom filter on follows (a loop over every follow before the cap).
// - instance_media_attachments: instance_accounts' accounts, each LEFT JOINed to its slots by remote_media_account;
//   object, still and attachment row by unique keys, which add no candidate.
//
// Kopje has no 5-minute cache (base_measure.rb:59-66): each request reads the Store.

export const MEASURE_ROWS = 20_000;
export const MEASURE_DOMAINS = 10_000;
export const MEASURE_DAYS = 366;

export const SERVED_MEASURES = [
  "active_users",
  "new_users",
  "opened_reports",
  "resolved_reports",
  "instance_accounts",
  "instance_media_attachments",
  "instance_reports",
  "instance_follows",
  "instance_followers",
] as const;

export type ServedMeasure = (typeof SERVED_MEASURES)[number];

// The measures counted by a walk (walkOf); active_users counts the login rows instead (activeUsers).
export type WalkedMeasure = Exclude<ServedMeasure, "active_users">;

// total_in_time_range? true: they need both dates and give previous_total.
export const IN_RANGE_MEASURES: ReadonlySet<ServedMeasure> = new Set([
  "active_users",
  "new_users",
  "opened_reports",
  "resolved_reports",
]);

const DAY_MS = 86_400_000;
const DAY_US = 86_400_000_000n;
const DAY_NS = 86_400_000_000_000n;

// Years below 100 included, which Date.UTC would move.
export function dayNumber(date: string): number {
  const at = new Date(0);
  at.setUTCFullYear(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));
  return at.getTime() / DAY_MS;
}

// A day as YYYY-MM-DD, its year in four digits (the days a stored ISO time can name, below).
function dayString(day: number): string {
  const at = new Date(day * DAY_MS);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${String(at.getUTCFullYear()).padStart(4, "0")}-${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())}`;
}

// The days a stored ISO time can name (isoTimeSql: a four-digit year).
const FIRST_DAY = dayNumber("0000-01-01");
const LAST_DAY = dayNumber("9999-12-31");

// After the Gregorian reform, where Ruby's Date (Julian before 1582-10-15) and JavaScript's proleptic Gregorian agree,
// and a year short of 9999, so the axis, windows and buckets keep four-digit years. Outside them a date is invalid
// (422).
const MEASURE_FIRST_DAY = dayNumber("1583-01-01");
const MEASURE_LAST_DAY = dayNumber("9998-12-31");

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

export function measurableTime(time: MeasureTime): boolean {
  const instant = Number(floorDiv(time.ns, DAY_NS));
  return [time.date, instant].every((day) => day >= MEASURE_FIRST_DAY && day <= MEASURE_LAST_DAY);
}

// As Mastodon reads it (to_datetime): `date` the calendar day as written (to_date keeps the offset), `ns` the instant.
export type MeasureTime = { date: number; ns: bigint };

// Both included; none when first > last.
type DayWindow = { first: number; last: number };

// axis: UTC dates, null when no requested key uses it.
export type MeasurePeriod = { axis: string[] | null; current: DayWindow; previous: DayWindow };

export type MeasureRows = "accounts" | "reports" | "follows" | "media" | "logins" | "domains";

export type MeasureValue = { total: number; previousTotal: number | null; data: { date: string; value: number }[] };

export type MeasureResult =
  | { status: "ok"; measure: MeasureValue }
  | { status: "too_many"; rows: MeasureRows }
  | { status: "unreadable" };

// `domain` is normalized, or null for none or a non-domain, which no account's domain equals: its instance_* total is 0
// (Mastodon counts the local accounts for an absent domain). `period` is null without both dates, never for an in-range
// measure (the handler refuses it).
export type MeasureInput = {
  key: ServedMeasure;
  domain: string | null;
  includeSubdomains: boolean;
  period: MeasurePeriod | null;
};

// `too_long` when the axis passes MEASURE_DAYS. QueryHelper's axis (query_helper.rb:18-24):
// generate_series(start_at::timestamp, end_at::timestamp, '1 day')::date of each instant as Rails quotes it (UTC,
// microseconds truncated), none when end_at < start_at; at most MEASURE_DAYS + 1 steps, one past the cap to detect it.
// The windows are BaseMeasure's time_period and previous_time_period.
export function measurePeriod(
  start: MeasureTime,
  end: MeasureTime,
  options: { axis: boolean },
): MeasurePeriod | "too_long" {
  let axis: string[] | null = null;
  if (options.axis) {
    axis = [];
    const last = floorDiv(end.ns, 1000n);
    for (let at = floorDiv(start.ns, 1000n); at <= last && axis.length <= MEASURE_DAYS; at += DAY_US) {
      axis.push(dayString(Number(floorDiv(at, DAY_US))));
    }
    if (axis.length > MEASURE_DAYS) {
      return "too_long";
    }
  }
  const shift = end.date - start.date + 1;
  return {
    axis,
    current: { first: start.date, last: end.date },
    previous: { first: start.date - shift, last: end.date - shift },
  };
}

// By bytes; ?2 admits subdomains.
const matchSql = (column: string) =>
  `coalesce(${column} = ?1 OR (?2 AND substr(CAST(${column} AS BLOB), -length(CAST(?1 AS BLOB)) - 1)
		= CAST('.' || ?1 AS BLOB)), 0)`;

// `from`: candidates before the cap; `kept`: whether one counts; `dated`: whether it needs its time (?5 is 1 when the
// measure is dated); a value walk sums `value` over counted candidates, a NULL value being unreadable.
type Walk = {
  rows: Exclude<MeasureRows, "logins" | "domains">;
  with?: string;
  from: string;
  kept: string;
  dated: string;
  time: string;
  value?: string;
};

const PEERS = `WITH RECURSIVE peers(domain) AS (
		SELECT (SELECT min(domain) FROM accounts INDEXED BY accounts_domain_username WHERE domain IS NOT NULL)
		UNION ALL
		SELECT (SELECT min(domain) FROM accounts INDEXED BY accounts_domain_username WHERE domain > peers.domain)
		FROM peers WHERE peers.domain IS NOT NULL
		LIMIT ${MEASURE_DOMAINS + 1}
	), matched(domain) AS (SELECT domain FROM peers WHERE ${matchSql("domain")})`;

// An instance_* candidate dates the series when it is on the domain itself.
const ON_DOMAIN = "?5 AND a.domain = ?1";

const domainAccounts = (includeSubdomains: boolean, joins = "") =>
  includeSubdomains
    ? {
        with: PEERS,
        from: `matched k CROSS JOIN accounts a INDEXED BY accounts_domain_username ON a.domain = k.domain${joins}`,
      }
    : { from: `accounts a INDEXED BY accounts_domain_username${joins} WHERE a.domain = ?1` };

// An attachment's file and its icon.
const MEDIA_KINDS = "m.kind IN ('attachment', 'thumbnail')";

// Each with its reservation (reservationOf: the file and an image's still).
export const MEDIA_FILES = (["attachment", "thumbnail"] as const).flatMap((kind) =>
  (["image", "video", "audio"] as const).flatMap((category) => {
    const max = reservationOf(kind, category);
    return max === null ? [] : [{ kind, category, max }];
  }),
);

// An account without a slot is one candidate; `o`, `st` and `x` each by a unique key inside the capped stage.
const MEDIA_JOINS = `
		LEFT JOIN remote_media m INDEXED BY ${REMOTE_MEDIA_ACCOUNT_INDEX} ON m.account_id = a.id
		LEFT JOIN remote_media_objects o ON ${MEDIA_KINDS} AND o.token = m.token
		LEFT JOIN remote_media_stills st ON ${MEDIA_KINDS} AND st.token = m.token
		LEFT JOIN media_attachments x INDEXED BY ${MEDIA_ID_INDEX} ON ${MEDIA_KINDS} AND x.id = m.owner_id`;

// A kept slot's bytes: the object's charge less a queued still's (a claim's reservation, or 0). NULL, unreadable, for a
// ledger no writer of remote-media.ts and remote-media-stills.ts produces: no object for the token (B1), an object not
// stored (B2), of another slot (B3) or kind (B4), no attachment row or one of another account (B5), a still of a slot
// other than a video attachment's (B6), a queued still charged other than 0 or a claim's STILL_OUTPUT_LIMIT with no
// outcome (B7), a recorded still outside 1 to STILL_CHARGE_MAX (B8), or a file outside 0 to its kind and category's
// reservation (B9).
const MEDIA_VALUE = `CASE WHEN o.token IS NULL OR o.state <> 'stored' OR o.slot_id IS NOT m.id OR o.kind IS NOT m.kind
			OR x.id IS NULL OR x.account_id IS NOT a.id
			OR (st.token IS NOT NULL AND NOT (m.kind = 'attachment' AND m.category = 'video'))
			OR (st.state = 'queued' AND NOT (st.still_charge = 0
				OR (st.still_charge = ${STILL_OUTPUT_LIMIT} AND st.claims >= 1 AND st.outcome IS NULL)))
			OR (st.state = 'stored' AND st.still_charge NOT BETWEEN 1 AND ${STILL_CHARGE_MAX})
			OR NOT coalesce(o.charge - coalesce(st.still_charge, 0) BETWEEN 0 AND CASE ${MEDIA_FILES.map(
        (file) => `WHEN m.kind = '${file.kind}' AND m.category = '${file.category}' THEN ${file.max}`,
      ).join(" ")} END, 0)
		THEN NULL ELSE o.charge - CASE WHEN st.state = 'queued' THEN st.still_charge ELSE 0 END END`;

export function walkOf(key: WalkedMeasure, includeSubdomains: boolean): Walk {
  switch (key) {
    case "new_users":
      return { rows: "accounts", from: "local_accounts l", kept: "1", dated: "?5", time: isoTimeSql("l.created_at") };
    case "opened_reports":
      return { rows: "reports", from: "reports r", kept: "1", dated: "?5", time: isoTimeSql("r.created_at") };
    case "resolved_reports":
      return {
        rows: "reports",
        from: "reports r",
        kept: "r.action_taken_at IS NOT NULL",
        dated: "?5",
        time: isoTimeSql("r.action_taken_at"),
      };
    case "instance_reports":
      return {
        rows: "reports",
        from: `reports r CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = r.target_account_id`,
        kept: matchSql("a.domain"),
        dated: ON_DOMAIN,
        time: isoTimeSql("r.created_at"),
      };
    case "instance_accounts":
      return {
        rows: "accounts",
        ...domainAccounts(includeSubdomains),
        kept: `NOT ${deletingSql("a")}`,
        dated: ON_DOMAIN,
        time: isoTimeSql("a.created_at"),
      };
    case "instance_media_attachments":
      return {
        rows: "media",
        ...domainAccounts(includeSubdomains, MEDIA_JOINS),
        kept: `coalesce(${MEDIA_KINDS} AND m.token IS NOT NULL, 0)`,
        dated: ON_DOMAIN,
        time: isoTimeSql("x.created_at"),
        value: MEDIA_VALUE,
      };
    case "instance_follows":
    case "instance_followers":
      return {
        rows: "follows",
        from:
          key === "instance_follows"
            ? `local_accounts l CROSS JOIN follows f INDEXED BY follows_pair ON f.account_id = l.account_id
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = f.target_account_id`
            : `local_accounts l CROSS JOIN follows f INDEXED BY follows_target ON f.target_account_id = l.account_id
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = f.account_id`,
        kept: `f.state = 'accepted' AND ${matchSql("a.domain")}`,
        dated: ON_DOMAIN,
        time: isoTimeSql("f.created_at"),
      };
  }
}

// One row per bucket: each day from ?3 to ?4 with candidates, 'skip' (not counted), 'undated' (no time needed), 'bad'
// (a needed time unreadable) and 'out' (outside those days), and with peers 'domains' (domains the skip-scan visited).
// `n` counts candidates, `m` those at exactly 00:00:00.000 UTC, a value walk's `s` sums values; a NULL value is 'bad',
// judged before the time so it refuses with or without dates. Each bucket is at most 10 bytes and two integers, three
// for a value walk.
export function walkSql(walk: Walk): string {
  const valued =
    walk.value === undefined
      ? { bad: "", value: "", sum: "", none: "" }
      : { bad: "WHEN w.v IS NULL THEN 'bad' ", value: `, ${walk.value} AS v`, sum: ", sum(w.v) AS s", none: ", NULL" };
  const domains =
    walk.with === undefined
      ? ""
      : `\n\tUNION ALL SELECT 'domains', count(*), 0${valued.none} FROM peers WHERE domain IS NOT NULL`;
  return `${walk.with ?? ""}
	SELECT CASE WHEN NOT w.kept THEN 'skip' ${valued.bad}WHEN NOT w.dated THEN 'undated' WHEN w.t IS NULL THEN 'bad'
		WHEN substr(w.t, 1, 10) BETWEEN ?3 AND ?4 THEN substr(w.t, 1, 10) ELSE 'out' END AS bucket,
		count(*) AS n, count(CASE WHEN substr(w.t, 11) = 'T00:00:00.000Z' THEN 1 END) AS m${valued.sum}
	FROM (SELECT ${walk.kept} AS kept, ${walk.dated} AS dated, ${walk.time} AS t${valued.value} FROM ${walk.from}
		LIMIT ${MEASURE_ROWS + 1}) w
	GROUP BY bucket${domains}`;
}

type Bucket = { bucket: string; n: number; m: number; s?: number | null };

// From its first day, included, to its last, excluded, plus the last day's rows at 00:00.
function windowCount(days: ReadonlyMap<number, Bucket>, window: DayWindow): number {
  if (window.first > window.last) {
    return 0;
  }
  let count = days.get(window.last)?.m ?? 0;
  for (const [day, bucket] of days) {
    if (day >= window.first && day < window.last) {
      count += bucket.n;
    }
  }
  return count;
}

// The axis and, for an in-range measure, each nonempty window, within the days a stored time can name; null when none.
function bucketDays(period: MeasurePeriod | null, inRange: boolean): { lo: string; hi: string } | null {
  if (period === null) {
    return null;
  }
  const axis = period.axis ?? [];
  const ends = axis.length === 0 ? [] : [dayNumber(axis[0]!), dayNumber(axis.at(-1)!)];
  if (inRange) {
    for (const window of [period.current, period.previous]) {
      if (window.first <= window.last) {
        ends.push(window.first, window.last);
      }
    }
  }
  if (ends.length === 0) {
    return null;
  }
  const lo = Math.max(FIRST_DAY, Math.min(...ends));
  const hi = Math.min(LAST_DAY, Math.max(...ends));
  return lo > hi ? null : { lo: dayString(lo), hi: dayString(hi) };
}

// active_users_measure.rb: distinct local accounts of each window's days as written, whole days, a point per day dated
// YYYY-MM-DDT00:00:00Z (Date#to_time(:utc).iso8601). One read from the previous window's first day to the current one's
// last, clipped to the kept days at `storeNow`, at most MEASURE_ROWS + 1 rows.
function activeUsers(db: Db, period: MeasurePeriod | null, storeNow: number): MeasureResult {
  if (period === null || period.current.first > period.current.last) {
    return { status: "ok", measure: { total: 0, previousTotal: 0, data: [] } };
  }
  const { current, previous } = period;
  const rows = activeLogins(db, dayString(previous.first), dayString(current.last), storeNow, MEASURE_ROWS + 1);
  if (rows.length > MEASURE_ROWS) {
    return { status: "too_many", rows: "logins" };
  }
  // The previous window's last day is the day before the current one's first.
  const [currentFirst, previousLast] = [dayString(current.first), dayString(previous.last)];
  const currentAccounts = new Set<string>();
  const previousAccounts = new Set<string>();
  const perDay = new Map<string, number>();
  for (const row of rows) {
    if (row.day >= currentFirst) {
      currentAccounts.add(row.account_id);
      perDay.set(row.day, (perDay.get(row.day) ?? 0) + 1);
    }
    if (row.day <= previousLast) {
      previousAccounts.add(row.account_id);
    }
  }
  const data = Array.from({ length: current.last - current.first + 1 }, (_, i) => {
    const day = dayString(current.first + i);
    return { date: `${day}T00:00:00Z`, value: perDay.get(day) ?? 0 };
  });
  return { status: "ok", measure: { total: currentAccounts.size, previousTotal: previousAccounts.size, data } };
}

function measureOf(
  db: Db,
  { key, domain, includeSubdomains, period, storeNow }: MeasureInput & { storeNow: number },
): MeasureResult {
  if (key === "active_users") {
    return activeUsers(db, period, storeNow);
  }
  const series = (value: (date: string) => number) =>
    (period?.axis ?? []).map((date) => ({ date, value: value(date) }));
  const inRange = IN_RANGE_MEASURES.has(key);
  if (!inRange && domain === null) {
    return { status: "ok", measure: { total: 0, previousTotal: null, data: series(() => 0) } };
  }
  const walk = walkOf(key, includeSubdomains);
  const days = bucketDays(period, inRange);
  // A candidate needs its time only for a window (an in-range measure with dates) or a point of the series.
  const dated = period !== null && (inRange || (period.axis?.length ?? 0) > 0) ? 1 : 0;
  const buckets = db.all<Bucket>(
    walkSql(walk),
    domain,
    includeSubdomains ? 1 : 0,
    days?.lo ?? null,
    days?.hi ?? null,
    dated,
  );
  // A day with none adds 0.
  const amount = (bucket: Bucket | undefined) =>
    bucket === undefined ? 0 : walk.value === undefined ? bucket.n : (bucket.s ?? 0);
  let candidates = 0;
  let counted = 0;
  let unreadable = 0;
  let domains = 0;
  const byDay = new Map<number, Bucket>();
  for (const bucket of buckets) {
    if (bucket.bucket === "domains") {
      domains = bucket.n;
      continue;
    }
    candidates += bucket.n;
    if (bucket.bucket === "bad") {
      unreadable += bucket.n;
    } else if (bucket.bucket !== "skip") {
      counted += amount(bucket);
      if (bucket.bucket !== "undated" && bucket.bucket !== "out") {
        byDay.set(dayNumber(bucket.bucket), bucket);
      }
    }
  }
  if (domains > MEASURE_DOMAINS) {
    return { status: "too_many", rows: "domains" };
  }
  if (candidates > MEASURE_ROWS) {
    return { status: "too_many", rows: walk.rows };
  }
  if (unreadable > 0) {
    return { status: "unreadable" };
  }
  const data = series((date) => amount(byDay.get(dayNumber(date))));
  if (inRange && period !== null) {
    const current = windowCount(byDay, period.current);
    return { status: "ok", measure: { total: current, previousTotal: windowCount(byDay, period.previous), data } };
  }
  return { status: "ok", measure: { total: counted, previousTotal: null, data } };
}

// In its own read transaction; `storeNow` decides active_users' kept days.
export const adminMeasure = adminReadOperation.atStoreTime("storeNow")<
  MeasureInput & { storeNow: number },
  MeasureResult
>(ADMIN_PERMISSION.viewDashboard, (db, input) => measureOf(db, input));
