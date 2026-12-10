import { nodeInfoToJson } from "@fedify/fedify";
import type { Context, Handler } from "hono";
import { routePath } from "hono/route";

import type { NodeInfoUsage } from "../domain/actors";
import type { EmojiTag } from "../domain/custom-emojis";
import type { QuoteAuthorization } from "../domain/quotes";
import type { SnapshotSource } from "../domain/snapshot";
import {
  type CollectionDocumentAddress,
  collectionDocumentAddress,
  collectionDocumentFormat,
} from "../platform/collection-address";
import { readConfig, userKek } from "../platform/config";
import { isRouteUsername, LOCAL_OBJECT_ID_PATTERN } from "../platform/identity-bounds";
import { offDomain } from "../platform/instance-host";
import { railsContentTypeRefused, railsFormat } from "../platform/rails-format";
import { callStore, type StoreResolver, type StoreStub } from "../platform/store-client";
import type { KeyGen } from "../security/key-wrap";
import {
  createKopjeFederation,
  type FederationDeps,
  type FederationPreload,
  type FederationState,
  nodeInfo,
} from "./federation";
import { signatureKeyId } from "./inbox-request";
import type { LoaderDeps } from "./loader";
import { notSetUp } from "./setup-gate";
import { createSnapshotSaver, snapshotKey } from "./snapshot";

const QUOTE_AUTHORIZATION_ROUTE = "/ap/users/:username/quote_authorizations/:authorization_id";

// A local account's collections (FEP-7aa9). A collection's id holds digits only, so the route never takes
// /collections/featured or /collections/tags; it may end in an extension, as Mastodon's `(.:format)`.
const FEATURED_COLLECTIONS_ROUTE = "/ap/users/:username/featured_collections";
const COLLECTION_ROUTE = "/ap/users/:username/collections/:id{[0-9]+(?:\\.[^/]*)?}";
const COLLECTION_ITEM_ROUTE = "/ap/users/:username/collection_items/:id";
const FEATURE_AUTHORIZATION_ROUTE = "/ap/users/:username/feature_authorizations/:id";

// All but the collections are always served (app/gate.ts) and kept as snapshots.
export const FEDERATION_GET_ROUTES = [
  "/.well-known/webfinger",
  "/.well-known/nodeinfo",
  "/nodeinfo/2.0",
  "/nodeinfo/2.1",
  "/actor",
  "/actor/outbox",
  "/ap/users/:username",
  "/ap/users/:username/followers",
  "/ap/users/:username/following",
  "/ap/users/:username/outbox",
  "/ap/users/:username/collections/featured",
  "/ap/users/:username/collections/tags",
  "/ap/o/:uuid",
  QUOTE_AUTHORIZATION_ROUTE,
  FEATURED_COLLECTIONS_ROUTE,
  COLLECTION_ROUTE,
  COLLECTION_ITEM_ROUTE,
  FEATURE_AUTHORIZATION_ROUTE,
  "/emojis/:id",
];

// SETUP-1: these handlers make the request's one Store read, which also decides setup (domain/federation-reads.ts).
export const SELF_GATED_ROUTES: ReadonlySet<string> = new Set([
  "/.well-known/nodeinfo",
  "/nodeinfo/2.0",
  "/nodeinfo/2.1",
  "/actor/outbox",
  QUOTE_AUTHORIZATION_ROUTE,
  FEATURED_COLLECTIONS_ROUTE,
  COLLECTION_ROUTE,
  COLLECTION_ITEM_ROUTE,
  FEATURE_AUTHORIZATION_ROUTE,
  "/emojis/:id",
]);

export type FederationRouteDeps = {
  build: (env: Env) => string;
  now: () => number;
  store: StoreResolver;
  keygen: KeyGen;
  loader: Omit<LoaderDeps, "userAgent">;
};

type FederationEnv = { Bindings: Env; Variables: { domain: string } };

const NODEINFO_20 = "http://nodeinfo.diaspora.software/ns/schema/2.0";
const NODEINFO_21 = "http://nodeinfo.diaspora.software/ns/schema/2.1";

export function federationHandler(deps: FederationRouteDeps): Handler<FederationEnv> {
  const saveSnapshot = createSnapshotSaver(deps.now);
  return async (c) => {
    const url = new URL(c.req.url);
    // Taken before rendering: the Store refuses a save rendered earlier than the one it keeps.
    const renderedAt = deps.now();
    const answer = await respond(c, deps, url);
    if (answer === null) {
      return notSetUp(c);
    }
    const { response, source } = answer;
    const key = snapshotKey(url);
    if (source === null || key === null || response.status !== 200 || response.body === null) {
      return response;
    }
    const body = await response.text();
    const contentType = response.headers.get("content-type") ?? "application/json";
    c.executionCtx.waitUntil(
      saveSnapshot(deps.store(c.env), deps.build(c.env), key, { contentType, body }, source, renderedAt),
    );
    return new Response(body, response);
  };
}

// source: null when the answer is not kept. Only canonical requests are kept, so the rows stay bounded by the actors.
type Answer = { response: Response; source: SnapshotSource | null };

// null: setup has not fixed the domain. A self-gated route decides the host by its own read's domain (WEB-6).
async function respond(c: Context<FederationEnv>, deps: FederationRouteDeps, url: URL): Promise<Answer | null> {
  const read = <F extends (store: StoreStub, build: string) => unknown>(call: F) =>
    callStore(() => Promise.resolve(call(deps.store(c.env), deps.build(c.env))) as Promise<Awaited<ReturnType<F>>>);
  const away = (domain: string): Answer | null => {
    const response = offDomain(c.req.raw, domain);
    return response === null ? null : { response, source: null };
  };
  const route = routePath(c);
  if (SELF_GATED_ROUTES.has(route) && !spelled(route, url)) {
    // Hono matched the decoded path ('/.well-known/%6eodeinfo'); Fedify answers the raw one (404).
    const site = await read((s, b) => s.apSite(b));
    return site.status === "ok" ? (away(site.domain) ?? viaFedify(c, deps, site.domain, url)) : null;
  }
  switch (route) {
    case "/.well-known/nodeinfo": {
      const site = await read((s, b) => s.apSite(b));
      return site.status === "ok"
        ? (away(site.domain) ?? { response: nodeInfoLinks(site.domain), source: { kind: "static" } })
        : null;
    }
    case "/nodeinfo/2.0":
    case "/nodeinfo/2.1": {
      const now = deps.now();
      const info = await read((s, b) => s.apNodeInfo(b, { now }));
      if (info.status !== "ok") {
        return null;
      }
      const off = away(info.domain);
      if (off !== null) {
        return off;
      }
      if (url.pathname === "/nodeinfo/2.0") {
        return {
          response: nodeInfo20(info.usage),
          source: { kind: "nodeinfo", now, rendered: JSON.stringify(info.usage) },
        };
      }
      return viaFedify(c, deps, info.domain, url, { nodeInfo: { now, usage: info.usage } });
    }
    case "/actor/outbox": {
      const site = await read((s, b) => s.apSite(b));
      if (site.status !== "ok") {
        return null;
      }
      const off = away(site.domain);
      if (off !== null) {
        return off;
      }
      // Fedify builds its ids and links from the request URL.
      const cursor = url.searchParams.get("cursor");
      const canonical = new URL(url.pathname, url);
      if (cursor !== null) {
        canonical.searchParams.set("cursor", cursor);
      }
      return viaFedify(c, deps, site.domain, canonical);
    }
    case QUOTE_AUTHORIZATION_ROUTE: {
      const stamp = routed(STAMP, url.pathname)!;
      const input = { username: stamp[1]!, authorizationId: stamp[2]! };
      const answer = await read((s, b) => s.apQuoteAuthorization(b, input));
      return answer.status === "ok"
        ? (away(answer.domain) ?? { response: quoteAuthorization(answer.stamp), source: null })
        : null;
    }
    case FEATURED_COLLECTIONS_ROUTE: {
      const username = routed(FEATURED_COLLECTIONS, url.pathname)![1]!;
      // params[:page] as Rack parses the query: the last of a repeated key.
      const page = url.searchParams.getAll("page").at(-1) ?? null;
      const keyId = signatureKeyId(c.req.raw.headers);
      const answer = await read((s, b) => s.apFeaturedCollections(b, { username, page, keyId }));
      return answer.status === "ok"
        ? (away(answer.domain) ?? { response: collectionDocument(answer.document), source: null })
        : null;
    }
    case COLLECTION_ROUTE: {
      const address = collectionDocumentAddress(url);
      if (address === null) {
        return { response: collectionDocument(null), source: null };
      }
      const input = { username: address.username, id: address.id, keyId: signatureKeyId(c.req.raw.headers) };
      const answer = await read((s, b) => s.apFeaturedCollection(b, input));
      if (answer.status !== "ok") {
        return null;
      }
      const response = collectionAnswer(c, answer.document, address, url);
      return away(answer.domain) ?? { response, source: null };
    }
    case COLLECTION_ITEM_ROUTE: {
      const [, username, id] = routed(ITEM, url.pathname)!;
      const input = { username: username!, id: id!, keyId: signatureKeyId(c.req.raw.headers) };
      const answer = await read((s, b) => s.apFeaturedItem(b, input));
      return answer.status === "ok"
        ? (away(answer.domain) ?? { response: collectionDocument(answer.document), source: null })
        : null;
    }
    case FEATURE_AUTHORIZATION_ROUTE: {
      const [, username, id] = routed(AUTHORIZATION, url.pathname)!;
      const input = { username: username!, id: id!, keyId: signatureKeyId(c.req.raw.headers) };
      const answer = await read((s, b) => s.apFeatureAuthorization(b, input));
      return answer.status === "ok"
        ? (away(answer.domain) ?? { response: collectionDocument(answer.document, NO_STORE), source: null })
        : null;
    }
    case "/emojis/:id": {
      const id = EMOJI.exec(url.pathname)?.[1];
      const answer =
        id === undefined
          ? { ...(await read((s, b) => s.apSite(b))), emoji: null }
          : await read((s, b) => s.apEmoji(b, { id }));
      return answer.status === "ok"
        ? (away(answer.domain) ?? { response: emojiObject(answer.emoji), source: null })
        : null;
    }
    default:
      return LEGACY_OBJECT.test(url.pathname) ? objectOrAlias(c, deps, url) : viaFedify(c, deps, c.get("domain"), url);
  }
}

// Any other spelling Hono matches goes to Fedify.
function spelled(route: string, url: URL): boolean {
  const path = url.pathname;
  switch (route) {
    case QUOTE_AUTHORIZATION_ROUTE:
      return routed(STAMP, path) !== null;
    case FEATURED_COLLECTIONS_ROUTE:
      return routed(FEATURED_COLLECTIONS, path) !== null;
    case COLLECTION_ROUTE:
      return collectionDocumentAddress(url) !== null;
    case COLLECTION_ITEM_ROUTE:
      return routed(ITEM, path) !== null;
    case FEATURE_AUTHORIZATION_ROUTE:
      return routed(AUTHORIZATION, path) !== null;
    case "/emojis/:id":
      return path.startsWith("/emojis/");
    default:
      return path === route;
  }
}

// A path of a local account's document on the raw URL.pathname: its first capture is the username, served only when it
// is a route username (ID-5).
function routed(pattern: RegExp, path: string): RegExpExecArray | null {
  const match = pattern.exec(path);
  return match !== null && isRouteUsername(match[1]!) ? match : null;
}

const STAMP = /^\/ap\/users\/([^/]+)\/quote_authorizations\/([0-9a-f]{32})$/;

// FEP-044f's QuoteAuthorization (Mastodon's QuoteAuthorizationsController). It names only ids of public objects, so
// it is served unsigned to anyone. no-store and never a snapshot: a revoke ends it at once (VIS-28).
function quoteAuthorization(stamp: QuoteAuthorization | null): Response {
  if (stamp === null) {
    return new Response("Not Found", { status: 404, headers: { "cache-control": "no-store" } });
  }
  const body = {
    "@context": [
      "https://www.w3.org/ns/activitystreams",
      {
        gts: "https://gotosocial.org/ns#",
        QuoteAuthorization: "https://w3id.org/fep/044f#QuoteAuthorization",
        interactingObject: { "@id": "gts:interactingObject", "@type": "@id" },
        interactionTarget: { "@id": "gts:interactionTarget", "@type": "@id" },
      },
    ],
    id: stamp.id,
    type: "QuoteAuthorization",
    attributedTo: stamp.attributedTo,
    interactingObject: stamp.interactingObject,
    interactionTarget: stamp.interactionTarget,
  };
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/activity+json", "cache-control": "no-store" },
  });
}

// VIS-33: a fetcher the owner blocks is refused, so none is kept as a snapshot. An authorization is never cached: a
// revocation ends it at once.
function collectionDocument(document: string | null, headers: Record<string, string> = {}): Response {
  if (document === null) {
    return new Response("Not Found", { status: 404, headers });
  }
  return new Response(document, {
    headers: { "content-type": "application/activity+json", ...headers },
  });
}

// CollectionsController#show as Mastodon answers it, in Rails' order of refusals (platform/collection-address.ts
// collectionDocumentFormat, rails-format.ts).
function collectionAnswer(
  c: Context<FederationEnv>,
  document: string | null,
  address: CollectionDocumentAddress,
  url: URL,
): Response {
  const param = collectionDocumentFormat(address, url);
  if (param.refused === "request") {
    return new Response("Bad Request", { status: 400 });
  }
  if (railsContentTypeRefused(c.req.header("content-type"))) {
    return new Response("Not Acceptable", { status: 406 });
  }
  if (param.refused === "controller") {
    return new Response("Bad Request", { status: 400 });
  }
  const negotiated = railsFormat({
    accept: c.req.header("accept"),
    requestedWith: c.req.header("x-requested-with"),
    contentType: c.req.header("content-type"),
    format: param.format,
  });
  if (negotiated === "invalid" || (document !== null && negotiated === "none")) {
    return new Response("Not Acceptable", { status: 406 });
  }
  if (document !== null && negotiated === "html") {
    return new Response(null, { status: 302, headers: { location: `/collections/${address.id}` } });
  }
  return collectionDocument(document);
}

const NO_STORE = { "cache-control": "no-store" };

const FEATURED_COLLECTIONS = /^\/ap\/users\/([^/]+)\/featured_collections$/;
const ITEM = /^\/ap\/users\/([^/]+)\/collection_items\/(\d{18})$/;
const AUTHORIZATION = /^\/ap\/users\/([^/]+)\/feature_authorizations\/(\d{18})$/;

const EMOJI = /^\/emojis\/(\d{18})$/;

// Mastodon's EmojisController#show (emojis_controller.rb:8-17): any local emoji, disabled ones included, unsigned to
// anyone, cached for three minutes as Mastodon's (expires_in 3.minutes, public: true), never a snapshot.
function emojiObject(emoji: EmojiTag | null): Response {
  if (emoji === null) {
    return new Response("Not Found", { status: 404 });
  }
  const body = { "@context": ["https://www.w3.org/ns/activitystreams", EMOJI_CONTEXT], ...emoji };
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/activity+json", "cache-control": "public, max-age=180" },
  });
}

const EMOJI_CONTEXT = { toot: "http://joinmastodon.org/ns#", Emoji: "toot:Emoji" };

const LEGACY_OBJECT = new RegExp(`^/ap/o/${LOCAL_OBJECT_ID_PATTERN}$`);

// A remote proxy alias moves to the original for any client; an image is a document for ActivityPub clients only.
// Neither is kept as a snapshot.
async function objectOrAlias(c: Context<FederationEnv>, deps: FederationRouteDeps, url: URL): Promise<Answer> {
  const answer = await viaFedify(c, deps, c.get("domain"), url);
  if (answer.response.status !== 404 && answer.response.status !== 406) {
    return answer;
  }
  const uuid = url.pathname.slice("/ap/o/".length);
  const origin = `https://${c.get("domain")}`;
  const alias = await callStore(() => deps.store(c.env).legacyObject(deps.build(c.env), { uuid, origin }));
  if (alias.location !== null) {
    return { response: new Response(null, { status: 301, headers: { location: alias.location } }), source: null };
  }
  if (alias.image !== null && answer.response.status === 404) {
    const response = new Response(alias.image, { headers: { "content-type": "application/activity+json" } });
    return { response, source: null };
  }
  return answer;
}

async function viaFedify(
  c: Context<FederationEnv>,
  deps: FederationRouteDeps,
  domain: string,
  url: URL,
  preload?: FederationPreload,
): Promise<Answer> {
  const config = readConfig(c.env);
  const { response, state } = await fetchFederation(
    {
      domain,
      build: deps.build(c.env),
      store: () => deps.store(c.env),
      kek: config.ok ? userKek(config.config) : "",
      now: deps.now,
      keygen: deps.keygen,
      loader: deps.loader,
    },
    c.req.raw,
    url,
    preload,
  );
  if (state.storeError !== null) {
    throw state.storeError;
  }
  // Fedify decodes the path and parses the resource its own way, so the raw request must spell the canonical form
  // exactly, or '/ap/users/Ali%63e' and a trailing-slash variant would each add a row for the same actor.
  const canonical =
    url.pathname === "/.well-known/webfinger"
      ? canonicalWebFinger(url, domain, state.resolvedUsername)
      : url.pathname.startsWith("/ap/users/")
        ? state.resolvedUsername !== null && url.pathname === `/ap/users/${state.resolvedUsername}`
        : true;
  return { response, source: canonical ? state.source : null };
}

// Shared with the cutover's maintenance worker, so both render actor documents and WebFinger the same way.
export async function fetchFederation(
  deps: FederationDeps,
  raw: Request,
  url: URL,
  preload?: FederationPreload,
): Promise<{ response: Response; state: FederationState }> {
  const state: FederationState = { resolvedUsername: null, source: null, storeError: null, ticket: null };
  const federation = createKopjeFederation(deps, state, preload);
  // Fedify builds collection page links from the request URL.
  const request = new Request(new URL(`${url.pathname}${url.search}`, `https://${deps.domain}`), raw);
  const response = await federation.fetch(request, {
    contextData: state,
    onNotFound: () => new Response("Not Found", { status: 404 }),
    onNotAcceptable: () => new Response("Not Acceptable", { status: 406 }),
    onUnauthorized: () => new Response("Forbidden", { status: 403 }),
  });
  return {
    response:
      routed(FEATURED, url.pathname) !== null && response.status === 200 ? await featuredUris(response) : response,
    state,
  };
}

const FEATURED = new RegExp(`^/ap/users/([^/]+)/collections/featured$`);

// @fedify/vocab 2.4.6 writes a pin's uri as {"@context": {"id": "@id"}, "id": uri} when another item carries its own
// @context, and Mastodon's FetchFeaturedCollectionService reads a pin only from a string or a Note
// (fetch_featured_collection_service.rb process_note_items), so each pin is served as the bare string.
async function featuredUris(response: Response): Promise<Response> {
  if (response.body === null) {
    return response;
  }
  const text = await response.text();
  const json = JSON.parse(text) as Record<string, unknown>;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  if (!Array.isArray(json.orderedItems)) {
    return new Response(text, { status: response.status, headers });
  }
  const items = json.orderedItems.map((item: unknown) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return item;
    }
    const { "@context": context, id, ...rest } = item as Record<string, unknown>;
    return typeof id === "string" &&
      Object.keys(rest).length === 0 &&
      JSON.stringify(context) === JSON.stringify({ id: "@id" })
      ? id
      : item;
  });
  return new Response(JSON.stringify({ ...json, orderedItems: items }), { status: response.status, headers });
}

function canonicalWebFinger(url: URL, domain: string, username: string | null): boolean {
  const resources = url.searchParams.getAll("resource");
  const resource = resources.length === 1 ? resources[0] : undefined;
  return (
    username !== null &&
    (resource === `acct:${username}@${domain}` || resource === `https://${domain}/ap/users/${username}`)
  );
}

function nodeInfoLinks(domain: string): Response {
  return Response.json({
    links: [
      { rel: NODEINFO_20, href: `https://${domain}/nodeinfo/2.0` },
      { rel: NODEINFO_21, href: `https://${domain}/nodeinfo/2.1` },
    ],
  });
}

// NodeInfo 2.0 is 2.1 without software.repository and software.homepage.
function nodeInfo20(usage: NodeInfoUsage): Response {
  const info = nodeInfo(usage);
  const json = nodeInfoToJson({ ...info, software: { name: info.software.name, version: info.software.version } });
  return new Response(JSON.stringify({ ...(json as object), $schema: `${NODEINFO_20}#`, version: "2.0" }), {
    headers: { "content-type": `application/json; profile="${NODEINFO_20}#"` },
  });
}
