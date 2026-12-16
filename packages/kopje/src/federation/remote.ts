import { type DocumentLoader, exportSpki, LanguageString } from "@fedify/fedify/runtime";
import {
  type Actor,
  Application,
  type CryptographicKey,
  Object as ActivityObject,
  isActor,
  type Link,
  Note,
  PropertyValue,
  Service,
} from "@fedify/vocab";

import type { CachedRemote, RemoteAccount, RemoteStatus, StoredAccount } from "../core/model";
import { coreStore } from "../db/core-store";
import { httpUrl, publicHostname, sameOrigin } from "../platform/http-url";
import { logWarn } from "../platform/log";
import { readBoundedBytes, safeFetch } from "../platform/safe-fetch";
import {
  cutCodeUnits,
  cutJsonString,
  remotePlainText,
  sanitizeRemoteBio,
  sanitizeRemoteContent,
  SPOILER_BYTES,
} from "../security/html";
import { acceptsActivityPub, AS_PUBLIC } from "./documents";
import { instanceLoader } from "./loader";

// Remote actors and notes as CoreStore caches them: fetched with the instance actor's signature, read through
// @fedify/vocab, and sanitized before they are stored.

const USERNAME = /^[\w.-]{1,128}$/;
const HANDLE = /^@?([^@\s/]+)@([^@\s/]+)$/;
const MAX_DISPLAY_NAME = 256;
const MAX_FIELDS = 4;
const MAX_FIELD_NAME = 255;
const MAX_WEBFINGER_BYTES = 64 * 1024;

type Options = { documentLoader: DocumentLoader; contextLoader: DocumentLoader; suppressError: boolean };

const textOf = (value: { toString(): string } | null) => value?.toString() ?? "";
const flagOf = (value: boolean | null) => (value === true ? 1 : 0);
export const hrefOf = (url: URL | null | undefined) => url?.href ?? null;

function linkOf(value: URL | Link | null | undefined): string | null {
  const url = value instanceof URL ? value : (value?.href ?? null);
  return hrefOf(httpUrl(url?.href));
}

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
  const options = { documentLoader: loader, contextLoader: loader, suppressError: true };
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
    locked: flagOf(actor.manuallyApprovesFollowers),
    bot: flagOf(actor instanceof Service || actor instanceof Application),
    discoverable: flagOf(actor.discoverable),
    indexable: flagOf(actor.indexable),
    created_at: actor.published?.epochMilliseconds ?? at,
    updated_at: actor.updated?.epochMilliseconds ?? at,
  };
}

function visibilityOf(note: Note): "public" | "unlisted" | null {
  const isPublic = (ids: URL[]) => ids.some((id) => id.href === AS_PUBLIC);
  if (isPublic(note.toIds)) {
    return "public";
  }
  return isPublic(note.ccIds) ? "unlisted" : null;
}

// null for a note that is not public or unlisted.
function remoteStatusOf(note: Note, at: number): RemoteStatus | null {
  const visibility = visibilityOf(note);
  const uri = hrefOf(note.id);
  if (uri === null || visibility === null) {
    return null;
  }
  const localized = note.contents.find((content) => content instanceof LanguageString);
  return {
    uri,
    url: linkOf(note.url) ?? uri,
    in_reply_to_uri: hrefOf(note.replyTargetId),
    replies_uri: hrefOf(note.repliesId),
    content_html: sanitizeRemoteContent(textOf(note.content)),
    spoiler_text: cutJsonString(remotePlainText(textOf(note.summary)), SPOILER_BYTES),
    visibility,
    sensitive: flagOf(note.sensitive),
    language: localized instanceof LanguageString ? localized.locale.language : null,
    created_at: note.published?.epochMilliseconds ?? at,
    edited_at: note.updated?.epochMilliseconds ?? null,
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

function objectAt(uri: string, loader: DocumentLoader): Promise<ActivityObject> {
  return loader(uri).then(({ document }) =>
    ActivityObject.fromJsonLd(document, { documentLoader: loader, contextLoader: loader }),
  );
}

async function actorAt(
  uri: string,
  loader: DocumentLoader,
  at: number,
  preferredKeyId?: string,
): Promise<RemoteAccount | null> {
  const actor = await objectAt(uri, loader);
  return isActor(actor) && hrefOf(actor.id) === uri ? remoteAccountOf(actor, loader, at, preferredKeyId) : null;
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
    return { uri, account: (await store.cacheRemote({ account: actor, status: null }, null)).account };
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

async function resolve(env: Env, query: string, localDomain: string, viewerId: string | null): Promise<CachedRemote> {
  const nothing = { account: null, status: null };
  const url = await remoteAddress(query, localDomain);
  if (url === null) {
    return nothing;
  }
  const at = Date.now();
  const store = coreStore(env);
  const loader = instanceLoader(env);
  const object = await objectAt(url.href, loader);
  if (isActor(object)) {
    const account = await remoteAccountOf(object, loader, at);
    return account === null ? nothing : store.cacheRemote({ account, status: null }, viewerId);
  }
  if (!(object instanceof Note)) {
    return nothing;
  }
  const authorUri = hrefOf(object.attributionId);
  const status = remoteStatusOf(object, at);
  if (status === null || authorUri === null || !sameOrigin(status.uri, authorUri)) {
    return nothing;
  }
  const account = await actorAt(authorUri, loader, at);
  return account === null ? nothing : store.cacheRemote({ account, status }, viewerId);
}

// What `@user@domain` or an https URL names on another server: an actor, or a public or unlisted note with its
// author. Nothing when it names this server, cannot be fetched, or is not one of those.
export async function resolveRemote(
  env: Env,
  query: string,
  localDomain: string,
  viewerId: string | null,
): Promise<CachedRemote> {
  try {
    return await resolve(env, query.trim(), localDomain, viewerId);
  } catch (error) {
    logWarn("kopje.remote.unresolved", { message: error instanceof Error ? error.message : "unknown" });
    return { account: null, status: null };
  }
}
