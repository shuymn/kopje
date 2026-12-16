import type { DocumentLoader } from "@fedify/fedify/runtime";
import { verifyRequest } from "@fedify/fedify/sig";
import {
  Accept,
  Activity,
  Announce,
  Block,
  Create,
  Delete,
  Follow,
  isActor,
  Like,
  Move,
  Note,
  Question,
  Reject,
  Undo,
  Update,
} from "@fedify/vocab";
import type { Context } from "hono";

import { cardCrawl, linkCheck } from "../core/links";
import type { InboundActivity, StoredAccount } from "../core/model";
import { coreStore } from "../db/core-store";
import { sameOrigin } from "../platform/http-url";
import { readBoundedBytes } from "../platform/safe-fetch";
import { queueCrawls } from "./crawl";
import { deliverFollow } from "./delivery";
import { federateTally } from "./fanout";
import { cachedKeys, instanceLoader } from "./loader";
import { remoteNoteOf } from "./notes";
import { fetchActor, keyOwner, remoteAccountOf, resolveRemote } from "./remote";
import { hrefOf, optionsOf, publicAudience, textOf } from "./vocab";

// The inbox pipeline: the edge gate here (size, signature, actor and origin), the pure reducers and the atomic commit
// in CoreStore (commitActivity), and the side effects through the Queue (deliverFollow, federateTally).

const MAX_INBOX_BYTES = 256 * 1024;

type Federated = { Bindings: Env };

// What the gate knows of a signed activity: `author` is its actor as CoreStore caches it, null once it was deleted,
// and `source` the activity's JSON as it was sent.
type Gate = { env: Env; loader: DocumentLoader; domain: string; author: StoredAccount | null; source: unknown };
type Named = { id: string; actorUri: string };

async function actorUpdate(activity: Update, named: Named, gate: Gate): Promise<InboundActivity | null> {
  const object = await activity.getObject(optionsOf(gate.loader));
  const account = isActor(object) ? await remoteAccountOf(object, gate.loader, Date.now()) : null;
  return account === null ? null : { ...named, kind: "update", account };
}

// The note or the Question a Create or an Update carries, when the activity's own actor wrote it on its own origin.
// Its name is the choice it votes for when it answers a poll.
async function noteChange(
  activity: Create | Update,
  named: Named,
  gate: Gate,
  change: "create" | "update",
): Promise<InboundActivity | null> {
  const object = await activity.getObject(optionsOf(gate.loader));
  const { author } = gate;
  if (!(object instanceof Note || object instanceof Question) || author === null) {
    return null;
  }
  if (hrefOf(object.attributionId) !== named.actorUri || !sameOrigin(hrefOf(object.id), named.actorUri)) {
    return null;
  }
  const { loader, domain } = gate;
  const source = (gate.source as { object?: unknown } | null)?.object;
  const note = await remoteNoteOf(object, {
    loader,
    domain,
    followersUri: author.followers_uri,
    at: Date.now(),
    source,
  });
  return note === null ? null : { ...named, kind: "note", change, note, choice: textOf(object.name) || null };
}

// A boost of a public or unlisted audience. The status it boosts is fetched first when CoreStore does not hold it.
async function boost(activity: Announce, named: Named, targetUri: string, gate: Gate): Promise<InboundActivity | null> {
  const visibility = publicAudience(activity);
  if (visibility === null) {
    return null;
  }
  if ((await coreStore(gate.env).status(targetUri, null, "uri")) === null) {
    await resolveRemote(gate.env, targetUri, gate.domain, null);
  }
  return { ...named, kind: "announce", targetUri, visibility };
}

// The account a Move's actor says it moved to (its `target`, or its `object` when it names none), fetched anew: only
// that account's own list of aliases can confirm the move.
async function move(activity: Move, named: Named, objectUri: string, gate: Gate): Promise<InboundActivity | null> {
  const target = await fetchActor(hrefOf(activity.targetId) ?? objectUri, gate.loader, gate.domain);
  return target === null ? null : { ...named, kind: "move", target };
}

async function inboundOf(activity: Activity, gate: Gate): Promise<InboundActivity | null> {
  const id = hrefOf(activity.id);
  const actorUri = hrefOf(activity.actorId);
  const objectUri = hrefOf(activity.objectId);
  if (id === null || actorUri === null || objectUri === null) {
    return null;
  }
  const named = { id, actorUri };
  if (activity instanceof Follow) {
    return { ...named, kind: "follow", targetUri: objectUri };
  }
  if (activity instanceof Accept) {
    return { ...named, kind: "accept", objectUri };
  }
  if (activity instanceof Reject) {
    return { ...named, kind: "reject", objectUri };
  }
  if (activity instanceof Undo) {
    return { ...named, kind: "undo", objectUri };
  }
  if (activity instanceof Delete) {
    return { ...named, kind: "delete", targetUri: objectUri };
  }
  if (activity instanceof Like) {
    return { ...named, kind: "like", targetUri: objectUri };
  }
  if (activity instanceof Block) {
    return { ...named, kind: "block", targetUri: objectUri };
  }
  if (activity instanceof Move) {
    return move(activity, named, objectUri, gate);
  }
  if (activity instanceof Announce) {
    return boost(activity, named, objectUri, gate);
  }
  if (activity instanceof Create) {
    return noteChange(activity, named, gate, "create");
  }
  if (activity instanceof Update) {
    return objectUri === actorUri ? actorUpdate(activity, named, gate) : noteChange(activity, named, gate, "update");
  }
  return null;
}

// A server announces a deleted actor to every server it knows. One this server never cached has a key nobody can
// fetch any more and nothing here to delete, so it is accepted instead of being sent again.
async function isUnknownActorDelete(env: Env, json: unknown): Promise<boolean> {
  const { type, actor } = (json ?? {}) as { type?: unknown; actor?: unknown };
  return type === "Delete" && typeof actor === "string" && (await coreStore(env).account("uri", actor)) === null;
}

type Body = { bytes: Uint8Array; json: unknown };

async function bodyOf(c: Context<Federated>): Promise<Body | Response> {
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBytes(c.req.raw, MAX_INBOX_BYTES);
  } catch {
    return c.json({ error: "Payload too large" }, 413);
  }
  try {
    return { bytes, json: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
}

// The activity of a request its own actor signed: the key is one the actor's document names, and the activity's id
// is on the actor's origin.
type Signed = { activity: Activity; author: StoredAccount | null };

async function signedActivity(c: Context<Federated>, body: Body, loader: DocumentLoader): Promise<Signed | Response> {
  const signed = new Request(c.req.url, { method: "POST", headers: c.req.raw.headers, body: body.bytes });
  const key = await verifyRequest(signed, {
    documentLoader: loader,
    contextLoader: loader,
    keyCache: cachedKeys(c.env),
  });
  const signer = key === null ? null : await keyOwner(c.env, key, loader);
  if (signer === null) {
    return (await isUnknownActorDelete(c.env, body.json))
      ? c.body(null, 202)
      : c.json({ error: "Signature verification failed" }, 401);
  }
  let activity: Activity;
  try {
    activity = await Activity.fromJsonLd(body.json, { documentLoader: loader, contextLoader: loader });
  } catch {
    return c.json({ error: "Not an activity" }, 400);
  }
  return signer.uri === hrefOf(activity.actorId) && sameOrigin(hrefOf(activity.id), signer.uri)
    ? { activity, author: signer.account }
    : c.json({ error: "The signature is not the activity's actor's" }, 403);
}

export async function receiveActivity(c: Context<Federated>, { domain }: { domain: string }): Promise<Response> {
  const body = await bodyOf(c);
  if (body instanceof Response) {
    return body;
  }
  const loader = instanceLoader(c.env);
  const signed = await signedActivity(c, body, loader);
  if (signed instanceof Response) {
    return signed;
  }
  const gate = { env: c.env, loader, domain, author: signed.author, source: body.json };
  const inbound = await inboundOf(signed.activity, gate);
  const outcome = inbound === null ? null : await coreStore(c.env).commitActivity(inbound);
  for (const follow of outcome?.follows ?? []) {
    await deliverFollow(c.env, follow);
  }
  if (outcome !== null && outcome.tallied !== null) {
    await federateTally(c.env, outcome.tallied);
  }
  if (outcome !== null) {
    await queueCrawls(c.env, linkCheck(outcome.stored.account), cardCrawl(outcome.stored.status, domain));
  }
  return c.body(null, 202);
}
