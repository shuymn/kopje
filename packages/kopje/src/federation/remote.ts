import { type DocumentLoader, exportSpki } from "@fedify/fedify/runtime";
import {
  type Actor,
  Application,
  type CryptographicKey,
  Object as ActivityObject,
  isActor,
  Note,
  PropertyValue,
  Question,
  Service,
} from "@fedify/vocab";

import { cardCrawl, linkCheck } from "../core/links";
import type { CachedRemote, RemoteAccount, RemoteObject, StoredAccount } from "../core/model";
import { quoteCheck } from "../core/quotes";
import { isDistributable } from "../core/visibility";
import { coreStore } from "../db/core-store";
import { httpUrl, publicHostname, sameOrigin } from "../platform/http-url";
import { logWarn } from "../platform/log";
import { readBoundedBytes, safeFetch } from "../platform/safe-fetch";
import { cutCodeUnits, sanitizeRemoteBio } from "../security/html";
import { queueCrawls } from "./crawl";
import { acceptsActivityPub } from "./documents";
import { instanceLoader } from "./loader";
import { remoteNoteOf } from "./notes";
import { flagOf, hrefOf, linkOf, type Options, optionsOf, tagsOf, textOf } from "./vocab";

// Remote actors and notes as CoreStore caches them: fetched with the instance actor's signature, read through
// @fedify/vocab, and sanitized before they are stored.

const USERNAME = /^[\w.-]{1,128}$/;
const HANDLE = /^@?([^@\s/]+)@([^@\s/]+)$/;
const MAX_DISPLAY_NAME = 256;
const MAX_FIELDS = 4;
const MAX_FIELD_NAME = 255;
const MAX_WEBFINGER_BYTES = 64 * 1024;
const MAX_ALIASES = 20;

// The actor's key, which is its own only when it lives on the actor's origin. When `preferredKeyId` is given, picks
// that key among a multi-key actor's listed keys.
async function signingKeyOf(
  actor: Actor,
  options: Options,
  preferredKeyId?: string,
): Promise<{ id: string; pem: string } | null> {
  const actorHref = hrefOf(actor.id);
  for await (const key of actor.getPublicKeys(options)) {
    const id = key.id?.href ?? null;
    const publicKey = key.publicKey ?? null;
    if (id === null || publicKey === null || !sameOrigin(id, actorHref)) {
      continue;
    }
    if (preferredKeyId === undefined || id === preferredKeyId) {
      return { id, pem: await exportSpki(publicKey) };
    }
  }
  return null;
}

async function profileFields(actor: Actor, options: Options): Promise<string> {
  const fields: { name: string; value: string; verified_at: null }[] = [];
  for await (const attachment of actor.getAttachments(options)) {
    if (attachment instanceof PropertyValue && fields.length < MAX_FIELDS) {
      fields.push({
        name: cutCodeUnits(textOf(attachment.name), MAX_FIELD_NAME),
        value: sanitizeRemoteBio(textOf(attachment.value)),
        verified_at: null,
      });
    }
  }
  return JSON.stringify(fields);
}

export async function remoteAccountOf(
  actor: Actor,
  loader: DocumentLoader,
  at: number,
  preferredKeyId?: string,
): Promise<RemoteAccount | null> {
  const options = optionsOf(loader);
  const username = textOf(actor.preferredUsername);
  const key = await signingKeyOf(actor, options, preferredKeyId);
  const { id, inboxId } = actor;
  if (id === null || inboxId === null || key === null || !USERNAME.test(username)) {
    return null;
  }
  const [icon, image] = await Promise.all([actor.getIcon(options), actor.getImage(options)]);
  return {
    uri: id.href,
    url: linkOf(actor.url) ?? id.href,
    username,
    domain: id.host,
    inbox_uri: inboxId.href,
    shared_inbox_uri: hrefOf(actor.endpoints?.sharedInbox),
    outbox_uri: hrefOf(actor.outboxId),
    followers_uri: hrefOf(actor.followersId),
    following_uri: hrefOf(actor.followingId),
    public_key_id: key.id,
    public_key_pem: key.pem,
    display_name: cutCodeUnits(textOf(actor.name), MAX_DISPLAY_NAME),
    bio_html: sanitizeRemoteBio(textOf(actor.summary)),
    avatar_remote_url: linkOf(icon?.url),
    header_remote_url: linkOf(image?.url),
    fields_json: await profileFields(actor, options),
    emojis_json: JSON.stringify((await tagsOf(actor, loader)).emojis),
    locked: flagOf(actor.manuallyApprovesFollowers),
    bot: flagOf(actor instanceof Service || actor instanceof Application),
    discoverable: flagOf(actor.discoverable),
    indexable: flagOf(actor.indexable),
    moved_to_uri: hrefOf(actor.successorId),
    also_known_as_json: JSON.stringify(actor.aliasIds.slice(0, MAX_ALIASES).map((alias) => alias.href)),
    created_at: actor.published?.epochMilliseconds ?? at,
    updated_at: actor.updated?.epochMilliseconds ?? at,
  };
}

async function webfingerSelf(username: string, domain: string): Promise<string | null> {
  const host = publicHostname(domain);
  if (host === null) {
    return null;
  }
  const resource = encodeURIComponent(`acct:${username}@${host}`);
  const response = await safeFetch(`https://${host}/.well-known/webfinger?resource=${resource}`, {
    headers: { accept: "application/jrd+json, application/json" },
  });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const text = new TextDecoder().decode(await readBoundedBytes(response, MAX_WEBFINGER_BYTES));
  const { links } = JSON.parse(text) as { links?: unknown };
  const candidates = Array.isArray(links) ? (links as { rel?: unknown; type?: unknown; href?: unknown }[]) : [];
  const self = candidates.find(
    (link) => link.rel === "self" && typeof link.type === "string" && acceptsActivityPub(link.type),
  );
  return typeof self?.href === "string" ? self.href : null;
}

// The object a URI names, with its JSON as its server wrote it.
async function objectAt(uri: string, loader: DocumentLoader): Promise<{ object: ActivityObject; source: unknown }> {
  const { document } = await loader(uri);
  const object = await ActivityObject.fromJsonLd(document, { documentLoader: loader, contextLoader: loader });
  return { object, source: document };
}

async function actorAt(
  uri: string,
  loader: DocumentLoader,
  at: number,
  preferredKeyId?: string,
): Promise<RemoteAccount | null> {
  const { object: actor } = await objectAt(uri, loader);
  return isActor(actor) && hrefOf(actor.id) === uri ? remoteAccountOf(actor, loader, at, preferredKeyId) : null;
}

// The actor a URI names as its own server describes it now, whatever CoreStore caches of it. null when the URI names
// this server, cannot be fetched, or is not an actor's.
export async function fetchActor(
  uri: string,
  loader: DocumentLoader,
  localDomain: string,
): Promise<RemoteAccount | null> {
  if (httpUrl(uri)?.host === localDomain) {
    return null;
  }
  try {
    return await actorAt(uri, loader, Date.now());
  } catch {
    return null;
  }
}

export type Following = "quotes" | "nothing";

type Lookup = { viewerId: string | null; domain: string; following: Following };

async function cache(env: Env, remote: RemoteObject, { viewerId, domain, following }: Lookup): Promise<CachedRemote> {
  const stored = await coreStore(env).cacheRemote(remote, viewerId);
  const stampUri = remote.status?.quote.stampUri ?? null;
  const quoted = following === "quotes" ? quoteCheck(stored.status, stampUri, domain) : null;
  await queueCrawls(env, linkCheck(stored.account), cardCrawl(stored.status, domain), quoted);
  return stored;
}

export type KeyOwner = { uri: string; account: StoredAccount | null };

// The actor a verified key belongs to: the one whose own document names the key. What a key document says of its
// owner proves nothing, so an actor CoreStore has not cached under this key is fetched, and cached, first. `account`
// is null for an actor that was deleted.
export async function keyOwner(env: Env, key: CryptographicKey, loader: DocumentLoader): Promise<KeyOwner | null> {
  const keyId = hrefOf(key.id);
  const uri = hrefOf(key.ownerId);
  if (keyId === null || uri === null) {
    return null;
  }
  const store = coreStore(env);
  const cached = await store.account("key", keyId);
  if (cached !== null) {
    return cached.uri === uri ? { uri, account: cached } : null;
  }
  try {
    const actor = await actorAt(uri, loader, Date.now(), keyId);
    if (actor === null || actor.public_key_id !== keyId) {
      return null;
    }
    const { account } = await store.cacheRemote({ account: actor, status: null }, null);
    await queueCrawls(env, linkCheck(account));
    return { uri, account };
  } catch {
    return null;
  }
}

// The URL a query names on another server: a handle's through WebFinger. null when it names this server or none.
async function remoteAddress(query: string, localDomain: string): Promise<URL | null> {
  const handle = HANDLE.exec(query);
  const [, username = "", domain = ""] = handle ?? [];
  if (domain.toLowerCase() === localDomain) {
    return null;
  }
  const url = httpUrl(handle === null ? query : await webfingerSelf(username, domain));
  return url === null || url.host === localDomain ? null : url;
}

async function resolve(env: Env, query: string, lookup: Lookup): Promise<CachedRemote> {
  const nothing = { account: null, status: null };
  const localDomain = lookup.domain;
  const url = await remoteAddress(query, localDomain);
  if (url === null) {
    return nothing;
  }
  const at = Date.now();
  const loader = instanceLoader(env);
  const { object, source } = await objectAt(url.href, loader);
  if (isActor(object)) {
    const account = await remoteAccountOf(object, loader, at);
    return account === null ? nothing : cache(env, { account, status: null }, lookup);
  }
  if (!(object instanceof Note || object instanceof Question)) {
    return nothing;
  }
  // A lookup is nobody's delivery: only a note anyone may read is cached from one.
  const authorUri = hrefOf(object.attributionId);
  const note = await remoteNoteOf(object, { loader, domain: localDomain, followersUri: null, at, source });
  const open = note !== null && isDistributable(note.status.visibility);
  if (note === null || !open || authorUri === null || !sameOrigin(note.status.uri, authorUri)) {
    return nothing;
  }
  const account = await actorAt(authorUri, loader, at);
  return account === null ? nothing : cache(env, { account, status: note }, lookup);
}

// What `@user@domain` or an https URL names on another server: an actor, or a public or unlisted note with its
// author. Nothing when it names this server, cannot be fetched, or is not one of those. A note that quotes is
// verified through the Queue unless `following` is "nothing", which keeps a quoted note's own quote unfollowed.
export async function resolveRemote(
  env: Env,
  query: string,
  localDomain: string,
  viewerId: string | null,
  following: Following = "quotes",
): Promise<CachedRemote> {
  try {
    return await resolve(env, query.trim(), { viewerId, domain: localDomain, following });
  } catch (error) {
    logWarn("kopje.remote.unresolved", { message: error instanceof Error ? error.message : "unknown" });
    return { account: null, status: null };
  }
}
