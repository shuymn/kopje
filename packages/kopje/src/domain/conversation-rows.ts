// How a conversation (Mastodon's AccountConversation) is keyed and derived. No imports: the cutover's converter loads
// this module on Node (cli/lib/cutover/kopje-runtime.js); CONVERSATIONS_BACKFILL's text is also in migration 0009.
// Keyed as Mastodon keys it: statuses.thread (its conversation_id, written once and never changed) and the
// participants (AccountConversation.participants_from_status).

export const MAX_CONVERSATION_BYTES = 4096;

export function isConversationId(conversation: unknown): conversation is string {
  if (typeof conversation !== "string") {
    return false;
  }
  const bytes = new TextEncoder().encode(conversation).length;
  return bytes > 0 && bytes <= MAX_CONVERSATION_BYTES;
}

export function conversationSql(raw: string): string {
  return `(CASE WHEN json_type(${raw}, '$.conversation') = 'text'
		AND length(CAST(json_extract(${raw}, '$.conversation') AS BLOB)) BETWEEN 1 AND ${MAX_CONVERSATION_BYTES}
		THEN json_extract(${raw}, '$.conversation') END)`;
}

export function participantsSql(s: string, owner: string): string {
  return `(SELECT json_group_array(p ORDER BY p) FROM (SELECT ${s}.account_id AS p
			UNION SELECT pm.account_id FROM status_mentions pm WHERE pm.status_id = ${s}.id AND pm.silent = 0)
		WHERE p <> ${owner})`;
}

// As Mastodon's own migration of account conversations made them (NotifyService#push_to_conversation!).
export const CONVERSATIONS_BACKFILL = `CREATE TABLE conversation_threads (
  id TEXT NOT NULL PRIMARY KEY,
  thread TEXT NOT NULL
) WITHOUT ROWID;

INSERT INTO conversation_threads (id, thread)
WITH RECURSIVE down (id, thread) AS (
  SELECT id, COALESCE(${conversationSql("raw")}, in_reply_to_uri, uri) FROM statuses WHERE in_reply_to_id IS NULL
  UNION ALL
  SELECT s.id, down.thread FROM down JOIN statuses s ON s.in_reply_to_id = down.id
)
SELECT id, thread FROM down;

UPDATE statuses SET thread = COALESCE((SELECT t.thread FROM conversation_threads t WHERE t.id = statuses.id),
  ${conversationSql("raw")}, in_reply_to_uri, uri);

DROP TABLE conversation_threads;

CREATE TABLE conversation_backfill_members (
  account_id TEXT NOT NULL,
  thread TEXT NOT NULL,
  participants TEXT NOT NULL,
  status_id TEXT NOT NULL
);

INSERT INTO conversation_backfill_members (account_id, thread, participants, status_id)
SELECT o.account_id, s.thread, ${participantsSql("s", "o.account_id")}, o.status_id
FROM (
  SELECT s.account_id, s.id AS status_id FROM statuses s JOIN accounts a ON a.id = s.account_id
  WHERE s.visibility = 'direct' AND s.reblog_of_id IS NULL AND a.domain IS NULL
  UNION
  SELECT n.account_id, s.id FROM statuses s JOIN notifications n ON n.status_id = s.id AND n.type = 'mention'
  WHERE s.visibility = 'direct' AND s.reblog_of_id IS NULL
) o
JOIN statuses s ON s.id = o.status_id;

INSERT INTO conversations (account_id, thread, participants, last_status_id, unread)
SELECT g.account_id, g.thread, g.participants, g.last_status_id, ls.account_id <> g.account_id
FROM (
  SELECT account_id, thread, participants, max(status_id) AS last_status_id, min(status_id) AS first_status_id
  FROM conversation_backfill_members
  GROUP BY account_id, thread, participants
) g
JOIN statuses ls ON ls.id = g.last_status_id
ORDER BY g.first_status_id, g.account_id;

INSERT INTO conversation_statuses (conversation_id, status_id)
SELECT c.id, m.status_id FROM conversation_backfill_members m
JOIN conversations c ON c.account_id = m.account_id AND c.thread = m.thread AND c.participants = m.participants;

DROP TABLE conversation_backfill_members;

DELETE FROM sqlite_sequence WHERE name = 'conversations' AND seq = 0;`;

export function backfillConversations(db: { exec(sql: string): unknown }): void {
  db.exec(CONVERSATIONS_BACKFILL);
}
