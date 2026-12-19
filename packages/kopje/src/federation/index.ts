import { verifyRequest } from "@fedify/fedify/sig";
import type { Context, Hono } from "hono";

import type { InstanceState, StatusRecord, StoredAccount } from "../core/model";
import { localEmojis } from "../core/stored";
import { cursorId, type TimelineScope } from "../core/timeline";
import { coreStore } from "../db/core-store";
import { httpUrl } from "../platform/http-url";
import { mediaUrl } from "../platform/media-files";
import { PACKAGE_VERSION, SOFTWARE_REPOSITORY } from "../platform/package-version";
import {
  acceptsActivityPub,
  actorDocument,
  collectionDocument,
  collectionPageDocument,
  emojiDocument,
  instanceActorDocument,
  instanceActorUri,
  type Json,
  noteDocument,
  outboxItems,
  repliesDocument,
} from "./documents";
import { receiveActivity } from "./inbox";
import { cachedKeys, instanceLoader, signerFor } from "./loader";
import { quoteAuthorizationDocument } from "./quote-documents";
import { keyOwner } from "./remote";

export { acceptsActivityPub } from "./documents";
export { deliver, isDeliveryMessage, retryDelaySeconds } from "./delivery";

// The ActivityPub and discovery endpoints. Each answers 503 until /setup has fixed the instance's domain: no URL
// this server would name exists before that.

type Federated = { Bindings: Env };
type Site = { domain: string; state: InstanceState };
type Handler = (c: Context<Federated>, site: Site) => Response | Promise<Response>;

const PAGE_SIZE = 20;
const NODEINFO_SCHEMA = "http://nodeinfo.diaspora.software/ns/schema/2.1";
const LOCAL_ACTOR_PATH = /^\/(?:@|ap\/users\/)([^/]+)$/;

const notFound = (c: Context<Federated>) => c.json({ error: "Not found" }, 404);

function activityJson(document: Json): Response {
  return new Response(JSON.stringify(document), {
    headers: { "content-type": "application/activity+json; charset=utf-8", vary: "Accept" },
  });
}

function served(handler: Handler) {
  return async (c: Context<Federated>): Promise<Response> => {
    const state = await coreStore(c.env).instance();
    const { domain } = state.config;
    return domain === null ? c.json({ error: "This server is not set up yet" }, 503) : handler(c, { domain, state });
  };
}

// The local username a WebFinger resource names: `acct:name@domain`, or a local profile or actor URL.
function resourceUsername(resource: string, domain: string): string | null {
  if (resource.toLowerCase().startsWith("acct:")) {
    const [username = "", host = ""] = resource.slice("acct:".length).split("@");
    return host.toLowerCase() === domain && username !== "" ? username : null;
  }
  const url = httpUrl(resource);
  return url === null || url.host !== domain ? null : (LOCAL_ACTOR_PATH.exec(url.pathname)?.[1] ?? null);
}

function webfinger(c: Context<Federated>, subject: string, actorUri: string, profileUrl: string, domain: string) {
  return c.json(
    {
      subject: `acct:${subject}@${domain}`,
      aliases: [profileUrl, actorUri],
      links: [
        { rel: "http://webfinger.net/rel/profile-page", type: "text/html", href: profileUrl },
        { rel: "self", type: "application/activity+json", href: actorUri },
        {
          rel: "http://ostatus.org/schema/1.0/subscribe",
          template: `https://${domain}/authorize_interaction?uri={uri}`,
        },
      ],
    },
    200,
    { "content-type": "application/jrd+json; charset=utf-8" },
  );
}

function pageOf(c: Context<Federated>, collectionId: string) {
  const maxId = cursorId(c.req.query("max_id"));
  const pageId = `${collectionId}?page=true${maxId === null ? "" : `&max_id=${maxId}`}`;
  const next = (more: boolean, lastId: string | undefined) =>
    more && lastId !== undefined ? `${collectionId}?page=true&max_id=${lastId}` : null;
  return { paged: c.req.query("page") === "true", maxId, pageId, next };
}

async function actor(c: Context<Federated>, { domain }: Site, username: string): Promise<Response> {
  const account = await coreStore(c.env).account("username", username);
  return account === null ? notFound(c) : activityJson(actorDocument(account, domain));
}

function timelineOf(c: Context<Federated>, scope: TimelineScope, maxId: string | null) {
  return coreStore(c.env).timeline({
    scope,
    viewerId: null,
    origin: null,
    excludeReplies: false,
    excludeReblogs: false,
    onlyMedia: false,
    maxId,
    sinceId: null,
    minId: null,
    limit: PAGE_SIZE,
  });
}

async function outbox(c: Context<Federated>, account: StoredAccount): Promise<Response> {
  const id = `${account.uri}/outbox`;
  const { paged, maxId, pageId, next } = pageOf(c, id);
  if (!paged) {
    return activityJson(collectionDocument(id, account.statuses_count, true));
  }
  const { statuses, more } = await timelineOf(c, { kind: "account", accountId: account.id, tagged: null }, maxId);
  const items = outboxItems(statuses);
  return activityJson(collectionPageDocument(pageId, id, items, next(more, statuses.at(-1)?.id)));
}

// Only the count when the account hides its lists.
async function followCollection(c: Context<Federated>, account: StoredAccount, list: "followers" | "following") {
  const id = `${account.uri}/${list}`;
  const total = list === "followers" ? account.followers_count : account.following_count;
  const { paged, maxId, pageId, next } = pageOf(c, id);
  const listed = account.hide_collections === 0;
  if (!listed || !paged) {
    return activityJson(collectionDocument(id, total, listed));
  }
  const page = await coreStore(c.env).followList({
    accountId: account.id,
    list,
    maxId,
    sinceId: null,
    minId: null,
    limit: PAGE_SIZE,
  });
  const uris = page.accounts.map((member) => member.uri);
  return activityJson(collectionPageDocument(pageId, id, uris, next(page.more, page.accounts.at(-1)?.id)));
}

// The remote account a signed GET is made as, when CoreStore knows it.
async function signedViewerId(c: Context<Federated>): Promise<string | null> {
  if (c.req.header("signature") === undefined && c.req.header("signature-input") === undefined) {
    return null;
  }
  const loader = instanceLoader(c.env);
  const key = await verifyRequest(c.req.raw, {
    documentLoader: loader,
    contextLoader: loader,
    keyCache: cachedKeys(c.env),
  });
  const signer = key === null ? null : await keyOwner(c.env, key, loader);
  return signer?.account?.id ?? null;
}

// A local status: a public or unlisted one for anyone, another for the signed viewer it lets read it. A boost is no
// note.
async function readableNote(c: Context<Federated>, key: string, by: "id" | "uri", signed: boolean) {
  const store = coreStore(c.env);
  let record: StatusRecord | null = await store.status(key, null, by);
  if (record === null && signed) {
    const viewerId = await signedViewerId(c);
    record = viewerId === null ? null : await store.status(key, viewerId, by);
  }
  return record === null || record.is_local !== 1 || record.reblog !== null ? null : record;
}

async function localNote(c: Context<Federated>, username: string, id: string, signed: boolean) {
  const record = await readableNote(c, id, "id", signed);
  return record?.account.username.toLowerCase() === username.toLowerCase() ? record : null;
}

async function note(c: Context<Federated>, username: string, id: string): Promise<Response> {
  const record = await localNote(c, username, id, true);
  return record === null ? notFound(c) : activityJson(noteDocument(record));
}

export function registerFederationRoutes(app: Hono<Federated>): void {
  const param = (c: Context<Federated>, name: string) => c.req.param(name) ?? "";
  type AccountHandler = (c: Context<Federated>, site: Site, account: StoredAccount) => Response | Promise<Response>;
  const forAccount = (handler: AccountHandler) =>
    served(async (c, site) => {
      const found = await coreStore(c.env).account("username", param(c, "username"));
      return found === null ? notFound(c) : handler(c, site, found);
    });

  app.get(
    "/.well-known/webfinger",
    served(async (c, { domain }) => {
      const resource = c.req.query("resource") ?? "";
      // RFC 7033 section 4.2: a request that names no resource is a bad one, not one for a resource nobody has.
      if (resource === "") {
        return c.json({ error: "The resource parameter is missing" }, 400);
      }
      if (resource.toLowerCase() === `acct:${domain}@${domain}` || resource === instanceActorUri(domain)) {
        return webfinger(c, domain, instanceActorUri(domain), `https://${domain}/about`, domain);
      }
      const username = resourceUsername(resource, domain);
      const found = username === null ? null : await coreStore(c.env).account("username", username);
      return found === null ? notFound(c) : webfinger(c, found.username, found.uri, found.url, domain);
    }),
  );

  app.get(
    "/.well-known/host-meta",
    served((c, { domain }) =>
      c.body(
        `<?xml version="1.0" encoding="UTF-8"?>\n<XRD xmlns="http://docs.oasis-open.org/ns/xri/xrd-1.0">\n` +
          `  <Link rel="lrdd" template="https://${domain}/.well-known/webfinger?resource={uri}"/>\n</XRD>\n`,
        200,
        { "content-type": "application/xrd+xml; charset=utf-8" },
      ),
    ),
  );

  app.get(
    "/.well-known/nodeinfo",
    served((c, { domain }) => c.json({ links: [{ rel: NODEINFO_SCHEMA, href: `https://${domain}/nodeinfo/2.1` }] })),
  );

  app.get(
    "/nodeinfo/2.1",
    served((c, { state }) => {
      const users = state.members.length;
      return c.json(
        {
          version: "2.1",
          software: { name: "kopje", version: PACKAGE_VERSION, repository: SOFTWARE_REPOSITORY },
          protocols: ["activitypub"],
          services: { inbound: [], outbound: [] },
          openRegistrations: false,
          usage: { users: { total: users, activeMonth: users, activeHalfyear: users }, localPosts: state.statuses },
          metadata: {},
        },
        200,
        { "content-type": `application/json; profile="${NODEINFO_SCHEMA}#"` },
      );
    }),
  );

  app.get(
    "/ap/actor",
    served(async (c, { domain, state }) => {
      let publicKeyPem = state.config.instance_pubkey_pem;
      if (publicKeyPem === null && (await signerFor(c.env, null)) !== null) {
        publicKeyPem = (await coreStore(c.env).instance()).config.instance_pubkey_pem;
      }
      return publicKeyPem === null
        ? c.json({ error: "This server has no signing key" }, 503)
        : activityJson(instanceActorDocument(domain, publicKeyPem));
    }),
  );
  app.get(
    "/ap/actor/outbox",
    served((_c, { domain }) => activityJson(collectionDocument(`${instanceActorUri(domain)}/outbox`, 0, false))),
  );

  // The id the Emoji tags of this server's documents name.
  app.get(
    "/ap/emojis/:shortcode",
    served((c, { domain, state }) => {
      const emoji = localEmojis(state.config).find(({ shortcode }) => shortcode === param(c, "shortcode"));
      const url = emoji === undefined ? null : mediaUrl(domain, emoji.storage_key);
      return emoji === undefined || url === null ? notFound(c) : activityJson(emojiDocument({ ...emoji, url }));
    }),
  );

  // Kopje 0.10 named the shared inbox /inbox; other servers that cached a local actor before 0.11 still post there.
  app.post("/inbox", served(receiveActivity));
  app.post("/ap/inbox", served(receiveActivity));
  app.post("/ap/users/:username/inbox", forAccount(receiveActivity));

  app.get(
    "/ap/users/:username",
    forAccount((_c, { domain }, found) => activityJson(actorDocument(found, domain))),
  );
  app.get(
    "/ap/users/:username/outbox",
    forAccount((c, _site, found) => outbox(c, found)),
  );
  app.get(
    "/ap/users/:username/followers",
    forAccount((c, _site, found) => followCollection(c, found, "followers")),
  );
  app.get(
    "/ap/users/:username/following",
    forAccount((c, _site, found) => followCollection(c, found, "following")),
  );

  app.get(
    "/ap/users/:username/quote_authorizations/:stamp{[0-9a-f]+}",
    forAccount(async (c, _site, found) => {
      const stampUri = `${found.uri}/quote_authorizations/${param(c, "stamp")}`;
      const stamp = await coreStore(c.env).stampedQuote(stampUri);
      return stamp === null ? notFound(c) : activityJson(quoteAuthorizationDocument(stamp));
    }),
  );

  app.get(
    "/ap/users/:username/statuses/:id{[0-9]+}",
    served((c) => note(c, param(c, "username"), param(c, "id"))),
  );
  app.get(
    "/ap/users/:username/statuses/:id{[0-9]+}/replies",
    served(async (c) => {
      const record = await localNote(c, param(c, "username"), param(c, "id"), false);
      if (record === null) {
        return notFound(c);
      }
      const { statuses } = await timelineOf(c, { kind: "replies", statusId: record.id }, null);
      const replies = statuses.map((status) => status.uri);
      return activityJson(repliesDocument(record, replies));
    }),
  );

  // Kopje 0.10 named a local status /ap/o/<uuid>; one imported from it keeps that URI as its id.
  app.get(
    "/ap/o/:id",
    served(async (c, { domain }) => {
      const record = await readableNote(c, `https://${domain}/ap/o/${param(c, "id")}`, "uri", true);
      return record === null ? notFound(c) : activityJson(noteDocument(record));
    }),
  );

  // A profile's and a status's own URLs answer with their ActivityPub documents when asked for one.
  app.get("/:handle{@[^/@]+}", (c, next) =>
    acceptsActivityPub(c.req.header("accept"))
      ? served((context, site) => actor(context, site, c.req.param("handle").slice(1)))(c)
      : next(),
  );
  app.get("/:handle{@[^/@]+}/:id{[0-9]{1,19}}", (c, next) =>
    acceptsActivityPub(c.req.header("accept"))
      ? served((context) => note(context, c.req.param("handle").slice(1), c.req.param("id")))(c)
      : next(),
  );
}
