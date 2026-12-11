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
  cutCodePoints,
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

export type DomainOf = () => ConfiguredDomain;

// Only configuredDomain makes the domain, so no request's origin can reach a decision.
export function domainReader(db: Db): DomainOf {
  let domain: ConfiguredDomain | undefined;
  return () => (domain ??= configuredDomain(db));
}

// HTML-3: the writer's own test (validRemoteCollection), judged on the owner's actor id as actorUriSql reads it, and
// off the instance's domain.
function remoteId(row: CollectionOwner & Pick<CollectionRow, "uri">, domainOf: DomainOf): string | null {
  return row.uri !== null &&
    validRemoteCollection(row.uri, row.owner_uri) &&
    !onConfiguredDomain(new URL(row.uri), domainOf())
    ? row.uri
    : null;
}

function taggable(row: TaggedCollection, domainOf: DomainOf): boolean {
  if (!wellFormed(row)) {
    return false;
  }
  if (row.local === 1) {
    const id = localCollectionUri(row.owner_uri, row.id);
    return row.owner_local === 1 && id !== null && routedPath(id);
  }
  return withinRemoteText(row) && remoteId(row, domainOf) !== null;
}

export type TaggableRead = {
  from: string;
  where: string;
  params: readonly SqlStorageValue[];
  domainOf?: DomainOf;
};

// One decision for every surface (the writer, the REST presenter and the Note), so a collection takes a slot only when
// every surface would show it to some viewer.
export function taggableCollections(db: Db, read: TaggableRead): TaggedCollection[] {
  const { from, where, params } = read;
  const domainOf = read.domainOf ?? domainReader(db);
  return db
    .all<TaggedCollection>(
      `SELECT ${selectSql(TAGGED_COLLECTION_COLUMNS)} FROM ${from} WHERE ${collectionFoundSql("c")} AND ${where}`,
      ...params,
    )
    .filter((row) => taggable(row, domainOf));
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

// RES-3: six escaped-JSON bytes a code point (\u0001), and the quotes.
function textJsonBound(codePoints: number): number {
  return 6 * codePoints + 2;
}

function textJsonBytes(text: string): number {
  return ENCODER.encode(JSON.stringify(text)).length;
}

// RES-3: a restored name decodes a U+FFFD a malformed byte.
function presentedCollectionName(stored: string, bound: number): string {
  return textJsonBytes(stored) <= textJsonBound(bound) ? stored : cutCodePoints(stored, bound);
}

// Sanitized HTML, which a cut could leave with an open tag.
function presentedCollectionDescription(stored: string | null, bound: number): string | null {
  return stored === null || textJsonBytes(stored) <= textJsonBound(bound) ? stored : null;
}

// HTML-3
function presentedLinks(row: CollectionRow, domainOf: DomainOf): { uri: string; url: string } {
  const uri = remoteId(row, domainOf) ?? "";
  return { uri, url: storableUrl(row.url, COLLECTION_URL_BYTES) ? row.url : uri };
}

// Mastodon's url helpers take the request's host.
export function presentCollection(
  row: CollectionRow,
  items: readonly ItemRow[],
  origin: string,
  domainOf: DomainOf,
): Collection {
  const presented = items.map(presentItem);
  const local = row.local === 1;
  const { uri, url } = local
    ? { uri: localCollectionUri(row.owner_uri, row.id) ?? "", url: collectionUrl(origin, row.id) }
    : presentedLinks(row, domainOf);
  return {
    id: row.id,
    uri,
    name: local ? row.name : presentedCollectionName(row.name, COLLECTION_NAME_LENGTH.remote),
    description: local
      ? row.description
      : presentedCollectionDescription(row.description, COLLECTION_DESCRIPTION_LENGTH.remote),
    language: row.language,
    account_id: row.account_id,
    local,
    sensitive: row.sensitive === 1,
    discoverable: row.discoverable === 1,
    url,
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
  const domainOf = domainReader(db);
  const shown = taggableCollections(db, {
    from: `json_each(?1) w CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = w.value
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id`,
    where: collectionViewerSql("c", "?2"),
    params: [JSON.stringify([...new Set(references.map((reference) => reference.collection_id))]), viewer],
    domainOf,
  });
  const items = shownItems(
    db,
    shown.map((row) => row.id),
    viewer,
  );
  const presented = new Map(
    shown.map((row) => [row.id, presentCollection(row, items.get(row.id) ?? [], origin, domainOf)]),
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

export function presentCollections(
  db: Db,
  rows: readonly CollectionRow[],
  viewer: string | null,
  origin: string,
  domainOf: DomainOf = domainReader(db),
) {
  const items = shownItems(
    db,
    rows.map((row) => row.id),
    viewer,
  );
  return rows.map((row) => presentCollection(row, items.get(row.id) ?? [], origin, domainOf));
}

// Notification#target_collection; R45.
export function notifiedCollection(
  db: Db,
  id: string,
  recipient: string,
  origin: string,
  domainOf: DomainOf,
): Collection | undefined {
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
  return row === undefined ? undefined : presentCollections(db, [row], recipient, origin, domainOf)[0];
}
