import type { Db } from "../db/sql";
import { sameOrigin } from "../platform/http-url";
import { STATUS_URI_LIMIT, withinIdentityBound } from "../platform/identity-bounds";
import { isDistributable, type Visibility } from "./audience";
import type { RemoteRepliesInput } from "./remote-status-reads";

// The create walks of replies collections (reply-walks.ts): Mastodon 4.7.5's Create#fetch_replies, which hands a
// created status's replies to FetchRepliesService: it reads their first page only and fetches its first MAX_REPLIES
// items on the host of the status's account, each of which, created, does the same. Here a create walk (kind 1) records
// those items as nodes, walked with a context walk's steps, but reading first pages only and within
// CREATE_WALK_STATUSES and CREATE_WALK_PAGES. Only paths storing what was delivered or what a user asked for start one
// (StoreContext.readReplies); nothing a walk stores, verifies or syncs does, so no walk's caps start afresh
// (docs/mastodon-deviations.md, "Replies collections").

// By stored number (reply_walk_nodes.stage).
export const STAGES = ["status", "collection", "page", "replies"] as const;
export type WalkStage = (typeof STAGES)[number];
export const [PENDING, DONE, DEFERRED] = [0, 1, 2];
export const [CONTEXT_WALK, CREATE_WALK] = [0, 1];

// FetchRepliesService::MAX_REPLIES.
export const CREATE_WALK_ITEMS = 5;
// Nodes a create walk records, the root included, and collection documents it hands out, fetched or not (Mastodon:
// 1,000 statuses a request, FetchRemoteStatusService::DISCOVERIES_PER_REQUEST).
export const CREATE_WALK_STATUSES = 20;
export const CREATE_WALK_PAGES = 10;
// A waiting create walk's due_at: due on any clock, so the claims' seek of reply_walks_due (kind, due_at, rowid) takes
// waiting create walks by rowid, in the order recorded, whatever any clock says. queued_at only ages the walk
// (REFRESH_RUNNING_MS).
export const CREATE_WALK_WAITING = 0;

// An http(s) URI within STATUS_URI_LIMIT (UTF-8 bytes as JSON writes it, which bounds the raw bytes the columns' CHECKs
// hold to 4096), without NUL.
export function walkUri(value: string): boolean {
  if (!withinIdentityBound(value, STATUS_URI_LIMIT) || value.includes("\0")) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

// The first CREATE_WALK_ITEMS ids a walk may record on the node's origin (FetchRepliesService#filter_replies passes any
// other origin, this instance's included), stored or not, as FetchReplyWorker updates a stored one. Each once, in
// order.
export function createItems(entries: readonly (string | null)[], nodeUri: string): string[] {
  const taken = entries
    .filter((uri): uri is string => uri !== null && walkUri(uri) && sameOrigin(uri, nodeUri))
    .slice(0, CREATE_WALK_ITEMS);
  return [...new Set(taken)];
}

// Recorded in the creating store's transaction when there is work: a public or unlisted status whose embedded first
// page lists items createItems keeps, or whose replies collection or first page is a URI on its origin. Queued at
// `storeNow`, waiting (CREATE_WALK_WAITING). Writes one walk row and at most 1 + CREATE_WALK_ITEMS nodes.
export function recordCreateWalk(
  db: Db,
  status: { id: string; uri: string; visibility: Visibility },
  replies: RemoteRepliesInput | null | undefined,
  storeNow: number,
): void {
  if (replies === null || replies === undefined || !isDistributable(status.visibility)) {
    return;
  }
  const items = "items" in replies ? createItems(replies.items, status.uri) : [];
  if ("items" in replies ? items.length === 0 : !walkUri(replies.uri) || !sameOrigin(replies.uri, status.uri)) {
    return;
  }
  const recorded = db.run(
    `INSERT INTO reply_walks (status_id, kind, queued_at, due_at, next_seq, nodes)
		VALUES (?1, ${CREATE_WALK}, ?2, ${CREATE_WALK_WAITING}, ?3, ?3) ON CONFLICT DO NOTHING`,
    status.id,
    storeNow,
    1 + items.length,
  );
  if (recorded === 0) {
    return;
  }
  if ("items" in replies) {
    db.run(
      `INSERT INTO reply_walk_nodes (status_id, uri, seq, state, valid) VALUES (?, ?, 0, ${DONE}, 1)`,
      status.id,
      status.uri,
    );
    items.forEach((uri, i) =>
      db.run("INSERT INTO reply_walk_nodes (status_id, uri, seq) VALUES (?, ?, ?)", status.id, uri, i + 1),
    );
    return;
  }
  db.run(
    "INSERT INTO reply_walk_nodes (status_id, uri, seq, stage, valid, fetch) VALUES (?, ?, 0, ?, 1, ?)",
    status.id,
    status.uri,
    STAGES.indexOf(replies.stage),
    replies.uri,
  );
}

// A store that recorded one asks the Queue for a jobs round (inbox.ts).
export function createWalkDue(db: Db, storeNow: number): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM reply_walks INDEXED BY reply_walks_due WHERE kind = ${CREATE_WALK} AND due_at <= ? LIMIT 1`,
      storeNow,
    ) !== undefined
  );
}
