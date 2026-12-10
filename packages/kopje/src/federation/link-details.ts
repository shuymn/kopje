import { decodeHTMLStrict } from "entities/decode";

import type { CardFields } from "../domain/link-cards";
import { TREND_LANGUAGES } from "../domain/trend-languages";
import { outputMaxUnits, type PageMeta, type PageScan, SCAN_LIMITS, type ScanLimits } from "../platform/html-scan";
import { httpUrl } from "../platform/http-url";
import { jsonTextMalformed } from "../platform/json-bounds";
import { railsBlank } from "../platform/rails-blank";
import { CARD_URL_LIMIT, cardDimension, iframeDimension, presentedEmbedSrc } from "../platform/stored-bounds";
import { rubyStrip } from "../platform/strip";

// A link card's fields as Mastodon 4.5.11's LinkDetailsExtractor reads them (link_details_extractor.rb). Pure: the
// round (link-cards.ts) bounds and stores what it returns. A chain of sources falls back only when one is absent
// (Ruby's `||` on nil), so an empty string stops it. Departures: docs/mastodon-deviations.md, "Link previews".

// html-scan.ts OUTPUT_MAX_UNITS less the rel=me term.
export const CARD_SCAN: Partial<ScanLimits> = Object.freeze({ relMe: 0 });
export const CARD_OUTPUT_MAX_UNITS = outputMaxUnits({ ...SCAN_LIMITS, ...CARD_SCAN });

export type LinkDetails = CardFields;

type Json = Record<string, unknown>;

const SUPPORTED_TYPES = new Set(["NewsArticle", "WebPage"]);
// CDATA_JUNK_PATTERN (:10-18) with Ruby's ^ and $ at line boundaries and \s* spanning blank lines; removeCdataJunk
// replaces what that pattern does with the m flag, in time linear in the text's length.
const SPACE = /\s/;

const isLineEnd = (text: string, at: number): boolean => {
  const code = text.charCodeAt(at);
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
};

function skipSpace(text: string, at: number): number {
  let end = at;
  while (end < text.length && SPACE.test(text.charAt(end))) {
    end++;
  }
  return end;
}

function nextLine(text: string, at: number): number {
  let end = at;
  while (end < text.length && !isLineEnd(text, end)) {
    end++;
  }
  return end + 1;
}

function cdataMarkEnd(text: string, at: number): number {
  const block = text.startsWith("/*", at);
  if (!block && !text.startsWith("//", at)) {
    return -1;
  }
  const inner = skipSpace(text, at + 2);
  const literal = ["<![CDATA[", "]]>"].find((candidate) => text.startsWith(candidate, inner));
  if (literal === undefined) {
    return -1;
  }
  if (!block) {
    return inner + literal.length;
  }
  const close = skipSpace(text, inner + literal.length);
  return text.startsWith("*/", close) ? close + 2 : -1;
}

// The pattern's greedy \s*$.
function junkEnd(text: string, end: number): number {
  const after = skipSpace(text, end);
  if (after === text.length) {
    return after;
  }
  for (let at = after - 1; at >= end; at--) {
    if (isLineEnd(text, at)) {
      return at;
    }
  }
  return -1;
}

export function removeCdataJunk(text: string): string {
  let out = "";
  let kept = 0;
  let line = 0;
  while (line < text.length) {
    const mark = skipSpace(text, line);
    const end = cdataMarkEnd(text, mark);
    const removed = end === -1 ? -1 : junkEnd(text, end);
    if (removed === -1) {
      // Every later line start before `mark` reaches the same mark through whitespace, so it does not match either.
      line = nextLine(text, mark);
    } else {
      out += text.slice(kept, line);
      kept = removed;
      line = isLineEnd(text, removed - 1) ? removed : nextLine(text, removed);
    }
  }
  return out + text.slice(kept);
}

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
// Ruby's truthiness.
const truthy = (value: unknown): boolean => value !== undefined && value !== null && value !== false;
// StructuredData#text_or_language_tagged_string (:99-101, 4.6.0).
const taggedText = (value: unknown): string | null =>
  text(isObject(value) && truthy(value["@language"]) ? value["@value"] : value);

// HTMLEntities :expanded's decode (:317-319): only references closed by a semicolon, a numeric one mapped straight to
// its code point; the HTML5 entity table stands in for :expanded's.
const REFERENCE = /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9.]*));/g;

export function decodeEntities(value: string): string {
  return value.replace(REFERENCE, (whole, decimal?: string, hex?: string) => {
    if (decimal === undefined && hex === undefined) {
      return decodeHTMLStrict(whole);
    }
    const point = decimal === undefined ? Number.parseInt(hex!, 16) : Number.parseInt(decimal, 10);
    return point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? whole : String.fromCodePoint(point);
  });
}

const decode = (value: string | null): string | null => (value === null ? null : decodeEntities(value));

// first_of_hash (:95-97). Iterative: a parsed script may nest deeply.
function firstObject(value: unknown): Json | null {
  if (!Array.isArray(value)) {
    return isObject(value) ? value : null;
  }
  const stack: unknown[][] = [value];
  const at: number[] = [0];
  while (stack.length > 0) {
    const top = stack.length - 1;
    const list = stack[top]!;
    const i = at[top]!;
    if (i >= list.length) {
      stack.pop();
      at.pop();
      continue;
    }
    at[top] = i + 1;
    const item = list[i];
    if (Array.isArray(item)) {
      stack.push(item);
      at.push(0);
    } else if (isObject(item)) {
      return item;
    }
  }
  return null;
}

// StructuredData#json and #valid?.
function structuredObject(raw: string): Json | null {
  const source = removeCdataJunk(raw);
  if (railsBlank(source)) {
    return null;
  }
  const text = decodeEntities(source);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (jsonTextMalformed(text)) {
    return null;
  }
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
    if (isObject(item) && typeof item["@type"] === "string" && SUPPORTED_TYPES.has(item["@type"])) {
      return item;
    }
  }
  return null;
}

type Structured = {
  type: string;
  headline: string | null;
  description: string | null;
  datePublished: string | null;
  language: string | null;
  authorName: string | null;
  authorUrl: string | null;
  publisherName: string | null;
};

// structured_data (:251-272).
function structuredData(scripts: readonly string[]): Structured | null {
  for (const raw of scripts) {
    const json = structuredObject(raw);
    if (json === null) {
      continue;
    }
    let language: unknown = json.inLanguage;
    if (Array.isArray(language)) {
      language = language[0];
    }
    if (isObject(language)) {
      language = language.alternateName ?? language.name;
    }
    const author = firstObject(json.author) ?? {};
    const name = author.name;
    return {
      type: json["@type"] as string,
      headline: taggedText(json.headline),
      description: taggedText(json.description),
      datePublished: text(json.datePublished),
      language: text(language),
      authorName: Array.isArray(name)
        ? name.every((part) => typeof part === "string")
          ? name.join(", ")
          : null
        : text(name),
      authorUrl: text(author.url),
      publisherName: text((firstObject(json.publisher) ?? {}).name),
    };
  }
  return null;
}

// opengraph_tag by property or name, meta_tag by name only; no content ends the lookup as Mastodon's nil does.
function metaContent(metas: readonly PageMeta[], key: string, byName = false): string | null {
  const meta = metas.find((m) => m.name === key || (!byName && m.property === key));
  return meta?.content ?? null;
}

// valid_url_or_nil (:227-237).
export function validUrl(value: string | null, base: string): string | null {
  if (value === null || railsBlank(value) || value === "null" || value === "undefined") {
    return null;
  }
  try {
    const url = new URL(value, base);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "" ? url.href : null;
  } catch {
    return null;
  }
}

// https only, unlike Mastodon, a choice for now until a card needs an http image; cardUrlPastSql judges the rest at
// record.
export function cardImageSource(url: string | null): string {
  return url !== null && url.startsWith("https://") && url.length <= CARD_URL_LIMIT ? url : "";
}

// host_to_url (:221-225).
function hostToUrl(value: string | null): string | null {
  if (value === null || railsBlank(value)) {
    return null;
  }
  return /^https?:\/\//.test(value) ? value : `http://${value}`;
}

// valid_locale_or_nil (languages_helper.rb:279-287) over TREND_LANGUAGES, Mastodon's SUPPORTED_LOCALES.
function validLocale(value: string | null): string | null {
  if (value === null || railsBlank(value)) {
    return null;
  }
  if (TREND_LANGUAGES.has(value)) {
    return value;
  }
  const code = value.split(/[_-]/)[0] ?? "";
  return TREND_LANGUAGES.has(code) ? code : null;
}

// As Rails casts an ISO 8601 date or date-time; a time without an offset is UTC (Rails' default zone).
const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?$/;

export function publishedTime(value: string | null): string | null {
  const match = value === null ? null : ISO_DATE_TIME.exec(value.trim());
  if (match === null) {
    return null;
  }
  const [, year, month, day, hour = "00", minute = "00", second = "00", fraction = "", zone = "Z"] = match;
  const days = new Date(0);
  days.setUTCFullYear(Number(year), Number(month), 0);
  if (
    Number(month) < 1 ||
    Number(month) > 12 ||
    Number(day) < 1 ||
    Number(day) > days.getUTCDate() ||
    Number(hour) > 23 ||
    Number(minute) > 59 ||
    Number(second) > 59
  ) {
    return null;
  }
  const [, sign, hours = "0", minutes = "0"] = /^([+-])(\d{2})(?::?(\d{2}))?$/.exec(zone) ?? [];
  if (Number(hours) > 23 || Number(minutes) > 59) {
    return null;
  }
  const offset = (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
  const at = new Date(0);
  at.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  at.setUTCHours(Number(hour), Number(minute), Number(second), Number(`${fraction.slice(1)}000`.slice(0, 3)));
  const time = at.getTime() - offset * 60_000;
  if (!Number.isFinite(time)) {
    return null;
  }
  const out = new Date(time).toISOString();
  return out.length === 24 ? out : null;
}

// `finalUrl` is the URL after redirects. A blank title means no card: the caller judges it.
export function linkDetails(scan: PageScan, finalUrl: string): LinkDetails {
  const metas = scan.metas;
  // The scan lowercases the metas' property and name.
  const og = (key: string) => metaContent(metas, key);
  const sd = structuredData(scan.jsonLd);
  const title = decode(sd?.headline ?? og("og:title") ?? scan.title);
  const player = validUrl(og("twitter:player"), finalUrl);
  const src = player === null ? null : presentedEmbedSrc(player);
  const [width, height] = [og("twitter:player:width"), og("twitter:player:height")];
  return {
    title: title === null ? "" : rubyStrip(title),
    description: decode(sd?.description ?? og("og:description") ?? metaContent(metas, "description", true)) ?? "",
    authorName: decode(sd?.authorName ?? og("og:author") ?? og("og:author:username")) ?? "",
    authorUrl: httpUrl(sd?.authorUrl ?? null)?.href ?? "",
    providerName: decode(sd?.publisherName ?? og("og:site_name")) ?? "",
    providerUrl: validUrl(hostToUrl(og("og:site")), finalUrl) ?? "",
    language: validLocale(sd?.language ?? og("og:locale") ?? scan.lang),
    publishedAt: publishedTime(sd?.datePublished ?? og("article:published_time")),
    type: src === null ? "link" : "video",
    width: cardDimension(width),
    height: cardDimension(height),
    embedSrc: src ?? "",
    iframeWidth: src === null ? null : iframeDimension(width),
    iframeHeight: src === null ? null : iframeDimension(height),
    imageUrl: cardImageSource(validUrl(og("og:image"), finalUrl)),
    imageDescription: og("og:image:alt") ?? "",
    linkType: sd?.type === "NewsArticle" || og("og:type") === "article" ? "article" : "unknown",
    finalUrl,
    creator: og("fediverse:creator"),
  };
}
