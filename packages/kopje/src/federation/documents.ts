import type { FollowOutcome, StatusRecord, StoredAccount } from "../core/model";
import { profileFieldHtml } from "../security/html";

// The JSON-LD documents this server serves and sends. Their shapes are fixed, so they are written as plain objects
// under the contexts below; documents other servers wrote are read through @fedify/vocab (remote.ts, inbox.ts).

export type Json = Record<string, unknown>;

export const AS_CONTEXT = "https://www.w3.org/ns/activitystreams";
export const AS_PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

const AP_TYPES = ["application/activity+json", "application/ld+json"];

const ACTOR_CONTEXT = [
  AS_CONTEXT,
  "https://w3id.org/security/v1",
  {
    manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
    toot: "http://joinmastodon.org/ns#",
    discoverable: "toot:discoverable",
    indexable: "toot:indexable",
    schema: "http://schema.org#",
    PropertyValue: "schema:PropertyValue",
    value: "schema:value",
  },
];

const NOTE_CONTEXT = [AS_CONTEXT, { sensitive: "as:sensitive", Hashtag: "as:Hashtag" }];

export function acceptsActivityPub(acceptHeader: string | null | undefined): boolean {
  if (!acceptHeader) {
    return false;
  }
  const lower = acceptHeader.toLowerCase();
  return AP_TYPES.some((type) => lower.includes(type));
}

const isoOf = (time: number) => new Date(time).toISOString();

export function localActorUri(domain: string, username: string): string {
  return `https://${domain}/ap/users/${username}`;
}

export function instanceActorUri(domain: string): string {
  return `https://${domain}/ap/actor`;
}

function publicKeyOf(actorUri: string, publicKeyPem: string | null): Json {
  return { id: `${actorUri}#main-key`, owner: actorUri, publicKeyPem };
}

export function actorDocument(account: StoredAccount, domain: string): Json {
  const { uri } = account;
  const fields = JSON.parse(account.fields_json) as { name: string; value: string }[];
  return {
    "@context": ACTOR_CONTEXT,
    id: uri,
    type: account.bot === 1 ? "Service" : "Person",
    preferredUsername: account.username,
    name: account.display_name,
    summary: account.bio_html,
    url: account.url,
    inbox: `${uri}/inbox`,
    outbox: `${uri}/outbox`,
    followers: `${uri}/followers`,
    following: `${uri}/following`,
    endpoints: { sharedInbox: `https://${domain}/ap/inbox` },
    manuallyApprovesFollowers: account.locked === 1,
    discoverable: account.discoverable === 1,
    indexable: account.indexable === 1,
    published: isoOf(account.created_at),
    publicKey: publicKeyOf(uri, account.public_key_pem),
    attachment: fields.map((field) => ({
      type: "PropertyValue",
      name: field.name,
      value: profileFieldHtml(field.value),
    })),
  };
}

// The actor outbound GETs are signed as, so no account's key vouches for a fetch no account asked for.
export function instanceActorDocument(domain: string, publicKeyPem: string): Json {
  const uri = instanceActorUri(domain);
  return {
    "@context": ACTOR_CONTEXT,
    id: uri,
    type: "Application",
    preferredUsername: domain,
    url: `https://${domain}/about`,
    inbox: `https://${domain}/ap/inbox`,
    outbox: `${uri}/outbox`,
    endpoints: { sharedInbox: `https://${domain}/ap/inbox` },
    manuallyApprovesFollowers: true,
    discoverable: false,
    indexable: false,
    publicKey: publicKeyOf(uri, publicKeyPem),
  };
}

type StoredMention = { username: string; url: string; acct: string };
type StoredTag = { name: string; url: string };

function mentionHref(mention: StoredMention, domain: string): string {
  return mention.acct.includes("@") ? mention.url : localActorUri(domain, mention.username);
}

function audienceOf(record: StatusRecord, mentioned: string[]): { to: string[]; cc: string[] } {
  const followers = `${record.account.uri}/followers`;
  switch (record.visibility) {
    case "public":
      return { to: [AS_PUBLIC], cc: [followers, ...mentioned] };
    case "unlisted":
      return { to: [followers], cc: [AS_PUBLIC, ...mentioned] };
    case "private":
      return { to: [followers, ...mentioned], cc: [] };
    case "direct":
      return { to: mentioned, cc: [] };
  }
}

function noteObject(record: StatusRecord, domain: string): Json {
  const mentions = JSON.parse(record.mentions_json) as StoredMention[];
  const tags = JSON.parse(record.tags_json) as StoredTag[];
  return {
    id: record.uri,
    type: "Note",
    attributedTo: record.account.uri,
    content: record.content_html,
    summary: record.spoiler_text === "" ? null : record.spoiler_text,
    sensitive: record.sensitive === 1,
    published: isoOf(record.created_at),
    ...(record.edited_at === null ? {} : { updated: isoOf(record.edited_at) }),
    url: record.url,
    inReplyTo: record.in_reply_to_uri,
    replies: record.replies_uri,
    ...audienceOf(
      record,
      mentions.map((mention) => mentionHref(mention, domain)),
    ),
    tag: [
      ...mentions.map((mention) => ({
        type: "Mention",
        href: mentionHref(mention, domain),
        name: `@${mention.acct}`,
      })),
      ...tags.map((tag) => ({ type: "Hashtag", href: tag.url, name: `#${tag.name}` })),
    ],
  };
}

export function noteDocument(record: StatusRecord, domain: string): Json {
  return { "@context": NOTE_CONTEXT, ...noteObject(record, domain) };
}

function createActivity(record: StatusRecord, domain: string): Json {
  const note = noteObject(record, domain);
  return {
    id: `${record.uri}/activity`,
    type: "Create",
    actor: record.account.uri,
    published: note.published,
    to: note.to,
    cc: note.cc,
    object: note,
  };
}

export function collectionDocument(id: string, totalItems: number, paged: boolean): Json {
  return {
    "@context": AS_CONTEXT,
    id,
    type: "OrderedCollection",
    totalItems,
    ...(paged ? { first: `${id}?page=true` } : {}),
  };
}

export function collectionPageDocument(pageId: string, partOf: string, items: unknown[], next: string | null): Json {
  return {
    "@context": NOTE_CONTEXT,
    id: pageId,
    type: "OrderedCollectionPage",
    partOf,
    orderedItems: items,
    ...(next === null ? {} : { next }),
  };
}

export function outboxItems(records: StatusRecord[], domain: string): Json[] {
  return records.map((record) => createActivity(record, domain));
}

export function repliesDocument(record: StatusRecord, replyUris: string[]): Json {
  return {
    "@context": AS_CONTEXT,
    id: record.replies_uri,
    type: "Collection",
    first: { type: "CollectionPage", partOf: record.replies_uri, items: replyUris },
  };
}

export type FollowDelivery = { sender: StoredAccount; recipient: StoredAccount; activity: Json };

// The activity one of a follow commit's sends stands for, from the party that sends it to the other.
export function followDelivery(outcome: FollowOutcome, send: FollowOutcome["sends"][number]): FollowDelivery {
  const { follower, target } = outcome;
  const follow = { id: send.followUri, type: "Follow", actor: follower.uri, object: target.uri };
  if (send.activity === "Follow") {
    return { sender: follower, recipient: target, activity: { "@context": AS_CONTEXT, ...follow } };
  }
  if (send.activity === "Undo") {
    const id = `${send.followUri}/undo`;
    const activity = { "@context": AS_CONTEXT, id, type: "Undo", actor: follower.uri, object: follow };
    return { sender: follower, recipient: target, activity };
  }
  const id = `${target.uri}#${send.activity.toLowerCase()}s/${encodeURIComponent(send.followUri)}`;
  const activity = { "@context": AS_CONTEXT, id, type: send.activity, actor: target.uri, object: follow };
  return { sender: target, recipient: follower, activity };
}
