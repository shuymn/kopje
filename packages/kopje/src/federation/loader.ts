import dns from "node:dns/promises";
import { isIP } from "node:net";

import {
  type DocumentLoader,
  FetchError,
  getRemoteDocument,
  isValidPublicIPv4Address,
  isValidPublicIPv6Address,
  preloadedContexts,
  type RemoteDocument,
  validatePublicUrl,
} from "@fedify/fedify";

import { MENTION_ADDRESSES_PER_POST } from "../domain/mention-addresses";
import { readBoundedBody } from "../platform/body";
import { hostDomain } from "../platform/domain-name";
import { errorMessage } from "../platform/error-message";
import { type HtmlBody, readHtmlBody } from "../platform/html-body";
import { publicShapeRefusal } from "../platform/http-url";
import { jsonTextMalformed } from "../platform/json-bounds";
import { isActivityPubMediaType, type MediaType, parseMediaType } from "../platform/media-type";

// The document loader every remote fetch goes through (NET-1, ID-2, ID-8, R38, RES-6). Fedify's default allows http,
// 16 MiB bodies and 10 s per call, so it is replaced. A document is taken only as application/activity+json or
// ActivityStreams-profiled application/ld+json (GHSA-jhrq-qvrm-qr36); the context loader alone takes plain JSON-LD or
// JSON, since contexts are served that way and never trusted as objects. The RFC 9421 retry resends the hop answered
// 400 or 401, where Mastodon resends from the first URL (docs/mastodon-deviations.md, "Outbound HTTP signatures").
export const DOCUMENT_BODY_LIMIT = 1024 * 1024;
export const DOCUMENT_TIMEOUT_MS = 5000;
export const MAX_REDIRECTS = 5;

type Kind = {
  accept: string;
  accepts: (media: MediaType) => boolean;
  refusal: string;
  objectRoot: boolean;
  // RES-2: a JSON-LD context's non-UTF-8 bytes do not parse, as Mastodon's JSON-LD loader refuses them; elsewhere each
  // reads as U+FFFD (docs/mastodon-deviations.md, "Reading inbound activities").
  strictUtf8: boolean;
};

const DOCUMENT: Kind = {
  accept: 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
  accepts: isActivityPubMediaType,
  refusal: "Not an ActivityPub document",
  objectRoot: true,
  strictUtf8: false,
};

// Mastodon's FetchResourceService::ACCEPT_HEADER (v4.7.5).
export const RESOLVE_ACCEPT =
  'application/ld+json; profile="https://www.w3.org/ns/activitystreams", application/activity+json, text/html;q=0.1';
const RESOLVE: Kind = { ...DOCUMENT, accept: RESOLVE_ACCEPT };

const CONTEXT_TYPES = new Set(["application/ld+json", "application/json", "application/activity+json"]);
const CONTEXT: Kind = {
  accept: "application/ld+json, application/json",
  accepts: (media) => CONTEXT_TYPES.has(media.essence),
  refusal: "Not a JSON-LD context",
  objectRoot: false,
  strictUtf8: true,
};

// RFC 7033. Never trusted as an ActivityPub object: only the actor link is read, and that actor is then fetched.
const WEBFINGER_TYPES = new Set(["application/jrd+json", "application/json"]);
const WEBFINGER: Kind = {
  accept: "application/jrd+json, application/json",
  accepts: (media) => WEBFINGER_TYPES.has(media.essence),
  refusal: "Not a WebFinger document",
  objectRoot: true,
  strictUtf8: false,
};

// Fetching it again would not help.
export class RefusedFetchError extends FetchError {}

// Refused only by a caller's tighter caps: what it holds is unknown.
export class CappedFetchError extends RefusedFetchError {}

// ID-8, ID-2.
export class UnusableDocumentError extends RefusedFetchError {}

export class TransientFetchError extends FetchError {}

// Not a verdict on the document: the same request may fit another time, so it is transient.
export class BudgetExceededError extends TransientFetchError {}

// An error that is not a FetchError (a Store refusal inside a signer) is treated as transient.
export function isTransientLoadError(error: unknown): boolean {
  if (error instanceof RefusedFetchError) {
    return false;
  }
  if (error instanceof FetchError) {
    const status = error.response?.status;
    return status === undefined
      ? error instanceof TransientFetchError
      : status === 408 || status === 429 || status >= 500;
  }
  return true;
}

// JSON-LD reports a failed context fetch as its own error, with the loader's error as its cause.
export function loadFailureOf(error: unknown, depth = 0): FetchError | undefined {
  if (error instanceof FetchError || depth > 8 || typeof error !== "object" || error === null) {
    return error instanceof FetchError ? error : undefined;
  }
  const { cause, details } = error as { cause?: unknown; details?: { cause?: unknown } };
  return loadFailureOf(cause, depth + 1) ?? loadFailureOf(details?.cause, depth + 1);
}

// RES-6. Cache hits and preloaded contexts cost nothing.
export type FetchBudget = { fetches: number; bytes: number; deadline: number };

export const REQUEST_MAX_FETCHES = 8;
export const REQUEST_MAX_BYTES = 2 * 1024 * 1024;
export const REQUEST_DEADLINE_MS = 15_000;

export function requestBudget(now: number): FetchBudget {
  return { fetches: REQUEST_MAX_FETCHES, bytes: REQUEST_MAX_BYTES, deadline: now + REQUEST_DEADLINE_MS };
}

// A mention address's plain path: its WebFinger, the actor, and a split-domain account's two confirming WebFingers.
const ADDRESS_MAX_FETCHES = 4;

export function mentionBudget(now: number): FetchBudget {
  return {
    fetches: MENTION_ADDRESSES_PER_POST * ADDRESS_MAX_FETCHES,
    bytes: REQUEST_MAX_BYTES,
    deadline: now + REQUEST_DEADLINE_MS,
  };
}

export type LoaderDeps = {
  fetch: typeof fetch;
  checkHost?: (url: URL) => Promise<void>;
  userAgent: string;
  timeoutMs?: number;
  budget?: FetchBudget;
  // Advisory: the Store's writes decide what is stored.
  refusesHost?: (host: string) => Promise<boolean>;
  // Run as part of reading the answer, so that its error carries the answer's status (answeredStatus).
  checkDocument?: (remote: RemoteDocument) => RemoteDocument;
} & DocumentCaps;

export type DocumentCaps = { documentBytes?: number; maxRedirects?: number };

export type RequestSigner = (request: Request) => Promise<Request>;

export type Signing = { sign: RequestSigner; retry?: RequestSigner | undefined };

// Mastodon 4.7's Request#perform (request.rb).
export const RETRY_STATUSES: ReadonlySet<number> = new Set([400, 401]);

export const dnsCheckHost = (url: URL): Promise<void> => validatePublicUrl(url.href);

export type HostResolution =
  | { kind: "public" }
  | { kind: "private" }
  | { kind: "none" }
  | { kind: "error"; code: string | null };

// NET-3: the lookup Fedify's validatePublicUrl makes, keeping its result: Fedify 2.4.5 throws the same UrlError for an
// empty answer, a CNAME-only one and a failed lookup, so nothing tells a confirmed no-address from a resolver failure.
// Non-IP entries are ignored, as Fedify ignores workerd's CNAME rows (cloudflare/workerd#6886); only `public` lets the
// POST go.
export async function resolveDeliveryHost(url: URL): Promise<HostResolution> {
  const literal = url.hostname.startsWith("[") && url.hostname.endsWith("]");
  const hostname = literal ? url.hostname.slice(1, -1) : url.hostname;
  if ((url.protocol !== "https:" && url.protocol !== "http:") || hostname === "localhost") {
    return { kind: "private" };
  }
  const family = isIP(hostname);
  if (family !== 0) {
    return publicAddress(hostname, family) ? { kind: "public" } : { kind: "private" };
  }
  let addresses: readonly { address: string }[];
  try {
    addresses = await dns.lookup(hostname, { all: true });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return { kind: "error", code: typeof code === "string" ? code : null };
  }
  let found = 0;
  for (const { address } of addresses) {
    const kind = isIP(address);
    if (kind === 0) {
      continue;
    }
    found++;
    if (!publicAddress(address, kind)) {
      return { kind: "private" };
    }
  }
  return found === 0 ? { kind: "none" } : { kind: "public" };
}

function publicAddress(address: string, family: number): boolean {
  return family === 4 ? isValidPublicIPv4Address(address) : isValidPublicIPv6Address(address);
}

export function createSafeLoader(deps: LoaderDeps, signing?: Signing): DocumentLoader {
  return createLoader(deps, DOCUMENT, signing);
}

// ID-8: JSON-LD reads a string root as the URL of the real document and fetches it with the context loader, which
// takes plain JSON, so an uploaded file could become an object or a key. Applied again around caches, whose hits do
// not pass through the loader.
export function requireObjectRoot(loader: DocumentLoader): DocumentLoader {
  return async (url, options) => assertObjectRoot(await loader(url, options));
}

function assertObjectRoot(remote: RemoteDocument): RemoteDocument {
  const { document } = remote;
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    throw new UnusableDocumentError(remote.documentUrl, "Document root is not a JSON object");
  }
  return remote;
}

export function createContextLoader(deps: LoaderDeps): DocumentLoader {
  return createLoader(deps, CONTEXT);
}

export function createWebFingerLoader(deps: LoaderDeps): DocumentLoader {
  return createLoader(deps, WEBFINGER);
}

function createLoader(deps: LoaderDeps, kind: Kind, signing?: Signing): DocumentLoader {
  return async (url, options) => {
    // A signal aborted before the call never fires 'abort' again.
    options?.signal?.throwIfAborted();
    if (url in preloadedContexts) {
      return { contextUrl: null, document: preloadedContexts[url], documentUrl: url };
    }
    const target = new URL(url);
    const cap = deps.documentBytes ?? DOCUMENT_BODY_LIMIT;
    return withinDeadline(deps, target, options?.signal, (signal) =>
      load(deps, kind, signing, target, signal, async (response, final) =>
        checked(deps, await readDocument(response, kind, final, target, deps.budget, cap)),
      ),
    );
  };
}

function checked(deps: LoaderDeps, remote: RemoteDocument): RemoteDocument {
  return deps.checkDocument === undefined ? remote : deps.checkDocument(remote);
}

// Null for a request that got no answer. Search resolution reads it as Mastodon's FetchResourceService#response_code.
const answered = new WeakMap<object, number>();

export function answeredStatus(error: unknown): number | null {
  return typeof error === "object" && error !== null ? (answered.get(error) ?? null) : null;
}

async function withinDeadline<T>(
  deps: LoaderDeps,
  target: URL,
  outer: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeoutMs = deps.timeoutMs ?? DOCUMENT_TIMEOUT_MS;
  const left = deps.budget === undefined ? timeoutMs : deps.budget.deadline - Date.now();
  if (left <= 0) {
    throw new BudgetExceededError(target, "Request fetch deadline exhausted");
  }
  const limit = Math.min(timeoutMs, left);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new TransientFetchError(target, `Timed out after ${limit} ms`)),
    limit,
  );
  const onAbort = () => controller.abort(outer?.reason);
  outer?.addEventListener("abort", onAbort, { once: true });
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason as Error), { once: true });
  });
  const running = run(controller.signal);
  running.catch(() => {});
  try {
    // The race makes the deadline hold even if a fetch or a body read ignores the signal.
    return await Promise.race([running, aborted]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onAbort);
  }
}

async function load<T>(
  deps: LoaderDeps,
  kind: Kind,
  signing: Signing | undefined,
  target: URL,
  signal: AbortSignal,
  read: (response: Response, final: URL) => Promise<T>,
  follow = true,
): Promise<T> {
  let current = target;
  for (let redirects = 0; ; redirects++) {
    let response = await send(deps, kind, current, signing?.sign, signal);
    if (signing?.retry !== undefined && RETRY_STATUSES.has(response.status)) {
      await response.body?.cancel();
      response = await send(deps, kind, current, signing.retry, signal);
    }
    if (follow && response.status >= 300 && response.status < 400 && response.headers.has("location")) {
      await response.body?.cancel();
      const next = new URL(response.headers.get("location") ?? "", current);
      if (next.origin !== target.origin) {
        throw new RefusedFetchError(current, `Refused cross-origin redirect to ${next.origin}`);
      }
      const maxRedirects = deps.maxRedirects ?? MAX_REDIRECTS;
      if (redirects >= maxRedirects) {
        throw maxRedirects < MAX_REDIRECTS
          ? new CappedFetchError(current, `Redirects past the caller's cap (${redirects + 1})`)
          : new RefusedFetchError(current, `Too many redirects (${redirects + 1})`);
      }
      current = next;
      continue;
    }
    try {
      return await read(response, response.url === "" ? current : new URL(response.url));
    } catch (error) {
      if (!signal.aborted && typeof error === "object" && error !== null) {
        answered.set(error, response.status);
      }
      throw error;
    }
  }
}

export type ResolveAnswer = { kind: "document"; remote: RemoteDocument } | OtherAnswer;

export type OtherAnswer = {
  kind: "other";
  link: string | null;
  page: (() => Promise<HtmlBody>) | null;
  discard: () => void;
};

// As Mastodon's FetchResourceService requests (v4.7.5): a terminal request, an alternate's, follows no redirect and
// takes only a 200 answer (`follow: false` and `response.code != 200`).
export function createResolveLoader(
  deps: LoaderDeps,
  signing?: Signing,
): (url: string, terminal: boolean) => Promise<ResolveAnswer> {
  const cap = deps.documentBytes ?? DOCUMENT_BODY_LIMIT;
  return (url, terminal) => {
    const target = new URL(url);
    const read = async (response: Response, final: URL): Promise<ResolveAnswer> => {
      if (terminal && response.status !== 200) {
        await response.body?.cancel();
        throw statusError(response, final);
      }
      if (final.origin === target.origin && response.status === 200) {
        const media = parseMediaType(response.headers.get("content-type") ?? "");
        if (media === null || !isActivityPubMediaType(media)) {
          return otherAnswer(response, media, final, deps);
        }
      }
      return {
        kind: "document",
        remote: checked(deps, await readDocument(response, RESOLVE, final, target, deps.budget, cap)),
      };
    };
    return withinDeadline(deps, target, undefined, (signal) =>
      load(deps, RESOLVE, signing, target, signal, read, !terminal),
    );
  };
}

function otherAnswer(response: Response, media: MediaType | null, final: URL, deps: LoaderDeps): OtherAnswer {
  return {
    kind: "other",
    link: response.headers.get("link"),
    page: media?.essence === "text/html" ? () => readPage(response, media, final, deps) : null,
    discard: () => {
      response.body?.cancel().catch(() => {});
    },
  };
}

// As Mastodon's body_with_limit reads it; decoded as the web-page sink does (platform/html-body.ts readHtmlBody).
async function readPage(response: Response, media: MediaType, final: URL, deps: LoaderDeps): Promise<HtmlBody> {
  const limit = Math.min(DOCUMENT_BODY_LIMIT, deps.budget?.bytes ?? DOCUMENT_BODY_LIMIT);
  const tooLarge = () =>
    limit < DOCUMENT_BODY_LIMIT
      ? new BudgetExceededError(final, `Request byte budget exhausted (${limit} bytes left)`)
      : new RefusedFetchError(final, `Document exceeds ${limit} bytes`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const html = await withinDeadline(deps, final, undefined, (signal) => {
    const stopped = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
    });
    stopped.catch(() => {});
    return readHtmlBody(response, media, limit, (read) => Promise.race([read, stopped]));
  });
  if (html === "encoding") {
    await response.body?.cancel();
    throw new RefusedFetchError(
      final,
      `Undecoded content encoding: ${response.headers.get("content-encoding") ?? "none"}`,
    );
  }
  if (html.limitReached) {
    throw tooLarge();
  }
  if (deps.budget !== undefined) {
    deps.budget.bytes -= html.bytes.byteLength;
  }
  return html;
}

function statusError(response: Response, final: URL): FetchError {
  return new FetchError(
    final,
    `HTTP ${response.status}: ${final.href}`,
    new Response(null, { status: response.status, headers: response.headers }),
  );
}

// A prepared verdict serves only a request with none before it, so a block that commits while a response is awaited
// stops the next request.
async function send(
  deps: LoaderDeps,
  kind: Kind,
  current: URL,
  sign: RequestSigner | undefined,
  signal: AbortSignal,
): Promise<Response> {
  assertPublicShape(current);
  if (deps.refusesHost !== undefined && (await deps.refusesHost(hostDomain(current.href)))) {
    throw new RefusedFetchError(current, `Refused host ${current.hostname}: blocked by the instance`);
  }
  await assertFetchable(current, deps.checkHost ?? dnsCheckHost);
  if (deps.budget !== undefined) {
    if (deps.budget.fetches <= 0) {
      throw new BudgetExceededError(current, "Request fetch budget exhausted");
    }
    deps.budget.fetches--;
  }
  const unsigned = new Request(current, {
    headers: { accept: kind.accept, "user-agent": deps.userAgent },
    redirect: "manual",
    signal,
  });
  const request = sign === undefined ? unsigned : await sign(unsigned);
  try {
    return await deps.fetch(request);
  } catch {
    throw signal.aborted ? (signal.reason as Error) : new TransientFetchError(current, "Network error");
  }
}

async function readDocument(
  response: Response,
  kind: Kind,
  final: URL,
  target: URL,
  budget: FetchBudget | undefined,
  cap: number,
): Promise<RemoteDocument> {
  if (final.origin !== target.origin) {
    await response.body?.cancel();
    throw new RefusedFetchError(final, `Refused document redirected to ${final.origin}`);
  }
  // Only a 200, as Mastodon 4.7.5 takes each (fetch_resource_service.rb:47, json_ld_helper.rb:284 and :396,
  // webfinger.rb:72 and :89). Fedify treats 404 and 410 differently from transient failures, so the status is kept.
  if (response.status !== 200) {
    await response.body?.cancel();
    throw statusError(response, final);
  }
  const media = parseMediaType(response.headers.get("content-type") ?? "");
  if (media === null || !kind.accepts(media)) {
    await response.body?.cancel();
    throw new RefusedFetchError(final, `${kind.refusal}: ${response.headers.get("content-type") ?? "none"}`);
  }
  const limit = Math.min(cap, budget?.bytes ?? cap);
  const body = await readBoundedBody(response, limit);
  if (body === "too-large") {
    throw limit < cap
      ? new BudgetExceededError(final, `Request byte budget exhausted (${limit} bytes left)`)
      : cap < DOCUMENT_BODY_LIMIT
        ? new CappedFetchError(final, `Document exceeds the caller's cap of ${cap} bytes`)
        : new RefusedFetchError(final, `Document exceeds ${limit} bytes`);
  }
  if (budget !== undefined) {
    budget.bytes -= body.byteLength;
  }
  // Fedify's alternate-document links are not followed: only JSON types reach this point. Fedify compares the
  // Content-Type case-sensitively, so it is given the parsed essence.
  const headers = new Headers(response.headers);
  headers.set("content-type", media.essence);
  let remote: RemoteDocument;
  try {
    remote = await getRemoteDocument(final.href, new Response(body, { headers }), () =>
      Promise.reject(new RefusedFetchError(final, "Refused alternate document link")),
    );
  } catch (error) {
    throw error instanceof FetchError ? error : new UnusableDocumentError(final, "Document is not valid JSON");
  }
  // RES-2: an unpaired surrogate in a string token makes the body unparsable (docs/mastodon-deviations.md).
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: kind.strictUtf8, ignoreBOM: false }).decode(body);
  } catch {
    throw new UnusableDocumentError(final, "Document is not valid JSON");
  }
  if (jsonTextMalformed(text)) {
    throw new UnusableDocumentError(final, "Document is not valid JSON");
  }
  // A cheap pre-filter: it sees the literal id and @id, not a JSON-LD alias of @id. Code that parses fetched documents
  // itself must compare the parsed object's id with the documentUrl, as Fedify's consumers do.
  const id = documentId(remote.document);
  if (id !== undefined && originOf(id) !== final.origin) {
    throw new UnusableDocumentError(final, `Document id ${id} is not on ${final.origin}`);
  }
  const loaded = { ...remote, documentUrl: final.href };
  return kind.objectRoot ? assertObjectRoot(loaded) : loaded;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function documentId(document: unknown): string | undefined {
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return undefined;
  }
  const record = document as Record<string, unknown>;
  const id = record.id ?? record["@id"];
  return typeof id === "string" ? id : undefined;
}

async function assertFetchable(url: URL, checkHost: (url: URL) => Promise<void>): Promise<void> {
  assertPublicShape(url);
  try {
    await checkHost(url);
  } catch (error) {
    throw new RefusedFetchError(url, `Refused host ${url.hostname}: ${errorMessage(error)}`);
  }
}

// NET-1's rules that need no lookup, shared by every outbound sink (NET-3).
export function assertPublicShape(url: URL): void {
  const refusal = publicShapeRefusal(url);
  if (refusal !== null) {
    throw new RefusedFetchError(url, refusal);
  }
}
