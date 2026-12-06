import { LOCAL_ACCOUNTS_ID_INDEX, QUOTES_STATUS_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { notify } from "./notifications";

// Imports only notifications.ts, so statuses.ts, remote-statuses.ts and quotes.ts call it without an import cycle.

// One unique seek of statuses_account_reblogs_kept per local account (RES-7), so neither remote boosts nor withdrawn
// generations are read.
const LOCAL_BOOSTERS_SQL = `SELECT l.account_id FROM local_accounts l
	CROSS JOIN statuses r INDEXED BY statuses_account_reblogs_kept
		ON r.account_id = l.account_id AND r.reblog_of_id = ?1 AND r.reblog_of_id IS NOT NULL AND r.withdrawn = 0`;

// Driven by local accounts, each mention sought by key: nothing caps a status's mention rows in the schema (a converted
// or imported status may hold any number), and local accounts are operator-sized (RES-4).
const LOCAL_MENTIONS_SQL = `SELECT l.account_id FROM local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX}
	CROSS JOIN status_mentions m ON m.status_id = ?1 AND m.account_id = l.account_id
	WHERE m.silent = 0`;

// FanOutOnWriteService with `update: true` (fan_out_on_write_service.rb:31-35 in v4.7.5), in its order: the quoted
// account of the accepted quote (`quote`, :62-66), each account mentioned not silently (`mention`, :68-75, never
// limited: an update passes no silenced ids), the boosters (`update`), and the accepted quoters (`quoted_update`,
// :87-98). LocalNotificationWorker writes nothing for a notification that exists (local_notification_worker.rb:15-16):
// a kept `quote` or `mention` stays, and one dismissed, cleared or never written (policy dropped, R15 refused) is
// written now.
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

// Each local quoter about their own quoting status; a later one replaces the earlier (notify).
function notifyQuotedUpdate(db: Db, quotedId: string, fromId: string, now: number): void {
  for (const quote of quotedUpdates(db, quotedId)) {
    notify(db, { recipientId: quote.account_id, type: "quoted_update", fromId, statusId: quote.status_id, now });
  }
}

// FanOutOnWriteService#notify_quoted_account!; at most one row.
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

// Authors of the newest accepted local quotes.
export const MAX_QUOTED_UPDATES = 100;

// Newest first, from one seek of quotes_local_accepted whatever the received quotes of the status.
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
