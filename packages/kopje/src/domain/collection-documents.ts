import { ACCOUNTS_ID_INDEX, COLLECTION_ITEMS_ID_INDEX, COLLECTIONS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { MAX_STORED_COLLECTIONS } from "../platform/stored-bounds";
import { FEATURED_COLLECTIONS_TERMS, followersUri, recordOutbound } from "./activities";
import {
  availableSql,
  blockedSql,
  collectionItemShownSql,
  collectionShownSql,
  collectionViewerSql,
  PUBLIC_COLLECTION,
} from "./audience";
import { type CollectionOwner, collectionOwnerSql, collectionUrl, localCollectionUri } from "./collection-presenter";
import { beginFollowerStaging, type DeliveryEnvelope } from "./deliveries";
import { allocateLocalId } from "./ids";
import { configuredDomain, onConfiguredDomain } from "./instance-domain";
import { withinTagNameBound } from "./tag-bounds";
import { normalizeTag } from "./tag-name";

// FEP-7aa9's documents of local collections, as Mastodon 4.7.5 serializes them (D17, D18). Member lists and counts
// are R45's federation projection, so a member R1 hides is in none. The fetcher is whoever's stored key the signature's
// keyId names, unverified: naming a key only narrows the answer, and a forged keyId refuses only its own sender
// (VIS-33).

const AS_CONTEXT = "https://www.w3.org/ns/activitystreams";

const FEP_7AA9 = "https://w3id.org/fep/7aa9#";

// FeaturedCollectionSerializer's extensions, merged in their order.
const FEATURED_COLLECTION_CONTEXT = [
  AS_CONTEXT,
  {
    toot: "http://joinmastodon.org/ns#",
    discoverable: "toot:discoverable",
    ...FEATURED_COLLECTIONS_TERMS,
    Hashtag: "as:Hashtag",
    sensitive: "as:sensitive",
  },
] as const;

const FEATURED_ITEM_CONTEXT = [AS_CONTEXT, FEATURED_COLLECTIONS_TERMS] as const;
const FEATURE_REQUEST_CONTEXT = [AS_CONTEXT, { FeatureRequest: `${FEP_7AA9}FeatureRequest` }] as const;

const FEATURE_AUTHORIZATION_CONTEXT = [
  AS_CONTEXT,
  {
    gts: "https://gotosocial.org/ns#",
    FeatureAuthorization: `${FEP_7AA9}FeatureAuthorization`,
    interactingObject: { "@id": "gts:interactingObject", "@type": "@id" },
    interactionTarget: { "@id": "gts:interactionTarget", "@type": "@id" },
  },
] as const;

// ActivityPub::DeleteFeatureAuthorizationSerializer's context, then security/v1, which LinkedDataSignature#sign!
// appends; federation/author-proof.ts's mastodonFeature profile reads this very context.
const FEATURE_DELETE_CONTEXT = [...FEATURE_AUTHORIZATION_CONTEXT, "https://w3id.org/security/v1"] as const;

// FeaturedCollectionsController::PER_PAGE
const FEATURED_COLLECTIONS_PER_PAGE = 5;

const PAST_EVERY_PAGE = Math.ceil(MAX_STORED_COLLECTIONS / FEATURED_COLLECTIONS_PER_PAGE) + 1;

// FeaturedCollectionsController#page_requested? (`params[:page].present?`, ActiveSupport's String#blank?).
const BLANK = /^\p{White_Space}*$/u;

const ASCII_SPACE = " \t\n\v\f\r";

const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";

// Kaminari's `.page(params[:page])` (kaminari-core 1.2.2) with Ruby's String#to_i. Mastodon answers 500 where its offset
// passes PostgreSQL's bigint; Kopje serves the empty page (docs/mastodon-deviations.md, "Collections").
function pageNumber(value: string): number {
  let i = 0;
  while (i < value.length && ASCII_SPACE.includes(value[i]!)) {
    i++;
  }
  if (value[i] === "-") {
    return 1;
  }
  if (value[i] === "+") {
    i++;
  }
  if (value[i] === "0" && (value[i + 1] === "d" || value[i + 1] === "D") && isDigit(value[i + 2])) {
    i += 2;
  }
  let n = 0;
  for (; i < value.length; i++) {
    if (isDigit(value[i])) {
      n = n * 10 + Number(value[i]);
      if (n >= PAST_EVERY_PAGE) {
        return PAST_EVERY_PAGE;
      }
    } else if (!(value[i] === "_" && isDigit(value[i - 1]) && isDigit(value[i + 1]))) {
      break;
    }
  }
  return Math.max(n, 1);
}

// Rails' Hash#to_query (Ruby's CGI.escape).
function queryValue(value: string): string {
  return encodeURIComponent(value.toWellFormed())
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replaceAll("%20", "+");
}

// ActivityPub::TagManager, routes.rb
function featuredCollectionsUri(actorUri: string): string {
  return `${actorUri}/featured_collections`;
}

function collectionItemUri(ownerUri: string, itemId: string): string {
  return `${ownerUri}/collection_items/${itemId}`;
}

// ActivityPub::TagManager, ap_account_feature_authorization_url
export function featureAuthorizationUri(memberUri: string, itemId: string): string {
  return `${memberUri}/feature_authorizations/${itemId}`;
}

export function authorizedItemOf(memberUri: string, uri: string): string | null {
  const prefix = `${memberUri}/feature_authorizations/`;
  const id = uri.startsWith(prefix) ? uri.slice(prefix.length) : "";
  return /^\d{18}$/.test(id) ? id : null;
}

export const INTERACTION_POLICIES_TERMS = {
  gts: "https://gotosocial.org/ns#",
  interactionPolicy: { "@id": "gts:interactionPolicy", "@type": "@id" },
  canFeature: { "@id": `${FEP_7AA9}canFeature`, "@type": "@id" },
  canQuote: { "@id": "gts:canQuote", "@type": "@id" },
  automaticApproval: { "@id": "gts:automaticApproval", "@type": "@id" },
  manualApproval: { "@id": "gts:manualApproval", "@type": "@id" },
} as const;

// ActivityPub::ActorSerializer#featured_collections and #interaction_policy (D19), as Mastodon's from 4.7.6 does.
export function actorCollectionTerms(
  actorUri: string,
  settings: { discoverable: boolean | null; locked: boolean },
): { featuredCollections: string; interactionPolicy: { canFeature: { automaticApproval: string[] } } } {
  const approval =
    settings.discoverable !== true ? actorUri : settings.locked ? followersUri(actorUri) : PUBLIC_COLLECTION;
  return {
    featuredCollections: featuredCollectionsUri(actorUri),
    interactionPolicy: { canFeature: { automaticApproval: [approval] } },
  };
}

type CollectionDocumentRow = CollectionOwner & {
  id: string;
  name: string;
  description: string | null;
  language: string | null;
  sensitive: number;
  discoverable: number;
  tag: string | null;
  created_at: string;
  updated_at: string;
};

const DOCUMENT_COLUMNS = `c.id, ${collectionOwnerSql("o")}, c.name, c.description, c.language, c.sensitive,
	c.discoverable, c.tag, c.created_at, c.updated_at`;

type ItemDocumentRow = {
  collection_id: string;
  id: string;
  created_at: string;
  member_uri: string;
  member_local: number;
  approval_uri: string | null;
};

// FeaturedItemSerializer
function itemDocument(row: ItemDocumentRow, ownerUri: string): Record<string, unknown> {
  const authorization =
    row.member_local === 1 ? featureAuthorizationUri(row.member_uri, row.id) : (row.approval_uri ?? undefined);
  return {
    id: collectionItemUri(ownerUri, row.id),
    type: "FeaturedItem",
    featuredObject: row.member_uri,
    ...(authorization === undefined ? {} : { featureAuthorization: authorization }),
    published: row.created_at,
  };
}

const ITEM_COLUMNS = `i.collection_id, i.id, i.created_at, m.uri AS member_uri, m.domain IS NULL AS member_local,
	i.approval_uri`;

function projectedItems(db: Db, ids: readonly string[]): Map<string, ItemDocumentRow[]> {
  const byCollection = new Map<string, ItemDocumentRow[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) {
    return byCollection;
  }
  const rows = db.all<ItemDocumentRow>(
    `SELECT ${ITEM_COLUMNS}
		FROM json_each(?1) w CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = w.value
			CROSS JOIN collection_items i INDEXED BY collection_items_order ON i.collection_id = c.id
			CROSS JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = i.account_id
		WHERE ${collectionItemShownSql("i", "c", "NULL")}
		ORDER BY w.key, i.position, i.id`,
    JSON.stringify(ids),
  );
  for (const row of rows) {
    byCollection.get(row.collection_id)?.push(row);
  }
  return byCollection;
}

// NoteSerializer::TagSerializer
function topicOf(tag: string | null, origin: string): Record<string, unknown> | undefined {
  if (tag === null) {
    return undefined;
  }
  const name = normalizeTag(tag);
  return name === "" || !withinTagNameBound(name)
    ? undefined
    : { type: "Hashtag", href: `${origin}/tags/${encodeURIComponent(name)}`, name: `#${name}` };
}

// FeaturedCollectionSerializer; D1.
function collectionDocument(
  row: CollectionDocumentRow,
  items: readonly ItemDocumentRow[],
): Record<string, unknown> | null {
  const owner = row.owner_uri;
  const id = localCollectionUri(owner, row.id);
  if (owner === null || id === null) {
    return null;
  }
  const origin = new URL(owner).origin;
  const topic = topicOf(row.tag, origin);
  const summary =
    row.description === null
      ? {}
      : row.language === null
        ? { summary: row.description }
        : { summaryMap: { [row.language]: row.description } };
  return {
    id,
    type: "FeaturedCollection",
    totalItems: items.length,
    name: row.name,
    attributedTo: owner,
    url: collectionUrl(origin, row.id),
    sensitive: row.sensitive === 1,
    discoverable: row.discoverable === 1,
    published: row.created_at,
    updated: row.updated_at,
    ...summary,
    ...(topic === undefined ? {} : { topic }),
    orderedItems: items.map((item) => itemDocument(item, owner)),
  };
}

function documentsOf(db: Db, rows: readonly CollectionDocumentRow[]): Record<string, unknown>[] {
  const items = projectedItems(
    db,
    rows.map((row) => row.id),
  );
  return rows.flatMap((row) => {
    const document = collectionDocument(row, items.get(row.id) ?? []);
    return document === null ? [] : [document];
  });
}

// ---- The documents served (federation-reads.ts), each null when it is not found.

function fetcherOf(db: Db, keyId: string | null): string | null {
  if (keyId === null) {
    return null;
  }
  return (
    db.first<{ id: string }>(
      `SELECT k.account_id AS id FROM remote_keys k
				CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = k.account_id
			WHERE k.key_id = ? AND a.domain IS NOT NULL`,
      keyId,
    )?.id ?? null
  );
}

// ID-5
export function localAccountId(db: Db, username: string): string | null {
  return (
    db.first<{ id: string }>(
      `SELECT a.id FROM accounts a INDEXED BY accounts_local_username
			WHERE a.domain IS NULL AND lower(a.username) = lower(?1) AND a.username = ?1`,
      username,
    )?.id ?? null
  );
}

export type DocumentRequest = { username: string; keyId: string | null };

// FeaturedCollectionsController#index, AccountPolicy#index_collections?; Kaminari's `next` and `prev`. D1, D4.
export function featuredCollectionsDocument(
  db: Db,
  input: DocumentRequest & { page: string | null },
): Record<string, unknown> | null {
  const owner = localAccountId(db, input.username);
  if (owner === null) {
    return null;
  }
  const fetcher = fetcherOf(db, input.keyId);
  const head = db.first<CollectionOwner & { total: number }>(
    `SELECT ${collectionOwnerSql("a")},
			(SELECT count(*) FROM collections c INDEXED BY collections_account WHERE c.account_id = a.id AND c.local = 1)
				AS total
		FROM accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
		WHERE a.id = ?1 AND ${availableSql("a.id")} AND (?2 IS NULL OR NOT ${blockedSql("a.id", "?2")})`,
    owner,
    fetcher,
  );
  const actor = head?.owner_uri ?? null;
  if (head === undefined || actor === null || !URL.canParse(actor)) {
    return null;
  }
  const id = featuredCollectionsUri(actor);
  if (input.page === null || BLANK.test(input.page)) {
    return {
      "@context": AS_CONTEXT,
      id,
      type: "Collection",
      totalItems: head.total,
      first: `${id}?page=1`,
    };
  }
  const page = pageNumber(input.page);
  const pages = Math.ceil(head.total / FEATURED_COLLECTIONS_PER_PAGE);
  const inRange = page <= pages;
  const rows = !inRange
    ? []
    : db.all<CollectionDocumentRow>(
        `SELECT ${DOCUMENT_COLUMNS} FROM collections c INDEXED BY collections_account
				CROSS JOIN accounts o INDEXED BY ${ACCOUNTS_ID_INDEX} ON o.id = c.account_id
			WHERE c.account_id = ?1 AND c.local = 1 ORDER BY c.created_at DESC, c.id DESC LIMIT ?2 OFFSET ?3`,
        owner,
        FEATURED_COLLECTIONS_PER_PAGE,
        (page - 1) * FEATURED_COLLECTIONS_PER_PAGE,
      );
  return {
    "@context": FEATURED_COLLECTION_CONTEXT,
    id: `${id}?page=${queryValue(input.page)}`,
    type: "CollectionPage",
    totalItems: head.total,
    ...(inRange && page < pages ? { next: `${id}?page=${page + 1}` } : {}),
    ...(inRange && page > 1 ? { prev: `${id}?page=${page - 1}` } : {}),
    partOf: id,
    items: documentsOf(db, rows),
  };
}

// CollectionsController#show; R45, D1.
export function featuredCollectionDocument(
  db: Db,
  input: DocumentRequest & { id: string },
): Record<string, unknown> | null {
  const owner = localAccountId(db, input.username);
  if (owner === null) {
    return null;
  }
  const row = db.first<CollectionDocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS} FROM collections c INDEXED BY ${COLLECTIONS_ID_INDEX}
			CROSS JOIN accounts o INDEXED BY ${ACCOUNTS_ID_INDEX} ON o.id = c.account_id
		WHERE c.id = ?1 AND c.account_id = ?2 AND c.local = 1 AND ${collectionShownSql("c", "?3")}`,
    input.id,
    owner,
    fetcherOf(db, input.keyId),
  );
  const [document] = row === undefined ? [] : documentsOf(db, [row]);
  return document === undefined ? null : { "@context": FEATURED_COLLECTION_CONTEXT, ...document };
}

// CollectionItemsController#show; R45.
export function featuredItemDocument(db: Db, input: DocumentRequest & { id: string }): Record<string, unknown> | null {
  const owner = localAccountId(db, input.username);
  if (owner === null) {
    return null;
  }
  const row = db.first<ItemDocumentRow & CollectionOwner>(
    `SELECT ${ITEM_COLUMNS}, ${collectionOwnerSql("o")} FROM collection_items i INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
			CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = i.collection_id
			CROSS JOIN accounts o INDEXED BY ${ACCOUNTS_ID_INDEX} ON o.id = c.account_id
			CROSS JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = i.account_id
		WHERE i.id = ?1 AND c.account_id = ?2 AND c.local = 1 AND ${collectionShownSql("c", "?3")}
			AND ${availableSql("i.account_id")}`,
    input.id,
    owner,
    fetcherOf(db, input.keyId),
  );
  const ownerUri = row?.owner_uri ?? null;
  return row === undefined || ownerUri === null || localCollectionUri(ownerUri, row.collection_id) === null
    ? null
    : { "@context": FEATURED_ITEM_CONTEXT, ...itemDocument(row, ownerUri) };
}

// FeatureAuthorizationsController#show; R45 (docs/mastodon-deviations.md, Collections). D2.
export function featureAuthorizationDocument(
  db: Db,
  input: DocumentRequest & { id: string },
): Record<string, unknown> | null {
  const member = localAccountId(db, input.username);
  if (member === null) {
    return null;
  }
  const row = db.first<
    CollectionOwner & { id: string; collection_id: string; local: number; member_uri: string; uri: string | null }
  >(
    `SELECT i.id, i.collection_id, c.local, c.uri, m.uri AS member_uri, ${collectionOwnerSql("o")}
		FROM collection_items i INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
			CROSS JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = i.account_id
			CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = i.collection_id
			CROSS JOIN accounts o INDEXED BY ${ACCOUNTS_ID_INDEX} ON o.id = c.account_id
		WHERE i.id = ?1 AND i.account_id = ?2 AND i.state = 1 AND ${availableSql("i.account_id")}
			AND (?3 IS NULL OR NOT ${blockedSql("i.account_id", "?3")}) AND ${collectionViewerSql("c", "?3")}`,
    input.id,
    member,
    fetcherOf(db, input.keyId),
  );
  const collection =
    row === undefined
      ? null
      : row.local === 1
        ? localCollectionUri(row.owner_uri, row.collection_id)
        : row.uri !== null && URL.canParse(row.uri) && !onConfiguredDomain(new URL(row.uri), configuredDomain(db))
          ? row.uri
          : null;
  if (row === undefined || collection === null) {
    return null;
  }
  return {
    "@context": FEATURE_AUTHORIZATION_CONTEXT,
    id: featureAuthorizationUri(row.member_uri, row.id),
    type: "FeatureAuthorization",
    interactingObject: collection,
    interactionTarget: row.member_uri,
  };
}

// ---- The activities (D17), as Mastodon's CreateCollectionService, UpdateCollectionService, DeleteCollectionService,
// AddAccountToCollectionService and DeleteCollectionItemService send them (CollectionReachFinder). Mastodon's Add and
// Remove carry no id or `to`, and its parsers ignore both. An item's Add and Remove supersede nothing, since a member's
// server learns the item's id only from its Add.

function embeddedCollection(db: Db, id: string): Record<string, unknown> | null {
  const row = db.first<CollectionDocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS} FROM collections c INDEXED BY ${COLLECTIONS_ID_INDEX}
			CROSS JOIN accounts o INDEXED BY ${ACCOUNTS_ID_INDEX} ON o.id = c.account_id
		WHERE c.id = ? AND c.local = 1`,
    id,
  );
  return row === undefined ? null : (documentsOf(db, [row])[0] ?? null);
}

function embeddedItem(db: Db, id: string, ownerUri: string): Record<string, unknown> | null {
  const row = db.first<ItemDocumentRow>(
    `SELECT ${ITEM_COLUMNS} FROM collection_items i INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
			CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = i.collection_id
			CROSS JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = i.account_id
		WHERE i.id = ? AND c.local = 1`,
    id,
  );
  return row === undefined ? null : itemDocument(row, ownerUri);
}

type Reach = { owner: string; ownerUri: string; uri: string; members: string[] };

// Collection#accounts
function reachOf(db: Db, id: string): Reach | null {
  const head = db.first<CollectionOwner & { owner: string }>(
    `SELECT c.account_id AS owner, ${collectionOwnerSql("o")} FROM collections c INDEXED BY ${COLLECTIONS_ID_INDEX}
			CROSS JOIN accounts o INDEXED BY ${ACCOUNTS_ID_INDEX} ON o.id = c.account_id
		WHERE c.id = ? AND c.local = 1`,
    id,
  );
  const ownerUri = head?.owner_uri ?? null;
  const uri = localCollectionUri(ownerUri, id);
  if (head === undefined || ownerUri === null || uri === null) {
    return null;
  }
  const members = db.all<{ id: string }>(
    `SELECT i.account_id AS id FROM collection_items i INDEXED BY collection_items_order
			CROSS JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = i.account_id
		WHERE i.collection_id = ? AND i.state IN (0, 1) AND m.domain IS NOT NULL`,
    id,
  );
  return { owner: head.owner, ownerUri, uri, members: members.map((member) => member.id) };
}

const ID_KINDS = { Add: "adds", Remove: "removes", Update: "updates" } as const;

type CollectionActivity = { type: keyof typeof ID_KINDS; context: unknown; target?: string; object: unknown };

function envelopeOf(
  db: Db,
  reach: Reach,
  now: number,
  activity: CollectionActivity,
  also: string | null = null,
): DeliveryEnvelope {
  return {
    activity: {
      "@context": activity.context,
      id: `${reach.uri}#${ID_KINDS[activity.type]}/${allocateLocalId(db, now)}`,
      type: activity.type,
      actor: reach.ownerUri,
      to: [PUBLIC_COLLECTION],
      ...(activity.target === undefined ? {} : { target: activity.target }),
      object: activity.object,
    },
    audience: {
      followers: true,
      accounts: also === null || reach.members.includes(also) ? reach.members : [...reach.members, also],
    },
  };
}

function deliver(db: Db, reach: Reach, now: number, activity: CollectionActivity, also: string | null = null): void {
  recordOutbound(db, reach.owner, envelopeOf(db, reach, now, activity, also), now);
}

// CreateCollectionService
export function recordCollectionAdd(db: Db, id: string, now: number): void {
  const reach = reachOf(db, id);
  const object = reach === null ? null : embeddedCollection(db, id);
  if (reach !== null && object !== null) {
    const target = featuredCollectionsUri(reach.ownerUri);
    deliver(db, reach, now, { type: "Add", context: FEATURED_COLLECTION_CONTEXT, target, object });
  }
}

// UpdateCollectionService
export function recordCollectionUpdate(db: Db, id: string, now: number): void {
  const reach = reachOf(db, id);
  const object = reach === null ? null : embeddedCollection(db, id);
  if (reach !== null && object !== null) {
    deliver(db, reach, now, { type: "Update", context: FEATURED_COLLECTION_CONTEXT, object });
  }
}

// DeleteCollectionService. Recorded before the delete, so that its members are read.
export function recordCollectionRemove(db: Db, id: string, now: number): void {
  const reach = reachOf(db, id);
  if (reach !== null) {
    const target = featuredCollectionsUri(reach.ownerUri);
    deliver(db, reach, now, { type: "Remove", context: AS_CONTEXT, target, object: reach.uri });
  }
}

// AddAccountToCollectionService
export function recordItemAdd(db: Db, item: { id: string; collection: string }, now: number): void {
  const reach = reachOf(db, item.collection);
  const object = reach === null ? null : embeddedItem(db, item.id, reach.ownerUri);
  if (reach !== null && object !== null) {
    deliver(db, reach, now, { type: "Add", context: FEATURED_ITEM_CONTEXT, target: reach.uri, object });
  }
}

// AddAccountToCollectionService#distribute_feature_request_activity (FeatureRequestSerializer). Mastodon's carries no
// actor; Kopje's names the owner, which Mastodon's receiver takes as it is (process_activity_service.rb:83-84).
export function recordFeatureRequest(db: Db, item: string, now: number): void {
  const row = db.first<
    CollectionOwner & { request: string; collection: string; owner: string; member: string; member_uri: string }
  >(
    `SELECT i.activity_uri AS request, i.collection_id AS collection, c.account_id AS owner,
				${collectionOwnerSql("o")}, i.account_id AS member, m.uri AS member_uri
			FROM collection_items i INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
			CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = i.collection_id
			CROSS JOIN accounts o INDEXED BY ${ACCOUNTS_ID_INDEX} ON o.id = c.account_id
			CROSS JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = i.account_id
		WHERE i.id = ? AND i.state = 0 AND i.activity_uri IS NOT NULL AND c.local = 1 AND m.domain IS NOT NULL`,
    item,
  );
  const actor = row?.owner_uri ?? null;
  const instrument = row === undefined ? null : localCollectionUri(actor, row.collection);
  if (row === undefined || actor === null || instrument === null) {
    return;
  }
  recordOutbound(
    db,
    row.owner,
    {
      activity: {
        "@context": FEATURE_REQUEST_CONTEXT,
        id: row.request,
        type: "FeatureRequest",
        actor,
        object: row.member_uri,
        instrument,
      },
      audience: { followers: false, accounts: [row.member] },
    },
    now,
    { personalInbox: true },
  );
}

// DeleteCollectionItemService
export function recordItemRemove(
  db: Db,
  item: { id: string; collection: string; account: string | null },
  now: number,
): void {
  const reach = reachOf(db, item.collection);
  if (reach !== null) {
    deliver(db, reach, now, itemRemove(reach, item.id), item.account);
  }
}

function itemRemove(reach: Reach, id: string): CollectionActivity {
  return { type: "Remove", context: AS_CONTEXT, target: reach.uri, object: collectionItemUri(reach.ownerUri, id) };
}

export function stageItemRemove(
  db: Db,
  item: { id: string; collection: string; account: string },
  now: number,
): { owner: string; intent: string } | null {
  const reach = reachOf(db, item.collection);
  if (reach === null) {
    return null;
  }
  const envelope = envelopeOf(db, reach, now, itemRemove(reach, item.id), item.account);
  return { owner: reach.owner, intent: beginFollowerStaging(db, reach.owner, envelope, now) };
}

// ---- A local member's activities about its items in remote collections (D24).

// ActivityPub::DeleteFeatureAuthorizationSerializer (docs/mastodon-deviations.md, "Collections").
export function featureDeleteActivity(
  memberUri: string,
  authorization: string,
  collection: string,
): Record<string, unknown> {
  return {
    "@context": FEATURE_DELETE_CONTEXT,
    id: `${authorization}#delete`,
    type: "Delete",
    actor: memberUri,
    to: [PUBLIC_COLLECTION],
    object: {
      id: authorization,
      type: "FeatureAuthorization",
      interactingObject: collection,
      interactionTarget: memberUri,
    },
  };
}

// ActivityPub::AcceptFeatureRequestSerializer and RejectFeatureRequestSerializer; queue_delivery!'s
// @account.inbox_url.
export function featureAnswerEnvelope(
  kind: "Accept" | "Reject",
  member: { uri: string },
  owner: { id: string; uri: string },
  request: string,
  n: string,
  result: string | null,
): { activity: Record<string, unknown>; audience: { followers: false; accounts: string[] } } {
  return {
    activity: {
      "@context": AS_CONTEXT,
      id: `${member.uri}#${kind === "Accept" ? "accepts" : "rejects"}/feature_requests/${n}`,
      type: kind,
      actor: member.uri,
      to: owner.uri,
      object: request,
      ...(result === null ? {} : { result }),
    },
    audience: { followers: false, accounts: [owner.id] },
  };
}
