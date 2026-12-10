import {
  ACCOUNTS_ID_INDEX,
  FEATURED_TAGS_ACCOUNT_INDEX,
  FEATURED_TAGS_ID_INDEX,
  LOCAL_ACCOUNTS_ID_INDEX,
  STATUSES_ID_INDEX,
} from "../db/indexes";
import type { Db } from "../db/sql";
import { textLiteral } from "../platform/dump-literals";
import { toHex } from "../platform/hex";
import { railsBlank } from "../platform/rails-blank";
import { byteCut, presentedCountSql, statusPublishedSql } from "../platform/stored-bounds";
import { rubyStrip } from "../platform/strip";
import { acctOf, routeAccountId } from "./accounts";
import { recordOutbound } from "./activities";
import { announceFeatured } from "./actor-update";
import { availableSql, DISTRIBUTABLE_SQL } from "./audience";
import { type Credential, type Judged, unlessSuspended, userReadOperation, userWriteOperation } from "./auth";
import { allocateLocalId } from "./ids";
import { readOperation } from "./operation";
import { usernameSql } from "./profile-bounds";
import { MAX_TAG_LENGTH, TAG_NAME_BYTES } from "./status-bounds";
import { isHashtagName, MAX_HASHTAG_NAME_LENGTH } from "./status-text";
import { listedTagName, listedTagNameSql, TAG_NAME_TOO_LONG, withinTagNameBound } from "./tag-bounds";
import { normalizeTag } from "./tag-name";
import { taggedPath, taggedRouteUrl } from "./tagged-path";

// Featured hashtags (Mastodon 4.5's FeaturedTag, CreateFeaturedTagService, RemoveFeaturedTagService,
// Api::V1::FeaturedTagsController and Accounts::FeaturedTagsController). A local account's counts are kept as its
// statuses are written, as FeaturedTag#increment and #decrement keep them, so a read never counts; a remote account's
// are counted at read time over FEATURED_COUNT_WINDOW, since others write its history.

// FeaturedTag::LIMIT, and its message (featured_tags.errors.limit).
export const MAX_FEATURED_TAGS = 10;
export const FEATURED_COUNT_WINDOW = 200;
const TOO_MANY = "You have already featured the maximum number of hashtags";

// REST::FeaturedTagSerializer.
export type FeaturedTag = {
  id: string;
  name: string;
  url: string;
  statuses_count: string;
  last_status_at: string | null;
};

type FeaturedRow = {
  id: string;
  name: string;
  display_name: string;
  statuses_count: number;
  last_status_at: string | null;
  account_id: string;
  username: string;
  domain: string | null;
};

const REMOTE_COUNTED = `FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
	WHERE s.id IN (SELECT id FROM statuses WHERE account_id = f.account_id ORDER BY id DESC LIMIT ${FEATURED_COUNT_WINDOW})
		AND s.reblog_of_id IS NULL AND s.visibility IN ${DISTRIBUTABLE_SQL}
		AND EXISTS (SELECT 1 FROM status_tags t WHERE t.status_id = s.id AND t.name = f.name)`;

const LAST_STATUS_BYTES = 40;

// statuses_count's CHECK admits a TEXT or REAL of any size under INTEGER affinity, so each value is read within its
// bound whatever an import stored.
const COUNT_COLUMNS = `CASE WHEN a.domain IS NULL THEN ${presentedCountSql("f.statuses_count")}
		ELSE (SELECT count(*) ${REMOTE_COUNTED}) END AS statuses_count,
	CASE WHEN a.domain IS NULL THEN ${byteCut("f.last_status_at", LAST_STATUS_BYTES)}
		ELSE (SELECT substr(${statusPublishedSql("s")}, 1, 10) ${REMOTE_COUNTED} ORDER BY s.id DESC LIMIT 1) END AS last_status_at,
	a.id AS account_id, ${usernameSql("a.username")} AS username, a.domain`;
const FEATURED_COLUMNS = `f.id, f.name, f.display_name, ${COUNT_COLUMNS}`;
const LISTED_FEATURED_COLUMNS = `f.id, ${listedTagNameSql("f.name")} AS name, ${listedTagNameSql("f.display_name")} AS display_name,
	${COUNT_COLUMNS}`;
// RES-7
const FEATURED_FROM = `FROM featured_tags f INDEXED BY ${FEATURED_TAGS_ACCOUNT_INDEX}
	CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = f.account_id`;

// Mastodon's short_account_tag_url. Mastodon's REST::FeaturedTagSerializer builds /@username/tagged/:tag for a remote
// account too, which names a local account of the same username; Kopje names it by its address.
export function taggedUrl(origin: string, acct: string, name: string): string {
  return `${origin}${taggedPath(acct, name)}`;
}

// A URL parser reads these as dot segments, so their url would name another page. Only an import stores them.
const DOT_SEGMENT_KEYS: readonly string[] = [".", ".."];

export function listedFeaturedKey(key: string | null): string | null {
  const name = listedTagName(key);
  return name === null || DOT_SEGMENT_KEYS.includes(name) ? null : name;
}

// SQLite compares a TEXT and a BLOB as unequal, so each literal matches only a key of its class.
const ENCODER = new TextEncoder();
const DOT_SEGMENT_LITERALS = DOT_SEGMENT_KEYS.flatMap((key) => [
  textLiteral(key),
  `X'${toHex(ENCODER.encode(key))}'`,
]).join(", ");

// No function over the column, so an oversized imported key is never copied.
export function featuredKeyShownSql(column: string): string {
  return `${column} NOT IN (${DOT_SEGMENT_LITERALS})`;
}

function listedFeatured(rows: readonly FeaturedRow[]): FeaturedRow[] {
  return rows.flatMap((row) => {
    const name = listedFeaturedKey(row.name);
    const display = listedTagName(row.display_name);
    return name === null || display === null ? [] : [{ ...row, name, display_name: display }];
  });
}

function presentFeatured(row: FeaturedRow, origin: string): FeaturedTag {
  return {
    id: row.id,
    name: row.display_name,
    url: taggedUrl(origin, acctOf({ id: row.account_id, username: row.username, domain: row.domain }), row.name),
    statuses_count: String(row.statuses_count),
    // Mastodon shows the date of the newest status only (last_status_at.to_date.iso8601).
    last_status_at: row.last_status_at?.slice(0, 10) ?? null,
  };
}

// Mastodon's order(statuses_count: :desc).
export const listFeaturedTags = userReadOperation<{ present: { origin: string } }, FeaturedTag[]>(
  (db, { present }, { accountId }) =>
    listedFeatured(
      db.all<FeaturedRow>(
        `SELECT ${LISTED_FEATURED_COLUMNS} ${FEATURED_FROM} WHERE f.account_id = ? ORDER BY statuses_count DESC, f.id`,
        accountId,
      ),
    ).map((row) => presentFeatured(row, present.origin)),
);

const ACCOUNT_FEATURED_SQL = `SELECT ${LISTED_FEATURED_COLUMNS}
	FROM (SELECT id FROM featured_tags INDEXED BY featured_tags_account_id
		WHERE account_id = ?1 AND ${featuredKeyShownSql("name")} ORDER BY id LIMIT ?2) c
		CROSS JOIN featured_tags f INDEXED BY ${FEATURED_TAGS_ID_INDEX} ON f.id = c.id
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = f.account_id
	WHERE ${availableSql("?1")} ORDER BY f.id`;

// Accounts::FeaturedTagsController (@account.unavailable? ? []); AUTH-2.
export const accountFeaturedTags = readOperation<
  { id: string; present: { origin: string }; credential: Credential | null },
  Judged<FeaturedTag[] | null>
>((db, { id, present, credential }) =>
  unlessSuspended(db, credential, () => {
    const accountId = routeAccountId(db, id);
    return accountId === null ? null : accountFeaturedTagsOf(db, accountId, present.origin);
  }),
);

export function accountFeaturedTagsOf(db: Db, accountId: string, origin: string, limit = -1): FeaturedTag[] {
  return accountFeaturedRows(db, accountId, limit).map((row) => presentFeatured(row, origin));
}

export function accountFeaturedKeysOf(
  db: Db,
  accountId: string,
  origin: string,
  limit = -1,
): { featured: FeaturedTag; key: string }[] {
  return accountFeaturedRows(db, accountId, limit).map((row) => ({
    featured: presentFeatured(row, origin),
    key: row.name,
  }));
}

function accountFeaturedRows(db: Db, accountId: string, limit: number): FeaturedRow[] {
  return listedFeatured(db.all<FeaturedRow>(ACCOUNT_FEATURED_SQL, accountId, limit));
}

export type FeatureResult =
  | { status: "ok"; value: FeaturedTag }
  | { status: "invalid"; errors: string[] }
  | { status: "not_found" };

export function featuredTagNamed(db: Db, accountId: string, name: string): FeaturedRow | undefined {
  return db.first<FeaturedRow>(
    `SELECT ${FEATURED_COLUMNS} ${FEATURED_FROM} WHERE f.account_id = ? AND f.name = ?`,
    accountId,
    name,
  );
}

// FeaturedTag#validate_featured_tags_limit
export function featuresMost(db: Db, accountId: string): boolean {
  const featured = db.first<{ n: number }>(
    `SELECT count(*) AS n FROM (SELECT 1 FROM featured_tags WHERE account_id = ? AND ${featuredKeyShownSql("name")} LIMIT ?)`,
    accountId,
    MAX_FEATURED_TAGS,
  );
  return (featured?.n ?? 0) >= MAX_FEATURED_TAGS;
}

// FeaturedTag#reset_data
function insertFeatured(db: Db, accountId: string, display: string, now: number): FeaturedRow | null {
  const row = writeFeatured(db, accountId, display, now);
  if (row !== null) {
    recordFeaturedChange(db, accountId, "Add", now, (origin) => ({
      object: { type: "Hashtag", href: taggedUrl(origin, row.username, row.name), name: `#${row.display_name}` },
    }));
  }
  return row;
}

export function featurableName(display: string): boolean {
  return withinTagNameBound(display) && withinTagNameBound(normalizeTag(display));
}

// Mastodon's default order picks the newest by id.
function localCountedSql(account: string, name: string): string {
  return `SELECT c.n, (SELECT ${statusPublishedSql("p")} FROM statuses p WHERE p.id = c.last_id) AS last
	FROM (SELECT count(*) AS n, max(s.id) AS last_id FROM statuses s
		WHERE s.account_id = ${account} AND s.reblog_of_id IS NULL AND s.visibility IN ${DISTRIBUTABLE_SQL}
			AND EXISTS (SELECT 1 FROM status_tags t WHERE t.status_id = s.id AND t.name = ${name})) c`;
}

export function recountFeatured(db: Db, accountId: string, statusId: string, limit: number): void {
  db.run(
    `UPDATE featured_tags SET (statuses_count, last_status_at) =
			(SELECT n, last FROM (${localCountedSql("?1", "featured_tags.name")}))
		WHERE account_id = ?1
			AND name IN (SELECT name FROM status_tags WHERE status_id = ?2 ORDER BY name LIMIT ?3)`,
    accountId,
    statusId,
    limit,
  );
}

// FeaturedTag#reset_data
export function writeFeatured(db: Db, accountId: string, display: string, now: number): FeaturedRow | null {
  if (!featurableName(display)) {
    return null;
  }
  const name = normalizeTag(display);
  const local = db.first("SELECT 1 AS x FROM local_accounts WHERE account_id = ?", accountId) !== undefined;
  const counted = !local
    ? undefined
    : db.first<{ n: number; last: string | null }>(localCountedSql("?1", "?2"), accountId, name);
  db.run(
    `INSERT INTO featured_tags (id, account_id, name, display_name, statuses_count, last_status_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
    allocateLocalId(db, now),
    accountId,
    name,
    display,
    counted?.n ?? 0,
    counted?.last ?? null,
    new Date(now).toISOString(),
  );
  const row = featuredTagNamed(db, accountId, name);
  if (row === undefined) {
    throw new Error("the featured hashtag was not written");
  }
  return row;
}

// FeaturedTag's `name.strip.delete_prefix('#')`, stripped as Ruby strips.
export function displayName(name: string): string {
  return rubyStrip(name).replace(/^#/, "");
}

// CreateFeaturedTagService with a name, FeaturedTag's validations with Rails' messages. Mastodon finds an existing one
// by the name as written, so the same hashtag under another spelling fails the uniqueness validation.
export const createFeaturedTag = userWriteOperation<
  { name: string; now: number; present: { origin: string } },
  FeatureResult
>((db, input, { accountId }) => {
  const display = displayName(input.name);
  const name = normalizeTag(display);
  // FeaturedTag's presence and allow_blank, both Rails' blank?.
  const blank = railsBlank(display);
  if (!blank && !featurableName(display)) {
    return { status: "invalid", errors: [TAG_NAME_TOO_LONG] };
  }
  const existing = blank ? undefined : featuredTagNamed(db, accountId, name);
  if (existing !== undefined && existing.display_name === display) {
    return { status: "ok", value: presentFeatured(existing, input.present.origin) };
  }
  const errors: string[] = [];
  if (blank) {
    errors.push("Name can't be blank");
  } else if (!isHashtagName(display) || name === "") {
    errors.push("Name is invalid");
  }
  if (existing !== undefined) {
    errors.push("Tag has already been taken");
  }
  if (featuresMost(db, accountId)) {
    errors.push(TOO_MANY);
  }
  if (errors.length > 0) {
    return { status: "invalid", errors };
  }
  const row = insertFeatured(db, accountId, display, input.now);
  return row === null
    ? { status: "invalid", errors: [TAG_NAME_TOO_LONG] }
    : { status: "ok", value: presentFeatured(row, input.present.origin) };
});

// NFKC expands a hashtag name at most 18-fold (U+FDFA), so no peer holds a longer spelling from Kopje
// (test/featured-remove-bound.test.ts).
export const REMOVE_SPELLING_UNITS = MAX_HASHTAG_NAME_LENGTH * 18;
export const REMOVE_SPELLING_BYTES = 3 * REMOVE_SPELLING_UNITS;

type RemovalRow = { id: string; key: string | null; spelling: ArrayBuffer | null; username: string };

// RES-2: octet_length is answered from the record header without loading the value.
function removalSql(index: string, where: string): string {
  return `SELECT f.id,
		CASE WHEN octet_length(f.name) <= ${TAG_NAME_BYTES} AND length(f.name) <= ${MAX_TAG_LENGTH} THEN hex(f.name) END AS key,
		CASE WHEN octet_length(f.display_name) <= ${REMOVE_SPELLING_BYTES} THEN CAST(f.display_name AS BLOB) END AS spelling,
		${usernameSql("a.username")} AS username
	FROM featured_tags f INDEXED BY ${index}
	CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = f.account_id
	WHERE ${where}`;
}

const STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function removalSpelling(bytes: ArrayBuffer | null): string | null {
  if (bytes === null) {
    return null;
  }
  let spelling: string;
  try {
    spelling = STRICT.decode(bytes);
  } catch {
    return null;
  }
  return spelling.length <= REMOVE_SPELLING_UNITS && !spelling.includes("\0") ? spelling : null;
}

// RemoveFeaturedTagService
export const deleteFeaturedTag = userWriteOperation<{ id: string; now: number }, boolean>(
  (db, { id, now }, { accountId }) => {
    const row = db.first<RemovalRow>(
      removalSql(FEATURED_TAGS_ID_INDEX, "f.id = ?1 AND f.account_id = ?2"),
      id,
      accountId,
    );
    if (row === undefined) {
      return false;
    }
    removeFeatured(db, accountId, row, now);
    return true;
  },
);

// Mastodon's receiver removes the featured tag whose tag is the normalized name (FeaturedTag.by_name).
function removeFeatured(db: Db, accountId: string, row: RemovalRow, now: number): void {
  db.run("DELETE FROM featured_tags WHERE id = ?", row.id);
  const spelling = removalSpelling(row.spelling);
  if (spelling === null) {
    return;
  }
  const presented = normalizeTag(spelling);
  if (
    presented !== "" &&
    db.first(
      `SELECT 1 AS x FROM featured_tags INDEXED BY ${FEATURED_TAGS_ACCOUNT_INDEX}
			WHERE account_id = ?1 AND name = ?2 LIMIT 1`,
      accountId,
      presented,
    ) !== undefined
  ) {
    return;
  }
  recordFeaturedChange(db, accountId, "Remove", now, (origin) => {
    // Mastodon's and Kopje's receivers read the name alone (remove.rb).
    const key = listedFeaturedKey(row.key);
    const href = key === null ? undefined : taggedRouteUrl(origin, row.username, key);
    if (href !== undefined) {
      return { object: { type: "Hashtag", href, name: `#${spelling}` } };
    }
    const member =
      presented !== "" && withinTagNameBound(presented) ? taggedRouteUrl(origin, row.username, presented) : undefined;
    return { object: { type: "Hashtag", name: `#${spelling}` }, member };
  });
}

// CreateFeaturedTagService with a tag
export function featureTag(
  db: Db,
  accountId: string,
  display: string,
  now: number,
): { status: "ok" } | { status: "invalid"; errors: string[] } {
  if (!featurableName(display)) {
    return { status: "invalid", errors: [TAG_NAME_TOO_LONG] };
  }
  if (featuredTagNamed(db, accountId, normalizeTag(display)) !== undefined) {
    return { status: "ok" };
  }
  if (featuresMost(db, accountId)) {
    return { status: "invalid", errors: [TOO_MANY] };
  }
  return insertFeatured(db, accountId, display, now) === null
    ? { status: "invalid", errors: [TAG_NAME_TOO_LONG] }
    : { status: "ok" };
}

// RemoveFeaturedTagService with a tag
export function unfeatureTag(db: Db, accountId: string, name: string, now: number): void {
  const row = db.first<RemovalRow>(
    removalSql(FEATURED_TAGS_ACCOUNT_INDEX, "f.account_id = ?1 AND f.name = ?2"),
    accountId,
    name,
  );
  if (row !== undefined) {
    removeFeatured(db, accountId, row, now);
  }
}

// ActivityPub::AddSerializer and RemoveSerializer with a FeaturedTag, sent as ActivityPub::AccountRawDistributionWorker
// sends it; Mastodon's Add and Remove match the target against the actor's `featured`. ID-5.
function recordFeaturedChange(
  db: Db,
  accountId: string,
  type: "Add" | "Remove",
  now: number,
  hashtag: (origin: string) => { object: FeaturedHashtag; member?: string | undefined },
): void {
  const actor = db.first<{ uri: string }>("SELECT uri FROM accounts WHERE id = ?", accountId)?.uri;
  if (actor === undefined) {
    return;
  }
  // Servers that stored the actor before it published its featured collection match the target against nothing.
  announceFeatured(db, accountId, now);
  const { object, member } = hashtag(new URL(actor).origin);
  recordOutbound(
    db,
    accountId,
    featuredChangeEnvelope(actor, `${actor}#featured_tags/${allocateLocalId(db, now)}`, type, object),
    now,
    member === undefined ? {} : { member },
  );
}

type FeaturedHashtag = { type: "Hashtag"; href?: string; name: string };

export function featuredChangeEnvelope(actor: string, id: string, type: "Add" | "Remove", object: FeaturedHashtag) {
  return {
    activity: {
      "@context": ["https://www.w3.org/ns/activitystreams", { Hashtag: "as:Hashtag" }],
      id,
      type,
      actor,
      target: `${actor}/collections/featured`,
      object,
    },
    audience: { followers: true, accounts: [] },
  };
}

// ---- Counts (FeaturedTag#visible_tagged_account_statuses: distributable_visibility).

// RES-7
export type FeaturedOfStatus = { accountId: string; publishedAt: string; id: string; names: string[] };

export function featuredOfStatus(db: Db, statusId: string): FeaturedOfStatus | null {
  const status = db.first<{ account_id: string; published_at: string; counted: number }>(
    `SELECT s.account_id, ${statusPublishedSql("s")} AS published_at, s.reblog_of_id IS NULL AND s.visibility IN ${DISTRIBUTABLE_SQL} AS counted
		FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
		CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = s.account_id WHERE s.id = ?`,
    statusId,
  );
  if (status === undefined || status.counted !== 1) {
    return null;
  }
  const names = db
    .all<{ name: string }>(
      `SELECT t.name FROM featured_tags f INDEXED BY ${FEATURED_TAGS_ACCOUNT_INDEX}
			CROSS JOIN status_tags t INDEXED BY sqlite_autoindex_status_tags_1 ON t.status_id = ?1 AND t.name = f.name
			WHERE f.account_id = ?2 ORDER BY f.name`,
      statusId,
      status.account_id,
    )
    .map((row) => row.name);
  return { accountId: status.account_id, publishedAt: status.published_at, id: statusId, names };
}

// ProcessHashtagsService#update_featured_tags!
export function countFeaturedTags(db: Db, statusId: string, before: FeaturedOfStatus | null): void {
  const after = featuredOfStatus(db, statusId);
  if (after === null) {
    return;
  }
  const previous = new Set(before?.names ?? []);
  const current = new Set(after.names);
  const added = after.names.filter((name) => !previous.has(name));
  const removed = [...previous].filter((name) => !current.has(name));
  if (added.length > 0) {
    // Mastodon sets last_status_at to the status's time even when it is older than the newest with the hashtag; Kopje
    // keeps the newest.
    db.run(
      `UPDATE featured_tags INDEXED BY ${FEATURED_TAGS_ACCOUNT_INDEX} SET statuses_count = statuses_count + 1,
				last_status_at = max(coalesce(last_status_at, ''), ?3)
			WHERE account_id = ?1 AND name IN (SELECT value FROM json_each(?2))`,
      after.accountId,
      JSON.stringify(added),
      after.publishedAt,
    );
  }
  decrement(db, { ...after, names: removed });
}

// FeaturedTag#decrement
function decrement(db: Db, status: FeaturedOfStatus): void {
  if (status.names.length === 0) {
    return;
  }
  db.run(
    `UPDATE featured_tags INDEXED BY ${FEATURED_TAGS_ACCOUNT_INDEX} SET statuses_count = max(statuses_count - 1, 0),
			last_status_at = CASE
				WHEN statuses_count <= 1 THEN NULL
				WHEN last_status_at > ?3 THEN last_status_at
				ELSE (SELECT ${statusPublishedSql("s")} FROM statuses s
					WHERE s.account_id = ?1 AND s.id <> ?4 AND s.reblog_of_id IS NULL AND s.visibility IN ${DISTRIBUTABLE_SQL}
						AND EXISTS (SELECT 1 FROM status_tags t WHERE t.status_id = s.id AND t.name = featured_tags.name)
					ORDER BY s.id DESC LIMIT 1)
			END
		WHERE account_id = ?1 AND name IN (SELECT value FROM json_each(?2))`,
    status.accountId,
    JSON.stringify(status.names),
    status.publishedAt,
    status.id,
  );
}
