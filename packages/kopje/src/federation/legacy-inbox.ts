// The legacy Wildebeest consumer's InboxMessageBody, for a cutover rollback (docs/cutover-runbook.md). The legacy
// consumer drops a message whose activity actor is not its signer, so signerId is the verified key owner.

const LEGACY_INBOX_MESSAGE_TYPE = 1;

export type LegacyInboxMessage = {
  type: typeof LEGACY_INBOX_MESSAGE_TYPE;
  actorId: string;
  signerId: string;
  activity: Record<string, unknown>;
  userKEK: string;
  vapidKeys: unknown;
};

export function legacyInboxMessage(input: {
  activity: Record<string, unknown>;
  recipient: string;
  signer: string;
  userKek: string;
  vapidKeys: unknown;
}): LegacyInboxMessage {
  return {
    type: LEGACY_INBOX_MESSAGE_TYPE,
    actorId: input.recipient,
    signerId: input.signer,
    activity: input.activity,
    userKEK: input.userKek,
    vapidKeys: input.vapidKeys,
  };
}

const PERSONAL_INBOX = /^\/ap\/users\/([^/]+)\/inbox$/;
const LOCAL_ACTOR = /^\/ap\/users\/[^/]+$/;

// Legacy acknowledges a message to a nonexistent recipient without applying it, so the recipient is always one of
// `accounts` (from the operator's snapshot, never the request); null: none.
export function legacyRecipient(
  path: string,
  activity: Record<string, unknown>,
  domain: string,
  accounts: ReadonlySet<string>,
  fallback: string | null,
): string | null {
  const origin = `https://${domain}`;
  const actor = (username: string) => `${origin}/ap/users/${username}`;
  const personal = PERSONAL_INBOX.exec(path)?.[1];
  if (personal !== undefined) {
    return accounts.has(personal) ? actor(personal) : null;
  }
  const object = activity.object;
  const candidates = [
    ...["to", "cc", "bto", "bcc", "audience"].flatMap((field) => listOf(activity[field])),
    ...listOf(object),
    ...(isObject(object) ? listOf(object.attributedTo) : []),
    ...listOf(activity.target),
  ];
  for (const candidate of candidates) {
    if (isLocalActor(candidate, origin)) {
      const username = new URL(candidate).pathname.slice("/ap/users/".length);
      if (accounts.has(username)) {
        return actor(username);
      }
    }
  }
  return fallback !== null && accounts.has(fallback) ? actor(fallback) : null;
}

function isLocalActor(uri: string, origin: string): boolean {
  try {
    const url = new URL(uri);
    return url.origin === origin && LOCAL_ACTOR.test(url.pathname) && url.search === "" && url.hash === "";
  } catch {
    return false;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function listOf(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  return values.flatMap((item) => {
    if (typeof item === "string") {
      return [item];
    }
    return isObject(item) && typeof item.id === "string" ? [item.id] : [];
  });
}
