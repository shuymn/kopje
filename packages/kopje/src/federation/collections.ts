import type { DocumentLoader } from "@fedify/fedify";

import { MAX_FEATURED_TAGS } from "../domain/featured-tags";
import {
  type CollectionCounts,
  type CollectionReadInput,
  type CollectionSync,
  type DocumentRefreshInput,
  MAX_REMOTE_PINS,
  type MoveOutcome,
  PART_COLLECTIONS,
  PART_FEATURED,
  moveOpened,
  PART_MOVED,
  PART_NETWORK,
  PART_TAGS,
  type PinFetchesInput,
} from "../domain/remote-collections";
import { MAX_REMOTE_COLLECTIONS } from "../domain/remote-featured-collections";
import { readConfig, userKek } from "../platform/config";
import { railsPresent } from "../platform/rails-blank";
import { callStore } from "../platform/store-client";
import { storedCount } from "../platform/stored-bounds";
import { goneAt, goneSettler, type SettleGone } from "./actor-gone";
import { featuredCollectionOf } from "./featured-collections";
import { createRemoteLoaders, type FederationState, type RemoteLoaders } from "./federation";
import type { InboxDeps } from "./inbox";
import { itemsOf } from "./json-shapes";
import {
  type DocumentCaps,
  isTransientLoadError,
  REQUEST_MAX_BYTES,
  REQUEST_MAX_FETCHES,
  requestBudget,
} from "./loader";
import { fetchActor } from "./remote-actor";
import { type FetchedStatus, fetchRemoteStatus, idOf } from "./remote-status";
import { confirmedInput } from "./resolve";

// The Worker's part of a sync of a remote account's collections (domain/remote-collections.ts): what Mastodon's
// FetchFeaturedCollectionService, FetchFeaturedTagsCollectionService and ProcessAccountService#collection_info fetch.
// NET-1, RES-6, NET-4; signed by a local follower of the account or else the instance actor, the move part's
// destination as the instance actor (DATA-7). Departures: docs/mastodon-deviations.md, Accounts.

export const COLLECTION_SYNCS_PER_ROUND = 2;
// FetchFeaturedTagsCollectionService reads pages until it has FeaturedTag::LIMIT items or there is no next page.
export const MAX_FEATURED_TAG_PAGES = 3;
// RES-6: each part alone fits a round's budget even with a redirect hop or the RFC 9421 retry on each document (checked
// as the module loads), so every round with a healthy part left makes progress. Both on one document are not covered:
// a server that refuses draft-cavage and redirects every document may leave a part unread until its attempts run out.
export const PART_DOCUMENTS = {
  moved: 3,
  featured: 2,
  network: 3,
  tags: 1 + MAX_FEATURED_TAG_PAGES,
  document: 3,
  collections: 3,
} as const;

export function partsFitRound(parts: Readonly<Record<string, number>>, maxFetches: number): boolean {
  return Math.max(...Object.values(parts)) * 2 <= maxFetches;
}
if (!partsFitRound(PART_DOCUMENTS, REQUEST_MAX_FETCHES)) {
  throw new Error(
    "each part of a collection read must fit one round of REQUEST_MAX_FETCHES, a redirect or an RFC 9421 retry each included",
  );
}
// RES-6: three network documents fit one round's fetches and bytes together, whatever they are. A document past them is
// unreadable: no count, and a following or followers collection past them hides the network.
export const NETWORK_CAPS = { documentBytes: 512 * 1024, maxRedirects: 1 } as const satisfies DocumentCaps;
if (
  PART_DOCUMENTS.network * (1 + NETWORK_CAPS.maxRedirects) > REQUEST_MAX_FETCHES ||
  PART_DOCUMENTS.network * NETWORK_CAPS.documentBytes >= REQUEST_MAX_BYTES
) {
  throw new Error(
    "the network part must fit one round of REQUEST_MAX_FETCHES and REQUEST_MAX_BYTES under NETWORK_CAPS, a redirect or an RFC 9421 retry each included",
  );
}

// RES-6: the collections part's documents follow no redirect and fit one round together (checked as the module loads).
// Mastodon's pages hold 5 collections of at most 25 items, served without a redirect (FeaturedCollectionsController).
export const FEATURED_COLLECTION_PAGES = 2;
export const COLLECTIONS_CAPS = { documentBytes: 512 * 1024, maxRedirects: 0 } as const satisfies DocumentCaps;
if (
  PART_DOCUMENTS.collections !== 1 + FEATURED_COLLECTION_PAGES ||
  PART_DOCUMENTS.collections * 2 > REQUEST_MAX_FETCHES ||
  PART_DOCUMENTS.collections * COLLECTIONS_CAPS.documentBytes >= REQUEST_MAX_BYTES
) {
  throw new Error(
    "the collections part must fit one round of REQUEST_MAX_FETCHES and REQUEST_MAX_BYTES under COLLECTIONS_CAPS, an RFC 9421 retry each included",
  );
}

// As Mastodon's fetch_resource (json_ld_helper.rb:242-252, allow_redirects false).
const MOVED_CAPS = { maxRedirects: 0 } as const satisfies DocumentCaps;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function originOf(uri: string | null): string | null {
  if (uri === null) {
    return null;
  }
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
}

// Mastodon's non_matching_uri_hosts? refusal. An embedded object is taken as it is.
export async function documentOn(
  value: unknown,
  origin: string | null,
  loader: DocumentLoader,
): Promise<Json | "transient" | null> {
  if (isObject(value)) {
    return value;
  }
  if (typeof value !== "string" || origin === null || originOf(value) !== origin) {
    return null;
  }
  try {
    const document = (await loader(value)).document;
    return isObject(document) ? document : null;
  } catch (error) {
    return isTransientLoadError(error) ? "transient" : null;
  }
}

function hashtagNames(items: readonly unknown[], names: string[] = []): string[] {
  for (const item of items) {
    if (names.length >= MAX_FEATURED_TAGS) {
      break;
    }
    if (isObject(item) && item.type === "Hashtag" && typeof item.name === "string") {
      names.push(item.name);
    }
  }
  return names;
}

// ProcessAccountService#collection_info: an actor without the collection, or whose collection is not a readable object,
// hides it, as Mastodon reads it.
function showsItems(collection: Json | "transient" | null): boolean | undefined {
  if (collection === "transient") {
    return undefined;
  }
  return collection !== null && collection.first !== undefined && collection.first !== null;
}

// collection_info's total_items: Mastodon's is_a?(Numeric), a negative one read as 0 (AccountStat's getters show
// max(value, 0)).
function totalItemsOf(collection: Json | "transient" | null): number | null {
  const total = isObject(collection) ? collection.totalItems : undefined;
  return typeof total === "number" && Number.isFinite(total) ? storedCount(Math.max(Math.trunc(total), 0)) : null;
}

// ProcessAccountService#set_fetchable_attributes!: all three are fetched for their counts; hide_collections =
// following_private? || followers_private?.
async function readNetwork(
  sync: CollectionSync,
  origin: string | null,
  loader: DocumentLoader,
): Promise<{ hideCollections: boolean | null; counts: CollectionCounts; settled: boolean }> {
  const following = await documentOn(sync.following, origin, loader);
  const followers = await documentOn(sync.followers, origin, loader);
  const outbox = await documentOn(sync.outbox, origin, loader);
  const shows = [showsItems(following), showsItems(followers)];
  return {
    hideCollections: shows.includes(false) ? true : shows.every((shown) => shown === true) ? false : null,
    counts: { statuses: totalItemsOf(outbox), following: totalItemsOf(following), followers: totalItemsOf(followers) },
    settled: ![following, followers, outbox].includes("transient"),
  };
}

// FetchFeaturedCollectionService.
async function readFeatured(
  sync: CollectionSync,
  origin: string | null,
  loader: DocumentLoader,
): Promise<{ uris: string[]; hashtags: string[] } | "transient" | null> {
  const collection = await documentOn(sync.featured, origin, loader);
  if (collection === null || collection === "transient") {
    return collection;
  }
  const page = collection.first === undefined ? collection : await documentOn(collection.first, origin, loader);
  if (page === "transient") {
    return page;
  }
  const items = page === null ? null : (itemsOf(page)?.slice(0, MAX_REMOTE_PINS) ?? null);
  if (items === null) {
    return null;
  }
  const uris = [
    ...new Set(
      items.flatMap((item) => {
        const uri = typeof item === "string" || (isObject(item) && item.type === "Note") ? idOf(item) : null;
        return uri !== null && originOf(uri) === origin ? [uri] : [];
      }),
    ),
  ];
  return { uris, hashtags: hashtagNames(items) };
}

// FetchRemoteStatusService.
async function fetchPending(uris: readonly string[], loader: DocumentLoader): Promise<PinFetchesInput["fetched"]> {
  const fetched: PinFetchesInput["fetched"] = {};
  for (const uri of uris) {
    const status = await fetchRemoteStatus(uri, loader);
    if (status.kind !== "transient") {
      fetched[uri] = pinFetched(status, uri);
    }
  }
  return fetched;
}

// A 404 only at the status's own URI, never a 410, as Mastodon's fetch_status.
export function pinFetched(
  status: Exclude<FetchedStatus, { kind: "transient" }>,
  uri: string,
): PinFetchesInput["fetched"][string] {
  return status.kind === "ok" ? status.status : goneAt(status, uri, 404) ? "gone" : null;
}

// FetchFeaturedTagsCollectionService ('transient': Mastodon retries the job).
async function readFeaturedTags(
  sync: CollectionSync,
  origin: string | null,
  loader: DocumentLoader,
): Promise<string[] | "transient" | null> {
  const collection = await documentOn(sync.featuredTags, origin, loader);
  if (collection === null || collection === "transient") {
    return collection;
  }
  let listedItems = 0;
  const names: string[] = [];
  let page: Json | "transient" | null =
    collection.first === undefined ? collection : await documentOn(collection.first, origin, loader);
  for (let read = 1; isObject(page); read++) {
    const listed = itemsOf(page);
    if (listed === null || listed.length === 0) {
      break;
    }
    listedItems += listed.length;
    hashtagNames(listed, names);
    if (
      listedItems >= MAX_FEATURED_TAGS ||
      read >= MAX_FEATURED_TAG_PAGES ||
      page.next === undefined ||
      page.next === null
    ) {
      break;
    }
    page = await documentOn(page.next, origin, loader);
  }
  if (page === "transient") {
    return page;
  }
  return names;
}

// FetchFeaturedCollectionsCollectionService (collection_items with max_pages); a collection given only as a URI is
// skipped (Mastodon fetches it). complete: the stored collections the list does not name are not the owner's any more.
async function readFeaturedCollections(
  sync: CollectionSync,
  origin: string | null,
  loader: DocumentLoader,
): Promise<NonNullable<CollectionReadInput["collections"]> | "transient"> {
  const root = await documentOn(sync.featuredCollections, origin, loader);
  if (root === "transient") {
    return root;
  }
  const listed: CollectionReadInput["collections"] & {} = { listed: [], complete: false };
  if (root === null) {
    return listed;
  }
  let page: Json | "transient" | null =
    root.first === undefined || root.first === null ? root : await documentOn(root.first, origin, loader);
  for (let read = 1; ; read++) {
    if (page === "transient") {
      return page;
    }
    if (page === null) {
      return listed;
    }
    for (const item of itemsOf(page) ?? []) {
      const collection = featuredCollectionOf(item);
      if (collection !== null && listed.listed.length < MAX_REMOTE_COLLECTIONS) {
        listed.listed.push(collection);
      }
    }
    if (page.next === undefined || page.next === null) {
      listed.complete = true;
      return listed;
    }
    if (read >= FEATURED_COLLECTION_PAGES) {
      return listed;
    }
    page = await documentOn(page.next, origin, loader);
  }
}

type ReadOut = Pick<
  CollectionReadInput,
  "parts" | "pins" | "tags" | "hideCollections" | "counts" | "collections" | "move"
>;

type ReadLoaders = {
  document: DocumentLoader;
  network: DocumentLoader;
  collections: DocumentLoader;
  moved: (() => RemoteLoaders) | null;
  instanceDomain: string;
};

// ProcessAccountService#moved_account (FetchRemoteAccountService with break_on_redirect): the literal id must be the
// URL as fetched (fetch_resource with id: true, json_ld_helper.rb:242-252; ID-2) and it names no movedTo of its own
// (fetch_remote_actor_service.rb:33). A 404 or 410 deletes nothing: the fetch was made for another account.
async function readMoved(movedTo: string, loaders: RemoteLoaders, instanceDomain: string): Promise<MoveOutcome> {
  const final = { kind: "failed", final: true } as const;
  const fetched = await fetchActor(movedTo, loaders.capped(MOVED_CAPS), loaders.context);
  if (fetched.kind === "transient") {
    return { kind: "failed", final: false };
  }
  if (fetched.kind !== "ok" || fetched.input === null) {
    return final;
  }
  const literal = literalMembers(fetched.input.raw);
  if (literal.id !== movedTo || railsPresent(literal.movedTo)) {
    return final;
  }
  const checked = await confirmedInput(loaders, fetched.input, null, instanceDomain);
  if (checked.outcome === "transient") {
    return { kind: "failed", final: false };
  }
  return checked.outcome === "confirmed" ? { kind: "moved", document: checked.input } : final;
}

// As Mastodon reads `json['id']` and `@json['movedTo']`.
function literalMembers(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw) as unknown;
  return isObject(parsed) ? parsed : {};
}

const PART_READS: [
  number,
  (sync: CollectionSync, origin: string | null, loaders: ReadLoaders, out: ReadOut) => Promise<void>,
][] = [
  // The move part, first in the claim it opens and last in every other, so parts that keep failing never take every
  // claim before it and it takes no first turn from them. Its bit is the Store's (move_pending), never set here.
  [
    PART_MOVED,
    async (sync, _origin, loaders, out) => {
      if (sync.movedTo !== null && loaders.moved !== null) {
        out.move = await readMoved(sync.movedTo, loaders.moved(), loaders.instanceDomain);
      }
    },
  ],
  // One that cannot be read at all is read through: nothing changes, as with Mastodon.
  [
    PART_FEATURED,
    async (sync, origin, loaders, out) => {
      const read = sync.featured === null ? null : await readFeatured(sync, origin, loaders.document);
      if (read !== "transient") {
        out.parts |= PART_FEATURED | (sync.featuredTags === null ? PART_TAGS : 0);
        out.pins = read === null ? null : { uris: read.uris };
        out.tags = sync.featuredTags === null ? (read?.hashtags ?? null) : out.tags;
      }
    },
  ],
  [
    PART_NETWORK,
    async (sync, origin, loaders, out) => {
      const read = await readNetwork(sync, origin, loaders.network);
      out.hideCollections = read.hideCollections;
      out.counts = read.counts;
      out.parts |= read.settled ? PART_NETWORK : 0;
    },
  ],
  [
    PART_TAGS,
    async (sync, origin, loaders, out) => {
      const listed = await readFeaturedTags(sync, origin, loaders.document);
      if (listed !== "transient") {
        out.parts |= PART_TAGS;
        out.tags = listed;
      }
    },
  ],
  [
    PART_COLLECTIONS,
    async (sync, origin, loaders, out) => {
      const read =
        sync.featuredCollections === null ? null : await readFeaturedCollections(sync, origin, loaders.collections);
      if (read !== "transient") {
        out.parts |= PART_COLLECTIONS;
        out.collections = read;
      }
    },
  ],
];

// A round after one without progress starts with the next unread part, so each gets a round where it goes first with
// the whole budget before MAX_SYNC_ATTEMPTS gives the read up.
async function readCollections(sync: CollectionSync, loaders: ReadLoaders): Promise<ReadOut> {
  const origin = originOf(sync.accountUri);
  const out: ReadOut = {
    parts: 0,
    pins: null,
    tags: null,
    hideCollections: null,
    counts: { statuses: null, following: null, followers: null },
    collections: null,
    move: null,
  };
  const unread = PART_READS.filter(
    ([part]) => (sync.parts & part) === 0 && !(part === PART_TAGS && sync.featuredTags === null),
  );
  const move = unread.filter(([part]) => part === PART_MOVED);
  const others = unread.filter(([part]) => part !== PART_MOVED);
  const attempt = Math.max(sync.attempt, 1) - (moveOpened(sync.parts) ? 1 : 0);
  const first = others.length === 0 ? 0 : (Math.max(attempt, 1) - 1) % others.length;
  const rotated = [...others.slice(first), ...others.slice(0, first)];
  for (const [, read] of attempt === 0 ? [...move, ...rotated] : [...rotated, ...move]) {
    await read(sync, origin, loaders, out);
  }
  return out;
}

// A 410 at the account's own URI deletes it under the revision read at the claim (actor-gone.ts).
async function refetchDocument(
  sync: CollectionSync,
  loaders: RemoteLoaders,
  instanceDomain: string,
  settle: SettleGone,
): Promise<{ document: DocumentRefreshInput["document"]; jobsPending: boolean }> {
  const fetched = await fetchActor(sync.accountUri, loaders.document, loaders.context);
  if (fetched.kind === "gone") {
    return { document: "gone", jobsPending: (await settle(fetched, sync.accountUri, sync.state.revision)).jobsPending };
  }
  if (fetched.kind !== "ok") {
    return { document: fetched.kind === "unusable" ? null : fetched.kind, jobsPending: false };
  }
  if (fetched.input === null) {
    return { document: null, jobsPending: false };
  }
  const checked = await confirmedInput(loaders, fetched.input, sync.state.handle, instanceDomain);
  return { document: checked.outcome === "transient" ? "transient" : checked.input, jobsPending: false };
}

// `progress` is set as each call that records it commits, so a later call that throws loses none (queue.ts
// runFamilies).
export async function syncCollectionsRound(
  env: Env,
  deps: InboxDeps,
  progress: { delivers: boolean; pending: boolean } = { delivers: false, pending: false },
): Promise<{ pending: boolean; delivers: boolean }> {
  const build = deps.build(env);
  const store = () => deps.store(env);
  const domain = await callStore(() => store().instanceDomain(build));
  if (domain === null) {
    return { pending: false, delivers: false };
  }
  const origin = `https://${domain}`;
  const config = readConfig(env);
  const settle = goneSettler(store, build, deps.now);
  let pending = false;
  try {
    for (let round = 0; round < COLLECTION_SYNCS_PER_ROUND; round++) {
      const sync = await callStore<CollectionSync | "more" | null>(() =>
        store().claimCollectionSync(build, { now: deps.now() }),
      );
      if (sync === null) {
        return { pending: progress.pending, delivers: progress.delivers };
      }
      if (sync === "more") {
        pending = true;
        continue;
      }
      pending = sync.pending;
      const state: FederationState = { resolvedUsername: null, source: null, storeError: null, ticket: null };
      const federation = {
        domain,
        build,
        store,
        kek: config.ok ? userKek(config.config) : "",
        now: deps.now,
        keygen: deps.keygen,
        loader: deps.loader,
      };
      const budget = requestBudget(Date.now());
      const loaders = createRemoteLoaders(federation, state, sync.signer, budget);
      const round = { origin, accountUri: sync.accountUri, generation: sync.generation, token: sync.token };
      if (sync.phase === "document") {
        const { document, jobsPending } = await refetchDocument(sync, loaders, domain, settle);
        if (state.storeError !== null) {
          throw state.storeError;
        }
        progress.pending ||= jobsPending;
        pending = await callStore(() =>
          store().completeDocumentRefresh(build, {
            ...round,
            now: deps.now(),
            revision: sync.state.revision,
            document,
          }),
        );
      } else if (sync.phase === "read") {
        const read = await readCollections(sync, {
          document: loaders.document,
          network: loaders.capped(NETWORK_CAPS),
          collections: loaders.capped(COLLECTIONS_CAPS),
          moved: sync.movedTo === null ? null : () => createRemoteLoaders(federation, state, null, budget),
          instanceDomain: domain,
        });
        if (state.storeError !== null) {
          throw state.storeError;
        }
        const ended = await callStore(() =>
          store().completeCollectionRead(build, {
            ...round,
            now: deps.now(),
            ...read,
            movedTo: sync.movedTo,
            sourceRevision: sync.sourceRevision,
          }),
        );
        pending = ended.pending;
        progress.delivers ||= ended.delivers;
      } else {
        const fetched = await fetchPending(sync.uris, loaders.document);
        if (state.storeError !== null) {
          throw state.storeError;
        }
        const ended = await callStore(() => store().completePinFetches(build, { ...round, now: deps.now(), fetched }));
        pending = ended.pending;
        progress.pending ||= ended.jobsPending;
      }
    }
  } catch (error) {
    progress.pending ||= pending;
    throw error;
  }
  return { pending: pending || progress.pending, delivers: progress.delivers };
}

export async function syncCollections(env: Env, deps: InboxDeps): Promise<boolean> {
  return (await syncCollectionsRound(env, deps)).pending;
}
