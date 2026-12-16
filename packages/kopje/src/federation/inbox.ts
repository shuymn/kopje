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
  QuoteRequest,
  Reject,
  Undo,
  Update,
} from "@fedify/vocab";
import type { Context } from "hono";

import { cardCrawl, linkCheck } from "../core/links";
import type { InboundActivity, InboundOutcome, RemoteNote, StoredAccount } from "../core/model";
import { type QuoteCheck, quoteCheck } from "../core/quotes";
import { coreStore } from "../db/core-store";
import { sameOrigin } from "../platform/http-url";
import { readBoundedBytes } from "../platform/safe-fetch";
import { queueCrawls } from "./crawl";
import { deliverFollow } from "./delivery";
import { federateState } from "./fanout";
import { cachedKeys, instanceLoader } from "./loader";
import { remoteNoteOf } from "./notes";
import { deliverQuoteAnswer } from "./quotes";
import { fetchActor, keyOwner, remoteAccountOf, resolveRemote } from "./remote";
import { hrefOf, optionsOf, publicAudience, textOf } from "./vocab";

// The inbox pipeline: the edge gate here (size, signature, actor and origin), the pure reducers and the atomic commit
// in CoreStore (commitActivity), and the side effects through the Queue (deliverFollow, federateState,
// deliverQuoteAnswer, queueCrawls).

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

// The note or the Question an activity carries, when the activity's own actor wrote it on its own origin. `source`
// is the note's JSON as its server wrote it.
async function ownNote(object: unknown, source: unknown, named: Named, gate: Gate): Promise<RemoteNote | null> {
  const { author, loader, domain } = gate;
  if (!(object instanceof Note || object instanceof Question) || author === null) {
    return null;
  }
  if (hrefOf(object.attributionId) !== named.actorUri || !sameOrigin(hrefOf(object.id), named.actorUri)) {
    return null;
  }
  return remoteNoteOf(object, { loader, domain, followersUri: author.followers_uri, at: Date.now(), source });
}

// A Create's or an Update's note. Its name is the choice it votes for when it answers a poll.
async function noteChange(
  activity: Create | Update,
  named: Named,
  gate: Gate,
  change: "create" | "update",
): Promise<InboundActivity | null> {
  const object = await activity.getObject(optionsOf(gate.loader));
  const note = await ownNote(object, (gate.source as { object?: unknown } | null)?.object, named, gate);
  const choice = object === null ? null : textOf(object.name) || null;
  return note === null ? null : { ...named, kind: "note", change, note, choice };
}

async function documentAt(uri: string, loader: DocumentLoader): Promise<unknown> {
  try {
    return (await loader(uri)).document;
  } catch {
    return null;
  }
}

function isQuoteRequest(activity: Activity, source: unknown): boolean {
  return activity instanceof QuoteRequest || (source as { type?: unknown } | null)?.type === "QuoteRequest";
}

async function quoteRequest(
  activity: Activity,
  named: Named,
  targetUri: string,
  gate: Gate,
): Promise<InboundActivity | null> {
  const reference = (gate.source as { instrument?: unknown } | null)?.instrument;
  const embedded = typeof reference !== "string";
  const source = embedded ? reference : await documentAt(reference, gate.loader);
  const note = await ownNote(await activity.getInstrument(optionsOf(gate.loader)), source, named, gate);
  return note === null ? null : { ...named, kind: "quote-request", targetUri, note };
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
  if (isQuoteRequest(activity, gate.source)) {
    return quoteRequest(activity, named, objectUri, gate);
  }
  if (activity instanceof Follow) {
    return { ...named, kind: "follow", targetUri: objectUri };
  }
  if (activity instanceof Accept) {
    return { ...named, kind: "accept", objectUri, resultUri: hrefOf(activity.resultId) };
  }
  if (activity instanceof Reject) {
    return { ...named, kind: "reject", objectUri, resultUri: null };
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

async function tellOf(env: Env, domain: string, inbound: InboundActivity, outcome: InboundOutcome): Promise<void> {
  for (const follow of outcome.follows) {
    await deliverFollow(env, follow);
  }
  if (outcome.tallied !== null) {
    await federateState(env, outcome.tallied);
  }
  await deliverQuoteAnswer(env, outcome.quoteAnswer);
  const { account, status } = outcome.stored;
  const stampUri = inbound.kind === "note" ? inbound.note.quote.stampUri : null;
  const claimed: QuoteCheck | null =
    outcome.quoteClaim === null ? null : { kind: "verify-quote", domain, ...outcome.quoteClaim };
  await queueCrawls(env, linkCheck(account), cardCrawl(status, domain), quoteCheck(status, stampUri, domain), claimed);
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
  if (inbound !== null) {
    await tellOf(c.env, domain, inbound, await coreStore(c.env).commitActivity(inbound));
  }
  return c.body(null, 202);
}
