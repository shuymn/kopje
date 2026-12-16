import type { DocumentLoader } from "@fedify/fedify/runtime";
import { verifyRequest } from "@fedify/fedify/sig";
import { Accept, Activity, Delete, Follow, isActor, Reject, Undo, Update } from "@fedify/vocab";
import type { Context } from "hono";

import type { InboundActivity } from "../core/model";
import { coreStore } from "../db/core-store";
import { sameOrigin } from "../platform/http-url";
import { readBoundedBytes } from "../platform/safe-fetch";
import { deliverFollow } from "./delivery";
import { cachedKeys, instanceLoader } from "./loader";
import { hrefOf, keyOwner, remoteAccountOf } from "./remote";

// The inbox pipeline: the edge gate here (size, signature, actor and origin), the pure reducers and the atomic commit
// in CoreStore (commitActivity), and the side effects through the Queue (deliverFollow).

const MAX_INBOX_BYTES = 256 * 1024;

type Federated = { Bindings: Env };

async function inboundOf(activity: Activity, loader: DocumentLoader): Promise<InboundActivity | null> {
  const id = hrefOf(activity.id);
  const actorUri = hrefOf(activity.actorId);
  const objectUri = hrefOf(activity.objectId);
  if (id === null || actorUri === null || objectUri === null) {
    return null;
  }
  if (activity instanceof Follow) {
    return { id, actorUri, kind: "follow", targetUri: objectUri };
  }
  if (activity instanceof Accept) {
    return { id, actorUri, kind: "accept", followUri: objectUri };
  }
  if (activity instanceof Reject) {
    return { id, actorUri, kind: "reject", followUri: objectUri };
  }
  if (activity instanceof Undo) {
    return { id, actorUri, kind: "undo", followUri: objectUri };
  }
  if (activity instanceof Delete) {
    return { id, actorUri, kind: "delete", targetUri: objectUri };
  }
  if (!(activity instanceof Update) || objectUri !== actorUri) {
    return null;
  }
  const object = await activity.getObject({ documentLoader: loader, contextLoader: loader, suppressError: true });
  const account = isActor(object) ? await remoteAccountOf(object, loader, Date.now()) : null;
  return account === null ? null : { id, actorUri, kind: "update", account };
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
async function signedActivity(c: Context<Federated>, body: Body, loader: DocumentLoader): Promise<Activity | Response> {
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
    ? activity
    : c.json({ error: "The signature is not the activity's actor's" }, 403);
}

export async function receiveActivity(c: Context<Federated>): Promise<Response> {
  const body = await bodyOf(c);
  if (body instanceof Response) {
    return body;
  }
  const loader = instanceLoader(c.env);
  const activity = await signedActivity(c, body, loader);
  if (activity instanceof Response) {
    return activity;
  }
  const inbound = await inboundOf(activity, loader);
  if (inbound !== null) {
    await deliverFollow(c.env, await coreStore(c.env).commitActivity(inbound));
  }
  return c.body(null, 202);
}
