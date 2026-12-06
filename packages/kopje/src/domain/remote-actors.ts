import { ACCOUNTS_URI_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { hostDomain } from "../platform/domain-name";
import { sameOrigin } from "../platform/http-url";
import { DOMAIN_BYTES, REMOTE_USERNAME_LIMIT } from "../platform/identity-bounds";
import { ACCOUNT_EMOJIS_BYTES, cutSql, isoTimeSql, nextDocumentRevisionSql } from "../platform/stored-bounds";
import { presentedRemoteFields } from "./accounts";
import {
  availableSql,
  deletingSql,
  domainCoveredSql,
  FEATURE_POLICY_FLAGS,
  individuallySuspendedSql,
  PUBLIC_COLLECTION,
} from "./audience";
import {
  actorCollections,
  collectionRead,
  collectionSql,
  fetchableMove,
  namedMove,
  requestCollectionSync,
  UNREADABLE,
} from "./collection-requests";
import { type EmojiCandidate, emojiSnapshot } from "./custom-emojis";
import { insertWithFreshId, remoteId } from "./ids";
import { hostCovered } from "./instance-domain-blocks";
import { usernameSql } from "./profile-bounds";
import { armRemoteFieldLinks, remoteLinkBack } from "./remote-field-links";
import { noteEmojiSnapshot, syncProfileFiles } from "./remote-media";
import { accountSearchText } from "./search-text";

// Remote actors as the Store keeps them: storing and refreshing one, its stored revision (ID-1), and whether an actor
// was deleted.

// RES-4.
export const SWEEP_BATCH = 100;
// Mastodon's Account::STALE_THRESHOLD and possibly_stale? (account.rb:71,254-256), a policy separate from
// KEY_REFRESH_MS.
export const ACCOUNT_STALE_MS = 24 * 60 * 60 * 1000;
export type Handle = { username: string; domain: string };

// RFC 7033.
export function webfingerUrl(username: string, host: string): string {
  return `https://${host}/.well-known/webfinger?resource=${encodeURIComponent(`acct:${username}@${host}`)}`;
}

// Extracted by the Worker from a fetched, origin-checked document (ID-2, HTML-1, HTML-3).
export type RemoteActorInput = {
  uri: string;
  claim: Handle;
  // Only a confirmed handle is ever stored (acceptedHandle).
  confirmed: Handle | null;
  actorType: string;
  displayName: string;
  note: string;
  url: string | null;
  avatarUrl: string | null;
  headerUrl: string | null;
  avatarDescription: string;
  headerDescription: string;
  showFeatured: boolean | null;
  showMedia: boolean | null;
  showRepliesInMedia: boolean | null;
  // null for an empty string, where Mastodon assigns nil: its NOT NULL columns refuse it, so the stored value is kept
  // (docs/mastodon-deviations.md).
  locked: boolean | null;
  discoverable: boolean | null;
  indexable: boolean | null;
  inboxUrl: string | null;
  sharedInboxUrl: string | null;
  published: string | null;
  keys: { id: string; pem: string }[];
  emojiTags: EmojiCandidate[];
  raw: string;
  // Undefined from an earlier build: the stored policy is kept.
  featurePolicy?: RemoteFeaturePolicyInput | null;
};

export type RemoteFeaturePolicyInput = { automatic: (string | null)[]; manual: (string | null)[] };

// ID-1: no embedded document can pass keys or inboxes, which only a fetched document gives.
export type RemoteProfileInput = Omit<RemoteActorInput, "keys" | "inboxUrl" | "sharedInboxUrl">;

type Protocol = Pick<RemoteActorInput, "keys" | "inboxUrl" | "sharedInboxUrl">;

// Thrown out of the operation so its transaction rolls back, leaving no trace; the Store's RPC answers it retryable.
export class RetryLater extends Error {
  constructor(readonly reason: string) {
    super(`retry later: ${reason}`);
  }
}

export function originOf(uri: string | null): string | null {
  if (uri === null) {
    return null;
  }
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
}

export type RemoteRow = { id: string; uri: string; domain: string };

export type StoredActor = RemoteRow & { syncWaiting: boolean; frozen: boolean };

// A store rolled back with the call rings nothing.
export type Doorbell = { syncWaiting: boolean };

export function withDoorbell<A extends unknown[], R extends object>(
  run: (doorbell: Doorbell, ...args: A) => R,
): (...args: A) => R | (R & { jobsPending: true }) {
  return (...args) => {
    const doorbell: Doorbell = { syncWaiting: false };
    const result = run(doorbell, ...args);
    return doorbell.syncWaiting ? { ...result, jobsPending: true } : result;
  };
}

// ID-1's revision fence. Read before the fetch on purpose: it is no credential but the state the document must still
// find, so a document fetched before another store committed is never stored over it.
//   expectation   row absent              row present with revision g
//   null          stored (a new row)      superseded, g = 0 included
//   n             superseded              stored only when n = g
//   (none)        stored                  stored
export type DocumentRevision = number | null;

function storedRevision(db: Db, uri: string): { revision: number | null } | undefined {
  return db.first<{ revision: number | null }>(
    `SELECT CASE WHEN typeof(document_revision) = 'integer' THEN document_revision END AS revision
		FROM accounts INDEXED BY ${ACCOUNTS_URI_INDEX} WHERE uri = ? AND domain IS NOT NULL`,
    uri,
  );
}

// `handle` lets the Worker skip a WebFinger confirmation that could only keep it (D4); acceptedHandle decides in the
// Store whatever the Worker skipped. A local row reads as none (ID-3).
export type ActorState = { revision: DocumentRevision; handle: Handle | null };

export const NO_ACTOR_STATE: ActorState = { revision: null, handle: null };

export function actorState(db: Db, uri: string): ActorState {
  const row = db.first<{ revision: number | null; username: string | null; domain: string | null }>(
    `SELECT CASE WHEN typeof(document_revision) = 'integer' THEN document_revision END AS revision,
			CASE WHEN typeof(username) = 'text' AND length(CAST(username AS BLOB)) <= ${REMOTE_USERNAME_LIMIT}
				THEN username END AS username,
			CASE WHEN typeof(domain) = 'text' AND length(CAST(domain AS BLOB)) <= ${DOMAIN_BYTES} THEN domain END AS domain
		FROM accounts INDEXED BY ${ACCOUNTS_URI_INDEX} WHERE uri = ? AND domain IS NOT NULL`,
    uri,
  );
  return row === undefined
    ? NO_ACTOR_STATE
    : { revision: row.revision, handle: { username: row.username ?? "", domain: row.domain ?? "" } };
}

export function revisionHolds(db: Db, uri: string, expected: DocumentRevision | undefined): boolean {
  if (expected === undefined) {
    return true;
  }
  const row = storedRevision(db, uri);
  return expected === null ? row === undefined : row !== undefined && row.revision === expected;
}

export function remoteAccount(db: Db, uri: string): RemoteRow | undefined {
  return db.first<RemoteRow>("SELECT id, uri, domain FROM accounts WHERE uri = ? AND domain IS NOT NULL", uri);
}

// ID-7: its purge job is its tombstone while it lasts.
export function isDeletedActor(db: Db, uri: string, now: number): boolean {
  return (
    db.first(
      "SELECT 1 AS x FROM inbound_jobs WHERE kind = 'purge' AND key = ? AND (expires_at IS NULL OR expires_at > ?)",
      uri,
      now,
    ) !== undefined
  );
}

// NET-4. Mastodon 4.7 drops the whole document when the confirmation fails (ProcessAccountService#check_webfinger!);
// Kopje stores the rest of a stored account's document, as Mastodon's only_key path does (docs/mastodon-deviations.md).
// A kept handle stays in SQL: an imported one need not be valid UTF-8.
function acceptedHandle(
  stored: Handle | null,
  actor: Pick<RemoteActorInput, "confirmed">,
  instanceDomain: string,
): Handle | null {
  if (actor.confirmed !== null && actor.confirmed.domain !== instanceDomain) {
    return actor.confirmed;
  }
  return stored;
}

// The projection presenters show, so a long imported username stays searchable by its shown prefix.
function searchedHandle(db: Db, uri: string): Handle {
  const row = db.first<{ username: SqlStorageValue; domain: SqlStorageValue }>(
    `SELECT ${usernameSql("username")} AS username,
			CASE WHEN typeof(domain) = 'text' THEN ${cutSql("domain", DOMAIN_BYTES)} ELSE '' END AS domain
		FROM accounts INDEXED BY ${ACCOUNTS_URI_INDEX} WHERE uri = ? AND domain IS NOT NULL`,
    uri,
  );
  const text = (value: SqlStorageValue | undefined) => (typeof value === "string" ? value : "");
  return { username: text(row?.username), domain: text(row?.domain) };
}

// D7, Mastodon's rename_conflicting_account!, with its AccountRefreshWorker asked for at most once per
// ACCOUNT_STALE_MS (accounts.handle_refreshed_at): two actors whose WebFinger answers alternate would otherwise
// invalidate each other through their refreshes forever.
function invalidateHolder(db: Db, handle: Handle, uri: string, now: number): boolean {
  const holder = db.first<{ id: string; display_name: string; due: number }>(
    `SELECT id, display_name, CASE WHEN typeof(handle_refreshed_at) IN ('integer', 'real')
				AND handle_refreshed_at > ?4 - ${ACCOUNT_STALE_MS} AND handle_refreshed_at <= ?4 THEN 0 ELSE 1 END AS due
		FROM accounts INDEXED BY accounts_domain_username
		WHERE domain = ?1 AND lower(username) = lower(?2) AND uri <> ?3`,
    handle.domain,
    handle.username,
    uri,
    now,
  );
  if (holder === undefined) {
    return false;
  }
  db.run(
    `UPDATE accounts SET username = '! ' || id, search_text = ?2,
			handle_refreshed_at = CASE WHEN ?3 THEN ?4 ELSE handle_refreshed_at END
		WHERE id = ?1 AND domain IS NOT NULL`,
    holder.id,
    accountSearchText(`! ${holder.id}`, handle.domain, holder.display_name),
    holder.due,
    now,
  );
  return holder.due === 1 && requestCollectionSync(db, holder.id, now, true);
}

// R38 (Mastodon's set_immediate_protocol_attributes!): a suspended account's verified document updates its inboxes
// only, so moderation's Rejects reach a current inbox.
export function refreshRouting(
  db: Db,
  accountId: string,
  actor: Pick<RemoteActorInput, "inboxUrl" | "sharedInboxUrl">,
): void {
  db.run(
    `UPDATE accounts SET inbox_url = ?2, shared_inbox_url = ?3,
			document_revision = ${nextDocumentRevisionSql("document_revision")}
		WHERE id = ?1 AND ${individuallySuspendedSql("accounts")} AND (inbox_url IS NOT ?2 OR shared_inbox_url IS NOT ?3)
			AND NOT ${domainCoveredSql("accounts")}`,
    accountId,
    actor.inboxUrl,
    actor.sharedInboxUrl,
  );
}

export function unavailableRemote(db: Db, uri: string): RemoteRow | undefined {
  return db.first<RemoteRow>(
    `SELECT a.id, a.uri, a.domain FROM accounts a WHERE a.uri = ? AND a.domain IS NOT NULL AND NOT ${availableSql("a.id")}`,
    uri,
  );
}

// Never touches a local row (ID-3). An unavailable account (R38, VIS-30) stays frozen but for refreshRouting. Under an
// instance domain block nothing is stored or moves, as Mastodon's ProcessAccountService, so the set of accounts a block
// covers is fixed when it commits.
export function upsertRemoteActor(
  db: Db,
  actor: RemoteActorInput,
  origin: string,
  now: number,
): StoredActor | undefined;
export function upsertRemoteActor(
  db: Db,
  actor: RemoteActorInput,
  origin: string,
  now: number,
  expected: DocumentRevision,
): StoredActor | "superseded" | undefined;
export function upsertRemoteActor(
  db: Db,
  actor: RemoteActorInput,
  origin: string,
  now: number,
  expected?: DocumentRevision,
): StoredActor | "superseded" | undefined {
  return storeActor(db, actor, actor, origin, now, expected);
}

// The actor's own Update(Person) embedding its document (ID-1). keepsCollections (Q4): the collections URL comes from
// `fetched` or the stored row, where Mastodon 4.7.7 clears it (docs/mastodon-deviations.md).
export function upsertEmbeddedActor(
  db: Db,
  profile: RemoteProfileInput,
  fetched: RemoteActorInput | null,
  origin: string,
  now: number,
  expected: DocumentRevision,
  keepsCollections = false,
): StoredActor | "superseded" | undefined {
  return storeActor(db, profile, fetched, origin, now, expected, keepsCollections ? (fetched?.raw ?? null) : undefined);
}

function storeActor(
  db: Db,
  profile: RemoteProfileInput,
  protocol: Protocol | null,
  origin: string,
  now: number,
  expected?: DocumentRevision,
  keptCollectionsSource?: string | null,
): StoredActor | "superseded" | undefined {
  let actor = profile;
  if (
    originOf(actor.uri) === origin ||
    db.first("SELECT 1 AS x FROM accounts WHERE uri = ? AND domain IS NULL", actor.uri) !== undefined ||
    isDeletedActor(db, actor.uri, now)
  ) {
    return undefined;
  }
  if (!revisionHolds(db, actor.uri, expected) || (protocol === null && expected === null)) {
    return "superseded";
  }
  const frozen = unavailableRemote(db, actor.uri);
  if (frozen !== undefined) {
    if (protocol !== null) {
      refreshRouting(db, frozen.id, protocol);
    }
    return { ...frozen, syncWaiting: false, frozen: true };
  }
  if (keptCollectionsSource !== undefined) {
    actor = { ...actor, raw: withCollections(actor.raw, keptCollectionsSource ?? storedRaw(db, actor.uri)) };
  }
  const published = actor.published === null ? NaN : Date.parse(actor.published);
  const createdAt = new Date(Number.isNaN(published) || published > now ? now : published).toISOString();
  // A kept handle is copied in SQL, never written back from this decoded copy (D5).
  const stored = actorState(db, actor.uri).handle;
  const handle = acceptedHandle(stored, actor, new URL(origin).host);
  if (handle === null) {
    return undefined;
  }
  const keep = handle !== actor.confirmed;
  const { username, domain } = handle;
  const searched = keep ? searchedHandle(db, actor.uri) : handle;
  if (hostCovered(db, hostDomain(actor.uri)) || hostCovered(db, domain)) {
    const row = remoteAccount(db, actor.uri);
    return row === undefined ? undefined : { ...row, syncWaiting: false, frozen: true };
  }
  const holderWaiting = handle === actor.confirmed && invalidateHolder(db, handle, actor.uri, now);
  const { fields, links } = presentedRemoteFields(db, actor.raw, domain);
  const emojis = emojiSnapshot(
    actor.emojiTags,
    [actor.displayName, actor.note, ...fields.flatMap((field) => [field.name, field.value])],
    ACCOUNT_EMOJIS_BYTES,
  );
  const flag = (value: boolean | null) => (value === null ? null : value ? 1 : 0);
  const values = [
    actor.uri,
    username,
    domain,
    actor.actorType,
    actor.displayName,
    actor.note,
    actor.url,
    actor.avatarUrl,
    actor.headerUrl,
    flag(actor.locked),
    flag(actor.discoverable),
    flag(actor.indexable),
    protocol?.inboxUrl ?? null,
    protocol?.sharedInboxUrl ?? null,
    actor.raw,
    new Date(now).toISOString(),
    accountSearchText(searched.username, searched.domain, actor.displayName),
    createdAt,
    emojis,
    actor.avatarDescription,
    actor.headerDescription,
  ];
  insertWithFreshId(
    "accounts",
    () => remoteId(actor.published ?? "", now),
    (id) =>
      db.run(
        `INSERT INTO accounts (id, uri, username, domain, actor_type, display_name, note, url, avatar_url, header_url,
					locked, discoverable, indexable, inbox_url, shared_inbox_url, raw, fetched_at, search_text, created_at,
					emojis, avatar_description, header_description, show_featured, show_media, show_media_replies,
					document_revision)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?11, 0), ?, COALESCE(?13, 0), ?, ?, ?, ?, ?, ?, ?, ?, ?,
					COALESCE(?23, 1), COALESCE(?24, 1), COALESCE(?25, 1), ${nextDocumentRevisionSql(null)})
				ON CONFLICT (uri) DO UPDATE SET username = CASE WHEN ?26 THEN accounts.username ELSE excluded.username END,
					document_revision = ${nextDocumentRevisionSql("accounts.document_revision")}, actor_type = excluded.actor_type,
					display_name = excluded.display_name, note = excluded.note, url = excluded.url,
					avatar_url = excluded.avatar_url, header_url = excluded.header_url,
					locked = COALESCE(?11, accounts.locked), discoverable = excluded.discoverable,
					indexable = COALESCE(?13, accounts.indexable),
					inbox_url = CASE WHEN ?27 THEN accounts.inbox_url ELSE excluded.inbox_url END,
					shared_inbox_url = CASE WHEN ?27 THEN accounts.shared_inbox_url ELSE excluded.shared_inbox_url END,
					raw = excluded.raw, fetched_at = excluded.fetched_at,
					search_text = excluded.search_text, domain = CASE WHEN ?26 THEN accounts.domain ELSE excluded.domain END,
					emojis = excluded.emojis, avatar_description = excluded.avatar_description,
					header_description = excluded.header_description, show_featured = COALESCE(?23, accounts.show_featured),
					show_media = COALESCE(?24, accounts.show_media),
					show_media_replies = COALESCE(?25, accounts.show_media_replies),
					suspended_at = CASE WHEN accounts.suspension_source = 'domain' THEN NULL ELSE accounts.suspended_at END,
					suspension_source = CASE WHEN accounts.suspension_source = 'domain' THEN NULL
						ELSE accounts.suspension_source END
				WHERE accounts.domain IS NOT NULL`,
        id,
        ...values,
        flag(actor.showFeatured),
        flag(actor.showMedia),
        flag(actor.showRepliesInMedia),
        keep ? 1 : 0,
        protocol === null ? 1 : 0,
      ),
  );
  const row = remoteAccount(db, actor.uri);
  if (row === undefined) {
    return undefined;
  }
  // ID-4, set or cleared by every store, as process_account_service.rb:293. A target Kopje does not know is pending
  // when the sync may fetch it, as Mastodon fetches it (process_account_service.rb:516-519).
  const named = namedMove(actor.raw, actor.uri);
  const target = moveTarget(db, named, row.id);
  const pending = target === null && fetchableMove(named, origin) !== null;
  db.run(
    "UPDATE accounts SET moved_to_account_id = ?2, move_pending = ?3 WHERE id = ?1 AND domain IS NOT NULL",
    row.id,
    target,
    pending ? 1 : 0,
  );
  armRemoteFieldLinks(db, row.id, remoteLinkBack(actor.uri, actor.url), links, now);
  syncProfileFiles(db, row.id, { avatar: actor.avatarUrl, header: actor.headerUrl }, now);
  noteEmojiSnapshot(db, emojis, domain, now);
  // process_account_service.rb:232.
  if (actor.featurePolicy !== undefined) {
    db.run(
      "UPDATE accounts SET feature_policy = ?2 WHERE id = ?1 AND domain IS NOT NULL",
      row.id,
      actor.featurePolicy === null ? 0 : remoteFeaturePolicy(db, { id: row.id, uri: actor.uri }, actor.featurePolicy),
    );
  }
  if (protocol !== null) {
    db.run("DELETE FROM remote_keys WHERE account_id = ?", row.id);
    for (const key of protocol.keys) {
      if (!sameOrigin(key.id, actor.uri)) {
        continue;
      }
      db.run(
        `INSERT INTO remote_keys (key_id, account_id, pem, fetched_at) VALUES (?, ?, ?, ?)
				ON CONFLICT (key_id) DO UPDATE SET account_id = excluded.account_id, pem = excluded.pem,
					fetched_at = excluded.fetched_at`,
        key.id,
        row.id,
        key.pem,
        now,
      );
    }
  }
  const collections = actorCollections(actor.raw);
  const listed = Object.values(collections).some((url) => url !== null);
  const ownWaiting = (listed || pending) && requestCollectionSync(db, row.id, now);
  return { ...row, syncWaiting: ownWaiting || holderWaiting, frozen: false };
}

function storedRaw(db: Db, uri: string): string | null {
  return (
    db.first<{ raw: string | null }>("SELECT raw FROM accounts WHERE uri = ? AND domain IS NOT NULL", uri)?.raw ?? null
  );
}

function withCollections(raw: string, source: string | null): string {
  const { featuredCollections: _, ...document } = JSON.parse(raw) as Record<string, unknown>;
  const kept = actorCollections(source).featuredCollections;
  return JSON.stringify(kept === null ? document : { ...document, featuredCollections: kept });
}

// The fragment removed, as Mastodon's ActivityPub::TagManager#uri_to_resource (`split('#').first`).
export function moveTarget(db: Db, id: string | null, self: string): string | null {
  if (id === null) {
    return null;
  }
  return (
    db.first<{ id: string }>(
      `SELECT m.id FROM accounts m INDEXED BY ${ACCOUNTS_URI_INDEX}
			WHERE m.uri = substr(?1, 1, instr(?1 || '#', '#') - 1) AND m.id <> ?2 AND NOT ${deletingSql("m")}`,
      id,
      self,
    )?.id ?? null
  );
}

type SubpolicyBits = { unsupported_policy: number; public: number; followers: number; following: number };

// Mastodon's StatusParser#quote_subpolicy (status_parser.rb:179-196) and InteractionPolicyParser#subpolicy
// (interaction_policy_parser.rb:22-40), including its traps: `||` deletes only the first public spelling, and
// Array#delete matches no string with a null. From the first collection Kopje cannot read as Mastodon stores it
// (UNREADABLE), strings left over add nothing, so no one is granted more than Mastodon grants.
export function subpolicyReader(
  db: Db,
  account: { id: string; uri: string },
  bits: SubpolicyBits,
): (entries: readonly (string | null)[]) => { flags: number; itself: boolean } {
  const row = db.first<{ followers: string | null; following: string | null }>(
    `SELECT ${collectionSql("raw", "followers")} AS followers, ${collectionSql("raw", "following")} AS following
		FROM accounts WHERE id = ?`,
    account.id,
  );
  const collections = [
    [collectionRead(row?.followers ?? null), bits.followers],
    [collectionRead(row?.following ?? null), bits.following],
  ] as const;
  return (entries) => {
    const left = new Set(entries);
    const take = (value: string) => left.delete(value);
    let flags = 0;
    if (take("as:Public") || take("Public") || take(PUBLIC_COLLECTION)) {
      flags |= bits.public;
    }
    let readable = true;
    for (const [collection, flag] of collections) {
      if (collection === UNREADABLE) {
        readable = false;
        break;
      }
      if (take(collection)) {
        flags |= flag;
      }
    }
    const itself = take(account.uri);
    if (readable ? left.size > 0 : left.has(null)) {
      flags |= bits.unsupported_policy;
    }
    return { flags, itself };
  };
}

// InteractionPolicyParser#bitmap (interaction_policy_parser.rb:9-40).
function remoteFeaturePolicy(db: Db, account: { id: string; uri: string }, policy: RemoteFeaturePolicyInput): number {
  const read = subpolicyReader(db, account, FEATURE_POLICY_FLAGS);
  const half = (entries: readonly (string | null)[]): number => {
    const { flags, itself } = read(entries);
    return flags === 0 && itself ? FEATURE_POLICY_FLAGS.disabled : flags;
  };
  return ((half(policy.automatic) << 16) | half(policy.manual)) >>> 0;
}

// Mastodon's possibly_stale?, true for an invalidated username (D9). Never for an unavailable account (R38, VIS-30).
export function staleAccount(db: Db, id: string, now: number): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM accounts a
			WHERE a.id = ?1 AND a.domain IS NOT NULL AND ${availableSql("a.id")}
				AND (substr(a.username, 1, 2) = '! ' OR COALESCE(${isoTimeSql("a.fetched_at")} <= ?2, 1))`,
      id,
      new Date(now - ACCOUNT_STALE_MS).toISOString(),
    ) !== undefined
  );
}

// Applied only while the row is still stale, so the first outcome to commit wins, and only while `expected` holds:
// a Move changes the revision but not fetched_at. A stamp leaves remote_keys alone, so key trust (ID-1) is not
// extended. Limitation: a 'gone' that commits after another request's stamp finds the row fresh and is not applied.
export function applyRefresh(
  db: Db,
  author: RemoteRow,
  document: RemoteActorInput | null | "gone",
  origin: string,
  now: number,
  expected: DocumentRevision,
):
  | { kind: "current" | "refreshed" | "stamped"; author: RemoteRow; frozen: boolean; syncWaiting: boolean }
  | { kind: "refused" } {
  const current = { kind: "current", author, frozen: false, syncWaiting: false } as const;
  if (!staleAccount(db, author.id, now)) {
    return current;
  }
  if (document === "gone") {
    return { kind: "refused" };
  }
  if (document === null || document.uri !== author.uri) {
    db.run(
      "UPDATE accounts SET fetched_at = ?2 WHERE id = ?1 AND domain IS NOT NULL",
      author.id,
      new Date(now).toISOString(),
    );
    return { kind: "stamped", author, frozen: false, syncWaiting: false };
  }
  const stored = upsertRemoteActor(db, document, origin, now, expected);
  if (stored === "superseded") {
    return current;
  }
  return stored === undefined
    ? { kind: "refused" }
    : { kind: "refreshed", author: stored, frozen: stored.frozen, syncWaiting: stored.syncWaiting };
}
