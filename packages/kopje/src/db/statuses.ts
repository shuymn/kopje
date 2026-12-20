import { cardLink, showsCard } from "../core/links";
import type {
  MediaRefusal,
  MediaRow,
  NewStatus,
  ParentRef,
  StatusContext,
  StatusDraft,
  StatusRecord,
  StatusRefusal,
  StatusRow,
  StoredAccount,
} from "../core/model";
import { pollOf, savedPoll, type StoredPoll } from "../core/poll";
import { clampedQuotePolicy, QUOTE_REQUEST_FRAGMENT, type QuoteRefusal } from "../core/quotes";
import { mentionsAfterEdit } from "../core/stored";
import { canView, countsAsPost, isDistributable, quoteVisibility, type Visibility } from "../core/visibility";
import { findAccount } from "./accounts";
import { isFollowing } from "./follows";
import { attachMedia, canAttach, mediaOf, mediaRow, versionWithMedia } from "./media";
import { notifyEdit, notifyMentions, tellOfStatus, unnotify } from "./notify";
import {
  approveQuote,
  localStamp,
  mayQuote,
  notifyQuotedEdit,
  quoteDenialFor,
  releaseQuotes,
  setQuote,
} from "./quotes";
import { all, insert, one, update } from "./sql";
import { hiddenIds, isBlocking, marksOf } from "./viewer";

// Status rows and their counters. Each mutation runs inside one CoreStore transaction.

const IDEMPOTENCY_TTL_MS = 60 * 60 * 1000;

// Mastodon's context limits: a signed-in viewer's, and an anonymous one's.
const SIGNED_IN_CONTEXT = { ancestors: 4096, descendants: 4096 };
const ANONYMOUS_CONTEXT = { ancestors: 40, descendants: 60 };

const STATUS_BY = { id: "id = ?", uri: "uri = ?" };

export function rowOf(sql: SqlStorage, key: string, by: keyof typeof STATUS_BY = "id"): StatusRow | null {
  return one<StatusRow>(sql, `SELECT * FROM statuses WHERE ${STATUS_BY[by]}`, key);
}

// An account reads nothing of an author that blocks it.
export function canRead(sql: SqlStorage, row: StatusRow, viewerId: string | null): boolean {
  if (viewerId === null) {
    return canView(row, null);
  }
  const follows = () => isFollowing(sql, viewerId, row.account_id);
  return canView(row, viewerId, follows) && !isBlocking(sql, row.account_id, viewerId);
}

export function visibleRow(
  sql: SqlStorage,
  key: string,
  viewerId: string | null,
  by: keyof typeof STATUS_BY = "id",
): StatusRow | null {
  const row = rowOf(sql, key, by);
  return row !== null && canRead(sql, row, viewerId) ? row : null;
}

function isFavouritedBy(sql: SqlStorage, statusId: string, accountId: string): boolean {
  return one(sql, "SELECT id FROM favourites WHERE account_id = ? AND status_id = ?", accountId, statusId) !== null;
}

function isBoostedBy(sql: SqlStorage, statusId: string, accountId: string): boolean {
  return one(sql, "SELECT id FROM statuses WHERE account_id = ? AND reblog_of_id = ?", accountId, statusId) !== null;
}

// Rows with their authors, the parents the viewer may read, the viewer's own favourite and boost of each and its
// marks (db/viewer.ts); each account is read once. A boost is read only with its original, so one whose original the viewer may not read
// is left out.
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
  const recordOf = (row: StatusRow, hops = 0): StatusRecord | null => {
    const account = accountOf(row.account_id);
    const original = row.reblog_of_id === null ? null : visibleRow(sql, row.reblog_of_id, viewerId);
    const reblog = original === null ? null : recordOf(original, hops);
    if (account === null || (row.reblog_of_id !== null && reblog === null)) {
      return null;
    }
    const quoted = row.quote_id === null ? null : visibleRow(sql, row.quote_id, viewerId);
    return {
      ...row,
      account,
      media: mediaOf(sql, row.id),
      parent: parentOf(row),
      reblog,
      quoted: quoted === null || hops > 0 ? null : recordOf(quoted, hops + 1),
      quotedReadable: quoted !== null,
      quotable: mayQuote(sql, row, viewerId),
      favourited: viewerId !== null && isFavouritedBy(sql, row.id, viewerId),
      reblogged: viewerId !== null && isBoostedBy(sql, row.id, viewerId),
      ...marksOf(sql, row, viewerId),
    };
  };
  return rows.flatMap((row) => recordOf(row) ?? []);
}

export function readStatus(
  sql: SqlStorage,
  key: string,
  viewerId: string | null,
  by: keyof typeof STATUS_BY = "id",
): StatusRecord | null {
  const row = visibleRow(sql, key, viewerId, by);
  return row === null ? null : (recordsOf(sql, [row], viewerId)[0] ?? null);
}

// An attachment as the viewer may read it: its owner's own, and anyone's once a status the viewer may read shows it.
export function readMedia(sql: SqlStorage, id: string, viewerId: string | null): MediaRow | null {
  const row = mediaRow(sql, id);
  if (row === null || row.account_id === viewerId) {
    return row;
  }
  return row.status_id !== null && visibleRow(sql, row.status_id, viewerId) !== null ? row : null;
}

export function indexTags(sql: SqlStorage, statusId: string, tags: readonly string[]): void {
  sql.exec("DELETE FROM status_tags WHERE status_id = ?", statusId);
  for (const tag of new Set(tags)) {
    insert(sql, "status_tags", { tag, status_id: statusId });
  }
}

// A local account's statuses_count; another server's account keeps the count its own server tells.
export function countStatus(
  sql: SqlStorage,
  row: Pick<StatusRow, "account_id" | "visibility" | "is_local">,
  by: 1 | -1,
): void {
  if (row.is_local === 1 && countsAsPost(row.visibility)) {
    sql.exec("UPDATE accounts SET statuses_count = max(0, statuses_count + ?) WHERE id = ?", by, row.account_id);
  }
}

export function countReply(sql: SqlStorage, row: Pick<StatusRow, "in_reply_to_id" | "visibility">, by: 1 | -1): void {
  if (row.in_reply_to_id !== null && isDistributable(row.visibility)) {
    sql.exec("UPDATE statuses SET replies_count = max(0, replies_count + ?) WHERE id = ?", by, row.in_reply_to_id);
  }
}

const pollJson = (poll: StoredPoll | null) => (poll === null ? null : JSON.stringify(poll));

type QuoteAttempt = Pick<NewStatus, "accountId" | "visibility" | "quotedStatusId">;

export function quoteTarget(sql: SqlStorage, attempt: QuoteAttempt): StatusRow | QuoteRefusal | "missing" | null {
  if (attempt.quotedStatusId === null) {
    return null;
  }
  const target = visibleRow(sql, attempt.quotedStatusId, attempt.accountId);
  if (target === null) {
    return "missing";
  }
  return attempt.visibility === "direct" ? "unquotable" : (quoteDenialFor(sql, target, attempt.accountId) ?? target);
}

function quoteCreated(sql: SqlStorage, nextId: () => string, created: StatusRow, target: StatusRow): void {
  const local = target.is_local === 1;
  const quoting = setQuote(sql, created, {
    quote_id: target.id,
    quote_uri: target.uri,
    quote_state: "pending",
    quote_request_uri: local ? null : `${created.uri}${QUOTE_REQUEST_FRAGMENT}`,
  });
  if (local) {
    approveQuote(sql, nextId, quoting, target, localStamp(sql, nextId, target));
  }
}

function repeatedStatus(sql: SqlStorage, input: NewStatus): { status_id: string } | null {
  sql.exec("DELETE FROM status_idempotency WHERE expires_at <= ?", input.at);
  return input.idempotencyHash === null
    ? null
    : one<{ status_id: string }>(
        sql,
        "SELECT status_id FROM status_idempotency WHERE account_id = ? AND key_hash = ?",
        input.accountId,
        input.idempotencyHash,
      );
}

// `visibility` is the one the status takes, which a quote of a followers-only status narrows.
type Placement = { author: StoredAccount; parent: StatusRow | null; quoted: StatusRow | null; visibility: Visibility };

function placementOf(sql: SqlStorage, input: NewStatus): Placement | MediaRefusal | QuoteRefusal | null {
  const { accountId } = input;
  const author = findAccount(sql, "id", accountId);
  const parent = input.inReplyToId === null ? null : visibleRow(sql, input.inReplyToId, accountId);
  const quoted = quoteTarget(sql, input);
  if (author === null || (input.inReplyToId !== null && parent === null) || quoted === "missing") {
    return null;
  }
  if (typeof quoted === "string") {
    return quoted;
  }
  if (!canAttach(sql, accountId, input.mediaIds, null)) {
    return "media";
  }
  const visibility = quoted === null ? input.visibility : quoteVisibility(quoted.visibility, input.visibility);
  return { author, parent, quoted, visibility };
}

function insertStatus(sql: SqlStorage, id: string, input: NewStatus, { author, parent, visibility }: Placement): void {
  const { at } = input;
  const uri = `${author.uri}/statuses/${id}`;
  insert(sql, "statuses", {
    ...input.content,
    id,
    uri,
    url: `${author.url}/${id}`,
    account_id: author.id,
    is_local: 1,
    in_reply_to_id: parent?.id ?? null,
    in_reply_to_account_id: parent?.account_id ?? null,
    in_reply_to_uri: parent?.uri ?? null,
    replies_uri: `${uri}/replies`,
    visibility,
    quote_policy: clampedQuotePolicy(input.quotePolicy ?? author.quote_policy, visibility),
    poll_json: pollJson(savedPoll(null, input.poll, at)),
    application_json: input.applicationJson,
    created_at: at,
  });
}

// A repeated Idempotency-Key answers with the status its first use made. null when the status it replies to is
// missing or not the author's to read.
export function createStatus(
  sql: SqlStorage,
  nextId: () => string,
  input: NewStatus,
): StatusRecord | MediaRefusal | QuoteRefusal | null {
  const { accountId, at } = input;
  const repeated = repeatedStatus(sql, input);
  if (repeated !== null) {
    return readStatus(sql, repeated.status_id, accountId);
  }
  const placed = placementOf(sql, input);
  if (placed === null || typeof placed === "string") {
    return placed;
  }
  const { parent, quoted, visibility } = placed;
  const id = nextId();
  insertStatus(sql, id, input, placed);
  attachMedia(sql, id, input.mediaIds);
  update(sql, "statuses", { edits_json: `[${versionWithMedia(sql, input.version, id)}]` }, "id = ?", id);
  indexTags(sql, id, input.tags);
  countStatus(sql, { account_id: accountId, visibility, is_local: 1 }, 1);
  countReply(sql, { in_reply_to_id: parent?.id ?? null, visibility }, 1);
  tellOfStatus(sql, nextId, { id, account_id: accountId, visibility, mentions_json: input.content.mentions_json });
  const created = quoted === null ? null : rowOf(sql, id);
  if (quoted !== null && created !== null) {
    quoteCreated(sql, nextId, created, quoted);
  }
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

export function ownRow(sql: SqlStorage, id: string, accountId: string): StatusRow | StatusRefusal {
  const row = visibleRow(sql, id, accountId);
  if (row === null) {
    return "missing";
  }
  return row.account_id === accountId && row.is_local === 1 ? row : "forbidden";
}

function losesCard(row: StatusRow, draft: StatusDraft, poll: StoredPoll | null): boolean {
  const relinked = cardLink(draft.content.content_html) !== cardLink(row.content_html);
  return draft.mediaIds.length > 0 || poll !== null || relinked;
}

// A new version when the text, warning, sensitivity or attachments changed, and for every edit of a status with a
// poll, whose end the edit sets anew; a change of language alone is saved without one, as Mastodon does. A boost
// has no text to edit.
export function editStatus(
  sql: SqlStorage,
  nextId: () => string,
  id: string,
  accountId: string,
  draft: StatusDraft,
): StatusRecord | StatusRefusal | MediaRefusal {
  const row = ownRow(sql, id, accountId);
  if (typeof row === "string" || row.reblog_of_id !== null) {
    return typeof row === "string" ? row : "forbidden";
  }
  if (!canAttach(sql, accountId, draft.mediaIds, id)) {
    return "media";
  }
  const { content } = draft;
  const shown = mediaOf(sql, id).map((media) => media.id);
  const poll = savedPoll(pollOf(row), draft.poll, draft.at);
  const changed =
    row.content_raw !== content.content_raw ||
    row.spoiler_text !== content.spoiler_text ||
    row.sensitive !== content.sensitive ||
    shown.join() !== draft.mediaIds.join() ||
    row.poll_json !== null ||
    poll !== null;
  const policy = draft.quotePolicy === null ? row.quote_policy : draft.quotePolicy;
  const kept = { quote_policy: clampedQuotePolicy(policy, row.visibility) };
  if (changed) {
    const card = losesCard(row, draft, poll) ? { card_json: null } : {};
    const mentions_json = mentionsAfterEdit(row.mentions_json, content.mentions_json);
    const text = { ...content, mentions_json };
    const edited = { ...text, ...card, ...kept, poll_json: pollJson(poll), edited_at: draft.at };
    update(sql, "statuses", edited, "id = ?", id);
    attachMedia(sql, id, draft.mediaIds);
    sql.exec(
      "UPDATE statuses SET edits_json = json_insert(edits_json, '$[#]', json(?)) WHERE id = ?",
      versionWithMedia(sql, draft.version, id),
      id,
    );
    indexTags(sql, id, draft.tags);
    notifyMentions(sql, nextId, { ...row, mentions_json }, row.mentions_json);
    notifyEdit(sql, nextId, row, draft.at);
    notifyQuotedEdit(sql, nextId, row, draft.at);
  } else {
    update(sql, "statuses", { language: content.language, ...kept }, "id = ?", id);
  }
  return readStatus(sql, id, accountId) ?? "missing";
}

export function saveCard(sql: SqlStorage, id: string, editedAt: number | null, cardJson: string): boolean {
  const row = rowOf(sql, id);
  if (row === null || row.edited_at !== editedAt || !showsCard(row, mediaOf(sql, id).length)) {
    return false;
  }
  update(sql, "statuses", { card_json: cardJson }, "id = ?", id);
  return true;
}

// Deletes a status or a boost and takes it out of every counter it moved. A status's boosts go with it (ON DELETE
// CASCADE), each out of its local booster's count first.
export function removeStatus(sql: SqlStorage, row: StatusRow): void {
  sql.exec(
    `UPDATE accounts SET statuses_count = max(0, statuses_count - 1)
     WHERE is_local = 1 AND id IN (SELECT account_id FROM statuses WHERE reblog_of_id = ?)`,
    row.id,
  );
  releaseQuotes(sql, row);
  sql.exec("DELETE FROM statuses WHERE id = ?", row.id);
  countStatus(sql, row, -1);
  countReply(sql, row, -1);
  const original = row.reblog_of_id === null ? null : rowOf(sql, row.reblog_of_id);
  if (original !== null) {
    sql.exec("UPDATE statuses SET reblogs_count = max(0, reblogs_count - 1) WHERE id = ?", original.id);
    unnotify(sql, { accountId: original.account_id, type: "reblog", actorId: row.account_id, statusId: original.id });
  }
}

// The record as it was, for the answer that lets a client redraft it.
export function deleteStatus(sql: SqlStorage, id: string, accountId: string): StatusRecord | StatusRefusal {
  const row = ownRow(sql, id, accountId);
  if (typeof row === "string") {
    return row;
  }
  const record = recordsOf(sql, [row], accountId)[0];
  removeStatus(sql, row);
  return record ?? "missing";
}

// The reply chain above a status, oldest first, and every reply below it in the order written. A status the viewer
// may not read, or of an account it blocks or mutes, is left out, and the chain continues past it.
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
  const hidden = viewerId === null ? new Set<string>() : hiddenIds(sql, viewerId, true);
  const readable = (rows: StatusRow[]) =>
    recordsOf(
      sql,
      rows.filter((row) => !hidden.has(row.account_id) && canRead(sql, row, viewerId)),
      viewerId,
    );
  return { ancestors: readable(ancestors), descendants: readable(descendants) };
}
