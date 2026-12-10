import { type DocumentLoader, FetchError } from "@fedify/fedify";

import { isPublicCollection } from "../domain/audience";
import { isConversationId } from "../domain/conversation-rows";
import { languageOf } from "../domain/language";
import { CARD_CANDIDATES, CARD_RAW_HREF_LIMIT, type CardCandidate, type CardLink } from "../domain/link-cards";
import { type Focus, focusCoordinate, parseFocus } from "../domain/media-focus";
import { MAX_REMOTE_OPTION_LENGTH, MAX_REMOTE_OPTIONS, type RemotePollInput } from "../domain/polls";
import type {
  RemoteMediaInput,
  RemoteQuoteInput,
  RemoteQuotePolicyInput,
  RemoteRepliesInput,
  RemoteStatusInput,
} from "../domain/remote-status-reads";
import {
  MAX_SPOILER_LENGTH,
  MAX_STATUS_AUDIENCE,
  MAX_STATUS_MEDIA,
  MAX_STATUS_MENTION_TAGS,
  MAX_STATUS_TAGS,
  MAX_TAG_LENGTH,
} from "../domain/remote-statuses";
import { CREATE_WALK_ITEMS } from "../domain/reply-walk-create";
import { MAX_URL_LENGTH } from "../domain/status-text";
import { hashtagObjectName } from "../domain/tag-name";
import { documentDuration, isDocumentDimension } from "../platform/document-dimension";
import { utf8Length } from "../platform/dump-format";
import { httpUrl } from "../platform/http-url";
import { STATUS_URI_LIMIT, withinIdentityBound } from "../platform/identity-bounds";
import { withinJsonBounds } from "../platform/json-bounds";
import { railsBlank } from "../platform/rails-blank";
import { railsBoolean } from "../platform/rails-boolean";
import {
  CARD_URL_LIMIT,
  COLLECTION_URI_BYTES,
  MAX_TAG_LINK_CANDIDATES,
  storedBlurhash,
  storedCount,
  storedMediaDescription,
  storedMediaLink,
  storedText,
} from "../platform/stored-bounds";
import { untrustedCount } from "../platform/untrusted-count";
import {
  cutCodeUnits,
  cutJsonString,
  type RawAnchor,
  remoteHtmlText,
  sanitizeRemoteContent,
  SPOILER_BYTES,
} from "../security/html";
import { asArray, isObject, itemsOf, typeIs } from "./json-shapes";
import { remoteDescription } from "./lang-string";
import { isTransientLoadError } from "./loader";
import { emojiCandidates } from "./remote-emoji";

// Remote statuses as Mastodon 4.7.5 reads them (ActivityPub::Parser::StatusParser and MediaAttachmentParser), from the
// JSON as received. RES-2, RES-4, HTML-1, HTML-3. Misskey's other extensions and everything else not read here stay in
// raw.

type Json = Record<string, unknown>;

export const STATUS_TYPES = ["Note", "Question"];
export const CONVERTED_TYPES = ["Image", "Audio", "Video", "Article", "Page", "Event"];
export const ACTOR_TYPES = ["Application", "Group", "Organization", "Person", "Service"];

export function idOf(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  return isObject(value) && typeof value.id === "string" ? value.id : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

// Rails' `present?` (StatusParser#text, #spoiler_text, #title), else the first entry of its language map.
function languageString(object: Json, key: string): string | null {
  const plain = object[key];
  if (typeof plain === "string" && !railsBlank(plain)) {
    return plain;
  }
  const map = object[`${key}Map`];
  return isObject(map) ? text(Object.values(map)[0]) : null;
}

function httpString(value: string | null): string | null {
  return value === null || value.length > MAX_URL_LENGTH ? null : (httpUrl(value)?.href ?? null);
}

// JsonLdHelper#url_to_href.
function urlOf(value: unknown, mediaType?: string): string | null {
  const links = asArray(value);
  const preferred =
    mediaType === undefined
      ? undefined
      : links.find((link) => isObject(link) && link.mediaType === mediaType && typeof link.href === "string");
  const link = preferred ?? links[0];
  const href = typeof link === "string" ? link : isObject(link) && typeof link.href === "string" ? link.href : null;
  return httpString(href);
}

function timeOf(value: unknown): string | null {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// StatusParser#audience_to/cc. Public is always kept, so cutting a long list never changes the visibility.
function audience(object: Json, key: "to" | "cc", activity: Json | null): string[] {
  const listed = asArray(object[key] ?? activity?.[key]).flatMap((value) => idOf(value) ?? []);
  const unique = [...new Set(listed)];
  return [...unique.filter(isPublicCollection), ...unique.filter((uri) => !isPublicCollection(uri))].slice(
    0,
    MAX_STATUS_AUDIENCE,
  );
}

// Mastodon's Tag::HASHTAG_NAME_RE, with at least one non-digit.
const TAG_NAME = /^[\p{L}\p{M}\p{Nd}_\u00B7\u30FB\u200C]+$/u;

function hashtag(name: unknown): string | null {
  if (typeof name !== "string") {
    return null;
  }
  const normalized = hashtagObjectName(name);
  return normalized.length <= MAX_TAG_LENGTH && TAG_NAME.test(normalized) && !/^[\p{Nd}_]+$/u.test(normalized)
    ? normalized
    : null;
}

function mediaType(type: unknown, mime: unknown): RemoteMediaInput["type"] {
  const essence = typeof mime === "string" ? (mime.split(";")[0] ?? "").trim().toLowerCase() : "";
  const top = essence.split("/")[0];
  if (top === "image") {
    return "image";
  }
  if (top === "video") {
    return "video";
  }
  if (top === "audio") {
    return "audio";
  }
  if (essence === "") {
    if (typeIs(type, ["Image"])) {
      return "image";
    }
    if (typeIs(type, ["Video"])) {
      return "video";
    }
    if (typeIs(type, ["Audio"])) {
      return "audio";
    }
  }
  return "unknown";
}

function dimension(value: unknown): number | null {
  return isDocumentDimension(value) ? value : null;
}

// MediaAttachment#focus= as MediaAttachmentParser#focus passes it; a value on which Ruby's to_f raises gives none
// (docs/mastodon-deviations.md, "Media"). null: none, which an Update reads as keeping the stored focus.
function focusOf(value: unknown): Focus | null {
  if (typeof value === "string") {
    return parseFocus(value) ?? null;
  }
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  const coordinates: number[] = [];
  for (const entry of (value as unknown[]).slice(0, 2)) {
    if (typeof entry === "number" || entry === null) {
      coordinates.push(focusCoordinate(entry ?? 0));
    } else if (typeof entry === "string") {
      coordinates.push(focusCoordinate(Number.parseFloat(entry)));
    } else {
      return null;
    }
  }
  const [x = 0, y = 0] = coordinates;
  return { x, y };
}

// Create#process_attachments, create.rb:306: Rails' present?.
function hrefPresent(href: unknown): boolean {
  if (typeof href === "string") {
    return !railsBlank(href);
  }
  if (Array.isArray(href)) {
    return href.length > 0;
  }
  if (typeof href === "object" && href !== null) {
    return Object.keys(href).length > 0;
  }
  return href !== undefined && href !== null && href !== false;
}

// PreviewCardParser#url (preview_card_parser.rb:15-20) and unsupported_uri_scheme? (json_ld_helper.rb:95-97) over
// Addressable 2.9.2, judged on the raw text: WHATWG parsing would invent an authority Addressable keeps absent.
// "skip": Mastodon does not collect it; { href: null }: no card.
function cardLinkHref(href: string): CardLink | "skip" {
  const prefix = /^https?:\/\/([^/?#]*)/i.exec(href);
  if (prefix === null) {
    return "skip";
  }
  const emptyAuthority = prefix[1] === "";
  if (emptyAuthority && href[prefix[0].length] !== "/") {
    return "skip";
  }
  if (href.length > CARD_RAW_HREF_LIMIT || emptyAuthority) {
    return { href: null };
  }
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return "skip";
  }
  return { href: url.href.length > CARD_URL_LIMIT ? null : url.href };
}

// Create#process_attachments (create.rb:306-310) and LinkCrawlWorker of @links.first (:89). A present href that is not
// a string is skipped, where Addressable fails the whole activity (docs/mastodon-deviations.md, "Link previews").
function cardLinkOf(object: Json): CardLink | null {
  for (const attachment of asArray(object.attachment)) {
    if (!isObject(attachment) || typeof attachment.href !== "string") {
      continue;
    }
    const link = cardLinkHref(attachment.href);
    if (link !== "skip") {
      return link;
    }
  }
  return null;
}

// Create#process_attachments. Mastodon reads no declared width, height or duration and measures the file, which Kopje
// does not (NET-3), so the declared values are what a client sees.
function mediaOf(object: Json): RemoteMediaInput[] {
  const media: RemoteMediaInput[] = [];
  for (const attachment of asArray(object.attachment)) {
    if (media.length >= MAX_STATUS_MEDIA) {
      break;
    }
    if (!isObject(attachment) || hrefPresent(attachment.href)) {
      continue;
    }
    const url = storedMediaLink(urlOf(attachment.url));
    if (url === null) {
      continue;
    }
    const icon = attachment.icon;
    media.push({
      type: mediaType(attachment.type, attachment.mediaType),
      url,
      previewUrl: storedMediaLink(
        httpString(typeof icon === "string" ? icon : isObject(icon) ? (text(icon.url) ?? null) : null),
      ),
      description: storedMediaDescription(remoteDescription(attachment)),
      focus: focusOf(attachment.focalPoint),
      width: dimension(attachment.width),
      height: dimension(attachment.height),
      duration: documentDuration(attachment.duration),
      // MediaAttachmentParser#blurhash: only when supported_blurhash? holds.
      blurhash: storedBlurhash(attachment.blurhash),
    });
  }
  return media;
}

function tagsOf(object: Json): { mentions: string[]; tags: string[] } {
  const mentions = new Set<string>();
  const tags = new Set<string>();
  for (const tag of asArray(object.tag)) {
    if (!isObject(tag)) {
      continue;
    }
    if (typeIs(tag.type, ["Hashtag"]) && tags.size < MAX_STATUS_TAGS) {
      const name = hashtag(tag.name);
      if (name !== null) {
        tags.add(name);
      }
    } else if (typeIs(tag.type, ["Mention"]) && mentions.size < MAX_STATUS_MENTION_TAGS) {
      const href = typeof tag.href === "string" ? tag.href : null;
      if (href !== null && href.length <= MAX_URL_LENGTH) {
        mentions.add(href);
      }
    }
  }
  return { mentions: [...mentions], tags: [...tags] };
}

// create.rb's process_tags (Mastodon reads only a FeaturedCollection tag's id). The fragment is dropped because no
// lookup compares it. Nothing of an embedded collection is read: a tag only references a collection Kopje stores.
function collectionTags(object: Json): string[] {
  const ids = new Set<string>();
  for (const tag of asArray(object.tag)) {
    if (ids.size >= MAX_TAG_LINK_CANDIDATES) {
      break;
    }
    if (isObject(tag) && typeIs(tag.type, ["FeaturedCollection"])) {
      const id = typeof tag.id === "string" ? tag.id.split("#", 1)[0]! : null;
      if (id !== null && utf8Length(id) <= COLLECTION_URI_BYTES && URL.canParse(id)) {
        ids.add(id);
      }
    }
  }
  return [...ids];
}

function isoOf(value: unknown): string | null {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

// ActivityPub::Parser::PollParser. RES-4: a choice changed by cutting is marked cut, as a vote could not name it.
function pollOf(object: Json): RemotePollInput | null {
  const items = Array.isArray(object.anyOf) ? object.anyOf : Array.isArray(object.oneOf) ? object.oneOf : null;
  if (!typeIs(object.type, ["Question"]) || items === null) {
    return null;
  }
  const options: string[] = [];
  const tallies: number[] = [];
  const cut: number[] = [];
  for (const item of items) {
    if (options.length >= MAX_REMOTE_OPTIONS) {
      break;
    }
    const title = isObject(item) ? (text(item.name) ?? text(item.content)) : null;
    if (title === null || !isObject(item)) {
      continue;
    }
    const kept = cutCodeUnits(title.toWellFormed(), MAX_REMOTE_OPTION_LENGTH);
    if (kept !== title) {
      cut.push(options.length);
    }
    options.push(kept);
    tallies.push((isObject(item.replies) ? storedCount(item.replies.totalItems) : null) ?? 0);
  }
  if (options.length === 0) {
    return null;
  }
  const closed = object.closed;
  const closedNow = closed !== undefined && closed !== null && closed !== false && typeof closed !== "string";
  return {
    options,
    tallies,
    multiple: Array.isArray(object.anyOf),
    expiresAt: typeof closed === "string" ? isoOf(closed) : closedNow ? null : isoOf(object.endTime),
    closedNow,
    votersCount: storedCount(object.votersCount),
    cut,
  };
}

// StatusParser#quote_uri's order.
const QUOTE_PROPERTIES = ["quote", "_misskey_quote", "quoteUrl", "quoteUri"] as const;

function firstOf(object: Json, key: string): unknown {
  return asArray(object[key])[0];
}

// StatusParser#quote_uri, #legacy_quote?, #deleted_quote? and #quote_approval_uri. An embedded quoted Note is parsed
// one level deep, for the Store to take only when it is the quoting author's own.
function quoteOf(object: Json, embed: boolean): RemoteQuoteInput | null {
  const quote = firstOf(object, "quote");
  const uriOf = (value: unknown) => httpString(idOf(value));
  if (isObject(quote) && typeIs(quote.type, ["Tombstone"])) {
    const uri = [quote, ...QUOTE_PROPERTIES.slice(1).map((key) => firstOf(object, key))]
      .map(uriOf)
      .find((value) => value !== null);
    return { uri: uri ?? null, legacy: false, tombstone: true, approvalUri: null };
  }
  const uri = QUOTE_PROPERTIES.map((key) => uriOf(firstOf(object, key))).find((value) => value !== null);
  if (uri === undefined) {
    return null;
  }
  const embedded = embed && isObject(quote) ? parseRemoteStatus(quote, null, false) : null;
  return {
    uri,
    legacy: quote === undefined || quote === null,
    tombstone: false,
    approvalUri: uriOf(firstOf(object, "quoteAuthorization")),
    embedded: embedded !== null && embedded.uri === uri ? embedded : null,
  };
}

// Mastodon's reading depends only on which distinct values a half lists (uniq!, then deletes of strings), so each
// string is kept once and anything else as one null. RES-2 bounds the input.
export function policyHalf(entries: readonly unknown[]): (string | null)[] {
  const strings = new Set<string>();
  let other = false;
  for (const entry of entries) {
    if (typeof entry === "string") {
      strings.add(entry);
    } else {
      other = true;
    }
  }
  return other ? [...strings, null] : [...strings];
}

// StatusParser#quote_policy's input; a "" matches a collection the author names none of, as Mastodon stores it.
function quotePolicyOf(object: Json): RemoteQuotePolicyInput | null {
  const policy = isObject(object.interactionPolicy) ? object.interactionPolicy.canQuote : undefined;
  if (!isObject(policy)) {
    return null;
  }
  const half = (value: unknown) => policyHalf(asArray(value));
  return { automatic: half(policy.automaticApproval), manual: half(policy.manualApproval) };
}

// Mastodon's parse_urls and skip_link? (fetch_link_card_service.rb:79-106): rel and class tests are case-sensitive
// substrings. The mention test needs the stored mentions, so the Store applies it.
function cardCandidate(anchor: RawAnchor): CardCandidate | null {
  const href = anchor.href;
  if (href === undefined || (anchor.rel ?? "").includes("tag") || /u-url|h-card/.test(anchor.class ?? "")) {
    return null;
  }
  const raw = href.length > CARD_RAW_HREF_LIMIT ? null : href;
  // A relative reference or another scheme fails bad_url?'s host or scheme test, so it is skipped.
  const scheme = /^[\t\n\f\r ]*([A-Za-z][A-Za-z0-9+.-]*):/.exec(href)?.[1]?.toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    return { raw, url: "skip" };
  }
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { raw, url: "invalid" };
  }
  if (url.hostname === "") {
    return { raw, url: "skip" };
  }
  return { raw, url: { href: url.href.length > CARD_URL_LIMIT ? null : url.href, host: url.host } };
}

// Measured as identity-bounds.ts measures a stored one. An OStatus-era `tag:` atomUri, which no Mastodon makes now and
// only converted data keeps, is not read (docs/mastodon-deviations.md, "Retractions and edits of remote statuses").
export function statusIdentity(value: unknown): string | null {
  return typeof value === "string" && withinIdentityBound(value, STATUS_URI_LIMIT) && httpString(value) !== null
    ? value
    : null;
}

// ActiveSupport's Object#blank?.
function blank(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === false ||
    (typeof value === "string" && railsBlank(value)) ||
    (Array.isArray(value) && value.length === 0) ||
    (isObject(value) && Object.keys(value).length === 0)
  );
}

// non_matching_uri_hosts?.
function identityOn(value: unknown, origin: string): string | null {
  const uri = statusIdentity(value);
  return uri !== null && new URL(uri).origin === origin ? uri : null;
}

// FetchRepliesService#filter_replies.
export function createPageItems(page: Json, origin: string): string[] {
  return (itemsOf(page) ?? [])
    .map((item) => identityOn(idOf(item), origin))
    .filter((uri): uri is string => uri !== null)
    .slice(0, CREATE_WALK_ITEMS);
}

// Mastodon 4.7.5's Create#fetch_replies (create.rb:400-410; FetchRepliesService#call, collection_items with
// max_pages 1). A URI is fetched later, only on `origin`.
export function createRepliesOf(value: unknown, origin: string): RemoteRepliesInput | null {
  if (blank(value)) {
    return null;
  }
  if (!isObject(value)) {
    const uri = identityOn(value, origin);
    return uri === null ? null : { stage: "collection", uri };
  }
  const first = value.first;
  if (!blank(first) && !isObject(first)) {
    const uri = identityOn(first, origin);
    return uri === null ? null : { stage: "page", uri };
  }
  const items = createPageItems(isObject(first) && !blank(first) ? first : value, origin);
  return items.length === 0 ? null : { items };
}

// StatusParser falls back to the activity's addressing.
export function parseRemoteStatus(
  object: unknown,
  activity: Json | null = null,
  embedQuote = true,
): RemoteStatusInput | null {
  if (!isObject(object)) {
    return null;
  }
  const converted = typeIs(object.type, CONVERTED_TYPES);
  if (!typeIs(object.type, STATUS_TYPES) && !converted) {
    return null;
  }
  const uri = statusIdentity(object.id);
  if (uri === null) {
    return null;
  }
  const href = urlOf(object.url, "text/html");
  const url = href !== null && withinIdentityBound(href, STATUS_URI_LIMIT) ? href : null;
  const summary = languageString(object, "summary");
  let html: string;
  if (converted) {
    // StatusParser#processed_text.
    const title = languageString(object, "name");
    const link = escapeHtml(url ?? uri);
    html = [title === null ? null : `<h2>${title}</h2>`, summary, `<a href="${link}">${link}</a>`]
      .filter((part) => part !== null)
      .join("\n\n");
  } else {
    html = languageString(object, "content") ?? "";
  }
  const cardCandidates: CardCandidate[] = [];
  const content = sanitizeRemoteContent(storedText(html), (anchor) => {
    const candidate = cardCandidates.length < CARD_CANDIDATES ? cardCandidate(anchor) : null;
    if (candidate !== null) {
      cardCandidates.push(candidate);
    }
  });
  const { mentions, tags } = tagsOf(object);
  const inReplyTo = idOf(object.inReplyTo);
  // ActivityPub::Activity::Create reads `conversation`, not `context`.
  const conversation = isConversationId(object.conversation) ? object.conversation : null;
  return {
    uri,
    atomUri: statusIdentity(object.atomUri),
    url,
    attributedTo: idOf(asArray(object.attributedTo)[0]),
    content,
    text: remoteHtmlText(content),
    spoilerText: converted
      ? ""
      : cutJsonString(cutCodeUnits(storedText(summary ?? ""), MAX_SPOILER_LENGTH), SPOILER_BYTES),
    // As Mastodon's boolean column casts it (create.rb:115, process_status_update_service.rb:184): "" is nil.
    sensitive: railsBoolean(object.sensitive ?? false),
    language: languageOf(object),
    published: timeOf(object.published),
    updated: timeOf(object.updated),
    inReplyTo: inReplyTo === null || inReplyTo.length > MAX_URL_LENGTH ? null : inReplyTo,
    conversation,
    to: audience(object, "to", activity),
    cc: audience(object, "cc", activity),
    mentions,
    tags,
    collectionTags: collectionTags(object),
    emojiTags: emojiCandidates(object.tag),
    media: mediaOf(object),
    // A reply to a local poll names its vote (ActivityPub::Activity::Create#poll_vote?).
    name: converted ? null : text(object.name),
    poll: converted ? null : pollOf(object),
    quote: quoteOf(object, embedQuote),
    quotePolicy: quotePolicyOf(object),
    cardLink: cardLinkOf(object),
    cardCandidates,
    replies: createRepliesOf(object.replies, new URL(uri).origin),
    untrustedFavourites: untrustedCount(object.likes),
    untrustedReblogs: untrustedCount(object.shares),
    raw: JSON.stringify(object),
  };
}

export type FetchedStatus =
  | { kind: "ok"; status: RemoteStatusInput }
  | { kind: "transient" }
  // url: the URL that answered, after same-origin redirects; only a 404 at the status's URI itself removes it.
  | { kind: "gone"; status: 404 | 410; url: string }
  | { kind: "unusable" };

// `loader` is the request's signed, budgeted loader (NET-1, NET-4). It has checked the document's id against its origin
// (ID-2); the parsed id must be that same id.
export async function fetchRemoteStatus(
  uri: string,
  loader: DocumentLoader,
  activity: Json | null = null,
): Promise<FetchedStatus> {
  let document: unknown;
  try {
    document = (await loader(uri)).document;
  } catch (error) {
    const status = error instanceof FetchError ? error.response?.status : undefined;
    if (error instanceof FetchError && (status === 404 || status === 410)) {
      return { kind: "gone", status, url: error.url.href };
    }
    return { kind: isTransientLoadError(error) ? "transient" : "unusable" };
  }
  if (!withinJsonBounds(document)) {
    return { kind: "unusable" };
  }
  const status = parseRemoteStatus(document, activity);
  return status === null || new URL(status.uri).origin !== new URL(uri).origin
    ? { kind: "unusable" }
    : { kind: "ok", status };
}
