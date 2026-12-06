import { isActivityPubMediaType, parseMediaType } from "../platform/media-type";

// Shared with the cutover's maintenance worker, which must refuse and spool exactly the same requests.

export const INBOX_ROUTES = ["/inbox", "/ap/users/:username/inbox", "/actor/inbox"];

const PERSONAL_INBOX = /^\/ap\/users\/([^/]+)\/inbox$/;

// As written: Hono does not decode it either.
export function inboxRecipient(path: string): string | null {
  return PERSONAL_INBOX.exec(path)?.[1] ?? null;
}

export type InboxPrecheck = "ok" | "not-found" | "unsupported-media-type";

// ID-8: the body is declared as ActivityStreams.
export function activityStreamsRequest(request: Request): boolean {
  const media = parseMediaType(request.headers.get("content-type") ?? "");
  return media !== null && isActivityPubMediaType(media);
}

// ID-5, ID-8.
export async function precheckInboxRequest(
  request: Request,
  ownerExists: (username: string) => Promise<boolean>,
): Promise<InboxPrecheck> {
  if (!activityStreamsRequest(request)) {
    return "unsupported-media-type";
  }
  const username = inboxRecipient(new URL(request.url).pathname);
  if (username === null) {
    return "ok";
  }
  return (await ownerExists(username)) ? "ok" : "not-found";
}

const KEY_ID_LIMIT = 2048;
const CAVAGE_KEY_ID = /(?:^|,)\s*keyId\s*=\s*"([^"]*)"/i;
const RFC9421_KEY_ID = /;\s*keyid\s*=\s*"([^"]*)"/i;

function signatureKeyUrl(headers: Headers): URL | null {
  const signature = headers.get("signature");
  if (signature === null) {
    return null;
  }
  const input = headers.get("signature-input");
  const keyId = (input === null ? CAVAGE_KEY_ID.exec(signature) : RFC9421_KEY_ID.exec(input))?.[1];
  if (keyId === undefined || keyId.length === 0 || keyId.length > KEY_ID_LIMIT) {
    return null;
  }
  try {
    return new URL(keyId);
  } catch {
    return null;
  }
}

// Only a hint: Fedify parses the signature itself, so a different reading costs one key lookup, never a wrong key.
export function signatureKeyId(headers: Headers): string | null {
  const href = signatureKeyUrl(headers)?.href ?? null;
  return href !== null && href.length <= KEY_ID_LIMIT ? href : null;
}

// Only the shape: replay verifies the signature.
export function hasSignatureShape(headers: Headers): boolean {
  return signatureKeyUrl(headers)?.protocol === "https:";
}
