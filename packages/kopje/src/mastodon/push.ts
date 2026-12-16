import type { Context, Hono } from "hono";
import { base64url } from "jose";

import {
  PUSH_ALERT_TYPES,
  PUSH_POLICIES,
  type PushClientKeys,
  type PushData,
  type PushPolicy,
  type StoredPush,
} from "../core/push";
import { coreStore } from "../db/core-store";
import { WEB_URL_LIMIT, webUrl } from "../platform/http-url";
import { AUTH_SECRET_LENGTH, importClientKey, sealPushToken, vapidKeys, type VapidKeys } from "../security/web-push";
import { type Api, flag, formFields, notFoundJson, userFor } from "./http";
import type { WebPushSubscription } from "./types";

const PATH = "/api/v1/push/subscription";

type Refusal = { status: 400 | 422; error: string };

const MISSING: Refusal = { status: 400, error: "param is missing or the value is empty or invalid: subscription" };
const invalid = (what: string): Refusal => ({ status: 422, error: `Validation failed: ${what}` });
const refusedJson = (c: Context<Api>, refusal: Refusal) => c.json({ error: refusal.error }, refusal.status);

function presentPush(subscription: StoredPush, vapid: VapidKeys): WebPushSubscription {
  const { id, endpoint, standard, alerts, policy } = subscription;
  return { id, endpoint, standard, alerts, policy, server_key: vapid.publicKey };
}

// Clients send keys in either base64 alphabet, padded or not.
function decodeKey(value: string): Uint8Array | null {
  try {
    return base64url.decode(value.replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_"));
  } catch {
    return null;
  }
}

function endpointOf(value: string): string | null {
  if (value.length > WEB_URL_LIMIT || value.includes("#")) {
    return null;
  }
  const url = webUrl(value);
  return typeof url === "string" ? null : url.href;
}

async function subscriptionTarget(
  form: Record<string, string>,
): Promise<{ endpoint: string; keys: PushClientKeys } | Refusal> {
  const given = form["subscription[endpoint]"] ?? "";
  const p256dh = form["subscription[keys][p256dh]"] ?? "";
  const auth = form["subscription[keys][auth]"] ?? "";
  if (given === "" || p256dh === "" || auth === "") {
    return MISSING;
  }
  const endpoint = endpointOf(given);
  if (endpoint === null) {
    return invalid("Endpoint is invalid");
  }
  const key = decodeKey(p256dh);
  if (key === null || (await importClientKey(key)) === null) {
    return invalid("Key p256dh is invalid");
  }
  const secret = decodeKey(auth);
  if (secret?.length !== AUTH_SECRET_LENGTH) {
    return invalid("Key auth is invalid");
  }
  return { endpoint, keys: { p256dh: base64url.encode(key), auth: base64url.encode(secret) } };
}

function pushData(form: Record<string, string>): PushData | Refusal {
  const alerts: Record<string, boolean> = {};
  for (const type of PUSH_ALERT_TYPES) {
    const value = form[`data[alerts][${type}]`];
    if (value !== undefined && value !== "") {
      alerts[type] = flag(value);
    }
  }
  const policy = form["data[policy]"] ?? "";
  if (policy === "") {
    return { alerts, policy: "all" };
  }
  return (PUSH_POLICIES as readonly string[]).includes(policy)
    ? { alerts, policy: policy as PushPolicy }
    : invalid("Policy is not included in the list");
}

export function registerPushRoutes(api: Hono<Api>): void {
  api.post(PATH, async (c) => {
    const user = await userFor(c, "push");
    if (user instanceof Response) {
      return user;
    }
    const vapid = vapidKeys(c.env.VAPID_JWK);
    if (vapid === null) {
      return notFoundJson(c);
    }
    const form = await formFields(c);
    const target = await subscriptionTarget(form);
    if ("error" in target) {
      return refusedJson(c, target);
    }
    const data = pushData(form);
    if ("error" in data) {
      return refusedJson(c, data);
    }
    const { tokenHash } = user;
    const subscription = {
      ...target,
      ...data,
      standard: flag(form["subscription[standard]"]),
      token_sealed: await sealPushToken(vapid.jwk, tokenHash, user.token),
    };
    const saved = await coreStore(c.env).pushSubscription({ kind: "create", tokenHash, subscription });
    return saved === null ? notFoundJson(c) : c.json(presentPush(saved, vapid));
  });

  api.get(PATH, async (c) => {
    const user = await userFor(c, "push");
    if (user instanceof Response) {
      return user;
    }
    const vapid = vapidKeys(c.env.VAPID_JWK);
    const subscription =
      vapid === null ? null : await coreStore(c.env).pushSubscription({ kind: "read", tokenHash: user.tokenHash });
    return vapid === null || subscription === null ? notFoundJson(c) : c.json(presentPush(subscription, vapid));
  });

  api.put(PATH, async (c) => {
    const user = await userFor(c, "push");
    if (user instanceof Response) {
      return user;
    }
    const vapid = vapidKeys(c.env.VAPID_JWK);
    if (vapid === null) {
      return notFoundJson(c);
    }
    const data = pushData(await formFields(c));
    if ("error" in data) {
      return refusedJson(c, data);
    }
    const updated = await coreStore(c.env).pushSubscription({ kind: "update", tokenHash: user.tokenHash, data });
    return updated === null ? notFoundJson(c) : c.json(presentPush(updated, vapid));
  });

  api.delete(PATH, async (c) => {
    const user = await userFor(c, "push");
    if (user instanceof Response) {
      return user;
    }
    await coreStore(c.env).pushSubscription({ kind: "remove", tokenHash: user.tokenHash, onlyId: null });
    return c.json({});
  });
}
