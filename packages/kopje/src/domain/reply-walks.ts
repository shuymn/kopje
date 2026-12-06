import { ACCOUNTS_ID_INDEX, REPLY_WALKS_ID_INDEX, STATUSES_ID_INDEX, STATUSES_URI_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { sameOrigin } from "../platform/http-url";
import { iso } from "../platform/iso-time";
import { isoTimeSql } from "../platform/stored-bounds";
import { userReadOperation, userWriteOperation } from "./auth";
import { fetchedAuthor, type Prefetched } from "./inbox";
import { writeOperation } from "./operation";
import { QUOTE_HOPS } from "./quotes";
import {
  type ActorState,
  type DocumentRevision,
  isDeletedActor,
  type RemoteActorInput,
  type RemoteRow,
} from "./remote-actors";
import { removeGone } from "./remote-removal";
import type { RemoteStatusInput } from "./remote-status-reads";
import { storeFetchedStatus, storeRemoteStatus } from "./remote-statuses";
import {
  CONTEXT_WALK,
  CREATE_WALK,
  CREATE_WALK_PAGES,
  CREATE_WALK_STATUSES,
  CREATE_WALK_WAITING,
  createItems,
  DEFERRED,
  DONE,
  PENDING,
  STAGES,
  walkUri,
  type WalkStage,
} from "./reply-walk-create";
import {
  COLLECTION_DEBT,
  type Debt,
  type DebtKey,
  debtEpoch,
  moveCursor,
  nextDebt,
  ORDINARY,
  owe,
  OWED,
  PATH,
  pathStep,
  type Place,
  removalBegun,
  ROW_DEBT,
  scanWindow,
  settle,
} from "./reply-walk-debts";
import {
  recentlyRefreshed,
  REFRESH_FINISHED_MS,
  REFRESH_RUNNING_MS,
  type Refresh,
  refreshById,
  refreshesFull,
  REPLIES_COOLDOWN_MS,
  REPLIES_INITIAL_WAIT_MS,
  runningRefresh,
  walkRoot,
} from "./reply-walk-reads";
import { viewable } from "./statuses";

// Walks of remote replies collections (Mastodon 4.7.5's ActivityPub::FetchAllRepliesWorker and
// FetchAllRepliesService), one document a step, every decision here in the step's transaction (DATA-7, RES-6). Only
// statuses linked to the root are stored (ID-2). A node's own 404 removes its status, the root's nothing, as
// FetchAllRepliesWorker hands the root's body to FetchReplyWorker. Collection items are ids only: an embedded object is
// never taken as a status.

// Mastodon's FetchAllRepliesWorker takes 1,000 (docs/mastodon-deviations.md).
export const WALK_STATUSES = 200;
// A document read again included (Mastodon: 500 pages).
export const WALK_PAGES = 100;
// The first and one retry (FetchReplyWorker's retry).
export const NODE_ATTEMPTS = 2;
// At least twice a round's steps of it; federation/replies.ts checks it as it loads.
export const REPLY_WALK_LEASE_MS = 10 * 60 * 1000;
export const WALK_PRUNE_BATCH = 100;
export const REPLY_CLAIM_DROPS = 3;

// At the stage `store`, a Store-only step the Worker completes with nothing fetched; its URI is the root's.
export type ReplyStep = { uri: string; stage: WalkStage | "store"; fetch: string; skip: number; handout: number };

export type ClaimedWalk = {
  statusId: string;
  kind: "context" | "create";
  token: string;
  step: ReplyStep;
  pending: boolean;
};

// JsonLdHelper#collection_items reads whole pages; past this cap, the step's next reads the same document again.
export const REPLY_READ_ENTRIES = 200;

// An entry is null when it is not an http(s) id within STATUS_URI_LIMIT, so a null keeps its raw position.
export type RepliesRead = {
  entries: (string | null)[];
  from: number | null;
  next: { stage: "collection" | "page"; uri: string } | "more" | null;
};

export type StepFetched =
  | { kind: "status"; status: RemoteStatusInput; replies: RepliesRead | null }
  | { kind: "replies"; replies: RepliesRead }
  | { kind: "gone" }
  | { kind: "transient" }
  | { kind: "failed" }
  | { kind: "none" };

export type ReplyStepInput = {
  now: number;
  origin: string;
  statusId: string;
  token: string;
  step: ReplyStep;
  more: boolean;
  fetched: StepFetched;
  author?: { uri: string; document: RemoteActorInput | null | "gone"; revision?: DocumentRevision };
};

export type AuthorNeed = { uri: string; refresh: boolean; state?: ActorState };
export type ReplyStepAnswer = { next: ReplyStep | null; need: AuthorNeed | null; done: boolean; jobsPending: boolean };

type Walk = {
  id: string;
  kind: number;
  nextSeq: number;
  nodes: number;
  pages: number;
  resultCount: number;
  handouts: number;
  handout: number | null;
  removed: boolean;
  syncWaiting: boolean;
  debtWalk: number | null;
  debtAfter: DebtKey | null;
  debtsSeen: number;
};

type Node = {
  uri: string;
  seq: number;
  state: number;
  stage: number;
  valid: number;
  fetch: string | null;
  skip: number;
  attempts: number;
  lane: number;
  depth: number;
  resume_page: string | null;
};

function walkOf(db: Db, statusId: string, token: string): Walk | undefined {
  const row = db.first<{
    kind: number;
    next_seq: number;
    nodes: number;
    pages: number;
    result_count: number;
    handouts: number;
    handout: number | null;
    debt_walk: number | null;
    debt_after_walk: number | null;
    debt_after_seq: number | null;
    debt_after_pos: number | null;
    debts_seen: number;
  }>(
    `SELECT kind, next_seq, nodes, pages, result_count, handouts, handout, debt_walk, debt_after_walk, debt_after_seq,
				debt_after_pos, debts_seen
			FROM reply_walks WHERE status_id = ? AND token = ? AND due_at IS NOT NULL`,
    statusId,
    token,
  );
  return row === undefined
    ? undefined
    : {
        id: statusId,
        kind: row.kind,
        nextSeq: row.next_seq,
        nodes: row.nodes,
        pages: row.pages,
        resultCount: row.result_count,
        handouts: row.handouts,
        handout: row.handout,
        removed: false,
        syncWaiting: false,
        debtWalk: row.kind === CONTEXT_WALK ? row.debt_walk : null,
        debtAfter:
          row.debt_after_walk === null
            ? null
            : { walk: row.debt_after_walk, seq: row.debt_after_seq ?? 0, pos: row.debt_after_pos ?? 0 },
        debtsSeen: row.debts_seen,
      };
}

function capsOf(walk: Walk): { statuses: number; pages: number } {
  return walk.kind === CREATE_WALK
    ? { statuses: CREATE_WALK_STATUSES, pages: CREATE_WALK_PAGES }
    : { statuses: WALK_STATUSES, pages: WALK_PAGES };
}

function saveWalk(db: Db, walk: Walk): void {
  db.run(
    `UPDATE reply_walks SET next_seq = ?2, nodes = ?3, pages = ?4, result_count = ?5, handouts = ?6, handout = ?7,
				debt_after_walk = ?8, debt_after_seq = ?9, debt_after_pos = ?10, debts_seen = ?11
			WHERE status_id = ?1`,
    walk.id,
    walk.nextSeq,
    walk.nodes,
    walk.pages,
    walk.resultCount,
    walk.handouts,
    walk.handout,
    walk.debtAfter?.walk ?? null,
    walk.debtAfter?.seq ?? null,
    walk.debtAfter?.pos ?? null,
    walk.debtsSeen,
  );
}

const NODE_COLUMNS = "uri, seq, state, stage, valid, fetch, skip, attempts, lane, depth, resume_page";

function nodeOf(db: Db, walkId: string, uri: string): Node | undefined {
  return db.first<Node>(`SELECT ${NODE_COLUMNS} FROM reply_walk_nodes WHERE status_id = ? AND uri = ?`, walkId, uri);
}

function endNode(db: Db, walkId: string, uri: string, scanDue = false): void {
  db.run(
    `UPDATE reply_walk_nodes SET state = ${DONE}, parent = NULL, scan_due = ?3 WHERE status_id = ?1 AND uri = ?2`,
    walkId,
    uri,
    scanDue ? 1 : 0,
  );
}

function hasPending(db: Db, walkId: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM reply_walk_nodes INDEXED BY reply_walk_nodes_pending
				WHERE status_id = ? AND state = ${PENDING} LIMIT 1`,
      walkId,
    ) !== undefined
  );
}

function hasWork(db: Db, walk: Walk): boolean {
  return hasPending(db, walk.id) || scanDue(db, walk, null) !== undefined || considered(db, walk) !== undefined;
}

function finish(db: Db, walkId: string, kind: number, now: number): void {
  if (kind === CREATE_WALK) {
    db.run("DELETE FROM reply_walks WHERE status_id = ?", walkId);
    return;
  }
  db.run("DELETE FROM reply_walk_nodes WHERE status_id = ?", walkId);
  db.run("UPDATE reply_walks SET due_at = NULL, finished_at = ?2, token = NULL WHERE status_id = ?1", walkId, now);
}

function settleNode(db: Db, walk: Walk, uri: string, kinds: readonly number[]): void {
  const statusId = walk.debtWalk === null ? undefined : statusIdOf(db, uri);
  if (statusId !== undefined) {
    settle(db, walk.id, statusId, kinds);
  }
}

function statusFailed(db: Db, walk: Walk, node: Node): void {
  endNode(db, walk.id, node.uri);
  if (node.valid === 0) {
    settleNode(db, walk, node.uri, [ROW_DEBT, COLLECTION_DEBT]);
  }
}

function chainRead(node: Node, read: RepliesRead | null): boolean {
  return (
    (read !== null && read.from !== null) ||
    node.skip > 0 ||
    node.resume_page !== null ||
    node.stage === STAGES.indexOf("replies")
  );
}

function readingEnded(db: Db, walk: Walk, node: Node, scanDue: boolean): void {
  endNode(db, walk.id, node.uri, scanDue && walk.debtWalk !== null);
  settleNode(db, walk, node.uri, [COLLECTION_DEBT]);
}

// One deeper than WALK_STATUSES - 2, which no walk of the root can read, is not owed.
function readingCut(db: Db, walk: Walk, node: Node, place: Place, scanDue: boolean): void {
  endNode(db, walk.id, node.uri, scanDue && walk.debtWalk !== null);
  const statusId = walk.debtWalk === null ? undefined : statusIdOf(db, node.uri);
  if (walk.debtWalk === null || statusId === undefined) {
    return;
  }
  if (node.depth > WALK_STATUSES - 2 || removalBegun(db, walk.id) || removalBegun(db, statusId)) {
    settle(db, walk.id, statusId, [COLLECTION_DEBT]);
    return;
  }
  const key = { walk: walk.debtWalk, seq: node.seq, pos: 0 };
  owe(db, walk.id, statusId, COLLECTION_DEBT, node.depth, key, place, node.lane === OWED ? walk.debtAfter : null);
}

function charge(db: Db, walk: Walk, node: Node): ReplyStep | null {
  const page = node.stage !== 0;
  if (node.attempts >= NODE_ATTEMPTS) {
    if (page) {
      readingEnded(db, walk, node, false);
    } else {
      statusFailed(db, walk, node);
    }
    return null;
  }
  if (page && walk.pages >= capsOf(walk).pages) {
    readingCut(db, walk, node, { page: node.resume_page, offset: node.skip }, chainRead(node, null));
    return null;
  }
  db.run("UPDATE reply_walk_nodes SET attempts = attempts + 1 WHERE status_id = ? AND uri = ?", walk.id, node.uri);
  if (page) {
    walk.pages += 1;
  }
  walk.handouts += 1;
  walk.handout = walk.handouts;
  return {
    uri: node.uri,
    stage: STAGES[node.stage]!,
    fetch: node.fetch ?? node.uri,
    skip: node.skip,
    handout: walk.handouts,
  };
}

function storeStep(db: Db, walk: Walk): ReplyStep {
  walk.handouts += 1;
  walk.handout = walk.handouts;
  const root = db.first<{ uri: string }>(
    `SELECT uri FROM statuses INDEXED BY ${STATUSES_ID_INDEX} WHERE id = ?`,
    walk.id,
  );
  const uri = root?.uri ?? "";
  return { uri, stage: "store", fetch: uri, skip: 0, handout: walk.handouts };
}

function firstPending(db: Db, walk: Walk, owed: boolean): Node | undefined {
  return db.first<Node>(
    owed
      ? `SELECT ${NODE_COLUMNS} FROM reply_walk_nodes INDEXED BY reply_walk_nodes_owed
				WHERE status_id = ? AND state = ${PENDING} AND lane <> ${ORDINARY} ORDER BY seq LIMIT 1`
      : `SELECT ${NODE_COLUMNS} FROM reply_walk_nodes INDEXED BY reply_walk_nodes_pending
				WHERE status_id = ? AND state = ${PENDING} ORDER BY seq LIMIT 1`,
    walk.id,
  );
}

function scanDue(db: Db, walk: Walk, lane: number | null): Node | undefined {
  if (walk.debtWalk === null) {
    return undefined;
  }
  const row =
    lane === null
      ? db.first<{ uri: string }>(
          `SELECT uri FROM reply_walk_nodes INDEXED BY reply_walk_nodes_scan WHERE status_id = ? AND scan_due = 1 LIMIT 1`,
          walk.id,
        )
      : db.first<{ uri: string }>(
          `SELECT uri FROM reply_walk_nodes INDEXED BY reply_walk_nodes_scan
					WHERE status_id = ?1 AND scan_due = 1 AND lane = ?2 ORDER BY seq LIMIT 1`,
          walk.id,
          lane,
        );
  return row === undefined ? undefined : nodeOf(db, walk.id, row.uri);
}

function considered(db: Db, walk: Walk): Debt | undefined {
  if (walk.debtWalk === null || walk.debtsSeen >= WALK_STATUSES || walk.nodes >= capsOf(walk).statuses) {
    return undefined;
  }
  const debt = nextDebt(db, walk.id, walk.debtAfter);
  return debt !== undefined && debt.key.walk < walk.debtWalk ? debt : undefined;
}

function record(db: Db, walk: Walk, uri: string, lane: number, place: Place | null = null): void {
  db.run(
    "INSERT INTO reply_walk_nodes (status_id, uri, seq, lane, skip, resume_page) VALUES (?, ?, ?, ?, ?, ?)",
    walk.id,
    uri,
    walk.nextSeq,
    lane,
    place?.offset ?? 0,
    place?.page ?? null,
  );
  walk.nextSeq += 1;
  walk.nodes += 1;
}

// A status on the path a walk may not record drops the debt, as does a path that ends or repeats before a node.
function consider(db: Db, walk: Walk, debt: Debt): void {
  const before = walk.debtAfter;
  walk.debtAfter = debt.key;
  walk.debtsSeen += 1;
  const drop = () => settle(db, walk.id, debt.statusId, [debt.kind]);
  const place = debt.kind === COLLECTION_DEBT ? debt.place : null;
  const status = pathStep(db, debt.statusId);
  if (status === undefined || !status.recordable) {
    drop();
    return;
  }
  const node = nodeOf(db, walk.id, status.uri);
  if (node !== undefined) {
    if (node.stage === 0 && node.state !== DONE) {
      db.run(
        `UPDATE reply_walk_nodes SET lane = ${OWED}, skip = ?3, resume_page = ?4 WHERE status_id = ?1 AND uri = ?2`,
        walk.id,
        node.uri,
        place?.offset ?? node.skip,
        place === null ? node.resume_page : place.page,
      );
    }
    return;
  }
  const room = capsOf(walk).statuses - walk.nodes - (debt.kind === COLLECTION_DEBT ? 2 : 1);
  const unfit = () => {
    if (walk.nodes === 1) {
      drop();
    } else {
      walk.debtAfter = before;
      walk.debtsSeen = WALK_STATUSES;
    }
  };
  const path: string[] = [];
  const seen = new Set([status.uri]);
  for (let parent = status.parent; ;) {
    const step = parent === null ? undefined : pathStep(db, parent);
    if (step === undefined || !step.recordable || seen.has(step.uri)) {
      drop();
      return;
    }
    if (nodeOf(db, walk.id, step.uri) !== undefined) {
      break;
    }
    if (path.length >= room) {
      unfit();
      return;
    }
    seen.add(step.uri);
    path.push(step.uri);
    parent = step.parent;
  }
  if (path.length > room) {
    unfit();
    return;
  }
  for (const uri of path.toReversed()) {
    record(db, walk, uri, PATH);
  }
  record(db, walk, status.uri, OWED, place);
}

function scan(db: Db, walk: Walk, node: Node, now: number): void {
  db.run("UPDATE reply_walk_nodes SET scan_due = 0 WHERE status_id = ? AND uri = ?", walk.id, node.uri);
  const statusId = statusIdOf(db, node.uri);
  if (statusId === undefined) {
    return;
  }
  const rows = scanWindow(db, statusId, iso(now - REPLIES_INITIAL_WAIT_MS));
  const depth = node.depth + 1;
  const owing = walk.debtWalk !== null && depth <= WALK_STATUSES - 1 && !removalBegun(db, walk.id);
  const lane = node.lane === ORDINARY ? ORDINARY : OWED;
  rows.forEach((row, i) => {
    if (row.waited !== 1 || !walkUri(row.uri) || nodeOf(db, walk.id, row.uri) !== undefined) {
      return;
    }
    if (pathStep(db, row.id)?.recordable !== true || cooling(db, row.id, now)) {
      return;
    }
    if (walk.nodes < capsOf(walk).statuses) {
      record(db, walk, row.uri, lane);
    } else if (owing) {
      const key = { walk: walk.debtWalk!, seq: node.seq, pos: i + 1 };
      owe(db, walk.id, row.id, ROW_DEBT, depth, key, { page: null, offset: 0 });
    }
  });
  if (!removalBegun(db, statusId)) {
    moveCursor(db, statusId, rows);
  }
}

function afterStoreWork(db: Db, walk: Walk, owed: boolean): ReplyStep {
  const node = firstPending(db, walk, owed);
  return (node === undefined ? null : charge(db, walk, node)) ?? storeStep(db, walk);
}

// Each turn of the loop ends a pending node, so it reads at most the walk's nodes.
function handOut(db: Db, walk: Walk, now: number): ReplyStep | null {
  for (;;) {
    const owed = walk.debtWalk === null ? undefined : firstPending(db, walk, true);
    if (owed !== undefined) {
      const step = charge(db, walk, owed);
      if (step !== null) {
        return step;
      }
      continue;
    }
    const owedScan = scanDue(db, walk, OWED);
    if (owedScan !== undefined) {
      scan(db, walk, owedScan, now);
      return afterStoreWork(db, walk, true);
    }
    const debt = considered(db, walk);
    if (debt !== undefined) {
      consider(db, walk, debt);
      return afterStoreWork(db, walk, true);
    }
    const ordinary = firstPending(db, walk, false);
    if (ordinary !== undefined) {
      const step = charge(db, walk, ordinary);
      if (step !== null) {
        return step;
      }
      continue;
    }
    const ordinaryScan = scanDue(db, walk, ORDINARY);
    if (ordinaryScan === undefined) {
      return null;
    }
    scan(db, walk, ordinaryScan, now);
    return afterStoreWork(db, walk, false);
  }
}

function coolingSql(running: string, cooldown: string): string {
  return `EXISTS (SELECT 1 FROM reply_walks w INDEXED BY ${REPLY_WALKS_ID_INDEX} WHERE w.status_id = s.id AND w.kind = 0
		AND ((w.finished_at IS NULL AND w.queued_at > ${running}) OR w.queued_at > ${cooldown}))`;
}

// As FetchAllRepliesService skips should_not_fetch_replies: published within REPLIES_INITIAL_WAIT_MS (or at a time
// that is not a stored one), or the root of a refresh running or started within REPLIES_COOLDOWN_MS.
function skipped(db: Db, uri: string, now: number): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM statuses s INDEXED BY ${STATUSES_URI_INDEX}
			WHERE s.uri = ?1 AND (COALESCE(${isoTimeSql("s.published_at")} > ?2, 1) OR ${coolingSql("?3", "?4")})`,
      uri,
      iso(now - REPLIES_INITIAL_WAIT_MS),
      now - REFRESH_RUNNING_MS,
      now - REPLIES_COOLDOWN_MS,
    ) !== undefined
  );
}

function cooling(db: Db, statusId: string, now: number): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM statuses s INDEXED BY ${STATUSES_ID_INDEX} WHERE s.id = ?1 AND ${coolingSql("?2", "?3")}`,
      statusId,
      now - REFRESH_RUNNING_MS,
      now - REPLIES_COOLDOWN_MS,
    ) !== undefined
  );
}

// FetchAllRepliesService does not filter items by host.
function recordItems(
  db: Db,
  walk: Walk,
  node: Node,
  entries: readonly (string | null)[],
  input: ReplyStepInput,
): number {
  const create = walk.kind === CREATE_WALK;
  const items = create ? createItems(entries, node.uri) : entries;
  const lane = node.lane === ORDINARY ? ORDINARY : OWED;
  for (const [taken, uri] of items.entries()) {
    if (create && walk.nodes >= capsOf(walk).statuses) {
      return entries.length;
    }
    if (uri === null || (!create && (!walkUri(uri) || sameOrigin(uri, input.origin) || skipped(db, uri, input.now)))) {
      continue;
    }
    if (walk.nodes >= capsOf(walk).statuses) {
      if (nodeOf(db, walk.id, uri) !== undefined) {
        continue;
      }
      return taken;
    }
    const inserted = db.run(
      "INSERT INTO reply_walk_nodes (status_id, uri, seq, lane) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      walk.id,
      uri,
      walk.nextSeq,
      lane,
    );
    if (inserted > 0) {
      walk.nextSeq += 1;
      walk.nodes += 1;
    }
  }
  return entries.length;
}

function placeOf(node: Node, read: RepliesRead): Place {
  const { next } = read;
  if (next === "more") {
    return { page: node.resume_page, offset: (read.from ?? node.skip) + read.entries.length };
  }
  if (read.from !== null && next !== null) {
    return { page: next.uri, offset: 0 };
  }
  return { page: node.resume_page, offset: node.skip };
}

// A next URI must be on the node's own origin (Mastodon's non_matching_uri_hosts?). A create walk reads a node's
// first page only (FetchRepliesService's max_pages 1).
function readReplies(db: Db, walk: Walk, node: Node, replies: RepliesRead | null, input: ReplyStepInput): void {
  if (node.lane === PATH) {
    endNode(db, walk.id, node.uri);
    return;
  }
  const read: RepliesRead | null =
    node.stage === 0 && node.resume_page !== null
      ? { entries: [], from: null, next: { stage: "page", uri: node.resume_page } }
      : replies;
  if (read === null) {
    readingEnded(db, walk, node, false);
    return;
  }
  const taken = recordItems(db, walk, node, read.entries, input);
  const scanDue = chainRead(node, read);
  if (taken < read.entries.length) {
    readingCut(db, walk, node, { page: node.resume_page, offset: (read.from ?? node.skip) + taken }, scanDue);
    return;
  }
  const { next } = read;
  if (
    next === null ||
    (walk.kind === CREATE_WALK && !createOnward(node, read)) ||
    (next !== "more" && (!walkUri(next.uri) || !sameOrigin(next.uri, node.uri)))
  ) {
    readingEnded(db, walk, node, scanDue);
    return;
  }
  const caps = capsOf(walk);
  if (walk.nodes >= caps.statuses || walk.pages >= caps.pages) {
    readingCut(db, walk, node, placeOf(node, read), scanDue);
    return;
  }
  const move = (stage: number, fetch: string, skip: number, resumePage: string | null) =>
    db.run(
      `UPDATE reply_walk_nodes SET stage = ?3, fetch = ?4, skip = ?5, attempts = 0, resume_page = ?6
				WHERE status_id = ?1 AND uri = ?2`,
      walk.id,
      node.uri,
      stage,
      fetch,
      skip,
      resumePage,
    );
  if (next === "more") {
    const skip = (read.from ?? node.skip) + read.entries.length;
    move(node.stage === 0 ? STAGES.indexOf("replies") : node.stage, node.fetch ?? node.uri, skip, node.resume_page);
    return;
  }
  if (read.from === null) {
    move(STAGES.indexOf(next.stage), next.uri, node.skip, node.resume_page);
  } else {
    move(STAGES.indexOf(next.stage), next.uri, 0, next.uri);
  }
}

function createOnward(node: Node, replies: RepliesRead): boolean {
  const { next } = replies;
  return (
    replies.from === null &&
    replies.entries.length === 0 &&
    next !== null &&
    next !== "more" &&
    STAGES.indexOf(next.stage) > node.stage
  );
}

function validate(
  db: Db,
  walk: Walk,
  node: Node,
  replies: RepliesRead | null,
  input: ReplyStepInput,
  parentDepth: number,
): void {
  const depth = parentDepth + 1;
  db.run(
    "UPDATE reply_walk_nodes SET valid = 1, depth = ?3 WHERE status_id = ?1 AND uri = ?2",
    walk.id,
    node.uri,
    depth,
  );
  settleNode(db, walk, node.uri, [ROW_DEBT]);
  const deferred = db.all<{ uri: string; seq: number }>(
    "SELECT uri, seq FROM reply_walk_nodes INDEXED BY reply_walk_nodes_parent WHERE status_id = ? AND parent = ?",
    walk.id,
    node.uri,
  );
  for (const row of deferred.toSorted((a, b) => a.seq - b.seq)) {
    db.run(
      `UPDATE reply_walk_nodes SET state = ${PENDING}, parent = NULL, seq = ?3 WHERE status_id = ?1 AND uri = ?2`,
      walk.id,
      row.uri,
      walk.nextSeq,
    );
    walk.nextSeq += 1;
  }
  readReplies(db, walk, { ...node, valid: 1, depth }, replies, input);
}

type StoredPlace = { id: string; linked: string | null; parent: string | null; author: string | null };
function storedPlace(db: Db, uri: string): StoredPlace | undefined {
  return db.first<StoredPlace>(
    `SELECT s.id, s.in_reply_to_id AS linked, COALESCE(p.uri, s.in_reply_to_uri) AS parent,
				(SELECT a.uri FROM accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE a.id = s.account_id) AS author
			FROM statuses s INDEXED BY ${STATUSES_URI_INDEX}
				LEFT JOIN statuses p INDEXED BY ${STATUSES_ID_INDEX} ON p.id = s.in_reply_to_id
			WHERE s.uri = ?`,
    uri,
  );
}

function statusIdOf(db: Db, uri: string): string | undefined {
  return db.first<{ id: string }>(`SELECT id FROM statuses INDEXED BY ${STATUSES_URI_INDEX} WHERE uri = ?`, uri)?.id;
}

function linkedTo(db: Db, statusId: string, parentId: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM statuses INDEXED BY ${STATUSES_ID_INDEX} WHERE id = ? AND in_reply_to_id = ?`,
      statusId,
      parentId,
    ) !== undefined
  );
}

// Null for an author of which nothing is stored (one off the status's origin, ID-6; one being deleted, ID-7).
function authorFound(
  db: Db,
  walk: Walk,
  status: RemoteStatusInput,
  input: ReplyStepInput,
): { need: AuthorNeed } | { store: () => RemoteRow | undefined } | null {
  const authorUri = status.attributedTo;
  if (authorUri === null || !sameOrigin(authorUri, status.uri) || isDeletedActor(db, authorUri, input.now)) {
    return null;
  }
  const author = input.author?.uri === authorUri ? input.author : undefined;
  const prefetched: Prefetched | undefined =
    author === undefined
      ? undefined
      : {
          statuses: {},
          actors: { [authorUri]: author.document },
          revisions: author.revision === undefined ? {} : { [authorUri]: author.revision },
        };
  const found = fetchedAuthor(db, authorUri, prefetched, input.origin, input.now, walk);
  if (!("reason" in found)) {
    return found;
  }
  if (found.need === undefined) {
    return null;
  }
  const { uri, refresh, state } = found.need;
  return { need: { uri, refresh: refresh === true, ...(state === undefined ? {} : { state }) } };
}

function fetchedContext(input: ReplyStepInput) {
  return {
    now: input.now,
    storeNow: input.now,
    origin: input.origin,
    deliveredTo: null,
    fetched: true,
    quoteHops: QUOTE_HOPS - 1,
  };
}

// One naming another author changes nothing, as Mastodon's Create#find_existing_status finds the status by its uri.
function refresh(
  db: Db,
  walk: Walk,
  stored: StoredPlace,
  status: RemoteStatusInput,
  input: ReplyStepInput,
): AuthorNeed | null {
  if (status.attributedTo === null || status.attributedTo !== stored.author) {
    return null;
  }
  const found = authorFound(db, walk, status, input);
  if (found === null || "need" in found) {
    return found?.need ?? null;
  }
  const author = found.store();
  if (author !== undefined) {
    storeFetchedStatus(db, author, status, fetchedContext(input));
  }
  return null;
}

function judge(
  db: Db,
  walk: Walk,
  node: Node,
  fetched: Extract<StepFetched, { kind: "status" }>,
  input: ReplyStepInput,
): AuthorNeed | null {
  const status = fetched.status;
  const stored = storedPlace(db, node.uri);
  const parentUri = stored === undefined ? status.inReplyTo : stored.parent;
  if (parentUri === null || !walkUri(parentUri) || sameOrigin(parentUri, input.origin)) {
    statusFailed(db, walk, node);
    return null;
  }
  const parent = nodeOf(db, walk.id, parentUri);
  if (parent !== undefined && parent.state === DONE && parent.valid === 0) {
    statusFailed(db, walk, node);
    return null;
  }
  // A parent no node of the walk yet may be recorded later, from a collection read after this one.
  if (parent === undefined || parent.valid === 0) {
    db.run(
      `UPDATE reply_walk_nodes SET state = ${DEFERRED}, parent = ?3 WHERE status_id = ?1 AND uri = ?2`,
      walk.id,
      node.uri,
      parentUri,
    );
    return null;
  }
  const parentId = statusIdOf(db, parent.uri);
  // A create walk reads the replies of the statuses it creates only (a stored one's Create is not run again).
  const repliesOf = (created: boolean) => (walk.kind === CONTEXT_WALK || created ? fetched.replies : null);
  if (stored !== undefined) {
    // A stored status still unlinked is out of the context's reach, as is one linked elsewhere.
    if (parentId === undefined || stored.linked !== parentId) {
      statusFailed(db, walk, node);
      return null;
    }
    const need = refresh(db, walk, stored, status, input);
    if (need === null) {
      validate(db, walk, node, repliesOf(false), input, parent.depth);
    }
    return need;
  }
  const found = authorFound(db, walk, status, input);
  if (found !== null && "need" in found) {
    return found.need;
  }
  const stores = found?.store();
  if (stores === undefined) {
    statusFailed(db, walk, node);
    return null;
  }
  const outcome = storeRemoteStatus(db, stores, status, fetchedContext(input));
  if (outcome.reason === "created") {
    walk.resultCount += 1;
  }
  if (outcome.statusId === undefined || parentId === undefined || !linkedTo(db, outcome.statusId, parentId)) {
    statusFailed(db, walk, node);
  } else {
    validate(db, walk, node, repliesOf(outcome.reason === "created"), input, parent.depth);
  }
  return null;
}

function applyStep(db: Db, walk: Walk, node: Node, input: ReplyStepInput): AuthorNeed | null {
  const { fetched } = input;
  const failed = () => (node.stage === 0 ? statusFailed(db, walk, node) : readingEnded(db, walk, node, false));
  if (fetched.kind === "none") {
    return null;
  }
  if (fetched.kind === "transient") {
    // Tried again at the end of the walk, while it has an attempt left.
    if (node.attempts >= NODE_ATTEMPTS) {
      failed();
    } else {
      db.run("UPDATE reply_walk_nodes SET seq = ?3 WHERE status_id = ?1 AND uri = ?2", walk.id, node.uri, walk.nextSeq);
      walk.nextSeq += 1;
    }
    return null;
  }
  // Judged on the row stored under its URI now; never the root's.
  if (fetched.kind === "gone" && node.stage === 0 && node.valid === 0) {
    walk.removed = removeGone(db, node.uri, input.now) || walk.removed;
  }
  if (fetched.kind === "failed" || fetched.kind === "gone" || (fetched.kind === "replies") !== (node.stage !== 0)) {
    failed();
    return null;
  }
  if (fetched.kind === "replies") {
    readReplies(db, walk, node, fetched.replies, input);
    return null;
  }
  if (fetched.status.uri !== node.uri) {
    statusFailed(db, walk, node);
    return null;
  }
  if (node.valid === 1) {
    const stored = storedPlace(db, node.uri);
    const need = stored === undefined ? null : refresh(db, walk, stored, fetched.status, input);
    if (need === null) {
      readReplies(db, walk, node, fetched.replies, input);
    }
    return need;
  }
  return judge(db, walk, node, fetched, input);
}

// ---- Operations: claims, steps and releases of the Worker's rounds (federation/replies.ts)

type DueWalk = { status_id: string; kind: number; queued_at: number };

function dueOf(db: Db, kind: number, now: number): DueWalk | undefined {
  return db.first<DueWalk>(
    `SELECT status_id, kind, queued_at FROM reply_walks INDEXED BY reply_walks_due WHERE kind = ? AND due_at <= ?
			ORDER BY due_at, rowid LIMIT 1`,
    kind,
    now,
  );
}

function dueWalk(db: Db, now: number): DueWalk | undefined {
  return dueOf(db, CONTEXT_WALK, now) ?? dueOf(db, CREATE_WALK, now);
}

export const claimReplyWalk = writeOperation.atStoreTime("now")<{ now: number }, ClaimedWalk | "more" | null>((
  db,
  { now },
) => {
  db.run(
    `DELETE FROM reply_walks INDEXED BY ${REPLY_WALKS_ID_INDEX} WHERE status_id IN (SELECT status_id
				FROM reply_walks INDEXED BY reply_walks_finished WHERE finished_at <= ? LIMIT ?)`,
    now - REFRESH_FINISHED_MS,
    WALK_PRUNE_BATCH,
  );
  for (let drop = 0; drop <= REPLY_CLAIM_DROPS; drop++) {
    const row = dueWalk(db, now);
    if (row === undefined) {
      return null;
    }
    const id = row.status_id;
    if (row.queued_at <= now - REFRESH_RUNNING_MS) {
      db.run("DELETE FROM reply_walk_nodes WHERE status_id = ?", id);
      db.run("DELETE FROM reply_walks WHERE status_id = ?", id);
      continue;
    }
    if (walkRoot(db, id, now) === undefined) {
      finish(db, id, row.kind, now);
      continue;
    }
    const token = crypto.randomUUID();
    db.run("UPDATE reply_walks SET token = ?2, due_at = ?3 WHERE status_id = ?1", id, token, now + REPLY_WALK_LEASE_MS);
    const walk = walkOf(db, id, token)!;
    const step = handOut(db, walk, now);
    saveWalk(db, walk);
    if (step === null) {
      finish(db, id, row.kind, now);
      continue;
    }
    const kind = row.kind === CREATE_WALK ? "create" : "context";
    return { statusId: id, kind, token, step, pending: dueWalk(db, now) !== undefined };
  }
  return dueWalk(db, now) === undefined ? null : "more";
});

// Only the completion of the hand-out awaited is applied, once; any other changes nothing.
export const completeReplyStep = writeOperation.atStoreTime("now")<ReplyStepInput, ReplyStepAnswer>((db, input) => {
  const walk = walkOf(db, input.statusId, input.token);
  const store = input.step.stage === "store";
  const node =
    walk === undefined || walk.handout !== input.step.handout || store
      ? undefined
      : nodeOf(db, walk.id, input.step.uri);
  if (walk === undefined || (node === undefined && !(store && walk.handout === input.step.handout))) {
    return { next: null, need: null, done: true, jobsPending: false };
  }
  const need = node === undefined ? null : applyStep(db, walk, node, input);
  if (need !== null) {
    return { next: null, need, done: false, jobsPending: false };
  }
  walk.handout = null;
  const next = input.more ? handOut(db, walk, input.now) : null;
  saveWalk(db, walk);
  const jobsPending = walk.removed || walk.syncWaiting;
  if (next === null && !hasWork(db, walk)) {
    finish(db, walk.id, walk.kind, input.now);
    return { next: null, need: null, done: true, jobsPending };
  }
  return { next, need: null, done: false, jobsPending };
});

export const releaseReplyWalk = writeOperation.atStoreTime("now")<
  { statusId: string; token: string; now: number },
  boolean
>((db, { statusId, token, now }) => {
  const walk = walkOf(db, statusId, token);
  if (walk !== undefined) {
    if (hasWork(db, walk)) {
      db.run(
        `UPDATE reply_walks SET token = NULL, due_at = IIF(kind = ${CREATE_WALK}, ${CREATE_WALK_WAITING}, ?2)
			WHERE status_id = ?1`,
        statusId,
        now,
      );
    } else {
      finish(db, statusId, walk.kind, now);
    }
  }
  return dueWalk(db, now) !== undefined;
});

// ---- Starts (the context read's refresh: mastodon/statuses.ts statusContext)

// Mastodon's AsyncRefresh key belongs to the status.
function newRefreshId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Mastodon's ContextsController#show, AsyncRefresh.create when should_fetch_replies? (R3), decided again in its own
// transaction.
export const startRepliesRefresh = userWriteOperation.atStoreTime("now")<{ id: string; now: number }, Refresh | null>((
  db,
  { id, now },
  viewer,
) => {
  const statusId = viewable(db, viewer.accountId, id);
  const root = statusId === null ? undefined : walkRoot(db, statusId, now);
  if (statusId === null || root === undefined || !root.waited) {
    return null;
  }
  if (recentlyRefreshed(db, statusId, now) || refreshesFull(db)) {
    return runningRefresh(db, statusId, now);
  }
  db.run(
    `INSERT INTO reply_walks (status_id, kind, refresh_id, queued_at, due_at, next_seq, nodes, debt_walk)
		VALUES (?1, 0, ?2, ?3, ?3, 1, 1, ?4)
		ON CONFLICT (status_id) DO UPDATE SET kind = 0,
			refresh_id = COALESCE(reply_walks.refresh_id, excluded.refresh_id), queued_at = ?3, due_at = ?3,
			finished_at = NULL, token = NULL, next_seq = 1, nodes = 1, pages = 0, result_count = 0, handouts = 0,
			handout = NULL, debt_walk = ?4, debt_after_walk = NULL, debt_after_seq = NULL, debt_after_pos = NULL,
			debts_seen = 0`,
    statusId,
    newRefreshId(),
    now,
    debtEpoch(db, statusId),
  );
  db.run("DELETE FROM reply_walk_nodes WHERE status_id = ?", statusId);
  db.run("INSERT INTO reply_walk_nodes (status_id, uri, seq, valid) VALUES (?, ?, 0, 1)", statusId, root.uri);
  return runningRefresh(db, statusId, now);
});

const REFRESH_ID = /^[0-9a-f]{32}$/;

// Api::V1Alpha::AsyncRefreshesController#show (AsyncRefresh.find), to any signed-in user, as Mastodon's.
export const getAsyncRefresh = userReadOperation.atStoreTime("now")<{ id: string; now: number }, Refresh | null>(
  (db, { id, now }) => (REFRESH_ID.test(id) ? refreshById(db, id, now) : null),
);
