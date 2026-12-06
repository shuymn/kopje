import { selectSql } from "../db/columns";
import { ACCOUNTS_ID_INDEX, LOCAL_ACCOUNTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import type { ImportAuthority } from "../platform/store-admin";
import {
  ACCOUNT_EMOJIS_BYTES,
  presentedAttributionDomains,
  presentedDisplayName,
  presentedNote,
  presentedProfileDescription,
} from "../platform/stored-bounds";
import { base64ToBytes, bytesToBase64 } from "../security/key-wrap";
import { type FieldSource, fieldSources } from "./accounts";
import { ACTOR_ROW_COLUMN_MAP, actorPublished, type ActorRow } from "./actor-row";
import { accessAdminRefusal } from "./admin-authority";
import { availableLocalSql, availableSql, followListsShownSql } from "./audience";
import { type EmojiTag, localEmojiTags } from "./custom-emojis";
import { listedFeaturedKey, taggedUrl } from "./featured-tags";
import type { FollowerSigner } from "./follower-signer";
import { ACTIVE_HALFYEAR_DAYS, activeCountSql, activeWindow } from "./instance";
import { instanceDomainOf } from "./instance-domain";
import { readOperation, writeOperation } from "./operation";
import { listedTagName, listedTagNameSql } from "./tag-bounds";

export type LocalActor = {
  username: string;
  actorType: string;
  displayName: string;
  note: string;
  avatarUrl: string | null;
  headerUrl: string | null;
  avatarDescription: string;
  headerDescription: string;
  showFeatured: boolean;
  showMedia: boolean;
  showRepliesInMedia: boolean;
  locked: boolean;
  discoverable: boolean | null;
  indexable: boolean;
  alsoKnownAs: string[];
  fields: FieldSource[];
  attributionDomains: string[];
  suspended: boolean;
  emojis: EmojiTag[];
  pubkey: string;
  createdAt: string;
};

export type StoredKey = { privkey: Uint8Array; salt: Uint8Array; pubkey: string };

// RES-7: by username in any case through accounts_local_username, then the local row's key.
const LOCAL_BY_USERNAME = `FROM accounts a INDEXED BY accounts_local_username
	CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id
	WHERE a.domain IS NULL AND lower(a.username) = lower(?)`;

export { instanceDomainOf };

export const getInstanceDomain = readOperation<void, string | null>((db) => instanceDomainOf(db));

export function localActorOf(db: Db, username: string): LocalActor | null {
  const row = db.first<ActorRow>(`SELECT ${selectSql(ACTOR_ROW_COLUMN_MAP)} ${LOCAL_BY_USERNAME}`, username);
  if (row === undefined) {
    return null;
  }
  return {
    username: row.username,
    actorType: row.actor_type,
    displayName: presentedDisplayName(row.display_name),
    note: presentedNote(row.note),
    avatarUrl: row.avatar_url,
    headerUrl: row.header_url,
    avatarDescription: presentedProfileDescription(row.avatar_description),
    headerDescription: presentedProfileDescription(row.header_description),
    showFeatured: row.show_featured !== 0,
    showMedia: row.show_media !== 0,
    showRepliesInMedia: row.show_media_replies !== 0,
    locked: row.locked === 1,
    discoverable: row.discoverable === null ? null : row.discoverable === 1,
    indexable: row.indexable === 1,
    alsoKnownAs: JSON.parse(row.also_known_as) as string[],
    fields: fieldSources(row.fields),
    attributionDomains: presentedAttributionDomains(row.attribution_domains),
    suspended: row.suspended_at !== null,
    emojis:
      row.suspended_at === null ? localEmojiTags(db, row.emojis, new URL(row.uri).origin, ACCOUNT_EMOJIS_BYTES) : [],
    pubkey: row.pubkey,
    createdAt: actorPublished(row.created_at),
  };
}

export const getLocalActor = readOperation<{ username: string }, LocalActor | null>((db, { username }) =>
  localActorOf(db, username),
);

type KeyRow = { username: string; privkey: ArrayBuffer; privkey_salt: ArrayBuffer; pubkey: string };

function storedKey(row: Omit<KeyRow, "username">): StoredKey {
  return { privkey: new Uint8Array(row.privkey), salt: new Uint8Array(row.privkey_salt), pubkey: row.pubkey };
}

// DATA-1: unwrapped in the Worker, per call.
export function accountKey(db: Db, accountId: string): StoredKey | null {
  const row = db.first<Omit<KeyRow, "username">>(
    "SELECT privkey, privkey_salt, pubkey FROM local_accounts WHERE account_id = ?",
    accountId,
  );
  return row === undefined ? null : storedKey(row);
}

export const getLocalKey = readOperation<{ username: string }, StoredKey | null>((db, { username }) => {
  const row = db.first<KeyRow>(`SELECT a.username, l.privkey, l.privkey_salt, l.pubkey ${LOCAL_BY_USERNAME}`, username);
  return row === undefined ? null : storedKey(row);
});

// Mastodon's on_behalf_of. An account suspended or being deleted never signs. RES-7.
function signingKeyOf(db: Db, username: string): FetchSigner | null {
  const row = db.first<KeyRow>(
    `SELECT a.username, l.privkey, l.privkey_salt, l.pubkey FROM accounts a INDEXED BY accounts_local_username
		CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id
		WHERE a.domain IS NULL AND lower(a.username) = lower(?1) AND a.username = ?1 AND ${availableLocalSql("l")}`,
    username,
  );
  return row === undefined ? null : { username: row.username, key: storedKey(row) };
}

function followerKeyOf(db: Db, { follower, of }: FollowerSigner): FetchSigner | null {
  const row = db.first<KeyRow>(
    `SELECT a.username, l.privkey, l.privkey_salt, l.pubkey FROM local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX}
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = l.account_id
		WHERE l.account_id = ?1 AND ${availableLocalSql("l")} AND ${availableSql("?2")}
			AND EXISTS (SELECT 1 FROM follows f WHERE f.account_id = ?1 AND f.target_account_id = ?2 AND f.state = 'accepted')`,
    follower,
    of,
  );
  return row === undefined ? null : { username: row.username, key: storedKey(row) };
}

// DATA-7, wrapped (DATA-1). The instance actor's key is null until its first use creates it (federation.ts
// instanceActorKey).
export type FetchSigner = { username: string; key: StoredKey } | { username: null; key: EncodedKey | null };

// DATA-7
export function fetchSignerOf(db: Db, by: string | FollowerSigner | null): FetchSigner {
  const local = by === null ? null : typeof by === "string" ? signingKeyOf(db, by) : followerKeyOf(db, by);
  return local ?? { username: null, key: readInstanceKey(db) };
}

export const getFetchSigner = readOperation<{ by: string | FollowerSigner | null }, FetchSigner>((db, { by }) =>
  fetchSignerOf(db, by),
);

const INSTANCE_ACTOR_KEY = "instance_actor_key";

export type EncodedKey = { privkey: string; salt: string; pubkey: string };

export function readInstanceKey(db: Db): EncodedKey | null {
  const row = db.first<{ value: string }>("SELECT value FROM instance_settings WHERE name = ?", INSTANCE_ACTOR_KEY);
  return row === undefined ? null : (JSON.parse(row.value) as EncodedKey);
}

export const getInstanceActorKey = readOperation<void, EncodedKey | null>((db) => readInstanceKey(db));

export const ensureInstanceActorKey = writeOperation<EncodedKey, EncodedKey>((db, key) => {
  db.run(
    "INSERT OR IGNORE INTO instance_settings (name, value) VALUES (?, ?)",
    INSTANCE_ACTOR_KEY,
    JSON.stringify(key),
  );
  return readInstanceKey(db) ?? key;
});

// Operator-sized, a threat-model deployment assumption.
export const listLocalKeys = readOperation<void, { owner: string | null; key: StoredKey }[]>((db) => {
  const users = db
    .all<KeyRow>(
      `SELECT a.username, l.privkey, l.privkey_salt, l.pubkey
			FROM local_accounts l CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = l.account_id
			ORDER BY a.username`,
    )
    .map((row) => ({ owner: row.username, key: storedKey(row) }));
  const instance = readInstanceKey(db);
  return instance === null ? users : [...users, { owner: null, key: decodeKey(instance) }];
});

export function decodeKey(key: EncodedKey): StoredKey {
  return { privkey: base64ToBytes(key.privkey), salt: base64ToBytes(key.salt), pubkey: key.pubkey };
}

// ---- The KEK rewrap (app/key-rewrap.ts): the cryptography runs in the Worker.

// Each key costs a few PBKDF2 derivations and RSA signatures: a page stays within a request's CPU time.
export const KEY_PAGE = 10;

export type RewrapKey = { account: string | null; owner: string | null; key: StoredKey };

export type RewrapKeyPage = { keys: RewrapKey[]; next: string | null; done: boolean };

export const listRewrapKeys = readOperation<{ after: string | null }, RewrapKeyPage>((db, { after }) => {
  const users = db
    .all<KeyRow & { account_id: string }>(
      `SELECT l.account_id, a.username, l.privkey, l.privkey_salt, l.pubkey
			FROM local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX}
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = l.account_id
			WHERE l.account_id > ? ORDER BY l.account_id LIMIT ?`,
      after ?? "",
      KEY_PAGE,
    )
    .map((row) => ({ account: row.account_id, owner: row.username, key: storedKey(row) }));
  const next = users.at(-1)?.account ?? after;
  if (users.length === KEY_PAGE) {
    return { keys: users, next, done: false };
  }
  const instance = readInstanceKey(db);
  return {
    keys: instance === null ? users : [...users, { account: null, owner: null, key: decodeKey(instance) }],
    next,
    done: true,
  };
});

export type RewrapWrite = { status: "written" } | { status: "changed" } | { status: "denied"; reason: string };

// Anything written meanwhile is never overwritten. An Access admin only, checked again here.
export const rewrapLocalKey = writeOperation<
  {
    authority: ImportAuthority;
    account: string | null;
    read: StoredKey;
    wrapped: { privkey: Uint8Array; salt: Uint8Array };
  },
  RewrapWrite
>((db, { authority, account, read, wrapped }) => {
  const refused = accessAdminRefusal(db, authority, "only an Access admin rewraps keys");
  if (refused !== null) {
    return { status: "denied", reason: refused };
  }
  if (account !== null) {
    const written = db.run(
      `UPDATE local_accounts SET privkey = ?, privkey_salt = ?
			WHERE account_id = ? AND privkey = ? AND privkey_salt = ? AND pubkey = ?`,
      wrapped.privkey.slice().buffer,
      wrapped.salt.slice().buffer,
      account,
      read.privkey.slice().buffer,
      read.salt.slice().buffer,
      read.pubkey,
    );
    return written === 1 ? { status: "written" } : { status: "changed" };
  }
  const stored = readInstanceKey(db);
  if (
    stored === null ||
    stored.privkey !== bytesToBase64(read.privkey) ||
    stored.salt !== bytesToBase64(read.salt) ||
    stored.pubkey !== read.pubkey
  ) {
    return { status: "changed" };
  }
  const key: EncodedKey = {
    privkey: bytesToBase64(wrapped.privkey),
    salt: bytesToBase64(wrapped.salt),
    pubkey: stored.pubkey,
  };
  db.run("UPDATE instance_settings SET value = ? WHERE name = ?", JSON.stringify(key), INSTANCE_ACTOR_KEY);
  return { status: "written" };
});

export type CollectionKind = "followers" | "following";

export type CollectionPage = {
  total: number;
  items: { uri: string; inbox: string | null }[];
  hasNext: boolean;
  hidden: boolean;
};

const COLLECTION_PAGE_SIZE = 40;

// Mastodon's FollowerAccountsController and FollowingAccountsController show totalItems only for a hidden network.
export const getCollection = readOperation<
  { username: string; kind: CollectionKind; page: number | null },
  CollectionPage | null
>((db, { username, kind, page }) => {
  const owner = db.first<{ id: string; shown: number }>(
    `SELECT a.id, ${followListsShownSql("a.id", "NULL")} AS shown ${LOCAL_BY_USERNAME} AND ${availableLocalSql("l")}`,
    username,
  );
  if (owner === undefined) {
    return null;
  }
  // RES-7: each direction walks its own index (follows_target, follows_following), then the account by its key.
  const [self, other, index] =
    kind === "followers"
      ? ["target_account_id", "account_id", "follows_target"]
      : ["account_id", "target_account_id", "follows_following"];
  const total =
    db.first<{ n: number }>(`SELECT count(*) AS n FROM follows WHERE ${self} = ? AND state = 'accepted'`, owner.id)
      ?.n ?? 0;
  const hidden = owner.shown === 0;
  if (page === null || hidden) {
    return { total, items: [], hasNext: false, hidden };
  }
  const items = db.all<{ uri: string; inbox: string | null }>(
    `SELECT a.uri, a.inbox_url AS inbox FROM follows f INDEXED BY ${index}
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = f.${other}
		WHERE f.${self} = ? AND f.state = 'accepted' ORDER BY f.id DESC LIMIT ? OFFSET ?`,
    owner.id,
    COLLECTION_PAGE_SIZE + 1,
    (page - 1) * COLLECTION_PAGE_SIZE,
  );
  return {
    total,
    items: items.slice(0, COLLECTION_PAGE_SIZE),
    hasNext: items.length > COLLECTION_PAGE_SIZE,
    hidden,
  };
});

// Mastodon's ActivityPub::CollectionsController `tags`.
export const featuredTagsOfActor = readOperation<
  { username: string; origin: string },
  { name: string; href: string }[] | null
>((db, { username, origin }) => {
  const owner = db.first<{ id: string; username: string }>(
    `SELECT a.id, a.username ${LOCAL_BY_USERNAME} AND ${availableLocalSql("l")}`,
    username,
  );
  if (owner === undefined) {
    return null;
  }
  return db
    .all<{ name: string | null; display_name: string | null }>(
      `SELECT ${listedTagNameSql("name")} AS name, ${listedTagNameSql("display_name")} AS display_name
			FROM featured_tags WHERE account_id = ? ORDER BY id`,
      owner.id,
    )
    .flatMap((row) => {
      const name = listedFeaturedKey(row.name);
      const display = listedTagName(row.display_name);
      return name === null || display === null
        ? []
        : [{ name: display, href: taggedUrl(origin, owner.username, name) }];
    });
});

export type NodeInfoUsage = { users: number; activeMonth: number; activeHalfyear: number; localPosts: number };

type NodeInfoAccounts = Omit<NodeInfoUsage, "localPosts">;

// Operator-sized, a threat-model deployment assumption.
export function nodeInfoAccountsOf(db: Db, now: number): NodeInfoAccounts {
  const [monthStart, today] = activeWindow(now);
  const [halfyearStart] = activeWindow(now, ACTIVE_HALFYEAR_DAYS);
  const accounts = db.first<{ users: number; month: number; halfyear: number }>(
    `SELECT COUNT(*) AS users, ${activeCountSql("?1", "?3")} AS month, ${activeCountSql("?2", "?3")} AS halfyear
			FROM local_accounts l WHERE ${availableLocalSql("l")}`,
    monthStart,
    halfyearStart,
    today,
  );
  return {
    users: accounts?.users ?? 0,
    activeMonth: accounts?.month ?? 0,
    activeHalfyear: accounts?.halfyear ?? 0,
  };
}

// RES-7
export function nodeInfoUsageOf(db: Db, now: number): NodeInfoUsage {
  return {
    ...nodeInfoAccountsOf(db, now),
    localPosts:
      db.first<{ n: number }>(
        `SELECT count(*) AS n
				FROM local_accounts l
				CROSS JOIN statuses s INDEXED BY statuses_account_originals ON s.account_id = l.account_id
				WHERE s.reblog_of_id IS NULL`,
      )?.n ?? 0,
  };
}

export const getNodeInfoUsage = readOperation<{ now: number }, NodeInfoUsage>((db, { now }) =>
  nodeInfoUsageOf(db, now),
);
