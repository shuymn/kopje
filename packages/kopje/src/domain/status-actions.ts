import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";
import type { PresentInput } from "./accounts";
import { featuredActivity, PIN_LIMIT, recordOutbound } from "./activities";
import { announceFeatured } from "./actor-update";
import { requiresMention, type Visibility } from "./audience";
import { userWriteOperation } from "./auth";
import { allocateLocalId } from "./ids";
import { MAX_REMOTE_PINS } from "./remote-collections";
import type { Status } from "./status-presenter";
import { type Acted, presented, viewable } from "./statuses";

// Status actions that keep a viewer's own choice (R31): pins (StatusPin) and conversation mutes (ConversationMute).
// Each acts on a status the viewer may see (set_status authorizes show?; else not found) and answers with it as GET
// /api/v1/statuses/:id shows it.
//
// A pin is public: listed to whoever may see each status (R11), served in the actor's featured collection, and
// federated as Add and Remove. A conversation mute is the viewer's alone: it shows in `muted` and stops notifications
// about the conversation (notifiedSql); only audience.ts reads it.

type ActionInput = { id: string; now: number; present: PresentInput };

// ---- The stored bound of pins: migration 0089_pin_cap (RES-2, RES-4)
//
// At most PIN_LIMIT pins per local account (StatusPinValidator, checked in pin's transaction) and MAX_REMOTE_PINS per
// remote one (remote-collections.ts keeps a slot below it); the trigger only refuses an import or a write past it. Pins
// are read newest first through the primary key: at most MAX_REMOTE_PINS rows.

// An account is local by its own row (accounts.domain IS NULL), which a pin's foreign key requires before the pin, so
// no import order lets a local account's pins be judged by the remote limit; a missing account row reads as local, the
// lower limit.
function pinCapSql(account: string): string {
  return `iif((SELECT a.domain FROM accounts a WHERE a.id = ${account}) IS NULL, ${PIN_LIMIT}, ${MAX_REMOTE_PINS})`;
}

// Whether a new pin of `account` other than `status` would pass its limit. Reads at most MAX_REMOTE_PINS + 1 rows
// through the primary key. The WHEN of 0089's triggers.
export function pinsFullSql(account: string, status: string): string {
  return `NOT EXISTS (SELECT 1 FROM status_pins WHERE account_id = ${account} AND status_id = ${status})
  AND (SELECT count(*) FROM (SELECT 1 FROM status_pins WHERE account_id = ${account} LIMIT ${MAX_REMOTE_PINS}))
    >= ${pinCapSql(account)}`;
}

// statuses.pin_errors in Mastodon's en.yml, in StatusPinValidator's order.
export const PIN_ERRORS = {
  reblog: "A boost cannot be pinned",
  ownership: "Someone else's post cannot be pinned",
  direct: "Posts that are only visible to mentioned users cannot be pinned",
  limit: "You have already pinned the maximum number of posts",
} as const;

function actorUri(db: Db, accountId: string): string {
  const row = db.first<{ uri: string }>("SELECT uri FROM accounts WHERE id = ?", accountId);
  if (row === undefined) {
    throw new Error("authorized viewer has no account");
  }
  return row.uri;
}

// StatusPin.create!: StatusPinValidator refuses a boost, someone else's status, a direct status and a pin past
// PIN_LIMIT, with every message that applies ("Validation failed: ..."); an existing pin then answers "Duplicate
// record" (RecordNotUnique). A limited status is refused as direct.
export const pin = userWriteOperation<ActionInput, Acted<Status>>((db, input, { accountId }, viewer) => {
  const id = viewable(db, accountId, input.id);
  if (id === null) {
    return { status: "not_found" };
  }
  const row = db.first<{
    account_id: string;
    reblog_of_id: string | null;
    visibility: Visibility;
    uri: string;
    pinned: number;
    pins: number;
  }>(
    `SELECT s.account_id, s.reblog_of_id, s.visibility, s.uri,
			EXISTS (SELECT 1 FROM status_pins WHERE account_id = ?1 AND status_id = s.id) AS pinned,
			(SELECT count(*) FROM (SELECT 1 FROM status_pins WHERE account_id = ?1 LIMIT ?3)) AS pins
		FROM statuses s WHERE s.id = ?2`,
    accountId,
    id,
    PIN_LIMIT,
  );
  if (row === undefined) {
    return { status: "not_found" };
  }
  const errors = [
    ...(row.reblog_of_id === null ? [] : [PIN_ERRORS.reblog]),
    ...(row.account_id === accountId ? [] : [PIN_ERRORS.ownership]),
    ...(requiresMention(row.visibility) ? [PIN_ERRORS.direct] : []),
    ...(row.pins >= PIN_LIMIT ? [PIN_ERRORS.limit] : []),
  ];
  if (errors.length > 0) {
    return { status: "invalid", error: `Validation failed: ${errors.join(", ")}` };
  }
  if (row.pinned === 1) {
    return { status: "invalid", error: "Duplicate record" };
  }
  db.run("INSERT INTO status_pins (account_id, status_id, created_at) VALUES (?, ?, ?)", accountId, id, iso(input.now));
  recordFeatured(db, "Add", accountId, row.uri, input.now);
  return presented(db, id, viewer, input.present);
});

// Without a pin, nothing changes.
export const unpin = userWriteOperation<ActionInput, Acted<Status>>((db, input, { accountId }, viewer) => {
  const id = viewable(db, accountId, input.id);
  if (id === null) {
    return { status: "not_found" };
  }
  const removed = db.all<{ uri: string }>(
    `DELETE FROM status_pins WHERE account_id = ?1 AND status_id = ?2
		RETURNING (SELECT uri FROM statuses WHERE id = ?2) AS uri`,
    accountId,
    id,
  )[0];
  if (removed !== undefined) {
    recordFeatured(db, "Remove", accountId, removed.uri, input.now);
  }
  return presented(db, id, viewer, input.present);
});

function recordFeatured(db: Db, type: "Add" | "Remove", accountId: string, statusUri: string, now: number): void {
  const actor = actorUri(db, accountId);
  // Servers that stored the actor before it published its featured collection match the target against nothing.
  announceFeatured(db, accountId, now);
  recordOutbound(
    db,
    accountId,
    featuredActivity(type, { id: `${actor}#featured/${allocateLocalId(db, now)}`, actorUri: actor, statusUri }),
    now,
  );
}

// The thread is the conversation (a boost has its own, as in Mastodon). A status without one raises
// Mastodon::ValidationError.
const conversationMuteChange = (change: (db: Db, accountId: string, thread: string) => void) =>
  userWriteOperation<ActionInput, Acted<Status>>((db, input, { accountId }, viewer) => {
    const id = viewable(db, accountId, input.id);
    if (id === null) {
      return { status: "not_found" };
    }
    const thread = db.first<{ thread: string | null }>("SELECT thread FROM statuses WHERE id = ?", id)?.thread ?? null;
    if (thread === null) {
      return { status: "invalid", error: "Mastodon::ValidationError" };
    }
    change(db, accountId, thread);
    return presented(db, id, viewer, input.present);
  });

export const muteConversation = conversationMuteChange((db, accountId, thread) => {
  db.run("INSERT INTO conversation_mutes (account_id, thread) VALUES (?, ?) ON CONFLICT DO NOTHING", accountId, thread);
});

export const unmuteConversation = conversationMuteChange((db, accountId, thread) => {
  db.run("DELETE FROM conversation_mutes WHERE account_id = ? AND thread = ?", accountId, thread);
});
