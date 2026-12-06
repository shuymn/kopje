import type { Db } from "../db/sql";
import { sameOrigin } from "../platform/http-url";
import { STATUS_URI_LIMIT, withinIdentityBound } from "../platform/identity-bounds";
import { isDistributable, type Visibility } from "./audience";
import type { RemoteRepliesInput } from "./remote-status-reads";

// The create walks of replies collections: Mastodon 4.7.5's Create#fetch_replies and FetchRepliesService, within
// CREATE_WALK_STATUSES and CREATE_WALK_PAGES. Nothing a walk stores starts one, so no walk's caps start afresh
// (docs/mastodon-deviations.md, "Replies collections").

export const STAGES = ["status", "collection", "page", "replies"] as const;
export type WalkStage = (typeof STAGES)[number];
export const [PENDING, DONE, DEFERRED] = [0, 1, 2];
export const [CONTEXT_WALK, CREATE_WALK] = [0, 1];

// FetchRepliesService::MAX_REPLIES.
export const CREATE_WALK_ITEMS = 5;
// Mastodon: 1,000 statuses a request (FetchRemoteStatusService::DISCOVERIES_PER_REQUEST).
export const CREATE_WALK_STATUSES = 20;
export const CREATE_WALK_PAGES = 10;
// Due on any clock, so waiting create walks are claimed in the order recorded.
export const CREATE_WALK_WAITING = 0;

// STATUS_URI_LIMIT as JSON writes it bounds the raw bytes the columns' CHECKs hold.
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

// FetchRepliesService#filter_replies passes any other origin, this instance's included.
export function createItems(entries: readonly (string | null)[], nodeUri: string): string[] {
  const taken = entries
    .filter((uri): uri is string => uri !== null && walkUri(uri) && sameOrigin(uri, nodeUri))
    .slice(0, CREATE_WALK_ITEMS);
  return [...new Set(taken)];
}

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

export function createWalkDue(db: Db, storeNow: number): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM reply_walks INDEXED BY reply_walks_due WHERE kind = ${CREATE_WALK} AND due_at <= ? LIMIT 1`,
      storeNow,
    ) !== undefined
  );
}
