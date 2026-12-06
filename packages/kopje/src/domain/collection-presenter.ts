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

// The Collection entity (REST::CollectionSerializer and CollectionItemSerializer, Mastodon 4.7.5), apart from
// collections.ts, so the notification presenters can present a collection without a cycle.

const STATE_NAMES = ["pending", "accepted", "rejected", "revoked"] as const;

const ENCODER = new TextEncoder();

export function storableUrl(value: string | null, bytes: number): value is string {
  return (
    value !== null && /^https:\/\/[!-~]+$/.test(value) && ENCODER.encode(value).length <= bytes && URL.canParse(value)
  );
}

// ProcessFeaturedCollectionService's non_matching_uri_hosts?.
export function validRemoteCollection(uri: string | null, ownerUri: string | null): boolean {
  return storableUrl(uri, COLLECTION_URI_BYTES) && sameOrigin(uri, ownerUri);
}

export function collectionOwnerSql(a: string): string {
  return `${actorUriSql(`${a}.uri`)} AS owner_uri`;
}

export type CollectionOwner = { owner_uri: string | null };

// ActivityPub::TagManager#uri_for, built here alone (test-node/tagged-collection-reads). Never compared with a host:
// it resolves exactly when its owner's actor id does.
export function localCollectionUri(ownerUri: string | null, id: string): string | null {
  return ownerUri === null || !withinIdentityBound(ownerUri, ACTOR_URI_LIMIT) || !URL.canParse(ownerUri)
    ? null
    : `${ownerUri}/collections/${id}`;
}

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

// TextDecoder gives one U+FFFD per malformed sequence and one per stored EF BF BD, so more U+FFFD than stored means the
// text is malformed.
function wellFormed(row: TaggedCollection): boolean {
  return replacements(row.name) + replacements(row.description) + replacements(row.tag) === row.text_replacements;
}

// The CHECK counts a lead byte and its continuation bytes as one character, yet decoding reads a U+FFFD per byte.
function withinRemoteText(row: { name: string; description: string | null }): boolean {
  return (
    [...row.name].length <= COLLECTION_NAME_LENGTH.remote &&
    (row.description === null || [...row.description].length <= COLLECTION_DESCRIPTION_LENGTH.remote)
  );
}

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

// Only configuredDomain makes the domain, so no request's origin can reach the decision.
export type TaggableRead = {
  from: string;
  where: string;
  params: readonly SqlStorageValue[];
  domain?: ConfiguredDomain;
};

// One decision for every surface (the writer, the REST presenter and the Note), so a collection takes a slot only when
// every surface would show it to some viewer.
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

export type CollectionItem = { id: string; state: CollectionItemStateName; created_at: string; account_id?: string };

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

// Collection#to_param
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

// Mastodon's url helpers take the request's host.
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

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// R45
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

// R45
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

// Notification#target_collection; R45.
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
