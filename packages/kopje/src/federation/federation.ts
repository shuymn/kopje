import {
  createFederation,
  type DocumentLoader,
  type Federation,
  type KvKey,
  type KvStore,
  kvCache,
  type NodeInfo,
  type RemoteDocument,
  type RequestContext,
} from "@fedify/fedify";
import {
  Activity,
  Application,
  CryptographicKey,
  Emoji,
  Endpoints,
  Group,
  Hashtag,
  Image,
  InteractionPolicy,
  InteractionRule,
  Note,
  type Object as ApObject,
  Organization,
  Person,
  PropertyValue,
  Question,
  Service,
} from "@fedify/vocab";
import { Temporal } from "temporal-polyfill";

import {
  type CollectionKind,
  type CollectionPage,
  decodeKey,
  type EncodedKey,
  type FetchSigner,
  type LocalActor,
  type NodeInfoUsage,
  type StoredKey,
} from "../domain/actors";
import { actorCollectionTerms } from "../domain/collection-documents";
import type { FollowerSigner } from "../domain/follower-signer";
import type { PolicyTicket } from "../domain/instance-domain-blocks";
import type { FeaturedItem } from "../domain/local-notes";
import type { SnapshotSource } from "../domain/snapshot";
import { renderFieldValue } from "../domain/status-text";
import { INTERACTION_PATH } from "../domain/web-session";
import { httpUrl } from "../platform/http-url";
import { LOCAL_OBJECT_ID } from "../platform/identity-bounds";
import { jsonRefusal } from "../platform/json-bounds";
import { PACKAGE_VERSION, SOFTWARE_REPOSITORY } from "../platform/package-version";
import { railsBlank } from "../platform/rails-blank";
import { callStore, type StoreStub } from "../platform/store-client";
import { StoreUnavailableError, toStoreUnavailable } from "../platform/store-errors";
import { bytesToBase64, generateWrappedKey, importPublicKeyPem, type KeyGen } from "../security/key-wrap";
import { createKeyring, type KeyOwner, requestSigner, type Signer } from "../security/keyring";
import { DoKvStore } from "./kv-store";
import {
  createContextLoader,
  createResolveLoader,
  createSafeLoader,
  createWebFingerLoader,
  type DocumentCaps,
  type FetchBudget,
  type LoaderDeps,
  RefusedFetchError,
  type ResolveAnswer,
  type Signing,
  requireObjectRoot,
  UnusableDocumentError,
} from "./loader";

// The Fedify Federation of one request: its dispatchers over the Store. It never sends: Fedify's queue, sendActivity
// and forwardActivity are not used (the kopje/fedify-usage lint rule).

// It cannot collide with a username, which has no ':'.
const INSTANCE_ACTOR = "kopje:instance";

// Fedify answers 500 for any error a dispatcher throws, so the caller rethrows storeError to get maintenance handling
// (spool, snapshot, 503) instead. ticket: the domain policy's verdict a Store answer carried, spent by the next policy
// check whatever its host.
export type FederationState = {
  resolvedUsername: string | null;
  source: SnapshotSource | null;
  storeError: StoreUnavailableError | null;
  ticket: PolicyTicket | null;
};

export type FederationDeps = {
  domain: string;
  build: string;
  store: () => StoreStub;
  kek: string;
  now: () => number;
  keygen: KeyGen;
  loader: Omit<LoaderDeps, "userAgent">;
};

const ACTOR_CLASSES = { Person, Service, Group, Organization, Application } as const;

// Fedify's kvCache serves a hit without calling the loader, so entries admitted under a looser acceptance policy would
// outlive a fix for their TTL. Bump the version whenever the document loader's acceptance policy is tightened.
const SIGNED_DOCUMENT_PREFIX = ["_fedify", "signedRemoteDocument", "v3"] as const;

// Racing first uses agree on one key: ensureInstanceActorKey keeps the first stored.
export async function instanceActorKey(
  rpc: <T>(call: (store: StoreStub) => Promise<T>) => Promise<T>,
  build: string,
  kek: string,
  keygen: KeyGen,
): Promise<EncodedKey> {
  return (await rpc((s) => s.instanceActorKey(build))) ?? createInstanceActorKey(rpc, build, kek, keygen);
}

async function createInstanceActorKey(
  rpc: <T>(call: (store: StoreStub) => Promise<T>) => Promise<T>,
  build: string,
  kek: string,
  keygen: KeyGen,
): Promise<EncodedKey> {
  const generated = await generateWrappedKey(kek, keygen);
  const encoded = {
    privkey: bytesToBase64(generated.privkey),
    salt: bytesToBase64(generated.salt),
    pubkey: generated.pubkey,
  };
  return rpc((s) => s.ensureInstanceActorKey(build, encoded));
}

function federationParts(deps: FederationDeps, state: FederationState) {
  const { build, domain } = deps;
  const origin = `https://${domain}`;
  const rpc = <T>(call: (store: StoreStub) => Promise<T>): Promise<T> =>
    recordingRefusal(state, () => callStore(() => call(deps.store())));
  const kv = new DoKvStore(deps.store, build, deps.now);
  const keyring = createKeyring(deps.kek);
  const loaderDeps: LoaderDeps = {
    ...deps.loader,
    userAgent: `Kopje/${PACKAGE_VERSION} (+${origin}/)`,
    // Taken before anything is awaited, so no other check, and no request after an awaited response, sees it.
    refusesHost: (host) => {
      const ticket = state.ticket;
      state.ticket = null;
      return ticket?.host === host ? Promise.resolve(ticket.refused) : rpc((s) => s.fetchRefused(build, { host }));
    },
  };
  const instanceKeyId = new URL("/actor#main-key", origin);

  const actors = new Map<string, Promise<LocalActor | null>>();
  const localActor = (username: string) =>
    memo(actors, username.toLowerCase(), () => rpc((s) => s.localActor(build, { username })));

  let instanceKey: Promise<EncodedKey> | undefined;
  const loadInstanceKey = () => (instanceKey ??= instanceActorKey(rpc, build, deps.kek, deps.keygen));
  const instanceSigner = async () => keyring.signerFor(instanceOwner(await loadInstanceKey(), instanceKeyId));

  // DATA-1.
  const signerOf = async (chosen: FetchSigner): Promise<Signer> =>
    chosen.username !== null
      ? keyring.signerFor(userOwner(chosen.key, new URL(`/ap/users/${chosen.username}#main-key`, origin)))
      : keyring.signerFor(
          instanceOwner(chosen.key ?? (await createInstanceActorKey(rpc, build, deps.kek, deps.keygen)), instanceKeyId),
        );

  // Loaded without the availability check, so it is a bare key pair, never a Signer a fetch could use.
  const publishedKeyPair = async (username: string): Promise<CryptoKeyPair | null> => {
    if ((await localActor(username))?.username !== username) {
      return null;
    }
    const key = await rpc((s) => s.localKey(build, { username }));
    return key === null
      ? null
      : (await keyring.signerFor(userOwner(key, new URL(`/ap/users/${username}#main-key`, origin)))).keyPair;
  };

  // Cached per signing key: what one key was shown must not reach another key or the unsigned path.
  const signedLoader = (keyId: URL, signing: () => Promise<Signing>) =>
    requireObjectRoot(
      kvCache({
        loader: async (url, options) => createSafeLoader(loaderDeps, await signing())(url, options),
        kv,
        prefix: [...SIGNED_DOCUMENT_PREFIX, keyId.href],
      }),
    );
  const contextLoader = boundedContexts(loaderDeps, kv);

  return {
    origin,
    rpc,
    kv,
    loaderDeps,
    instanceKeyId,
    localActor,
    loadInstanceKey,
    instanceSigner,
    publishedKeyPair,
    signerOf,
    signedLoader,
    contextLoader,
  };
}

// DATA-7, RES-6, RES-2. Documents are fetched anew, never from the document cache, because key material is judged on
// them (ID-1). capped: a memo of its own, so a document loaded within the looser caps is never handed to it.
export type RemoteLoaders = {
  document: DocumentLoader;
  context: DocumentLoader;
  webfinger: DocumentLoader;
  capped: (caps: DocumentCaps) => DocumentLoader;
  offerSigner: (signer: FetchSigner) => void;
};

export type ResolveLoader = (url: string, terminal: boolean) => Promise<ResolveAnswer>;

// recordContextRefusal: for a caller that stops at a Store refusal (an address resolution, OPS-8); otherwise the
// cache's failed write is swallowed, as Fedify's kvCache swallows it.
export function createRemoteLoaders(
  deps: FederationDeps,
  state: FederationState,
  recipient: string | FollowerSigner | null,
  budget: FetchBudget,
  prefetched: FetchSigner | null = null,
  { shared, recordContextRefusal = false }: { shared?: () => Promise<Signer>; recordContextRefusal?: boolean } = {},
): RemoteLoaders & { resolve: ResolveLoader } {
  const parts = federationParts(deps, state);
  const loaderDeps = { ...parts.loaderDeps, budget };
  let offered = prefetched;
  let resolved: Promise<Signer> | undefined;
  // Resolved on the first fetch only: a request refused before any fetch unwraps no key.
  const signer =
    shared === undefined
      ? () =>
          (resolved ??= (async () =>
            parts.signerOf(
              offered ?? (await parts.rpc<FetchSigner>((s) => s.fetchSigner(deps.build, { by: recipient }))),
            ))())
      : () => recordingRefusal(state, shared);
  // HTTP never sends a fragment, so `actor#main-key` and `actor` are one fetch. Key ids are still compared whole by
  // Fedify and by receiveInbound.
  const memoized = (caps: DocumentCaps): DocumentLoader => {
    const fetched = new Map<string, ReturnType<DocumentLoader>>();
    const fresh = requireObjectRoot(async (url, options) => {
      return createSafeLoader({ ...loaderDeps, ...caps, checkDocument: withinBounds }, await signer())(url, options);
    });
    return (url, options) => memo(fetched, withoutFragment(url), () => fresh(url, options));
  };
  return {
    document: memoized({}),
    context: boundedContexts(loaderDeps, recordContextRefusal ? recordingKv(parts.kv, state) : parts.kv),
    webfinger: createWebFingerLoader(loaderDeps),
    capped: memoized,
    resolve: async (url, terminal) =>
      createResolveLoader({ ...loaderDeps, checkDocument: withinBounds }, await signer())(url, terminal),
    offerSigner: (chosen) => {
      if (resolved === undefined) {
        offered = chosen;
      }
    },
  };
}

async function recordingRefusal<T>(state: FederationState, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const unavailable = toStoreUnavailable(error);
    if (unavailable !== undefined) {
      state.storeError ??= unavailable;
    }
    throw error;
  }
}

// Fedify's kvCache swallows a failed write, so a request that goes on would not otherwise learn the Store refused.
function recordingKv(kv: KvStore, state: FederationState): KvStore {
  return {
    get: <T>(key: KvKey) => recordingRefusal(state, () => kv.get<T>(key)),
    set: (key, value, options) => recordingRefusal(state, () => kv.set(key, value, options)),
    delete: (key) => kv.delete(key),
    list: (prefix) => kv.list(prefix),
  };
}

// DATA-7. A rejection is not kept, so the next fetch prepares it again.
export function sharedFetchSigner(deps: FederationDeps, prepared: FetchSigner | null): () => Promise<Signer> {
  const parts = federationParts(deps, { resolvedUsername: null, source: null, storeError: null, ticket: null });
  let kept: Promise<Signer> | undefined;
  return () => {
    if (kept === undefined) {
      const preparing = (async () =>
        parts.signerOf(prepared ?? (await parts.rpc<FetchSigner>((s) => s.fetchSigner(deps.build, { by: null })))))();
      kept = preparing;
      preparing.catch(() => {
        if (kept === preparing) {
          kept = undefined;
        }
      });
    }
    return kept;
  };
}

// ID-1's revision fence: a document stored under a revision expectation read after the request's first fetch is never
// taken from a memo that may hold a response fetched before it.
export function afterRevisionRead(loaders: RemoteLoaders): RemoteLoaders {
  return { ...loaders, document: loaders.capped({}) };
}

// RES-2.
export function withinBounds(remote: RemoteDocument): RemoteDocument {
  const refusal = jsonRefusal(remote.document);
  if (refusal === "malformed") {
    throw new UnusableDocumentError(new URL(remote.documentUrl), "Document is not valid JSON");
  }
  if (refusal === "too-complex") {
    throw new RefusedFetchError(new URL(remote.documentUrl), "Document exceeds the JSON bounds");
  }
  return remote;
}

// Checked again on every cache hit, since an entry may predate the check.
function boundedContexts(loaderDeps: LoaderDeps, kv: KvStore): DocumentLoader {
  const loader = createContextLoader(loaderDeps);
  const cached = kvCache({ loader: async (url, options) => withinBounds(await loader(url, options)), kv });
  return async (url, options) => withinBounds(await cached(url, options));
}

// Absent, a dispatcher reads it itself (OPS-7).
export type FederationPreload = { nodeInfo?: { now: number; usage: NodeInfoUsage } };

export function createKopjeFederation(
  deps: FederationDeps,
  state: FederationState,
  preload: FederationPreload = {},
): Federation<FederationState> {
  const { domain } = deps;
  const parts = federationParts(deps, state);
  const {
    origin,
    kv,
    instanceKeyId,
    localActor,
    loadInstanceKey,
    instanceSigner,
    publishedKeyPair,
    signedLoader,
    rpc,
  } = parts;
  const { build } = deps;

  const federation = createFederation<FederationState>({
    kv,
    origin,
    // Secure-mode servers refuse unsigned fetches.
    documentLoaderFactory: () => signedLoader(instanceKeyId, instanceSigner),
    contextLoaderFactory: () => parts.contextLoader,
    authenticatedDocumentLoaderFactory: ({ keyId, privateKey }) =>
      signedLoader(keyId, () => Promise.resolve(requestSigner(keyId, privateKey))),
  });

  federation
    .setActorDispatcher("/ap/users/{identifier}", async (ctx, identifier) => {
      if (identifier === INSTANCE_ACTOR) {
        // The document is served at /actor, never under the /ap/users template.
        if (!isInstanceActorRequest(ctx.url, domain)) {
          return null;
        }
        const key = await loadInstanceKey();
        state.source = { kind: "instance-actor", rendered: key.pubkey };
        return instanceActor(domain, key);
      }
      const actor = await localActor(identifier);
      // Actor URIs keep the username's case.
      if (actor === null || actor.username !== identifier) {
        return null;
      }
      state.resolvedUsername = actor.username;
      state.source = { kind: "actor", username: actor.username, rendered: JSON.stringify(actor) };
      return localActorObject(ctx, actor);
    })
    // ID-5: the instance actor never takes a local account's handle.
    .mapHandle(
      async (_ctx, username) =>
        (await localActor(username))?.username ?? (isInstanceHandle(username, domain) ? INSTANCE_ACTOR : null),
    )
    .mapActorAlias("/actor", INSTANCE_ACTOR)
    .setKeyPairsDispatcher(async (_ctx, identifier) => {
      if (identifier === INSTANCE_ACTOR) {
        return [(await instanceSigner()).keyPair];
      }
      // '#main-key' under another case would name a key no actor publishes.
      const pair = await publishedKeyPair(identifier);
      return pair === null ? [] : [pair];
    });

  const collections = new Map<string, Promise<CollectionPage | null>>();
  const collection = (kind: CollectionKind, username: string, page: number | null) =>
    memo(collections, `${kind}/${username}/${page ?? ""}`, async () =>
      (await localActor(username))?.username === username
        ? rpc((s) => s.collection(build, { username, kind, page }))
        : null,
    );
  // A page of a hidden network is refused (403), as Mastodon refuses it: the dispatcher answers it empty so that Fedify
  // reaches the authorization check.
  for (const kind of ["followers", "following"] as const) {
    const dispatcher = async (_ctx: unknown, identifier: string, cursor: string | null) => {
      if (cursor === null) {
        return (await collection(kind, identifier, null))?.hidden === true ? { items: [] } : null;
      }
      const page = parsePage(cursor);
      const result = page === null ? null : await collection(kind, identifier, page);
      if (page === null || result === null) {
        return null;
      }
      if (result.hidden) {
        return { items: [] };
      }
      const items = result.items.map((item) => new URL(item.uri));
      return { items, nextCursor: result.hasNext ? String(page + 1) : null };
    };
    const setters =
      kind === "followers"
        ? federation.setFollowersDispatcher("/ap/users/{identifier}/followers", async (ctx, identifier, cursor) => {
            const page = await dispatcher(ctx, identifier, cursor);
            return page === null
              ? null
              : { ...page, items: page.items.map((id) => ({ id, inboxId: null, endpoints: null })) };
          })
        : federation.setFollowingDispatcher("/ap/users/{identifier}/following", dispatcher);
    setters
      .authorize(async (ctx, identifier) => {
        const cursor = ctx.url.searchParams.get("cursor");
        return cursor === null || (await collection(kind, identifier, parsePage(cursor)))?.hidden !== true;
      })
      .setCounter(async (_ctx, identifier) => (await collection(kind, identifier, null))?.total ?? null)
      .setFirstCursor(async (_ctx, identifier) => {
        const result = await collection(kind, identifier, null);
        return result === null || result.hidden ? null : "1";
      });
  }

  // ActivityPub::CollectionsController `featured`: one OrderedCollection without pages, a public or unlisted pin as its
  // Note (VIS-4), any other as its uri alone. Receivers act on a pin's Add and Remove only when the actor publishes it.
  const pins = new Map<string, Promise<FeaturedItem[] | null>>();
  const featuredOf = (username: string) =>
    memo(pins, username, async () =>
      (await localActor(username))?.username === username ? rpc((s) => s.featured(build, { username })) : null,
    );
  federation
    .setFeaturedDispatcher("/ap/users/{identifier}/collections/featured", async (ctx, identifier, cursor) => {
      const featured = cursor === null ? await featuredOf(identifier) : null;
      if (featured === null) {
        return null;
      }
      const items = await Promise.all(
        featured.map(async ({ uri, note }): Promise<ApObject | URL> => {
          if (note === null) {
            return new URL(uri);
          }
          const json = JSON.parse(note) as { type?: unknown };
          return json.type === "Question"
            ? Question.fromJsonLd(json, { contextLoader: ctx.contextLoader })
            : Note.fromJsonLd(json, { contextLoader: ctx.contextLoader });
        }),
      );
      // Fedify serves a URL item as the uri it is (filterCollectionItems), though the dispatcher's type names objects.
      return { items: items as ApObject[] };
    })
    .setCounter(async (_ctx, identifier) => (await featuredOf(identifier))?.length ?? null);
  const featuredTags = new Map<string, Promise<Hashtag[] | null>>();
  const hashtags = (identifier: string) =>
    memo(featuredTags, identifier, async () => {
      if ((await localActor(identifier))?.username !== identifier) {
        return null;
      }
      const tags = await rpc((s) => s.featuredTagsCollection(build, { username: identifier, origin }));
      return tags?.map((tag) => new Hashtag({ name: `#${tag.name}`, href: new URL(tag.href) })) ?? null;
    });
  federation
    .setFeaturedTagsDispatcher("/ap/users/{identifier}/collections/tags", async (_ctx, identifier) => {
      const items = await hashtags(identifier);
      return items === null ? null : { items };
    })
    .setCounter(async (_ctx, identifier) => (await hashtags(identifier))?.length ?? null);

  // VIS-4.
  federation.setObjectDispatcher(Note, "/ap/o/{uuid}", async (ctx, { uuid }) => {
    if (!LOCAL_OBJECT_ID.test(uuid)) {
      return null;
    }
    const note = await rpc((s) => s.localNote(build, { uri: `${origin}/ap/o/${uuid}` }));
    if (note === null) {
      return null;
    }
    const json = JSON.parse(note) as { type?: unknown };
    // A status with a poll is a Question (ActivityPub::NoteSerializer); Fedify serves whatever object is returned.
    return json.type === "Question"
      ? ((await Question.fromJsonLd(json, { contextLoader: ctx.contextLoader })) as unknown as Note)
      : Note.fromJsonLd(json, { contextLoader: ctx.contextLoader });
  });

  federation
    .setOutboxDispatcher("/ap/users/{identifier}/outbox", async (ctx, identifier, cursor) => {
      const before = cursor === FIRST_OUTBOX_CURSOR ? "~" : cursor !== null && /^\d{18}$/.test(cursor) ? cursor : null;
      if (before === null || (await localActor(identifier))?.username !== identifier) {
        return null;
      }
      const page = await rpc((s) => s.outbox(build, { username: identifier, before }));
      if (page === null) {
        return null;
      }
      const items = await Promise.all(
        page.items.map((item) => Activity.fromJsonLd(JSON.parse(item), { contextLoader: ctx.contextLoader })),
      );
      return { items, nextCursor: page.next };
    })
    .setCounter(async (_ctx, identifier) =>
      (await localActor(identifier))?.username === identifier
        ? ((await rpc((s) => s.outbox(build, { username: identifier, before: null })))?.total ?? null)
        : null,
    )
    .setFirstCursor(async (_ctx, identifier) =>
      (await localActor(identifier))?.username === identifier ? FIRST_OUTBOX_CURSOR : null,
    );

  // Mastodon's OutboxesController for Account.representative: empty. Fedify's outbox route is the actors' template, so
  // this is a collection of its own; Fedify takes a custom collection's id from the request URL.
  const isInstanceOutbox = (values: { collection: string }) => values.collection === "outbox";
  federation
    .setOrderedCollectionDispatcher<Activity, "collection">(
      "instanceOutbox",
      Activity,
      "/actor/{collection}",
      (_ctx, values, cursor) =>
        isInstanceOutbox(values) && cursor === FIRST_OUTBOX_CURSOR ? { items: [], nextCursor: null } : null,
    )
    .setCounter((_ctx, values) => (isInstanceOutbox(values) ? 0 : null))
    .setFirstCursor((_ctx, values) => (isInstanceOutbox(values) ? FIRST_OUTBOX_CURSOR : null));

  // Mastodon's WebfingerSerializer#links (v4.7.5). Its FEP-3b86 Create intent is left out
  // (docs/mastodon-deviations.md, WebFinger).
  federation.setWebFingerLinksDispatcher(() => [
    { rel: "http://ostatus.org/schema/1.0/subscribe", template: `${origin}${INTERACTION_PATH}?uri={uri}` },
    { rel: "https://w3id.org/fep/3b86/Object", template: `${origin}${INTERACTION_PATH}?uri={object}` },
  ]);

  federation.setNodeInfoDispatcher("/nodeinfo/2.1", async () => {
    const { now, usage } = preload.nodeInfo ?? (await readNodeInfo());
    state.source = { kind: "nodeinfo", now, rendered: JSON.stringify(usage) };
    return nodeInfo(usage);
  });

  async function readNodeInfo() {
    const now = deps.now();
    return { now, usage: await rpc((s) => s.nodeInfoUsage(build, { now })) };
  }

  return federation;
}

const FIRST_OUTBOX_CURSOR = "first";

// Mastodon's WebfingerResource#account_from_acct (v4.7.5). Mastodon asks this before any local account; Kopje after,
// since a Store may hold a local account of that username from before its writers refused one (ID-5).
function isInstanceHandle(username: string, domain: string): boolean {
  return username === domain;
}

function isInstanceActorRequest(url: URL, domain: string): boolean {
  if (url.pathname === "/.well-known/webfinger") {
    const resources = url.searchParams.getAll("resource");
    const resource = resources.length === 1 ? resources[0]! : "";
    const handle = /^acct:([^@]+)@[^@]+$/.exec(resource)?.[1];
    return resource === `https://${domain}/actor` || (handle !== undefined && isInstanceHandle(handle, domain));
  }
  return url.pathname === "/actor";
}

function withoutFragment(url: string): string {
  const hash = url.indexOf("#");
  return hash === -1 ? url : url.slice(0, hash);
}

function memo<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let value = cache.get(key);
  if (value === undefined) {
    value = load();
    cache.set(key, value);
  }
  return value;
}

// As Mastodon's ?page=N.
function parsePage(cursor: string | null): number | null {
  return cursor !== null && /^[1-9]\d{0,5}$/.test(cursor) ? Number(cursor) : null;
}

function userOwner(key: StoredKey, keyId: URL): KeyOwner {
  return { keyId, privkey: key.privkey, salt: key.salt, pubkey: key.pubkey };
}

function instanceOwner(key: EncodedKey, keyId: URL): KeyOwner {
  return userOwner(decodeKey(key), keyId);
}

async function localActorObject(ctx: RequestContext<FederationState>, actor: LocalActor) {
  const id = ctx.getActorUri(actor.username);
  const cls = ACTOR_CLASSES[actor.actorType as keyof typeof ACTOR_CLASSES] ?? Person;
  // As Mastodon's ActivityPub::ActorSerializer presents a suspended actor; its keys, inboxes and collections stay, so
  // other servers can still verify what it signed and learn of the suspension.
  const profile = actor.suspended
    ? { manuallyApprovesFollowers: false, discoverable: false, indexable: false, suspended: true }
    : {
        name: actor.displayName,
        summary: actor.note,
        manuallyApprovesFollowers: actor.locked,
        discoverable: actor.discoverable,
        indexable: actor.indexable,
        // HTML-3.
        icon: image(actor.avatarUrl, actor.avatarDescription),
        image: image(actor.headerUrl, actor.headerDescription),
        aliases: actor.alsoKnownAs.flatMap((uri) => httpUrl(uri) ?? []),
        // HTML-2.
        attachments: actor.fields.map(
          (field) => new PropertyValue({ name: field.name, value: renderFieldValue(field.value) }),
        ),
        // ActivityPub::ActorSerializer#virtual_tags (:143).
        tags: actor.emojis.map(emojiObject),
      };
  // FEP-7aa9's featuredCollections, GoToSocial's interactionPolicy.
  const collections = actorCollectionTerms(id.href, actor);
  const object = new cls({
    id,
    preferredUsername: actor.username,
    url: new URL(`/@${actor.username}`, ctx.canonicalOrigin),
    inbox: new URL(`${id.href}/inbox`),
    outbox: new URL(`${id.href}/outbox`),
    followers: ctx.getFollowersUri(actor.username),
    following: ctx.getFollowingUri(actor.username),
    featured: ctx.getFeaturedUri(actor.username),
    featuredTags: ctx.getFeaturedTagsUri(actor.username),
    endpoints: new Endpoints({ sharedInbox: new URL("/inbox", ctx.canonicalOrigin) }),
    // local_accounts.pubkey is the authoritative public key.
    publicKey: new CryptographicKey({
      id: new URL("#main-key", id),
      owner: id,
      publicKey: await importPublicKeyPem(actor.pubkey),
    }),
    published: Temporal.Instant.from(actor.createdAt),
    featuredCollections: new URL(collections.featuredCollections),
    interactionPolicy: new InteractionPolicy({
      canFeature: new InteractionRule({
        automaticApprovals: collections.interactionPolicy.canFeature.automaticApproval.map((uri) => new URL(uri)),
      }),
    }),
    ...profile,
  });
  return withMastodonTerms(object, {
    webfinger: `${actor.username}@${id.host}`,
    attributionDomains: actor.attributionDomains,
    showFeatured: actor.showFeatured,
    showMedia: actor.showMedia,
    showRepliesInMedia: actor.showRepliesInMedia,
  });
}

// Mastodon's actor terms that Fedify's vocabulary lacks, added as ActivityPub::ActorSerializer adds them: `webfinger`
// (FEP-2c59, ID-5), the display settings (context_helper.rb's profile_settings) and `attributionDomains`.
const WEBFINGER_CONTEXT = "https://purl.archive.org/socialweb/webfinger";
const MASTODON_TERMS_CONTEXT = {
  toot: "http://joinmastodon.org/ns#",
  showFeatured: "toot:showFeatured",
  showMedia: "toot:showMedia",
  showRepliesInMedia: "toot:showRepliesInMedia",
};
const ATTRIBUTION_DOMAINS_TERM = { "@id": "toot:attributionDomains", "@container": "@set" };

type MastodonTerms = Pick<LocalActor, "attributionDomains" | "showFeatured" | "showMedia" | "showRepliesInMedia"> & {
  webfinger: string;
};

function withMastodonTerms<T extends { toJsonLd(options?: object): Promise<unknown> }>(
  object: T,
  { webfinger, attributionDomains, showFeatured, showMedia, showRepliesInMedia }: MastodonTerms,
): T {
  const toJsonLd = object.toJsonLd.bind(object);
  object.toJsonLd = async (options?: object) => {
    const json = await toJsonLd(options);
    if (typeof json !== "object" || json === null || !("@context" in json)) {
      return json;
    }
    const context = json["@context"];
    const attribution = attributionDomains.length === 0 ? {} : { attributionDomains: ATTRIBUTION_DOMAINS_TERM };
    return {
      ...json,
      "@context": [
        ...(Array.isArray(context) ? (context as unknown[]) : [context]),
        WEBFINGER_CONTEXT,
        { ...MASTODON_TERMS_CONTEXT, ...attribution },
      ],
      webfinger,
      showFeatured,
      showMedia,
      showRepliesInMedia,
      ...(attributionDomains.length === 0 ? {} : { attributionDomains }),
    };
  };
  return object;
}

// Its time passed emojiInstant, so it parses.
function emojiObject(emoji: LocalActor["emojis"][number]): Emoji {
  return new Emoji({
    id: new URL(emoji.id),
    name: emoji.name,
    updated: Temporal.Instant.from(emoji.updated),
    icon: new Image({ mediaType: emoji.icon.mediaType, url: new URL(emoji.icon.url) }),
  });
}

// ActivityPub::ImageSerializer: `summary` only when present? (U+0085 is blank, U+FEFF is not).
function image(stored: string | null, description: string): Image | null {
  const url = httpUrl(stored);
  return url === null ? null : new Image({ url, ...(railsBlank(description) ? {} : { summary: description }) });
}

// As Mastodon's: an Application at /actor.
async function instanceActor(domain: string, key: EncodedKey) {
  const origin = `https://${domain}`;
  const id = new URL("/actor", origin);
  return new Application({
    id,
    preferredUsername: domain,
    url: new URL("/about", origin),
    inbox: new URL("/actor/inbox", origin),
    outbox: new URL("/actor/outbox", origin),
    endpoints: new Endpoints({ sharedInbox: new URL("/inbox", origin) }),
    publicKey: new CryptographicKey({
      id: new URL("#main-key", id),
      owner: id,
      publicKey: await importPublicKeyPem(key.pubkey),
    }),
    manuallyApprovesFollowers: true,
  });
}

export function nodeInfo(usage: NodeInfoUsage): NodeInfo {
  return {
    software: {
      name: "kopje",
      version: PACKAGE_VERSION,
      repository: new URL(SOFTWARE_REPOSITORY),
      homepage: new URL(SOFTWARE_REPOSITORY),
    },
    protocols: ["activitypub"],
    openRegistrations: false,
    usage: {
      users: { total: usage.users, activeMonth: usage.activeMonth, activeHalfyear: usage.activeHalfyear },
      localPosts: usage.localPosts,
      localComments: 0,
    },
    metadata: {},
  };
}
