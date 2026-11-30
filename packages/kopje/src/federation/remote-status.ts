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
// JSON as received: values as strings, objects with an id, or arrays of either. Note and Question are statuses;
// Article, Page, Image, Audio, Video and Event are converted as Mastodon converts them (the name as a heading, the
// summary, and a link to the url, with no content warning). Everything is bounded (RES-2, RES-4) and sanitized
// (HTML-1); URLs are http(s) only (HTML-3). Quotes are read from quote, _misskey_quote, quoteUrl and quoteUri
// (quoteOf); Misskey's other extensions (_misskey_content, _misskey_summary) and everything else not read here stay in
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

// A natural-language value: the plain property when present by Rails' `present?` (railsBlank; StatusParser#text,
// #spoiler_text, #title), else the first entry of its language map.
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

// JsonLdHelper#url_to_href: a string, a Link (its href), or an array of them, preferring the given media type.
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

// Mastodon's addressing (StatusParser#audience_to/cc): the object's, else the activity's. Public is always kept, so
// cutting a long list never changes the visibility.
function audience(object: Json, key: "to" | "cc", activity: Json | null): string[] {
  const listed = asArray(object[key] ?? activity?.[key]).flatMap((value) => idOf(value) ?? []);
  const unique = [...new Set(listed)];
  return [...unique.filter(isPublicCollection), ...unique.filter((uri) => !isPublicCollection(uri))].slice(
    0,
    MAX_STATUS_AUDIENCE,
  );
}

// Tag names Mastodon would accept (Tag::HASHTAG_NAME_RE): letters, marks, digits, _ and the separators it allows,
// with at least one non-digit.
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

// A remote attachment's focalPoint as MediaAttachment#focus= casts it (MediaAttachmentParser#focus passes it as given),
// each coordinate kept as focusCoordinate keeps it; null: none, which an Update reads as keeping the stored focus. A
// string is read as an upload's focus (parseFocus). An array that is not empty is read by its first two entries, a
// number as given, null as 0 and a string by parseFloat, a missing second as 0; a boolean, object or array among them,
// on which Ruby's to_f raises and Mastodon fails the activity, gives none, and later entries are not read. Anything
// else (null, a boolean, a number, an object, an empty array) gives none (docs/mastodon-deviations.md, "Media").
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

// Whether an attachment's href is a link's (Create#process_attachments, create.rb:306: Rails' present?): a string that
// is not blank, or any value but null, false, [] and {}.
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

// A FEP-8967 Link's href as Mastodon 4.7 collects it (PreviewCardParser#url, preview_card_parser.rb:15-20, and
// unsupported_uri_scheme?, json_ld_helper.rb:95-97, over Addressable 2.9.2's parse and normalize), judged on the raw
// text before WHATWG parsing, which would invent an authority Addressable keeps absent: "skip" for one Mastodon does
// not collect, else the card's link ({ href: null }: no card). In order: http(s) in any case at the very start and
// followed at once by `//`, else skipped (another scheme, no authority, leading whitespace, a blank href); an empty
// authority ending the href or before `?` or `#` (Addressable raises), skipped; past CARD_RAW_HREF_LIMIT, no card; an
// empty authority before a path (kept by Addressable, so Mastodon's fetch fails), no card; unparsable by WHATWG
// (which parses no http(s) URL without a host), skipped; else its WHATWG href, no card past CARD_URL_LIMIT.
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

// The card's link a status's FEP-8967 Link attachments give (Create#process_attachments, create.rb:306-310, and
// LinkCrawlWorker of @links.first, :89): the first attachment, in order and past the media's cap, whose href is a
// string that cardLinkHref does not skip (a blank one, media for mediaOf, fails its prefix); null: none, and the
// anchors decide (domain/link-cards.ts remoteCardLink). A present href that is not a string is skipped, where
// Addressable raises a TypeError that fails the whole activity (docs/mastodon-deviations.md, "Link previews").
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

// Create#process_attachments: links (a present href) are preview cards, not media; at most MAX_STATUS_MEDIA with a
// usable url. Each declared width, height and duration is read and stored on its own, whatever the type (#1896):
// Mastodon reads none of them and measures the file it downloads, which Kopje does not (NET-3), so these are what a
// client sees, the edges only as a pair (status-presenter.ts presentedOriginal).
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
      // MediaAttachmentParser#description (`mastodon#39590`).
      description: storedMediaDescription(remoteDescription(attachment)),
      focus: focusOf(attachment.focalPoint),
      width: dimension(attachment.width),
      height: dimension(attachment.height),
      duration: documentDuration(attachment.duration),
      // MediaAttachmentParser#blurhash: the value sent when supported_blurhash? holds, else none.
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

// The ids of the Note's FeaturedCollection tags (create.rb's process_tags: a tag whose type is or includes
// FeaturedCollection, as typeIs reads Hashtag; Mastodon reads only its id), each a URL without its fragment, which no
// lookup compares, of at most COLLECTION_URI_BYTES UTF-8 bytes (a remote collection's stored id: the cap reads what a
// lookup compares, so a fragment pads nothing out), distinct, the first MAX_TAG_LINK_CANDIDATES in tag order (#1589's
// D26). Each goes to the Store's one resolver (domain/collections.ts namedCollection), which names a local collection
// by any address its routes serve, http included, and applies a remote collection's stored form (https) only to what
// names a remote one. Nothing of an embedded collection is read: a tag only references a collection Kopje stores.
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

// ActivityPub::Parser::PollParser: the poll of a Question, from its anyOf (multiple) or oneOf items, each a choice by
// its name (or content) with its votes in replies.totalItems; it ends when closed says (a time, or now for any other
// true value), else at endTime. Choices without a name are left out with their votes. At most MAX_REMOTE_OPTIONS
// choices, each well-formed (a lone surrogate becomes U+FFFD) and cut to MAX_REMOTE_OPTION_LENGTH code units without
// splitting a surrogate pair (RES-4); a choice so changed is marked cut, as a vote could not name it. null: not a poll.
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

// The properties that name a quoted status, in the order Mastodon reads them (StatusParser#quote_uri).
const QUOTE_PROPERTIES = ["quote", "_misskey_quote", "quoteUrl", "quoteUri"] as const;

function firstOf(object: Json, key: string): unknown {
  return asArray(object[key])[0];
}

// StatusParser#quote_uri, #legacy_quote?, #deleted_quote? and #quote_approval_uri: the first http(s) URI the quote
// properties name, in Mastodon's order; legacy when the Note has no `quote` (Misskey's and Fedibird's properties
// only); a `quote` that is a Tombstone is a deleted quote whether or not it has an id (Mastodon's has none), its uri
// its id or the first the other properties name. The stamp is the first quoteAuthorization, http(s) only (the Store
// drops one of its own origin). An object in `quote` is also kept as the embedded quoted Note, parsed one level deep
// (its own quote is never embedded further), for the Store to take only when it is the quoting author's own. null: the
// Note quotes nothing.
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

// One half of an interaction policy as the Store reads it (remote-actors.ts subpolicyReader), from every entry it
// lists: each string once, as listed, whatever its length, as Mastodon compares it, and one null when it lists anything
// that is not a string. Mastodon's reading depends only on which distinct values a half lists (uniq!, then deletes of
// strings, which leave every value that is not a string), so this reads the whole list as Mastodon does. A received
// object holds at most MAX_JSON_NODES values (json-bounds.ts, RES-2) and its strings are within its body's bound
// (INBOX_BODY_LIMIT or DOCUMENT_BODY_LIMIT, 1 MiB), as the raw object the input carries is, and each half is read in
// one pass here and one in the Store; the stored collections they are compared with have no fixed bound
// (collection-requests.ts collectionSql). Also canFeature's (remote-actor.ts featurePolicyOf).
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

// StatusParser#quote_policy's input: interactionPolicy.canQuote's automaticApproval and manualApproval, each as
// as_array reads it (policyHalf; a "" matches a collection the author names none of, as Mastodon stores it). The Store
// turns them into Mastodon's flags with the author's collections (remote-statuses.ts remoteQuotePolicy). null: the
// Note states no policy.
function quotePolicyOf(object: Json): RemoteQuotePolicyInput | null {
  const policy = isObject(object.interactionPolicy) ? object.interactionPolicy.canQuote : undefined;
  if (!isObject(policy)) {
    return null;
  }
  const half = (value: unknown) => policyHalf(asArray(value));
  return { automatic: half(policy.automaticApproval), manual: half(policy.manualApproval) };
}

// A link card's candidate of a raw anchor (Mastodon's parse_urls and skip_link?, fetch_link_card_service.rb:79-106),
// or null when it is skipped: no href (Addressable parses none), a rel that holds "tag" or a class that holds "u-url"
// or "h-card" (substrings, case-sensitive). The mention test needs the stored mentions: the Store applies it
// (domain/link-cards.ts remoteCardLink).
function cardCandidate(anchor: RawAnchor): CardCandidate | null {
  const href = anchor.href;
  if (href === undefined || (anchor.rel ?? "").includes("tag") || /u-url|h-card/.test(anchor.class ?? "")) {
    return null;
  }
  const raw = href.length > CARD_RAW_HREF_LIMIT ? null : href;
  // A relative reference or another scheme has no host or is not http(s) for bad_url?, so it is skipped; only an
  // http(s) URL the parser refuses is invalid.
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

// A status identity as Kopje reads one, an object's id or its atomUri: an http(s) URI within STATUS_URI_LIMIT, measured
// as the projection measures a stored one (identity-bounds.ts), kept as written; else null. An OStatus-era `tag:`
// atomUri (OStatus::TagManager, app/lib/ostatus/tag_manager.rb:22) is not read (docs/mastodon-deviations.md,
// "Retractions and edits of remote statuses").
export function statusIdentity(value: unknown): string | null {
  return typeof value === "string" && withinIdentityBound(value, STATUS_URI_LIMIT) && httpString(value) !== null
    ? value
    : null;
}

// Object#blank? of a JSON value (ActiveSupport): null, false, a blank string, an empty array or object.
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

// A status identity on `origin` (non_matching_uri_hosts? against the status's), else null.
function identityOn(value: unknown, origin: string): string | null {
  const uri = statusIdentity(value);
  return uri !== null && new URL(uri).origin === origin ? uri : null;
}

// A first page's items as Create#fetch_replies takes them (FetchRepliesService#filter_replies): the ids
// (value_or_id) on `origin`, the first CREATE_WALK_ITEMS of them.
export function createPageItems(page: Json, origin: string): string[] {
  return (itemsOf(page) ?? [])
    .map((item) => identityOn(idOf(item), origin))
    .filter((uri): uri is string => uri !== null)
    .slice(0, CREATE_WALK_ITEMS);
}

// A status's replies as Mastodon 4.7.5's Create#fetch_replies reads them (create.rb:400-410; FetchRepliesService#call,
// JsonLdHelper#collection_items with max_pages 1), the status being on `origin`: none when blank; an embedded
// collection's first page, embedded (its `first`, or the collection itself when that is blank), gives its
// createPageItems; a URI for the collection, or for its first page, is fetched later (FetchRepliesWorker, and
// fetch_collection_page in 4.7.5 even for an embedded collection), only on `origin`. null for none, or for nothing that
// would be read (another origin, a first page with no such item). A walk reads a fetched collection the same way
// (federation/replies.ts).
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

// The status an object describes, or null if it is not one Kopje stores. `activity` supplies to and cc when the
// object has none (StatusParser falls back to the activity's addressing). embedQuote: keep a Note embedded as the
// quoted status (false for an embedded one itself).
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
    // StatusParser#processed_text: the title as a heading, the summary, and a link to the object.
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
  // Mastodon's `conversation` (ActivityPub::Activity::Create reads it, and not `context`): any identifier, a tag: URI
  // included, of a bounded length (isConversationId, which the backfill of migration 0009 applies to stored objects).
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
    // `@status_parser.sensitive || false` as Mastodon's boolean column casts it (create.rb:115,
    // process_status_update_service.rb:184): absent, null and false are false, and "" is nil (RemoteStatusInput).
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
    // A Note's name: in reply to a local poll, a vote (ActivityPub::Activity::Create#poll_vote?).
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
  // The document answers 404 or 410. url: the URL that answered, after the same-origin redirects the safe loader
  // follows (its FetchError's); only a 404 at the status's URI itself removes the status, and only where the caller
  // says so (actor-gone.ts goneAt, domain/remote-collections.ts completePinFetches).
  | { kind: "gone"; status: 404 | 410; url: string }
  | { kind: "unusable" };

// A status fetched by its id through `loader` (the request's signed, budgeted loader: NET-1, NET-4). The loader has
// checked the document's id against its origin (ID-2); the parsed id must be that same id.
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
