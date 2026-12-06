import { ACCOUNTS_ID_INDEX, LOCAL_ACCOUNTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { followActivity, followAnswerActivity, followUri, recordOutbound } from "./activities";
import { addressedInboxSql, availableLocalSql, availableSql, blockedSql, followableBySql } from "./audience";
import { inboxCovered, isDeliverableInbox, recheckAtSql } from "./deliveries";
import { HANDSHAKE_REPLAYS, type JobTable, nextJob, REJECT_REPLAYS, runJobItem } from "./job-attempts";
import { readOperation, writeOperation } from "./operation";

// Held handshakes and Rejects (VIS-30): a Follow, Accept or Reject the send-time check dropped is recorded again with
// its original id (ID-7) once eligible, each step a job (RES-5). A Reject goes to its whole audience, as Mastodon's
// block services send it through RejectFollowService; a held Reject ends once the pair holds a follow (NET-2).

export const HANDSHAKE_REPLAYS_PER_ROUND = 20;

// The key is an INTEGER read as TEXT (DATA-6).
type Hold = { t: JobTable; key: string; check_at: number; due_at: number | null; attempts: number };

type Follow = {
  id: string;
  state: string;
  uri: string | null;
  follower: string;
  target: string;
  follower_uri: string;
  target_uri: string;
  follower_local: number;
  target_local: number;
};

const FOLLOW = `SELECT CAST(f.id AS TEXT) AS id, f.state, f.uri, f.account_id AS follower, f.target_account_id AS target,
		fa.uri AS follower_uri, ta.uri AS target_uri, fa.domain IS NULL AS follower_local, ta.domain IS NULL AS target_local
	FROM main.follows f
		CROSS JOIN main.accounts fa INDEXED BY ${ACCOUNTS_ID_INDEX} ON fa.id = f.account_id
		CROSS JOIN main.accounts ta INDEXED BY ${ACCOUNTS_ID_INDEX} ON ta.id = f.target_account_id
	WHERE f.id = CAST(?1 AS INTEGER)`;

// A Follow is held while its target's move is being resolved, as the follow API holds a new one (R21).
const ELIGIBILITY = `SELECT
		(SELECT ${availableLocalSql("l")} FROM main.local_accounts l WHERE l.account_id = ?1) IS 1 AS local,
		${availableSql("?2")} AS remote,
		CASE ?3 WHEN 'Follow' THEN ${followableBySql("?2", "?1")} AND r.move_pending = 0
			ELSE NOT ${blockedSql("?1", "?2")} END AS allowed,
		${addressedInboxSql("r")} AS inbox
	FROM main.accounts r INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE r.id = ?2`;

const END = "DELETE FROM handshake_replays WHERE follow_id = CAST(?1 AS INTEGER)";

const RECHECK = `UPDATE handshake_replays SET check_at = ${recheckAtSql("?2")} WHERE follow_id = CAST(?1 AS INTEGER)`;

type Outcome = "replayed" | "deferred" | "ended";

function replay(db: Db, followId: string, now: number): Outcome {
  const follow = db.first<Follow>(FOLLOW, followId);
  const kind =
    follow === undefined
      ? null
      : follow.follower_local === 1 && follow.target_local === 0 && follow.state === "pending"
        ? "Follow"
        : follow.follower_local === 0 && follow.target_local === 1 && follow.state === "accepted"
          ? "Accept"
          : null;
  if (follow === undefined || kind === null) {
    db.run(END, followId);
    return "ended";
  }
  const [local, remote] = kind === "Follow" ? [follow.follower, follow.target] : [follow.target, follow.follower];
  const eligible = db.first<{ local: number; remote: number; allowed: number; inbox: string | null }>(
    ELIGIBILITY,
    local,
    remote,
    kind,
  );
  const deliverable =
    eligible !== undefined &&
    eligible.local === 1 &&
    eligible.remote === 1 &&
    eligible.allowed === 1 &&
    isDeliverableInbox(eligible.inbox) &&
    !inboxCovered(db, eligible.inbox);
  const recorded =
    deliverable &&
    (kind === "Follow"
      ? recordOutbound(
          db,
          local,
          followActivity({
            followUri: follow.uri ?? followUri(follow.follower_uri, follow.id),
            actorUri: follow.follower_uri,
            targetUri: follow.target_uri,
            targetId: follow.target,
          }),
          now,
        )
      : recordOutbound(
          db,
          local,
          followAnswerActivity("Accept", {
            localActorUri: follow.target_uri,
            followerUri: follow.follower_uri,
            followerId: follow.follower,
            followUri: follow.uri,
            edgeId: follow.id,
          }),
          now,
        ));
  if (recorded) {
    db.run(END, followId);
    return "replayed";
  }
  db.run(RECHECK, followId, now);
  return "deferred";
}

// The hold is read by rowid in a LIMIT 1 subquery, which stale statistics cannot turn into a scan (RES-7).
const REJECT_HOLD = `SELECT r.account_id AS local_id, r.follower_id, CAST(r.follow_uri AS BLOB) AS follow_uri,
		CAST(r.edge_id AS TEXT) AS edge_id, CAST(la.uri AS BLOB) AS local_uri, CAST(fa.uri AS BLOB) AS follower_uri,
		fa.domain IS NOT NULL AS remote, l.account_id IS NOT NULL AS local,
		EXISTS (SELECT 1 FROM main.follows f INDEXED BY follows_pair
			WHERE f.account_id = r.follower_id AND f.target_account_id = r.account_id) AS followed,
		(l.account_id IS NOT NULL AND ${availableLocalSql("l")}) AS local_available,
		${availableSql("r.follower_id")} AS follower_available, ${addressedInboxSql("fa")} AS inbox
	FROM (SELECT account_id, follower_id, follow_uri, edge_id FROM main.reject_replays
			WHERE id = CAST(?1 AS INTEGER) LIMIT 1) r
		CROSS JOIN main.accounts la INDEXED BY ${ACCOUNTS_ID_INDEX} ON la.id = r.account_id
		CROSS JOIN main.accounts fa INDEXED BY ${ACCOUNTS_ID_INDEX} ON fa.id = r.follower_id
		LEFT JOIN main.local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = r.account_id`;

type RejectHold = {
  local_id: string;
  follower_id: string;
  follow_uri: ArrayBuffer | null;
  edge_id: string | null;
  local_uri: ArrayBuffer;
  follower_uri: ArrayBuffer;
  remote: number;
  local: number;
  followed: number;
  local_available: number;
  follower_available: number;
  inbox: string | null;
};

const END_REJECT = "DELETE FROM reject_replays WHERE id = CAST(?1 AS INTEGER)";

const RECHECK_REJECT = `UPDATE reject_replays SET check_at = ${recheckAtSql("?2")} WHERE id = CAST(?1 AS INTEGER)`;

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ENCODER = new TextEncoder();

// A decoded non-UTF-8 identity, hashed or signed, would name another Follow (ID-7); its throw logs no fields (DATA-5).
function exactText(bytes: ArrayBuffer): string | null {
  let text: string;
  try {
    text = STRICT_UTF8.decode(bytes);
  } catch {
    return null;
  }
  const raw = new Uint8Array(bytes);
  const again = ENCODER.encode(text);
  return again.length === raw.length && again.every((byte, i) => byte === raw[i]) ? text : null;
}

class InvalidRejectIdentity extends Error {}

function replayReject(db: Db, id: string, now: number): Outcome {
  const hold = db.first<RejectHold>(REJECT_HOLD, id);
  if (hold === undefined || hold.remote !== 1 || hold.local !== 1 || hold.followed === 1) {
    db.run(END_REJECT, id);
    return "ended";
  }
  const followUri = hold.follow_uri === null ? null : exactText(hold.follow_uri);
  const localActorUri = exactText(hold.local_uri);
  const followerUri = exactText(hold.follower_uri);
  if ((hold.follow_uri !== null && followUri === null) || localActorUri === null || followerUri === null) {
    console.warn({ event: "kopje.jobs.reject_replay.invalid_identity" });
    throw new InvalidRejectIdentity("a held Reject's identity is not valid UTF-8");
  }
  const deliverable =
    hold.local_available === 1 &&
    hold.follower_available === 1 &&
    isDeliverableInbox(hold.inbox) &&
    !inboxCovered(db, hold.inbox);
  const recorded =
    deliverable &&
    recordOutbound(
      db,
      hold.local_id,
      followAnswerActivity("Reject", {
        localActorUri,
        followerUri,
        followerId: hold.follower_id,
        followUri,
        edgeId: hold.edge_id ?? "",
      }),
      now,
    );
  if (recorded) {
    db.run(END_REJECT, id);
    return "replayed";
  }
  db.run(RECHECK_REJECT, id, now);
  return "deferred";
}

function dueHold(db: Db, now: number): Hold | undefined {
  const next = (t: JobTable, key: string): Hold | undefined => {
    const row = nextJob<{ key: string; check_at: number; due_at: number | null }>(db, t, now, {
      columns: `CAST(${key} AS TEXT) AS key, check_at, due_at`,
    });
    return row === undefined ? undefined : { t, ...row };
  };
  const found = [next(HANDSHAKE_REPLAYS, "follow_id"), next(REJECT_REPLAYS, "id")].filter(
    (hold): hold is Hold => hold !== undefined,
  );
  const retries = found.filter((hold) => hold.attempts > 0);
  const time = (hold: Hold) => (hold.attempts > 0 ? (hold.due_at ?? 0) : hold.check_at);
  let hold: Hold | undefined;
  for (const candidate of retries.length > 0 ? retries : found) {
    if (hold === undefined || time(candidate) < time(hold)) {
      hold = candidate;
    }
  }
  return hold === undefined || (hold.attempts === 0 && hold.check_at > now) ? undefined : hold;
}

export type HandshakeStep = { done: boolean; delivers: boolean };

export const handshakeReplayStep = writeOperation<{ now: number }, HandshakeStep>((db, { now }) => {
  const hold = dueHold(db, now);
  if (hold === undefined) {
    return { done: true, delivers: false };
  }
  const ran = runJobItem(db, hold.t, [hold.key], hold.attempts, now, () =>
    hold.t === REJECT_REPLAYS ? replayReject(db, hold.key, now) : replay(db, hold.key, now),
  );
  return { done: false, delivers: ran.ok && ran.value === "replayed" };
});

export const handshakeReplaysDue = readOperation<{ now: number }, boolean>(
  (db, { now }) => dueHold(db, now) !== undefined,
);
