import { LOCAL_ACCOUNTS_ID_INDEX, QUOTES_STATUS_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { notify } from "./notifications";

// Imports only notifications.ts, so its callers import it without a cycle.

// RES-7.
const LOCAL_BOOSTERS_SQL = `SELECT l.account_id FROM local_accounts l
	CROSS JOIN statuses r INDEXED BY statuses_account_reblogs_kept
		ON r.account_id = l.account_id AND r.reblog_of_id = ?1 AND r.reblog_of_id IS NOT NULL AND r.withdrawn = 0`;

// Nothing caps a status's mention rows in the schema (a converted or imported status may hold any number), and local
// accounts are operator-sized (RES-4).
const LOCAL_MENTIONS_SQL = `SELECT l.account_id FROM local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX}
	CROSS JOIN status_mentions m ON m.status_id = ?1 AND m.account_id = l.account_id
	WHERE m.silent = 0`;

// FanOutOnWriteService with `update: true` (fan_out_on_write_service.rb:31-35, v4.7.5), in its order; an update passes
// no silenced ids. LocalNotificationWorker writes nothing for a notification that exists (local_notification_worker.rb
// :15-16), so one dismissed, cleared or never written is written now.
export function notifyEdited(db: Db, statusId: string, fromId: string, now: number): void {
  const quoted = localQuotedAccount(db, statusId);
  if (quoted !== null) {
    notify(db, { recipientId: quoted, type: "quote", fromId, statusId, now });
  }
  for (const mention of db.all<{ account_id: string }>(LOCAL_MENTIONS_SQL, statusId)) {
    notify(db, { recipientId: mention.account_id, type: "mention", fromId, statusId, now });
  }
  // Mastodon discards a withdrawn boost.
  for (const booster of db.all<{ account_id: string }>(LOCAL_BOOSTERS_SQL, statusId)) {
    notify(db, { recipientId: booster.account_id, type: "update", fromId, statusId, now });
  }
  notifyQuotedUpdate(db, statusId, fromId, now);
}

function notifyQuotedUpdate(db: Db, quotedId: string, fromId: string, now: number): void {
  for (const quote of quotedUpdates(db, quotedId)) {
    notify(db, { recipientId: quote.account_id, type: "quoted_update", fromId, statusId: quote.status_id, now });
  }
}

// FanOutOnWriteService#notify_quoted_account!.
function localQuotedAccount(db: Db, statusId: string): string | null {
  return (
    db.first<{ quoted_account_id: string }>(
      `SELECT q.quoted_account_id FROM quotes q INDEXED BY ${QUOTES_STATUS_INDEX}
			CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = q.quoted_account_id
			WHERE q.status_id = ?1 AND q.state = 'accepted'`,
      statusId,
    )?.quoted_account_id ?? null
  );
}

export const MAX_QUOTED_UPDATES = 100;

export function quotedUpdates(db: Db, quotedId: string): { status_id: string; account_id: string }[] {
  return db.all<{ status_id: string; account_id: string }>(
    `SELECT q.status_id, s.account_id FROM quotes q INDEXED BY quotes_local_accepted
		CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = q.status_id
		WHERE q.quoted_status_id = ? AND q.local = 1 AND q.state = 'accepted'
		ORDER BY q.status_id DESC LIMIT ?`,
    quotedId,
    MAX_QUOTED_UPDATES,
  );
}
