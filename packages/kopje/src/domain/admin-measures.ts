import { ACCOUNTS_ID_INDEX, MEDIA_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { STILL_OUTPUT_LIMIT } from "../platform/av-bytes";
import { isoTimeSql, REMOTE_MEDIA_ACCOUNT_INDEX, STILL_CHARGE_MAX } from "../platform/stored-bounds";
import { deletingSql } from "./audience";
import { ADMIN_PERMISSION, adminReadOperation } from "./auth";
import { activeLogins } from "./instance-activity";
import { reservationOf } from "./remote-media";

// The measures Kopje serves of Mastodon's Admin::Metrics::Measure (app/lib/admin/metrics/measure/*.rb, v4.7.5, the
// same as v4.5.21's), to the OAuth admin with view_dashboard (VIS-29). Each is computed exactly or refused: a
// walk reads at most MEASURE_ROWS + 1 raw candidates, and one more than MEASURE_ROWS answers `too_many` (422), never
// an undercount.
//
// - active_users: the local accounts with a login on each UTC day (activity_logins, instance-activity.ts), counted
//   exactly where Mastodon's HyperLogLog estimates (activeUsers): not a walk, one read of at most MEASURE_ROWS + 1
//   candidate login rows of the days kept at the Store's clock (storeNow, activeLogins; its edges: RES-4).
// - new_users: the local accounts by local_accounts.created_at (new_users_measure.rb).
// - opened_reports: the reports, local and inbound, by created_at (opened_reports_measure.rb).
// - resolved_reports: the resolved reports by action_taken_at (resolved_reports_measure.rb); an unresolved report's
//   NULL is no time, not an unreadable one, and a reopened report is unresolved again.
// - instance_accounts: the domain's accounts that are not being deleted (deleted_at NULL), by created_at.
// - instance_follows: local accounts' accepted follows of the domain's accounts, by follows.created_at.
// - instance_followers: the domain's accounts' accepted follows of local accounts, by follows.created_at. Every stored
//   follow has a local side, so both follow measures count what Mastodon's Follow rows of a local account count. A
//   follow that began as a request takes its acceptance's time (account-actions.ts answerPendingFollow, inbox.ts
//   accept), when Mastodon creates the Follow (follow_request.rb:33-45); one accepted before 0.10.0 keeps the
//   request's (docs/mastodon-deviations.md, "Admin measures and retention"). The totals count the stored accepted
//   edges.
// - instance_reports: the reports whose target is on the domain, by reports.created_at.
// - instance_media_attachments: the bytes Kopje's cache (remote-media.ts, MEDIA-7) holds for the domain's accounts'
//   attachments, by the attachment row's created_at: each stored attachment file and thumbnail slot's object charge,
//   less a queued still's reservation, so a recorded video still counts where Mastodon 4.7.5 counts the original and
//   its custom thumbnail (media_attachment.rb:317-319). Avatars, headers, emoji, pending and failed slots add nothing;
//   reserved and doomed objects no slot shows. No account, suspension or block is excluded: the cache retires the
//   bytes. The slots are found by their account_id, the cache's copy of the attachment row's, which every writer copies
//   from that row and none changes (insertSlot from syncAttachmentFiles); the total is exact or refused while that
//   holds, and on a Store edited to break it the slot's domain refuses (B5) while the attachment owner's domain answers
//   without those bytes (docs/mastodon-deviations.md).
//
// Ranges (Mastodon 4.7.5's base_measure.rb:95-105): an in-range measure (IN_RANGE_MEASURES) totals its rows from the
// start date's 00:00 UTC to the end date's 00:00 UTC, both included, the dates as the caller wrote them
// (DateTime#to_date keeps the offset); previous_total the same window moved back by L + 1 days, L = end date − start
// date, so the time of day does not move it. active_users counts whole days, its series one point per day of the
// window as written. The other series are QueryHelper's axis (measurePeriod), each day with its rows
// (date_trunc('day', t)). The handler builds the axis, and caps it at MEASURE_DAYS, only when a key other than
// active_users is requested, and caps active_users' written window at MEASURE_DAYS only when it is requested. The
// instance_* totals count all time, with include_subdomains the subdomains' rows too; their series count the domain
// itself only, as account_domain_sql compares with a LIKE that has no wildcard (query_helper.rb:26-32).
//
// Stored times are read through isoTimeSql (the 24-byte form Kopje writes): a candidate whose needed time is anything
// else (an import's 'now', a NUL, an oversized value) makes the measure `unreadable` (422) rather than drop it. A time
// is needed only for a window or a point: an in-range measure needs it whenever the request has dates, an instance_*
// measure only when its series has a point (a nonempty axis). A stored value instance_media_attachments sums is judged
// with or without dates (MEDIA_VALUE's checks B1 to B9), and one no writer produces makes it `unreadable` too.
//
// The walks (RES-7) take raw candidates by one index in an inner query capped at MEASURE_ROWS + 1, and judge them
// (state, deletion, domain, resolution, time) outside it, so no residual predicate lets a walk read past its cap.
// CROSS JOIN fixes the loop order and INDEXED BY the index, whatever the statistics say.
// - new_users: local_accounts. opened_reports, resolved_reports: reports. instance_reports: reports, each target read
//   by key.
// - instance_accounts: the domain's range of accounts_domain_username. With include_subdomains, the distinct domains
//   by a skip-scan of that index (instancePeers' seek), each domain visited counted, matching or not, up to
//   MEASURE_DOMAINS (one more answers `too_many`), then each matching domain's range, all under the one cap.
// - instance_follows: each local account's edges by follows_pair (account_id first), each target read by key;
//   instance_followers: by follows_target (target_account_id first), each follower read by key. Pending requests and
//   follows between local accounts are candidates too. Neither index is partial and the inner query has no term on
//   follows but the join, so SQLite builds no Bloom filter on follows (a loop over every follow before the cap). Each
//   local account costs one probe, empty or not.
// - instance_media_attachments: instance_accounts' accounts, each LEFT JOINed to its slots by remote_media_account, so
//   an account without a slot and a slot of another kind are candidates too; each kept slot's object and still by
//   their primary keys and its attachment row by MEDIA_ID_INDEX, unique keys that add no candidate.
//
// The totals fall as the domain job severs a blocked domain's follows (R38), each round in its own transaction. Kopje
// has no 5-minute cache (base_measure.rb:59-66): each request reads the Store.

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

// The measures whose total is in the time range (total_in_time_range? true): they need both dates and give
// previous_total.
export const IN_RANGE_MEASURES: ReadonlySet<ServedMeasure> = new Set([
  "active_users",
  "new_users",
  "opened_reports",
  "resolved_reports",
]);

const DAY_MS = 86_400_000;
const DAY_US = 86_400_000_000n;
const DAY_NS = 86_400_000_000_000n;

// A YYYY-MM-DD date as days since 1970-01-01 (years below 100 included, which Date.UTC would move).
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

// The days a start_at or end_at may name, both as written and as a UTC instant: after the Gregorian reform, where
// Ruby's Date (Julian before 1582-10-15) and JavaScript's proleptic Gregorian calendar agree, and a year short of
// 9999, so the axis, the windows and the buckets keep four-digit years. Outside them a date is invalid (422).
const MEASURE_FIRST_DAY = dayNumber("1583-01-01");
const MEASURE_LAST_DAY = dayNumber("9998-12-31");

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

// True when a parsed time lies within MEASURE_FIRST_DAY and MEASURE_LAST_DAY, as written and as an instant.
export function measurableTime(time: MeasureTime): boolean {
  const instant = Number(floorDiv(time.ns, DAY_NS));
  return [time.date, instant].every((day) => day >= MEASURE_FIRST_DAY && day <= MEASURE_LAST_DAY);
}

// A start_at or end_at as Mastodon reads it (to_datetime): `date` the calendar day the caller wrote (DateTime#to_date
// keeps the offset), as days since 1970-01-01, and `ns` the instant in nanoseconds since the epoch.
export type MeasureTime = { date: number; ns: bigint };

// Calendar days, both included, as days since 1970-01-01; none when first > last.
type DayWindow = { first: number; last: number };

// A request's dates: the series' axis (UTC dates; null when no requested key uses it), the total's window and the
// previous one.
export type MeasurePeriod = { axis: string[] | null; current: DayWindow; previous: DayWindow };

export type MeasureRows = "accounts" | "reports" | "follows" | "media" | "logins" | "domains";

export type MeasureValue = { total: number; previousTotal: number | null; data: { date: string; value: number }[] };

export type MeasureResult =
  | { status: "ok"; measure: MeasureValue }
  | { status: "too_many"; rows: MeasureRows }
  | { status: "unreadable" };

// `domain` is normalized, or null for none or one that is no domain name, which no account's domain equals: its
// instance_* total is 0 (Mastodon counts the local accounts for an absent domain). `period` is null without both
// dates, and never for an in-range measure (the handler refuses it).
export type MeasureInput = {
  key: ServedMeasure;
  domain: string | null;
  includeSubdomains: boolean;
  period: MeasurePeriod | null;
};

// The period of start_at and end_at, with the axis only when `axis` asks for it (a requested key other than
// active_users uses it), or `too_long` when that axis passes MEASURE_DAYS days. The axis is QueryHelper's
// (query_helper.rb:18-24): generate_series(start_at::timestamp, end_at::timestamp, '1 day')::date of each instant as
// Rails quotes it (UTC, microseconds truncated), none when end_at < start_at; at most MEASURE_DAYS + 1 steps are
// generated, one past the cap to detect it. The windows are BaseMeasure's time_period and previous_time_period.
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

// True when an account's domain `column` is the request's domain (?1), or with ?2 a subdomain of it, by bytes.
const matchSql = (column: string) =>
  `coalesce(${column} = ?1 OR (?2 AND substr(CAST(${column} AS BLOB), -length(CAST(?1 AS BLOB)) - 1)
		= CAST('.' || ?1 AS BLOB)), 0)`;

// A walk: its candidates (`from`, before the cap) and, per candidate, whether it counts (`kept`), whether it needs
// its time (`dated`: for a window or the series; ?5 is 1 when it is dated, measureOf) and the time (`time`). A value
// walk sums `value` over its counted candidates where a counting walk counts them; a NULL value is unreadable.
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

// The instance_* candidates of accounts: the domain's range of accounts_domain_username, or with include_subdomains
// each matched domain's (PEERS).
const domainAccounts = (includeSubdomains: boolean, joins = "") =>
  includeSubdomains
    ? {
        with: PEERS,
        from: `matched k CROSS JOIN accounts a INDEXED BY accounts_domain_username ON a.domain = k.domain${joins}`,
      }
    : { from: `accounts a INDEXED BY accounts_domain_username${joins} WHERE a.domain = ?1` };

// The slots whose bytes instance_media_attachments counts: an attachment's file and its icon.
const MEDIA_KINDS = "m.kind IN ('attachment', 'thumbnail')";

// The kinds and categories of MEDIA_KINDS the cache takes, each with its reservation (reservationOf: the file and an
// image's still).
export const MEDIA_FILES = (["attachment", "thumbnail"] as const).flatMap((kind) =>
  (["image", "video", "audio"] as const).flatMap((category) => {
    const max = reservationOf(kind, category);
    return max === null ? [] : [{ kind, category, max }];
  }),
);

// Each candidate's account `a`, then its slots `m` (an account without one is one candidate), and for MEDIA_KINDS the
// slot's stored object `o`, its still `st` and its attachment row `x`, each by a unique key inside the capped stage.
const MEDIA_JOINS = `
		LEFT JOIN remote_media m INDEXED BY ${REMOTE_MEDIA_ACCOUNT_INDEX} ON m.account_id = a.id
		LEFT JOIN remote_media_objects o ON ${MEDIA_KINDS} AND o.token = m.token
		LEFT JOIN remote_media_stills st ON ${MEDIA_KINDS} AND st.token = m.token
		LEFT JOIN media_attachments x INDEXED BY ${MEDIA_ID_INDEX} ON ${MEDIA_KINDS} AND x.id = m.owner_id`;

// A kept slot's bytes: its object's charge less a queued still's (a claim's reservation, or 0), so a recorded still
// counts. NULL, unreadable, for a ledger no writer of remote-media.ts and remote-media-stills.ts produces: no object
// for the token (B1), an object not stored (B2), of another slot (B3) or kind (B4), no attachment row or one of
// another account (B5), a still of a slot other than a video attachment's (B6), a queued still charged other than
// 0 or a claim's STILL_OUTPUT_LIMIT with no outcome (B7), a recorded still outside 1 to STILL_CHARGE_MAX (B8), or a
// file (the charge less any still's) outside 0 to the reservation of its kind and category (B9).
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

// A walk's statement: one row per bucket: each day from ?3 to ?4 that has candidates, 'skip' (not counted), 'undated'
// (counted, no time needed), 'bad' (a needed time unreadable) and 'out' (a time outside those days), and for a walk
// with peers 'domains' (the domains the skip-scan visited). `n` counts a bucket's candidates, `m` those at 00:00:00.000
// UTC exactly, and a value walk's `s` sums their values, 'bad' also for a NULL value, judged before the time so an
// unreadable value refuses with or without dates. Each bucket is at most 10 bytes and two integers, three for a value
// walk. A counting walk's statement has no value part, so its text is the same as before value walks.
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

// `s` is a value walk's sum of its bucket's values.
type Bucket = { bucket: string; n: number; m: number; s?: number | null };

// A window's rows: those of the days from its first, included, to its last, excluded, and the last day's at 00:00.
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

// The days the buckets keep apart: the axis and, for an in-range measure, each window that holds a day, within the
// days a stored time can name; null when there are none.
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

// active_users (active_users_measure.rb): the distinct local accounts of the login rows (activity_logins, a row per
// account and UTC day) of each window's days as written, whole days, and a point per day of the current window, dated
// YYYY-MM-DDT00:00:00Z (Date#to_time(:utc).iso8601). One read of the days from the previous window's first to the
// current one's last, clipped to the days kept at the Store's time `storeNow` (activeLogins), returns at most
// MEASURE_ROWS + 1 candidate rows; more than MEASURE_ROWS candidates answer `too_many`. Mastodon's HyperLogLog
// estimates; this counts.
function activeUsers(db: Db, period: MeasurePeriod | null, storeNow: number): MeasureResult {
  if (period === null || period.current.first > period.current.last) {
    return { status: "ok", measure: { total: 0, previousTotal: 0, data: [] } };
  }
  const { current, previous } = period;
  const rows = activeLogins(db, dayString(previous.first), dayString(current.last), storeNow, MEASURE_ROWS + 1);
  if (rows.length > MEASURE_ROWS) {
    return { status: "too_many", rows: "logins" };
  }
  // The read spans the previous window's first day to the current one's last; the previous window's last day is the
  // day before the current one's first.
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
  // What a counted bucket adds: its candidates, or a value walk's sum of their values; a day with none adds 0.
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

// One measure, in its own read transaction, with the Store's time in `storeNow` (active_users' kept days).
export const adminMeasure = adminReadOperation.atStoreTime("storeNow")<
  MeasureInput & { storeNow: number },
  MeasureResult
>(ADMIN_PERMISSION.viewDashboard, (db, input) => measureOf(db, input));
