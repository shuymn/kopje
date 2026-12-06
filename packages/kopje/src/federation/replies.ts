import type { DocumentLoader } from "@fedify/fedify";

import type { RemoteRepliesInput } from "../domain/remote-status-reads";
import {
  type AuthorNeed,
  type ClaimedWalk,
  type RepliesRead,
  REPLY_READ_ENTRIES,
  REPLY_WALK_LEASE_MS,
  type ReplyStep,
  type ReplyStepAnswer,
  type ReplyStepInput,
  type StepFetched,
} from "../domain/reply-walks";
import { readConfig, userKek } from "../platform/config";
import { errorFields } from "../platform/error-message";
import { callStore, type StoreStub } from "../platform/store-client";
import { StoreUnavailableError } from "../platform/store-errors";
import { goneAt, goneSettler, type SettleGone } from "./actor-gone";
import { documentOn } from "./collections";
import {
  afterRevisionRead,
  createRemoteLoaders,
  type FederationDeps,
  type FederationState,
  type RemoteLoaders,
} from "./federation";
import type { InboxDeps } from "./inbox";
import { isObject, itemsOf } from "./json-shapes";
import { REQUEST_DEADLINE_MS, requestBudget } from "./loader";
import { loadActor } from "./quotes";
import type { FetchedActor } from "./remote-actor";
import { createPageItems, createRepliesOf, fetchRemoteStatus, idOf, statusIdentity } from "./remote-status";

// The Worker's part of a walk of a remote replies collection (domain/reply-walks.ts; Mastodon 4.7.5's
// FetchAllRepliesWorker and FetchReplyWorker): NET-1, RES-6, NET-4, signed by the instance actor (DATA-7). Nothing of
// this instance's origin is fetched, and a collection or page only on its node's origin. A create walk reads as
// Create#fetch_replies reads (remote-status.ts createRepliesOf).

export const REPLY_WALKS_PER_ROUND = 2;
export const REPLY_STEPS_PER_WALK = 8;
// A walk's turn ends by its steps' deadlines, so its claim outlasts it twice over.
if (REPLY_WALK_LEASE_MS < 2 * REPLY_STEPS_PER_WALK * REQUEST_DEADLINE_MS) {
  throw new Error("REPLY_WALK_LEASE_MS must be at least twice a walk's REPLY_STEPS_PER_WALK steps");
}

type Json = Record<string, unknown>;

function originOf(uri: string): string | null {
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
}

// JsonLdHelper#value_or_id: an embedded object gives only its id.
function readPages(page: Json, skip: number): RepliesRead {
  const entries: (string | null)[] = [];
  let position = 0;
  let current: Json = page;
  for (;;) {
    for (const item of itemsOf(current) ?? []) {
      if (position < skip) {
        position += 1;
        continue;
      }
      if (entries.length >= REPLY_READ_ENTRIES) {
        return { entries, from: skip, next: "more" };
      }
      entries.push(statusIdentity(idOf(item)));
      position += 1;
    }
    const next: unknown = current.next;
    if (!isObject(next)) {
      const uri = statusIdentity(next);
      return { entries, from: skip, next: uri === null ? null : { stage: "page", uri } };
    }
    current = next;
  }
}

// JsonLdHelper#collection_items.
function readCollection(collection: Json, skip: number): RepliesRead {
  const first = collection.first;
  if (first === undefined || first === null) {
    return readPages(collection, skip);
  }
  if (isObject(first)) {
    return readPages(first, skip);
  }
  const uri = statusIdentity(first);
  return { entries: [], from: null, next: uri === null ? null : { stage: "page", uri } };
}

function repliesOf(value: unknown, skip: number): RepliesRead | null {
  if (isObject(value)) {
    return readCollection(value, skip);
  }
  const uri = statusIdentity(value);
  return uri === null ? null : { entries: [], from: null, next: { stage: "collection", uri } };
}

function createRead(replies: RemoteRepliesInput | null): RepliesRead | null {
  if (replies === null) {
    return null;
  }
  return "items" in replies
    ? { entries: replies.items, from: 0, next: null }
    : { entries: [], from: null, next: { stage: replies.stage, uri: replies.uri } };
}

// Fetched only on the node's origin (Mastodon's non_matching_uri_hosts? refusal).
async function fetchStep(
  step: ReplyStep,
  origin: string,
  loader: DocumentLoader,
  kind: ClaimedWalk["kind"],
): Promise<StepFetched> {
  if (step.stage === "store") {
    return { kind: "none" };
  }
  const nodeOrigin = originOf(step.uri);
  if (nodeOrigin === null || nodeOrigin === origin) {
    return { kind: "failed" };
  }
  if (step.stage === "status") {
    let document: unknown;
    const fetched = await fetchRemoteStatus(step.fetch, async (url, options) => {
      const loaded = await loader(url, options);
      document = loaded.document;
      return loaded;
    });
    if (fetched.kind !== "ok") {
      // Only a 404 the status's own URI answered, with no redirect, may remove it.
      return goneAt(fetched, step.uri, 404)
        ? { kind: "gone" }
        : { kind: fetched.kind === "transient" ? "transient" : "failed" };
    }
    const replies =
      kind === "create"
        ? createRead(fetched.status.replies ?? null)
        : isObject(document)
          ? repliesOf(document.replies, step.skip)
          : null;
    return { kind: "status", status: fetched.status, replies };
  }
  const read = await documentOn(step.fetch, nodeOrigin, loader);
  if (read === "transient") {
    return { kind: "transient" };
  }
  if (read === null) {
    return { kind: "failed" };
  }
  const replies =
    kind === "create"
      ? step.stage === "collection"
        ? (createRead(createRepliesOf(read, nodeOrigin)) ?? { entries: [], from: 0, next: null })
        : { entries: createPageItems(read, nodeOrigin), from: 0, next: null }
      : step.stage === "collection"
        ? readCollection(read, step.skip)
        : step.stage === "page"
          ? readPages(read, step.skip)
          : (repliesOf(read.replies, step.skip) ?? { entries: [], from: null, next: null });
  return { kind: "replies", replies };
}

// Loaded as a quoted status's author is (quotes.ts loadActor). An unknown author whose claim WebFinger refuses gives
// no document, so the Store stores neither it nor its status.
async function fetchAuthor(
  need: AuthorNeed,
  origin: string,
  loaders: RemoteLoaders,
): Promise<{ author: NonNullable<ReplyStepInput["author"]> | "transient"; gone?: FetchedActor }> {
  const { author, gone } = await loadActor(need.uri, origin, loaders, need.state?.handle ?? null);
  if (author.kind === "transient" && !need.refresh) {
    return { author: "transient" };
  }
  const document = author.kind === "ok" ? author.value : author.kind === "gone" ? "gone" : null;
  const revision = need.state === undefined ? {} : { revision: need.state.revision };
  return { author: { uri: need.uri, document, ...revision }, ...(gone === undefined ? {} : { gone }) };
}

// A Store refusal inside a loader made the fetch fail: no outcome of the step's, so the round stops before submitting.
function rethrowStoreError(state: FederationState): void {
  if (state.storeError !== null) {
    throw state.storeError;
  }
}

type Turn = {
  build: string;
  origin: string;
  store: () => StoreStub;
  federation: FederationDeps;
  state: FederationState;
  settle: SettleGone;
  jobsPending: () => void;
};

// A step the Store cannot apply ends the turn, its charge kept.
async function walkTurn(turn: Turn, claim: ClaimedWalk): Promise<boolean> {
  const { build, origin, store, federation, state, settle } = turn;
  const deadline = Date.now() + REPLY_STEPS_PER_WALK * REQUEST_DEADLINE_MS;
  let step: ReplyStep | null = claim.step;
  for (let n = 0; step !== null; n++) {
    const loaders = createRemoteLoaders(federation, state, null, requestBudget(Date.now()));
    const fetched = await fetchStep(step, origin, loaders.document, claim.kind);
    rethrowStoreError(state);
    const input = {
      origin,
      statusId: claim.statusId,
      token: claim.token,
      step,
      more: n + 1 < REPLY_STEPS_PER_WALK && Date.now() < deadline,
      fetched,
    };
    let answer: ReplyStepAnswer;
    try {
      answer = await callStore(() => store().completeReplyStep(build, input));
      if (answer.need !== null) {
        const need = answer.need;
        const { author, gone } = await fetchAuthor(
          need,
          origin,
          need.state === undefined ? loaders : afterRevisionRead(loaders),
        );
        rethrowStoreError(state);
        if (gone !== undefined) {
          await settle(gone, need.uri, need.state?.revision);
        }
        const retried =
          author === "transient" ? { ...input, fetched: { kind: "transient" } as const } : { ...input, author };
        answer = await callStore(() => store().completeReplyStep(build, retried));
      }
    } catch (error) {
      if (error instanceof StoreUnavailableError) {
        throw error;
      }
      console.error({ event: "kopje.replies.step.failed", ...errorFields(error) });
      break;
    }
    if (answer.jobsPending) {
      turn.jobsPending();
    }
    step = answer.need === null ? answer.next : null;
  }
  return callStore(() => store().releaseReplyWalk(build, { statusId: claim.statusId, token: claim.token }));
}

// `progress.pending` is set as the call that records it commits, so a later call that throws loses none (queue.ts
// runFamilies).
export async function walkReplies(
  env: Env,
  deps: InboxDeps,
  progress: { pending: boolean } = { pending: false },
): Promise<boolean> {
  const build = deps.build(env);
  const store = () => deps.store(env);
  const domain = await callStore(() => store().instanceDomain(build));
  if (domain === null) {
    return false;
  }
  const config = readConfig(env);
  const settled = goneSettler(store, build, deps.now);
  const turn: Turn = {
    build,
    origin: `https://${domain}`,
    store,
    federation: {
      domain,
      build,
      store,
      kek: config.ok ? userKek(config.config) : "",
      now: deps.now,
      keygen: deps.keygen,
      loader: deps.loader,
    },
    state: { resolvedUsername: null, source: null, storeError: null, ticket: null },
    settle: async (fetched, uri, revision) => {
      const gone = await settled(fetched, uri, revision);
      progress.pending ||= gone.jobsPending;
      return gone;
    },
    jobsPending: () => {
      progress.pending = true;
    },
  };
  let pending = false;
  for (let w = 0; w < REPLY_WALKS_PER_ROUND; w++) {
    const claim = await callStore<ClaimedWalk | "more" | null>(() => store().claimReplyWalk(build));
    if (claim === null) {
      return progress.pending;
    }
    pending = claim === "more" ? true : await walkTurn(turn, claim);
  }
  return pending || progress.pending;
}
