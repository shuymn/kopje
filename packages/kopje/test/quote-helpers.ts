import { type DocumentLoader, preloadedContexts } from "@fedify/fedify";
import { vi } from "vitest";

import type { deliveryRound } from "../src/jobs/deliver";
import type { StoreStub } from "../src/platform/store-client";
import { BUILD, deferred } from "./helpers";
import type { RemoteWeb, TestActor } from "./inbox-helpers";
import { AS, mastodonNote, nextId, type Note, type Setup } from "./inbox-status-helpers";

// Independent of the signer under test (federation/ld-sign.ts has its own), so a verification never shares its code.
export const contexts: DocumentLoader = (url) => {
  const document = preloadedContexts[url];
  return document === undefined
    ? Promise.reject(new Error(`no context ${url}`))
    : Promise.resolve({ document, documentUrl: url, contextUrl: null });
};

// A Note quoting `target` as Mastodon 4.5 writes it (quote, _misskey_quote, quoteUri, quoteAuthorization).
export function quoting(
  actor: TestActor,
  target: string,
  stamp: string | null,
  extra: Record<string, unknown> = {},
): Note {
  return mastodonNote(actor, {
    quote: target,
    _misskey_quote: target,
    quoteUri: target,
    ...(stamp === null ? {} : { quoteAuthorization: stamp }),
    ...extra,
  });
}

export function quotedPair(t: Setup, author: TestActor, quoted: TestActor, stampTarget?: string) {
  const target = mastodonNote(quoted);
  t.web.serve(target.id, { "@context": AS, ...target });
  const stamp = `${quoted.uri}/quote_authorizations/${nextId()}`;
  const quote = quoting(author, target.id, stamp);
  serveStamp(t.web, stamp, quoted, quote.id, stampTarget ?? target.id);
  return { target, stamp, quote };
}

// The context of a stamp as Mastodon's QuoteAuthorizationSerializer writes it.
export const QUOTE_CONTEXT = [
  AS,
  {
    QuoteAuthorization: "https://w3id.org/fep/044f#QuoteAuthorization",
    gts: "https://gotosocial.org/ns#",
    interactingObject: { "@id": "gts:interactingObject", "@type": "@id" },
    interactionTarget: { "@id": "gts:interactionTarget", "@type": "@id" },
  },
];

export function serveFeatured(web: RemoteWeb, actor: TestActor, items: string[]): void {
  web.serve(`${actor.uri}/collections/featured`, {
    "@context": AS,
    id: `${actor.uri}/collections/featured`,
    type: "OrderedCollection",
    orderedItems: items,
  });
}

// A stamp as Mastodon's QuoteAuthorizationSerializer renders it, served on the web.
export function serveStamp(
  web: RemoteWeb,
  uri: string,
  quoted: TestActor,
  quoting: string,
  target: string,
  extra = {},
): void {
  web.serve(uri, {
    "@context": QUOTE_CONTEXT,
    type: "QuoteAuthorization",
    id: uri,
    attributedTo: quoted.uri,
    interactingObject: quoting,
    interactionTarget: target,
    ...extra,
  });
}

const FEP_QUOTE_REQUEST = "https://w3id.org/fep/044f#QuoteRequest";

export function quoteRequest(actor: TestActor, object: string, instrument: string) {
  return {
    "@context": [AS, { QuoteRequest: FEP_QUOTE_REQUEST }],
    id: `${actor.uri}/quote_requests/${nextId()}`,
    type: "QuoteRequest",
    actor: actor.uri,
    object,
    instrument,
  };
}

export function quoteAccept(
  actor: TestActor,
  quoting: string,
  result: string | null,
  extra: Record<string, unknown> = {},
) {
  return {
    "@context": [AS, { QuoteRequest: FEP_QUOTE_REQUEST }],
    id: `${actor.uri}#accepts/quote_requests/${nextId()}`,
    type: "Accept",
    actor: actor.uri,
    object: `${quoting}#quote-request`,
    ...(result === null ? {} : { result }),
    ...extra,
  };
}

export function quoteReject(actor: TestActor, quoting: string, extra: Record<string, unknown> = {}) {
  return {
    "@context": [AS, { QuoteRequest: FEP_QUOTE_REQUEST }],
    id: `${actor.uri}#rejects/quote_requests/${nextId()}`,
    type: "Reject",
    actor: actor.uri,
    object: `${quoting}#quote-request`,
    ...extra,
  };
}

export function gatedHost() {
  const reached = deferred();
  const release = deferred();
  const resolveHost = async () => {
    reached.resolve();
    await release.promise;
    return { kind: "public" } as const;
  };
  return { resolveHost, reached: reached.promise, release: release.resolve };
}

export function recordingFetch() {
  const sent: string[] = [];
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(new Request(input, init).url);
    return Promise.resolve(new Response(null, { status: 202 }));
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, sent };
}

export type RoundDeps = Parameters<typeof deliveryRound>[1];

export function deliveryDeps(
  store: () => StoreStub,
  fetch: typeof globalThis.fetch,
  now: () => number,
  prefix = "lease",
): RoundDeps {
  let n = 0;
  return {
    build: () => BUILD,
    store,
    now,
    fetch,
    resolveHost: () => Promise.resolve({ kind: "public" } as const),
    leaseToken: () => `${prefix}-${++n}`,
  };
}
