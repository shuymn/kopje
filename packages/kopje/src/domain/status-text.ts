import { LinkifyIt } from "linkify-it";

import { railsBlank } from "../platform/rails-blank";
import { storedText } from "../platform/stored-bounds";
import { cutCodeUnits } from "../security/html";
import { escapeHtml } from "./plain-text";
import { normalizeTag } from "./tag-name";

// Plain status text to safe HTML, as Mastodon 4's TextFormatter does: everything escaped; http(s) URLs, mentions of
// known accounts and hashtags linked; blank lines separate paragraphs, single newlines become <br />. URLs are found by
// linkify-it (no hand-written URL pattern); mentions and hashtags use Mastodon's own patterns.

// Only absolute http(s) links, as Mastodon (extract_url_without_protocol: false).
const linkify = new LinkifyIt({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false })
  .add("ftp:", null)
  .add("mailto:", null)
  .add("//", null);

// Ruby's [[:word:]] and [[:alpha:]] under Unicode.
const WORD = "\\p{L}\\p{M}\\p{Nd}\\p{Pc}";
const ALPHA = "\\p{L}\\p{M}";
const TAG_SEPARATORS = "_\\u00B7\\u30FB\\u200C";

// Account::MENTION_RE: @user or @user@domain, not preceded by a word character, = or /.
const MENTION = `(?<![=/${WORD}])@([a-z0-9_]+(?:[a-z0-9_.-]+[a-z0-9_]+)?)(?:@([${WORD}.-]+[${WORD}]+))?`;
// Tag::HASHTAG_NAME_PAT and Tag::HASHTAG_RE: #name or ＃name at the text's start or after whitespace (Ruby's [[:space:]]
// is White_Space, which holds U+0085 and not U+FEFF, unlike JavaScript's \s; Mastodon 4.7.5, tag.rb:44). Without the m
// flag ^ is the text's start; a newline is White_Space, as after Ruby's line-start ^.
const HASHTAG_NAME = `[${WORD}_][${WORD}${TAG_SEPARATORS}]*[${ALPHA}${TAG_SEPARATORS}][${WORD}${TAG_SEPARATORS}]*[${WORD}_]|[${WORD}_]*[${ALPHA}][${WORD}_]*`;
const HASHTAG = `(?<=^|\\p{White_Space})[#＃](${HASHTAG_NAME})`;
const ENTITY = new RegExp(`${MENTION}|${HASHTAG}`, "giu");
const HASHTAG_NAME_ONLY = new RegExp(`^(?:${HASHTAG_NAME})$`, "iu");

// RES-2: raw input bound, checked before parsing. statusLength counts a URL as 23 and a remote mention by its username,
// so the counted 500 says nothing of the raw size; without it a status padded with long URLs could be as large as the
// request body. Posting and editing refuse text and spoiler longer than this together, with Mastodon's length error. 20
// UTF-16 units per counted character leaves room for 500 graphemes of long emoji sequences.
export const MAX_RAW_LENGTH = 10_000;
// twitter-text's maximum URL length: a longer run is not a link (and counts as text).
export const MAX_URL_LENGTH = 4096;

export function exceedsRawLength(text: string, spoilerText: string): boolean {
  return text.length + spoilerText.length > MAX_RAW_LENGTH;
}

// StatusLengthValidator::MAX_CHARS.
export const MAX_STATUS_CHARACTERS = 500;

// ActiveSupport's String#blank? over the stored text (storedText).
export function blankText(text: string): boolean {
  return railsBlank(storedText(text));
}

export type MentionRef = { username: string; domain: string | null };

export type Segment =
  | { kind: "text"; text: string }
  | { kind: "url"; url: string; text: string }
  | { kind: "mention"; username: string; domain: string | null; text: string }
  | { kind: "tag"; name: string; text: string };

export type ParsedText = { segments: Segment[]; mentions: MentionRef[]; tags: string[] };

function urlMatches(text: string): { index: number; lastIndex: number; raw: string; url: string }[] {
  return (linkify.match(text) ?? []).filter((match) => match.raw.length <= MAX_URL_LENGTH);
}

// Throws past MAX_RAW_LENGTH: callers check exceedsRawLength first, so nothing unbounded is parsed.
export function parseStatusText(source: string): ParsedText {
  if (source.length > MAX_RAW_LENGTH) {
    throw new RangeError(`status text over ${MAX_RAW_LENGTH} code units`);
  }
  const text = source.replace(/\r\n?/g, "\n");
  const segments: Segment[] = [];
  let at = 0;
  for (const match of urlMatches(text)) {
    pushEntities(text, at, match.index, segments);
    segments.push({ kind: "url", url: match.url, text: match.raw });
    at = match.lastIndex;
  }
  pushEntities(text, at, text.length, segments);
  const mentions = new Map<string, MentionRef>();
  const tags = new Set<string>();
  for (const segment of segments) {
    if (segment.kind === "mention") {
      mentions.set(mentionKey(segment), { username: segment.username, domain: segment.domain });
    } else if (segment.kind === "tag") {
      tags.add(normalizeTag(segment.name));
    }
  }
  return { segments, mentions: [...mentions.values()], tags: [...tags] };
}

// Matched on the whole text before `end`, from `start`, so a lookbehind sees the character before the slice (the end of
// a URL), as Mastodon's extractor scans the whole text.
function pushEntities(text: string, start: number, end: number, out: Segment[]): void {
  const entity = new RegExp(ENTITY, "giu");
  entity.lastIndex = start;
  let at = start;
  for (const match of text.slice(0, end).matchAll(entity)) {
    const [raw, username, domain, tag] = match;
    if (match.index > at) {
      out.push({ kind: "text", text: text.slice(at, match.index) });
    }
    if (username !== undefined) {
      out.push({ kind: "mention", username, domain: domain === undefined ? null : normalizeDomain(domain), text: raw });
    } else if (tag !== undefined && normalizeTag(tag) !== "") {
      out.push({ kind: "tag", name: tag, text: raw });
    } else {
      // A name of characters a hashtag cannot hold (a lone combining mark) normalizes to nothing: it is text.
      out.push({ kind: "text", text: raw });
    }
    at = match.index + raw.length;
  }
  if (at < end) {
    out.push({ kind: "text", text: text.slice(at, end) });
  }
}

// IDN domains compare in their ASCII form; anything the URL parser rejects stays lowercased as written.
function normalizeDomain(domain: string): string {
  try {
    return new URL(`https://${domain}`).hostname;
  } catch {
    return domain.toLowerCase();
  }
}

export function mentionKey(mention: MentionRef): string {
  return `${mention.username.toLowerCase()}@${mention.domain ?? ""}`;
}

// Tag::HASHTAG_NAME_RE. RES-2: a status holds at most 500 characters, so no hashtag is longer than 1,000 UTF-16 code
// units and the pattern never runs on more; the profile's tagged tab takes a segment of at most as many.
export const MAX_HASHTAG_NAME_LENGTH = 1000;

export function isHashtagName(name: string): boolean {
  return name.length <= MAX_HASHTAG_NAME_LENGTH && HASHTAG_NAME_ONLY.test(name);
}

// Unresolved mentions stay text.
export type MentionTarget = { url: string; username: string };

export type RenderOptions = {
  mention: (mention: MentionRef) => MentionTarget | undefined;
  tagUrl: (name: string) => string;
};

// Before paragraphs (renderStatusHtml).
export function renderSegmentHtml(segment: Segment, options: RenderOptions): string {
  switch (segment.kind) {
    case "text":
      return escapeHtml(segment.text);
    case "url":
      return linkHtml(segment.url);
    case "mention": {
      const target = options.mention(segment);
      return target === undefined
        ? escapeHtml(segment.text)
        : `<span class="h-card"><a href="${escapeHtml(target.url)}" class="u-url mention">@<span>${escapeHtml(target.username)}</span></a></span>`;
    }
    case "tag":
      return `<a href="${escapeHtml(options.tagUrl(normalizeTag(segment.name)))}" class="mention hashtag" rel="tag">#<span>${escapeHtml(segment.name)}</span></a>`;
  }
}

export function renderStatusHtml(segments: readonly Segment[], options: RenderOptions): string {
  const inline = segments.map((segment) => renderSegmentHtml(segment, options)).join("");
  // Every newline left in the output comes from text segments, so paragraphs can be cut on the rendered HTML.
  return inline
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "")
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, "<br />")}</p>`)
    .join("");
}

// HTML-2: escaped, absolute http(s) URLs linked; mentions and hashtags stay text. Values are short (MAX_FIELD_VALUE),
// so this never reaches the raw bound.
export function renderFieldValue(value: string): string {
  return parseStatusText(cutCodeUnits(value, MAX_RAW_LENGTH))
    .segments.map((segment) => (segment.kind === "url" ? linkHtml(segment.url) : escapeHtml(segment.text)))
    .join("");
}

// TextFormatter#add_quote_fallback: the RE: line for clients that do not show quotes (its class lets the others hide
// it, as the sanitizer keeps it: security/html.ts).
export function quoteFallbackHtml(url: string): string {
  return `<p class="quote-inline">RE: ${linkHtml(url)}</p>`;
}

// Its quote then needs no RE: line.
export function linksAny(segments: readonly Segment[], urls: readonly string[]): boolean {
  return segments.some((segment) => segment.kind === "url" && urls.includes(segment.url));
}

const DISPLAY_LIMIT = 30;

// Mastodon's link display (TextFormatter.shortened_link): the scheme (and www.) hidden, the rest cut with an ellipsis
// after 30 characters.
export function linkHtml(url: string): string {
  const prefix = /^https?:\/\/(?:www\.)?/i.exec(url)?.[0] ?? "";
  const rest = url.slice(prefix.length);
  const shown = cutCodeUnits(rest, DISPLAY_LIMIT);
  const hidden = rest.slice(shown.length);
  const display =
    `<span class="invisible">${escapeHtml(prefix)}</span>` +
    `<span class="${hidden === "" ? "" : "ellipsis"}">${escapeHtml(shown)}</span>` +
    `<span class="invisible">${escapeHtml(hidden)}</span>`;
  return `<a href="${escapeHtml(url)}" target="_blank" rel="nofollow noopener noreferrer">${display}</a>`;
}

const URL_PLACEHOLDER_LENGTH = 23;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemeLength(text: string): number {
  const segments = graphemes.segment(text)[Symbol.iterator]();
  let count = 0;
  while (!segments.next().done) {
    count++;
  }
  return count;
}

// StatusLengthValidator (text within MAX_RAW_LENGTH): the grapheme count of the warning followed by the countable text
// as one string (combined_text), so a combining mark that starts the text joins the warning's last grapheme. A blank
// text's countable_text is empty; otherwise a URL counts as 23 characters and a remote mention as its local part.
export function statusLength(text: string, spoilerText: string): number {
  const countable = blankText(text)
    ? ""
    : parseStatusText(text)
        .segments.map((segment) => {
          switch (segment.kind) {
            case "url":
              return "x".repeat(URL_PLACEHOLDER_LENGTH);
            case "mention":
              return `@${segment.username}`;
            default:
              return segment.text;
          }
        })
        .join("");
  return graphemeLength(spoilerText + countable);
}

// Onigmo's [[:word:]] under Unicode, as Account::MENTION_RE reads a note. WORD leaves out letter numbers (U+2163),
// alphabetic symbols (U+24B6) and U+200C, so counting a note with it disagrees with Mastodon.
const NOTE_WORD = "\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}";
// Account::MENTION_RE (app/models/account.rb:75-76), USERNAME_RE's /i on the whole: group 2 is the username
// NoteLengthValidator keeps. A one-character domain is a domain.
const NOTE_MENTION = new RegExp(
  `(?<![=/${NOTE_WORD}])@(([a-z0-9_]+(?:[.-]+[a-z0-9_]+)*)(?:@[${NOTE_WORD}]+(?:[.-]+[${NOTE_WORD}]+)*)?)`,
  "giu",
);

function withoutLastCodePoint(text: string): string {
  const pair = /[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text);
  return text.slice(0, text.length - (pair ? 2 : 1));
}

// NoteLengthValidator (app/validators/note_length_validator.rb), note within MAX_RAW_LENGTH: grapheme clusters after
// FetchLinkCardService::URL_PATTERN's gsub (each URL and the character before it, any but the note's first, become 23
// characters), then MENTION_RE's (each mention becomes @ and its username) over what the first left, so a URL's
// characters can extend a mention's domain. Which runs are URLs is linkify-it's (docs/mastodon-deviations.md, Profile
// credentials).
export function noteLength(note: string): number {
  if (note.length > MAX_RAW_LENGTH) {
    throw new RangeError(`note over ${MAX_RAW_LENGTH} code units`);
  }
  let replaced = "";
  let at = 0;
  for (const match of urlMatches(note)) {
    const before = note.slice(at, match.index);
    replaced += `${withoutLastCodePoint(before)}${"x".repeat(URL_PLACEHOLDER_LENGTH)}`;
    at = match.lastIndex;
  }
  replaced += note.slice(at);
  return graphemeLength(replaced.replace(NOTE_MENTION, "@$2"));
}
