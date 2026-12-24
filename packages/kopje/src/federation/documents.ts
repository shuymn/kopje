import type { FollowOutcome, MediaRow, StatusRecord, StatusRow, StoredAccount } from "../core/model";
import { isExpired, pollOf, type StoredPoll } from "../core/poll";
import { addressedMentions, currentMentions, type StoredEmoji } from "../core/stored";
import { isDistributable } from "../core/visibility";
import { mediaUrl, typeOfStoredKey } from "../platform/media-files";
import { profileFieldHtml } from "../security/html";
import { formatPublicKeyPem } from "../security/key-wrap";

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
    Emoji: "toot:Emoji",
    schema: "http://schema.org#",
    PropertyValue: "schema:PropertyValue",
    value: "schema:value",
  },
];

export const NOTE_CONTEXT = [
  AS_CONTEXT,
  {
    sensitive: "as:sensitive",
    Hashtag: "as:Hashtag",
    toot: "http://joinmastodon.org/ns#",
    blurhash: "toot:blurhash",
    focalPoint: { "@container": "@list", "@id": "toot:focalPoint" },
    Emoji: "toot:Emoji",
    votersCount: "toot:votersCount",
    gts: "https://gotosocial.org/ns#",
    interactionPolicy: { "@id": "gts:interactionPolicy", "@type": "@id" },
    canQuote: { "@id": "gts:canQuote", "@type": "@id" },
    automaticApproval: { "@id": "gts:automaticApproval", "@type": "@id" },
    manualApproval: { "@id": "gts:manualApproval", "@type": "@id" },
    quote: { "@id": "https://w3id.org/fep/044f#quote", "@type": "@id" },
    quoteAuthorization: { "@id": "https://w3id.org/fep/044f#quoteAuthorization", "@type": "@id" },
    quoteUri: "http://fedibird.com/ns#quoteUri",
    _misskey_quote: "https://misskey-hub.net/ns#_misskey_quote",
  },
];

export function acceptsActivityPub(acceptHeader: string | null | undefined): boolean {
  if (!acceptHeader) {
    return false;
  }
  const lower = acceptHeader.toLowerCase();
  return AP_TYPES.some((type) => lower.includes(type));
}

const isoOf = (time: number) => new Date(time).toISOString();

export function instanceActorUri(domain: string): string {
  return `https://${domain}/ap/actor`;
}

function publicKeyOf(actorUri: string, publicKeyPem: string | null): Json {
  return {
    id: `${actorUri}#main-key`,
    owner: actorUri,
    publicKeyPem: publicKeyPem === null ? null : formatPublicKeyPem(publicKeyPem),
  };
}

// An uploaded avatar or header as the actor's icon or image; none for an account that shows the defaults.
function profileImage(domain: string, storedKey: string | null): Json | null {
  return storedKey === null
    ? null
    : { type: "Image", mediaType: typeOfStoredKey(storedKey), url: mediaUrl(domain, storedKey) };
}

// One of this instance's custom emojis as a tag of the document that names it; `url` is its image under /media/.
export function emojiTag({ shortcode, url }: Pick<StoredEmoji, "shortcode" | "url">): Json {
  const { host, pathname } = new URL(url);
  return {
    id: `https://${host}/ap/emojis/${shortcode}`,
    type: "Emoji",
    name: `:${shortcode}:`,
    icon: { type: "Image", mediaType: typeOfStoredKey(pathname.replace("/media/", "")), url },
  };
}

export function emojiDocument(emoji: Pick<StoredEmoji, "shortcode" | "url">): Json {
  return { "@context": NOTE_CONTEXT, ...emojiTag(emoji) };
}

export function actorDocument(account: StoredAccount, domain: string): Json {
  const { uri } = account;
  const icon = profileImage(domain, account.avatar_key);
  const image = profileImage(domain, account.header_key);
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
    ...(icon === null ? {} : { icon }),
    ...(image === null ? {} : { image }),
    attachment: fields.map((field) => ({
      type: "PropertyValue",
      name: field.name,
      value: profileFieldHtml(field.value),
    })),
    tag: (JSON.parse(account.emojis_json) as StoredEmoji[]).map(emojiTag),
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

type StoredTag = { name: string; url: string };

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

type StoredMeta = { original?: { width?: number; height?: number }; focus?: { x: number; y: number } };

// A local status's attachment as Mastodon writes one: the file where /media/ serves it, with what is known of it.
function attachmentOf(media: MediaRow, domain: string): Json {
  const { original, focus } = JSON.parse(media.meta_json) as StoredMeta;
  return {
    type: "Document",
    mediaType: media.mime_type,
    url: mediaUrl(domain, media.storage_key),
    name: media.description === "" ? null : media.description,
    ...(media.blurhash === null ? {} : { blurhash: media.blurhash }),
    ...(focus === undefined ? {} : { focalPoint: [focus.x, focus.y] }),
    ...(original?.width === undefined ? {} : { width: original.width }),
    ...(original?.height === undefined ? {} : { height: original.height }),
  };
}

// What makes a note a Question, as Mastodon writes one: the choices under oneOf, or under anyOf when a voter may
// make several, each with its count. A poll that hides its totals tells no count until it ended.
function questionOf(poll: StoredPoll): Json {
  const ended = isExpired(poll, Date.now());
  const choices = poll.options.map((option) => ({
    type: "Note",
    name: option.title,
    replies: { type: "Collection", totalItems: ended || !poll.hide_totals ? option.votes_count : null },
  }));
  const end = poll.expires_at === null ? null : isoOf(poll.expires_at);
  return {
    [poll.multiple ? "anyOf" : "oneOf"]: choices,
    endTime: end,
    ...(ended ? { closed: end } : {}),
    votersCount: poll.voters_count,
  };
}

function quoteApprovers(record: StatusRecord): string[] {
  const actorUri = record.account.uri;
  if (!isDistributable(record.visibility)) {
    return [actorUri];
  }
  if (record.quote_policy === "public") {
    return [AS_PUBLIC];
  }
  return record.quote_policy === "followers" ? [`${actorUri}/followers`] : [actorUri];
}

function quoteProperties(record: StatusRecord): Json {
  const policy = { interactionPolicy: { canQuote: { automaticApproval: quoteApprovers(record) } } };
  const { quote_uri: quoteUri, quote_state: state, quote_approval_uri: stampUri } = record;
  if (quoteUri === null && state !== "deleted") {
    return policy;
  }
  return {
    ...policy,
    quote: quoteUri ?? { type: "Tombstone" },
    ...(quoteUri === null ? {} : { _misskey_quote: quoteUri, quoteUri }),
    ...(state === "accepted" && stampUri !== null ? { quoteAuthorization: stampUri } : {}),
  };
}

export function noteObject(record: StatusRecord): Json {
  const mentions = currentMentions(record.mentions_json);
  const tags = JSON.parse(record.tags_json) as StoredTag[];
  const emojis = JSON.parse(record.emojis_json) as StoredEmoji[];
  const domain = new URL(record.account.uri).host;
  const poll = pollOf(record);
  const seenEmojis = new Set<string>();
  const allEmojis = [...emojis, ...(poll?.emojis ?? [])].filter((emoji) =>
    seenEmojis.has(emoji.shortcode) ? false : (seenEmojis.add(emoji.shortcode), true),
  );
  return {
    id: record.uri,
    type: poll === null ? "Note" : "Question",
    attributedTo: record.account.uri,
    content: record.content_html,
    ...(record.language === null ? {} : { contentMap: { [record.language]: record.content_html } }),
    summary: record.spoiler_text === "" ? null : record.spoiler_text,
    sensitive: record.sensitive === 1,
    published: isoOf(record.created_at),
    ...(record.edited_at === null ? {} : { updated: isoOf(record.edited_at) }),
    url: record.url,
    inReplyTo: record.in_reply_to_uri,
    replies: record.replies_uri,
    ...audienceOf(
      record,
      mentions.map((mention) => mention.uri),
    ),
    attachment: record.media.map((media) => attachmentOf(media, domain)),
    tag: [
      ...mentions.map((mention) => ({ type: "Mention", href: mention.uri, name: `@${mention.acct}` })),
      ...tags.map((tag) => ({ type: "Hashtag", href: tag.url, name: `#${tag.name}` })),
      ...allEmojis.map(emojiTag),
    ],
    ...(poll === null ? {} : questionOf(poll)),
    ...quoteProperties(record),
  };
}

export function noteDocument(record: StatusRecord): Json {
  return { "@context": NOTE_CONTEXT, ...noteObject(record) };
}

// An Update is named after the time of what it tells of (`updatedAt`: an edit, or a poll's new tally), so each is an
// activity of its own.
function noteActivityObject(record: StatusRecord, type: "Create" | "Update", updatedAt: number): Json {
  const note = noteObject(record);
  const id = type === "Create" ? `${record.uri}/activity` : `${record.uri}#updates/${updatedAt}`;
  return { id, type, actor: record.account.uri, published: note.published, to: note.to, cc: note.cc, object: note };
}

export function noteActivity(
  record: StatusRecord,
  type: "Create" | "Update",
  updatedAt = record.edited_at ?? record.created_at,
): Json {
  return { "@context": NOTE_CONTEXT, ...noteActivityObject(record, type, updatedAt) };
}

// A local account's vote for one choice of another server's poll, as Mastodon writes one: a note named after the
// choice that answers the poll, for the poll's author alone.
export function voteActivity(voter: StoredAccount, poll: StatusRecord, choice: number, title: string): Json {
  const id = `${voter.uri}#votes/${poll.id}/${choice}`;
  const to = [poll.account.uri];
  const note = { id, type: "Note", name: title, attributedTo: voter.uri, inReplyTo: poll.uri, to };
  return { "@context": AS_CONTEXT, id: `${id}/activity`, type: "Create", actor: voter.uri, to, object: note };
}

// Addressed to everyone, since any server may hold a copy; a direct status's only to the remote actors it addressed,
// those an edit no longer names among them.
export function deleteActivity(record: StatusRecord): Json {
  const remote = addressedMentions(record.mentions_json).filter((mention) => mention.acct.includes("@"));
  const mentioned = remote.map((mention) => mention.uri);
  return {
    "@context": AS_CONTEXT,
    id: `${record.uri}#delete`,
    type: "Delete",
    actor: record.account.uri,
    to: record.visibility === "direct" ? mentioned : [AS_PUBLIC],
    object: { id: record.uri, type: "Tombstone" },
  };
}

export type BoostRow = Pick<StatusRow, "uri" | "visibility" | "created_at">;

// A public or unlisted boost: the row's URI is the Announce's id.
export function announceObject(boost: BoostRow, booster: StoredAccount, original: StatusRecord): Json {
  const followers = `${booster.uri}/followers`;
  const author = original.account.uri;
  const audience =
    boost.visibility === "public"
      ? { to: [AS_PUBLIC], cc: [followers, author] }
      : { to: [followers], cc: [AS_PUBLIC, author] };
  return {
    id: boost.uri,
    type: "Announce",
    actor: booster.uri,
    published: isoOf(boost.created_at),
    ...audience,
    object: original.uri,
  };
}

export function likeObject(likeUri: string, actor: StoredAccount, target: StatusRecord): Json {
  return { id: likeUri, type: "Like", actor: actor.uri, object: target.uri };
}

// A Like, an Announce or a Block as it is sent, or the Undo that takes it back when `undo` is set.
export function sentActivity(activity: Json, undo: boolean): Json {
  const { id, actor, to, cc } = activity;
  return undo
    ? { "@context": AS_CONTEXT, id: `${String(id)}/undo`, type: "Undo", actor, to, cc, object: activity }
    : { "@context": AS_CONTEXT, ...activity };
}

// A Block of an account on another server, or the Undo that takes it back, for that account alone.
export function blockActivity(
  actor: StoredAccount,
  target: StoredAccount,
  block: { uri: string; undo: boolean },
): Json {
  const sent = { id: block.uri, type: "Block", actor: actor.uri, object: target.uri, to: [target.uri], cc: [] };
  return sentActivity(sent, block.undo);
}

// The account's actor as it now is, for the servers that cache it.
export function actorUpdateActivity(account: StoredAccount, domain: string): Json {
  const { "@context": context, ...actor } = actorDocument(account, domain);
  return {
    "@context": context,
    id: `${account.uri}#updates/${account.updated_at}`,
    type: "Update",
    actor: account.uri,
    to: [AS_PUBLIC],
    object: actor,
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

export function outboxItems(records: StatusRecord[]): Json[] {
  return records.map((record) =>
    record.reblog === null
      ? noteActivityObject(record, "Create", record.created_at)
      : announceObject(record, record.account, record.reblog),
  );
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
