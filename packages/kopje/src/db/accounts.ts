import {
  type AccountState,
  changeState,
  EMPTY_STATE,
  type StateAction,
  type StateRefusal,
  type StoredTag,
  type TagUse,
} from "../core/account-state";
import { carriedVerification, type VerifiedLink, withVerified } from "../core/links";
import type { AccountHandle, AccountPage, AccountRow, Audience, PageBounds, StoredAccount } from "../core/model";
import { normalizeTag } from "../core/stored";
import { all, one, type SqlValue, update } from "./sql";

const ACCOUNT = `
  SELECT a.*, c.email, c.role, c.domain_blocks_json,
    (SELECT s.created_at FROM statuses s
     WHERE s.account_id = a.id AND s.visibility IN ('public', 'unlisted')
     ORDER BY s.id DESC LIMIT 1) AS last_status_at,
    (SELECT count(*) FROM follows f WHERE f.target_id = a.id AND f.state = 'pending') AS follow_requests_count
  FROM accounts a LEFT JOIN local_credentials c ON c.account_id = a.id WHERE`;

export const ACCOUNT_BY = {
  id: "a.id = ?",
  username: "lower(a.username) = lower(?) AND a.domain IS NULL",
  email: "c.email = ?",
  uri: "a.uri = ?",
  key: "a.public_key_id = ?",
};

type Found = Omit<StoredAccount, "moved">;

function withMoved(sql: SqlStorage, found: Found | null): StoredAccount | null {
  if (found === null) {
    return null;
  }
  const target = found.moved_to_uri === null ? null : one<Found>(sql, `${ACCOUNT} a.uri = ?`, found.moved_to_uri);
  return { ...found, moved: target === null ? null : { ...target, moved: null } };
}

export function findAccount(sql: SqlStorage, by: keyof typeof ACCOUNT_BY, value: string): StoredAccount | null {
  return withMoved(sql, one<Found>(sql, `${ACCOUNT} ${ACCOUNT_BY[by]}`, value));
}

export function updateLocalProfile(
  sql: SqlStorage,
  accountId: string,
  patch: Partial<AccountRow>,
): StoredAccount | null {
  const current = patch.fields_json === undefined ? null : findAccount(sql, "id", accountId);
  const fields =
    current === null || patch.fields_json === undefined
      ? {}
      : { fields_json: carriedVerification(current, patch.fields_json) };
  update(sql, "accounts", { ...patch, ...fields, updated_at: Date.now() }, "id = ? AND is_local = 1", accountId);
  return findAccount(sql, "id", accountId);
}

export function markLinksVerified(sql: SqlStorage, accountId: string, verified: readonly VerifiedLink[]): void {
  const account = findAccount(sql, "id", accountId);
  if (account !== null) {
    update(sql, "accounts", { fields_json: withVerified(account, verified) }, "id = ?", accountId);
  }
}

// The known accounts among the handles a text mentions; a handle without a domain is a local account's.
export function accountsNamed(sql: SqlStorage, handles: readonly AccountHandle[]): StoredAccount[] {
  const named = `${ACCOUNT} lower(a.username) = lower(?) AND COALESCE(lower(a.domain), '') = lower(?)`;
  return handles.flatMap(
    ({ username, domain }) => withMoved(sql, one<Found>(sql, named, username, domain ?? "")) ?? [],
  );
}

// The rows of `from` that `where` keeps, each naming an account in its `member` column.
export type AccountListing = { member: string; from: string; where: string[]; args: SqlValue[] };

// Newest account first, paged by the listed accounts' ids as a timeline is by its statuses'.
export function accountPage(sql: SqlStorage, listing: AccountListing, bounds: PageBounds): AccountPage {
  const { member, from } = listing;
  const where = [...listing.where];
  const args = [...listing.args];
  if (bounds.maxId !== null) {
    where.push(`${member} < ?`);
    args.push(bounds.maxId);
  }
  const above = bounds.minId ?? bounds.sinceId;
  if (above !== null) {
    where.push(`${member} > ?`);
    args.push(above);
  }
  const ascending = bounds.minId !== null;
  const rows = all<{ id: string }>(
    sql,
    `SELECT ${member} AS id FROM ${from} WHERE ${where.join(" AND ")}
     ORDER BY ${member} ${ascending ? "ASC" : "DESC"} LIMIT ?`,
    ...args,
    bounds.limit + 1,
  );
  const page = rows.slice(0, bounds.limit);
  if (ascending) {
    page.reverse();
  }
  return { accounts: page.flatMap((row) => findAccount(sql, "id", row.id) ?? []), more: rows.length > bounds.limit };
}

// The inboxes on other servers an audience is reached at, each once.
export function deliveryInboxes(sql: SqlStorage, audience: Audience): string[] {
  const followers =
    audience.followersOf === null
      ? []
      : all<{ inbox: string }>(
          sql,
          `SELECT DISTINCT COALESCE(a.shared_inbox_uri, a.inbox_uri) AS inbox
           FROM follows f JOIN accounts a ON a.id = f.follower_id
           WHERE f.target_id = ? AND f.state = 'accepted' AND a.is_local = 0 AND a.inbox_uri IS NOT NULL`,
          audience.followersOf,
        );
  const inboxes = new Set(followers.map((row) => row.inbox));
  const reach = (ids: readonly string[], shared: boolean) => {
    for (const id of new Set(ids)) {
      const account = findAccount(sql, "id", id);
      const inbox = (shared ? account?.shared_inbox_uri : null) ?? account?.inbox_uri ?? null;
      if (account?.is_local === 0 && inbox !== null) {
        inboxes.add(inbox);
      }
    }
  };
  reach(audience.shared, true);
  reach(audience.personal, false);
  return [...inboxes];
}

type StateRow = {
  followed_tags_json: string;
  featured_tags_json: string;
  filters_json: string;
  markers_json: string;
  preferences_json: string;
};

// What a local account keeps for itself; null for an account that is not local.
export function keptState(sql: SqlStorage, accountId: string): AccountState | null {
  const row = one<StateRow>(
    sql,
    `SELECT followed_tags_json, featured_tags_json, filters_json, markers_json, preferences_json
     FROM local_credentials WHERE account_id = ?`,
    accountId,
  );
  if (row === null) {
    return null;
  }
  return {
    followedTags: JSON.parse(row.followed_tags_json) as AccountState["followedTags"],
    featuredTags: JSON.parse(row.featured_tags_json) as AccountState["featuredTags"],
    filters: JSON.parse(row.filters_json) as AccountState["filters"],
    markers: JSON.parse(row.markers_json) as AccountState["markers"],
    preferences: JSON.parse(row.preferences_json) as AccountState["preferences"],
    tagUse: null,
  };
}

const POSTED = "s.account_id = ? AND s.reblog_of_id IS NULL AND s.visibility IN ('public', 'unlisted')";
// Mastodon reads an account's recently used hashtags from its latest 1,000 statuses.
const RECENT_STATUSES = 1000;
const RECENT_TAGS = 20;

function tagUseOf(sql: SqlStorage, accountId: string, featured: readonly StoredTag[]): TagUse {
  const use: TagUse = { featured: {}, recent: [] };
  for (const { name } of featured) {
    const tag = normalizeTag(name);
    const counted = one<{ statuses: number; last_status_at: number | null }>(
      sql,
      `SELECT count(*) AS statuses, max(s.created_at) AS last_status_at
       FROM status_tags t JOIN statuses s ON s.id = t.status_id WHERE t.tag = ? AND ${POSTED}`,
      tag,
      accountId,
    );
    use.featured[tag] = { statuses: counted?.statuses ?? 0, lastStatusAt: counted?.last_status_at ?? null };
  }
  const recent = all<{ tag: string }>(
    sql,
    `SELECT t.tag FROM status_tags t
     WHERE t.status_id IN (SELECT s.id FROM statuses s WHERE ${POSTED} ORDER BY s.id DESC LIMIT ?)
     GROUP BY t.tag ORDER BY max(t.status_id) DESC LIMIT ?`,
    accountId,
    RECENT_STATUSES,
    RECENT_TAGS,
  );
  use.recent = recent.map((row) => row.tag);
  return use;
}

// The state as it stands after the action. A read of an account that keeps none answers with an empty one.
export function accountState(
  sql: SqlStorage,
  nextId: () => string,
  { accountId, ...action }: StateAction,
): AccountState | StateRefusal {
  const kept = keptState(sql, accountId);
  if (action.kind === "read") {
    const state = kept ?? EMPTY_STATE;
    return { ...state, tagUse: action.tagUse ? tagUseOf(sql, accountId, state.featuredTags) : null };
  }
  const next = kept === null ? "missing" : changeState(kept, action, nextId, Date.now());
  if (typeof next === "string") {
    return next;
  }
  const columns = {
    followed_tags_json: JSON.stringify(next.followedTags),
    featured_tags_json: JSON.stringify(next.featuredTags),
    filters_json: JSON.stringify(next.filters),
    markers_json: JSON.stringify(next.markers),
  };
  update(sql, "local_credentials", columns, "account_id = ?", accountId);
  return { ...next, tagUse: action.kind === "feature-tag" ? tagUseOf(sql, accountId, next.featuredTags) : null };
}
