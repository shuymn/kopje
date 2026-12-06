import { STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { type Account, accountsOf, type Page, type PageQuery, presentFor, type PresentInput } from "./accounts";
import { admit, admittedPage, firstUses, STATUS_ARRAY_ANSWER_BYTES } from "./answer-budget";
import { statusReads, type ViewerContext } from "./audience";
import { userReadOperation, userWriteOperation } from "./auth";
import { participantsSql } from "./conversation-rows";
import { isIntegerKey, requireExactIncrement } from "./ids";
import { presentation, type Status, statusStream } from "./status-presenter";
import { statusCursor } from "./windows";

// Conversations (Mastodon's AccountConversation), written when a direct status is stored, never worked out when read:
// a local author's own (deliver_to_conversation!) and, under R15, a mentioned local account's
// (NotifyService#push_to_conversation!). The last status is shown only under R2 and when not a boost, otherwise null as
// Mastodon shows one it cannot load (RES-3).

// Mastodon presents every participant; this keeps one conversation within its share of an answer (docs/threat-model.md,
// "Maxima of presented units").
export const MAX_PRESENTED_PARTICIPANTS = 12;

export type Conversation = { id: string; unread: boolean; accounts: Account[]; last_status: Status | null };

type ConversationRow = { id: string; participants: string; last_status_id: string; unread: number };

// A converted row may store many more participants.
const COLUMNS = `CAST(id AS TEXT) AS id, last_status_id, unread,
	(SELECT json_group_array(value ORDER BY key) FROM json_each(participants) WHERE key < ${MAX_PRESENTED_PARTICIPANTS})
		AS participants`;

// AccountConversation.add_status.
export function addToConversation(db: Db, ownerId: string, statusId: string): void {
  const status = db.first<{ account_id: string; thread: string; participants: string }>(
    `SELECT s.account_id, s.thread, ${participantsSql("s", "?2")} AS participants
		FROM statuses s WHERE s.id = ?1 AND s.visibility = 'direct' AND s.reblog_of_id IS NULL`,
    statusId,
    ownerId,
  );
  if (status === undefined) {
    return;
  }
  const key = [ownerId, status.thread, status.participants] as const;
  const held = db.first(
    `SELECT 1 AS held FROM conversations c JOIN conversation_statuses cs ON cs.conversation_id = c.id AND cs.status_id = ?4
		WHERE c.account_id = ?1 AND c.thread = ?2 AND c.participants = ?3`,
    ...key,
    statusId,
  );
  if (held !== undefined) {
    return;
  }
  // DATA-6.
  const row = db.first<{ id: string }>(
    `INSERT INTO conversations (account_id, thread, participants, last_status_id, unread, stream_seq)
		VALUES (?1, ?2, ?3, ?4, ?5, coalesce(CAST(?6 AS INTEGER), 0))
		ON CONFLICT (account_id, thread, participants)
			DO UPDATE SET last_status_id = max(last_status_id, excluded.last_status_id), unread = excluded.unread,
				stream_seq = coalesce(CAST(?6 AS INTEGER), stream_seq)
		RETURNING CAST(id AS TEXT) AS id`,
    ...key,
    statusId,
    status.account_id === ownerId ? 0 : 1,
    nextStreamSeq(db, ownerId),
  );
  if (row === undefined) {
    throw new Error("the conversation was not written");
  }
  db.run(
    "INSERT INTO conversation_statuses (conversation_id, status_id) VALUES (CAST(? AS INTEGER), ?)",
    row.id,
    statusId,
  );
}

// Every writer of a conversation row must take it, the trigger conversation_statuses_removed included. The mark is
// never lowered, so a turn sends each change once (DATA-6 at its largest value).
function nextStreamSeq(db: Db, ownerId: string): string | null {
  const mark = db.first<{ seq: string; exact: number }>(
    `UPDATE stream_conversation_marks SET seq = seq + 1 WHERE account_id = ?
		RETURNING CAST(seq AS TEXT) AS seq, typeof(seq) = 'integer' AS exact`,
    ownerId,
  );
  if (mark === undefined) {
    return null;
  }
  requireExactIncrement(mark.exact, "the owner's conversation stream sequence");
  return mark.seq;
}

// AfterBlockService#clear_conversations!. Pinned to conversations_account (RES-7).
export function leaveConversationsWith(db: Db, ownerId: string, accountId: string): void {
  db.run(
    `DELETE FROM conversations INDEXED BY conversations_account WHERE account_id = ?1
			AND EXISTS (SELECT 1 FROM json_each(conversations.participants) WHERE value = ?2)`,
    ownerId,
    accountId,
  );
}

// RES-3, RES-7.
function* conversationStream(
  db: Db,
  rows: readonly ConversationRow[],
  viewer: ViewerContext & { readonly accountId: string },
  present: PresentInput,
): Generator<Conversation, undefined> {
  const visible = statusReads(viewer, { viewer: "?1" }).select(
    db,
    "visible",
    {
      from: "json_each(?2) j CROSS JOIN",
      join: `INDEXED BY ${STATUSES_ID_INDEX} ON s.id = j.value`,
      and: "s.reblog_of_id IS NULL",
    },
    viewer.accountId,
    JSON.stringify(rows.map((row) => row.last_status_id)),
  );
  const shown = new Map(visible.map((row) => [row.id as string, row.id]));
  const statusIds = [...new Set(rows.flatMap((row) => shown.get(row.last_status_id) ?? []))];
  const statusOf = firstUses(
    statusIds,
    statusStream(db, presentation(db, statusIds, { ...present, viewer }), statusIds),
  );
  for (const row of rows) {
    const participants = JSON.parse(row.participants) as string[];
    const presented = accountsOf(
      db,
      [viewer.accountId, ...participants],
      presentFor(present, viewer.accountId),
      MAX_PRESENTED_PARTICIPANTS + 1,
    );
    const owner = presented.next().value;
    const others = [...presented].flatMap((account) => account ?? []);
    yield {
      id: row.id,
      unread: row.unread === 1,
      accounts: others.length > 0 || owner === undefined ? others : [owner],
      last_status: shown.has(row.last_status_id) ? (statusOf(row.last_status_id) ?? null) : null,
    };
  }
}

// AccountConversation.to_a_paginated_by_id.
export const listConversations = userReadOperation<{ page: PageQuery; present: PresentInput }, Page<Conversation>>(
  (db, { page, present }, _viewer, viewer) => {
    const ascending = page.minId !== undefined;
    const rows = db.all<ConversationRow>(
      `SELECT ${COLUMNS} FROM conversations
			WHERE account_id = ?1 AND last_status_id < ?2 AND last_status_id > ?3
			ORDER BY last_status_id ${ascending ? "ASC" : "DESC"} LIMIT ?4`,
      viewer.accountId,
      statusCursor(page.maxId) ?? ":",
      statusCursor(page.minId ?? page.sinceId) ?? "",
      page.limit,
    );
    if (ascending) {
      rows.reverse();
    }
    const read = { rows, newest: rows[0]?.last_status_id ?? null, oldest: rows.at(-1)?.last_status_id ?? null };
    return admittedPage(
      read,
      ascending,
      (row) => row.last_status_id,
      (traversal) => admit(conversationStream(db, traversal, viewer, present), STATUS_ARRAY_ANSWER_BYTES, true),
    );
  },
);

// R33 for `conversation` on the `direct` stream (last status under R25).
export function streamedConversation(
  db: Db,
  viewer: ViewerContext & { readonly accountId: string },
  id: string,
  present: PresentInput,
): Conversation | null {
  if (!isIntegerKey(id)) {
    return null;
  }
  const row = db.first<ConversationRow>(
    `SELECT ${COLUMNS} FROM conversations WHERE id = CAST(?1 AS INTEGER) AND account_id = ?2`,
    id,
    viewer.accountId,
  );
  return row === undefined ? null : (conversationStream(db, [row], viewer, present).next().value ?? null);
}

export const markConversation = userWriteOperation<
  { id: string; unread: boolean; present: PresentInput },
  Conversation | null
>((db, { id, unread, present }, _viewer, viewer) => {
  if (!isIntegerKey(id)) {
    return null;
  }
  if (
    db.first(
      "SELECT 1 AS x FROM conversations WHERE id = CAST(? AS INTEGER) AND account_id = ?",
      id,
      viewer.accountId,
    ) === undefined
  ) {
    return null;
  }
  const row = db.first<ConversationRow>(
    `UPDATE conversations SET unread = ?3, stream_seq = coalesce(CAST(?4 AS INTEGER), stream_seq)
		WHERE id = CAST(?1 AS INTEGER) AND account_id = ?2 RETURNING ${COLUMNS}`,
    id,
    viewer.accountId,
    unread ? 1 : 0,
    nextStreamSeq(db, viewer.accountId),
  );
  return row === undefined ? null : (conversationStream(db, [row], viewer, present).next().value ?? null);
});

export const deleteConversation = userWriteOperation<{ id: string }, boolean>(
  (db, { id }, { accountId }) =>
    isIntegerKey(id) &&
    db.run("DELETE FROM conversations WHERE id = CAST(? AS INTEGER) AND account_id = ?", id, accountId) > 0,
);
