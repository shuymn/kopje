import { type ColumnMap, fixedColumns, selectSql } from "../db/columns";
import { ACCOUNTS_ID_INDEX, COLLECTION_ITEMS_ID_INDEX, COLLECTIONS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { collectionDocumentAddress } from "../platform/collection-address";
import { sameOrigin } from "../platform/http-url";
import { ACTOR_URI_LIMIT, withinIdentityBound } from "../platform/identity-bounds";
import {
  COLLECTION_DESCRIPTION_LENGTH,
  COLLECTION_NAME_LENGTH,
  COLLECTION_URI_BYTES,
  COLLECTION_URL_BYTES,
} from "../platform/stored-bounds";
import { collectionFoundSql, collectionItemShownSql, collectionShownSql, collectionViewerSql } from "./audience";
import { type ConfiguredDomain, configuredDomain, onConfiguredDomain } from "./instance-domain";
import { actorUriSql } from "./profile-bounds";
import { withinTagNameBound } from "./tag-bounds";
import { normalizeTag } from "./tag-name";

// The Collection entity (REST::CollectionSerializer and CollectionItemSerializer, Mastodon 4.7.5) and its reads, apart
// from collections.ts, so the notification presenters can present a collection without a cycle.

const STATE_NAMES = ["pending", "accepted", "rejected", "revoked"] as const;

const ENCODER = new TextEncoder();

// As stored-bounds.ts httpsUrlWhen stores it: an https URL of printable ASCII within `bytes`.
export function storableUrl(value: string | null, bytes: number): value is string {
  return (
    value !== null && /^https:\/\/[!-~]+$/.test(value) && ENCODER.encode(value).length <= bytes && URL.canParse(value)
  );
}

// Within the stored bound and on the owner's origin (ProcessFeaturedCollectionService's non_matching_uri_hosts?). Every
// reader that resolves or shows a stored remote collection by its uri judges it alike, so a restored row no writer
// would store is neither referenced nor shown.
export function validRemoteCollection(uri: string | null, ownerUri: string | null): boolean {
  return storableUrl(uri, COLLECTION_URI_BYTES) && sameOrigin(uri, ownerUri);
}

// As every read naming a local collection's id takes it: its stored actor id as actorUriSql reads it ('' past
// ACTOR_URI_LIMIT), under alias `a`.
export function collectionOwnerSql(a: string): string {
  return `${actorUriSql(`${a}.uri`)} AS owner_uri`;
}

export type CollectionOwner = { owner_uri: string | null };

// ActivityPub::TagManager#uri_for: built here alone, in TypeScript (no SQL builds it), for every surface that emits or
// compares it (test-node/tagged-collection-reads holds that no other code spells the path). Never compared with the
// request's host or the configured one: it resolves exactly when its owner's actor id does, so an account whose actor
// id was kept from an earlier domain or restored under another name has collections exactly as reachable as itself.
// null only where the account presenter shows no actor id either: none, past ACTOR_URI_LIMIT as actorUriSql reads it or
// as JSON (withinIdentityBound; LOCAL_COLLECTION_JSON_MAX), or not a URL.
export function localCollectionUri(ownerUri: string | null, id: string): string | null {
  return ownerUri === null || !withinIdentityBound(ownerUri, ACTOR_URI_LIMIT) || !URL.canParse(ownerUri)
    ? null
    : `${ownerUri}/collections/${id}`;
}

// On any host: its FeaturedCollection's address (platform/collection-address.ts, the route's own parser), with no
// extension, query or fragment.
function routedPath(id: string): boolean {
  if (!URL.canParse(id)) {
    return false;
  }
  const url = new URL(id);
  const address = collectionDocumentAddress(url);
  return url.search === "" && url.hash === "" && address !== null && address.extension === undefined;
}

export type TaggedCollection = CollectionRow & { text_replacements: number; owner_local: number };

function replacements(text: string | null): number {
  return text === null ? 0 : text.split("\uFFFD").length - 1;
}

// Decoding gives one U+FFFD per malformed sequence and decodes each stored EF BF BD to one U+FFFD (EF starts a
// sequence, so no malformed one takes it in), so a text read with more U+FFFD than it stores (text_replacements) is
// malformed: no JSON carries a value decoding replaced.
function wellFormed(row: TaggedCollection): boolean {
  return replacements(row.name) + replacements(row.description) + replacements(row.tag) === row.text_replacements;
}

// Within the code points its writer stores (COLLECTION_NAME_LENGTH and COLLECTION_DESCRIPTION_LENGTH's remote bounds),
// which COLLECTION_JSON_MAX charges at six JSON bytes each. A restored row's malformed UTF-8 passes the CHECK, which
// counts a lead byte and its continuation bytes as one character, yet reads as a U+FFFD per byte: twice its charge.
function withinRemoteText(row: { name: string; description: string | null }): boolean {
  return (
    [...row.name].length <= COLLECTION_NAME_LENGTH.remote &&
    (row.description === null || [...row.description].length <= COLLECTION_DESCRIPTION_LENGTH.remote)
  );
}

// Text well-formed; a local one owned by a local account on a routed path; a remote one valid, its text within its
// writer's bounds and its id not on the instance's domain (`domain` read only for a remote row), where only a local
// collection is.
function taggable(row: TaggedCollection, domain: () => ConfiguredDomain): boolean {
  if (!wellFormed(row)) {
    return false;
  }
  if (row.local === 1) {
    const id = localCollectionUri(row.owner_uri, row.id);
    return row.owner_local === 1 && id !== null && routedPath(id);
  }
  if (!validRemoteCollection(row.uri, row.owner_uri) || !withinRemoteText(row)) {
    return false;
  }
  return !onConfiguredDomain(new URL(row.uri!), domain());
}

// `from` joins `collections c` and its owner `accounts a`; `domain` the instance's when the caller already read it.
// Only configuredDomain makes the domain, so no request's origin can reach the decision.
export type TaggableRead = {
  from: string;
  where: string;
  params: readonly SqlStorageValue[];
  domain?: ConfiguredDomain;
};

// Owner available (collectionFoundSql) and taggable, whatever the viewer. The writer (collections.ts), the REST
// presenter (taggedCollectionsOf, adding R45's viewer-dependent part) and the Note (activities.ts statusFacts) all read
// through it, leaving out a row restored, written before a rule was, or whose owner became unavailable since: one
// decision, so a collection takes a slot only when every surface would show it to some viewer. R's term charges
// TAGGED_COLLECTION_COLUMNS and the domain read (once at most, only for a remote row; status-rows.ts).
export function taggableCollections(db: Db, read: TaggableRead): TaggedCollection[] {
  const { from, where, params } = read;
  let instance = read.domain;
  const instanceOf = () => (instance ??= configuredDomain(db));
  return db
    .all<TaggedCollection>(
      `SELECT ${selectSql(TAGGED_COLLECTION_COLUMNS)} FROM ${from} WHERE ${collectionFoundSql("c")} AND ${where}`,
      ...params,
    )
    .filter((row) => taggable(row, instanceOf));
}

type CollectionItemStateName = (typeof STATE_NAMES)[number];

type ShallowTag = { name: string; url: string };

// account_id only while pending or accepted.
export type CollectionItem = { id: string; state: CollectionItemStateName; created_at: string; account_id?: string };

// Keys in its order.
export type Collection = {
  id: string;
  uri: string;
  name: string;
  description: string | null;
  language: string | null;
  account_id: string;
  local: boolean;
  sensitive: boolean;
  discoverable: boolean;
  url: string;
  item_count: number;
  created_at: string;
  updated_at: string;
  tag: ShallowTag | null;
  items: CollectionItem[];
};

export type CollectionRow = CollectionOwner & {
  id: string;
  account_id: string;
  local: number;
  name: string;
  description: string | null;
  language: string | null;
  sensitive: number;
  discoverable: number;
  tag: string | null;
  uri: string | null;
  url: string | null;
  created_at: string;
  updated_at: string;
};

export const COLLECTION_COLUMNS = `c.id, c.account_id, ${collectionOwnerSql("a")}, c.local, c.name, c.description,
	c.language, c.sensitive, c.discoverable, c.tag, c.uri, c.url, c.created_at, c.updated_at`;

type ItemRow = {
  collection_id: string;
  id: string;
  state: number;
  position: number;
  account_id: string | null;
  created_at: string;
};

// Each within its CHECK (migration 0103_collections).
export const ITEM_COLUMNS = fixedColumns(
  {
    collection_id: "i.collection_id",
    id: "i.id",
    state: "i.state",
    position: "i.position",
    account_id: "i.account_id",
    created_at: "i.created_at",
  },
  { collection_id: 18, id: 18, state: 0, position: 0, account_id: 18, created_at: 24 },
);

export const TAG_REFERENCE_COLUMNS = fixedColumns(
  { status_id: "r.status_id", collection_id: "r.collection_id" },
  { status_id: 18, collection_id: 18 },
);

// replace() compares bytes and returns text, whose length counts characters, so both lengths are of bytes.
function storedReplacementsSql(column: string): string {
  const bytes = (text: string) => `length(CAST(${text} AS BLOB))`;
  return `coalesce((${bytes(column)} - ${bytes(`replace(CAST(${column} AS BLOB), X'EFBFBD', X'')`)}) / 3, 0)`;
}

// Every text column within a bound of stored bytes before it reaches JavaScript, each within its CHECK, imports
// included. The owner's actor id judges a remote id (validRemoteCollection: '' past ACTOR_URI_LIMIT is invalid) and
// builds a local one; the U+FFFD counts feed wellFormed. R's term charges these columns, and every read of them is
// taggableCollections'.
export const TAGGED_COLLECTION_COLUMNS: ColumnMap = {
  id: "c.id",
  account_id: "c.account_id",
  owner_local: "a.domain IS NULL",
  text_replacements: ["c.name", "c.description", "c.tag"].map(storedReplacementsSql).join(" + "),
  local: "c.local",
  name: "c.name",
  description: "c.description",
  language: "c.language",
  sensitive: "c.sensitive",
  discoverable: "c.discoverable",
  tag: "c.tag",
  uri: "c.uri",
  url: "c.url",
  created_at: "c.created_at",
  updated_at: "c.updated_at",
  owner_uri: actorUriSql("a.uri"),
};

// Collection#to_param's page (web-pages/collection.ts).
export function collectionUrl(origin: string, id: string): string {
  return `${origin}/collections/${id}`;
}

function stateName(state: number): CollectionItemStateName {
  const name = STATE_NAMES[state];
  if (name === undefined) {
    throw new Error("a collection item's state is past its stored bound");
  }
  return name;
}

export function presentItem(row: Omit<ItemRow, "position">): CollectionItem {
  const state = stateName(row.state);
  return {
    id: row.id,
    state,
    created_at: row.created_at,
    ...((state === "pending" || state === "accepted") && row.account_id !== null ? { account_id: row.account_id } : {}),
  };
}

// Tag#name and its page; none when the stored name normalizes to no hashtag.
function shallowTag(tag: string | null, origin: string): ShallowTag | null {
  if (tag === null) {
    return null;
  }
  const name = normalizeTag(tag);
  return name === "" || !withinTagNameBound(name) ? null : { name, url: `${origin}/tags/${encodeURIComponent(name)}` };
}

export function collectionUri(row: CollectionOwner & Pick<CollectionRow, "id" | "local" | "uri">): string | null {
  return row.local === 1 ? localCollectionUri(row.owner_uri, row.id) : (row.uri ?? "");
}

// uri '' where collectionUri gives none; `origin` the request's, for its url and its tag's, as Mastodon's url helpers
// take the request's host.
export function presentCollection(row: CollectionRow, items: readonly ItemRow[], origin: string): Collection {
  const uri = collectionUri(row) ?? "";
  const presented = items.map(presentItem);
  const local = row.local === 1;
  return {
    id: row.id,
    uri,
    name: row.name,
    description: row.description,
    language: row.language,
    account_id: row.account_id,
    local,
    sensitive: row.sensitive === 1,
    discoverable: row.discoverable === 1,
    url: local ? collectionUrl(origin, row.id) : (row.url ?? row.uri ?? ""),
    item_count: presented.length,
    created_at: row.created_at,
    updated_at: row.updated_at,
    tag: shallowTag(row.tag, origin),
    items: presented,
  };
}

// 18-digit ids: text order is numeric order.
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// R45. At most MAX_STORED_ITEMS rows per collection through collection_items_order, ordered here, so no query sorts the
// payload of several collections.
export function shownItems(db: Db, collections: readonly string[], viewer: string | null): Map<string, ItemRow[]> {
  const byCollection = new Map<string, ItemRow[]>(collections.map((id) => [id, []]));
  if (collections.length === 0) {
    return byCollection;
  }
  const rows = db.all<ItemRow>(
    `SELECT ${selectSql(ITEM_COLUMNS.columns)}
		FROM json_each(?1) w CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = w.value
			CROSS JOIN collection_items i INDEXED BY collection_items_order ON i.collection_id = c.id
		WHERE ${collectionItemShownSql("i", "c", "?2")}`,
    JSON.stringify(collections),
    viewer,
  );
  for (const row of rows.toSorted((a, b) => a.position - b.position || compareIds(a.id, b.id))) {
    byCollection.get(row.collection_id)?.push(row);
  }
  return byCollection;
}

// R45, by status, in collection-id order: the references by the primary key's prefix (at most MAX_TAGGED_COLLECTIONS a
// status), each collection once by key, then shownItems once, so a collection several statuses tag is read once. Shown
// only while taggable, a remote one's url only when storableUrl, so a restored row shows nothing a writer would not
// have admitted and each stays within COLLECTION_JSON_MAX.
export function taggedCollectionsOf(
  db: Db,
  statuses: readonly string[],
  viewer: string | null,
  origin: string,
): Map<string, Collection[]> {
  const tagged = new Map<string, Collection[]>();
  const references =
    statuses.length === 0
      ? []
      : db.all<{ status_id: string; collection_id: string }>(
          `SELECT ${selectSql(TAG_REFERENCE_COLUMNS.columns)} FROM (SELECT DISTINCT value FROM json_each(?1)) j
					CROSS JOIN status_collections r ON r.status_id = j.value`,
          JSON.stringify(statuses),
        );
  if (references.length === 0) {
    return tagged;
  }
  const shown = taggableCollections(db, {
    from: `json_each(?1) w CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = w.value
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id`,
    where: collectionViewerSql("c", "?2"),
    params: [JSON.stringify([...new Set(references.map((reference) => reference.collection_id))]), viewer],
  });
  const items = shownItems(
    db,
    shown.map((row) => row.id),
    viewer,
  );
  const presented = new Map(
    shown.map((row) => {
      const url = row.local === 1 || storableUrl(row.url, COLLECTION_URL_BYTES) ? row.url : null;
      return [row.id, presentCollection({ ...row, url }, items.get(row.id) ?? [], origin)];
    }),
  );
  for (const { status_id, collection_id } of references.toSorted((a, b) =>
    compareIds(a.collection_id, b.collection_id),
  )) {
    const collection = presented.get(collection_id);
    if (collection !== undefined) {
      tagged.set(status_id, [...(tagged.get(status_id) ?? []), collection]);
    }
  }
  return tagged;
}

export function presentCollections(db: Db, rows: readonly CollectionRow[], viewer: string | null, origin: string) {
  const items = shownItems(
    db,
    rows.map((row) => row.id),
    viewer,
  );
  return rows.map((row) => presentCollection(row, items.get(row.id) ?? [], origin));
}

// Notification#target_collection as R45 shows it to the recipient; undefined when gone or not shown. Key reads, then
// shownItems.
export function notifiedCollection(db: Db, id: string, recipient: string, origin: string): Collection | undefined {
  const row = db.first<CollectionRow>(
    `SELECT ${COLLECTION_COLUMNS} FROM collections c INDEXED BY ${COLLECTIONS_ID_INDEX}
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id
		WHERE c.id = (SELECT coalesce(n.collection_id, (SELECT ni.collection_id FROM collection_items ni
				INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} WHERE ni.id = n.collection_item_id))
			FROM notifications n WHERE n.id = CAST(?1 AS INTEGER) AND n.account_id = ?2)
			AND ${collectionShownSql("c", "?2")}`,
    id,
    recipient,
  );
  return row === undefined ? undefined : presentCollections(db, [row], recipient, origin)[0];
}
