import { escapeUTF8 } from "entities/escape";
import { LinkifyIt } from "linkify-it";

import type { AccountHandle } from "../core/model";

// A local status's plain text as Mastodon's TextFormatter reads it: URLs (found by linkify-it), mentions and hashtags
// (Mastodon's own patterns), rendered to HTML the sanitizer keeps whole (security/html.ts) and counted as
// StatusLengthValidator counts them. Pure.

// Mastodon's extract_url_without_protocol: false.
const linkify = new LinkifyIt({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false })
  .add("ftp:", null)
  .add("mailto:", null)
  .add("//", null);

// Ruby's [[:word:]] and [[:alpha:]] under Unicode.
const WORD = "\\p{L}\\p{M}\\p{Nd}\\p{Pc}";
const TAG_MID_SEPARATORS = "\\u00B7\\u30FB\\u200C";

// Disjoint character classes ([a-z0-9_] vs [.-], WORD vs [.-], WORD vs TAG_MID_SEPARATORS) keep matching strictly
// linear O(n) without polynomial backtracking while accepting Mastodon's Account::MENTION_RE and Tag::HASHTAG_RE.
const MENTION = `(?<![=/${WORD}])@([a-z0-9_]+(?:[.-]+[a-z0-9_]+)*)(?:@([${WORD}]+(?:[.-]+[${WORD}]+)*))?`;
const HASHTAG_TOKEN = `[${WORD}]+(?:[${TAG_MID_SEPARATORS}]+[${WORD}]+)*`;
const HASHTAG = `(?<=^|\\p{White_Space})[#＃](${HASHTAG_TOKEN})`;
const ENTITY = new RegExp(`${MENTION}|${HASHTAG}`, "giu");
const HASHTAG_TOKEN_ONLY = new RegExp(`^${HASHTAG_TOKEN}$`, "iu");
const HAS_ALPHA = /[\p{L}\p{M}]/u;
const HAS_TAG_CORE_SEPARATOR = /[\p{Pc}\u00B7\u30FB\u200C]/u;

export const MAX_STATUS_CHARACTERS = 500;
export const URL_CHARACTERS = 23;
const MAX_HASHTAG_NAME_LENGTH = 100;
const LINK_DISPLAY_LENGTH = 30;

export type Segment =
  | { kind: "text"; text: string }
  | { kind: "url"; url: string; text: string }
  | { kind: "mention"; handle: AccountHandle; text: string }
  | { kind: "tag"; name: string; text: string };

// `mentions` and `tags` each name an account or a lowercase hashtag once.
export type ParsedText = { segments: Segment[]; mentions: AccountHandle[]; tags: string[] };

export function normalizeTag(name: string): string {
  return name.normalize("NFKC").toLowerCase();
}

function hasHashtagCore(name: string): boolean {
  if (HAS_ALPHA.test(name)) {
    return true;
  }
  const points = [...name];
  return points.length >= 3 && HAS_TAG_CORE_SEPARATOR.test(points.slice(1, -1).join(""));
}

export function isHashtagName(name: string): boolean {
  return name.length <= MAX_HASHTAG_NAME_LENGTH && HASHTAG_TOKEN_ONLY.test(name) && hasHashtagCore(name);
}

export function handleKey({ username, domain }: AccountHandle): string {
  return `${username}@${domain ?? ""}`.toLowerCase();
}

// The mentions and hashtags of text[start, end). The lookbehinds read the characters before `start`, as Mastodon's
// extractor scans the whole text.
function pushEntities(text: string, start: number, end: number, out: Segment[]): void {
  const entity = new RegExp(ENTITY);
  entity.lastIndex = start;
  let at = start;
  for (const match of text.slice(0, end).matchAll(entity)) {
    const [raw, username, domain, tag] = match;
    if (tag !== undefined && !hasHashtagCore(tag)) {
      continue;
    }
    if (match.index > at) {
      out.push({ kind: "text", text: text.slice(at, match.index) });
    }
    if (username !== undefined) {
      out.push({ kind: "mention", handle: { username, domain: domain?.toLowerCase() ?? null }, text: raw });
    } else if (tag !== undefined) {
      out.push({ kind: "tag", name: tag, text: raw });
    }
    at = match.index + raw.length;
  }
  if (at < end) {
    out.push({ kind: "text", text: text.slice(at, end) });
  }
}

export function parseStatusText(source: string): ParsedText {
  const text = source.replace(/\r\n?/g, "\n");
  const segments: Segment[] = [];
  let at = 0;
  for (const match of linkify.match(text) ?? []) {
    pushEntities(text, at, match.index, segments);
    segments.push({ kind: "url", url: match.url, text: match.raw });
    at = match.lastIndex;
  }
  pushEntities(text, at, text.length, segments);
  const mentions = new Map<string, AccountHandle>();
  const tags = new Set<string>();
  for (const segment of segments) {
    if (segment.kind === "mention") {
      mentions.set(handleKey(segment.handle), segment.handle);
    } else if (segment.kind === "tag") {
      tags.add(normalizeTag(segment.name));
    }
  }
  return { segments, mentions: [...mentions.values()], tags: [...tags] };
}

// In Unicode code points: a URL counts as 23 characters and a mention as its `@user`, whatever its domain.
export function statusLength(parsed: ParsedText, spoilerText: string): number {
  const counted = parsed.segments.map((segment) => {
    switch (segment.kind) {
      case "url":
        return "x".repeat(URL_CHARACTERS);
      case "mention":
        return `@${segment.handle.username}`;
      default:
        return segment.text;
    }
  });
  return [...spoilerText].length + [...counted.join("")].length;
}

// Mastodon's TextFormatter.shortened_link: the scheme and what follows the first 30 characters are hidden.
function linkHtml(url: string): string {
  const prefix = /^https?:\/\/(?:www\.)?/i.exec(url)?.[0] ?? "";
  const rest = Array.from(url.slice(prefix.length));
  const shown = rest.slice(0, LINK_DISPLAY_LENGTH).join("");
  const hidden = rest.slice(LINK_DISPLAY_LENGTH).join("");
  const display =
    `<span class="invisible">${escapeUTF8(prefix)}</span>` +
    `<span class="${hidden === "" ? "" : "ellipsis"}">${escapeUTF8(shown)}</span>` +
    `<span class="invisible">${escapeUTF8(hidden)}</span>`;
  return `<a href="${escapeUTF8(url)}" target="_blank" rel="nofollow noopener" translate="no">${display}</a>`;
}

export type MentionTarget = { url: string; username: string };

export type RenderOptions = {
  domain: string;
  // The account a mention names, when CoreStore knows it; any other mention stays text.
  mention: (handle: AccountHandle) => MentionTarget | undefined;
};

function segmentHtml(segment: Segment, options: RenderOptions): string {
  switch (segment.kind) {
    case "text":
      return escapeUTF8(segment.text);
    case "url":
      return linkHtml(segment.url);
    case "mention": {
      const target = options.mention(segment.handle);
      return target === undefined
        ? escapeUTF8(segment.text)
        : `<span class="h-card" translate="no"><a href="${escapeUTF8(target.url)}" class="u-url mention">@<span>${escapeUTF8(target.username)}</span></a></span>`;
    }
    case "tag": {
      const href = `https://${options.domain}/tags/${encodeURIComponent(normalizeTag(segment.name))}`;
      return `<a href="${escapeUTF8(href)}" class="mention hashtag" rel="tag">#<span>${escapeUTF8(segment.name)}</span></a>`;
    }
  }
}

// A paragraph per blank-line-separated block, its line breaks kept.
export function statusHtml(parsed: ParsedText, options: RenderOptions): string {
  return parsed.segments
    .map((segment) => segmentHtml(segment, options))
    .join("")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "")
    .map((paragraph) => `<p>${paragraph.replaceAll("\n", "<br>")}</p>`)
    .join("");
}
