import { ACCOUNTS_ID_INDEX, MEDIA_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { STILL_OUTPUT_LIMIT } from "../platform/av-bytes";
import { isoTimeSql, REMOTE_MEDIA_ACCOUNT_INDEX, STILL_CHARGE_MAX } from "../platform/stored-bounds";
import { deletingSql } from "./audience";
import { ADMIN_PERMISSION, adminReadOperation } from "./auth";
import { activeLogins } from "./instance-activity";
import { reservationOf } from "./remote-media";

// Mastodon's Admin::Metrics::Measure (measure/*.rb, v4.7.5), to the OAuth admin with view_dashboard (VIS-29). Each is
// exact or refused (422), never an undercount; docs/mastodon-deviations.md ("Admin measures and retention") has where
// they depart. Ranges follow base_measure.rb:95-105 (DateTime#to_date keeps the offset), and instance_* series count
// the domain itself only, as account_domain_sql's LIKE has no wildcard (query_helper.rb:26-32).
// The walks (RES-7) take raw candidates in an inner query capped at MEASURE_ROWS + 1 and judge them outside it, so no
// residual predicate reads past the cap; CROSS JOIN fixes the loop order and INDEXED BY the index. The follow walks'
// indexes are not partial and the inner query has no term on follows but the join, so SQLite builds no Bloom filter
// on follows.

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

export type WalkedMeasure = Exclude<ServedMeasure, "active_users">;

// total_in_time_range? true.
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

function dayString(day: number): string {
  const at = new Date(day * DAY_MS);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${String(at.getUTCFullYear()).padStart(4, "0")}-${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())}`;
}

const FIRST_DAY = dayNumber("0000-01-01");
const LAST_DAY = dayNumber("9999-12-31");

// Where Ruby's Date (Julian before 1582-10-15) and JavaScript's proleptic Gregorian agree, and short of year 9999.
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

// As Mastodon reads it (to_datetime): to_date keeps the offset.
export type MeasureTime = { date: number; ns: bigint };

type DayWindow = { first: number; last: number };

export type MeasurePeriod = { axis: string[] | null; current: DayWindow; previous: DayWindow };

export type MeasureRows = "accounts" | "reports" | "follows" | "media" | "logins" | "domains";

export type MeasureValue = { total: number; previousTotal: number | null; data: { date: string; value: number }[] };

export type MeasureResult =
  | { status: "ok"; measure: MeasureValue }
  | { status: "too_many"; rows: MeasureRows }
  | { status: "unreadable" };

// A null domain's instance_* total is 0, where Mastodon counts the local accounts.
export type MeasureInput = {
  key: ServedMeasure;
  domain: string | null;
  includeSubdomains: boolean;
  period: MeasurePeriod | null;
};

// QueryHelper's axis (query_helper.rb:18-24): generate_series over each instant as Rails quotes it (UTC, microseconds
// truncated). The windows are BaseMeasure's time_period and previous_time_period.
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

const matchSql = (column: string) =>
  `coalesce(${column} = ?1 OR (?2 AND substr(CAST(${column} AS BLOB), -length(CAST(?1 AS BLOB)) - 1)
		= CAST('.' || ?1 AS BLOB)), 0)`;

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

const ON_DOMAIN = "?5 AND a.domain = ?1";

const domainAccounts = (includeSubdomains: boolean, joins = "") =>
  includeSubdomains
    ? {
        with: PEERS,
        from: `matched k CROSS JOIN accounts a INDEXED BY accounts_domain_username ON a.domain = k.domain${joins}`,
      }
    : { from: `accounts a INDEXED BY accounts_domain_username${joins} WHERE a.domain = ?1` };

const MEDIA_KINDS = "m.kind IN ('attachment', 'thumbnail')";

export const MEDIA_FILES = (["attachment", "thumbnail"] as const).flatMap((kind) =>
  (["image", "video", "audio"] as const).flatMap((category) => {
    const max = reservationOf(kind, category);
    return max === null ? [] : [{ kind, category, max }];
  }),
);

const MEDIA_JOINS = `
		LEFT JOIN remote_media m INDEXED BY ${REMOTE_MEDIA_ACCOUNT_INDEX} ON m.account_id = a.id
		LEFT JOIN remote_media_objects o ON ${MEDIA_KINDS} AND o.token = m.token
		LEFT JOIN remote_media_stills st ON ${MEDIA_KINDS} AND st.token = m.token
		LEFT JOIN media_attachments x INDEXED BY ${MEDIA_ID_INDEX} ON ${MEDIA_KINDS} AND x.id = m.owner_id`;

// NULL, unreadable, for a ledger no writer of remote-media.ts and remote-media-stills.ts produces: no object for the
// token (B1), an object not stored (B2), of another slot (B3) or kind (B4), no attachment row or one of another account
// (B5), a still of a slot other than a video attachment's (B6), a queued still charged other than 0 or a claim's
// STILL_OUTPUT_LIMIT with no outcome (B7), a recorded still outside 1 to STILL_CHARGE_MAX (B8), or a file outside 0 to
// its kind and category's reservation (B9).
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

// active_users_measure.rb: a point per day dated YYYY-MM-DDT00:00:00Z (Date#to_time(:utc).iso8601).
function activeUsers(db: Db, period: MeasurePeriod | null, storeNow: number): MeasureResult {
  if (period === null || period.current.first > period.current.last) {
    return { status: "ok", measure: { total: 0, previousTotal: 0, data: [] } };
  }
  const { current, previous } = period;
  const rows = activeLogins(db, dayString(previous.first), dayString(current.last), storeNow, MEASURE_ROWS + 1);
  if (rows.length > MEASURE_ROWS) {
    return { status: "too_many", rows: "logins" };
  }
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
  const dated = period !== null && (inRange || (period.axis?.length ?? 0) > 0) ? 1 : 0;
  const buckets = db.all<Bucket>(
    walkSql(walk),
    domain,
    includeSubdomains ? 1 : 0,
    days?.lo ?? null,
    days?.hi ?? null,
    dated,
  );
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

export const adminMeasure = adminReadOperation.atStoreTime("storeNow")<
  MeasureInput & { storeNow: number },
  MeasureResult
>(ADMIN_PERMISSION.viewDashboard, (db, input) => measureOf(db, input));
