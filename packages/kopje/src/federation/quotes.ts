import { type DocumentLoader, FetchError } from "@fedify/fedify";

import {
  type Fetched,
  QUOTE_LEASE_MS,
  QUOTE_ROUND,
  QUOTE_STAGES,
  type QuoteVerification,
  type QuoteVerified,
  type StampInput,
} from "../domain/quotes";
import type { Handle, RemoteActorInput } from "../domain/remote-actors";
import type { RemoteStatusInput } from "../domain/remote-status-reads";
import { readConfig, userKek } from "../platform/config";
import { errorFields } from "../platform/error-message";
import { withinJsonBounds } from "../platform/json-bounds";
import { callStore, type StoreStub } from "../platform/store-client";
import { StoreUnavailableError } from "../platform/store-errors";
import { goneSettler, type SettleGone } from "./actor-gone";
import { createRemoteLoaders, type FederationDeps, type FederationState, type RemoteLoaders } from "./federation";
import { hasActivityStreamsContext } from "./inbound";
import type { InboxDeps } from "./inbox";
import { isTransientLoadError, REQUEST_DEADLINE_MS, requestBudget } from "./loader";
import { type FetchedActor, fetchActor } from "./remote-actor";
import { fetchRemoteStatus, idOf } from "./remote-status";
import { confirmedInput } from "./resolve";

// The Worker's part of verifying a received quote (domain/quotes.ts; Mastodon's ActivityPub::VerifyQuoteService):
// NET-1, RES-6, DATA-7. The stamp's embedded objects are never trusted: only their ids are read. Nothing of this
// instance's origin is fetched.

// A round's claim must outlast the round (domain/quotes.ts QUOTE_LEASE_MS): twice its worst case.
const QUOTE_ROUND_WORST_MS = QUOTE_ROUND * QUOTE_STAGES * REQUEST_DEADLINE_MS;
if (QUOTE_LEASE_MS < 2 * QUOTE_ROUND_WORST_MS) {
  throw new Error("QUOTE_LEASE_MS must be at least twice a round of QUOTE_ROUND quotes of QUOTE_STAGES stages");
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function originOf(uri: string): string | null {
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
}

function failureOf(error: unknown): Exclude<Fetched<never>, { kind: "ok" }> {
  const status = error instanceof FetchError ? error.response?.status : undefined;
  if (status === 404 || status === 410) {
    return { kind: "gone" };
  }
  return { kind: isTransientLoadError(error) ? "transient" : "unusable" };
}

async function load(uri: string, origin: string, loader: DocumentLoader): Promise<Fetched<unknown>> {
  if (originOf(uri) === null || originOf(uri) === origin) {
    return { kind: "unusable" };
  }
  try {
    const { document } = await loader(uri);
    return withinJsonBounds(document) ? { kind: "ok", value: document } : { kind: "unusable" };
  } catch (error) {
    return failureOf(error);
  }
}

async function loadStatus(uri: string, origin: string, loader: DocumentLoader): Promise<Fetched<RemoteStatusInput>> {
  const loaded = await load(uri, origin, loader);
  if (loaded.kind !== "ok") {
    return loaded;
  }
  const fetched = await fetchRemoteStatus(uri, () =>
    Promise.resolve({ document: loaded.value, documentUrl: uri, contextUrl: null }),
  );
  return fetched.kind === "ok" ? { kind: "ok", value: fetched.status } : { kind: "unusable" };
}

function stampOf(document: unknown): StampInput | null {
  if (!isObject(document)) {
    return null;
  }
  const types = (Array.isArray(document.type) ? document.type : [document.type]).filter(
    (type): type is string => typeof type === "string",
  );
  const first = (value: unknown) => idOf(Array.isArray(value) ? value[0] : value);
  return {
    context: hasActivityStreamsContext(document["@context"]),
    types,
    id: typeof document.id === "string" ? document.id : null,
    attributedTo: first(document.attributedTo),
    interactingObject: first(document.interactingObject),
    interactionTarget: first(document.interactionTarget),
  };
}

async function loadStamp(uri: string, origin: string, loader: DocumentLoader): Promise<Fetched<StampInput>> {
  const loaded = await load(uri, origin, loader);
  if (loaded.kind !== "ok") {
    return loaded;
  }
  const stamp = stampOf(loaded.value);
  return stamp === null ? { kind: "unusable" } : { kind: "ok", value: stamp };
}

// The claim is confirmed against the handle read before the fetch: an author with no stored row whose claim WebFinger
// refuses is unusable; a stored author keeps its handle either way.
export async function loadActor(
  uri: string,
  origin: string,
  loaders: RemoteLoaders,
  stored: Handle | null,
): Promise<{ author: Fetched<RemoteActorInput>; gone?: FetchedActor }> {
  if (originOf(uri) === null || originOf(uri) === origin) {
    return { author: { kind: "unusable" } };
  }
  const fetched = await fetchActor(uri, loaders.document, loaders.context);
  if (fetched.kind !== "ok") {
    return fetched.kind === "gone" ? { author: { kind: "gone" }, gone: fetched } : { author: { kind: fetched.kind } };
  }
  if (fetched.input === null) {
    return { author: { kind: "unusable" } };
  }
  const checked = await confirmedInput(loaders, fetched.input, stored, new URL(origin).host);
  if (stored === null && checked.outcome !== "confirmed") {
    return { author: { kind: checked.outcome === "transient" ? "transient" : "unusable" } };
  }
  return { author: { kind: "ok", value: checked.input } };
}

type Rpc = <T>(call: (store: StoreStub) => Promise<T>) => Promise<T>;

// Each stage fetches through loaders of its own, so nothing one stage fetched answers another's fetch.
// `run.progress.pending` is set as the call that records it commits, so a later call that throws loses none.
async function verifyQuote(
  rpc: Rpc,
  build: string,
  origin: string,
  statusId: string,
  loadersFor: (signer: string | null) => RemoteLoaders,
  now: () => number,
  run: { generation: number; state: FederationState; settle: SettleGone; progress: { pending: boolean } },
): Promise<boolean> {
  const { progress } = run;
  for (let stage = 0; stage < QUOTE_STAGES; stage++) {
    const work = await rpc((s) => s.quoteWork(build, { statusId, now: now() }));
    if (work === null) {
      return progress.pending;
    }
    // If the quote changed since the claim, the first stage's outcome is discarded.
    const generation = stage === 0 ? run.generation : work.generation;
    const loaders = loadersFor(work.signer);
    const input: QuoteVerification = {
      statusId,
      now: now(),
      origin,
      quotedUri: work.quotedUri,
      approvalUri: work.approvalUri,
      generation,
      stage: work.stage,
      fetch: work.fetch,
      signer: work.signer,
    };
    let gone: FetchedActor | undefined;
    if (work.stage === "quoted" && work.fetch !== null) {
      input.quoted = await loadStatus(work.fetch, origin, loaders.document);
    } else if (work.stage === "author" && work.fetch !== null) {
      const loaded = await loadActor(work.fetch, origin, loaders, work.authorState.handle);
      input.author = loaded.author;
      input.authorRevision = work.authorState.revision;
      gone = loaded.gone;
    } else if (work.stage === "stamp" && work.fetch !== null) {
      input.stamp = await loadStamp(work.fetch, origin, loaders.document);
    }
    // A Store refusal inside a loader is no outcome of the quote's: the round stops, nothing charged.
    if (run.state.storeError !== null) {
      throw run.state.storeError;
    }
    if (gone !== undefined && work.fetch !== null) {
      const settled = await run.settle(gone, work.fetch, work.authorState.revision);
      progress.pending ||= settled.jobsPending;
    }
    let result: QuoteVerified;
    try {
      result = await rpc((s) => s.completeQuote(build, { ...input, now: now() }));
    } catch (error) {
      // What the Store could not apply fails this quote alone, charged; maintenance stops the round.
      if (error instanceof StoreUnavailableError) {
        throw error;
      }
      console.error({ event: "kopje.quote.stage.failed", ...errorFields(error) });
      await rpc((s) =>
        s.chargeQuote(build, { statusId, generation, stage: work.stage, fetch: work.fetch, now: now() }),
      );
      return progress.pending;
    }
    progress.pending ||= result.syncWaiting === true;
    if (!result.next) {
      return progress.pending || !result.done || result.due;
    }
  }
  return true;
}

// Each stage has a whole fetch budget of its own, so a heavy or failing quote starves no other.
export async function verifyQuotes(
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
  const origin = `https://${domain}`;
  const claimed = await callStore(() => store().claimQuotes(build, { now: deps.now(), limit: QUOTE_ROUND }));
  if (claimed.ids.length === 0) {
    return claimed.more;
  }
  const config = readConfig(env);
  const federation: FederationDeps = {
    domain,
    build,
    store,
    kek: config.ok ? userKek(config.config) : "",
    now: deps.now,
    keygen: deps.keygen,
    loader: deps.loader,
  };
  const state: FederationState = { resolvedUsername: null, source: null, storeError: null, ticket: null };
  const loadersFor = (signer: string | null) =>
    createRemoteLoaders(federation, state, signer, requestBudget(Date.now()));
  const rpc: Rpc = (call) => callStore(() => call(store()));
  const settle = goneSettler(store, build, deps.now);
  let more = claimed.more;
  for (const [i, id] of claimed.ids.entries()) {
    const left = await verifyQuote(rpc, build, origin, id, loadersFor, deps.now, {
      generation: claimed.generations[i]!,
      state,
      settle,
      progress,
    });
    if (state.storeError !== null) {
      throw state.storeError;
    }
    more ||= left;
  }
  return more;
}
