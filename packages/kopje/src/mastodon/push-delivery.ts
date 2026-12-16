import { base64url } from "jose";

import type { LiveEvent, NotificationRecord, NotificationType } from "../core/model";
import { coreStore } from "../db/core-store";
import { logInfo, logWarn } from "../platform/log";
import { safeFetch, SafeFetchError } from "../platform/safe-fetch";
import { remotePlainText } from "../security/html";
import {
  encryptPush,
  MAX_PUSH_PLAINTEXT,
  openPushToken,
  pushHeaders,
  type VapidKeys,
  vapidKeys,
  vapidToken,
} from "../security/web-push";
import { presentAccount } from "./presenters";

export type PushContent = {
  notification_id: string;
  notification_type: NotificationType;
  preferred_locale: "en";
  icon: string;
  title: string;
  body: string;
};

export type PushMessage = {
  kind: "web-push";
  domain: string;
  tokenHash: string;
  subscriptionId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  standard: boolean;
  tokenSealed: string;
  content: PushContent;
};

type NotificationEvent = Extract<LiveEvent, { event: "notification" }>;

const TITLES: Record<NotificationType, (name: string) => string> = {
  mention: (name) => `You were mentioned by ${name}`,
  status: (name) => `${name} just posted`,
  reblog: (name) => `${name} boosted your post`,
  favourite: (name) => `${name} favorited your post`,
  follow: (name) => `${name} is now following you`,
  follow_request: (name) => `Pending follower: ${name}`,
  poll: (name) => `A poll by ${name} has ended`,
  update: (name) => `${name} edited a post`,
  quote: (name) => `${name} quoted your post`,
  quoted_update: (name) => `${name} edited a post you quoted`,
};

const BODY_CHARACTERS = 140;
const OMISSION = "...";
const PUSH_TTL_SECONDS = 48 * 60 * 60;

function truncated(text: string): string {
  const characters = [...text];
  return characters.length <= BODY_CHARACTERS
    ? text
    : `${characters.slice(0, BODY_CHARACTERS - OMISSION.length).join("")}${OMISSION}`;
}

function bodyOf({ account, status }: NotificationRecord): string {
  const target = status?.reblog ?? status;
  if (target === null) {
    return truncated(account.is_local === 1 ? account.bio_raw : remotePlainText(account.bio_html));
  }
  if (target.spoiler_text !== "") {
    return truncated(target.spoiler_text);
  }
  return truncated(target.is_local === 1 ? target.content_raw : remotePlainText(target.content_html));
}

function pushContent(notification: NotificationRecord, domain: string): PushContent {
  const { account } = notification;
  const name = account.display_name === "" ? account.username : account.display_name;
  return {
    notification_id: notification.id,
    notification_type: notification.type,
    preferred_locale: "en",
    icon: presentAccount(account, domain).avatar_static,
    title: TITLES[notification.type](name),
    body: bodyOf(notification),
  };
}

export async function queuePushes(env: Env, domain: string, events: readonly NotificationEvent[]): Promise<void> {
  if (events.length === 0 || vapidKeys(env.VAPID_JWK) === null) {
    return;
  }
  const store = coreStore(env);
  for (const { accountId, notification } of events) {
    const wanted = { type: notification.type, actorId: notification.account.id };
    const targets = await store.pushTargets(accountId, wanted);
    if (targets.length === 0) {
      continue;
    }
    const content = pushContent(notification, domain);
    for (const { tokenHash, subscription } of targets) {
      const message: PushMessage = {
        kind: "web-push",
        domain,
        tokenHash,
        subscriptionId: subscription.id,
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
        standard: subscription.standard,
        tokenSealed: subscription.token_sealed,
        content,
      };
      await env.QUEUE.send(message);
    }
  }
}

const STRING_FIELDS = ["domain", "tokenHash", "subscriptionId", "endpoint", "p256dh", "auth", "tokenSealed"] as const;

export function isPushMessage(body: unknown): body is PushMessage {
  const message = body as Partial<PushMessage> | null;
  return (
    message?.kind === "web-push" &&
    STRING_FIELDS.every((field) => typeof message[field] === "string") &&
    typeof message.standard === "boolean" &&
    typeof message.content === "object" &&
    message.content !== null
  );
}

export function pushPlaintext(accessToken: string, content: PushContent): Uint8Array {
  const bytesOf = (payload: PushContent) =>
    new TextEncoder().encode(JSON.stringify({ access_token: accessToken, ...payload }));
  const whole = bytesOf(content);
  if (whole.length <= MAX_PUSH_PLAINTEXT) {
    return whole;
  }
  const bare: PushContent = { ...content, icon: "" };
  let title = [...bare.title];
  let bytes = bytesOf(bare);
  while (bytes.length > MAX_PUSH_PLAINTEXT && title.length > 0) {
    title = title.slice(0, Math.floor(title.length / 2));
    bytes = bytesOf({ ...bare, title: title.join("") });
  }
  return bytes;
}

type Attempt = "sent" | "retry" | "gone";

async function attempt(message: PushMessage, vapid: VapidKeys, accessToken: string): Promise<Attempt> {
  const url = URL.parse(message.endpoint);
  if (url === null) {
    return "gone";
  }
  const encoding = message.standard ? "aes128gcm" : "aesgcm";
  const keys = { p256dh: base64url.decode(message.p256dh), auth: base64url.decode(message.auth) };
  const encrypted = await encryptPush(pushPlaintext(accessToken, message.content), keys, encoding);
  const token = await vapidToken(vapid.jwk, url.origin, `https://${message.domain}/`, Date.now());
  const headers = {
    ...pushHeaders(encoding, encrypted, { token, publicKey: vapid.publicKey }),
    "content-type": "application/octet-stream",
    ttl: String(PUSH_TTL_SECONDS),
    urgency: "normal",
  };
  try {
    const response = await safeFetch(url, { method: "POST", maxRedirects: 0, headers, body: encrypted.body });
    await response.body?.cancel();
    const { status } = response;
    logInfo("kopje.push.answered", { host: url.host, status });
    if (status === 408 || status === 429 || status >= 500) {
      return "retry";
    }
    return status >= 400 ? "gone" : "sent";
  } catch (error) {
    const refused = error instanceof SafeFetchError;
    logWarn("kopje.push.failed", { host: url.host, refused });
    return refused ? "gone" : "retry";
  }
}

export async function deliverPush(env: Env, message: PushMessage): Promise<"ack" | "retry"> {
  const vapid = vapidKeys(env.VAPID_JWK);
  const accessToken = vapid === null ? null : await openPushToken(vapid.jwk, message.tokenHash, message.tokenSealed);
  if (vapid === null || accessToken === null) {
    return "ack";
  }
  const outcome = await attempt(message, vapid, accessToken);
  if (outcome === "gone") {
    const { tokenHash, subscriptionId } = message;
    await coreStore(env).pushSubscription({ kind: "remove", tokenHash, onlyId: subscriptionId });
  }
  return outcome === "retry" ? "retry" : "ack";
}
