import { ACCOUNTS_ID_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { storeMaintenanceError } from "../platform/store-errors";
import type { StoreOperation } from "../platform/store-kernel";
import { grantsAny } from "../security/scopes";
import { streamedAnnouncement, streamedAnnouncementReaction } from "./announcements";
import { canView, deleteAudience, mentionsFilteredFor } from "./audience";
import { authorize, authorizeStream, listenerContext, type UserContext } from "./auth";
import { streamedConversation } from "./conversations";
import { compareIntegers } from "./ids";
import { configuredDomain, configuredOrigin } from "./instance-domain";
import { ownList } from "./lists";
import { mentionedStatus, streamedNotification } from "./notifications";
import { readOperation, sessionOperation } from "./operation";
import { withinRealTimeWindow } from "./real-time-window";
import { presentStatus } from "./status-presenter";
import { journalFull, QUIET_EDIT_SUBJECT } from "./stream-journal";
import { homeStatus, listStatus, ownListStatus, type PublicFeed, publicStatus, tagStatus } from "./timelines";

// The streaming API's operations on the Store's data (Mastodon 4.5's streaming server; the sockets are
// src/stream-hub.ts's): R32 and R33 (docs/visibility.md). A write journals ids (stream_events), and a turn of the hub
// makes each message later, one unit (one subject for one viewer) at a time. The position past a unit is persisted by
// compare-and-set before its messages are sent, so none is sent twice. Delivery is at most once and live: REST is
// authoritative.

// streaming/index.js channelNameToIds
export const STREAM_NAMES: readonly string[] = [
  "user",
  "user:notification",
  "public",
  "public:local",
  "public:remote",
  "public:media",
  "public:local:media",
  "public:remote:media",
  "hashtag",
  "hashtag:local",
  "list",
  "direct",
];

const PUBLIC_STREAMS: readonly string[] = STREAM_NAMES.filter(
  (name) => name === "public" || name.startsWith("public:"),
);

// A hashtag key's tag is normalized and has no colon, so `hashtag:local` is the hashtag #local on `hashtag`.
export function listKey(listId: string): string {
  return `list:${listId}`;
}

export function keyList(key: string): string | null {
  return key.startsWith("list:") ? key.slice("list:".length) : null;
}

export type HashtagStream = "hashtag" | "hashtag:local";

export function hashtagKey(stream: HashtagStream, tag: string): string {
  return `${stream}:${tag}`;
}

export function keyHashtag(key: string): { stream: HashtagStream; tag: string } | null {
  if (key.startsWith("hashtag:local:")) {
    return { stream: "hashtag:local", tag: key.slice("hashtag:local:".length) };
  }
  return key.startsWith("hashtag:") ? { stream: "hashtag", tag: key.slice("hashtag:".length) } : null;
}

function keyPublicFeed(key: string): PublicFeed | null {
  return PUBLIC_STREAMS.includes(key)
    ? { local: key.includes(":local"), remote: key.includes(":remote"), onlyMedia: key.endsWith(":media") }
    : null;
}

// Mastodon's feeds that need filtering per connection.
export function isFeedKey(key: string): boolean {
  return keyPublicFeed(key) !== null || keyHashtag(key) !== null;
}

// streaming/index.js checkScopes and channelsForUserStream
export type StreamGrant = { statuses: boolean; notifications: boolean };

function streamGrant(scopes: readonly string[]): StreamGrant {
  return {
    statuses: grantsAny(scopes, "read:statuses"),
    notifications: grantsAny(scopes, "read:notifications"),
  };
}

export function maySubscribe(grant: StreamGrant, stream: string): boolean {
  return stream === "user:notification" ? grant.notifications : grant.statuses;
}

function carriesNotifications(grant: StreamGrant, key: string): boolean {
  switch (key) {
    case "user:notification":
      return grant.notifications;
    case "user":
      return grant.statuses && grant.notifications;
    default:
      return false;
  }
}

export function mayCarry(kind: string, grant: StreamGrant, key: string): boolean {
  const timeline = key === "user" || keyList(key) !== null || isFeedKey(key);
  switch (kind) {
    case "notification":
    case "merged":
      return carriesNotifications(grant, key);
    case "status":
    case "quiet_edit":
    case "delete":
      return timeline && grant.statuses;
    case "edit":
      return timeline ? grant.statuses : key === "user:notification" && grant.notifications;
    case "conversation":
      return key === "direct" && grant.statuses;
    case "announcement":
    case "announcement_reaction":
      return key === "user" && grant.statuses;
    default:
      return false;
  }
}

// R32. A row over the caps is truncated and logged, never refused, so the capture never fails the delete. Tests lower
// the bytes.
export const CAPTURE_LIMITS = { boosts: 40, viewerBytes: 16 * 1024, tombstoneBytes: 27 * 1024 };

export const CONVERSATIONS_PER_TURN = 20;

export const PRUNE_BATCH = 500;

// DATA-6: read as TEXT and bound back with CAST. A REAL ceiling a trigger stored past 2^63 - 1 is read through
// CAST(… AS INTEGER) first, or no comparison takes it.
export type StreamPosition = { event: string; subject: string; account: string | null };

// Mastodon's accountFromToken joins users, so an app token fails.
export const streamAccept = readOperation<
  { tokenHash: string; now: number },
  { status: "ok"; accountId: string; grant: StreamGrant; since: string } | { status: "unauthenticated" }
>((db, { tokenHash, now }) => {
  if (db.first("SELECT 1 AS x FROM kopje_state WHERE name = 'unpublished'") !== undefined) {
    throw storeMaintenanceError("unpublished");
  }
  const auth = authorize(db, { tokenHash, scope: null, now });
  if (auth.status !== "ok" || auth.viewer.accountId === null) {
    return { status: "unauthenticated" };
  }
  return {
    status: "ok",
    accountId: auth.viewer.accountId,
    grant: streamGrant(auth.viewer.scopes),
    since: journalHead(db),
  };
});

// VIS-26
export const streamTokens = readOperation<
  { sockets: readonly { tokenHash: string; accountId: string }[]; now: number },
  string[]
>((db, { sockets, now }) => {
  const valid: string[] = [];
  for (const { tokenHash, accountId } of sockets) {
    if (authorizeStream(db, accountId, [tokenHash], now).context !== null) {
      valid.push(tokenHash);
    }
  }
  return valid;
});

export type StreamSubject = { index: string; id: string };

export type StreamEvent = { id: string; kind: string; subject: string; viewers: string[] };

export const streamEvents = readOperation<
  { limit: number },
  { position: StreamPosition; ceiling: string; events: StreamEvent[]; head: string; tail: string }
>((db, { limit }) => {
  const { position, ceiling } = readCursor(db);
  // RES-7: a correlated lookup the plan cannot turn into a walk of the notifications.
  const rows = db.all<{ id: string; kind: string; subject: string; recipient: string | null }>(
    `SELECT CAST(e.id AS TEXT) AS id, e.kind, e.subject,
			CASE WHEN e.kind = 'notification'
				THEN (SELECT n.account_id FROM notifications n WHERE n.id = CAST(e.subject AS INTEGER)) END AS recipient
		FROM stream_events e
		WHERE e.id > CAST(?1 AS INTEGER) OR (e.id = CAST(?1 AS INTEGER) AND ?3 IS NOT NULL) ORDER BY e.id LIMIT ?2`,
    position.event,
    limit,
    position.account,
  );
  const listeners = new Map<string, string[]>();
  const listening = (keys: readonly string[]) => {
    const name = keys.join(",");
    let accounts = listeners.get(name);
    if (accounts === undefined) {
      accounts = db
        .all<{ account_id: string }>(
          `SELECT DISTINCT account_id FROM stream_subscriptions
					WHERE stream_key IN (SELECT value FROM json_each(?)) OR (stream_key > 'list:' AND stream_key < 'list;')
					ORDER BY account_id`,
          JSON.stringify(keys),
        )
        .map((row) => row.account_id);
      listeners.set(name, accounts);
    }
    return accounts;
  };
  let userListeners: string[] | null = null;
  let publicListeners: string[] | null = null;
  const fedByStatus = new Map<string, string[]>();
  const fed = (statusId: string) => {
    let found = fedByStatus.get(statusId);
    if (found === undefined) {
      found = readFed(statusId);
      fedByStatus.set(statusId, found);
    }
    return found;
  };
  const readFed = (statusId: string): string[] => {
    const shown = db.first(
      "SELECT 1 AS x FROM statuses WHERE id = ? AND visibility = 'public' AND reblog_of_id IS NULL",
      statusId,
    );
    if (shown === undefined) {
      return [];
    }
    publicListeners ??= db
      .all<{ account_id: string }>(
        `SELECT DISTINCT account_id FROM stream_subscriptions WHERE stream_key >= 'public' AND stream_key < 'public;'`,
      )
      .map((row) => row.account_id);
    const tagged = db
      .all<{ account_id: string }>(
        `SELECT ss.account_id FROM status_tags t
					CROSS JOIN stream_subscriptions ss ON ss.stream_key IN ('hashtag:' || t.name, 'hashtag:local:' || t.name)
				WHERE t.status_id = ?`,
        statusId,
      )
      .map((row) => row.account_id);
    return [...publicListeners, ...tagged];
  };
  const merged = (...lists: string[][]) => [...new Set(lists.flat())].toSorted();
  const events = rows.map((row): StreamEvent => {
    const quiet = row.kind === "edit" && row.subject.startsWith(QUIET_EDIT_SUBJECT);
    const kind = quiet ? "quiet_edit" : row.kind;
    const subject = quiet ? row.subject.slice(QUIET_EDIT_SUBJECT.length) : row.subject;
    let viewers: string[];
    switch (kind) {
      case "notification":
        viewers = row.recipient === null ? [] : [row.recipient];
        break;
      case "merged":
      case "conversation":
        viewers = [subject];
        break;
      case "status":
      case "quiet_edit":
        viewers = merged(listening(["user"]), fed(subject));
        break;
      case "edit":
        viewers = merged(listening(["user", "user:notification"]), fed(subject));
        break;
      case "announcement":
      case "announcement_reaction":
        userListeners ??= db
          .all<{ account_id: string }>(
            "SELECT DISTINCT account_id FROM stream_subscriptions WHERE stream_key = 'user' ORDER BY account_id",
          )
          .map((r) => r.account_id);
        viewers = userListeners;
        break;
      default:
        viewers = [];
    }
    const after = row.id === position.event ? position.account : null;
    if (after !== null) {
      viewers = viewers.filter((viewer) => viewer > after);
    }
    return { id: row.id, kind, subject, viewers };
  });
  // Each bound its own subquery: min and max together would scan the journal.
  const span = db.first<{ head: string; tail: string }>(
    `SELECT CAST(coalesce((SELECT max(id) FROM stream_events), 0) AS TEXT) AS head,
			CAST(coalesce((SELECT min(id) FROM stream_events), 0) AS TEXT) AS tail`,
  );
  return { position, ceiling, events, head: span?.head ?? "0", tail: span?.tail ?? "0" };
});

export type StreamUnitAfter = { account: string; subject: string } | null;

export const streamDeleteUnits = readOperation<
  { eventId: string; statusId: string; after: StreamUnitAfter; rows: number },
  { units: { viewer: string; subject: StreamSubject; lists: string[] }[]; next: StreamUnitAfter }
>((db, { eventId, statusId, after, rows }) => {
  const captured = db.all<{ account_id: string; lists: string; boosts: string }>(
    `SELECT account_id, lists, boosts FROM stream_delete_viewers
		WHERE event_id = CAST(?1 AS INTEGER) AND account_id >= ?2
		ORDER BY account_id LIMIT ?3`,
    eventId,
    after?.account ?? "",
    rows,
  );
  const units = captured.flatMap((row) =>
    [[statusId, JSON.parse(row.lists) as string[]] as const, ...(JSON.parse(row.boosts) as [string, string[]][])]
      .map(([id, lists], index) => ({
        viewer: row.account_id,
        subject: { index: String(index), id },
        lists: [...lists],
      }))
      .filter(
        (unit) =>
          after === null || unit.viewer > after.account || compareIntegers(unit.subject.index, after.subject) > 0,
      ),
  );
  const last = captured.at(-1);
  return {
    units,
    next:
      captured.length < rows || last === undefined
        ? null
        : { account: last.account_id, subject: String(Number.MAX_SAFE_INTEGER) },
  };
});

// RES-6 (test/status-bounds.test.ts "bounds a stream unit's isolate peak by the most a subject presents").
export const STREAM_EVENT_NAMES = [
  "update",
  "status.update",
  "delete",
  "notification",
  "notifications_merged",
  "conversation",
  "announcement",
  "announcement.delete",
  "announcement.reaction",
] as const;

export type StreamUnit = {
  grants: Record<string, StreamGrant>;
  event: (typeof STREAM_EVENT_NAMES)[number] | "";
  payload: unknown;
  streams: { stream: string; needs: StreamGrant }[];
  checks: number;
};

const STATUSES: StreamGrant = { statuses: true, notifications: false };
const NOTIFICATIONS: StreamGrant = { statuses: false, notifications: true };
const BOTH: StreamGrant = { statuses: true, notifications: true };

// R33, R32; UNIT_WORST in stream-hub.ts counts the checks.
export const streamUnit = readOperation(unitOf);

export const streamUnitAdvance = sessionOperation<
  UnitInput & { from: StreamPosition; to: StreamPosition },
  StreamUnit | null
>((db, { from, to, ...input }) => {
  const made = unitOf(db, input);
  return advance(db, from, to) ? made : null;
});

type UnitInput = {
  kind: string;
  subject: string;
  accountId: string;
  tokenHashes: readonly string[];
  lists?: readonly string[];
  feeds?: readonly string[];
  eventId?: string;
  now: number;
};

function unitOf(
  db: Db,
  { kind, subject, accountId, tokenHashes, lists = [], feeds = [], eventId, now }: UnitInput,
): StreamUnit {
  const { scopes, context } = authorizeStream(db, accountId, tokenHashes, now);
  const grants = Object.fromEntries([...scopes].map(([hash, granted]) => [hash, streamGrant(granted)]));
  const none: StreamUnit = { grants, event: "", payload: null, streams: [], checks: 0 };
  const domain = configuredDomain(db);
  const origin = configuredOrigin(domain);
  if (context === null || origin === null) {
    return none;
  }
  const notified = Object.values(grants).some((grant) => grant.notifications);
  switch (kind) {
    case "notification": {
      const notification = notified ? streamedNotification(db, context, subject, { origin }, () => domain) : null;
      return notification === null
        ? { ...none, checks: notified ? 1 : 0 }
        : {
            grants,
            event: "notification",
            payload: notification,
            streams: [
              { stream: "user", needs: BOTH },
              { stream: "user:notification", needs: NOTIFICATIONS },
            ],
            checks: 1,
          };
    }
    case "status": {
      const fresh = withinRealTimeWindow(db, subject);
      const home = fresh ? homeStatus(db, context, subject) : null;
      const listed = fresh ? listedIn(db, context, lists, subject) : [];
      const fed = fresh ? fedIn(db, context, feeds, subject) : NOT_FED;
      const shown = home ?? listed[0]?.status ?? fed.status;
      const status = shown === null ? null : presentStatus(db, shown, { origin, viewer: context, streamed: true });
      const checks = fresh ? 1 + lists.length + fed.checks : 0;
      if (status === null) {
        return { ...none, checks };
      }
      const streams: StreamUnit["streams"] = home === null ? [] : [{ stream: "user", needs: STATUSES }];
      return {
        grants,
        event: "update",
        payload: status,
        streams: [...streams, ...listStreams(listed), ...feedStreams(fed.keys)],
        checks,
      };
    }
    case "edit":
    case "quiet_edit": {
      // Mastodon's skip_notifications sends the mentioned accounts nothing.
      const readsMention = notified && kind === "edit";
      const home = homeStatus(db, context, subject);
      const mention = readsMention ? mentionedStatus(db, context, subject) : null;
      const listed = listedIn(db, context, lists, subject);
      const fed = fedIn(db, context, feeds, subject);
      const shown = home ?? mention ?? listed[0]?.status ?? fed.status;
      const status = shown === null ? null : presentStatus(db, shown, { origin, viewer: context, streamed: true });
      const checks = (readsMention ? 2 : 1) + lists.length + fed.checks;
      if (status === null) {
        return { ...none, checks };
      }
      const streams: StreamUnit["streams"] = [];
      if (home !== null || mention !== null) {
        streams.push({ stream: "user", needs: home !== null ? STATUSES : BOTH });
      }
      if (mention !== null) {
        streams.push({ stream: "user:notification", needs: NOTIFICATIONS });
      }
      return {
        grants,
        event: "status.update",
        payload: status,
        streams: [...streams, ...listStreams(listed), ...feedStreams(fed.keys)],
        checks,
      };
    }
    case "delete": {
      // R32
      const owned = lists.filter((id) => ownList(db, accountId, id) !== undefined);
      const fedKeys = feeds.length > 0 && eventId !== undefined ? tombstoneFeeds(db, eventId, subject, feeds) : [];
      return {
        grants,
        event: "delete",
        payload: subject,
        streams: [
          { stream: "user", needs: STATUSES },
          ...owned.map((id) => ({ stream: listKey(id), needs: STATUSES })),
          ...feedStreams(fedKeys),
        ],
        checks: lists.length + (feeds.length > 0 ? 1 : 0),
      };
    }
    case "merged":
      return notified
        ? {
            grants,
            event: "notifications_merged",
            payload: "1",
            streams: [
              { stream: "user", needs: BOTH },
              { stream: "user:notification", needs: NOTIFICATIONS },
            ],
            checks: 0,
          }
        : none;
    case "announcement": {
      const { event, payload } = streamedAnnouncement(db, subject, origin);
      return { grants, event, payload, streams: [{ stream: "user", needs: STATUSES }], checks: 1 };
    }
    case "announcement_reaction": {
      const payload = streamedAnnouncementReaction(db, subject);
      return payload === null
        ? { ...none, checks: 1 }
        : {
            grants,
            event: "announcement.reaction",
            payload,
            streams: [{ stream: "user", needs: STATUSES }],
            checks: 1,
          };
    }
    case "conversation": {
      const conversation = streamedConversation(db, context, subject, { origin });
      return conversation === null
        ? { ...none, checks: 1 }
        : {
            grants,
            event: "conversation",
            payload: conversation,
            streams: [{ stream: "direct", needs: STATUSES }],
            checks: 1,
          };
    }
    default:
      return none;
  }
}

function listedIn(db: Db, viewer: UserContext, lists: readonly string[], statusId: string) {
  return lists.flatMap((id) => {
    const status = listStatus(db, viewer, id, statusId);
    return status === null ? [] : [{ id, status }];
  });
}

function listStreams(listed: readonly { id: string }[]): StreamUnit["streams"] {
  return listed.map(({ id }) => ({ stream: listKey(id), needs: STATUSES }));
}

function feedStreams(keys: readonly string[]): StreamUnit["streams"] {
  return keys.map((key) => ({ stream: key, needs: STATUSES }));
}

type Fed = { keys: string[]; status: ReturnType<typeof publicStatus>; checks: number };

const NOT_FED: Fed = { keys: [], status: null, checks: 0 };

// Mastodon's streaming server filters these per connection.
function fedIn(db: Db, viewer: UserContext, feeds: readonly string[], statusId: string): Fed {
  let status: Fed["status"] = null;
  const keys = feeds.filter((key) => {
    const found = feedStatus(db, viewer, key, statusId);
    status ??= found;
    return found !== null;
  });
  if (keys.length === 0) {
    return { ...NOT_FED, checks: feeds.length };
  }
  if (mentionsFilteredFor(db, viewer.accountId, viewer.now, statusId)) {
    return { ...NOT_FED, checks: feeds.length + 1 };
  }
  return { keys, status, checks: feeds.length + 1 };
}

function feedStatus(db: Db, viewer: UserContext, key: string, statusId: string) {
  const feed = keyPublicFeed(key);
  if (feed !== null) {
    return publicStatus(db, viewer, feed, statusId);
  }
  const hashtag = keyHashtag(key);
  return hashtag === null ? null : tagStatus(db, viewer, hashtag.tag, hashtag.stream === "hashtag:local", statusId);
}

// R32
type Tombstone = { local: boolean; media: boolean; tags: string[] };

// Mastodon's RemoveStatusService#remove_from_public, remove_from_media and remove_from_hashtags.
function tombstoneCarries(t: Tombstone, key: string): boolean {
  const feed = keyPublicFeed(key);
  if (feed !== null) {
    return (!feed.local || t.local) && (!feed.remote || !t.local) && (!feed.onlyMedia || t.media);
  }
  const hashtag = keyHashtag(key);
  return hashtag !== null && t.tags.includes(hashtag.tag) && (hashtag.stream === "hashtag" || t.local);
}

function tombstoneFeeds(db: Db, eventId: string, subject: string, feeds: readonly string[]): string[] {
  const row = db.first<{ local: number; media: number; tags: string }>(
    `SELECT t.local, t.media, t.tags FROM stream_delete_tombstones t
		WHERE t.event_id = CAST(?1 AS INTEGER) AND (SELECT e.subject FROM stream_events e WHERE e.id = t.event_id) = ?2`,
    eventId,
    subject,
  );
  if (row === undefined) {
    return [];
  }
  const tombstone = { local: row.local === 1, media: row.media === 1, tags: JSON.parse(row.tags) as string[] };
  return feeds.filter((key) => tombstoneCarries(tombstone, key));
}

// R32, R3. The capture never fails the delete.
export function streamDelete(db: Db, statusId: string, now: number): void {
  const listening = new Map<string, string[]>();
  const feeds = new Map<string, string[]>();
  for (const row of db.all<{ account_id: string; stream_key: string }>(
    `SELECT account_id, stream_key FROM stream_subscriptions
		WHERE stream_key = 'user' OR (stream_key > 'list:' AND stream_key < 'list;')
			OR (stream_key >= 'public' AND stream_key < 'public;') OR (stream_key > 'hashtag:' AND stream_key < 'hashtag;')
		ORDER BY account_id`,
  )) {
    if (isFeedKey(row.stream_key)) {
      feeds.set(row.account_id, [...(feeds.get(row.account_id) ?? []), row.stream_key]);
      continue;
    }
    const lists = listening.get(row.account_id) ?? [];
    const list = keyList(row.stream_key);
    if (list !== null) {
      lists.push(list);
    }
    listening.set(row.account_id, lists);
  }
  const tombstone = feeds.size === 0 ? null : tombstoneOf(db, statusId, [...feeds.values()].flat());
  const fed =
    tombstone === null
      ? []
      : [...feeds]
          .filter(([account, keys]) => !listening.has(account) && keys.some((key) => tombstoneCarries(tombstone, key)))
          .map(([account]) => account);
  if (listening.size === 0 && fed.length === 0) {
    return;
  }
  if (journalFull(db, "delete")) {
    return;
  }
  const audience = [
    ...deleteAudience(db, statusId, [...listening.keys()].toSorted(), CAPTURE_LIMITS.boosts),
    ...fed.flatMap((accountId) => (canView(db, accountId, statusId) ? [{ accountId, boosts: [] }] : [])),
  ].toSorted((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  if (audience.length === 0) {
    return;
  }
  const event = db.first<{ id: string }>(
    "INSERT INTO stream_events (kind, subject, created_at) VALUES ('delete', ?, ?) RETURNING CAST(id AS TEXT) AS id",
    statusId,
    new Date(now).toISOString(),
  )!.id;
  if (tombstone !== null) {
    db.run(
      "INSERT INTO stream_delete_tombstones (event_id, local, media, tags) VALUES (CAST(? AS INTEGER), ?, ?, ?)",
      event,
      tombstone.local ? 1 : 0,
      tombstone.media ? 1 : 0,
      JSON.stringify(tombstone.tags),
    );
  }
  for (const viewer of audience) {
    const owned = (listening.get(viewer.accountId) ?? []).flatMap((id) => ownList(db, viewer.accountId, id) ?? []);
    const context = listenerContext(viewer.accountId, now);
    const lists = (id: string) =>
      owned.filter((list) => ownListStatus(db, context, list, id) !== null).map((list) => list.id);
    const row = captureRow(
      lists(statusId),
      viewer.boosts.map((boost) => [boost, lists(boost)]),
    );
    db.run(
      "INSERT INTO stream_delete_viewers (event_id, account_id, lists, boosts) VALUES (CAST(? AS INTEGER), ?, ?, ?)",
      event,
      viewer.accountId,
      row.lists,
      row.boosts,
    );
  }
}

// Mastodon publishes no other delete on its feeds.
function tombstoneOf(db: Db, statusId: string, keys: readonly string[]): Tombstone | null {
  const status = db.first<{ local: number; media: number }>(
    `SELECT a.domain IS NULL AS local,
			EXISTS (SELECT 1 FROM media_attachments m WHERE m.status_id = s.id AND m.shown = 1) AS media
		FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
		WHERE s.id = ? AND s.visibility = 'public' AND s.reblog_of_id IS NULL`,
    statusId,
  );
  if (status === undefined) {
    return null;
  }
  const subscribed = new Set(keys.flatMap((key) => keyHashtag(key)?.tag ?? []));
  const tags = db
    .all<{ name: string }>(
      `SELECT name FROM status_tags WHERE status_id = ?1 AND name IN (SELECT value FROM json_each(?2))
			ORDER BY name`,
      statusId,
      JSON.stringify([...subscribed]),
    )
    .map((row) => row.name);
  const size = () => new TextEncoder().encode(JSON.stringify(tags)).byteLength;
  if (size() > CAPTURE_LIMITS.tombstoneBytes) {
    while (tags.length > 0 && size() > CAPTURE_LIMITS.tombstoneBytes) {
      tags.pop();
    }
    console.warn({ event: "kopje.stream.capture-truncated", tags: tags.length });
  }
  const tombstone = { local: status.local === 1, media: status.media === 1, tags };
  return keys.some((key) => tombstoneCarries(tombstone, key)) ? tombstone : null;
}

function captureRow(lists: string[], boosts: [string, string[]][]): { lists: string; boosts: string } {
  const kept = { lists: [...lists], boosts: [...boosts] };
  const size = () => JSON.stringify(kept.boosts).length + JSON.stringify(kept.lists).length;
  let truncated = false;
  while (size() > CAPTURE_LIMITS.viewerBytes && (kept.boosts.length > 0 || kept.lists.length > 0)) {
    truncated = true;
    if (kept.boosts.length > 0) {
      kept.boosts.pop();
    } else {
      kept.lists.pop();
    }
  }
  if (truncated) {
    console.warn({
      event: "kopje.stream.capture-truncated",
      boosts: kept.boosts.length,
      lists: kept.lists.length,
    });
  }
  return { lists: JSON.stringify(kept.lists), boosts: JSON.stringify(kept.boosts) };
}

export const streamAdvance = sessionOperation<{ from: StreamPosition; to: StreamPosition }, boolean>(
  (db, { from, to }) => advance(db, from, to),
);

function advance(db: Db, from: StreamPosition, to: StreamPosition): boolean {
  return (
    db.run(
      `UPDATE stream_cursor SET event_id = CAST(?4 AS INTEGER), subject = CAST(?5 AS INTEGER), account_id = ?6
			WHERE id = 1 AND event_id = CAST(?1 AS INTEGER) AND subject = CAST(?2 AS INTEGER) AND account_id IS ?3`,
      from.event,
      from.subject,
      from.account,
      to.event,
      to.subject,
      to.account,
    ) === 1
  );
}

export const streamEnterConversation = sessionOperation<
  { from: StreamPosition; eventId: string; owner: string },
  string | null
>((db, { from, eventId, owner }) => {
  const row = db.first<{ ceiling: string }>(
    `UPDATE stream_cursor SET event_id = CAST(?4 AS INTEGER), subject = 0, account_id = ?5,
			ceiling = coalesce((SELECT seq FROM stream_conversation_marks WHERE account_id = ?5), 0)
		WHERE id = 1 AND event_id = CAST(?1 AS INTEGER) AND subject = CAST(?2 AS INTEGER) AND account_id IS ?3
		RETURNING CAST(CAST(ceiling AS INTEGER) AS TEXT) AS ceiling`,
    from.event,
    from.subject,
    from.account,
    eventId,
    owner,
  );
  return row?.ceiling ?? null;
});

// Keeps the newest journal row: the journal has no AUTOINCREMENT counter. The capture rows name their event by id only,
// so nothing cascades.
export const streamPrune = sessionOperation<{ upTo: string }, { pruned: number; more: boolean }>((db, { upTo }) => {
  const changes = () => db.first<{ n: number }>("SELECT changes() AS n")?.n ?? 0;
  db.run(
    `DELETE FROM stream_events WHERE id IN (SELECT id FROM stream_events
			WHERE id <= CAST(?1 AS INTEGER) AND id < (SELECT max(id) FROM stream_events) ORDER BY id LIMIT ?2)`,
    upTo,
    PRUNE_BATCH,
  );
  const pruned = changes();
  let left = PRUNE_BATCH - pruned;
  if (left > 0) {
    db.run(
      `DELETE FROM stream_delete_viewers WHERE (event_id, account_id) IN (SELECT event_id, account_id
				FROM stream_delete_viewers
				WHERE event_id <= CAST(?1 AS INTEGER) AND event_id < (SELECT max(id) FROM stream_events)
				ORDER BY event_id, account_id LIMIT ?2)`,
      upTo,
      left,
    );
    left -= changes();
  }
  if (left > 0) {
    db.run(
      `DELETE FROM stream_delete_tombstones WHERE event_id IN (SELECT event_id FROM stream_delete_tombstones
				WHERE event_id <= CAST(?1 AS INTEGER) AND event_id < (SELECT max(id) FROM stream_events) ORDER BY event_id
				LIMIT ?2)`,
      upTo,
      left,
    );
  }
  const more =
    db.first(
      `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM stream_events
					WHERE id <= CAST(?1 AS INTEGER) AND id < (SELECT max(id) FROM stream_events))
				OR EXISTS (SELECT 1 FROM stream_delete_viewers
					WHERE event_id <= CAST(?1 AS INTEGER) AND event_id < (SELECT max(id) FROM stream_events))
				OR EXISTS (SELECT 1 FROM stream_delete_tombstones
					WHERE event_id <= CAST(?1 AS INTEGER) AND event_id < (SELECT max(id) FROM stream_events))`,
      upTo,
    ) !== undefined;
  return { pruned, more };
});

export type StreamKeys = readonly { key: string; sockets: number }[];

export const streamRegister = sessionOperation<{ accountId: string; keys: StreamKeys }, { convSeq: string | null }>(
  (db, { accountId, keys }) => {
    db.run("DELETE FROM stream_subscriptions WHERE account_id = ?", accountId);
    insertKeys(db, accountId, keys);
    if (!keys.some(({ key }) => key === "direct")) {
      return { convSeq: null };
    }
    db.run(
      `INSERT INTO stream_conversation_marks (account_id, seq)
			SELECT ?1, coalesce((SELECT max(stream_seq) FROM conversations WHERE account_id = ?1), 0)
			ON CONFLICT (account_id) DO NOTHING`,
      accountId,
    );
    return {
      convSeq: db.first<{ seq: string }>(
        "SELECT CAST(CAST(seq AS INTEGER) AS TEXT) AS seq FROM stream_conversation_marks WHERE account_id = ?",
        accountId,
      )!.seq,
    };
  },
);

// Mastodon's authorizeListAccess
export const streamListOwned = readOperation<{ accountId: string; listId: string }, boolean>(
  (db, { accountId, listId }) => ownList(db, accountId, listId) !== undefined,
);

export const streamConversations = readOperation<
  { accountId: string; after: string; upTo: string; limit: number },
  { id: string; seq: string }[]
>((db, { accountId, after, upTo, limit }) =>
  db
    .all<{ id: string; seq: string }>(
      `SELECT CAST(id AS TEXT) AS id, CAST(CAST(stream_seq AS INTEGER) AS TEXT) AS seq FROM conversations
				WHERE account_id = ?1 AND stream_seq > CAST(?2 AS INTEGER) AND stream_seq <= CAST(?4 AS INTEGER)
			ORDER BY stream_seq DESC LIMIT ?3`,
      accountId,
      after,
      limit,
      upTo,
    )
    .toReversed(),
);

export function streamMerged(db: Db, accountId: string, now: string): void {
  const listening = db.first(
    "SELECT 1 AS x FROM stream_subscriptions WHERE account_id = ? AND stream_key IN ('user', 'user:notification')",
    accountId,
  );
  if (listening === undefined) {
    return;
  }
  if (journalFull(db, "merged")) {
    return;
  }
  db.run("INSERT INTO stream_events (kind, subject, created_at) VALUES ('merged', ?, ?)", accountId, now);
}

export const streamReconcile = sessionOperation<{ accounts: readonly { accountId: string; keys: StreamKeys }[] }, null>(
  (db, { accounts }) => {
    db.run("DELETE FROM stream_subscriptions");
    for (const { accountId, keys } of accounts) {
      insertKeys(db, accountId, keys);
    }
    return null;
  },
);

export const streamCaughtUp = readOperation<void, boolean>((db) => {
  const position = readPosition(db);
  const head = journalHead(db);
  return head === "0" || (compareIntegers(position.event, head) >= 0 && position.account === null);
});

export const STREAM_OPERATIONS: ReadonlySet<StoreOperation<never, unknown>> = new Set<StoreOperation<never, unknown>>([
  streamAdvance,
  streamEnterConversation,
  streamPrune,
  streamRegister,
  streamReconcile,
  streamUnitAdvance,
]);

function insertKeys(db: Db, accountId: string, keys: StreamKeys): void {
  for (const { key, sockets } of keys) {
    db.run(
      "INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, ?, ?)",
      accountId,
      key,
      sockets,
    );
  }
}

function readCursor(db: Db): { position: StreamPosition; ceiling: string } {
  const row = db.first<{ event_id: string; subject: string; account_id: string | null; ceiling: string | null }>(
    `SELECT CAST(event_id AS TEXT) AS event_id, CAST(subject AS TEXT) AS subject, account_id,
			CAST(CAST(ceiling AS INTEGER) AS TEXT) AS ceiling
		FROM stream_cursor WHERE id = 1`,
  );
  return {
    position: { event: row?.event_id ?? "0", subject: row?.subject ?? "0", account: row?.account_id ?? null },
    ceiling: row?.ceiling ?? "0",
  };
}

function readPosition(db: Db): StreamPosition {
  return readCursor(db).position;
}

function journalHead(db: Db): string {
  return (
    db.first<{ head: string }>("SELECT CAST(coalesce((SELECT max(id) FROM stream_events), 0) AS TEXT) AS head")?.head ??
    "0"
  );
}
