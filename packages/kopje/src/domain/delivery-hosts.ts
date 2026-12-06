import type { Db } from "../db/sql";
import { hostDomain, serverDomain } from "../platform/domain-name";
import { MAX_DELIVERY_HOSTS, withinDeliveryHostBound } from "../platform/stored-bounds";
import { readOperation, writeOperation } from "./operation";

// Unavailable delivery hosts (RES-4, RES-5; docs/mastodon-deviations.md, "Unavailable delivery hosts"), as Mastodon's
// DeliveryFailureTracker and UnavailableDomain keep them.

export const FAILURE_DAYS = 7;
export const HOST_IDLE_DAYS = 30;
export const HOST_UNAVAILABLE = "host unavailable";
const DAY_MS = 86_400_000;
const LIST_LIMIT = 100;

export function deliveryHost(inbox: string): string | null {
  try {
    return serverDomain(hostDomain(inbox));
  } catch {
    return null;
  }
}

export type FailureStage = {
  stage: "resolve" | "key" | "sign" | "post" | "budget";
  resolution?: "private" | "none" | "error";
  code?: string | null;
  timeout?: "whole" | "cut";
};

// The lookup codes for a name or records that do not exist (Node's dns.lookup and workerd's).
const NO_SUCH_NAME: ReadonlySet<string> = new Set(["ENOTFOUND", "ENODATA"]);

// docs/mastodon-deviations.md, "Unavailable delivery hosts". Mastodon's 401 to a sender deleted for good has no Kopje
// case: Kopje never deletes a local account.
export function hostCaused(failure: FailureStage | undefined, permanent: boolean): boolean {
  if (failure === undefined || permanent) {
    return false;
  }
  switch (failure.stage) {
    case "resolve":
      return (
        failure.timeout === undefined &&
        (failure.resolution === "none" ||
          failure.resolution === "private" ||
          (failure.resolution === "error" && failure.code != null && NO_SUCH_NAME.has(failure.code)))
      );
    case "post":
      return failure.timeout !== "cut";
    default:
      return false;
  }
}

export function dayOf(now: number): number {
  return Math.floor(now / DAY_MS);
}

const STARTS = `unavailable_since IS NULL AND failure_days + 1 >= ${FAILURE_DAYS}`;

export function recordHostFailure(db: Db, host: string, now: number): void {
  const day = dayOf(now);
  const row = db.first<{ counted: number; starts: number }>(
    `SELECT last_failure_day IS NOT NULL AND last_failure_day >= ?2 AS counted, ${STARTS} AS starts
		FROM delivery_hosts WHERE host = ?1`,
    host,
    day,
  );
  if (row === undefined) {
    if (hostCount(db) >= MAX_DELIVERY_HOSTS) {
      // DATA-5: no host in the log; the operator lists them.
      console.warn({ event: "kopje.delivery.hosts_full" });
      return;
    }
    db.run("INSERT INTO delivery_hosts (host, failure_days, last_failure_day) VALUES (?, 1, ?)", host, day);
    return;
  }
  if (row.counted === 1) {
    return;
  }
  db.run(
    `UPDATE delivery_hosts SET failure_days = min(failure_days + 1, ${FAILURE_DAYS}), last_failure_day = ?2,
			unavailable_since = CASE WHEN ${STARTS} THEN ?3 ELSE unavailable_since END,
			drain_lane = CASE WHEN ${STARTS} THEN '' ELSE drain_lane END,
			drain_id = CASE WHEN ${STARTS} THEN 0 ELSE drain_id END
		WHERE host = ?1`,
    host,
    day,
    now,
  );
  if (row.starts === 1) {
    // DATA-5: no host in the log; `kopje-admin hosts` lists it.
    console.warn({ event: "kopje.delivery.host_unavailable" });
  }
}

function hostCount(db: Db): number {
  return db.first<{ n: number }>("SELECT count(*) AS n FROM delivery_hosts")?.n ?? 0;
}

export type HostClear = "delivered" | "received" | "restarted";

export function clearHost(db: Db, host: string | null, cause: HostClear): boolean {
  if (host === null) {
    return false;
  }
  const gone = db.first<{ unavailable: number }>(
    "DELETE FROM delivery_hosts WHERE host = ? RETURNING unavailable_since IS NOT NULL AS unavailable",
    host,
  );
  if (gone?.unavailable === 1) {
    // DATA-5: the cause only.
    console.warn({ event: "kopje.delivery.host_restored", cause });
  }
  return gone !== undefined;
}

const RECEIVED_INBOX_BYTES = 2048;

// As Mastodon's inbox resets its signer's inbox host; a signer can clear a host it does not control (RES-5, accepted).
export function clearSenderHost(db: Db, accountId: string): void {
  const inbox = db.first<{ inbox: string | null }>(
    `SELECT CASE WHEN typeof(inbox_url) = 'text' AND length(CAST(inbox_url AS BLOB)) <= ${RECEIVED_INBOX_BYTES}
			THEN inbox_url END AS inbox FROM accounts WHERE id = ?`,
    accountId,
  )?.inbox;
  if (inbox !== null && inbox !== undefined) {
    clearHost(db, deliveryHost(inbox), "received");
  }
}

export function hostUnavailable(db: Db, host: string | null): boolean {
  return (
    host !== null &&
    db.first("SELECT 1 AS yes FROM delivery_hosts WHERE host = ? AND unavailable_since IS NOT NULL", host) !== undefined
  );
}

export function forgetIdleHosts(db: Db, now: number, limit: number): number {
  return db.all(
    `DELETE FROM delivery_hosts WHERE host IN (SELECT host FROM delivery_hosts INDEXED BY delivery_hosts_idle
			WHERE unavailable_since IS NULL AND last_failure_day <= ?1 ORDER BY last_failure_day LIMIT ?2)
		RETURNING 1 AS gone`,
    dayOf(now) - HOST_IDLE_DAYS,
    limit,
  ).length;
}

export function markStopped(db: Db, host: string, now: number): "stopped" | "hosts-full" {
  if (db.first("SELECT 1 AS yes FROM delivery_hosts WHERE host = ?", host) === undefined) {
    if (hostCount(db) >= MAX_DELIVERY_HOSTS) {
      const evicted = db.first(
        `DELETE FROM delivery_hosts WHERE host = (SELECT host FROM delivery_hosts INDEXED BY delivery_hosts_idle
					WHERE unavailable_since IS NULL ORDER BY last_failure_day LIMIT 1) RETURNING 1 AS gone`,
      );
      if (evicted === undefined) {
        return "hosts-full";
      }
      // DATA-5: no host in the log.
      console.warn({ event: "kopje.delivery.host_evicted" });
    }
  }
  db.run(
    `INSERT INTO delivery_hosts (host, failure_days, unavailable_since, drain_lane, drain_id) VALUES (?1, 0, ?2, '', 0)
		ON CONFLICT (host) DO UPDATE SET unavailable_since = coalesce(unavailable_since, excluded.unavailable_since),
			drain_lane = '', drain_id = 0`,
    host,
    now,
  );
  return "stopped";
}

export type DeliveryHost = {
  host: string;
  failureDays: number;
  lastFailureDay: string | null;
  unavailableSince: string | null;
  draining: boolean;
};

export type DeliveryHostsPage = { hosts: DeliveryHost[]; next: string | null };

const MAX_DATE_MS = 8_640_000_000_000_000;

function isoOf(ms: number | null): string | null {
  return ms === null || ms > MAX_DATE_MS ? null : new Date(ms).toISOString();
}

export const deliveryHostsPage = readOperation<{ after?: string; limit?: number }, DeliveryHostsPage>(
  (db, { after, limit }) => {
    const max = Math.max(1, Math.min(limit ?? LIST_LIMIT, LIST_LIMIT));
    const rows = db.all<{
      host: string;
      failure_days: number;
      last_failure_day: number | null;
      unavailable_since: number | null;
      draining: number;
    }>(
      `SELECT host, failure_days, last_failure_day, unavailable_since, drain_lane IS NOT NULL AS draining
			FROM delivery_hosts WHERE host > ?1 ORDER BY host LIMIT ?2`,
      after ?? "",
      max,
    );
    return {
      hosts: rows.map((r) => ({
        host: r.host,
        failureDays: r.failure_days,
        lastFailureDay: r.last_failure_day === null ? null : (isoOf(r.last_failure_day * DAY_MS)?.slice(0, 10) ?? null),
        unavailableSince: isoOf(r.unavailable_since),
        draining: r.draining === 1,
      })),
      next: rows.length === max ? (rows.at(-1)?.host ?? null) : null,
    };
  },
);

export const restartDeliveryHost = writeOperation<{ host: string }, { restarted: boolean }>((db, { host }) => ({
  restarted: withinDeliveryHostBound(host) && clearHost(db, host, "restarted"),
}));
