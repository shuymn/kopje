import { ACCOUNTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import {
  type Account,
  accountPage,
  accountsOf,
  type Page,
  type PageQuery,
  presentFor,
  type PresentInput,
  type RelationshipResult,
  relationshipResult,
  routeAccountId,
} from "./accounts";
import { blockActivity, blockUri, followAnswerActivity, recordOutbound, undoBlockActivity } from "./activities";
import { admit, admittedPage, ARRAY_ANSWER_BYTES } from "./answer-budget";
import { activeMuteSql, inDomainSql } from "./audience";
import { userReadOperation, userWriteOperation } from "./auth";
import { severCollections } from "./collections";
import { leaveConversationsWith } from "./conversations";
import { DOMAIN_BLOCK_CLEANUPS, nextJob, runJobItem } from "./job-attempts";
import { END_FOLLOW_NOTIFICATIONS_SQL } from "./notifications";
import { writeOperation } from "./operation";
import { retractFollow } from "./retractions";
import { type EndedFollow, unfollowRemote } from "./unfollow";
import { edgeRangeSql } from "./windows";

// Blocks, mutes and domain blocks of local users (Mastodon's BlockService, UnblockService, MuteService, UnmuteService,
// AfterBlockDomainFromAccountService), recorded here with the relationships they end. A domain block matches as
// AccountDomainBlock does (inDomainSql) and ends follows in a durable cleanup of bounded batches (RES-6, RES-7); an
// unblock does not bring back what it removed.

export const DOMAIN_BLOCK_WINDOW = 500;
export const DOMAIN_BLOCK_BATCHES_PER_RUN = 4;

type Party = { id: string; uri: string; local: number };

function party(db: Db, id: string): Party | undefined {
  return db.first<Party>("SELECT id, uri, domain IS NULL AS local FROM accounts WHERE id = ?", id);
}

// As UnfollowService and RejectFollowService. severing (R38): a remote follower's pending request is deleted without a
// Reject, as DeleteAccountService purges it, and an accepted follow's Reject goes to the current personal inbox alone,
// as reject_remote_follows! sends to inbox_url.
function endFollow(db: Db, follower: Party, target: Party, now: number, severing = false): boolean {
  const undone = follower.local === 1 && target.local === 0;
  const edge = undone
    ? unfollowRemote(db, follower, target, now)
    : db.first<EndedFollow>(
        `DELETE FROM follows WHERE account_id = ? AND target_account_id = ?
		RETURNING CAST(id AS TEXT) AS id, uri, state`,
        follower.id,
        target.id,
      );
  if (edge === undefined) {
    return false;
  }
  if (!undone) {
    db.run(END_FOLLOW_NOTIFICATIONS_SQL, target.id, follower.id);
  }
  if (edge.state === "accepted") {
    db.run(
      "UPDATE accounts SET following_count = max(following_count - 1, 0) WHERE id = ? AND domain IS NULL",
      follower.id,
    );
    db.run(
      "UPDATE accounts SET followers_count = max(followers_count - 1, 0) WHERE id = ? AND domain IS NULL",
      target.id,
    );
  }
  if (undone) {
    return true;
  }
  if (follower.local === 0 && target.local === 1) {
    if (edge.uri !== null) {
      retractFollow(db, follower.uri, edge.uri, now);
    }
    if (severing && edge.state !== "accepted") {
      return false;
    }
    recordOutbound(
      db,
      target.id,
      followAnswerActivity("Reject", {
        localActorUri: target.uri,
        followerUri: follower.uri,
        followerId: follower.id,
        followUri: edge.uri,
        edgeId: edge.id,
      }),
      now,
      { withdraws: edge.state === "accepted", audienceOnly: severing, personalInbox: severing },
    );
    return true;
  }
  return false;
}

// R38.
export function severFollow(db: Db, followerId: string, targetId: string, now: number): boolean {
  const follower = party(db, followerId);
  const target = party(db, targetId);
  return follower !== undefined && target !== undefined && endFollow(db, follower, target, now, true);
}

type Target = { status: "ok"; viewer: Party; target: Party } | { status: "not_found" } | { status: "forbidden" };

function relationTarget(db: Db, viewerId: string, id: string): Target {
  const resolved = routeAccountId(db, id);
  const target = resolved === null ? undefined : party(db, resolved);
  const viewer = party(db, viewerId);
  if (target === undefined || viewer === undefined) {
    return { status: "not_found" };
  }
  return target.id === viewer.id ? { status: "forbidden" } : { status: "ok", viewer, target };
}

export type RelationInput = { target: string; now: number };
type BlockResult = RelationshipResult & { jobsPending?: true };

export const block = userWriteOperation<RelationInput, BlockResult>((db, input, { accountId }) => {
  const found = relationTarget(db, accountId, input.target);
  if (found.status !== "ok") {
    return found;
  }
  const { viewer, target } = found;
  let jobsPending = false;
  const existing = db.first(
    "SELECT 1 AS x FROM blocks WHERE account_id = ? AND target_account_id = ?",
    viewer.id,
    target.id,
  );
  if (existing === undefined) {
    endFollow(db, viewer, target, input.now);
    endFollow(db, target, viewer, input.now);
    leaveConversationsWith(db, viewer.id, target.id);
    // AfterBlockService#clear_notification_requests!.
    db.run("DELETE FROM notification_requests WHERE account_id = ? AND from_account_id = ?", viewer.id, target.id);
    // BlockService#call: a permission from an accepted request goes too, so after an unblock the policy applies again.
    db.run("DELETE FROM notification_permissions WHERE account_id = ? AND from_account_id = ?", viewer.id, target.id);
    jobsPending = severCollections(db, viewer.id, target.id, input.now);
    const edge = db.first<{ id: string }>(
      `INSERT INTO blocks (account_id, target_account_id, created_at) VALUES (?, ?, ?)
			RETURNING CAST(id AS TEXT) AS id`,
      viewer.id,
      target.id,
      new Date(input.now).toISOString(),
    );
    if (edge !== undefined && target.local === 0) {
      const uri = blockUri(viewer.uri, edge.id);
      db.run("UPDATE blocks SET uri = ? WHERE id = CAST(? AS INTEGER)", uri, edge.id);
      recordOutbound(
        db,
        viewer.id,
        blockActivity({ blockUri: uri, actorUri: viewer.uri, targetUri: target.uri, targetId: target.id }),
        input.now,
      );
    }
  }
  const result = relationshipResult(db, viewer.id, target.id, input.now);
  return jobsPending ? { ...result, jobsPending: true } : result;
});

export const unblock = userWriteOperation<RelationInput, RelationshipResult>((db, input, { accountId }) => {
  const found = relationTarget(db, accountId, input.target);
  if (found.status !== "ok") {
    return found;
  }
  const { viewer, target } = found;
  const removed = db.first<{ id: string; uri: string | null }>(
    "DELETE FROM blocks WHERE account_id = ? AND target_account_id = ? RETURNING CAST(id AS TEXT) AS id, uri",
    viewer.id,
    target.id,
  );
  if (removed !== undefined && target.local === 0) {
    recordOutbound(
      db,
      viewer.id,
      undoBlockActivity({
        blockUri: removed.uri ?? blockUri(viewer.uri, removed.id),
        actorUri: viewer.uri,
        targetUri: target.uri,
        targetId: target.id,
      }),
      input.now,
    );
  }
  return relationshipResult(db, viewer.id, target.id, input.now);
});

// RemoveFromFollowersService, which reads accepted follows only.
export const removeFromFollowers = userWriteOperation<RelationInput, RelationshipResult>((db, input, { accountId }) => {
  const resolved = routeAccountId(db, input.target);
  const follower = resolved === null ? undefined : party(db, resolved);
  const viewer = party(db, accountId);
  if (follower === undefined || viewer === undefined) {
    return { status: "not_found" };
  }
  const accepted = db.first(
    "SELECT 1 AS x FROM follows WHERE account_id = ? AND target_account_id = ? AND state = 'accepted'",
    follower.id,
    viewer.id,
  );
  if (accepted !== undefined) {
    endFollow(db, follower, viewer, input.now);
  }
  return relationshipResult(db, viewer.id, follower.id, input.now);
});

// Account#mute!.
export const mute = userWriteOperation<
  RelationInput & { notifications: boolean; expiresAt: string | null },
  RelationshipResult
>((db, input, { accountId }) => {
  const found = relationTarget(db, accountId, input.target);
  if (found.status !== "ok") {
    return found;
  }
  db.run(
    `INSERT INTO mutes (account_id, target_account_id, hide_notifications, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (account_id, target_account_id) DO UPDATE SET hide_notifications = excluded.hide_notifications,
			expires_at = excluded.expires_at`,
    found.viewer.id,
    found.target.id,
    input.notifications ? 1 : 0,
    input.expiresAt,
    new Date(input.now).toISOString(),
  );
  return relationshipResult(db, found.viewer.id, found.target.id, input.now);
});

export const unmute = userWriteOperation<RelationInput, RelationshipResult>((db, input, { accountId }) => {
  const found = relationTarget(db, accountId, input.target);
  if (found.status !== "ok") {
    return found;
  }
  db.run("DELETE FROM mutes WHERE account_id = ? AND target_account_id = ?", found.viewer.id, found.target.id);
  return relationshipResult(db, found.viewer.id, found.target.id, input.now);
});

export type MutedAccount = Account & { mute_expires_at: string | null };

function edgePage<R extends { cursor: string }, T>(rows: R[], ascending: boolean, item: (row: R) => T): Page<T> {
  const read = edgeRows(rows, ascending);
  return { ...read, items: read.rows.map(item) };
}

function edgeRows<R extends { cursor: string }>(rows: R[], ascending: boolean) {
  if (ascending) {
    rows.reverse();
  }
  return { rows, newest: rows[0]?.cursor ?? null, oldest: rows.at(-1)?.cursor ?? null };
}

export const listBlocks = userReadOperation<{ page: PageQuery; present: PresentInput }, Page<Account>>(
  (db, { page, present }, { accountId }) => {
    const ascending = page.minId !== undefined;
    const rows = db.all<{ cursor: string; id: string }>(
      `SELECT CAST(b.id AS TEXT) AS cursor, b.target_account_id AS id
			FROM blocks b WHERE b.account_id = ?1 AND ${edgeRangeSql("b.id", "?2", "?3")}
			ORDER BY b.id ${ascending ? "ASC" : "DESC"} LIMIT ?4`,
      accountId,
      page.maxId ?? null,
      page.minId ?? page.sinceId ?? null,
      page.limit,
    );
    return accountPage(db, edgeRows(rows, ascending), ascending, (row) => row.cursor, presentFor(present, accountId));
  },
);

// REST::MutedAccountSerializer.
export const listMutes = userReadOperation<{ page: PageQuery; present: PresentInput }, Page<MutedAccount>>(
  (db, { page, present }, _viewer, { accountId, now }) => {
    const ascending = page.minId !== undefined;
    const rows = db.all<{ cursor: string; id: string; mute_expires_at: string | null }>(
      `SELECT CAST(m.id AS TEXT) AS cursor, m.target_account_id AS id, m.expires_at AS mute_expires_at
			FROM mutes m WHERE m.account_id = ?1 AND ${activeMuteSql("m", "?5")}
				AND ${edgeRangeSql("m.id", "?2", "?3")}
			ORDER BY m.id ${ascending ? "ASC" : "DESC"} LIMIT ?4`,
      accountId,
      page.maxId ?? null,
      page.minId ?? page.sinceId ?? null,
      page.limit,
      now,
    );
    return admittedPage(
      edgeRows(rows, ascending),
      ascending,
      (row) => row.cursor,
      (traversal) => {
        const accounts = accountsOf(
          db,
          traversal.map((row) => row.id),
          presentFor(present, accountId),
        );
        function* muted(): Generator<MutedAccount | undefined> {
          for (const row of traversal) {
            const account = accounts.next().value;
            yield account === undefined ? undefined : { ...account, mute_expires_at: row.mute_expires_at };
          }
        }
        return admit(muted(), ARRAY_ANSWER_BYTES, true);
      },
    );
  },
);

export const listDomainBlocks = userReadOperation<{ page: PageQuery }, Page<string>>((db, { page }, { accountId }) => {
  const ascending = page.minId !== undefined;
  const rows = db.all<{ cursor: string; domain: string }>(
    `SELECT CAST(id AS TEXT) AS cursor, domain FROM domain_blocks
			WHERE account_id = ?1
				AND ${edgeRangeSql("id", "?2", "?3")}
			ORDER BY id ${ascending ? "ASC" : "DESC"} LIMIT ?4`,
    accountId,
    page.maxId ?? null,
    page.minId ?? page.sinceId ?? null,
    page.limit,
  );
  return edgePage(rows, ascending, (row) => row.domain);
});

export type DomainBlockResult = { status: "ok" } | { status: "local" };

function isLocalDomain(db: Db, domain: string): boolean {
  const own = db.first<{ value: string }>("SELECT value FROM instance_settings WHERE name = 'domain'")?.value;
  return own !== undefined && own.toLowerCase() === domain;
}

// DATA-6: an imported id may pass 2^53.
type Cleanup = { domain_block_id: string; account_id: string; bound: string; cursor: string };

// By id, whoever's follows they are, so rows read are bounded however few match.
function cleanupBatch(db: Db, cleanup: Cleanup, now: number): boolean {
  const window = db.first<{ last: string | null; done: number }>(
    `SELECT CAST(max(id) AS TEXT) AS last, coalesce(max(id) >= CAST(?2 AS INTEGER), 1) AS done
		FROM (SELECT id FROM follows WHERE id > CAST(?1 AS INTEGER) AND id <= CAST(?2 AS INTEGER) ORDER BY id LIMIT ?3)`,
    cleanup.cursor,
    cleanup.bound,
    DOMAIN_BLOCK_WINDOW,
  );
  const last = window?.last ?? null;
  const user = party(db, cleanup.account_id);
  let recorded = false;
  if (last != null && user !== undefined) {
    const ended = db.all<{ follower: string; target: string; other: string; other_uri: string }>(
      `SELECT f.account_id AS follower, f.target_account_id AS target, a.id AS other, a.uri AS other_uri
			FROM follows f CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
				ON a.id = IIF(f.account_id = ?1, f.target_account_id, f.account_id)
			WHERE f.id > CAST(?3 AS INTEGER) AND f.id <= CAST(?4 AS INTEGER) AND ?1 IN (f.account_id, f.target_account_id)
				AND ${inDomainSql("a", "(SELECT d.domain FROM domain_blocks d WHERE d.id = CAST(?2 AS INTEGER))")}
			ORDER BY f.id`,
      cleanup.account_id,
      cleanup.domain_block_id,
      cleanup.cursor,
      last,
    );
    for (const edge of ended) {
      const other = { id: edge.other, uri: edge.other_uri, local: 0 };
      const ends = edge.follower === user.id ? endFollow(db, user, other, now) : endFollow(db, other, user, now);
      recorded = ends || recorded;
    }
  }
  if (last === null || window?.done !== 0) {
    db.run("DELETE FROM domain_block_cleanups WHERE domain_block_id = CAST(? AS INTEGER)", cleanup.domain_block_id);
  } else {
    db.run(
      "UPDATE domain_block_cleanups SET cursor = CAST(? AS INTEGER) WHERE domain_block_id = CAST(? AS INTEGER)",
      last,
      cleanup.domain_block_id,
    );
  }
  return recorded;
}

function cleanupItem(db: Db, cleanup: Cleanup & { attempts: number }, now: number): boolean {
  const ran = runJobItem(db, DOMAIN_BLOCK_CLEANUPS, [cleanup.domain_block_id], cleanup.attempts, now, () =>
    cleanupBatch(db, cleanup, now),
  );
  return ran.ok && ran.value;
}

function nextCleanup(db: Db, now: number): (Cleanup & { attempts: number }) | undefined {
  const next = nextJob<{ domain_block_id: string }>(db, DOMAIN_BLOCK_CLEANUPS, now);
  return next === undefined
    ? undefined
    : db.first<Cleanup & { attempts: number }>(
        `SELECT CAST(c.domain_block_id AS TEXT) AS domain_block_id, d.account_id,
					CAST(c.bound AS TEXT) AS bound, CAST(c.cursor AS TEXT) AS cursor, c.attempts
				FROM domain_block_cleanups c JOIN domain_blocks d ON d.id = c.domain_block_id
				WHERE c.domain_block_id = CAST(? AS INTEGER)`,
        next.domain_block_id,
      );
}

// Failed batches included, so one cleanup's failure holds back no other.
export const runDomainBlockCleanups = writeOperation<{ now: number }, { pending: boolean; delivers: boolean }>(
  (db, { now }) => {
    let delivers = false;
    for (let batch = 0; batch < DOMAIN_BLOCK_BATCHES_PER_RUN; batch++) {
      const cleanup = nextCleanup(db, now);
      if (cleanup === undefined) {
        break;
      }
      delivers = cleanupItem(db, cleanup, now) || delivers;
    }
    return { pending: nextJob(db, DOMAIN_BLOCK_CLEANUPS, now) !== undefined, delivers };
  },
);

// Account#block_domain! and AfterBlockDomainFromAccountService: the first batch runs in its own savepoint, so a failure
// leaves the block and cleanup recorded.
export const blockDomain = userWriteOperation<{ domain: string; now: number }, DomainBlockResult>(
  (db, { domain, now }, { accountId }) => {
    if (isLocalDomain(db, domain)) {
      return { status: "local" };
    }
    const created = db.first<{ id: string }>(
      `INSERT INTO domain_blocks (account_id, domain, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING
			RETURNING CAST(id AS TEXT) AS id`,
      accountId,
      domain,
      new Date(now).toISOString(),
    );
    const bound = db.first<{ bound: string | null }>("SELECT CAST(max(id) AS TEXT) AS bound FROM follows")?.bound;
    if (created !== undefined && bound != null) {
      db.run(
        `INSERT INTO domain_block_cleanups (domain_block_id, bound, created_at)
				VALUES (CAST(? AS INTEGER), CAST(? AS INTEGER), ?)`,
        created.id,
        bound,
        now,
      );
      const cleanup = { domain_block_id: created.id, account_id: accountId, bound, cursor: "0", attempts: 0 };
      cleanupItem(db, cleanup, now);
    }
    return { status: "ok" };
  },
);

export const unblockDomain = userWriteOperation<{ domain: string | null }, null>((db, { domain }, { accountId }) => {
  if (domain !== null) {
    db.run("DELETE FROM domain_blocks WHERE account_id = ? AND domain = ?", accountId, domain);
  }
  return null;
});

// DomainBlockPreviewPresenter.
export const previewDomainBlock = userReadOperation<
  { domain: string },
  { following_count: number; followers_count: number }
>((db, { domain }, { accountId }) => {
  const count = (anchor: string, other: string, index: string) =>
    db.first<{ n: number }>(
      `SELECT COUNT(*) AS n FROM follows f INDEXED BY ${index}
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = f.${other}
			WHERE f.${anchor} = ?1 AND f.state = 'accepted' AND ${inDomainSql("a", "?2")}`,
      accountId,
      domain,
    )?.n ?? 0;
  return {
    following_count: count("account_id", "target_account_id", "follows_accepted"),
    followers_count: count("target_account_id", "account_id", "follows_target"),
  };
});
