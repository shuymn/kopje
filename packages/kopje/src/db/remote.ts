import { carriedVerification } from "../core/links";
import type {
  CachedRemote,
  FollowOutcome,
  InboundActivity,
  InboundOutcome,
  RemoteAccount,
  RemoteNote,
  RemoteObject,
  StatusRecord,
  StatusRow,
  StoredAccount,
} from "../core/model";
import { approversPolicy, clampedQuotePolicy, type QuoteAnswer, type QuoteClaim } from "../core/quotes";
import { type LifecycleState, reduceLifecycle } from "../core/reducers/lifecycle";
import type { StoredMention } from "../core/stored";
import { findAccount } from "./accounts";
import { commitFollow, commitInboundFollow, isFollowedHere, removeRemoteAccount } from "./follows";
import { commitRemoteInteraction, undoRemoteInteraction } from "./interactions";
import { replaceRemoteMedia, versionWithMedia } from "./media";
import { notifyEdit, notifyMentions, tellOfStatus } from "./notify";
import { ballotOf, retallied, votePoll } from "./polls";
import { answerQuoteRequest, receiveQuoteAnswer } from "./quote-approvals";
import { linkRemoteQuote, notifyQuotedEdit, revokeStamp } from "./quotes";
import { commitRemoteBlock, undoRemoteBlock } from "./relations";
import { all, insert, one, update } from "./sql";
import { canRead, countReply, indexTags, readStatus, removeStatus, rowOf } from "./statuses";

// Cached remote accounts and statuses, and the tombstones their owners' deletions leave. A local row is never
// written here: every statement names is_local = 0.

const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEDUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type Tombstone = { actor_uri: string; deleted_at: number; expires_at: number };
type Live = { id: string; actor_uri: string; updated_at: number };

const LIVE_ACCOUNT = "SELECT id, uri AS actor_uri, updated_at FROM accounts WHERE uri = ? AND is_local = 0";
const LIVE_STATUS = `
  SELECT s.id, a.uri AS actor_uri, COALESCE(s.edited_at, s.created_at) AS updated_at
  FROM statuses s JOIN accounts a ON a.id = s.account_id WHERE s.uri = ? AND s.is_local = 0`;

function lifecycleOf(sql: SqlStorage, uri: string): { state: LifecycleState<null>; id: string | null } {
  const tombstone = one<Tombstone>(sql, "SELECT * FROM tombstones WHERE target_uri = ?", uri);
  if (tombstone !== null) {
    const { actor_uri: actorUri, deleted_at: deletedAt, expires_at: expiresAt } = tombstone;
    return { state: { kind: "tombstone", actorUri, deletedAt, expiresAt }, id: null };
  }
  const live = one<Live>(sql, LIVE_ACCOUNT, uri) ?? one<Live>(sql, LIVE_STATUS, uri);
  return live === null
    ? { state: { kind: "missing" }, id: null }
    : { state: { kind: "live", actorUri: live.actor_uri, updatedAt: live.updated_at, data: null }, id: live.id };
}

// The first sight of an activity id answers true; a redelivery answers false.
function firstDelivery(sql: SqlStorage, activityUri: string, at: number): boolean {
  sql.exec("DELETE FROM activity_dedup WHERE received_at <= ?", at - DEDUP_TTL_MS);
  sql.exec("DELETE FROM tombstones WHERE expires_at <= ?", at);
  const inserted = one(
    sql,
    "INSERT INTO activity_dedup (activity_uri, received_at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING activity_uri",
    activityUri,
    at,
  );
  return inserted !== null;
}

// null for a tombstoned actor and for a URI a local account holds.
function upsertRemoteAccount(
  sql: SqlStorage,
  nextId: () => string,
  remote: RemoteAccount,
  kind: "create" | "update",
  at: number,
): StoredAccount | null {
  const { state, id } = lifecycleOf(sql, remote.uri);
  const event = { kind, targetUri: remote.uri, actorUri: remote.uri, at, updatedAt: remote.updated_at, data: null };
  const step = reduceLifecycle(state, event);
  const held = findAccount(sql, "uri", remote.uri);
  if (step.next.kind !== "live" || held?.is_local === 1) {
    return null;
  }
  if (step.changed) {
    const holder = one<{ id: string }>(
      sql,
      `SELECT id FROM accounts
       WHERE is_local = 0 AND lower(username) = lower(?) AND lower(domain) = lower(?) AND uri <> ?`,
      remote.username,
      remote.domain,
      remote.uri,
    );
    if (holder !== null) {
      removeRemoteAccount(sql, holder.id);
    }
    if (id === null) {
      insert(sql, "accounts", { ...remote, id: nextId(), is_local: 0, fetched_at: at });
    } else {
      const { created_at: _created, ...patch } = remote;
      const fields_json = held === null ? remote.fields_json : carriedVerification(held, remote.fields_json);
      update(sql, "accounts", { ...patch, fields_json, fetched_at: at }, "id = ? AND is_local = 0", id);
    }
  }
  return findAccount(sql, "uri", remote.uri);
}

function mentionOf({ id, username, url, domain, uri }: StoredAccount): StoredMention {
  return { id, username, url, acct: domain === null ? username : `${username}@${domain}`, uri };
}

function quotePolicyOf(author: StoredAccount, note: RemoteNote): string {
  return clampedQuotePolicy(approversPolicy(note.quote.approvers, author), note.status.visibility);
}

function linkQuote(sql: SqlStorage, author: StoredAccount, statusId: string, note: RemoteNote): void {
  const held = rowOf(sql, statusId);
  if (held !== null) {
    update(sql, "statuses", { quote_policy: quotePolicyOf(author, note) }, "id = ?", held.id);
    linkRemoteQuote(sql, held, note.quote.uri);
  }
}

// What a note tells anew of the version of the status held here, as an Update without an edit does: its author's
// poll's tallies after each vote, and the quote it names once that was approved.
function refresh(sql: SqlStorage, author: StoredAccount, statusId: string | null, note: RemoteNote): void {
  const { status } = note;
  const held = statusId === null ? null : rowOf(sql, statusId);
  const versionOf = (row: { created_at: number; edited_at: number | null }) => row.edited_at ?? row.created_at;
  if (held === null || held.account_id !== author.id || versionOf(held) !== versionOf(status)) {
    return;
  }
  if (status.poll_json !== null) {
    update(sql, "statuses", { poll_json: retallied(held, status.poll_json) }, "id = ?", held.id);
  }
  linkQuote(sql, author, held.id, note);
}

type NoteEdit = { mentions_json: string; updatedAt: number; at: number };

function editRemoteNote(
  sql: SqlStorage,
  nextId: () => string,
  previous: StatusRow,
  note: RemoteNote,
  { mentions_json, updatedAt, at }: NoteEdit,
): void {
  const { created_at: _created, visibility: _visibility, in_reply_to_uri: _parent, ...content } = note.status;
  const poll_json = retallied(previous, note.status.poll_json);
  const cardless = previous.content_html !== content.content_html || note.media.length > 0 || poll_json !== null;
  const edited = { ...content, mentions_json, poll_json, edited_at: updatedAt, fetched_at: at };
  update(sql, "statuses", { ...edited, ...(cardless ? { card_json: null } : {}) }, "id = ?", previous.id);
  replaceRemoteMedia(sql, nextId, previous, note.media);
  const append = "UPDATE statuses SET edits_json = json_insert(edits_json, '$[#]', json(?)) WHERE id = ?";
  sql.exec(append, versionWithMedia(sql, note.version, previous.id), previous.id);
  indexTags(sql, previous.id, note.tags);
  notifyMentions(sql, nextId, { ...previous, mentions_json }, previous.mentions_json);
  notifyEdit(sql, nextId, previous, updatedAt);
  notifyQuotedEdit(sql, nextId, previous, updatedAt);
}

function isWanted(sql: SqlStorage, note: RemoteNote, mentioned: StoredAccount[], askedOrAnswers: boolean): boolean {
  if (mentioned.some((account) => account.is_local === 1)) {
    return true;
  }
  const quotes = note.quote.uri !== null && rowOf(sql, note.quote.uri, "uri") !== null;
  return note.status.visibility !== "direct" && (askedOrAnswers || quotes);
}

// How a note reached this server: `asked` when an account here looked it up or follows its author.
type Arrival = { kind: "create" | "update"; asked: boolean; at: number };

// The status's id once the note is stored or was already; null for a tombstoned note, an Update of a note CoreStore
// does not hold, and a note nobody here has a use for: a direct one that mentions no account here, or any other
// that was not asked for, mentions none and neither answers nor quotes a status held here. A note already held
// changes only when this version is newer than the stored one, and keeps its visibility and its place in its thread;
// the same version still tells its poll's tallies and its quote.
function storeRemoteNote(
  sql: SqlStorage,
  nextId: () => string,
  author: StoredAccount,
  note: RemoteNote,
  { kind, asked, at }: Arrival,
): string | null {
  const { status } = note;
  const { state, id } = lifecycleOf(sql, status.uri);
  const updatedAt = status.edited_at ?? status.created_at;
  const event = { kind, targetUri: status.uri, actorUri: author.uri, at, updatedAt, data: null };
  const step = reduceLifecycle(state, event);
  if (step.next.kind !== "live" || !step.changed) {
    refresh(sql, author, id, note);
    return step.next.kind === "live" ? id : null;
  }
  // Only the accounts CoreStore holds among the actors the note's Mention tags name.
  const mentioned = note.mentionUris.flatMap((uri) => findAccount(sql, "uri", uri) ?? []);
  const mentions_json = JSON.stringify(mentioned.map(mentionOf));
  const previous = id === null ? null : rowOf(sql, id);
  if (previous !== null) {
    editRemoteNote(sql, nextId, previous, note, { mentions_json, updatedAt, at });
    linkQuote(sql, author, previous.id, note);
    return previous.id;
  }
  const parent = status.in_reply_to_uri === null ? null : rowOf(sql, status.in_reply_to_uri, "uri");
  if (!isWanted(sql, note, mentioned, asked || parent !== null)) {
    return null;
  }
  const created = nextId();
  insert(sql, "statuses", {
    ...status,
    id: created,
    account_id: author.id,
    is_local: 0,
    in_reply_to_id: parent?.id ?? null,
    in_reply_to_account_id: parent?.account_id ?? null,
    mentions_json,
    fetched_at: at,
  });
  replaceRemoteMedia(sql, nextId, { id: created, account_id: author.id }, note.media);
  update(sql, "statuses", { edits_json: `[${versionWithMedia(sql, note.version, created)}]` }, "id = ?", created);
  indexTags(sql, created, note.tags);
  countReply(sql, { in_reply_to_id: parent?.id ?? null, visibility: status.visibility }, 1);
  tellOfStatus(sql, nextId, { id: created, account_id: author.id, visibility: status.visibility, mentions_json });
  linkQuote(sql, author, created, note);
  return created;
}

export function cacheRemote(
  sql: SqlStorage,
  nextId: () => string,
  remote: RemoteObject,
  viewerId: string | null,
): CachedRemote {
  const at = Date.now();
  const account = upsertRemoteAccount(sql, nextId, remote.account, "create", at);
  if (account === null || remote.status === null) {
    return { account, status: null };
  }
  const id = storeRemoteNote(sql, nextId, account, remote.status, { kind: "create", asked: true, at });
  return { account, status: id === null ? null : readStatus(sql, id, viewerId) };
}

function deleteRemote(sql: SqlStorage, targetUri: string, actorUri: string, at: number): void {
  const { state, id } = lifecycleOf(sql, targetUri);
  const step = reduceLifecycle(state, { kind: "delete", targetUri, actorUri, at, ttlMs: TOMBSTONE_TTL_MS });
  if (!step.changed || step.next.kind !== "tombstone") {
    return;
  }
  sql.exec(
    "INSERT OR REPLACE INTO tombstones (target_uri, actor_uri, deleted_at, expires_at) VALUES (?, ?, ?, ?)",
    targetUri,
    actorUri,
    step.next.deletedAt,
    step.next.expiresAt,
  );
  const status = id === null || targetUri === actorUri ? null : rowOf(sql, id);
  if (status !== null) {
    removeStatus(sql, status);
  } else if (id !== null && targetUri === actorUri) {
    removeRemoteAccount(sql, id);
  }
}

type Inbound<Kind> = InboundActivity & { kind: Kind };

// A note by the activity's own actor, which the edge gate checked the note names as its author. A new note that
// answers a local poll with one of its choices is a vote and makes no status: the poll is answered when the vote was
// counted, which takes an actor that may read the poll.
type NoteOutcome = { tallied: StatusRecord | null; stored: StatusRecord | null };

function commitNote(sql: SqlStorage, nextId: () => string, activity: Inbound<"note">, at: number): NoteOutcome {
  const author = findAccount(sql, "uri", activity.actorUri);
  if (author === null || author.is_local === 1) {
    return { tallied: null, stored: null };
  }
  const parentUri = activity.note.status.in_reply_to_uri;
  const parent = activity.change === "update" || parentUri === null ? null : rowOf(sql, parentUri, "uri");
  const ballot = ballotOf(parent, activity.choice);
  if (ballot === null) {
    const arrival = { kind: activity.change, asked: isFollowedHere(sql, author.id), at };
    const id = storeRemoteNote(sql, nextId, author, activity.note, arrival);
    return { tallied: null, stored: id === null ? null : readStatus(sql, id, author.id) };
  }
  const { status, choice } = ballot;
  const counted = canRead(sql, status, author.id) && votePoll(sql, author.id, status, [choice], at) === null;
  return { tallied: counted ? readStatus(sql, status.id, status.account_id) : null, stored: null };
}

const LOCAL_FOLLOWERS = `
  SELECT f.follower_id AS id FROM follows f JOIN accounts a ON a.id = f.follower_id
  WHERE f.target_id = ? AND f.state = 'accepted' AND a.is_local = 1`;

// An account's move to the one that names it among its aliases: the old account points at the new one, and each
// local follower of the old follows the new instead, unless a block rules that follow out.
function commitMove(sql: SqlStorage, nextId: () => string, activity: Inbound<"move">, at: number): FollowOutcome[] {
  const old = findAccount(sql, "uri", activity.actorUri);
  const aliases = JSON.parse(activity.target.also_known_as_json) as string[];
  if (old === null || old.is_local === 1 || activity.target.uri === old.uri || !aliases.includes(old.uri)) {
    return [];
  }
  const target = upsertRemoteAccount(sql, nextId, activity.target, "create", at);
  if (target === null) {
    return [];
  }
  update(sql, "accounts", { moved_to_uri: target.uri }, "id = ? AND is_local = 0", old.id);
  return all<{ id: string }>(sql, LOCAL_FOLLOWERS, old.id).flatMap(({ id: followerId }) => {
    const followed = commitFollow(sql, nextId, { kind: "request", followerId, targetId: target.id });
    if (followed === null || followed === "forbidden") {
      return [];
    }
    const left = commitFollow(sql, nextId, { kind: "unfollow", followerId, targetId: old.id });
    return left === null || left === "forbidden" ? [followed] : [followed, left];
  });
}

const sent = (outcome: FollowOutcome | null) => (outcome === null ? [] : [outcome]);

// What an inbound activity that is no note does to the follows, answering those it changed.
function commitOther(
  sql: SqlStorage,
  nextId: () => string,
  activity: Exclude<InboundActivity, { kind: "note" | "quote-request" }>,
  at: number,
): FollowOutcome[] {
  switch (activity.kind) {
    case "update":
      if (activity.account.uri === activity.actorUri) {
        upsertRemoteAccount(sql, nextId, activity.account, "update", at);
      }
      return [];
    case "delete":
      if (!revokeStamp(sql, activity.targetUri, activity.actorUri)) {
        deleteRemote(sql, activity.targetUri, activity.actorUri, at);
      }
      return [];
    case "like":
    case "announce":
      commitRemoteInteraction(sql, nextId, activity);
      return [];
    case "block":
      return commitRemoteBlock(sql, nextId, activity);
    case "move":
      return commitMove(sql, nextId, activity, at);
    case "undo": {
      const unfollowed = commitInboundFollow(sql, nextId, activity);
      if (unfollowed === null) {
        undoRemoteInteraction(sql, activity);
        undoRemoteBlock(sql, activity);
      }
      return sent(unfollowed);
    }
    default:
      return sent(commitInboundFollow(sql, nextId, activity));
  }
}

function commitQuoteRequest(
  sql: SqlStorage,
  nextId: () => string,
  request: Inbound<"quote-request">,
  at: number,
): QuoteAnswer | null {
  const author = findAccount(sql, "uri", request.actorUri);
  if (author === null || author.is_local === 1) {
    return null;
  }
  const quotingId = storeRemoteNote(sql, nextId, author, request.note, { kind: "create", asked: true, at });
  return answerQuoteRequest(sql, nextId, request, quotingId);
}

type Answered = { follows: FollowOutcome[]; quoteClaim: QuoteClaim | null };

function commitAnswer(sql: SqlStorage, nextId: () => string, answer: Inbound<"accept" | "reject">): Answered {
  const followed = commitInboundFollow(sql, nextId, answer);
  return { follows: sent(followed), quoteClaim: followed === null ? receiveQuoteAnswer(sql, answer) : null };
}

const UNMOVED: InboundOutcome = {
  follows: [],
  tallied: null,
  stored: { account: null, status: null },
  quoteAnswer: null,
  quoteClaim: null,
};

// The inbox pipeline's atomic commit, answering the follows it changed and the poll it counted a vote in. A
// redelivered activity changes nothing; a redelivered Follow or QuoteRequest still answers, because its sender may
// never have received the answer.
export function commitInbound(sql: SqlStorage, nextId: () => string, activity: InboundActivity): InboundOutcome {
  const at = Date.now();
  const first = firstDelivery(sql, activity.id, at);
  if (activity.kind === "quote-request") {
    return { ...UNMOVED, quoteAnswer: commitQuoteRequest(sql, nextId, activity, at) };
  }
  if (activity.kind === "note") {
    const { tallied, stored } = first ? commitNote(sql, nextId, activity, at) : { tallied: null, stored: null };
    return { ...UNMOVED, tallied, stored: { account: null, status: stored } };
  }
  if (first && (activity.kind === "accept" || activity.kind === "reject")) {
    return { ...UNMOVED, ...commitAnswer(sql, nextId, activity) };
  }
  const follows = first || activity.kind === "follow" ? commitOther(sql, nextId, activity, at) : [];
  const updated = first && activity.kind === "update" ? findAccount(sql, "uri", activity.actorUri) : null;
  return { ...UNMOVED, follows, stored: { account: updated?.is_local === 0 ? updated : null, status: null } };
}
