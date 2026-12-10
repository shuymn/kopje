import { selectSql } from "../db/columns";
import { ACCOUNTS_ID_INDEX, LOCAL_ACCOUNTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { DEFAULT_AVATAR, DEFAULT_HEADER } from "../platform/brand-assets";
import { normalizeDomain, parseAddress } from "../platform/domain-name";
import { boundedHref, httpUrl } from "../platform/http-url";
import { ACTOR_URI_LIMIT, isRemoteUsername, isRouteUsername, withinIdentityBound } from "../platform/identity-bounds";
import { railsBlank } from "../platform/rails-blank";
import {
  ACCOUNT_EMOJIS_BYTES,
  attributionDomainsSql,
  cutCodePoints,
  isIsoTime,
  MAX_FIELD_NAME,
  MAX_FIELD_VALUE,
  MAX_FIELDS,
  presentedAttributionDomains,
  presentedCountSql,
  presentedDisplayName,
  presentedNote,
  presentedProfileDescription,
  REMOTE_VERIFIED_SHOWN,
  sqliteLength,
} from "../platform/stored-bounds";
import { rubyStrip } from "../platform/strip";
import { sanitizeRemoteHtml } from "../security/html";
import {
  ACCOUNT_COLUMN_MAP,
  FIELD_NAME_LIMIT,
  FIELD_VALUE_RAW_LIMIT,
  LOCAL_ROW_JOIN,
  MOVED_ACCOUNT_COLUMNS,
  MOVED_CREATED_AT_LIMIT,
  MOVED_DISPLAY_NAME_LIMIT,
  MOVED_EMOJIS_BYTES,
  MOVED_LAST_STATUS_AT_LIMIT,
  MOVED_URL_LIMIT,
  REMOTE_FIELDS_BYTES,
  remoteAttachmentSql,
} from "./account-columns";
import { adminAccountIdOnce } from "./admin-authority";
import { admit, type Admitted, admittedPage, ANSWER_BYTES, ARRAY_ANSWER_BYTES, jsonBytes } from "./answer-budget";
import {
  accountSearchListedSql,
  activeMuteJoinSql,
  availableJoinedSql,
  availableSql,
  blocksSql,
  domainBlocksSql,
  filteredForSql,
  findableBySql,
  followListedSql,
  followListsShownSql,
  foundSql,
  hidesCollectionsSql,
  isBotActorType,
  movedTargetShownSql,
  presentedMediaRejectedSql,
  type QuotePolicyName,
  type ViewerContext,
  type FeatureApproval,
  featureApprovalReads,
  featurePolicyKeys,
} from "./audience";
import {
  type Credential,
  type Judged,
  localRole,
  optionalUserReadOperation,
  OWNER_ROLE,
  refuseSuspended,
  type Role,
  unlessSuspended,
  userReadOperation,
  userWriteOperation,
} from "./auth";
import { type CustomEmoji, emojiCacheOf, presentEmojis, referencedEmojis } from "./custom-emojis";
import type { FeaturedTag } from "./featured-tags";
import { remoteFieldLink } from "./field-verification";
import { readOperation } from "./operation";
import { htmlToPlainText } from "./plain-text";
import {
  actorUriSql,
  DISPLAY_NAME_LIMIT,
  PROFILE_URL_LIMIT,
  remoteAccountUrl,
  USERNAME_LIMIT,
  usernameSql,
} from "./profile-bounds";
import { type CachedImages, cachedImagesOf, cachedImageUrls } from "./remote-media";
import { queryTerms } from "./search-text";
import { linkHtml, renderFieldValue } from "./status-text";
import { edgeRangeSql, readWindow, singleWindow, type Window, windowJson, windowPage } from "./windows";

// Accounts as the Mastodon API (4.0.2) shows them: the presenter and the account and relationship operations. An
// account is named by its API id or its legacy id (accounts.legacy_id); ids are TEXT, never read as numbers.

// The Worker sends the origin alone (PresentInput); the Store adds the viewer it judged the token to be, so a caller
// cannot present for another account. `page`: a public page's presentation, whose statuses read no tagged_collections.
export type Present = { origin: string; viewerId: string | null; page?: true };

export type PresentInput = Pick<Present, "origin" | "page">;

export function presentFor(input: PresentInput, viewerId: string | null): Present {
  return { origin: input.origin, viewerId };
}

export type Account = {
  id: string;
  username: string;
  acct: string;
  display_name: string;
  locked: boolean;
  bot: boolean;
  discoverable: boolean | null;
  indexable: boolean;
  group: boolean;
  created_at: string;
  note: string;
  url: string;
  uri: string;
  avatar: string;
  avatar_static: string;
  avatar_description: string;
  header: string;
  header_static: string;
  header_description: string;
  followers_count: number;
  following_count: number;
  statuses_count: number;
  last_status_at: string | null;
  // null for a remote account Kopje has not learned it of.
  hide_collections: boolean | null;
  // Presented as stored, also while unavailable, as Mastodon does; Kopje's pages and timelines do not honour them.
  show_media: boolean;
  show_media_replies: boolean;
  show_featured: boolean;
  emojis: CustomEmoji[];
  fields: Field[];
  // Mastodon's `if: :local?`; always false, as Kopje has no such setting.
  noindex?: boolean;
  roles?: AccountRole[];
  suspended?: true;
  // REST::AccountSerializer#feature_approval, from the row as Mastodon reads it, also while unavailable.
  feature_approval: { automatic: string[]; manual: string[]; current_user: FeatureApproval };
  invalid_handle?: true;
  // One level deep (MOVED_ACCOUNT_COLUMNS); null while unavailable (REST::AccountSerializer#moved_to_account).
  moved?: Account | null;
};

type AccountRole = Pick<Role, "id" | "name" | "color">;

// Mastodon shows only a highlighted role (UserRole#highlighted?): OWNER_ROLE is, EVERYONE_ROLE is not.
const OWNER_BADGE: AccountRole = { id: OWNER_ROLE.id, name: OWNER_ROLE.name, color: OWNER_ROLE.color };

// Mastodon's Account::Field. verified_at is written as Mastodon's DateTime#xmlschema(3)
// ("2026-10-22T12:34:56.789+00:00").
export type Field = { name: string; value: string; verified_at: string | null };

export type FieldSource = { name: string; value: string };

export { MAX_ATTRIBUTION_DOMAINS, MAX_FIELD_NAME, MAX_FIELD_VALUE, MAX_FIELDS } from "../platform/stored-bounds";

// Account::DISPLAY_NAME_LENGTH_LIMIT and NOTE_LENGTH_LIMIT, in code points; a stored display name is bounded by
// DISPLAY_NAME_LIMIT, which remote ones may reach.
export const MAX_DISPLAY_NAME = 40;
export const MAX_NOTE = 500;

export type Visibility = "public" | "unlisted" | "private" | "direct";

export type CredentialAccount = Account & {
  source: {
    privacy: Visibility;
    sensitive: boolean;
    language: string | null;
    note: string;
    fields: (FieldSource & { verified_at: string | null })[];
    follow_requests_count: number;
    hide_collections: boolean;
    discoverable: boolean | null;
    indexable: boolean;
    attribution_domains: string[];
    quote_policy: QuotePolicyName;
  };
  state: CredentialState;
  role: Role;
};

// REST::CredentialAccountSerializer#state (Mastodon 5.0). Every user AUTH-2 lets through is functional: Kopje has no
// sign-up to confirm or approve, no disabled or memorial user, and no local account moves.
type CredentialState = {
  functional: boolean;
  confirmed: boolean;
  approved: boolean;
  error_code: string | null;
  error: string | null;
};

export type Relationship = {
  id: string;
  following: boolean;
  showing_reblogs: boolean;
  notifying: boolean;
  languages: string[] | null;
  followed_by: boolean;
  requested_by: boolean;
  blocking: boolean;
  blocked_by: boolean;
  muting: boolean;
  muting_notifications: boolean;
  muting_expires_at: string | null;
  requested: boolean;
  domain_blocking: boolean;
  endorsed: boolean;
  note: string;
};

export type AccountRow = {
  id: string;
  uri: string;
  username: string;
  domain: string | null;
  actor_type: string;
  display_name: string;
  note: string;
  url: string | null;
  avatar_url: string | null;
  header_url: string | null;
  avatar_static_url: string | null;
  header_static_url: string | null;
  avatar_description: string;
  header_description: string;
  locked: number;
  discoverable: number | null;
  indexable: number | null;
  show_featured: number;
  show_media: number;
  show_media_replies: number;
  feature_policy: number;
  followers_count: number;
  following_count: number;
  statuses_count: number;
  created_at: string;
  // R1, read live (availableJoinedSql).
  available: number;
  last_status_at: string | null;
  local_fields: string | null;
  verified_links: string | null;
  hide_collections: number | null;
  attachment: string | null;
  remote_verified: string | null;
  emojis: string | null;
  emoji_cache: string | null;
  moved_to_account_id: string | null;
  // R38 reject_media.
  media_rejected: number;
};

type MovedRow = Omit<
  AccountRow,
  | "note"
  | "local_fields"
  | "verified_links"
  | "attachment"
  | "moved_to_account_id"
  | "locked"
  | "avatar_description"
  | "header_description"
  | "show_featured"
  | "show_media"
  | "show_media_replies"
> & {
  locked: number | null;
  show_featured: number | null;
  show_media: number | null;
  show_media_replies: number | null;
};

function movedOf(db: Db, rows: readonly AccountRow[]): ReadonlyMap<string, MovedRow> {
  const targets = [
    ...new Set(
      rows.flatMap((row) => (row.available === 1 && row.moved_to_account_id !== null ? [row.moved_to_account_id] : [])),
    ),
  ];
  if (targets.length === 0) {
    return new Map();
  }
  return new Map(
    db
      .all<MovedRow>(
        `SELECT ${selectSql(MOVED_ACCOUNT_COLUMNS.columns)} FROM json_each(?1) c
				CROSS JOIN accounts m INDEXED BY ${ACCOUNTS_ID_INDEX} ON m.id = c.value
				LEFT JOIN local_accounts ml INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON ml.account_id = m.id
				WHERE ${movedTargetShownSql("m")}`,
        JSON.stringify(targets),
      )
      .map((row) => [row.id, row]),
  );
}

type Related = {
  moved: ReadonlyMap<string, MovedRow>;
  cached: CachedImages;
  approvals: ReadonlyMap<string, FeatureApproval>;
};

function relatedOf(db: Db, rows: readonly AccountRow[], viewerId: string | null): Related {
  const moved = movedOf(db, rows);
  const ids = [...rows.map((row) => row.id), ...moved.keys()];
  return { moved, cached: cachedImagesOf(db, ids), approvals: featureApprovalReads(db, ids, viewerId) };
}

export { DISPLAY_NAME_LIMIT, PROFILE_URL_LIMIT, USERNAME_LIMIT };

// RES-7
export const ACCOUNT_FROM = `accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ${LOCAL_ROW_JOIN}`;

// ANSWER_BYTES bounds an answer of many accounts; the first account (RES-2) may stand alone past it.
export const ANSWER_CHUNK = 50;

function accountStream(
  db: Db,
  ids: readonly string[],
  present: Present,
  chunk = ANSWER_CHUNK,
): () => { account: Account; bytes: number } | undefined {
  const accounts = accountsOf(db, ids, present, chunk);
  return () => {
    for (let next = accounts.next(); next.done !== true; next = accounts.next()) {
      if (next.value !== undefined) {
        return { account: next.value, bytes: jsonBytes(next.value) + 1 };
      }
    }
    return undefined;
  };
}

// RES-2 bounds the leading account, shown whatever its size.
export function presentAccountsWithin(
  db: Db,
  ids: readonly string[],
  present: Present,
  budget: number,
  leading: boolean,
): { items: Account[]; cut: boolean; bytes: number } {
  const { items, bytes } = admitAccounts(db, ids, present, budget, leading);
  return { items, cut: items.length < ids.length, bytes };
}

export function* accountsOf(
  db: Db,
  ids: readonly string[],
  present: Present,
  chunk = ANSWER_CHUNK,
): Generator<Account | undefined, undefined> {
  for (let next = 0; next < ids.length; next += chunk) {
    const slice = ids.slice(next, next + chunk);
    const read = accountRowsOf(db, [...new Set(slice)]);
    const related = relatedOf(db, read, present.viewerId);
    const rows = new Map(read.map((row) => [row.id, row]));
    for (const id of slice) {
      const row = rows.get(id);
      yield row === undefined ? undefined : presentAccount(db, row, present, related);
    }
  }
}

// REST::PartialAccountSerializer (grouped notifications' partial_accounts).
export type PartialAccount = {
  id: string;
  acct: string;
  locked: boolean;
  bot: boolean;
  url: string;
  avatar: string;
  avatar_static: string;
  avatar_description: string;
};

type PartialRow = Pick<AccountRow, "id" | "uri" | "username" | "domain" | "actor_type" | "url" | "avatar_url"> &
  Pick<AccountRow, "avatar_static_url" | "avatar_description" | "locked" | "available" | "media_rejected">;

export function* partialAccountsOf(
  db: Db,
  ids: readonly string[],
  present: PresentInput,
  chunk = ANSWER_CHUNK,
): Generator<PartialAccount | undefined, undefined> {
  for (let next = 0; next < ids.length; next += chunk) {
    const slice = ids.slice(next, next + chunk);
    const rows = new Map(
      db
        .all<PartialRow>(
          `SELECT a.id, ${actorUriSql("a.uri")} AS uri, ${usernameSql("a.username")} AS username, a.domain, a.actor_type,
						a.url, a.avatar_url, a.avatar_static_url, a.avatar_description, a.locked,
						${availableJoinedSql("a", "l")} AS available, ${presentedMediaRejectedSql("a")} AS media_rejected
					FROM json_each(?1) c CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.value
					${LOCAL_ROW_JOIN}`,
          JSON.stringify([...new Set(slice)]),
        )
        .map((row) => [row.id, row]),
    );
    const cached = cachedImagesOf(db, [...rows.keys()]);
    for (const id of slice) {
      const row = rows.get(id);
      if (row === undefined) {
        yield undefined;
        continue;
      }
      const suspended = row.available === 0;
      const avatar = shownImage(
        ACCOUNT_BOUNDS,
        suspended || row.media_rejected === 1 ? null : row.avatar_url,
        row.avatar_static_url,
        `${present.origin}${DEFAULT_AVATAR}`,
        cachedImageUrls(cached.get(row.id)?.avatar ?? null, present.origin),
      );
      yield {
        id: row.id,
        acct: acctOf(row),
        locked: !suspended && row.locked === 1,
        bot: !suspended && isBotActorType(row.actor_type),
        url: accountUrl(row, present.origin),
        avatar: avatar.image,
        avatar_static: avatar.still,
        avatar_description: suspended ? "" : presentedProfileDescription(row.avatar_description),
      };
    }
  }
}

// RES-3
export function admitAccounts(
  db: Db,
  ids: readonly string[],
  present: Present,
  budget: number,
  leading: boolean,
): Admitted<Account> {
  return admit(accountsOf(db, ids, present), budget, leading);
}

// HTML-3, RES-2. A remote account's url falls back to its actor id, as Mastodon stores `url || @uri`
// (process_account_service.rb:228) and REST::AccountSerializer#url falls back to uri_for.
export function accountUrl(
  row: { id: string; url: string | null; uri: string; username: string; domain: string | null },
  origin: string,
  href = ACCOUNT_BOUNDS.href,
): string {
  const stored = row.domain === null ? href(row.url) : remoteAccountUrl(row, href);
  if (stored !== null) {
    return stored;
  }
  const handle = shownHandle(row);
  if (handle.invalid) {
    return "";
  }
  const actor = httpUrl(row.uri);
  return (actor === null ? null : href(`${actor.origin}/@${row.username}`)) ?? href(`${origin}/@${handle.acct}`) ?? "";
}

// RES-2
type IdentityBounds = {
  href: (value: string | null) => string | null;
  image: (value: string | null) => string | null;
  uri: number;
};

// JSON doubles a '\' a URL may keep in its query or fragment.
function jsonHref(value: string | null, limit: number): string | null {
  const href = boundedHref(value, limit);
  return href !== null && withinIdentityBound(href, limit) ? href : null;
}

const ACCOUNT_BOUNDS: IdentityBounds = {
  href: (value) => boundedHref(value, PROFILE_URL_LIMIT),
  image: (value) => jsonHref(value, PROFILE_URL_LIMIT),
  uri: ACTOR_URI_LIMIT,
};

const MOVED_BOUNDS: IdentityBounds = {
  href: (value) => jsonHref(value, MOVED_URL_LIMIT),
  image: (value) => jsonHref(value, MOVED_URL_LIMIT),
  uri: MOVED_URL_LIMIT,
};

function shownImage<F extends string | null>(
  bounds: IdentityBounds,
  image: string | null,
  still: string | null,
  fallback: F,
  cached: { image: string; still: string } | null,
): { image: string | F; still: string | F } {
  const href = bounds.image(image);
  if (href === null) {
    return { image: fallback, still: fallback };
  }
  const local = cached === null ? null : bounds.image(cached.image);
  if (local !== null && cached !== null) {
    return { image: local, still: bounds.image(cached.still) ?? local };
  }
  return { image: href, still: bounds.image(still) ?? href };
}

// Reserved (RFC 6761), so it names no server (Account#pretty_acct).
const INVALID_HANDLE_DOMAIN = "handle.invalid";

// Mastodon's pretty_username and pretty_acct: an invalidated handle's stored username starts with '! ' (Mastodon's
// invalidated_username?), which no username matched by address can.
export function shownHandle(row: { id: string; username: string; domain: string | null }): {
  username: string;
  acct: string;
  invalid: boolean;
} {
  if (row.domain !== null && row.username.startsWith("! ")) {
    return { username: row.id, acct: `${row.id}@${INVALID_HANDLE_DOMAIN}`, invalid: true };
  }
  return {
    username: row.username,
    acct: row.domain === null ? row.username : `${row.username}@${row.domain}`,
    invalid: false,
  };
}

export function acctOf(row: { id: string; username: string; domain: string | null }): string {
  return shownHandle(row).acct;
}

// R1: shown redacted as Mastodon's REST::AccountSerializer shows an unavailable account; uri, noindex and the display
// settings are shown as for an available one.
function presentAccount(db: Db, row: AccountRow, { origin }: Present, related: Related): Account {
  const { moved } = related;
  const target = row.moved_to_account_id === null ? undefined : moved.get(row.moved_to_account_id);
  return {
    ...presentIdentity(db, row, origin, ACCOUNT_BOUNDS, related, () => ({
      display_name: presentedDisplayName(row.display_name),
      note: presentedNote(row.note),
      avatar_description: presentedProfileDescription(row.avatar_description),
      header_description: presentedProfileDescription(row.header_description),
      emojis:
        row.media_rejected === 1
          ? []
          : presentEmojis(row.emojis, ACCOUNT_EMOJIS_BYTES, emojiCacheOf(row.emoji_cache, origin)),
      fields:
        row.domain === null ? localFields(row).map(presentField) : remoteFields(row.attachment, row.remote_verified),
    })),
    ...(row.moved_to_account_id === null
      ? {}
      : row.available === 0
        ? { moved: null }
        : target === undefined
          ? {}
          : { moved: presentMovedAccount(db, target, origin, related) }),
  };
}

// Mastodon's AccountDecorator#moved? is false for a moved-to account, so it shows no `moved` of its own.
function presentMovedAccount(db: Db, row: MovedRow, origin: string, related: Related): Account {
  const displayName = cutCodePoints(row.display_name, MOVED_DISPLAY_NAME_LIMIT);
  const cut = {
    ...row,
    username: cutCodePoints(row.username, USERNAME_LIMIT),
    created_at: cutCodePoints(row.created_at, MOVED_CREATED_AT_LIMIT),
    last_status_at: row.last_status_at === null ? null : cutCodePoints(row.last_status_at, MOVED_LAST_STATUS_AT_LIMIT),
  };
  return presentIdentity(db, cut, origin, MOVED_BOUNDS, related, () => ({
    display_name: displayName,
    note: "",
    avatar_description: "",
    header_description: "",
    emojis:
      row.media_rejected === 1
        ? []
        : referencedEmojis(row.emojis, [displayName], MOVED_EMOJIS_BYTES, emojiCacheOf(row.emoji_cache, origin)),
    fields: [],
  }));
}

type ProfileText = Pick<
  Account,
  "display_name" | "note" | "avatar_description" | "header_description" | "emojis" | "fields"
>;

function presentIdentity(
  db: Db,
  row: MovedRow,
  origin: string,
  bounds: IdentityBounds,
  { cached, approvals }: Related,
  profile: () => ProfileText,
): Account {
  const suspended = row.available === 0;
  // R38 reject_media.
  const withheld = suspended || row.media_rejected === 1;
  const url = accountUrl(row, origin, bounds.href);
  const own = cached.get(row.id);
  const avatar = shownImage(
    bounds,
    withheld ? null : row.avatar_url,
    row.avatar_static_url,
    `${origin}${DEFAULT_AVATAR}`,
    cachedImageUrls(own?.avatar ?? null, origin),
  );
  const header = shownImage(
    bounds,
    withheld ? null : row.header_url,
    row.header_static_url,
    `${origin}${DEFAULT_HEADER}`,
    cachedImageUrls(own?.header ?? null, origin),
  );
  const shown: ProfileText = suspended
    ? { display_name: "", note: "", avatar_description: "", header_description: "", emojis: [], fields: [] }
    : profile();
  const handle = shownHandle(row);
  return {
    id: row.id,
    username: handle.username,
    acct: handle.acct,
    display_name: shown.display_name,
    locked: !suspended && row.locked === 1,
    bot: !suspended && isBotActorType(row.actor_type),
    discoverable: suspended ? false : row.discoverable === null ? null : row.discoverable === 1,
    indexable: !suspended && row.indexable === 1,
    group: row.actor_type === "Group",
    created_at: row.created_at,
    note: shown.note,
    url,
    // RES-2
    uri: withinIdentityBound(row.uri, bounds.uri) ? row.uri : "",
    avatar: avatar.image,
    avatar_static: avatar.still,
    avatar_description: shown.avatar_description,
    header: header.image,
    header_static: header.still,
    header_description: shown.header_description,
    followers_count: row.followers_count,
    following_count: row.following_count,
    statuses_count: row.statuses_count,
    last_status_at: row.last_status_at,
    hide_collections: row.hide_collections === null ? null : row.hide_collections === 1,
    show_media: row.show_media !== 0,
    show_media_replies: row.show_media_replies !== 0,
    show_featured: row.show_featured !== 0,
    emojis: shown.emojis,
    fields: shown.fields,
    ...(row.domain === null
      ? { noindex: false, roles: !suspended && adminAccountIdOnce(db) === row.id ? [OWNER_BADGE] : [] }
      : {}),
    ...(suspended ? { suspended: true as const } : {}),
    feature_approval: {
      automatic:
        row.domain !== null
          ? featurePolicyKeys(row.feature_policy >>> 16)
          : row.discoverable === 1
            ? [row.locked === 1 ? "followers" : "public"]
            : [],
      manual: row.domain !== null ? featurePolicyKeys(row.feature_policy & 0xffff) : [],
      current_user: approvals.get(row.id) ?? "denied",
    },
    ...(handle.invalid ? { invalid_handle: true as const } : {}),
  };
}

function presentOne(db: Db, row: AccountRow, present: Present): Account {
  return presentAccount(db, row, present, relatedOf(db, [row], present.viewerId));
}

// Only an imported row can hold an invalid value (docs/mastodon-deviations.md, Accounts). Never throws.
export function fieldSources(stored: string | null): FieldSource[] {
  if (stored === null) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return [];
  }
  return (Array.isArray(parsed) ? (parsed as unknown[]).slice(0, MAX_FIELDS) : []).flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) {
      return [];
    }
    const { name, value } = entry as Record<string, unknown>;
    return typeof name === "string" &&
      typeof value === "string" &&
      cutCodePoints(name, MAX_FIELD_NAME) === name &&
      cutCodePoints(value, MAX_FIELD_VALUE) === value
      ? [{ name, value }]
      : [];
  });
}

export const VERIFIED_AT_JSON_BYTES = 31;

function presentedTimes<K>(stored: string | null, isKey: (key: unknown) => key is K): Map<K, string> {
  const times = new Map<K, string>();
  if (stored === null) {
    return times;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return times;
  }
  for (const entry of Array.isArray(parsed) ? (parsed as unknown[]) : []) {
    if (Array.isArray(entry) && isKey(entry[0]) && typeof entry[1] === "string" && isIsoTime(entry[1])) {
      times.set(entry[0], `${entry[1].slice(0, -1)}+00:00`);
    }
  }
  return times;
}

const isText = (key: unknown): key is string => typeof key === "string";
const isIndex = (key: unknown): key is number => Number.isSafeInteger(key);

function verifiedTimes(stored: string | null): Map<string, string> {
  return presentedTimes(stored, isText);
}

// Mastodon keeps verified_at per field and carries it over while the value stays.
function localFields(
  row: Pick<AccountRow, "local_fields" | "verified_links">,
): (FieldSource & { verified_at: string | null })[] {
  const times = verifiedTimes(row.verified_links);
  return fieldSources(row.local_fields).map((field) => ({ ...field, verified_at: times.get(field.value) ?? null }));
}

// HTML-2
function presentField(field: FieldSource & { verified_at: string | null }): Field {
  return { name: field.name, value: renderFieldValue(field.value), verified_at: field.verified_at };
}

// Sanitizing can grow a value fivefold (`&` to `&amp;`), so the serialized fields are bounded by REMOTE_FIELDS_BYTES.
function remoteFieldEntries(
  attachment: string | null,
  verified: ReadonlyMap<number, string> = new Map(),
): { field: Field; src: string | null }[] {
  if (attachment === null) {
    return [];
  }
  const fields: { field: Field; src: string | null }[] = [];
  let bytes = 0;
  for (const [index, entry] of (JSON.parse(attachment) as { name: string; value: string; src?: string }[]).entries()) {
    // Account::Field#sanitize strips as Ruby's String#strip (mastodon-deviations.md, Accounts).
    const name = rubyStrip(entry.name).slice(0, FIELD_NAME_LIMIT);
    const raw = rubyStrip(entry.value).slice(0, FIELD_VALUE_RAW_LIMIT);
    const time = verified.get(index);
    const href = time === undefined ? null : remoteFieldLink(raw);
    const value = href === null ? sanitizeRemoteHtml(raw) : linkHtml(href);
    bytes += jsonBytes(name) + jsonBytes(value);
    if (bytes > REMOTE_FIELDS_BYTES) {
      break;
    }
    fields.push({
      field: { name, value, verified_at: href === null ? null : (time ?? null) },
      src: typeof entry.src === "string" ? entry.src : null,
    });
  }
  return fields;
}

function remoteFields(attachment: string | null, remoteVerified: string | null = null): Field[] {
  return remoteFieldEntries(attachment, remoteVerifiedTimes(remoteVerified)).map(({ field }) => field);
}

function remoteVerifiedTimes(stored: string | null): Map<number, string> {
  return presentedTimes(stored, isIndex);
}

export function presentedRemoteFields(
  db: Db,
  raw: string,
  domain: string,
): { fields: Field[]; links: [number, string][] } {
  const row = db.first<{ attachment: string | null }>(
    `SELECT ${remoteAttachmentSql({ eligibility: true })} AS attachment FROM (SELECT ?1 AS raw, ?2 AS domain) a`,
    raw,
    domain,
  );
  const entries = remoteFieldEntries(row?.attachment ?? null);
  const links = entries
    .flatMap(({ src }, index): [number, string][] => {
      const href = src === null ? null : remoteFieldLink(src);
      return href === null ? [] : [[index, href]];
    })
    .slice(0, REMOTE_VERIFIED_SHOWN);
  return { fields: entries.map(({ field }) => field), links };
}

const MAX_ID_LENGTH = 64;

export function resolveApiId(db: Db, table: "accounts" | "statuses", id: string): string | null {
  if (id === "" || id.length > MAX_ID_LENGTH) {
    return null;
  }
  const row =
    db.first<{ id: string }>(`SELECT id FROM ${table} WHERE id = ?`, id) ??
    db.first<{ id: string }>(`SELECT id FROM ${table} WHERE legacy_id = ?`, id);
  return row?.id ?? null;
}

export function resolveAccountId(db: Db, id: string): string | null {
  return resolveApiId(db, "accounts", id);
}

// R1. Mastodon 4.7's AccountsController and Accounts::BaseController find Account.without_requested_deletion.
export function routeAccountId(db: Db, id: string): string | null {
  const resolved = resolveAccountId(db, id);
  return resolved !== null &&
    db.first(`SELECT 1 AS found FROM accounts a WHERE a.id = ? AND ${foundSql("a")}`, resolved) !== undefined
    ? resolved
    : null;
}

function presentAccountsById(db: Db, ids: readonly string[], present: Present): Map<string, Account> {
  const rows = db.all<AccountRow>(
    `SELECT ${selectSql(ACCOUNT_COLUMN_MAP)} FROM ${ACCOUNT_FROM}
		WHERE a.id IN (SELECT value FROM json_each(?1)) AND ${foundSql("a")}`,
    JSON.stringify([...new Set(ids)]),
  );
  const related = relatedOf(db, rows, present.viewerId);
  return new Map(rows.map((row) => [row.id, presentAccount(db, row, present, related)]));
}

// RES-2
export function presentAccountById(db: Db, id: string, present: Present): Account | undefined {
  const row = accountRow(db, id);
  return row === undefined ? undefined : presentOne(db, row, present);
}

function accountRow(db: Db, id: string): AccountRow | undefined {
  return db.first<AccountRow>(`SELECT ${selectSql(ACCOUNT_COLUMN_MAP)} FROM ${ACCOUNT_FROM} WHERE a.id = ?`, id);
}

// AUTH-2
export const getAccount = readOperation<
  { id: string; present: PresentInput; credential: Credential | null },
  Judged<Account | null>
>((db, { id, present, credential }) =>
  unlessSuspended(db, credential, (viewerId) => {
    const resolved = routeAccountId(db, id);
    return resolved === null ? null : (presentAccountById(db, resolved, presentFor(present, viewerId)) ?? null);
  }),
);

// AccountsController#index. Kopje has no unapproved accounts (`without_unapproved`). AUTH-2.
export const MAX_ACCOUNTS_BY_ID = 40;

export const getAccounts = readOperation<
  { ids: string[]; present: PresentInput; credential: Credential | null },
  Judged<Account[]>
>((db, { ids, present, credential }) =>
  unlessSuspended(db, credential, (viewerId) => {
    const resolved = [...new Set(ids.slice(0, MAX_ACCOUNTS_BY_ID).flatMap((id) => resolveAccountId(db, id) ?? []))];
    const accounts = presentAccountsById(db, resolved, presentFor(present, viewerId));
    return resolved.flatMap((id) => accounts.get(id) ?? []);
  }),
);

// Mastodon's Account.find_remote matches case-insensitively. RES-7. SQLite's lower() folds ASCII only, so a matching
// stored_username has the caller's bytes and is bounded by them (RES-2).
// A local address with `route` names its account by the actor route's username (ID-5), not only by a handle.
function addressRow(
  db: Db,
  username: string,
  domain: string | null,
  route?: boolean,
): (AccountRow & { stored_username: string; found: number }) | undefined {
  if (!(route === true && domain === null ? isRouteUsername(username) : isRemoteUsername(username))) {
    return undefined;
  }
  return domain === null
    ? db.first(
        `SELECT ${selectSql(ACCOUNT_COLUMN_MAP)}, a.username AS stored_username, ${foundSql("a")} AS found
				FROM accounts a INDEXED BY accounts_local_username
				${LOCAL_ROW_JOIN}
				WHERE a.domain IS NULL AND lower(a.username) = lower(?) LIMIT 1`,
        username,
      )
    : db.first(
        `SELECT ${selectSql(ACCOUNT_COLUMN_MAP)}, a.username AS stored_username, ${foundSql("a")} AS found
				FROM accounts a INDEXED BY accounts_domain_username
				${LOCAL_ROW_JOIN}
				WHERE a.domain = ? AND lower(a.username) = lower(?) LIMIT 1`,
        domain,
        username,
      );
}

// VIS-30
export function accountByAddress(db: Db, username: string, domain: string | null, present: Present): Account | null {
  const row = addressRow(db, username, domain);
  return row === undefined ? null : presentOne(db, row, present);
}

export function accountIdByAddress(db: Db, username: string, domain: string | null): string | undefined {
  return addressRow(db, username, domain)?.id;
}

export function storedAddress(db: Db, username: string, domain: string | null): string | null {
  const row = addressRow(db, username, domain);
  return row === undefined ? null : row.domain === null ? row.stored_username : `${row.stored_username}@${row.domain}`;
}

// MD-3. Mastodon's require_not_suspended! reads a sent token first, then set_account finds the id among local
// accounts (Account.local.find), suspended ones included (AUTH-1's order, AUTH-2's exception).
export const emailSubscriptionTarget = readOperation<
  { credential: Credential | null; id: string },
  "suspended" | "missing" | "local"
>((db, { credential, id }) => {
  if (refuseSuspended(db, credential) !== null) {
    return "suspended";
  }
  const resolved = resolveAccountId(db, id);
  const local =
    resolved === null ? undefined : db.first("SELECT 1 AS local FROM local_accounts WHERE account_id = ?", resolved);
  return local === undefined ? "missing" : "local";
});

// VIS-30. `<id>@handle.invalid` names a remote account with an invalidated handle (Mastodon's ResolveAccountService);
// Mastodon 4.7's LookupController answers 404 for a deleted account.
export function accountByLookup(
  db: Db,
  username: string,
  domain: string | null,
  present: Present,
  route?: boolean,
): Account | null {
  if (domain !== INVALID_HANDLE_DOMAIN) {
    const row = addressRow(db, username, domain, route);
    return row === undefined || row.found !== 1 ? null : presentOne(db, row, present);
  }
  const row = db.first<AccountRow>(
    `SELECT ${selectSql(ACCOUNT_COLUMN_MAP)} FROM ${ACCOUNT_FROM}
			WHERE a.id = ? AND a.domain IS NOT NULL AND substr(a.username, 1, 2) = '! ' AND ${foundSql("a")}`,
    username,
  );
  return row === undefined || !shownHandle(row).invalid ? null : presentOne(db, row, present);
}

// AUTH-2
export const lookupAccount = readOperation<
  { username: string; domain: string | null; present: PresentInput; credential: Credential | null; route?: boolean },
  Judged<Account | null>
>((db, { username, domain, present, credential, route }) =>
  unlessSuspended(db, credential, (viewerId) =>
    accountByLookup(
      db,
      username,
      domain === null ? null : (normalizeDomain(domain) ?? domain.toLowerCase()),
      presentFor(present, viewerId),
      route,
    ),
  ),
);

// Mastodon 4.5.21 counts at most 40 requests of accounts that are not suspended (credential_account_serializer.rb:17)
// (docs/mastodon-deviations.md, "Accounts").
export const FOLLOW_REQUESTS_COUNT = 40;

type CredentialRow = {
  default_visibility: Visibility;
  default_sensitive: number;
  default_language: string | null;
  default_quote_policy: QuotePolicyName;
  attribution_domains: string;
  follow_requests_count: number;
};

export function credentialAccount(db: Db, accountId: string, present: Present): CredentialAccount | null {
  const row = accountRow(db, accountId);
  const local = db.first<CredentialRow>(
    `SELECT default_visibility, default_sensitive, default_language, default_quote_policy,
			${attributionDomainsSql("attribution_domains")} AS attribution_domains,
			(SELECT COUNT(*) FROM (SELECT f.account_id FROM follows f
					WHERE f.target_account_id = ?1 AND f.state = 'pending' ORDER BY f.id DESC LIMIT ?2) w
				CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = w.account_id ${LOCAL_ROW_JOIN}
				WHERE ${availableJoinedSql("a", "l")}) AS follow_requests_count
		FROM local_accounts WHERE account_id = ?1`,
    accountId,
    readWindow(FOLLOW_REQUESTS_COUNT),
  );
  if (row === undefined || local === undefined) {
    return null;
  }
  return {
    ...presentOne(db, row, present),
    source: {
      privacy: local.default_visibility,
      sensitive: local.default_sensitive === 1,
      language: local.default_language,
      note: htmlToPlainText(presentedNote(row.note)),
      fields: localFields(row),
      follow_requests_count: Math.min(local.follow_requests_count, FOLLOW_REQUESTS_COUNT),
      hide_collections: row.hide_collections === 1,
      discoverable: row.discoverable === null ? null : row.discoverable === 1,
      indexable: row.indexable === 1,
      attribution_domains: presentedAttributionDomains(local.attribution_domains),
      quote_policy: local.default_quote_policy,
    },
    state: { functional: true, confirmed: true, approved: true, error_code: null, error: null },
    role: localRole(db, accountId),
  };
}

// REST::ProfileSerializer (/api/v1/profile, Mastodon 4.6).
export type Profile = {
  id: string;
  display_name: string;
  note: string;
  fields: (FieldSource & { verified_at: string | null })[];
  formatted_note: string;
  formatted_fields: Field[];
  // Mastodon's `*_file_name.present?`: never the default image.
  avatar: string | null;
  avatar_static: string | null;
  avatar_description: string;
  header: string | null;
  header_static: string | null;
  header_description: string;
  locked: boolean;
  bot: boolean;
  hide_collections: boolean;
  discoverable: boolean | null;
  indexable: boolean;
  show_media: boolean;
  show_media_replies: boolean;
  show_featured: boolean;
  attribution_domains: string[];
  featured_tags: FeaturedTag[];
};

export function presentProfile(db: Db, accountId: string, featuredTags: FeaturedTag[]): Profile | null {
  const row = accountRow(db, accountId);
  const local = db.first<{ attribution_domains: string }>(
    `SELECT ${attributionDomainsSql("attribution_domains")} AS attribution_domains
			FROM local_accounts INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} WHERE account_id = ?`,
    accountId,
  );
  if (row === undefined || local === undefined) {
    return null;
  }
  const note = presentedNote(row.note);
  const fields = localFields(row);
  const avatar = shownImage(ACCOUNT_BOUNDS, row.avatar_url, row.avatar_static_url, null, null);
  const header = shownImage(ACCOUNT_BOUNDS, row.header_url, row.header_static_url, null, null);
  return {
    id: row.id,
    display_name: presentedDisplayName(row.display_name),
    note: htmlToPlainText(note),
    fields,
    formatted_note: note,
    formatted_fields: fields.map(presentField),
    avatar: avatar.image,
    avatar_static: avatar.still,
    avatar_description: presentedProfileDescription(row.avatar_description),
    header: header.image,
    header_static: header.still,
    header_description: presentedProfileDescription(row.header_description),
    locked: row.locked === 1,
    bot: isBotActorType(row.actor_type),
    hide_collections: row.hide_collections === 1,
    discoverable: row.discoverable === null ? null : row.discoverable === 1,
    indexable: row.indexable === 1,
    show_media: row.show_media !== 0,
    show_media_replies: row.show_media_replies !== 0,
    show_featured: row.show_featured !== 0,
    attribution_domains: presentedAttributionDomains(local.attribution_domains),
    featured_tags: featuredTags,
  };
}

export const verifyCredentials = userReadOperation<{ present: PresentInput }, CredentialAccount | null>(
  (db, { present }, viewer) => credentialAccount(db, viewer.accountId, presentFor(present, viewer.accountId)),
);

// Mastodon's OAuthUserinfoSerializer.
export type Userinfo = {
  iss: string;
  sub: string;
  name: string;
  preferred_username: string;
  profile: string;
  picture: string;
};

export const userinfo = userReadOperation<{ present: PresentInput }, Userinfo | null>((db, { present }, viewer) => {
  const row = accountRow(db, viewer.accountId);
  if (row === undefined) {
    return null;
  }
  const account = presentOne(db, row, presentFor(present, viewer.accountId));
  return {
    iss: `${present.origin}/`,
    sub: row.uri,
    name: account.display_name,
    preferred_username: account.username,
    profile: account.url,
    picture: account.avatar,
  };
});

// Mastodon's REST::PreferencesSerializer; the displaying preferences say what home shows
// (docs/mastodon-deviations.md, "Home and lists").
export type Preferences = {
  "posting:default:visibility": Visibility;
  "posting:default:sensitive": boolean;
  "posting:default:language": string | null;
  "posting:default:quote_policy": QuotePolicyName;
  "reading:expand:media": "default";
  "reading:expand:spoilers": false;
  "reading:autoplay:gifs": false;
  "displaying:own:boosts": true;
  "displaying:own:posts": true;
};

export const preferences = userReadOperation<object, Preferences | null>((db, _input, { accountId }) => {
  const row = db.first<Omit<CredentialRow, "follow_requests_count" | "attribution_domains">>(
    "SELECT default_visibility, default_sensitive, default_language, default_quote_policy FROM local_accounts WHERE account_id = ?",
    accountId,
  );
  return row === undefined
    ? null
    : {
        "posting:default:visibility": row.default_visibility,
        "posting:default:sensitive": row.default_sensitive === 1,
        "posting:default:language": row.default_language,
        "posting:default:quote_policy": row.default_quote_policy,
        "reading:expand:media": "default",
        "reading:expand:spoilers": false,
        "reading:autoplay:gifs": false,
        "displaying:own:boosts": true,
        "displaying:own:posts": true,
      };
});

type RelationshipRow = {
  id: string;
  following: string | null;
  show_reblogs: number | null;
  notify: number | null;
  languages: string | null;
  followed_by: string | null;
  blocking: number;
  blocked_by: number;
  muting: number;
  muting_notifications: number | null;
  muting_expires_at: string | null;
  domain_blocking: number;
  endorsed: number;
  note: string | null;
};

// Account.endorsed_map and account_note_map; each account sought by id (RES-7). R1.
function relationshipsOf(
  db: Db,
  viewerId: string,
  accountIds: string[],
  now: number,
  accounts: "every" | "found" | "available" = "every",
): Relationship[] {
  const available =
    accounts === "available"
      ? `${LOCAL_ROW_JOIN}
		WHERE ${availableJoinedSql("a", "l")}`
      : accounts === "found"
        ? `WHERE ${foundSql("a")}`
        : "";
  const rows = db.all<RelationshipRow>(
    `SELECT a.id,
			fo.state AS following, fo.show_reblogs, fo.notify, fo.languages,
			fb.state AS followed_by,
			${blocksSql("?1", "a.id")} AS blocking,
			${blocksSql("a.id", "?1")} AS blocked_by,
			m.account_id IS NOT NULL AS muting, m.hide_notifications AS muting_notifications, m.expires_at AS muting_expires_at,
			${domainBlocksSql("?1", "a.id")} AS domain_blocking,
			p.account_id IS NOT NULL AS endorsed, n.comment AS note
		FROM json_each(?2) j
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = j.value
		LEFT JOIN follows fo INDEXED BY follows_pair ON fo.account_id = ?1 AND fo.target_account_id = a.id
		LEFT JOIN follows fb INDEXED BY follows_pair ON fb.account_id = a.id AND fb.target_account_id = ?1
		LEFT JOIN account_pins p ON p.account_id = ?1 AND p.target_account_id = a.id
		LEFT JOIN account_notes n ON n.account_id = ?1 AND n.target_account_id = a.id
		${activeMuteJoinSql("m", "?1", "a.id", "?3")}
		${available}
		ORDER BY j.key`,
    viewerId,
    JSON.stringify(accountIds),
    new Date(now).toISOString(),
  );
  return rows.map((row) => ({
    id: row.id,
    following: row.following === "accepted",
    showing_reblogs: row.following !== null && row.show_reblogs === 1,
    notifying: row.following !== null && row.notify === 1,
    languages: row.languages === null ? null : (JSON.parse(row.languages) as string[]),
    followed_by: row.followed_by === "accepted",
    requested_by: row.followed_by === "pending",
    blocking: row.blocking === 1,
    blocked_by: row.blocked_by === 1,
    muting: row.muting === 1,
    muting_notifications: row.muting_notifications === 1,
    muting_expires_at: row.muting_expires_at,
    requested: row.following === "pending",
    domain_blocking: row.domain_blocking === 1,
    endorsed: row.endorsed === 1,
    note: row.note ?? "",
  }));
}

export const MAX_RELATIONSHIP_IDS = 100;

// Mastodon's with_suspended (R1) and 4.7's without_requested_deletion.
export const relationships = userReadOperation<{ ids: string[]; withSuspended?: boolean }, Relationship[]>(
  (db, { ids, withSuspended }, { accountId: viewerId, now }) => {
    const resolved = ids
      .slice(0, MAX_RELATIONSHIP_IDS)
      .map((id) => resolveAccountId(db, id))
      .filter((id) => id !== null);
    return relationshipsOf(db, viewerId, [...new Set(resolved)], now, withSuspended === true ? "found" : "available");
  },
);

// Mastodon's FamiliarFollowersController and FamiliarFollowersPresenter. VIS-8, RES-3, RES-7. CROSS JOIN keeps SQLite
// to the viewer's follows first, so the work never grows with the account's other followers.
export const MAX_FAMILIAR_FOLLOWERS_IDS = 20;
// Above Mastodon's default follow limit (7,500): a match past the window is not shown (an accepted risk).
export const FAMILIAR_FOLLOWERS_WINDOW = 10_000;
export const MAX_FAMILIAR_FOLLOWERS = 80;

export type FamiliarFollowers = { id: string; accounts: Account[] };

export const familiarFollowers = userReadOperation<{ ids: string[]; present: PresentInput }, FamiliarFollowers[]>(
  (db, { ids, present }, _viewer, { accountId: viewerId, now }) => {
    const resolved = ids
      .slice(0, MAX_FAMILIAR_FOLLOWERS_IDS)
      .map((id) => resolveAccountId(db, id))
      .filter((id) => id !== null);
    const entries = [...new Set(resolved)].flatMap((target) => {
      const row = db.first<{ hidden: number }>(
        `SELECT ${hidesCollectionsSql("?1")} AS hidden WHERE ${availableSql("?1")}`,
        target,
      );
      if (row === undefined) {
        return [];
      }
      if (row.hidden === 1) {
        return [{ id: target, followers: [] }];
      }
      const followers = db
        .all<{ id: string }>(
          `SELECT x.account_id AS id
					FROM (SELECT target_account_id FROM follows WHERE account_id = ?2 AND state = 'accepted' LIMIT ?3) mine
					CROSS JOIN follows x ON x.account_id = mine.target_account_id AND x.target_account_id = ?1 AND x.state = 'accepted'
					WHERE ${availableSql("x.account_id")} AND NOT ${hidesCollectionsSql("x.account_id")}
						AND NOT ${filteredForSql("x.account_id", "?2", "?5")}
					ORDER BY x.id DESC LIMIT ?4`,
          target,
          viewerId,
          FAMILIAR_FOLLOWERS_WINDOW,
          MAX_FAMILIAR_FOLLOWERS,
          now,
        )
        .map((row) => row.id);
      return [{ id: target, followers }];
    });
    const frame = entries.reduce((sum, entry) => sum + jsonBytes({ id: entry.id, accounts: [] }) + 1, 1);
    const shown = sharedAnswer(
      db,
      entries.map((entry) => entry.followers),
      presentFor(present, viewerId),
      ANSWER_BYTES - frame,
    );
    return entries.map((entry, i) => ({ id: entry.id, accounts: shown[i] ?? [] }));
  },
);

// Equal shares per round, so list order cannot change the answer and large accounts cannot crowd others out.
function sharedAnswer(db: Db, lists: readonly (readonly string[])[], present: Present, budget: number): Account[][] {
  const streams = lists.map((ids) => accountStream(db, ids, present, 1));
  const pending = streams.map((stream) => stream());
  const shown: Account[][] = lists.map(() => []);
  let left = budget;
  for (;;) {
    const open = pending.flatMap((next, i) => (next === undefined ? [] : [i]));
    const share = Math.floor(left / Math.max(open.length, 1));
    let progress = false;
    for (const i of open) {
      let allowance = share;
      for (let next = pending[i]; next !== undefined && next.bytes <= allowance; next = pending[i]) {
        shown[i]!.push(next.account);
        allowance -= next.bytes;
        left -= next.bytes;
        pending[i] = streams[i]!();
        progress = true;
      }
    }
    if (!progress) {
      return shown;
    }
  }
}

export type SearchInput = {
  query: string;
  limit: number;
  offset: number;
  following: boolean;
  localDomain: string;
  present: PresentInput;
  // Mastodon's AccountSearchService puts the exact match first.
  resolvedAccountId?: string | undefined;
};

// R14. An offset endpoint: a cut answer holds fewer accounts, and a client advancing by the number received
// continues after them (RES-3).
export const searchAccounts = userReadOperation<SearchInput, Account[]>(
  (db, input, viewer) =>
    presentAccountsWithin(
      db,
      searchAccountIds(db, input, viewer.accountId),
      presentFor(input.present, viewer.accountId),
      ARRAY_ANSWER_BYTES,
      true,
    ).items,
);

// R14; a moved account is included, as ResolveAccountService returns one (AccountSearchService#exact_match).
export function searchAccountIds(db: Db, input: SearchInput, viewerId: string): string[] {
  const found = findAccountIds(db, input, viewerId);
  const resolved = input.resolvedAccountId;
  if (
    resolved === undefined ||
    db.first(
      `SELECT 1 AS found WHERE ${findableBySql("?2", "?1")} AND (?3 = 0 OR EXISTS (SELECT 1 FROM follows f
				WHERE f.account_id = ?1 AND f.target_account_id = ?2 AND f.state = 'accepted'))`,
      viewerId,
      resolved,
      input.following ? 1 : 0,
    ) === undefined
  ) {
    return found;
  }
  return [resolved, ...found.filter((id) => id !== resolved)].slice(0, input.limit);
}

// RES-7. Accepted: a remote account known for long is found by its address or username prefix, not by a word of its
// display name.
export const ACCOUNT_PREFIX_LIMIT = 1000;
export const ACCOUNT_RECENT_LIMIT = 5000;

// SQLite's BINARY order is UTF-8 byte order, which is code point order: prefix + this bounds every string with prefix.
const PREFIX_END = "\u{10FFFF}";

function findAccountIds(db: Db, input: SearchInput, viewerId: string): string[] {
  const address = parseAddress(input.query);
  const localSuffix = new RegExp(`@${escapeRegExp(input.localDomain)}$`, "i");
  const addressed = (address === null ? input.query : `${address.username}@${address.domain}`).replace(/^@/, "");
  const query = addressed.replace(localSuffix, "");
  const exactAddress =
    address === null || query !== addressed ? [null, null] : [address.domain, address.username.toLowerCase()];
  const terms = queryTerms(query);
  if (terms.length === 0) {
    return [];
  }
  const where = terms.map((variants) => `(${variants.map(() => "instr(a.search_text, ?) > 0").join(" OR ")})`);
  const [candidateUsername = "", candidateDomain] = query.toLowerCase().split("@");
  const prefix = (terms[0]?.[0] ?? "").replace(/^@/, "").split("@")[0] ?? "";
  const exactUser = isRemoteUsername(candidateUsername) ? candidateUsername : null;
  const exact =
    candidateDomain === undefined
      ? "SELECT id FROM accounts INDEXED BY accounts_username WHERE lower(username) = ?"
      : "SELECT id FROM accounts INDEXED BY accounts_domain_username WHERE domain = ? AND lower(username) = ?";
  const exactParams: SqlStorageValue[] = candidateDomain === undefined ? [exactUser] : [candidateDomain, exactUser];
  const candidates = input.following
    ? `SELECT target_account_id AS id FROM (SELECT target_account_id FROM follows INDEXED BY follows_accepted
				WHERE account_id = ? AND state = 'accepted' LIMIT ${ACCOUNT_RECENT_LIMIT})
			UNION SELECT e.id FROM (${exact} LIMIT ${ACCOUNT_PREFIX_LIMIT}) e
				CROSS JOIN follows f INDEXED BY follows_accepted ON f.account_id = ? AND f.target_account_id = e.id AND f.state = 'accepted'`
    : `SELECT account_id AS id FROM local_accounts
			UNION SELECT id FROM (${exact} LIMIT ${ACCOUNT_PREFIX_LIMIT})
			UNION SELECT id FROM (SELECT id FROM accounts INDEXED BY accounts_username
				WHERE lower(username) >= ? AND lower(username) < ? ORDER BY lower(username), rowid LIMIT ${ACCOUNT_PREFIX_LIMIT})
			UNION SELECT id FROM (SELECT id FROM accounts ORDER BY rowid DESC LIMIT ${ACCOUNT_RECENT_LIMIT})`;
  const candidateParams: SqlStorageValue[] = input.following
    ? [viewerId, ...exactParams, viewerId]
    : [...exactParams, prefix, `${prefix}${PREFIX_END}`];
  // RES-7
  return db
    .all<{ id: string }>(
      `WITH candidates(id) AS (${candidates})
			SELECT a.id FROM candidates c CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.id
			WHERE ${accountSearchListedSql("a", "?", "?", "?")} AND ${where.join(" AND ")}
			ORDER BY lower(a.username) = ? DESC, a.domain IS NULL DESC,
				${presentedCountSql("a.followers_count")} DESC, a.id
			LIMIT ? OFFSET ?`,
      ...candidateParams,
      viewerId,
      ...exactAddress,
      ...terms.flat(),
      candidateUsername,
      input.limit,
      input.offset,
    )
    .map((row) => row.id);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type RelationshipResult =
  | { status: "ok"; relationship: Relationship }
  | { status: "not_found" }
  | { status: "forbidden" }
  | { status: "unavailable" };

// Mastodon's FollowLimitValidator with its default MAX_FOLLOWS_THRESHOLD and MAX_FOLLOWS_RATIO; it counts accepted
// follows only.
export const FOLLOW_LIMIT = 7_500;
const FOLLOW_LIMIT_RATIO = 1.1;

export function followLimit(counts: { following_count: number; followers_count: number }): number {
  return counts.following_count < FOLLOW_LIMIT
    ? FOLLOW_LIMIT
    : Math.max(Math.round(counts.followers_count * FOLLOW_LIMIT_RATIO), FOLLOW_LIMIT);
}

// Accounts::NotesController and AccountNote::COMMENT_SIZE_LIMIT. A comment starting with U+0000 is refused, which
// Mastodon answers 500 (docs/mastodon-deviations.md).
export const MAX_NOTE_COMMENT = 2_000;

export type NoteResult = RelationshipResult | { status: "invalid"; errors: string[] };

export const setNote = userWriteOperation<{ target: string; comment: string | undefined; now: number }, NoteResult>(
  (db, { target, comment, now }, { accountId: viewerId }) => {
    const id = routeAccountId(db, target);
    if (id === null) {
      return { status: "not_found" };
    }
    // Rails' blank? (Accounts::NotesController#create).
    if (comment === undefined || railsBlank(comment)) {
      db.run("DELETE FROM account_notes WHERE account_id = ? AND target_account_id = ?", viewerId, id);
    } else if ([...comment].length > MAX_NOTE_COMMENT) {
      return { status: "invalid", errors: [`Comment is too long (maximum is ${MAX_NOTE_COMMENT} characters)`] };
    } else if (sqliteLength(comment) === 0) {
      return { status: "invalid", errors: ["Comment can't start with a NUL character"] };
    } else {
      // Mastodon's `@note.save! if @note.changed?`.
      db.run(
        `INSERT INTO account_notes (account_id, target_account_id, comment, created_at, updated_at)
				VALUES (?1, ?2, ?3, ?4, ?4)
				ON CONFLICT (account_id, target_account_id) DO UPDATE SET comment = excluded.comment,
					updated_at = excluded.updated_at
				WHERE comment IS NOT excluded.comment`,
        viewerId,
        id,
        comment,
        new Date(now).toISOString(),
      );
    }
    return relationshipResult(db, viewerId, id, now);
  },
);

export function relationshipResult(db: Db, viewerId: string, targetId: string, now: number): RelationshipResult {
  const [relationship] = relationshipsOf(db, viewerId, [targetId], now);
  return relationship === undefined ? { status: "not_found" } : { status: "ok", relationship };
}

// Cursors stay strings, compared in SQL: JS numbers are exact only up to 2^53.
export type PageQuery = {
  maxId?: string | undefined;
  sinceId?: string | undefined;
  minId?: string | undefined;
  limit: number;
};

export type Page<T> = { items: T[]; newest: string | null; oldest: string | null; cut?: boolean | undefined };

export type ListFollowsInput = {
  account: string;
  direction: "followers" | "following";
  page: PageQuery;
  present: PresentInput;
};

export function windowAccountIds(db: Db, window: Window, rule: string): { id: string }[] {
  return window.candidates.length === 0
    ? []
    : db.all<{ id: string }>(
        `SELECT a.id FROM json_each(?1) c
					CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = json_extract(c.value, '$.id') ${LOCAL_ROW_JOIN}
				WHERE ${rule}`,
        windowJson(window),
      );
}

function accountRowsOf(db: Db, ids: readonly string[]): AccountRow[] {
  if (ids.length === 0) {
    return [];
  }
  const rows = new Map(
    db
      .all<AccountRow>(
        `SELECT ${selectSql(ACCOUNT_COLUMN_MAP)} FROM json_each(?1) c CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.value
					${LOCAL_ROW_JOIN}`,
        JSON.stringify(ids),
      )
      .map((row) => [row.id, row]),
  );
  return ids.flatMap((id) => rows.get(id) ?? []);
}

// RES-3
export type AccountAdmission = (entries: Iterable<Account | undefined>) => Admitted<Account>;

const accountAnswerAdmission: AccountAdmission = (entries) => admit(entries, ARRAY_ANSWER_BYTES, true);

// RES-2, RES-3
export function accountPage<R extends { id: string }>(
  db: Db,
  page: { rows: readonly R[]; newest: string | null; oldest: string | null; cut?: boolean },
  ascending: boolean,
  key: (row: R) => string,
  present: Present,
  admission: AccountAdmission = accountAnswerAdmission,
): Page<Account> {
  return admittedPage(page, ascending, key, (traversal) =>
    admission(
      accountsOf(
        db,
        traversal.map((row) => row.id),
        present,
      ),
    ),
  );
}

// R13 (Mastodon's FollowerAccountsController and FollowingAccountsController); docs/visibility.md "Read bounds".
export const listFollows = optionalUserReadOperation<ListFollowsInput, Page<Account> | null>(
  (db, input, viewer) => listFollowsWithin(db, input, viewer, accountAnswerAdmission, "every")?.page ?? null,
);

export type FollowList = { page: Page<Account>; more: boolean; shown: boolean };

// RES-7: a join of follows by rowid becomes a scan under statistics taken while the table was small.
function followEdgeSql(end: "account_id" | "target_account_id"): string {
  return end === "account_id"
    ? "(SELECT f.account_id FROM follows f WHERE f.id = CAST(c.value ->> '$.id' AS INTEGER))"
    : "(SELECT f.target_account_id FROM follows f WHERE f.id = CAST(c.value ->> '$.id' AS INTEGER))";
}

// VIS-4
export function listFollowsWithin(
  db: Db,
  { account, direction, page, present }: ListFollowsInput,
  { accountId: viewerId, now }: ViewerContext,
  admission: AccountAdmission,
  members: "every" | "available",
): FollowList | null {
  const id = routeAccountId(db, account);
  if (id === null) {
    return null;
  }
  if (db.first(`SELECT 1 AS shown WHERE ${followListsShownSql("?1", "?2")}`, id, viewerId) === undefined) {
    return { page: { items: [], newest: null, oldest: null }, more: false, shown: false };
  }
  const [anchor, other] =
    direction === "followers"
      ? (["target_account_id", "account_id"] as const)
      : (["account_id", "target_account_id"] as const);
  const ascending = page.minId !== undefined;
  const size = readWindow(page.limit);
  const window = singleWindow(
    db,
    `SELECT CAST(f.id AS TEXT) AS id FROM follows f
		WHERE f.${anchor} = ?1 AND f.state = 'accepted' AND ${edgeRangeSql("f.id", "?2", "?3")}
			AND (?5 IS NULL OR ?5 IS ?1 OR NOT ${blocksSql(`f.${other}`, "?5")})
		ORDER BY f.id ${ascending ? "ASC" : "DESC"} LIMIT ?4`,
    size,
    id,
    page.maxId ?? null,
    page.minId ?? page.sinceId ?? null,
    size,
    viewerId,
  );
  const available = members === "available" ? `AND ${availableSql("a.id")}` : "";
  const rows =
    window.candidates.length === 0
      ? []
      : db.all<{ cursor: string; id: string }>(
          `SELECT c.value ->> '$.id' AS cursor, a.id
					FROM json_each(?4) c CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = ${followEdgeSql(other)}
					WHERE ${followListedSql("a.id", "?1", "?2", "?3")} ${available}`,
          id,
          viewerId,
          now,
          windowJson(window),
        );
  const shown = windowPage(window, rows, (row) => row.cursor, page.limit, ascending);
  const presented = accountPage(db, shown, ascending, (row) => row.cursor, presentFor(present, viewerId), admission);
  return { page: presented, more: shown.more || presented.cut === true, shown: true };
}

// VIS-9; Mastodon's FollowRequestsController lists Account.without_suspended (R1); docs/visibility.md "Read bounds".
export const listFollowRequests = userReadOperation<{ page: PageQuery; present: PresentInput }, Page<Account>>(
  (db, { page, present }, { accountId: viewerId }) => {
    const ascending = page.minId !== undefined;
    const size = readWindow(page.limit);
    const window = singleWindow(
      db,
      `SELECT CAST(f.id AS TEXT) AS id FROM follows f
			WHERE f.target_account_id = ?1 AND f.state = 'pending' AND ${edgeRangeSql("f.id", "?2", "?3")}
			ORDER BY f.id ${ascending ? "ASC" : "DESC"} LIMIT ?4`,
      size,
      viewerId,
      page.maxId ?? null,
      page.minId ?? page.sinceId ?? null,
      size,
    );
    const rows =
      window.candidates.length === 0
        ? []
        : db.all<{ cursor: string; id: string }>(
            `SELECT c.value ->> '$.id' AS cursor, a.id
						FROM json_each(?1) c CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = ${followEdgeSql("account_id")}
							${LOCAL_ROW_JOIN}
						WHERE ${availableJoinedSql("a", "l")}`,
            windowJson(window),
          );
    const shown = windowPage(window, rows, (row) => row.cursor, page.limit, ascending);
    return accountPage(db, shown, ascending, (row) => row.cursor, presentFor(present, viewerId));
  },
);
