import { type DocumentLoader, FetchError, type RemoteDocument } from "@fedify/fedify";

import type { ResolutionStart } from "../domain/inbox";
import { type AddressResolver, isOwnAccount, type ResolvedAddress } from "../domain/mention-addresses";
import type { ActorState, DocumentRevision, Handle, RemoteActorInput } from "../domain/remote-actors";
import { type Resolved, resolutionTarget, webfingerUrl } from "../domain/remote-statuses";
import { mentionKey } from "../domain/status-text";
import { readConfig, userKek } from "../platform/config";
import { normalizeDomain } from "../platform/domain-name";
import { scanAlternate } from "../platform/html-scan";
import { sameOrigin } from "../platform/http-url";
import { isRemoteUsername } from "../platform/identity-bounds";
import { withinJsonBounds } from "../platform/json-bounds";
import { parseLinkHeader } from "../platform/link-header";
import { callStore, type StoreResolver } from "../platform/store-client";
import { toStoreUnavailable } from "../platform/store-errors";
import { goneSettler } from "./actor-gone";
import { featuredCollectionOf } from "./featured-collections";
import {
  afterRevisionRead,
  createRemoteLoaders,
  type FederationDeps,
  type FederationState,
  type RemoteLoaders,
  type ResolveLoader,
  sharedFetchSigner,
} from "./federation";
import { typeIs } from "./json-shapes";
import {
  answeredStatus,
  type FetchBudget,
  isTransientLoadError,
  mentionBudget,
  type OtherAnswer,
  RefusedFetchError,
  type ResolveAnswer,
  requestBudget,
  TransientFetchError,
  UnusableDocumentError,
} from "./loader";
import { type FetchedActor, fetchActor } from "./remote-actor";
import { ACTOR_TYPES, CONVERTED_TYPES, idOf, parseRemoteStatus, STATUS_TYPES } from "./remote-status";

// Search resolution (resolve=true) and the resolution of unknown mention addresses: NET-1, NET-4, RES-6, ID-2, ID-8,
// RES-2; the Store answers only what the viewer may see. As Mastodon's ResolveURLService and ResolveAccountService,
// with the departures listed in docs/mastodon-deviations.md, Search.
//   - An actor is stored under the handle its document claims once WebFinger confirms it, never the address searched.
//   - ID-1: an actor's state is read before its document is fetched, and the document is stored only while its
//     revision holds; a 410 at a probe or an alternate deletes nothing, having no revision read before it.

// requestJobs: absent, cron runs the jobs. budget: absent, requestBudget's.
export type ResolverDeps = {
  build: (env: Env) => string;
  store: StoreResolver;
  now: () => number;
  keygen: FederationDeps["keygen"];
  loader: FederationDeps["loader"];
  requestJobs?: (env: Env) => Promise<unknown>;
  budget?: (now: number) => FetchBudget;
};

// start: what the Store's resolution gate answered before any network work; absent, the domain is read here and the
// loaders read their signer and verdicts themselves.
export type Resolver = (env: Env, query: string, start?: ResolutionStart) => Promise<Resolved>;

const NONE: Resolved = { kind: "none", last: null };
const LOCAL: Resolved = { kind: "local" };

export function createResolver(deps: ResolverDeps): Resolver {
  return async (env, query, start) => {
    const build = deps.build(env);
    const store = () => deps.store(env);
    const domain = start === undefined ? await callStore(() => store().instanceDomain(build)) : start.domain;
    if (domain === null) {
      return NONE;
    }
    const config = readConfig(env);
    const state: FederationState = {
      resolvedUsername: null,
      source: null,
      storeError: null,
      ticket: start?.prefetch?.ticket ?? null,
    };
    const budget = (deps.budget ?? requestBudget)(Date.now());
    const loaders = createRemoteLoaders(
      {
        domain,
        build,
        store,
        kek: config.ok ? userKek(config.config) : "",
        now: deps.now,
        keygen: deps.keygen,
        loader: deps.loader,
      },
      state,
      null,
      budget,
      start?.prefetch?.signer,
    );
    // The verdict that comes with the state serves the actor's fetch, the next request, alone.
    const stateOf = async (uri: string) => {
      const read = await callStore(() => store().actorState(build, { uri }));
      state.ticket = read.ticket;
      return read.state;
    };
    const settle = goneSettler(store, build, deps.now);
    const settleGone: Resolving["settleGone"] = async (fetched, uri, revision) => {
      if ((await settle(fetched, uri, revision)).jobsPending) {
        await deps.requestJobs?.(env);
      }
    };
    const resolved = await resolveWith(
      { ...loaders, stateOf, domain, settleGone, budget, keptHandle: (read) => read.handle },
      query.trim(),
    );
    if (state.storeError !== null) {
      throw state.storeError;
    }
    return resolved;
  };
}

type Resolving = RemoteLoaders & {
  resolve: ResolveLoader;
  stateOf: (uri: string) => Promise<ActorState>;
  domain: string;
  settleGone: (fetched: FetchedActor, uri: string, revision: DocumentRevision) => Promise<void>;
  budget: FetchBudget;
  keptHandle: (state: ActorState) => Handle | null;
};

// The request's loader may already hold a response for the URL fetched before the state read (the URL's own probe),
// which must not be stored under it, so this fetch has a memo of its own (afterRevisionRead).
async function actorAfterRevision(
  loaders: Resolving,
  uri: string,
  read?: ActorState,
  last?: LastAnswer,
): Promise<{ fetched: FetchedActor; state: ActorState }> {
  const state = read ?? (await loaders.stateOf(uri));
  const document = afterRevisionRead(loaders).document;
  const loader: DocumentLoader =
    last === undefined
      ? document
      : (url, options) => (url === uri ? recorded(last, document(url, options)) : document(url, options));
  return { fetched: await fetchActor(uri, loader, loaders.context), state };
}

async function storable(
  loaders: Resolving,
  fetched: FetchedActor,
  state: ActorState,
): Promise<{ actor: RemoteActorInput; revision: DocumentRevision } | null> {
  if (fetched.kind !== "ok" || fetched.input === null) {
    return null;
  }
  const checked = await confirmedInput(loaders, fetched.input, loaders.keptHandle(state), loaders.domain);
  return state.handle === null && checked.outcome !== "confirmed"
    ? null
    : { actor: checked.input, revision: state.revision };
}

async function resolveWith(loaders: Resolving, query: string): Promise<Resolved> {
  const target = resolutionTarget(query, loaders.domain);
  switch (target?.kind) {
    case undefined:
      return NONE;
    case "local":
      return LOCAL;
    case "address":
      return resolveAddress(loaders, target.username, target.domain);
    case "url":
      return resolveUrl(loaders, target.href);
  }
}

async function resolveAccount(
  loaders: Resolving,
  uri: string,
  read?: ActorState,
  last?: LastAnswer,
): Promise<Resolved> {
  const { fetched, state } = await actorAfterRevision(loaders, uri, read, last);
  if (fetched.kind === "gone") {
    await loaders.settleGone(fetched, uri, state.revision);
  }
  const found = await storable(loaders, fetched, state);
  return found === null ? NONE : { kind: "account", ...found };
}

type WebFinger = { subject: string | null; self: string | null };

// RFC 7033. 'transient' when another try may answer; 'refused' for any other failure.
async function webfingerAt(
  loaders: Pick<RemoteLoaders, "webfinger">,
  username: string,
  host: string,
): Promise<WebFinger | "transient" | "refused"> {
  let jrd: unknown;
  try {
    jrd = (await loaders.webfinger(webfingerUrl(username, host))).document;
  } catch (error) {
    return isTransientLoadError(error) ? "transient" : "refused";
  }
  if (!withinJsonBounds(jrd) || typeof jrd !== "object" || jrd === null) {
    return "refused";
  }
  const { subject, links } = jrd as { subject?: unknown; links?: unknown };
  const self = (Array.isArray(links) ? links : []).find(
    (link): link is { href: string } =>
      typeof link === "object" &&
      link !== null &&
      (link as { rel?: unknown }).rel === "self" &&
      typeof (link as { href?: unknown }).href === "string" &&
      typeof (link as { type?: unknown }).type === "string" &&
      /^application\/(activity\+json|ld\+json)/.test((link as { type: string }).type),
  );
  return { subject: typeof subject === "string" ? subject : null, self: self?.href ?? null };
}

function splitAcct(subject: string | null): { username: string; domain: string } | null {
  const parts = (subject ?? "").replace(/^acct:/, "").split("@");
  if (parts.length !== 2) {
    return null;
  }
  const [username = "", raw = ""] = parts;
  const domain = normalizeDomain(raw);
  return username === "" || domain === null ? null : { username, domain };
}

export type Confirmation = { kind: "confirmed"; handle: Handle } | { kind: "refused" } | { kind: "transient" };

function sameHandle(a: Handle, b: Handle): boolean {
  return a.username.toLowerCase() === b.username.toLowerCase() && a.domain === b.domain;
}

// Mastodon 4.7.5's ActivityPub::ProcessAccountService#check_webfinger!: the claimed handle is the actor's only when
// WebFinger at that address names this actor id; another subject is followed once and must answer the same. That
// domain's WebFinger naming this actor id is what keeps an actor from taking a handle on a domain it does not control.
// ID-3: a claim or subject on this instance's domain is refused without a fetch.
async function confirmHandle(
  loaders: Pick<RemoteLoaders, "webfinger">,
  uri: string,
  claim: Handle,
  instanceDomain: string,
): Promise<Confirmation> {
  if (claim.domain === instanceDomain) {
    return { kind: "refused" };
  }
  const first = await webfingerAt(loaders, claim.username, claim.domain);
  if (first === "transient" || first === "refused") {
    return { kind: first };
  }
  const subject = splitAcct(first.subject);
  if (subject === null || !isRemoteUsername(subject.username)) {
    return { kind: "refused" };
  }
  if (sameHandle(subject, claim)) {
    return first.self === uri ? { kind: "confirmed", handle: claim } : { kind: "refused" };
  }
  if (subject.domain === instanceDomain) {
    return { kind: "refused" };
  }
  const second = await webfingerAt(loaders, subject.username, subject.domain);
  if (second === "transient" || second === "refused") {
    return { kind: second };
  }
  const confirmed = splitAcct(second.subject);
  return confirmed !== null &&
    sameHandle(confirmed, subject) &&
    second.self === uri &&
    isRemoteUsername(confirmed.username)
    ? { kind: "confirmed", handle: confirmed }
    : { kind: "refused" };
}

// As ProcessAccountService skips check_webfinger! for an unchanged handle. The Store keeps a stored row's handle unless
// one is confirmed and stores no new actor without one, so a wrong skip can only keep a handle.
export async function confirmedInput(
  loaders: Pick<RemoteLoaders, "webfinger">,
  input: RemoteActorInput,
  stored: Handle | null,
  instanceDomain: string,
): Promise<{ input: RemoteActorInput; outcome: "kept" | Confirmation["kind"] }> {
  if (stored !== null && input.claim.username === stored.username && input.claim.domain === stored.domain) {
    return { input: { ...input, confirmed: null }, outcome: "kept" };
  }
  const confirmation = await confirmHandle(loaders, input.uri, input.claim, instanceDomain);
  return {
    input: { ...input, confirmed: confirmation.kind === "confirmed" ? confirmation.handle : null },
    outcome: confirmation.kind,
  };
}

async function resolveAddress(loaders: Resolving, username: string, domain: string): Promise<Resolved> {
  const found = await webfingerAt(loaders, username, domain);
  const href = typeof found === "string" ? null : found.self;
  return href === null ? NONE : resolveAccount(loaders, href);
}

// Resolved as search resolves an address (NET-1, NET-4, ID-1), sharing one budget (RES-6) and one instance-actor
// signer (DATA-7); only the first address spends the gate's verdict (VIS-30). Unlike search, an actor whose stored
// handle is another address is confirmed again, so an account that moved to the typed address is found under it, and
// a 410 deletes nothing. It never throws: the write decides the request.
export function createAddressResolver(deps: ResolverDeps): AddressResolver {
  return async (env, start) => {
    const build = deps.build(env);
    const store = () => deps.store(env);
    const config = readConfig(env);
    const federation: FederationDeps = {
      domain: start.domain,
      build,
      store,
      kek: config.ok ? userKek(config.config) : "",
      now: deps.now,
      keygen: deps.keygen,
      loader: deps.loader,
    };
    const budget = (deps.budget ?? mentionBudget)(Date.now());
    const signer = sharedFetchSigner(federation, start.prepared?.signer ?? null);
    const found: ResolvedAddress[] = [];
    for (const [index, { key, username, domain }] of start.addresses.entries()) {
      if (budget.fetches <= 0 || budget.bytes <= 0 || Date.now() >= budget.deadline) {
        break;
      }
      const state: FederationState = {
        resolvedUsername: null,
        source: null,
        storeError: null,
        ticket: index === 0 ? (start.prepared?.ticket ?? null) : null,
      };
      const loaders = createRemoteLoaders(federation, state, null, budget, null, {
        shared: signer,
        recordContextRefusal: true,
      });
      const stateOf = async (uri: string) => {
        const read = await callStore(() => store().actorState(build, { uri }));
        state.ticket = read.ticket;
        return read.state;
      };
      try {
        const resolved = await resolveAddress(
          {
            ...loaders,
            stateOf,
            domain: start.domain,
            settleGone: () => Promise.resolve(),
            budget,
            keptHandle: (read) => (read.handle !== null && mentionKey(read.handle) === key ? read.handle : null),
          },
          username,
          domain,
        );
        if (state.storeError !== null) {
          break;
        }
        if (resolved.kind === "account" && isOwnAccount(key, resolved.actor)) {
          found.push({ key, actor: resolved.actor, revision: resolved.revision });
        }
      } catch (error) {
        if (state.storeError !== null || toStoreUnavailable(error) !== undefined) {
          break;
        }
      }
    }
    return found;
  };
}

// Mastodon's FetchResourceService#response_code (fetch_resource_service.rb:47), which process_url_from_db reads.
type LastAnswer = { status: number | null };

// A request that got no answer leaves `last` as it was, as a raised error leaves Mastodon's response_code.
async function recorded<T>(last: LastAnswer, request: Promise<T>): Promise<T> {
  try {
    const answer = await request;
    last.status = 200;
    return answer;
  } catch (error) {
    last.status = answeredStatus(error) ?? last.status;
    throw error;
  }
}

// ID-1: a stored remote actor's id is resolved as that actor, under the revision read before any fetch. `last` covers
// only the URL's own fetches, as Mastodon's response_code sees them (resolve_url_service.rb:38-63).
async function resolveUrl(loaders: Resolving, url: string): Promise<Resolved> {
  const last: LastAnswer = { status: null };
  const stored = await loaders.stateOf(url);
  const resolved =
    stored.revision !== null
      ? await resolveAccount(loaders, url, stored, last)
      : await probeUrl(
          { ...loaders, resolve: (href, terminal) => recorded(last, loaders.resolve(href, terminal)) },
          url,
        );
  return resolved.kind === "none" ? { kind: "none", last: last.status } : resolved;
}

// A FeaturedCollection is read as an embedded one (ActivityPub::FetchRemoteFeaturedCollectionService on the probe's
// body); nothing more is fetched for it.
async function probeUrl(loaders: Resolving, url: string): Promise<Resolved> {
  let document: unknown;
  try {
    const answer = await loaders.resolve(url, false);
    document =
      answer.kind === "document" ? await ownDocument(loaders, url, answer.remote) : await alternateOf(loaders, answer);
  } catch {
    return NONE;
  }
  if (typeof document !== "object" || document === null) {
    return NONE;
  }
  const type = (document as { type?: unknown }).type;
  const id = idOf(document);
  if (typeIs(type, ACTOR_TYPES)) {
    return id === null ? NONE : resolveAccount(loaders, id);
  }
  if (typeIs(type, ["FeaturedCollection"])) {
    const collection = takes(document) ? featuredCollectionOf(document) : null;
    return collection === null ? NONE : { kind: "collection", collection };
  }
  const status = parseRemoteStatus(document);
  if (status === null || status.attributedTo === null) {
    return NONE;
  }
  if (!sameOrigin(status.attributedTo, status.uri)) {
    return NONE;
  }
  const { fetched, state } = await actorAfterRevision(loaders, status.attributedTo);
  const author = await storable(loaders, fetched, state);
  return author === null ? NONE : { kind: "status", status, author: author.actor, revision: author.revision };
}

// FetchResourceService#process_response (v4.7.5, fetch_resource_service.rb:54-59): a document another URL serves never
// stands for the status its id names. An actor's is taken as served: resolveAccount fetches its id again.
async function ownDocument(loaders: Resolving, url: string, remote: RemoteDocument): Promise<unknown> {
  const { document, documentUrl } = remote;
  if (typeof document !== "object" || document === null || typeIs((document as { type?: unknown }).type, ACTOR_TYPES)) {
    return document;
  }
  const id = idOf(document);
  if (id === url && documentUrl === url) {
    return document;
  }
  return id === null || !takes(document) ? undefined : fetchAlternate(loaders, id);
}

// Mastodon's ACTIVITY_STREAM_LINK_TYPES, in the order process_link_headers tries them.
const ALTERNATE_TYPES = [
  "application/activity+json",
  'application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
];

const ACTIVITYSTREAMS = "https://www.w3.org/ns/activitystreams";

// FetchRemoteActorService::SUPPORTED_TYPES, and expected_type?: Create's supported and converted types and
// FeaturedCollection.
const TAKEN_TYPES = [...ACTOR_TYPES, ...STATUS_TYPES, ...CONVERTED_TYPES, "FeaturedCollection"];

// FetchResourceService#process_response (v4.7.5): `process_link_headers(response) || process_html(response)`. A raised
// failure throws, ending the resolution with nothing.
async function alternateOf(loaders: Resolving, answer: OtherAnswer): Promise<object | undefined> {
  try {
    const header = headerAlternate(answer.link);
    if (header !== null) {
      const fetched = await fetchAlternate(loaders, header);
      if (fetched !== undefined) {
        return fetched;
      }
    }
    if (answer.page === null) {
      return undefined;
    }
    const page = await answer.page();
    const scan = await scanAlternate(page.bytes, page.charset, ALTERNATE_TYPES, deadlineSignal(loaders.budget));
    const href = "failed" in scan ? null : (scan.link?.href ?? null);
    if (href === null) {
      return undefined;
    }
    return await fetchAlternate(loaders, href);
  } finally {
    answer.discard();
  }
}

// The two find_link calls of process_link_headers.
function headerAlternate(value: string | null): string | null {
  const links = value === null ? null : parseLinkHeader(value);
  for (const type of ALTERNATE_TYPES) {
    const found = links?.find(
      (link) =>
        link.params.some(([name, v]) => name === "rel" && v === "alternate") &&
        link.params.some(([name, v]) => name === "type" && v === type),
    );
    if (found !== undefined) {
      return found.href;
    }
  }
  return null;
}

function deadlineSignal(budget: FetchBudget): AbortSignal {
  return AbortSignal.timeout(Math.max(0, budget.deadline - Date.now()));
}

// Mastodon's process(href, terminal: true): no redirect, a 200 answer only, its id the href literally and the URL
// fetched (`json['id'] != @url || json['id'] != response.uri.to_s`). undefined for Mastodon's nil answers, on which a
// header alternate falls back to the page's; a 410 is a nil answer.
async function fetchAlternate(loaders: Resolving, href: string): Promise<object | undefined> {
  let answer: ResolveAnswer;
  try {
    answer = await loaders.resolve(href, true);
  } catch (error) {
    if (isNilAnswer(error)) {
      return undefined;
    }
    throw error;
  }
  if (answer.kind === "other") {
    answer.discard();
    return undefined;
  }
  const { document, documentUrl } = answer.remote;
  if (typeof document !== "object" || document === null) {
    return undefined;
  }
  return takes(document) && (document as { id?: unknown }).id === href && documentUrl === href ? document : undefined;
}

// fetch_resource_service.rb:54.
function takes(document: object): boolean {
  const record = document as { "@context"?: unknown; type?: unknown };
  const context = record["@context"];
  const supported = Array.isArray(context)
    ? context.some((entry) => entry === ACTIVITYSTREAMS)
    : context === ACTIVITYSTREAMS;
  return supported && typeIs(record.type, TAKEN_TYPES);
}

function isNilAnswer(error: unknown): boolean {
  if (error instanceof UnusableDocumentError) {
    return true;
  }
  return (
    error instanceof FetchError &&
    !(error instanceof RefusedFetchError) &&
    !(error instanceof TransientFetchError) &&
    error.response !== undefined
  );
}
