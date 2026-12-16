import type {
  NewStatus,
  ParentRef,
  StatusContext,
  StatusDraft,
  StatusRecord,
  StatusRefusal,
  StatusRow,
  StoredAccount,
} from "../core/model";
import { canView, countsAsPost, isDistributable } from "../core/visibility";
import { findAccount } from "./accounts";
import { isFollowing } from "./follows";
import { all, insert, one, update } from "./sql";

// Status rows and their counters. Each mutation runs inside one CoreStore transaction.

const IDEMPOTENCY_TTL_MS = 60 * 60 * 1000;

// Mastodon's context limits: a signed-in viewer's, and an anonymous one's.
const SIGNED_IN_CONTEXT = { ancestors: 4096, descendants: 4096 };
const ANONYMOUS_CONTEXT = { ancestors: 40, descendants: 60 };

function rowOf(sql: SqlStorage, id: string): StatusRow | null {
  return one<StatusRow>(sql, "SELECT * FROM statuses WHERE id = ?", id);
}

export function canRead(sql: SqlStorage, row: StatusRow, viewerId: string | null): boolean {
  return canView(row, viewerId, () => viewerId !== null && isFollowing(sql, viewerId, row.account_id));
}

function visibleRow(sql: SqlStorage, id: string, viewerId: string | null): StatusRow | null {
  const row = rowOf(sql, id);
  return row !== null && canRead(sql, row, viewerId) ? row : null;
}

// Rows with their authors and the parents the viewer may read; each account is read once.
export function recordsOf(sql: SqlStorage, rows: readonly StatusRow[], viewerId: string | null): StatusRecord[] {
  const accounts = new Map<string, StoredAccount | null>();
  const accountOf = (id: string) => {
    if (!accounts.has(id)) {
      accounts.set(id, findAccount(sql, "id", id));
    }
    return accounts.get(id) ?? null;
  };
  const parentOf = (row: StatusRow): ParentRef | null => {
    const parent = row.in_reply_to_id === null ? null : visibleRow(sql, row.in_reply_to_id, viewerId);
    const author = parent === null ? null : accountOf(parent.account_id);
    return parent === null || author === null
      ? null
      : { url: parent.url, username: author.username, domain: author.domain };
  };
  return rows.flatMap((row) => {
    const account = accountOf(row.account_id);
    return account === null ? [] : [{ ...row, account, parent: parentOf(row) }];
  });
}

export function readStatus(sql: SqlStorage, id: string, viewerId: string | null): StatusRecord | null {
  const row = visibleRow(sql, id, viewerId);
  return row === null ? null : (recordsOf(sql, [row], viewerId)[0] ?? null);
}

function indexTags(sql: SqlStorage, statusId: string, tags: readonly string[]): void {
  sql.exec("DELETE FROM status_tags WHERE status_id = ?", statusId);
  for (const tag of new Set(tags)) {
    insert(sql, "status_tags", { tag, status_id: statusId });
  }
}

function countStatus(sql: SqlStorage, row: Pick<StatusRow, "account_id" | "visibility">, by: 1 | -1): void {
  if (countsAsPost(row.visibility)) {
    sql.exec("UPDATE accounts SET statuses_count = max(0, statuses_count + ?) WHERE id = ?", by, row.account_id);
  }
}

function countReply(sql: SqlStorage, row: Pick<StatusRow, "in_reply_to_id" | "visibility">, by: 1 | -1): void {
  if (row.in_reply_to_id !== null && isDistributable(row.visibility)) {
    sql.exec("UPDATE statuses SET replies_count = max(0, replies_count + ?) WHERE id = ?", by, row.in_reply_to_id);
  }
}

// A repeated Idempotency-Key answers with the status its first use made. null when the status it replies to is
// missing or not the author's to read.
export function createStatus(sql: SqlStorage, nextId: () => string, input: NewStatus): StatusRecord | null {
  const { accountId, visibility, at } = input;
  sql.exec("DELETE FROM status_idempotency WHERE expires_at <= ?", at);
  const repeated =
    input.idempotencyHash === null
      ? null
      : one<{ status_id: string }>(
          sql,
          "SELECT status_id FROM status_idempotency WHERE account_id = ? AND key_hash = ?",
          accountId,
          input.idempotencyHash,
        );
  if (repeated !== null) {
    return readStatus(sql, repeated.status_id, accountId);
  }
  const author = findAccount(sql, "id", accountId);
  const parent = input.inReplyToId === null ? null : visibleRow(sql, input.inReplyToId, accountId);
  if (author === null || (input.inReplyToId !== null && parent === null)) {
    return null;
  }
  const id = nextId();
  const uri = `${author.uri}/statuses/${id}`;
  insert(sql, "statuses", {
    ...input.content,
    id,
    uri,
    url: `${author.url}/${id}`,
    account_id: accountId,
    is_local: 1,
    in_reply_to_id: parent?.id ?? null,
    in_reply_to_account_id: parent?.account_id ?? null,
    in_reply_to_uri: parent?.uri ?? null,
    replies_uri: `${uri}/replies`,
    visibility,
    edits_json: `[${input.version}]`,
    application_json: input.applicationJson,
    created_at: at,
  });
  indexTags(sql, id, input.tags);
  countStatus(sql, { account_id: accountId, visibility }, 1);
  countReply(sql, { in_reply_to_id: parent?.id ?? null, visibility }, 1);
  if (input.idempotencyHash !== null) {
    insert(sql, "status_idempotency", {
      account_id: accountId,
      key_hash: input.idempotencyHash,
      status_id: id,
      expires_at: at + IDEMPOTENCY_TTL_MS,
    });
  }
  return readStatus(sql, id, accountId);
}

function ownRow(sql: SqlStorage, id: string, accountId: string): StatusRow | StatusRefusal {
  const row = visibleRow(sql, id, accountId);
  if (row === null) {
    return "missing";
  }
  return row.account_id === accountId && row.is_local === 1 ? row : "forbidden";
}

// A new version when the text, warning or sensitivity changed; a change of language alone is saved without one, as
// Mastodon does.
export function editStatus(
  sql: SqlStorage,
  id: string,
  accountId: string,
  draft: StatusDraft,
): StatusRecord | StatusRefusal {
  const row = ownRow(sql, id, accountId);
  if (typeof row === "string") {
    return row;
  }
  const { content } = draft;
  const changed =
    row.content_raw !== content.content_raw ||
    row.spoiler_text !== content.spoiler_text ||
    row.sensitive !== content.sensitive;
  if (changed) {
    update(sql, "statuses", { ...content, edited_at: draft.at }, "id = ?", id);
    sql.exec(
      "UPDATE statuses SET edits_json = json_insert(edits_json, '$[#]', json(?)) WHERE id = ?",
      draft.version,
      id,
    );
    indexTags(sql, id, draft.tags);
  } else {
    update(sql, "statuses", { language: content.language }, "id = ?", id);
  }
  return readStatus(sql, id, accountId) ?? "missing";
}

// The record as it was, for the answer that lets a client redraft it.
export function deleteStatus(sql: SqlStorage, id: string, accountId: string): StatusRecord | StatusRefusal {
  const row = ownRow(sql, id, accountId);
  if (typeof row === "string") {
    return row;
  }
  const record = recordsOf(sql, [row], accountId)[0];
  sql.exec("DELETE FROM statuses WHERE id = ?", id);
  countStatus(sql, row, -1);
  countReply(sql, row, -1);
  return record ?? "missing";
}

// The reply chain above a status, oldest first, and every reply below it in the order written. A status the viewer
// may not read is left out, and the chain continues past it.
export function statusContext(sql: SqlStorage, id: string, viewerId: string | null): StatusContext | null {
  if (visibleRow(sql, id, viewerId) === null) {
    return null;
  }
  const limits = viewerId === null ? ANONYMOUS_CONTEXT : SIGNED_IN_CONTEXT;
  const ancestors = all<StatusRow>(
    sql,
    `WITH RECURSIVE chain(id, parent_id, depth) AS (
       SELECT id, in_reply_to_id, 0 FROM statuses WHERE id = ?
       UNION ALL
       SELECT s.id, s.in_reply_to_id, chain.depth + 1 FROM statuses s JOIN chain ON s.id = chain.parent_id
       WHERE chain.depth < ?
     )
     SELECT s.* FROM statuses s JOIN chain ON chain.id = s.id WHERE chain.depth > 0 ORDER BY chain.depth DESC`,
    id,
    limits.ancestors,
  );
  const descendants = all<StatusRow>(
    sql,
    `WITH RECURSIVE thread(id) AS (
       SELECT id FROM statuses WHERE in_reply_to_id = ?
       UNION ALL
       SELECT s.id FROM statuses s JOIN thread ON s.in_reply_to_id = thread.id
     )
     SELECT s.* FROM statuses s JOIN thread ON thread.id = s.id ORDER BY s.id ASC LIMIT ?`,
    id,
    limits.descendants,
  );
  const readable = (rows: StatusRow[]) =>
    recordsOf(
      sql,
      rows.filter((row) => canRead(sql, row, viewerId)),
      viewerId,
    );
  return { ancestors: readable(ancestors), descendants: readable(descendants) };
}
