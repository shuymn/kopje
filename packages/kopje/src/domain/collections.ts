import { writeEach } from "../db/by-ids";
import { ACCOUNTS_ID_INDEX, COLLECTION_ITEMS_ID_INDEX, COLLECTIONS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { type CollectionAddress, localCollectionKey, servedCollectionAddress } from "../platform/collection-address";
import { isHttpUrlText, urlPreprocessed } from "../platform/http-url";
import { railsBlank } from "../platform/rails-blank";
import {
  COLLECTION_DESCRIPTION_LENGTH,
  COLLECTION_ITEM_STATES,
  COLLECTION_MAX_ITEMS,
  COLLECTION_NAME_LENGTH,
  COLLECTION_POSITION_MAX,
  MAX_STORED_ITEMS,
  MAX_TAG_LINK_CANDIDATES,
  MAX_TAGGED_COLLECTIONS,
  MAX_TAGGING_STATUSES,
  storedText,
} from "../platform/stored-bounds";
import {
  type Account,
  type Page,
  type PageQuery,
  type Present,
  presentAccountsWithin,
  presentFor,
  type PresentInput,
  routeAccountId,
} from "./accounts";
import { recordOutbound, signedAs } from "./activities";
import { accountKey, type StoredKey } from "./actors";
import { ANSWER_BYTES, jsonBytes } from "./answer-budget";
import {
  availableSql,
  collectionFoundSql,
  collectionListedSql,
  collectionShownSql,
  inCollectionsSql,
  mayFeatureSql,
} from "./audience";
import { COLLECTION_LIMIT, optionalUserReadOperation, userReadOperation, userWriteOperation } from "./auth";
import {
  featureAuthorizationUri,
  featureDeleteActivity,
  localAccountId,
  recordCollectionAdd,
  recordCollectionRemove,
  recordCollectionUpdate,
  recordFeatureRequest,
  recordItemAdd,
  recordItemRemove,
  stageItemRemove,
} from "./collection-documents";
import { beginCollectionJobs } from "./collection-jobs";
import {
  type Collection,
  COLLECTION_COLUMNS,
  type CollectionItem,
  type CollectionOwner,
  collectionOwnerSql,
  type CollectionRow,
  collectionUri,
  localCollectionUri,
  presentCollection,
  presentCollections,
  presentItem,
  shownItems,
  taggableCollections,
} from "./collection-presenter";
import { requestCollectionSync } from "./collection-requests";
import { allocateLocalId, insertWithFreshId, requestedId, storedIdOf } from "./ids";
import { type ConfiguredDomain, configuredDomain, onConfiguredDomain } from "./instance-domain";
import { notify } from "./notifications";
import { writeOperation } from "./operation";
import { RowBudget } from "./row-budget";
import { isHashtagName, parseStatusText } from "./status-text";
import { TAG_NAME_TOO_LONG, withinTagNameBound } from "./tag-bounds";
import { normalizeTag, tagDisplayName } from "./tag-name";
import { TREND_LANGUAGES } from "./trend-languages";
import { ABOVE_EVERY_ID, BELOW_EVERY_ID, readWindow, statusCursor, windowOf, windowPage } from "./windows";

// Collections (Mastodon 4.6's Collection and CollectionItem, served as 4.7.5 serves them). Who sees what is R45
// (audience.ts, docs/visibility.md); notifications follow R15.

// docs/mastodon-deviations.md, "Collections"
const IN_COLLECTIONS_MAX_OFFSET = 400;

// CollectionItemCleanupScheduler: a re-add within it is the same uniqueness error, and in_collections still lists them.
const RETIRED_ITEM_TTL_MS = 24 * 60 * 60 * 1000;

// RES-4
export const RETIRED_ROWS_PER_ROUND = 500;

// Mastodon has no English text for Collection#user_does_not_exceed_limit's error and answers a missing-translation
// message; Kopje answers the sentence of the sibling key (docs/mastodon-deviations.md, "Collections").
const COLLECTION_LIMIT_MESSAGE = `Collections are too many, no more than ${COLLECTION_LIMIT} are allowed`;

// RES-3, measured by test/collections.test.ts.
export const LOCAL_COLLECTION_JSON_MAX = 12_166;
export const COLLECTION_JSON_MAX = 29_701;

export type CollectionWithAccounts = { collection: Collection; accounts: Account[] };

// ActiveModel::Error
export type Problem = { attribute: string; type: string; description: string };

const ITEMS_TOO_MANY: Problem = {
  attribute: "collection_items",
  type: "too_many",
  description: `are too many, no more than ${COLLECTION_MAX_ITEMS} are allowed`,
};

const ACCOUNT_TAKEN: Problem = { attribute: "account_id", type: "taken", description: "has already been taken" };

function foundCollection(db: Db, id: string): CollectionRow | undefined {
  return db.first<CollectionRow>(
    `SELECT ${COLLECTION_COLUMNS} FROM collections c INDEXED BY ${COLLECTIONS_ID_INDEX}
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id
		WHERE c.id = ? AND ${collectionFoundSql("c")}`,
    id,
  );
}

// Account.without_requested_deletion.find, the id read as Ruby's to_i reads it; R1.
function availableAccount(db: Db, raw: string): string | null {
  const id = routeAccountId(db, raw) ?? routeAccountId(db, storedIdOf(requestedId(raw)));
  return id === null || !available(db, id) ? null : id;
}

function available(db: Db, id: string): boolean {
  return db.first(`SELECT 1 AS x WHERE ${availableSql("?1")}`, id) !== undefined;
}

function mayFeature(db: Db, owner: string, member: string): boolean {
  return db.first(`SELECT 1 AS x WHERE ${mayFeatureSql("?1", "?2")}`, owner, member) !== undefined;
}

// R45; R1 (Account.without_suspended in Mastodon 4.7.7's set_account).
export const accountCollections = optionalUserReadOperation<
  { account: string; offset: number; limit: number; present: PresentInput },
  { owner: string; collections: Collection[]; full: boolean } | null
>((db, input, { accountId: viewer }) => {
  const owner = routeAccountId(db, input.account);
  if (owner === null || !available(db, owner)) {
    return null;
  }
  const rows =
    input.limit === 0
      ? []
      : db.all<CollectionRow>(
          `SELECT ${COLLECTION_COLUMNS} FROM collections c INDEXED BY collections_account
						CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id
					WHERE c.account_id = ?1 AND ${collectionListedSql("c", "?2")}
					ORDER BY c.created_at DESC, c.id DESC LIMIT ?3 OFFSET ?4`,
          owner,
          viewer,
          input.limit,
          input.offset,
        );
  return {
    owner,
    collections: presentCollections(db, rows, viewer, input.present.origin),
    full: input.limit > 0 && rows.length === input.limit,
  };
});

export type InCollectionsResult =
  | { status: "user_required" }
  | { status: "not_found" }
  | { status: "forbidden" }
  | { status: "ok"; page: Page<Collection> };

// R45; offset past IN_COLLECTIONS_MAX_OFFSET gives an empty page.
export const inCollections = optionalUserReadOperation<
  { account: string; page: PageQuery; offset: number; present: PresentInput },
  InCollectionsResult
>((db, input, { accountId: viewer }) => {
  if (viewer === null) {
    return { status: "user_required" };
  }
  const account = routeAccountId(db, input.account);
  if (account === null) {
    return { status: "not_found" };
  }
  if (account !== viewer) {
    return { status: "forbidden" };
  }
  const { page } = input;
  if (page.limit === 0 || input.offset > IN_COLLECTIONS_MAX_OFFSET) {
    return { status: "ok", page: { items: [], newest: null, oldest: null } };
  }
  const ascending = page.minId !== undefined;
  const size = readWindow(page.limit);
  const max = statusCursor(page.maxId) ?? ABOVE_EVERY_ID;
  const min = statusCursor(page.minId ?? page.sinceId) ?? BELOW_EVERY_ID;
  const candidates = db
    .all<{ id: string; collection_id: string; found: number }>(
      `SELECT w.id, w.collection_id, ${inCollectionsSql("w", "c", "?1")} AS found
			FROM (SELECT i.id, i.collection_id, i.account_id FROM collection_items i INDEXED BY collection_items_account
				WHERE i.account_id = ?1 AND i.id < ?2 AND i.id > ?3
				ORDER BY i.id ${ascending ? "ASC" : "DESC"} LIMIT ?4 OFFSET ?5) w
			CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = w.collection_id`,
      viewer,
      max,
      min,
      size,
      input.offset,
    )
    .toSorted((a, b) => (a.id < b.id === ascending ? -1 : 1));
  const window = windowOf(
    candidates.map((row) => row.id),
    size,
  );
  const shown = windowPage(
    window,
    candidates.filter((row) => row.found === 1),
    (row) => row.id,
    page.limit,
    ascending,
  );
  const rows = db.all<CollectionRow>(
    `SELECT ${COLLECTION_COLUMNS} FROM json_each(?1) w
			CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = w.value
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id
		ORDER BY w.key`,
    JSON.stringify(shown.rows.map((row) => row.collection_id)),
  );
  return {
    status: "ok",
    page: {
      items: presentCollections(db, rows, viewer, input.present.origin),
      newest: shown.newest,
      oldest: shown.oldest,
      ...(shown.cut ? { cut: true } : {}),
    },
  };
});

export type ShowResult =
  | { status: "not_found" }
  | { status: "forbidden" }
  | { status: "ok"; value: CollectionWithAccounts };

// CollectionWithAccountsSerializer
function withAccounts(db: Db, row: CollectionRow, viewer: string | null, present: Present): CollectionWithAccounts {
  const items = shownItems(db, [row.id], viewer).get(row.id) ?? [];
  const collection = presentCollection(row, items, present.origin);
  const ids = [row.account_id, ...items.flatMap((item) => (item.account_id === null ? [] : [item.account_id]))];
  const frame = jsonBytes({ collection, accounts: [] });
  const { items: accounts } = presentAccountsWithin(db, ids, present, ANSWER_BYTES - frame, true);
  return { collection, accounts };
}

// R45
function shown(db: Db, id: string, viewer: string | null): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM collections c INDEXED BY ${COLLECTIONS_ID_INDEX} WHERE c.id = ?1 AND ${collectionShownSql("c", "?2")}`,
      id,
      viewer,
    ) !== undefined
  );
}

// R45
export const showCollection = optionalUserReadOperation<{ id: string; present: PresentInput }, ShowResult>(
  (db, input, { accountId: viewer }) => {
    const row = foundCollection(db, input.id);
    if (row === undefined) {
      return { status: "not_found" };
    }
    if (!shown(db, row.id, viewer)) {
      return { status: "forbidden" };
    }
    return { status: "ok", value: withAccounts(db, row, viewer, presentFor(input.present, viewer)) };
  },
);

// Undefined: not sent; null: sent as nil (JSON null, or a boolean sent blank), which Rails assigns.
export type CollectionFields = {
  name?: string | null | undefined;
  description?: string | null | undefined;
  language?: string | null | undefined;
  sensitive?: boolean | null | undefined;
  discoverable?: boolean | null | undefined;
  tagName?: string | null | undefined;
};

type CollectionValues = {
  name: string | null;
  description: string | null;
  language: string | null;
  sensitive: boolean | null;
  discoverable: boolean | null;
  tag: string | null;
};

export type CollectionResult =
  | { status: "not_found" }
  | { status: "forbidden" }
  | { status: "invalid"; problems: Problem[] }
  | { status: "ok"; collection: Collection };

// Collection#tag_name= (Tag.find_or_create_by_names).
function tagProblems(tagName: string): { display: string; problems: Problem[] } {
  const display = tagDisplayName(storedText(tagName));
  const name = normalizeTag(display);
  const problems: Problem[] = [];
  if (name === "") {
    problems.push({ attribute: "name", type: "blank", description: "can't be blank" });
  }
  if (!isHashtagName(name)) {
    problems.push({ attribute: "name", type: "invalid", description: "is invalid" });
  }
  if (!isHashtagName(display)) {
    problems.push({ attribute: "display_name", type: "invalid", description: "is invalid" });
  }
  if (problems.length === 0 && (!withinTagNameBound(display) || !withinTagNameBound(name))) {
    problems.push({ attribute: "name", type: "too_long", description: TAG_NAME_TOO_LONG.replace(/^Name /, "") });
  }
  return { display, problems };
}

// ProcessFeaturedCollectionService's `topic.name`: a Tag that would refuse it refuses the collection.
export function remoteCollectionTag(name: string): string | null {
  const { display, problems } = tagProblems(name);
  return problems.length === 0 ? display : null;
}

// Mastodon's order (collection.rb:42-61) and Rails' messages; lengths in code points.
function valueProblems(values: CollectionValues): Problem[] {
  const problems: Problem[] = [];
  if (values.name === null || railsBlank(values.name)) {
    problems.push({ attribute: "name", type: "blank", description: "can't be blank" });
  }
  if (values.name !== null && [...values.name].length > COLLECTION_NAME_LENGTH.local) {
    problems.push({
      attribute: "name",
      type: "too_long",
      description: `is too long (maximum is ${COLLECTION_NAME_LENGTH.local} characters)`,
    });
  }
  if (values.description !== null && [...values.description].length > COLLECTION_DESCRIPTION_LENGTH.local) {
    problems.push({
      attribute: "description",
      type: "too_long",
      description: `is too long (maximum is ${COLLECTION_DESCRIPTION_LENGTH.local} characters)`,
    });
  }
  for (const attribute of ["sensitive", "discoverable"] as const) {
    if (values[attribute] === null) {
      problems.push({ attribute, type: "inclusion", description: "is not included in the list" });
    }
  }
  if (values.language !== null && !TREND_LANGUAGES.has(values.language)) {
    problems.push({ attribute: "language", type: "invalid", description: "is invalid" });
  }
  return problems;
}

function valuesOf(fields: CollectionFields, base: CollectionValues): { values: CollectionValues; tag: Problem[] } {
  const text = (value: string | null | undefined, kept: string | null) =>
    value === undefined ? kept : value === null ? null : storedText(value);
  let tag = base.tag;
  let problems: Problem[] = [];
  if (fields.tagName !== undefined) {
    if (fields.tagName === null) {
      tag = null;
    } else {
      const given = tagProblems(fields.tagName);
      tag = given.display;
      problems = given.problems;
    }
  }
  return {
    values: {
      name: text(fields.name, base.name),
      description: text(fields.description, base.description),
      language: text(fields.language, base.language),
      sensitive: fields.sensitive === undefined ? base.sensitive : fields.sensitive,
      discoverable: fields.discoverable === undefined ? base.discoverable : fields.discoverable,
      tag,
    },
    tag: problems,
  };
}

const NONE: CollectionValues = {
  name: null,
  description: null,
  language: null,
  sensitive: null,
  discoverable: null,
  tag: null,
};

function ownView(db: Db, id: string, owner: string, origin: string): Collection {
  const row = foundCollection(db, id);
  if (row === undefined) {
    throw new Error("the collection was not written");
  }
  return presentCollections(db, [row], owner, origin)[0]!;
}

// CreateCollectionService, in its order (docs/mastodon-deviations.md, "Collections"). CollectionItem#set_position reads
// no collection yet, so every item is at position 1.
export const createCollection = userWriteOperation<
  CollectionFields & { accountIds: readonly string[]; now: number; present: PresentInput },
  CollectionResult
>((db, input, { accountId: owner }) => {
  const requested = [...new Set(input.accountIds)];
  if (requested.length > COLLECTION_MAX_ITEMS) {
    return { status: "invalid", problems: [ITEMS_TOO_MANY] };
  }
  const members: string[] = [];
  for (const raw of requested) {
    const member = availableAccount(db, raw);
    if (member === null) {
      return { status: "not_found" };
    }
    if (!members.includes(member)) {
      members.push(member);
    }
  }
  const { values, tag } = valuesOf(input, NONE);
  if (tag.length > 0) {
    return { status: "invalid", problems: tag };
  }
  if (members.some((member) => !mayFeature(db, owner, member))) {
    return { status: "forbidden" };
  }
  const problems = valueProblems(values);
  const owned =
    db.first<{ n: number }>(
      `SELECT count(*) AS n FROM (SELECT 1 FROM collections INDEXED BY collections_account WHERE account_id = ?
				LIMIT ?)`,
      owner,
      COLLECTION_LIMIT,
    )?.n ?? 0;
  if (owned >= COLLECTION_LIMIT) {
    problems.push({ attribute: "base", type: "too_many", description: COLLECTION_LIMIT_MESSAGE });
  }
  if (problems.length > 0) {
    return { status: "invalid", problems };
  }
  const at = new Date(input.now).toISOString();
  const id = insertWithFreshId(
    "collections",
    () => allocateLocalId(db, input.now),
    (fresh) => {
      db.run(
        `INSERT INTO collections (id, account_id, local, name, description, language, sensitive, discoverable, tag,
					created_at, updated_at)
				VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        fresh,
        owner,
        values.name,
        values.description,
        values.language,
        values.sensitive === true ? 1 : 0,
        values.discoverable === true ? 1 : 0,
        values.tag,
        at,
        at,
      );
      return fresh;
    },
  );
  const asked: string[] = [];
  for (const member of members) {
    const item = insertItem(db, id, member, 1, input.now);
    if (item.pending) {
      asked.push(item.id);
    } else {
      notifyAdded(db, owner, member, item.id, input.now);
    }
  }
  recordCollectionAdd(db, id, input.now);
  for (const item of asked) {
    recordFeatureRequest(db, item, input.now);
  }
  return { status: "ok", collection: ownView(db, id, owner, input.present.origin) };
});

// CreateCollectionService and AddAccountToCollectionService (LocalNotificationWorker, added_to_collection); R15.
export function notifyAdded(db: Db, owner: string, member: string, item: string, now: number): void {
  notify(db, {
    recipientId: member,
    type: "added_to_collection",
    fromId: owner,
    statusId: null,
    collectionItemId: item,
    now,
  });
}

// CreateCollectionService#build_items, AddAccountToCollectionService#create_collection_item,
// CollectionItem#set_activity_uri.
function insertItem(
  db: Db,
  collection: string,
  member: string,
  position: number,
  now: number,
): { id: string; pending: boolean } {
  const at = new Date(now).toISOString();
  const owner = db.first<{ uri: string }>(
    `SELECT o.uri FROM accounts m INDEXED BY ${ACCOUNTS_ID_INDEX}
			CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = ?2
			CROSS JOIN accounts o INDEXED BY ${ACCOUNTS_ID_INDEX} ON o.id = c.account_id
		WHERE m.id = ?1 AND m.domain IS NOT NULL`,
    member,
    collection,
  );
  const request = owner === undefined ? null : `${owner.uri}/feature_requests/${crypto.randomUUID()}`;
  const id = insertWithFreshId(
    "collection_items",
    () => allocateLocalId(db, now),
    (fresh) => {
      db.run(
        `INSERT INTO collection_items (id, collection_id, account_id, state, position, activity_uri, created_at,
					updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        fresh,
        collection,
        member,
        request === null ? COLLECTION_ITEM_STATES.accepted : COLLECTION_ITEM_STATES.pending,
        position,
        request,
        at,
        at,
      );
      return fresh;
    },
  );
  return { id, pending: request !== null };
}

// D17, D23: no Add named a pending remote member's item, so no Remove can name it on the member's server (the state
// model's F2).
const ANNOUNCED_SQL = `(i.state = ${COLLECTION_ITEM_STATES.accepted} OR i.approval_uri IS NOT NULL
	OR NOT EXISTS (SELECT 1 FROM accounts am INDEXED BY ${ACCOUNTS_ID_INDEX}
		WHERE am.id = i.account_id AND am.domain IS NOT NULL))`;

// R45 (CollectionPolicy#update?, #destroy?)
function ownCollection(db: Db, id: string, viewer: string): CollectionRow | "not_found" | "forbidden" {
  const row = foundCollection(db, id);
  return row === undefined ? "not_found" : row.account_id === viewer ? row : "forbidden";
}

// UpdateCollectionService; UPDATEABLE_PARAMS.
export const updateCollection = userWriteOperation<
  CollectionFields & { id: string; now: number; present: PresentInput },
  CollectionResult
>((db, input, { accountId: viewer }) => {
  const row = ownCollection(db, input.id, viewer);
  if (typeof row === "string") {
    return { status: row };
  }
  const base: CollectionValues = {
    name: row.name,
    description: row.description,
    language: row.language,
    sensitive: row.sensitive === 1,
    discoverable: row.discoverable === 1,
    tag: row.tag,
  };
  const { values, tag } = valuesOf(input, base);
  if (tag.length > 0) {
    return { status: "invalid", problems: tag };
  }
  const problems = valueProblems(values);
  if (problems.length > 0) {
    return { status: "invalid", problems };
  }
  const differs = (key: keyof CollectionValues) => values[key] !== base[key];
  const changed = (Object.keys(base) as (keyof CollectionValues)[]).some(differs);
  if (changed) {
    db.run(
      `UPDATE collections INDEXED BY ${COLLECTIONS_ID_INDEX}
				SET name = ?, description = ?, language = ?, sensitive = ?, discoverable = ?, tag = ?, updated_at = ?
			WHERE id = ?`,
      values.name,
      values.description,
      values.language,
      values.sensitive === true ? 1 : 0,
      values.discoverable === true ? 1 : 0,
      values.tag,
      new Date(input.now).toISOString(),
      row.id,
    );
    recordCollectionUpdate(db, row.id, input.now);
  }
  if (NOTIFIED_CHANGES.some(differs)) {
    notifyUpdated(db, row.id, viewer, input.now);
  }
  return { status: "ok", collection: ownView(db, row.id, viewer, input.present.origin) };
});

// NotifyOfCollectionUpdateService#significantly_changed?
const NOTIFIED_CHANGES: readonly (keyof CollectionValues)[] = ["name", "description", "sensitive", "tag"];

// NotifyOfCollectionUpdateService
export function notifyUpdated(db: Db, id: string, owner: string, now: number): void {
  const members = db.all<{ account_id: string }>(
    `SELECT account_id FROM collection_items INDEXED BY collection_items_order
		WHERE collection_id = ? AND state = ? AND account_id IS NOT NULL ORDER BY position, id`,
    id,
    COLLECTION_ITEM_STATES.accepted,
  );
  for (const { account_id } of members) {
    notify(db, {
      recipientId: account_id,
      type: "collection_update",
      fromId: owner,
      statusId: null,
      collectionId: id,
      now,
    });
  }
}

// DeleteCollectionService
export const deleteCollection = userWriteOperation<{ id: string; now: number }, "ok" | "not_found" | "forbidden">(
  (db, input, { accountId: viewer }) => {
    const row = ownCollection(db, input.id, viewer);
    if (typeof row === "string") {
      return row;
    }
    recordCollectionRemove(db, row.id, input.now);
    db.run(`DELETE FROM collections INDEXED BY ${COLLECTIONS_ID_INDEX} WHERE id = ?`, row.id);
    return "ok";
  },
);

export type ItemResult =
  | { status: "not_found" }
  | { status: "account_missing" }
  | { status: "forbidden" }
  | { status: "invalid"; problems: Problem[] }
  | { status: "ok"; item: CollectionItem };

// AddAccountToCollectionService, in the controller's order; CollectionItem#set_position.
export const addCollectionItem = userWriteOperation<{ collection: string; account: string; now: number }, ItemResult>(
  (db, input, { accountId: viewer }) => {
    const row = foundCollection(db, input.collection);
    if (row === undefined) {
      return { status: "not_found" };
    }
    if (railsBlank(input.account)) {
      return { status: "account_missing" };
    }
    const member = availableAccount(db, input.account);
    if (member === null) {
      return { status: "not_found" };
    }
    if (row.account_id !== viewer || !mayFeature(db, viewer, member)) {
      return { status: "forbidden" };
    }
    const counts = db.first<{ taken: number; live: number; stored: number; last: number | null }>(
      `SELECT count(*) FILTER (WHERE account_id = ?2) AS taken, count(*) FILTER (WHERE state IN (0, 1)) AS live,
			count(*) AS stored, max(position) AS last
		FROM collection_items INDEXED BY collection_items_order WHERE collection_id = ?1`,
      row.id,
      member,
    );
    if ((counts?.taken ?? 0) > 0) {
      return { status: "invalid", problems: [ACCOUNT_TAKEN] };
    }
    if ((counts?.live ?? 0) >= COLLECTION_MAX_ITEMS) {
      return { status: "invalid", problems: [ITEMS_TOO_MANY] };
    }
    if ((counts?.stored ?? 0) >= MAX_STORED_ITEMS) {
      db.run(
        `DELETE FROM collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} WHERE id =
				(SELECT id FROM collection_items INDEXED BY collection_items_order
					WHERE collection_id = ? AND state IN (2, 3) ORDER BY updated_at, id LIMIT 1)`,
        row.id,
      );
    }
    const position = Math.min((counts?.last ?? 0) + 1, COLLECTION_POSITION_MAX);
    const { id, pending } = insertItem(db, row.id, member, position, input.now);
    if (pending) {
      recordFeatureRequest(db, id, input.now);
    } else {
      notifyAdded(db, viewer, member, id, input.now);
      recordItemAdd(db, { id, collection: row.id }, input.now);
    }
    const state = pending ? COLLECTION_ITEM_STATES.pending : COLLECTION_ITEM_STATES.accepted;
    const item = { collection_id: row.id, id, state, account_id: member };
    return { status: "ok", item: presentItem({ ...item, created_at: new Date(input.now).toISOString() }) };
  },
);

// CollectionItemsController#set_collection_item
function collectionItem(
  db: Db,
  collection: string,
  item: string,
): { row: CollectionRow; item: { id: string; account_id: string | null; state: number; announced: number } } | null {
  const row = foundCollection(db, collection);
  if (row === undefined) {
    return null;
  }
  const found = db.first<{ id: string; account_id: string | null; state: number; announced: number }>(
    `SELECT i.id, i.account_id, i.state, ${ANNOUNCED_SQL} AS announced
		FROM collection_items i INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
		WHERE i.id = ? AND i.collection_id = ?`,
    item,
    row.id,
  );
  return found === undefined ? null : { row, item: found };
}

// DeleteCollectionItemService; D23.
export const removeCollectionItem = userWriteOperation<
  { collection: string; item: string; now: number },
  "ok" | "not_found" | "forbidden"
>((db, input, { accountId: viewer }) => {
  const found = collectionItem(db, input.collection, input.item);
  if (found === null) {
    return "not_found";
  }
  if (found.row.account_id !== viewer) {
    return "forbidden";
  }
  if (found.item.announced === 1) {
    recordItemRemove(db, { id: found.item.id, collection: found.row.id, account: found.item.account_id }, input.now);
  }
  db.run(`DELETE FROM collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} WHERE id = ?`, found.item.id);
  return "ok";
});

// D24 (RevokeCollectionItemService)
function remoteRevocation(
  db: Db,
  found: NonNullable<ReturnType<typeof collectionItem>>,
  member: string,
): { activity: Record<string, unknown>; keyId: string } | null {
  if (found.row.local !== 0 || found.row.uri === null || found.item.state === COLLECTION_ITEM_STATES.revoked) {
    return null;
  }
  const uri = db.first<{ uri: string }>(
    `SELECT uri FROM accounts INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE id = ? AND domain IS NULL`,
    member,
  )?.uri;
  return uri === undefined
    ? null
    : {
        activity: featureDeleteActivity(uri, featureAuthorizationUri(uri, found.item.id), found.row.uri),
        keyId: `${uri}#main-key`,
      };
}

// Signing before recording keeps the Store free of keys (DATA-1) and gives every destination one body.
export type ItemRevokePreparation =
  | { refused: null; sign: { activity: Record<string, unknown>; keyId: string; key: StoredKey } | null }
  | { refused: "not_found" | "forbidden" | "unsignable" };

export const prepareItemRevoke = userReadOperation<{ collection: string; item: string }, ItemRevokePreparation>(
  (db, input, { accountId: viewer }) => {
    const found = collectionItem(db, input.collection, input.item);
    if (found === null) {
      return { refused: "not_found" };
    }
    if (found.item.account_id !== viewer) {
      return { refused: "forbidden" };
    }
    const signable = remoteRevocation(db, found, viewer);
    if (signable === null) {
      return { refused: null, sign: null };
    }
    const key = accountKey(db, viewer);
    return key === null ? { refused: "unsignable" } : { refused: null, sign: { ...signable, key } };
  },
);

// RevokeCollectionItemService, CollectionItemPolicy#revoke?; D24. Mastodon sends to the collection's reach; Kopje has
// no reach of a remote collection.
export const revokeCollectionItem = userWriteOperation<
  { collection: string; item: string; now: number; signed?: Record<string, unknown> | null },
  "ok" | "not_found" | "forbidden" | "unsigned"
>((db, input, { accountId: viewer }) => {
  const found = collectionItem(db, input.collection, input.item);
  if (found === null) {
    return "not_found";
  }
  if (found.item.account_id !== viewer) {
    return "forbidden";
  }
  const signable = remoteRevocation(db, found, viewer);
  const signed = input.signed ?? null;
  if (signable !== null && (signed === null || !signedAs(signed, signable.activity, signable.keyId))) {
    return "unsigned";
  }
  const revoked = db.run(
    `UPDATE collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
			SET state = ?, retracted_approval_uri = NULL, updated_at = ?
		WHERE id = ? AND state <> ?`,
    COLLECTION_ITEM_STATES.revoked,
    new Date(input.now).toISOString(),
    found.item.id,
    COLLECTION_ITEM_STATES.revoked,
  );
  if (revoked > 0 && signable !== null && signed !== null) {
    recordOutbound(
      db,
      viewer,
      { activity: signed, audience: { followers: true, accounts: [found.row.account_id] }, immutable: true },
      input.now,
      { personalInbox: true },
    );
  } else if (revoked > 0) {
    recordItemRemove(db, { id: found.item.id, collection: found.row.id, account: viewer }, input.now);
  }
  return "ok";
});

// BlockService#handle_collections; Mastodon's CollectionRawDistributionWorker reaches the targets after the block.
export function severCollections(db: Db, blocker: string, target: string, now: number): boolean {
  const revoked = db.all<{ id: string; collection_id: string }>(
    `UPDATE collection_items INDEXED BY collection_items_member
			SET state = ?3, retracted_approval_uri = NULL, updated_at = ?4
		WHERE collection_id IN (SELECT id FROM collections INDEXED BY collections_account WHERE account_id = ?2)
			AND account_id = ?1 AND state <> ?3
		RETURNING id, collection_id`,
    blocker,
    target,
    COLLECTION_ITEM_STATES.revoked,
    new Date(now).toISOString(),
  );
  const remote =
    db.first<{ remote: number }>(
      `SELECT domain IS NOT NULL AS remote FROM accounts INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE id = ?`,
      target,
    )?.remote === 1;
  // D24, D25. Not LD-signed (DATA-1): Mastodon applies a Delete of a feature authorization by its HTTP signer
  // (delete.rb:6, :68-81), so it goes to the owner's personal inbox alone.
  const severed = !remote
    ? []
    : db.all<{ id: string; collection: string; member: string; owner: string }>(
        `SELECT i.id, c.uri AS collection, m.uri AS member, c.account_id AS owner
		FROM (SELECT value AS id FROM json_each(?1)) r
			CROSS JOIN collection_items i INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} ON i.id = r.id
			CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = i.collection_id
			CROSS JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = i.account_id
		WHERE c.local = 0 AND c.uri IS NOT NULL AND m.domain IS NULL`,
        JSON.stringify(revoked.map((item) => item.id)),
      );
  for (const item of severed) {
    recordOutbound(
      db,
      blocker,
      {
        activity: featureDeleteActivity(item.member, featureAuthorizationUri(item.member, item.id), item.collection),
        audience: { followers: false, accounts: [item.owner] },
        immutable: true,
      },
      now,
      { audienceOnly: true, personalInbox: true },
    );
  }
  const removes: { owner: string; intent: string }[] = [];
  const stage = (item: { id: string; collection_id: string }, account: string) => {
    const staged = stageItemRemove(db, { id: item.id, collection: item.collection_id, account }, now);
    if (staged !== null) {
      removes.push(staged);
    }
  };
  for (const item of revoked) {
    stage(item, blocker);
  }
  const deleted = db.all<{ id: string; collection_id: string; state: number; approval_uri: string | null }>(
    `DELETE FROM collection_items INDEXED BY collection_items_member
		WHERE collection_id IN (SELECT id FROM collections INDEXED BY collections_account WHERE account_id = ?1)
			AND account_id = ?2
		RETURNING id, collection_id, state, approval_uri`,
    blocker,
    target,
  );
  for (const item of deleted) {
    if (!remote || item.state === COLLECTION_ITEM_STATES.accepted || item.approval_uri !== null) {
      stage(item, target);
    }
  }
  return beginCollectionJobs(db, removes);
}

const RETIRED_WINDOW = `SELECT id FROM collection_items INDEXED BY collection_items_retired
	WHERE state IN (2, 3) AND updated_at < ?1 ORDER BY updated_at, id LIMIT ?2`;

// CollectionItemCleanupScheduler, child-first so no delete cascades. D21, ID-9.
type Pruned = { deleted: number; syncDue: boolean };
export const pruneCollectionItems = writeOperation<{ now: number }, Pruned>((db, { now }) => {
  const budget = new RowBudget(db, RETIRED_ROWS_PER_ROUND);
  const cutoff = new Date(now - RETIRED_ITEM_TTL_MS).toISOString();
  const writes = [
    {
      ids: `SELECT CAST(d.id AS TEXT) AS id FROM (${RETIRED_WINDOW}) w
				CROSS JOIN notifications n INDEXED BY notifications_collection_item ON n.collection_item_id = w.id
				CROSS JOIN push_deliveries d INDEXED BY push_deliveries_notification ON d.notification_id = n.id LIMIT ?2`,
      each: "DELETE FROM push_deliveries WHERE id = CAST(?1 AS INTEGER)",
    },
    {
      ids: `SELECT CAST(n.id AS TEXT) AS id FROM (${RETIRED_WINDOW}) w
				CROSS JOIN notifications n INDEXED BY notifications_collection_item ON n.collection_item_id = w.id
			WHERE NOT EXISTS (SELECT 1 FROM push_deliveries d INDEXED BY push_deliveries_notification
				WHERE d.notification_id = n.id) LIMIT ?2`,
      each: "DELETE FROM notifications WHERE id = CAST(?1 AS INTEGER)",
    },
  ];
  for (const write of writes) {
    if (budget.left() > 0) {
      writeEach(db, write, cutoff, budget.left());
    }
  }
  const rows =
    budget.left() === 0
      ? []
      : db.all<{ id: string; owner: string | null }>(
          `SELECT w.id, CASE WHEN c.local = 0 AND m.id IS NOT NULL AND m.domain IS NULL THEN c.account_id END AS owner
				FROM (${RETIRED_WINDOW}) w
					CROSS JOIN collection_items i INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} ON i.id = w.id
					CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = i.collection_id
					LEFT JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = i.account_id
				WHERE NOT EXISTS (SELECT 1 FROM notifications n INDEXED BY notifications_collection_item
					WHERE n.collection_item_id = w.id)`,
          cutoff,
          budget.left(),
        );
  let syncDue = false;
  for (const row of rows) {
    if (budget.left() < (row.owner === null ? 1 : 2)) {
      break;
    }
    db.run(`DELETE FROM collection_items INDEXED BY ${COLLECTION_ITEMS_ID_INDEX} WHERE id = ?`, row.id);
    if (row.owner !== null) {
      const due = requestCollectionSync(db, row.owner, now);
      syncDue ||= due;
    }
  }
  return { deleted: budget.spent(), syncDue };
});

// ---- Collections named by URL: reports, search, and a status's links and tags.

// What a URL names among stored collections is decided by namedCollection alone (D1, D2, D3), before any caller's
// filter. An address a collection route serves on the instance's domain is Kopje's own, which search never fetches.

type LocalCandidate = CollectionOwner & { id: string; account_id: string };

function comparedUrl(text: string): URL | null {
  const url = URL.parse(text);
  if (url !== null) {
    url.hash = "";
  }
  return url;
}

// Mastodon's Addressable finds no host in `https:host/…`, `https:/host/…` or `https:\\host\…`, which URL parsing
// would read as a URL on that host.
function lookedUpUrl(text: string): URL | null {
  const read = urlPreprocessed(text);
  return /^https?:/i.test(read) && !isHttpUrlText(read) ? null : comparedUrl(text);
}

function domainAddress(url: URL, domain: ConfiguredDomain): CollectionAddress | null {
  return (url.protocol === "http:" || url.protocol === "https:") && onConfiguredDomain(url, domain)
    ? servedCollectionAddress(url)
    : null;
}

// D1
function namesLocalCollection(db: Db, url: URL, address: CollectionAddress | null, row: LocalCandidate): boolean {
  const id = localCollectionUri(row.owner_uri, row.id);
  if (id !== null && comparedUrl(id)?.href === url.href) {
    return true;
  }
  if (address === null || address.id !== row.id) {
    return false;
  }
  return address.kind === "page" || localAccountId(db, address.username) === row.account_id;
}

function namedCollection(db: Db, url: URL, domain: ConfiguredDomain): LocalCandidate | "remote" | null {
  const address = domainAddress(url, domain);
  const key = address?.id ?? localCollectionKey(url.href);
  const row =
    key === null
      ? undefined
      : db.first<LocalCandidate>(
          `SELECT c.id, c.account_id, ${collectionOwnerSql("a")} FROM collections c INDEXED BY ${COLLECTIONS_ID_INDEX}
						CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id
					WHERE c.id = ? AND c.local = 1`,
          key,
        );
  if (row !== undefined && namesLocalCollection(db, url, address, row)) {
    return row;
  }
  return onConfiguredDomain(url, domain) ? null : "remote";
}

function ownCollectionRoute(url: URL, domain: ConfiguredDomain): boolean {
  return domainAddress(url, domain) !== null;
}

function searchCandidate(query: string): URL | null {
  const url = lookedUpUrl(query);
  return url !== null && (servedCollectionAddress(url) !== null || localCollectionKey(url.href) !== null) ? url : null;
}

export function mayNameCollection(query: string): boolean {
  return searchCandidate(query) !== null;
}

// R45 (CollectionPolicy#show?)
export function shownCollection(db: Db, id: string, viewer: string | null, origin: string): Collection | null {
  const row = foundCollection(db, id);
  return row === undefined || !shown(db, row.id, viewer)
    ? null
    : (presentCollections(db, [row], viewer, origin)[0] ?? null);
}

// ResolveURLService#process_local_url and #check_collection; R45.
export const resolvedCollection = userReadOperation<
  { url: string; present: PresentInput },
  { named: boolean; collection: Collection | null }
>((db, input, { accountId: viewer }) => {
  const url = searchCandidate(input.url);
  if (url === null) {
    return { named: false, collection: null };
  }
  const domain = configuredDomain(db);
  const named = namedCollection(db, url, domain);
  const id = named === null || named === "remote" ? null : named.id;
  return {
    named: id !== null || ownCollectionRoute(url, domain),
    collection: id === null ? null : shownCollection(db, id, viewer, input.present.origin),
  };
});

// ReportService#reported_collection_ids (`@target_account.collections.find(ids)`): ActiveRecord's find counts the
// records found against the distinct ids sent.
export function reportedCollectionIds(db: Db, target: string, raw: readonly string[]): string[] | null {
  const found = db.all<{ id: string }>(
    `SELECT c.id FROM json_each(?1) w CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = w.value
		WHERE c.account_id = ?2 ORDER BY w.key`,
    JSON.stringify(raw.map((id) => storedIdOf(requestedId(id)))),
    target,
  );
  const ids = [...new Set(found.map((row) => row.id))];
  return ids.length === raw.length ? ids : null;
}

// ActivityPub::FlagSerializer#collection_uris
export function collectionUris(db: Db, ids: readonly string[]): string[] {
  return db
    .all<CollectionOwner & Pick<CollectionRow, "id" | "local" | "uri">>(
      `SELECT c.id, c.local, ${collectionOwnerSql("a")}, c.uri FROM json_each(?1) w
				CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = w.value
				CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id
			ORDER BY w.key`,
      JSON.stringify(ids),
    )
    .flatMap((row) => collectionUri(row) ?? []);
}

// ActivityPub::Activity::Flag#perform's collection_from_uri, TagManager#uri_to_resource.
export function flaggedCollections(db: Db, objects: readonly string[]): { id: string; account_id: string }[] {
  if (objects.length === 0) {
    return [];
  }
  const domain = configuredDomain(db);
  const named = objects.flatMap((uri) => {
    const url = lookedUpUrl(uri);
    const found = url === null ? "remote" : namedCollection(db, url, domain);
    return found === null ? [] : [found === "remote" ? { uri: uri.split("#")[0]! } : { id: found.id }];
  });
  const rows = db.all<{ key: number; id: string; account_id: string }>(
    `SELECT w.key, c.id, c.account_id FROM json_each(?1) w
			CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = w.value ->> '$.id'
		UNION ALL
		SELECT w.key, c.id, c.account_id FROM json_each(?1) w
			CROSS JOIN collections c INDEXED BY collections_uri ON c.uri = w.value ->> '$.uri'
		WHERE c.local = 0
		ORDER BY 1`,
    JSON.stringify(named),
  );
  const owners = new Map<string, string>();
  for (const row of rows) {
    if (!owners.has(row.id)) {
      owners.set(row.id, row.account_id);
    }
  }
  return [...owners].map(([id, account_id]) => ({ id, account_id }));
}

// ---- The collections a status tags (D26). Mastodon's ProcessLinksService and the Note's FeaturedCollection tags
// resolve them as TagManager#uri_to_resource does, here without a fetch (docs/mastodon-deviations.md, "Collections").
// The presenters apply R45 to each viewer.

function taggableId(db: Db, domain: ConfiguredDomain, id: string): string | null {
  return (
    taggableCollections(db, {
      from: `collections c INDEXED BY ${COLLECTIONS_ID_INDEX} CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
			ON a.id = c.account_id`,
      where: "c.id = ?1",
      params: [id],
      domain,
    })[0]?.id ?? null
  );
}

function taggedBy(db: Db, url: URL, domain: ConfiguredDomain, remote: () => string | null): string | null {
  const named = namedCollection(db, url, domain);
  return named === "remote" ? remote() : named === null ? null : taggableId(db, domain, named.id);
}

function collectionByStoredUri(db: Db, domain: ConfiguredDomain, uri: string): string | null {
  const row = db.first<{ id: string }>(
    "SELECT id FROM collections INDEXED BY collections_uri WHERE uri = ?1 AND local = 0",
    uri,
  );
  return row === undefined ? null : taggableId(db, domain, row.id);
}

// D26, c2a: the prefix puts the id on the link's origin, so no other server claims the URL. `local = 0` is a literal:
// the partial index serves only a statement whose terms imply its condition.
function collectionByStoredUrl(db: Db, domain: ConfiguredDomain, url: string, linked: string): string | null {
  const rows = db.all<{ id: string }>(
    `SELECT id FROM collections INDEXED BY collections_url
		WHERE url = ?1 AND uri >= ?2 AND uri < ?3 AND local = 0 LIMIT 2`,
    url,
    `${linked}/`,
    `${linked}0`,
  );
  const [row] = rows;
  return rows.length === 1 && row !== undefined ? taggableId(db, domain, row.id) : null;
}

function distinctCollections<T>(candidates: readonly T[], resolve: (candidate: T) => string | null): string[] {
  const ids: string[] = [];
  for (const candidate of candidates) {
    if (ids.length >= MAX_TAGGED_COLLECTIONS) {
      break;
    }
    const id = resolve(candidate);
    if (id !== null && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
}

// ProcessLinksService#call; D3.
export function linkedCollections(db: Db, source: string): string[] {
  const links = parseStatusText(source).segments.flatMap((segment) => {
    const url = segment.kind === "url" ? lookedUpUrl(segment.url) : null;
    return url === null ? [] : [url];
  });
  if (links.length === 0) {
    return [];
  }
  const domain = configuredDomain(db);
  return distinctCollections(links.slice(0, MAX_TAG_LINK_CANDIDATES), (url) =>
    taggedBy(
      db,
      url,
      domain,
      () => collectionByStoredUri(db, domain, url.href) ?? collectionByStoredUrl(db, domain, url.href, url.origin),
    ),
  );
}

// D3; a tag only references (b1): nothing is fetched, stored or notified from it.
export function taggedCollections(db: Db, ids: readonly string[]): string[] {
  if (ids.length === 0) {
    return [];
  }
  const domain = configuredDomain(db);
  return distinctCollections(ids, (id) => {
    const url = lookedUpUrl(id);
    return url === null ? null : taggedBy(db, url, domain, () => collectionByStoredUri(db, domain, id.split("#")[0]!));
  });
}

export function writeTaggedCollections(db: Db, statusId: string, slots: readonly string[]): void {
  const held = db
    .all<{ collection_id: string }>("SELECT collection_id FROM status_collections WHERE status_id = ?", statusId)
    .map((row) => row.collection_id);
  for (const id of held) {
    if (!slots.includes(id)) {
      db.run("DELETE FROM status_collections WHERE status_id = ? AND collection_id = ?", statusId, id);
    }
  }
  for (const id of slots) {
    if (!held.includes(id)) {
      db.run(
        `INSERT INTO status_collections (status_id, collection_id) SELECT ?1, ?2
				WHERE (SELECT count(*) FROM (SELECT 1 FROM status_collections INDEXED BY status_collections_collection
					WHERE collection_id = ?2 LIMIT ${MAX_TAGGING_STATUSES})) < ${MAX_TAGGING_STATUSES}`,
        statusId,
        id,
      );
    }
  }
}

// ---- The public page of a local collection (web-pages/collection.ts).

export function localCollectionPath(db: Db, id: string): string | null {
  const row = db.first<{ username: string }>(
    `SELECT a.username FROM collections c INDEXED BY ${COLLECTIONS_ID_INDEX}
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id
		WHERE c.id = ? AND c.local = 1`,
    id,
  );
  return row === undefined ? null : `/ap/users/${encodeURIComponent(row.username)}/collections/${id}`;
}

type PageOwner = { id: string; account: Account } | { status: "not_found" } | { status: "suspended" };

// Mastodon's CollectionsController#show, as HTML; VIS-4, R45.
export function localCollectionOf(
  db: Db,
  id: string,
  origin: string,
  owner: (accountId: string) => PageOwner,
): { collection: Collection; owner: Account } | { status: "not_found" } | { status: "suspended" } {
  const row = db.first<CollectionRow>(
    `SELECT ${COLLECTION_COLUMNS} FROM collections c INDEXED BY ${COLLECTIONS_ID_INDEX}
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id
		WHERE c.id = ? AND c.local = 1`,
    id,
  );
  if (row === undefined) {
    return { status: "not_found" };
  }
  const found = owner(row.account_id);
  if ("status" in found) {
    return found;
  }
  const [collection] = shown(db, row.id, null) ? presentCollections(db, [row], null, origin) : [];
  return collection === undefined ? { status: "not_found" } : { collection, owner: found.account };
}
