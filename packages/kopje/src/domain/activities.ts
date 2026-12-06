import { ACCOUNTS_ID_INDEX, COLLECTIONS_ID_INDEX, LOCAL_ACCOUNTS_ID_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { httpUrl } from "../platform/http-url";
import { sha256Hex } from "../platform/sha256";
import {
  mediaMetaSql,
  presentedContent,
  presentedSpoiler,
  spoilerReadSql,
  STATUS_EMOJIS_BYTES,
  statusEditedSql,
  statusPublishedSql,
  storedBlurhash,
} from "../platform/stored-bounds";
import {
  addresses,
  addressingOf,
  type Audience,
  audienceOf,
  availableLocalSql,
  DISTRIBUTABLE_SQL,
  isDistributable,
  PUBLIC_COLLECTION,
  quotePolicyFlags,
  reachedAccounts,
  type Recipient,
  requiresMention,
  type Visibility,
} from "./audience";
import { collectionUri, taggableCollections } from "./collection-presenter";
import { type EmojiTag, localEmojiTags } from "./custom-emojis";
import { type DeliveryEnvelope, enqueueActivity, type OutboundOptions, type ReachOf } from "./deliveries";
import { thumbnailOfSql } from "./media-thumbnails";
import { readOperation } from "./operation";
import { actorUriSql, usernameSql } from "./profile-bounds";
import type { NoteQuote } from "./quotes";
import {
  MAX_PRESENTED_TAGS,
  MAX_STATUS_MEDIA,
  MAX_STATUS_MENTION_ROWS,
  pollOptionsSql,
  tagNameSql,
} from "./status-bounds";
import {
  type DocumentFacts,
  documentFacts,
  presentedMediaDescription,
  shownCardUrl,
  thumbnailShown,
} from "./status-presenter";
import { CARD_COLUMN_MAP, MEDIA_COLUMN_MAP } from "./status-rows";

// Outbound intents: a local change that federates records its activity and audience in outbound_activities, in its
// transaction; deliveries.ts delivers. Update and Delete never reach wider than the status already reached: visibility
// cannot change, and a mention removed by an edit stays as a silent mention.

const AS_CONTEXT = "https://www.w3.org/ns/activitystreams";

const CONTEXT = [AS_CONTEXT, { sensitive: "as:sensitive", Hashtag: "as:Hashtag" }] as const;

// Interaction policy terms (GoToSocial's namespace, as Mastodon's interaction_policies context) and quote terms
// (FEP-044f's quote and quoteAuthorization, Fedibird's quoteUri, Misskey's _misskey_quote).
const INTERACTION_POLICY = {
  gts: "https://gotosocial.org/ns#",
  interactionPolicy: { "@id": "gts:interactionPolicy", "@type": "@id" },
  canQuote: { "@id": "gts:canQuote", "@type": "@id" },
  automaticApproval: { "@id": "gts:automaticApproval", "@type": "@id" },
  manualApproval: { "@id": "gts:manualApproval", "@type": "@id" },
  quote: { "@id": "https://w3id.org/fep/044f#quote", "@type": "@id" },
  quoteUri: "http://fedibird.com/ns#quoteUri",
  _misskey_quote: "https://misskey-hub.net/ns#_misskey_quote",
  quoteAuthorization: { "@id": "https://w3id.org/fep/044f#quoteAuthorization", "@type": "@id" },
} as const;

const NOTE_CONTEXT = [AS_CONTEXT, { sensitive: "as:sensitive", Hashtag: "as:Hashtag", ...INTERACTION_POLICY }] as const;

// The context of a status carrying a poll: Mastodon's votersCount extension too.
const POLL_CONTEXT = [
  AS_CONTEXT,
  {
    sensitive: "as:sensitive",
    Hashtag: "as:Hashtag",
    toot: "http://joinmastodon.org/ns#",
    votersCount: "toot:votersCount",
    ...INTERACTION_POLICY,
  },
] as const;

const FEP_7AA9 = "https://w3id.org/fep/7aa9#";

// context_helper.rb's featured_collections extension.
export const FEATURED_COLLECTIONS_TERMS = {
  FeaturedCollection: `${FEP_7AA9}FeaturedCollection`,
  FeaturedItem: `${FEP_7AA9}FeaturedItem`,
  FeatureRequest: `${FEP_7AA9}FeatureRequest`,
  FeatureAuthorization: `${FEP_7AA9}FeatureAuthorization`,
  topic: { "@id": `${FEP_7AA9}topic`, "@type": "@id" },
  featuredObject: { "@id": `${FEP_7AA9}featuredObject`, "@type": "@id" },
  featureAuthorization: { "@id": `${FEP_7AA9}featureAuthorization`, "@type": "@id" },
} as const;

// Mastodon's emoji context extension (app/helpers/context_helper.rb:15), added only when the Note tags an emoji.
const EMOJI_TERMS = { toot: "http://joinmastodon.org/ns#", Emoji: "toot:Emoji" } as const;

// Mastodon's blurhash term (context_helper.rb:21, note_serializer.rb:252).
const BLURHASH_TERMS = { toot: "http://joinmastodon.org/ns#", blurhash: "toot:blurhash" } as const;

// Mastodon's focalPoint term (context_helper.rb:22, note_serializer.rb:264); the list container keeps the two
// coordinates in order through a JSON-LD expansion.
const FOCAL_POINT_TERMS = {
  toot: "http://joinmastodon.org/ns#",
  focalPoint: { "@container": "@list", "@id": "toot:focalPoint" },
} as const;

function contextOf(
  facts: StatusFacts,
  attachments: readonly Record<string, unknown>[],
): readonly [string, Record<string, unknown>] {
  const [as, terms] = facts.poll === null ? NOTE_CONTEXT : POLL_CONTEXT;
  return [
    as,
    {
      ...terms,
      ...(facts.emojis.length === 0 ? {} : EMOJI_TERMS),
      ...(attachments.some((document) => "blurhash" in document) ? BLURHASH_TERMS : {}),
      ...(attachments.some((document) => "focalPoint" in document) ? FOCAL_POINT_TERMS : {}),
      ...(facts.collections.length === 0 ? {} : FEATURED_COLLECTIONS_TERMS),
    },
  ];
}

export type OutboundEnvelope = Omit<DeliveryEnvelope, "audience"> & { audience: Audience };

// As in Mastodon, the followers are the current ones; a Delete also reaches every inbox that received the status, so
// a follower who left since still gets the Tombstone. Record a retraction before deleting the row it retracts: the
// receipts go with the row.
export function recordOutbound(
  db: Db,
  signerId: string,
  envelope: OutboundEnvelope,
  now: number,
  options: OutboundOptions = {},
): boolean {
  return enqueueActivity(db, signerId, envelope, now, options);
}

export function followersUri(actorUri: string): string {
  return `${actorUri}/followers`;
}

export type StatusFacts = {
  id: string;
  uri: string;
  url: string;
  actorUri: string;
  visibility: Visibility;
  content: string;
  spoilerText: string;
  sensitive: boolean;
  language: string | null;
  publishedAt: string;
  editedAt: string | null;
  inReplyToUri: string | null;
  recipients: Recipient[];
  reached: string[];
  quotePolicy: number;
  quote: NoteQuote | null;
  tags: { name: string; href: string }[];
  media: {
    url: string | null;
    content_type: string | null;
    description: string;
    blurhash: string | null;
    facts: DocumentFacts;
    icon: { url: string; mediaType: string | null } | null;
  }[];
  mentions: { href: string; name: string }[];
  emojis: EmojiTag[];
  poll: PollFacts | null;
  cardUrl: string | null;
  collections: string[];
};

type PollFacts = {
  options: string[];
  tallies: number[];
  multiple: boolean;
  hideTotals: boolean;
  expiresAt: string | null;
  ended: boolean;
  votersCount: number | null;
};

function pollFacts(db: Db, statusId: string): PollFacts | null {
  const row = db.first<{
    options: string;
    tallies: string;
    multiple: number;
    hide_totals: number;
    expires_at: string | null;
    ended: number;
    voters_count: number | null;
  }>(
    `SELECT ${pollOptionsSql("options")} AS options, tallies, multiple, hide_totals, expires_at, ended, voters_count
		FROM polls WHERE status_id = ? AND removed = 0 AND ${pollOptionsSql("options")} IS NOT NULL`,
    statusId,
  );
  return row === undefined
    ? null
    : {
        options: JSON.parse(row.options) as string[],
        tallies: JSON.parse(row.tallies) as number[],
        multiple: row.multiple === 1,
        hideTotals: row.hide_totals === 1,
        expiresAt: row.expires_at,
        ended: row.ended === 1,
        votersCount: row.voters_count,
      };
}

// quotes.ts builds on this module, so this module takes the reader rather than importing it.
export type QuoteReader = (db: Db, statusId: string) => NoteQuote | null;

export function statusFacts(
  db: Db,
  statusId: string,
  readQuote: QuoteReader,
  options: { reached?: boolean } = {},
): StatusFacts | null {
  const row = db.first<{
    id: string;
    uri: string;
    visibility: Visibility;
    content: string;
    spoiler_text: string;
    sensitive: number;
    language: string | null;
    published_at: string;
    edited_at: string | null;
    in_reply_to_uri: string | null;
    in_reply_to_id: string | null;
    quote_policy: number;
    emojis: string | null;
    actor_uri: string;
    username: string;
  }>(
    `SELECT s.id, s.uri, s.visibility, s.content, ${spoilerReadSql("s.spoiler_text")} AS spoiler_text, s.sensitive,
			s.language,
			${statusPublishedSql("s")} AS published_at, ${statusEditedSql("s")} AS edited_at,
			s.in_reply_to_uri, s.in_reply_to_id, s.quote_policy, s.emojis, a.uri AS actor_uri, a.username
		FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id WHERE s.id = ?`,
    statusId,
  );
  if (row === undefined) {
    return null;
  }
  const mentioned = db.all<{ account_id: string; uri: string; silent: number }>(
    `SELECT m.account_id, a.uri, m.silent FROM status_mentions m JOIN accounts a ON a.id = m.account_id
		WHERE m.status_id = ? ORDER BY a.id`,
    statusId,
  );
  const reached = options.reached !== false && isDistributable(row.visibility) ? reachedAccounts(db, statusId) : [];
  const { host, origin } = new URL(row.actor_uri);
  // Read as the API presenter reads them, so the Note shows what the Status entity shows (RES-3); the addressing and
  // the delivery keep every recipient.
  const mentionTags = db.all<{ uri: string; username: string; domain: string | null }>(
    `SELECT ${actorUriSql("a.uri")} AS uri, ${usernameSql("a.username")} AS username, a.domain FROM accounts a
		WHERE a.id IN (SELECT m.account_id FROM status_mentions m INDEXED BY status_mentions_shown
			WHERE m.status_id = ?1 AND m.silent = 0 ORDER BY m.account_id LIMIT ${MAX_STATUS_MENTION_ROWS})
		ORDER BY a.id`,
    statusId,
  );
  const tags = db.all<{ name: string }>(
    `SELECT n.name FROM (SELECT ${tagNameSql("name")} AS name FROM status_tags WHERE status_id = ?1 ORDER BY name
			LIMIT ${MAX_PRESENTED_TAGS}) n WHERE n.name IS NOT NULL`,
    statusId,
  );
  const media = db.all<{
    url: string | null;
    content_type: string | null;
    description: string;
    blurhash: SqlStorageValue;
    meta: string | null;
    focus_x: number | null;
    focus_y: number;
    thumbnail_preview: string | null;
    thumbnail_type: string | null;
    thumbnail_blurhash: SqlStorageValue;
  }>(
    `SELECT m.url, m.content_type, m.description, m.blurhash, ${mediaMetaSql("m.meta")} AS meta,
			${MEDIA_COLUMN_MAP.focus_x} AS focus_x, m.focus_y,
			${thumbnailOfSql("m", "preview_url")} AS thumbnail_preview,
			${thumbnailOfSql("m", "content_type")} AS thumbnail_type,
			${thumbnailOfSql("m", "blurhash")} AS thumbnail_blurhash
		FROM media_attachments m INDEXED BY media_attachments_status WHERE m.status_id = ?1 AND m.shown = 1
		ORDER BY m.position, m.id LIMIT ${MAX_STATUS_MEDIA}`,
    statusId,
  );
  // A pending row (fetched_at NULL) is no card, whatever an import gave it.
  const card = db.first<{ url: SqlStorageValue; title: SqlStorageValue }>(
    `SELECT ${CARD_COLUMN_MAP.url} AS url, ${CARD_COLUMN_MAP.title} AS title
		FROM status_cards c WHERE c.status_id = ?1 AND c.fetched_at IS NOT NULL`,
    statusId,
  );
  // No viewer, so no collection's content travels in the status's activities, and a Note never names a collection its
  // writer would not have stored.
  const collections = taggableCollections(db, {
    from: `status_collections r CROSS JOIN collections c INDEXED BY ${COLLECTIONS_ID_INDEX} ON c.id = r.collection_id
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = c.account_id`,
    where: "r.status_id = ?1",
    params: [statusId],
  }).toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    id: row.id,
    uri: row.uri,
    url: `${origin}/@${row.username}/${row.id}`,
    actorUri: row.actor_uri,
    visibility: row.visibility,
    // As the API presents them ("Status text as presented" in stored-bounds.ts, RES-3).
    content: presentedContent(row.content),
    spoilerText: presentedSpoiler(row.spoiler_text),
    sensitive: row.sensitive === 1,
    language: row.language,
    publishedAt: row.published_at,
    editedAt: row.edited_at,
    inReplyToUri: row.in_reply_to_uri,
    recipients: mentioned.map((m) => ({ accountId: m.account_id, uri: m.uri, silent: m.silent === 1 })),
    reached,
    tags: tags.map((t) => ({ name: t.name, href: `${origin}/tags/${encodeURIComponent(t.name)}` })),
    media: media.map(({ meta, focus_x, focus_y, thumbnail_preview, thumbnail_type, thumbnail_blurhash, ...m }) => {
      const icon = thumbnailShown(thumbnail_preview, m.url);
      return {
        ...m,
        blurhash: storedBlurhash(icon === null ? m.blurhash : thumbnail_blurhash),
        facts: documentFacts(meta, focus_x, focus_y),
        icon: icon === null ? null : { url: icon, mediaType: thumbnail_type },
      };
    }),
    mentions: mentionTags.map((m) => ({ href: m.uri, name: `@${m.username}@${m.domain ?? host}` })),
    emojis: localEmojiTags(db, row.emojis, origin, STATUS_EMOJIS_BYTES),
    poll: pollFacts(db, statusId),
    quotePolicy: row.quote_policy,
    quote: readQuote(db, statusId),
    cardUrl: card === undefined ? null : shownCardUrl(row.visibility, card.url, card.title),
    collections: collections.flatMap((c) => collectionUri(c) ?? []),
  };
}

function questionOf(poll: PollFacts): Record<string, unknown> {
  const shown = !poll.hideTotals || poll.ended;
  const choices = poll.options.map((name, i) => ({
    type: "Note",
    name,
    replies: { type: "Collection", ...(shown ? { totalItems: poll.tallies[i] ?? 0 } : {}) },
  }));
  return {
    [poll.multiple ? "anyOf" : "oneOf"]: choices,
    ...(poll.expiresAt === null ? {} : { endTime: poll.expiresAt }),
    ...(poll.ended && poll.expiresAt !== null ? { closed: poll.expiresAt } : {}),
    ...(poll.votersCount === null ? {} : { votersCount: poll.votersCount }),
  };
}

// Only http(s) URLs are published (HTML-3); a blurhash only when there is one, where Mastodon writes null
// (docs/mastodon-deviations.md, "Media"). The card is a FEP-8967 Link (note_serializer.rb:137-139, :251-261).
function attachmentsOf(facts: StatusFacts): Record<string, unknown>[] {
  const media = facts.media.flatMap((m) => {
    const url = m.url === null ? null : httpUrl(m.url);
    return url === null
      ? []
      : [
          {
            type: "Document",
            mediaType: m.content_type,
            url: url.href,
            name: presentedMediaDescription(m.description),
            ...(m.blurhash === null ? {} : { blurhash: m.blurhash }),
            ...m.facts,
            // Mastodon's ImageSerializer of the thumbnail (note_serializer.rb has_one :icon).
            ...(m.icon === null ? {} : { icon: { type: "Image", mediaType: m.icon.mediaType, url: m.icon.url } }),
          },
        ];
  });
  return facts.cardUrl === null ? media : [...media, { type: "Link", href: facts.cardUrl }];
}

export function noteOf(facts: StatusFacts, attachments = attachmentsOf(facts)): Record<string, unknown> {
  const { to, cc } = addressingOf(facts.visibility, followersUri(facts.actorUri), facts.recipients);
  return {
    id: facts.uri,
    type: facts.poll === null ? "Note" : "Question",
    summary: facts.spoilerText === "" ? null : facts.spoilerText,
    inReplyTo: facts.inReplyToUri,
    published: facts.publishedAt,
    ...(facts.editedAt === null ? {} : { updated: facts.editedAt }),
    url: facts.url,
    attributedTo: facts.actorUri,
    to,
    cc,
    sensitive: facts.sensitive,
    content: facts.content,
    ...(facts.language === null ? {} : { contentMap: { [facts.language]: facts.content } }),
    attachment: attachments,
    tag: [
      ...facts.mentions.map((m) => ({ type: "Mention", href: m.href, name: m.name })),
      ...facts.tags.map((t) => ({ type: "Hashtag", href: t.href, name: `#${t.name}` })),
      // After Mentions and Hashtags, as ActivityPub::NoteSerializer#virtual_tags orders them (note_serializer.rb:142).
      ...facts.emojis,
      // Then the tagged collections (note_serializer.rb:143), each by its id alone, where Mastodon embeds it
      // whole: Mastodon reads only the id.
      ...facts.collections.map((id) => ({ type: "FeaturedCollection", id })),
    ],
    ...(facts.poll === null ? {} : questionOf(facts.poll)),
    ...(facts.quote === null ? {} : quoteOf(facts.quote)),
    interactionPolicy: { canQuote: { automaticApproval: automaticApproval(facts) } },
  };
}

// ActivityPub::NoteSerializer's quote properties; Misskey reads only _misskey_quote and quoteUri, and only from a
// Create.
function quoteOf(quote: NoteQuote): Record<string, unknown> {
  return {
    quote: quote.quotedUri ?? { type: "Tombstone" },
    ...(quote.quotedUri === null ? {} : { _misskey_quote: quote.quotedUri, quoteUri: quote.quotedUri }),
    ...(quote.stamp === null ? {} : { quoteAuthorization: quote.stamp }),
  };
}

// ActivityPub::NoteSerializer#interaction_policy: Kopje, as Mastodon, never publishes manual approval. Advisory
// (FEP-044f): the answer to a QuoteRequest is the approval (R36).
function automaticApproval(facts: StatusFacts): string[] {
  const flags = quotePolicyFlags(facts.quotePolicy, "automatic");
  const approved = [
    ...(flags.includes("public") ? [PUBLIC_COLLECTION] : []),
    ...(flags.includes("followers") ? [followersUri(facts.actorUri)] : []),
    ...(flags.includes("following") ? [`${facts.actorUri}/following`] : []),
  ];
  return approved.length === 0 ? [facts.actorUri] : approved;
}

function statusAudience(facts: StatusFacts): Audience {
  return audienceOf(facts.visibility, facts.recipients, facts.reached);
}

export function statusReach(db: Db, statusId: string, readQuote: QuoteReader): ReachOf | null {
  const owner = db.first<{ account_id: string }>(
    `SELECT s.account_id FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
			CROSS JOIN local_accounts l ON l.account_id = s.account_id WHERE s.id = ? AND s.withdrawn = 0`,
    statusId,
  );
  const facts = owner === undefined ? null : statusFacts(db, statusId, readQuote);
  return owner === undefined || facts === null
    ? null
    : { owner: owner.account_id, object: facts.uri, audience: statusAudience(facts) };
}

export function noteDocument(facts: StatusFacts): Record<string, unknown> {
  const attachments = attachmentsOf(facts);
  return { "@context": contextOf(facts, attachments), ...noteOf(facts, attachments) };
}

export function createActivity(facts: StatusFacts): OutboundEnvelope {
  const attachments = attachmentsOf(facts);
  const note = noteOf(facts, attachments);
  return {
    activity: {
      "@context": contextOf(facts, attachments),
      id: `${facts.uri}/activity`,
      type: "Create",
      actor: facts.actorUri,
      published: facts.publishedAt,
      to: note.to,
      cc: note.cc,
      object: note,
    },
    audience: statusAudience(facts),
  };
}

// Named after the edit's history entry, so two edits in the same millisecond are distinct activities.
export function updateActivity(facts: StatusFacts, editId: string): OutboundEnvelope {
  const attachments = attachmentsOf(facts);
  const note = noteOf(facts, attachments);
  const at = facts.editedAt ?? facts.publishedAt;
  return {
    activity: {
      "@context": contextOf(facts, attachments),
      id: `${facts.uri}#updates/${editId}`,
      type: "Update",
      actor: facts.actorUri,
      published: at,
      to: note.to,
      cc: note.cc,
      object: note,
    },
    audience: statusAudience(facts),
  };
}

// ActivityPub::UpdatePollSerializer; it reaches the poll's remote voters too (DistributePollUpdateWorker, R23).
export function pollUpdateActivity(facts: StatusFacts, at: number): OutboundEnvelope {
  const update = updateActivity(facts, `poll-${at}`);
  return { activity: update.activity, audience: { ...update.audience, pollVoters: facts.id } };
}

// ActivityPub::VoteSerializer: a Create of a Note naming the choice, to the poll's author alone.
export function voteActivity(input: {
  voteUri: string;
  actorUri: string;
  name: string;
  statusUri: string;
  authorUri: string;
  authorId: string;
}) {
  return {
    activity: {
      "@context": AS_CONTEXT,
      id: `${input.voteUri}/activity`,
      type: "Create",
      actor: input.actorUri,
      to: [input.authorUri],
      object: {
        id: input.voteUri,
        type: "Note",
        name: input.name,
        attributedTo: input.actorUri,
        inReplyTo: input.statusUri,
        to: [input.authorUri],
      },
    },
    audience: { followers: false, accounts: [input.authorId] },
  } satisfies OutboundEnvelope;
}

export type DeletedStatus = {
  id: string;
  uri: string;
  actorUri: string;
  visibility: Visibility;
  named: readonly string[];
  poll: boolean;
};

// RemoveStatusService's unsigned Delete (ActivityPub::DeleteSerializer), addressed as the status was. Its accounts
// are read when its targets are staged (audience.ts recipientsFor), so the envelope stays within its bound (RES-6).
export function deleteActivity(deleted: DeletedStatus): OutboundEnvelope {
  const named = deleted.named.map((uri) => ({ accountId: "", uri, silent: false }));
  const { to, cc } = addressingOf(deleted.visibility, followersUri(deleted.actorUri), named);
  const distributable = isDistributable(deleted.visibility);
  return {
    activity: {
      "@context": CONTEXT,
      id: `${deleted.uri}#delete`,
      type: "Delete",
      actor: deleted.actorUri,
      to,
      cc,
      object: { id: deleted.uri, type: "Tombstone", atomUri: deleted.uri },
    },
    audience: {
      followers: !requiresMention(deleted.visibility),
      accounts: [],
      ...(deleted.poll && distributable ? { pollVoters: deleted.id } : {}),
      status: deleted.id,
      ...(distributable ? { distributable: true } : {}),
    },
  };
}

// Every term its body uses is defined (the Tombstone's atomUri, context_helper.rb:18), so jsonld's safe
// canonicalization can sign it and Mastodon's safe_for_forwarding? keeps the signature (json_ld_helper.rb).
const SIGNED_DELETE_CONTEXT = [
  AS_CONTEXT,
  { sensitive: "as:sensitive", Hashtag: "as:Hashtag", ostatus: "http://ostatus.org#", atomUri: "ostatus:atomUri" },
  "https://w3id.org/security/v1",
] as const;

// The key a local author's LD signature names (Mastodon's ActivityPub::TagManager key_uri_for).
export function mainKeyId(actorUri: string): string {
  return `${actorUri}#main-key`;
}

// Fedify writes the creator as new URL(keyId).href and verifiers compare parsed ids; a non-http(s) IRI might be a
// compact IRI (`as:x`), which jsonld 9's toRdf drops and Fedify's safe mode then refuses (lib/url.js isAbsoluteRegex).
function signableId(uri: string): boolean {
  if (!URL.canParse(uri) || uri.includes("#")) {
    return false;
  }
  const url = new URL(uri);
  return (url.protocol === "https:" || url.protocol === "http:") && url.href === uri;
}

export type DeleteSigning =
  | { kind: "signed"; activity: Record<string, unknown> }
  | { kind: "visibility" }
  | { kind: "identity"; reason: "status_uri" | "actor_id" };

// VIS-3 (ActivityPub::DeleteSerializer under RemoveStatusService's always_sign): addressed to Public alone, so it
// stays within FORWARD_BODY_MAX. An unsignable one is recorded unsigned: a 503 there would leave a status its author
// can never delete.
export function deleteSigning(deleted: Pick<DeletedStatus, "uri" | "actorUri" | "visibility">): DeleteSigning {
  if (!isDistributable(deleted.visibility)) {
    return { kind: "visibility" };
  }
  if (!signableId(deleted.actorUri)) {
    return { kind: "identity", reason: "actor_id" };
  }
  if (!signableId(deleted.uri)) {
    return { kind: "identity", reason: "status_uri" };
  }
  return {
    kind: "signed",
    activity: {
      "@context": SIGNED_DELETE_CONTEXT,
      id: `${deleted.uri}#delete`,
      type: "Delete",
      actor: deleted.actorUri,
      to: [PUBLIC_COLLECTION],
      object: { id: deleted.uri, type: "Tombstone", atomUri: deleted.uri },
    },
  };
}

// The base64 of an RSA-16384 signature: an imported key's size is checked nowhere else, so this bounds the recorded
// body (RES-6), and a larger key cannot sign a Delete.
export const SIGNATURE_VALUE_MAX = 2732;

// The ISO time Fedify's createSignature writes as created (Date#toISOString, 24 characters).
const CREATED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

// Fedify 2.4.6's createSignature (federation/ld-sign.ts): the activity compared in full, its signature alone removed,
// so what is recorded is the snapshot's (RES-6).
export function signedAs(signed: Record<string, unknown>, signable: Record<string, unknown>, keyId: string): boolean {
  const { signature, ...activity } = signed;
  if (JSON.stringify(activity) !== JSON.stringify(signable)) {
    return false;
  }
  if (typeof signature !== "object" || signature === null || Array.isArray(signature)) {
    return false;
  }
  const s = signature as Record<string, unknown>;
  return (
    Object.keys(s).toSorted().join() === "@context,created,creator,signatureValue,type" &&
    s["@context"] === "https://w3id.org/security/v1" &&
    s.type === "RsaSignature2017" &&
    s.creator === keyId &&
    typeof s.created === "string" &&
    CREATED.test(s.created) &&
    typeof s.signatureValue === "string" &&
    s.signatureValue.length <= SIGNATURE_VALUE_MAX &&
    BASE64.test(s.signatureValue)
  );
}

// Immutable: sent byte for byte to every target, a personal copy included (VIS-2).
export function signedDeleteEnvelope(deleted: DeletedStatus, signed: Record<string, unknown>): OutboundEnvelope {
  const unsigned = deleteActivity(deleted);
  const { to, cc } = unsigned.activity as { to: string[]; cc: string[] };
  return { ...unsigned, activity: signed, immutable: true, addressing: { to, cc } };
}

// A favourite goes to the status's author only.
export function likeActivity(input: { likeUri: string; actorUri: string; objectUri: string; authorId: string }) {
  return {
    activity: { "@context": CONTEXT, id: input.likeUri, type: "Like", actor: input.actorUri, object: input.objectUri },
    audience: { followers: false, accounts: [input.authorId] },
  } satisfies OutboundEnvelope;
}

export function undoLikeActivity(input: { likeUri: string; actorUri: string; objectUri: string; authorId: string }) {
  const like = likeActivity(input);
  return {
    activity: {
      "@context": CONTEXT,
      id: `${input.likeUri}/undo`,
      type: "Undo",
      actor: input.actorUri,
      object: { id: input.likeUri, type: "Like", actor: input.actorUri, object: input.objectUri },
    },
    audience: like.audience,
  } satisfies OutboundEnvelope;
}

export type AnnounceInput = {
  announceUri: string;
  actorUri: string;
  visibility: Visibility;
  publishedAt: string;
  objectUri: string;
  authorUri: string | null;
  authorId: string | null;
};

// R22: an Announce leaves out an author on a domain the booster blocks (VIS-15); the Undo names and reaches them
// whatever the booster blocks (VIS-13).
export function boostAnnounce(
  db: Db,
  boosterId: string,
  boost: Omit<AnnounceInput, "authorUri" | "authorId">,
  author: { id: string; uri: string },
  kind: "content" | "retraction",
): AnnounceInput {
  const named = addresses(db, kind, boosterId, author.id);
  return { ...boost, authorUri: named ? author.uri : null, authorId: named ? author.id : null };
}

// A boost goes to the booster's followers and the original's author (Mastodon's TagManager#to/#cc for a reblog).
function announceAddressing(input: AnnounceInput): { to: string[]; cc: string[] } {
  const followers = followersUri(input.actorUri);
  const author = input.authorUri === null ? [] : [input.authorUri];
  switch (input.visibility) {
    case "public":
      return { to: [PUBLIC_COLLECTION], cc: [...author, followers] };
    case "unlisted":
      return { to: [followers], cc: [PUBLIC_COLLECTION, ...author] };
    default:
      return { to: [followers], cc: author };
  }
}

export function announceActivity(input: AnnounceInput) {
  const { to, cc } = announceAddressing(input);
  return {
    activity: {
      "@context": CONTEXT,
      id: input.announceUri,
      type: "Announce",
      actor: input.actorUri,
      published: input.publishedAt,
      to,
      cc,
      object: input.objectUri,
    },
    audience: { followers: true, accounts: input.authorId === null ? [] : [input.authorId] },
  } satisfies OutboundEnvelope;
}

export function undoAnnounceActivity(input: AnnounceInput) {
  const announce = announceActivity(input);
  const { to, cc } = announceAddressing(input);
  const { "@context": _, ...inner } = announce.activity;
  return {
    activity: {
      "@context": CONTEXT,
      id: `${input.announceUri}/undo`,
      type: "Undo",
      actor: input.actorUri,
      to,
      cc,
      object: inner,
    },
    audience: announce.audience,
  } satisfies OutboundEnvelope;
}

// Follows (Mastodon's FollowService, UnfollowService, AuthorizeFollowService, RejectFollowService). An Accept or
// Reject is named by the sha256 of the Follow's id, so two generations get two answers and a replayed Follow names the
// same one; a Follow without an id falls back to the edge id, as Mastodon's `#accepts/follows/<id>`.

export type FollowActivityInput = { followUri: string; actorUri: string; targetUri: string; targetId: string };

export function followUri(actorUri: string, edgeId: string): string {
  return `${actorUri}#follows/${edgeId}`;
}

export function followActivity(input: FollowActivityInput) {
  return {
    activity: {
      "@context": AS_CONTEXT,
      id: input.followUri,
      type: "Follow",
      actor: input.actorUri,
      object: input.targetUri,
    },
    audience: { followers: false, accounts: [input.targetId] },
  } satisfies OutboundEnvelope;
}

export function undoFollowActivity(input: FollowActivityInput) {
  const { "@context": _, ...follow } = followActivity(input).activity;
  return {
    activity: {
      "@context": AS_CONTEXT,
      id: `${input.followUri}/undo`,
      type: "Undo",
      actor: input.actorUri,
      object: follow,
    },
    audience: { followers: false, accounts: [input.targetId] },
  } satisfies OutboundEnvelope;
}

export type FollowAnswerInput = {
  localActorUri: string;
  followerUri: string;
  followerId: string;
  followUri: string | null;
  edgeId: string;
};

export function followAnswerId(
  kind: "Accept" | "Reject",
  input: Pick<FollowAnswerInput, "localActorUri" | "followUri" | "edgeId">,
): string {
  const path = kind === "Accept" ? "accepts" : "rejects";
  const name = input.followUri === null ? input.edgeId : sha256Hex(input.followUri);
  return `${input.localActorUri}#${path}/follows/${name}`;
}

export function followAnswerActivity(kind: "Accept" | "Reject", input: FollowAnswerInput) {
  return {
    activity: {
      "@context": AS_CONTEXT,
      id: followAnswerId(kind, input),
      type: kind,
      actor: input.localActorUri,
      object: {
        ...(input.followUri === null ? {} : { id: input.followUri }),
        type: "Follow",
        actor: input.followerUri,
        object: input.localActorUri,
      },
    },
    audience: { followers: false, accounts: [input.followerId] },
    followPair: input.followerId,
  } satisfies OutboundEnvelope;
}

// Quote requests and stamps (FEP-044f, Mastodon 4.5's AcceptQuoteRequestSerializer, RejectQuoteRequestSerializer and
// DeleteQuoteAuthorizationSerializer).

const QUOTE_REQUEST_CONTEXT = [AS_CONTEXT, { QuoteRequest: "https://w3id.org/fep/044f#QuoteRequest" }] as const;

export function stampUri(authorUri: string, authorizationId: string): string {
  return `${authorUri}/quote_authorizations/${authorizationId}`;
}

export type QuoteRequestRef = {
  id: string;
  actorUri: string;
  actorId: string;
  quotedUri: string;
  instrumentUri: string;
};

// Mastodon's QuoteRequestSerializer: only to the quoted author, with the quoting Note inlined.
export function quoteRequestActivity(facts: StatusFacts, quoted: { uri: string; authorId: string }): OutboundEnvelope {
  const attachments = attachmentsOf(facts);
  const [as, terms] = contextOf(facts, attachments);
  return {
    activity: {
      "@context": [as, { ...terms, QuoteRequest: "https://w3id.org/fep/044f#QuoteRequest" }],
      id: quoteRequestUri(facts.uri),
      type: "QuoteRequest",
      actor: facts.actorUri,
      object: quoted.uri,
      instrument: noteOf(facts, attachments),
    },
    audience: { followers: false, accounts: [quoted.authorId] },
  };
}

export function quoteRequestUri(statusUri: string): string {
  return `${statusUri}#quote-request`;
}

export function quoteAnswerActivity(
  kind: "Accept" | "Reject",
  authorUri: string,
  request: QuoteRequestRef,
  result?: string,
): OutboundEnvelope {
  return {
    activity: {
      "@context": QUOTE_REQUEST_CONTEXT,
      id: `${authorUri}#${kind === "Accept" ? "accepts" : "rejects"}/quote_requests/${sha256Hex(request.id)}`,
      type: kind,
      actor: authorUri,
      object: {
        id: request.id,
        type: "QuoteRequest",
        actor: request.actorUri,
        object: request.quotedUri,
        instrument: request.instrumentUri,
      },
      ...(result === undefined ? {} : { result }),
    },
    audience: { followers: false, accounts: [request.actorId] },
  };
}

// Names the request by id alone: Mastodon 4.5.11's reject_embedded_quote_request calls an undefined quoting_status
// (app/lib/activitypub/activity/reject.rb:39, a NameError). A retraction, so admission never refuses it.
export function revocationRejectActivity(
  authorUri: string,
  request: Pick<QuoteRequestRef, "id" | "actorId">,
): OutboundEnvelope {
  return {
    activity: {
      "@context": QUOTE_REQUEST_CONTEXT,
      id: `${authorUri}#rejects/quote_requests/${sha256Hex(request.id)}/revoked`,
      type: "Reject",
      actor: authorUri,
      object: request.id,
    },
    audience: { followers: false, accounts: [request.actorId] },
  };
}

// LD-signed before it is recorded and delivered unedited, so receivers can relay the author's proof (VIS-28).
export function stampDeleteActivity(authorUri: string, stamp: string): Record<string, unknown> {
  return {
    "@context": [AS_CONTEXT, "https://w3id.org/security/v1"],
    id: `${stamp}#delete`,
    type: "Delete",
    actor: authorUri,
    to: [PUBLIC_COLLECTION],
    object: stamp,
  };
}

// Blocks (Mastodon's BlockService and UnblockService), to the blocked account only; `<actor>#blocks/<blocks.id>`,
// as Mastodon names it.

export type BlockActivityInput = { blockUri: string; actorUri: string; targetUri: string; targetId: string };

export function blockUri(actorUri: string, edgeId: string): string {
  return `${actorUri}#blocks/${edgeId}`;
}

export function blockActivity(input: BlockActivityInput) {
  return {
    activity: {
      "@context": AS_CONTEXT,
      id: input.blockUri,
      type: "Block",
      actor: input.actorUri,
      object: input.targetUri,
    },
    audience: { followers: false, accounts: [input.targetId] },
  } satisfies OutboundEnvelope;
}

export function undoBlockActivity(input: BlockActivityInput) {
  const { "@context": _, ...block } = blockActivity(input).activity;
  return {
    activity: {
      "@context": AS_CONTEXT,
      id: `${input.blockUri}/undo`,
      type: "Undo",
      actor: input.actorUri,
      object: block,
    },
    audience: { followers: false, accounts: [input.targetId] },
  } satisfies OutboundEnvelope;
}

// Reports: ReportService#forward_to_origin! and #forward_to_replied_to! (report_service.rb:53-67), a Flag
// (ActivityPub::FlagSerializer) from the instance actor (Account.representative), so the reporter is not named.

export function instanceActorUri(domain: string): string {
  return `https://${domain}/actor`;
}

export function flagActivity(input: {
  id: string;
  actorUri: string;
  targetUri: string;
  statusUris: readonly string[];
  collectionUris: readonly string[];
  comment: string;
  recipients: readonly string[];
}) {
  return {
    activity: {
      "@context": AS_CONTEXT,
      id: input.id,
      type: "Flag",
      actor: input.actorUri,
      content: input.comment,
      object: [input.targetUri, ...input.statusUris, ...input.collectionUris],
    },
    audience: { followers: false, accounts: [...input.recipients] },
    signedBy: "instance",
  } satisfies OutboundEnvelope;
}

// Pins (Api::V1::Statuses::PinsController, ActivityPub::AddSerializer and RemoveSerializer): not content (R23), to
// every accepted remote follower. Mastodon's carries no id; Kopje names each `<actor>#featured/<local id>`.

// StatusPinValidator::PIN_LIMIT.
export const PIN_LIMIT = 5;

export function featuredUri(actorUri: string): string {
  return `${actorUri}/collections/featured`;
}

export function featuredActivity(type: "Add" | "Remove", input: { id: string; actorUri: string; statusUri: string }) {
  return {
    activity: {
      "@context": AS_CONTEXT,
      id: input.id,
      type,
      actor: input.actorUri,
      object: input.statusUri,
      target: featuredUri(input.actorUri),
    },
    audience: { followers: true, accounts: [] },
  } satisfies OutboundEnvelope;
}

// VIS-4: the served object comes from statusFacts and noteOf, as the delivered one does, so the two agree.

export const SERVABLE = `s.visibility IN ${DISTRIBUTABLE_SQL} AND ${availableLocalSql("l")}`;

// A legacy /ap/o/<uuid> the cutover kept (docs/cutover.md): federation URLs do not change, so they keep answering,
// without showing more than the status they belong to (VIS-4).
export type LegacyObject = { location: string | null; image: string | null };

export const getLegacyObject = readOperation<{ uuid: string; origin: string }, LegacyObject>((db, { uuid, origin }) => {
  const remote = db.first<{ uri: string }>(
    `SELECT s.uri FROM statuses s INDEXED BY statuses_legacy_ap_o
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
		WHERE s.legacy_ap_o = ? AND a.domain IS NOT NULL AND s.reblog_of_id IS NULL AND s.visibility = 'public'`,
    uuid,
  );
  if (remote !== undefined) {
    const location = httpUrl(remote.uri);
    return { location: location?.protocol === "https:" ? location.href : null, image: null };
  }
  const image = db.first<{ url: string; description: string; content_type: string | null; author: string }>(
    `SELECT m.url, m.description, m.content_type, a.uri AS author
		FROM media_attachments m INDEXED BY media_attachments_legacy_ap_o
		CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = m.status_id
		CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = s.account_id
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
		WHERE m.legacy_ap_o = ? AND s.reblog_of_id IS NULL AND ${SERVABLE}`,
    uuid,
  );
  const url = image === undefined ? null : httpUrl(image.url);
  if (image === undefined || url === null) {
    return { location: null, image: null };
  }
  const name = presentedMediaDescription(image.description);
  return {
    location: null,
    image: JSON.stringify({
      "@context": AS_CONTEXT,
      id: `${origin}/ap/o/${uuid}`,
      type: "Image",
      attributedTo: image.author,
      url: url.href,
      ...(image.content_type === null ? {} : { mediaType: image.content_type }),
      ...(name === null ? {} : { name }),
    }),
  };
});
