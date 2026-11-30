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
import { taggedPath, taggedRouteSafe } from "./tagged-path";

// Featured hashtags (Mastodon 4.5's FeaturedTag, CreateFeaturedTagService and RemoveFeaturedTagService,
// Api::V1::FeaturedTagsController and Accounts::FeaturedTagsController). A local account features up to
// MAX_FEATURED_TAGS hashtags on its profile; each shows how many of the account's public and unlisted statuses carry
// it and when the newest was published. Those two are kept as the account's statuses are written and edited
// (countFeaturedTags), as FeaturedTag#increment and #decrement keep them, and counted again as a deleted status's
// hashtags go (recountFeatured, in its job: inbox.ts deleteStatusBatch), so a read never counts.
// Featuring or unfeaturing sends the account's followers an Add or a Remove of the Hashtag (CreateFeaturedTagService,
// RemoveFeaturedTagService), and the actor's featuredTags collection lists them (federation.ts). A remote account's
// featured hashtags are learned into the same rows (remote-collections.ts) and shown by the same read, but its counts
// are not kept: others write its history, so the read counts its newest FEATURED_COUNT_WINDOW statuses instead.

// FeaturedTag::LIMIT, and its message (featured_tags.errors.limit).
export const MAX_FEATURED_TAGS = 10;
// The newest statuses of a remote account Kopje holds that a read of its featured hashtags counts.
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

// A remote account's statuses within its window that count for the featured hashtag `f`: its newest
// FEATURED_COUNT_WINDOW (by statuses_account) that are public or unlisted originals with the hashtag, each a key lookup.
// A read shows at most MAX_FEATURED_TAGS of an account, so it reads at most that many windows.
const REMOTE_COUNTED = `FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
	WHERE s.id IN (SELECT id FROM statuses WHERE account_id = f.account_id ORDER BY id DESC LIMIT ${FEATURED_COUNT_WINDOW})
		AND s.reblog_of_id IS NULL AND s.visibility IN ${DISTRIBUTABLE_SQL}
		AND EXISTS (SELECT 1 FROM status_tags t WHERE t.status_id = s.id AND t.name = f.name)`;

// The most UTF-8 bytes of a stored time a read takes: the 10 code points of its date (presentFeatured), 4 bytes each.
const LAST_STATUS_BYTES = 40;

// A local account's counts as they are kept, each read within its bound whatever an import stored (statuses_count's
// CHECK admits a TEXT or REAL of any size under INTEGER affinity): the count by presentedCountSql (an integer from 0 to
// MAX_ACCOUNT_COUNT, else 0), the time by byteCut to LAST_STATUS_BYTES of its raw bytes (an import may hold any size,
// or malformed UTF-8; presentFeatured cuts the decoded date). A remote account's counted at read time over its
// window, its time the date of statusPublishedSql. A list reads the names as listedTagNameSql keys (LISTED_FEATURED_COLUMNS) and leaves out a row either fails
// (an import's).
const COUNT_COLUMNS = `CASE WHEN a.domain IS NULL THEN ${presentedCountSql("f.statuses_count")}
		ELSE (SELECT count(*) ${REMOTE_COUNTED}) END AS statuses_count,
	CASE WHEN a.domain IS NULL THEN ${byteCut("f.last_status_at", LAST_STATUS_BYTES)}
		ELSE (SELECT substr(${statusPublishedSql("s")}, 1, 10) ${REMOTE_COUNTED} ORDER BY s.id DESC LIMIT 1) END AS last_status_at,
	a.id AS account_id, ${usernameSql("a.username")} AS username, a.domain`;
const FEATURED_COLUMNS = `f.id, f.name, f.display_name, ${COUNT_COLUMNS}`;
const LISTED_FEATURED_COLUMNS = `f.id, ${listedTagNameSql("f.name")} AS name, ${listedTagNameSql("f.display_name")} AS display_name,
	${COUNT_COLUMNS}`;
// The account's featured hashtags through their (account_id, name) key, then the account by id (RES-7).
const FEATURED_FROM = `FROM featured_tags f INDEXED BY ${FEATURED_TAGS_ACCOUNT_INDEX}
	CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = f.account_id`;

// The URL of the account's statuses with the hashtag (Mastodon's short_account_tag_url): its profile, tagged. `acct` is
// the account's as presented (acctOf): a remote account's is named by its address (/@username@domain/tagged/:tag,
// Mastodon's account_with_domain route, `<id>@handle.invalid` for an invalidated handle), which the web answers with a
// redirect to its profile; Mastodon's REST::FeaturedTagSerializer builds /@username/tagged/:tag for it too, which
// names a local account of the same username.
export function taggedUrl(origin: string, acct: string, name: string): string {
  return `${origin}${taggedPath(acct, name)}`;
}

// The stored keys no featured list shows and no Remove names by href (removeFeatured): `.` and `..`, which only an
// import stores and whose url (taggedUrl) a URL parser reads as a dot segment, so it would name another page.
const DOT_SEGMENT_KEYS: readonly string[] = [".", ".."];

// The stored key of a featured hashtag as every list of them reads it (the API, the Featured tab, the actor's
// featuredTags): listedTagName's, or null also for a DOT_SEGMENT_KEYS key.
export function listedFeaturedKey(key: string | null): string | null {
  const name = listedTagName(key);
  return name === null || DOT_SEGMENT_KEYS.includes(name) ? null : name;
}

// The SQL literals of DOT_SEGMENT_KEYS in both storage classes an import may hold them in: each as TEXT and as a BLOB
// of its UTF-8 bytes. SQLite compares a TEXT and a BLOB as unequal, so each literal matches only a key of its class.
const ENCODER = new TextEncoder();
const DOT_SEGMENT_LITERALS = DOT_SEGMENT_KEYS.flatMap((key) => [
  textLiteral(key),
  `X'${toHex(ENCODER.encode(key))}'`,
]).join(", ");

// listedFeaturedKey's dot rule in SQL: whether `column` is not exactly a DOT_SEGMENT_KEYS key, TEXT or BLOB, compared
// with literals and no function over the column, so an oversized imported key is never copied (its bound is judged
// after the LIMIT, by the list's projection). A capped read (ACCOUNT_FEATURED_SQL) and the quota (featuresMost) apply
// it, so such a row takes no slot; an account's keys are unique, so a capped read's index seek visits at most four
// candidates past its `limit` (the two keys in each class). Any other key passes it: a `.` followed by NUL (decoded
// with its NUL) and malformed bytes (which fail decoding) are refused by listedTagName after the LIMIT, as every other
// key the list bound refuses.
export function featuredKeyShownSql(column: string): string {
  return `${column} NOT IN (${DOT_SEGMENT_LITERALS})`;
}

// The rows of a list (LISTED_FEATURED_COLUMNS) with their names decoded, those listedFeaturedKey and the list bound
// refuse left out.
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

// GET /api/v1/featured_tags: the viewer's featured hashtags, the most used first (order(statuses_count: :desc)), ranked
// by the count as it presents it (the output column statuses_count, COUNT_COLUMNS), then by id.
export const listFeaturedTags = userReadOperation<{ present: { origin: string } }, FeaturedTag[]>(
  (db, { present }, { accountId }) =>
    listedFeatured(
      db.all<FeaturedRow>(
        `SELECT ${LISTED_FEATURED_COLUMNS} ${FEATURED_FROM} WHERE f.account_id = ? ORDER BY statuses_count DESC, f.id`,
        accountId,
      ),
    ).map((row) => presentFeatured(row, present.origin)),
);

// An account's featured hashtags in id order (?1 the account), the first ?2 of them (-1: every one), read through
// featured_tags_account_id (migration 0078) before the hashtags' rows and the account are joined, so a read stops
// after ?2 rows; availability and the names' bound are judged outside that LIMIT, the dot keys inside it
// (featuredKeyShownSql), so they take no slot: for a nonnegative ?2 a read returns at most ?2 rows and its index seek
// visits at most ?2 + 4 candidates (MAX_FEATURED_TAGS + 4 for a page); the API's -1 reads every row.
const ACCOUNT_FEATURED_SQL = `SELECT ${LISTED_FEATURED_COLUMNS}
	FROM (SELECT id FROM featured_tags INDEXED BY featured_tags_account_id
		WHERE account_id = ?1 AND ${featuredKeyShownSql("name")} ORDER BY id LIMIT ?2) c
		CROSS JOIN featured_tags f INDEXED BY ${FEATURED_TAGS_ID_INDEX} ON f.id = c.id
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = f.account_id
	WHERE ${availableSql("?1")} ORDER BY f.id`;

// GET /api/v1/accounts/:id/featured_tags: an account's featured hashtags, to anyone, none for an account that is not
// available (Accounts::FeaturedTagsController: @account.unavailable? ? []). Null for an unknown account. A suspended
// owner of the token sent is refused first (AUTH-2's anonymous routes).
export const accountFeaturedTags = readOperation<
  { id: string; present: { origin: string }; credential: Credential | null },
  Judged<FeaturedTag[] | null>
>((db, { id, present, credential }) =>
  unlessSuspended(db, credential, () => {
    const accountId = routeAccountId(db, id);
    return accountId === null ? null : accountFeaturedTagsOf(db, accountId, present.origin);
  }),
);

// The featured hashtags of the account `accountId` as accountFeaturedTags shows them, in its order
// (ACCOUNT_FEATURED_SQL). With `limit` (a public page's MAX_FEATURED_TAGS, within which every writer keeps an account;
// the API passes -1, every row), the first `limit` rows only: for a nonnegative `limit`, at most `limit` returned and
// at most `limit + 4` candidates visited in the index seek (featuredKeyShownSql), whatever an import holds.
export function accountFeaturedTagsOf(db: Db, accountId: string, origin: string, limit = -1): FeaturedTag[] {
  return accountFeaturedRows(db, accountId, limit).map((row) => presentFeatured(row, origin));
}

// The same featured hashtags, each with its stored key decoded (featured_tags.name), the name that builds its url.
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

// The account's featured hashtag of the normalized name, if any.
export function featuredTagNamed(db: Db, accountId: string, name: string): FeaturedRow | undefined {
  return db.first<FeaturedRow>(
    `SELECT ${FEATURED_COLUMNS} ${FEATURED_FROM} WHERE f.account_id = ? AND f.name = ?`,
    accountId,
    name,
  );
}

// Whether the account features MAX_FEATURED_TAGS hashtags already (FeaturedTag#validate_featured_tags_limit), counting
// no further than that, and not counting a dot key no list shows (featuredKeyShownSql).
export function featuresMost(db: Db, accountId: string): boolean {
  const featured = db.first<{ n: number }>(
    `SELECT count(*) AS n FROM (SELECT 1 FROM featured_tags WHERE account_id = ? AND ${featuredKeyShownSql("name")} LIMIT ?)`,
    accountId,
    MAX_FEATURED_TAGS,
  );
  return (featured?.n ?? 0) >= MAX_FEATURED_TAGS;
}

// Features the hashtag `display` (a valid hashtag name) for the account: the row, with its counts read from the
// account's statuses as FeaturedTag#reset_data reads them, and the Add its followers are sent. The caller has checked
// that it is not featured yet and that the account may feature one more (featuresMost).
function insertFeatured(db: Db, accountId: string, display: string, now: number): FeaturedRow | null {
  const row = writeFeatured(db, accountId, display, now);
  if (row !== null) {
    recordFeaturedChange(db, accountId, "Add", now, (origin) => ({
      object: { type: "Hashtag", href: taggedUrl(origin, row.username, row.name), name: `#${row.display_name}` },
    }));
  }
  return row;
}

// Whether a featured hashtag of the spelling `display` is within the list bound, its spelling and its normalized name
// both (withinTagNameBound): the one acceptance rule of every featured write, local or remote.
export function featurableName(display: string): boolean {
  return withinTagNameBound(display) && withinTagNameBound(normalizeTag(display));
}

// A local account's count of the hashtag `name` (n) and the time of the newest status counted (last): the account's
// (`account`) public and unlisted originals with the hashtag, the newest by id as Mastodon's default order picks it.
// A walk of the account's own statuses.
function localCountedSql(account: string, name: string): string {
  return `SELECT c.n, (SELECT ${statusPublishedSql("p")} FROM statuses p WHERE p.id = c.last_id) AS last
	FROM (SELECT count(*) AS n, max(s.id) AS last_id FROM statuses s
		WHERE s.account_id = ${account} AND s.reblog_of_id IS NULL AND s.visibility IN ${DISTRIBUTABLE_SQL}
			AND EXISTS (SELECT 1 FROM status_tags t WHERE t.status_id = s.id AND t.name = ${name})) c`;
}

// The local account's featured hashtags among the first `limit` hashtags of its status `statusId` (by name), counted
// again (localCountedSql): a deleted status's job, before it takes those hashtags off the status (inbox.ts
// deleteStatusBatch), the status hidden and so counted no more. One probe of featured_tags (account_id, name) per
// hashtag, and a row written for each the account features.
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

// The row of a featured hashtag `display` (a valid hashtag name) of any account, local or remote: a local account's
// with its counts read from its statuses as FeaturedTag#reset_data reads them; a remote account's without (the read
// counts them). Nothing is sent. The caller has checked that the account does not feature it yet. Null, with nothing
// written, for a name featurableName refuses.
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

// FeaturedTag's normalization of a name (`name.strip.delete_prefix('#')`): stripped as Ruby strips (rubyStrip), then
// one leading # dropped.
export function displayName(name: string): string {
  return rubyStrip(name).replace(/^#/, "");
}

// POST /api/v1/featured_tags (CreateFeaturedTagService with a name): the featured hashtag of that name if the account
// already features it under the same spelling, else a new one, with FeaturedTag's validations in its order and with
// Rails' messages. Mastodon finds an existing one by the name as written, so the same hashtag under another spelling
// fails the uniqueness validation of its tag.
export const createFeaturedTag = userWriteOperation<
  { name: string; now: number; present: { origin: string } },
  FeatureResult
>((db, input, { accountId }) => {
  const display = displayName(input.name);
  const name = normalizeTag(display);
  // Refused before an existing row is looked at, so an imported row past the bound answers the same.
  // FeaturedTag's presence of the name and its format's allow_blank, both Rails' blank? (railsBlank).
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

// The longest spelling of a featured hashtag a Remove names, in UTF-16 code units: the longest a released writer sent in
// an Add (MAX_HASHTAG_NAME_LENGTH code units of a hashtag name, which NFKC expands at most 18-fold, U+FDFA, before
// featurableName bound it), so no peer holds a longer one from Kopje. Its Remove stays within DELIVERY_BYTES
// (test-node/featured-remove-bound.test.ts).
export const REMOVE_SPELLING_UNITS = MAX_HASHTAG_NAME_LENGTH * 18;
// The UTF-8 bytes of such a spelling at most (a UTF-16 code unit is at most 3 bytes): the removal read's prefilter.
export const REMOVE_SPELLING_BYTES = 3 * REMOVE_SPELLING_UNITS;

// A featured hashtag as its removal reads it (removalSql): its key as a listedTagNameSql-like hex within the list bound
// (else NULL), its spelling's bytes within REMOVE_SPELLING_BYTES (else NULL), and its account's username as presented.
type RemovalRow = { id: string; key: string | null; spelling: ArrayBuffer | null; username: string };

// The removal read through `index`, which the caller's WHERE seeks: each name measured by octet_length, which SQLite
// answers from the record header without loading the value, and loaded only within its bound, so an imported value of
// any size never crosses into the Worker (RES-2). The key is judged after by listedFeaturedKey, the spelling by
// removalSpelling: the SQL only prefilters.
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

// The spelling a Remove names, or null when none is sent: past REMOVE_SPELLING_UNITS, not well-formed UTF-8, or holding
// a NUL, as no released writer sent in an Add.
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

// DELETE /api/v1/featured_tags/:id (RemoveFeaturedTagService): the viewer's own only; a Remove to their followers.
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

// Deletes the featured hashtag and records its Remove, unless its spelling is one no Add named (removalSpelling) or
// another featured hashtag of the account still presents the same hashtag to a peer: Mastodon's receiver removes the
// featured tag whose tag is the normalized name (FeaturedTag.by_name), and every writer stores that as the key, so a
// probe of (account_id, name) finds it (migration 0019 drops the same duplicate Remove).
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
			WHERE account_id = ?1 AND name = ?2 AND id <> ?3 LIMIT 1`,
      accountId,
      presented,
      row.id,
    ) !== undefined
  ) {
    return;
  }
  recordFeaturedChange(db, accountId, "Remove", now, (origin) => {
    // The href only for a key a list shows, whose url keeps the tagged route's shape; otherwise the Hashtag goes by
    // its name alone, which is all Mastodon's and Kopje's receivers read (remove.rb), under the subject an Add of the
    // same hashtag has (OutboundOptions.member), so either supersedes the other.
    const key = listedFeaturedKey(row.key);
    if (key !== null && taggedRouteSafe(origin, row.username, key)) {
      return { object: { type: "Hashtag", href: taggedUrl(origin, row.username, key), name: `#${spelling}` } };
    }
    const member =
      presented !== "" && withinTagNameBound(presented) && taggedRouteSafe(origin, row.username, presented)
        ? taggedUrl(origin, row.username, presented)
        : undefined;
    return { object: { type: "Hashtag", name: `#${spelling}` }, member };
  });
}

// POST /api/v1/tags/:id/feature (CreateFeaturedTagService with a tag): features the hashtag `display` (a valid name)
// unless the account already does.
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

// POST /api/v1/tags/:id/unfeature (RemoveFeaturedTagService with a tag): nothing when it is not featured.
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

// The Add or Remove of a featured hashtag (ActivityPub::AddSerializer and RemoveSerializer with a FeaturedTag): the
// Hashtag (ActivityPub::HashtagSerializer: its name with a #, and the account's statuses with it) added to or removed
// from the collection Mastodon names as the target, the actor's featured collection, which Mastodon's
// ActivityPub::Activity::Add and Remove match against the actor's `featured`. Mastodon's has no id; Kopje's carries
// one, as every activity it records does. The href is on the actor's origin, as the Note's hashtags are (ID-5). Sent to
// the followers, as ActivityPub::AccountRawDistributionWorker sends it. `hashtag` builds the Hashtag on the actor's
// origin, and the delivery subject of one without an href (OutboundOptions.member).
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

export type FeaturedHashtag = { type: "Hashtag"; href?: string; name: string };

// The envelope recordFeaturedChange records: the activity `id` of `type` by `actor` about `object`, to the followers.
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

// ---- Counts. A status counts for a featured hashtag of its author when it is an original (not a boost), public or
// unlisted, and carries the hashtag (FeaturedTag#visible_tagged_account_statuses: distributable_visibility).

// The status's author, its publication time, and the names of its hashtags its author features, if it counts (none
// when it does not, or when its author features none of them). The names are read from the author's featured
// hashtags, each sought among the status's by key, so a status of many hashtags costs no more (RES-7). Kopje's writers
// keep a local account within MAX_FEATURED_TAGS (featuresMost); no stored bound does, so an imported account's
// read is one key lookup per hashtag it features. A remote author's counts are not kept (the read counts
// them), so its statuses count for none here.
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

// After the hashtags of a status were written (a post, an edit): the featured hashtags it gained count it, those it
// lost no longer do (ProcessHashtagsService#update_featured_tags!). `before` is featuredOfStatus before the write.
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
    // FeaturedTag#increment. Mastodon sets last_status_at to the status's time even when the status is older than
    // the newest with the hashtag (an edit adding it to an old status); Kopje keeps the newest.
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

// FeaturedTag#decrement for the status's featured hashtags `names`: one less, and when no other status with the
// hashtag is newer, the time of the newest left, found by walking the account's statuses from the newest and leaving
// out this one (the work Mastodon also does there), so another status published at the same time still counts. The last
// one leaves the count at zero and no time.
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
