import { type CardFields, storedCardText } from "../domain/link-cards";
import type { PageLink } from "../platform/html-scan";
import { railsBlank } from "../platform/rails-blank";
import {
  CARD_OPTIONAL_URL_LIMIT,
  CARD_TEXTS,
  cardDimension,
  iframeDimension,
  isOembedTemplate,
  OEMBED_PLACEHOLDER,
  OEMBED_TEMPLATE_BYTES,
  presentedEmbedSrc,
} from "../platform/stored-bounds";
import { oembedIframe } from "../security/html";
import { cardImageSource } from "./link-details";
import { webPageUrlRefusal } from "./web-page";

// A link card's oEmbed endpoint, as Mastodon 4.5.11's FetchOEmbedService and FetchLinkCardService#attempt_oembed read
// it (fetch_oembed_service.rb, fetch_link_card_service.rb:108-150). Pure: the round (link-cards.ts) fetches and the
// Store keeps the endpoint cache. Departures: docs/mastodon-deviations.md, "Link previews".

const DISCOVERED_TYPES = new Set(["application/json+oembed", "text/json+oembed"]);
// Mastodon's URL_REGEX (fetch_oembed_service.rb:5), case-insensitive.
const URL_REGEX = /=https?(?:%3A|:)(?:\/\/|%2F%2F)[^&]*/gi;
const PLACEHOLDER = OEMBED_PLACEHOLDER.slice(1);

export function discoverOembed(links: readonly PageLink[], finalUrl: string): string | null {
  const link = links.find((l) => l.type !== null && DISCOVERED_TYPES.has(l.type));
  if (link?.href === null || link?.href === undefined || railsBlank(link.href)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(link.href, finalUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  url.protocol = "https:";
  return webPageUrlRefusal(url) === null ? url.href : null;
}

export function acceptedTemplate(value: unknown): string | null {
  if (!isOembedTemplate(value)) {
    return null;
  }
  try {
    const url = new URL(value.replaceAll(PLACEHOLDER, "x"));
    return url.protocol === "https:" && webPageUrlRefusal(url) === null ? value : null;
  } catch {
    return null;
  }
}

export function oembedTemplate(endpoint: string): string | null {
  URL_REGEX.lastIndex = 0;
  if (!URL_REGEX.test(endpoint)) {
    return null;
  }
  return acceptedTemplate(endpoint.replace(URL_REGEX, OEMBED_PLACEHOLDER));
}

// RFC 6570's unreserved characters; every other UTF-8 byte is percent-encoded, uppercase as Addressable writes it.
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

function encodedLength(url: string): number {
  let length = 0;
  for (const byte of new TextEncoder().encode(url)) {
    length += UNRESERVED.test(String.fromCharCode(byte)) ? 1 : 3;
  }
  return length;
}

function encoded(url: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(url)) {
    const char = String.fromCharCode(byte);
    out += UNRESERVED.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

// The length is computed first, so nothing past OEMBED_TEMPLATE_BYTES is built. Null: a cache miss.
export function expandTemplate(template: string, url: string): string | null {
  const accepted = acceptedTemplate(template);
  if (accepted === null) {
    return null;
  }
  const k = accepted.split(PLACEHOLDER).length - 1;
  if (accepted.length + k * (encodedLength(url) - PLACEHOLDER.length) > OEMBED_TEMPLATE_BYTES) {
    return null;
  }
  const expanded = accepted.replaceAll(PLACEHOLDER, encoded(url));
  return webPageUrlRefusal(expanded) === null ? expanded : null;
}

// fetch_link_card_service.rb:131, 135-136, 143.
function imageOf(value: unknown, endpoint: string): string {
  if (typeof value !== "string" || railsBlank(value)) {
    return "";
  }
  try {
    return cardImageSource(new URL(value, endpoint).href);
  } catch {
    return "";
  }
}

export type OembedOutcome =
  | { kind: "card"; fields: Omit<CardFields, "finalUrl"> }
  | { kind: "fallback" }
  | { kind: "none" };

type Json = Record<string, unknown>;

// Rails' blank? over a parsed JSON value.
function blank(value: unknown): boolean {
  if (value === undefined || value === null || value === false) {
    return true;
  }
  if (typeof value === "string") {
    return railsBlank(value);
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  return typeof value === "object" && Object.keys(value).length === 0;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

// author_url and provider_url (:123, 125).
function joinedUrl(value: unknown, endpoint: string): string {
  if (typeof value !== "string" || railsBlank(value)) {
    return "";
  }
  try {
    const url = new URL(value, endpoint);
    return (url.protocol === "http:" || url.protocol === "https:") && url.href.length <= CARD_OPTIONAL_URL_LIMIT
      ? url.href
      : "";
  } catch {
    return "";
  }
}

function videoEmbed(html: unknown): Pick<CardFields, "embedSrc" | "iframeWidth" | "iframeHeight"> | null {
  const iframe = typeof html === "string" ? oembedIframe(html) : null;
  const src = iframe === null ? null : presentedEmbedSrc(iframe.src);
  if (iframe === null || src === null) {
    return null;
  }
  return { embedSrc: src, iframeWidth: iframeDimension(iframe.width), iframeHeight: iframeDimension(iframe.height) };
}

// `endpoint` is the URL as requested, before redirects. Another root that is not an object is no card (Mastodon's job
// fails).
export function oembedCard(value: unknown, endpoint: string): OembedOutcome {
  if (value === null) {
    return { kind: "fallback" };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return { kind: "none" };
  }
  const embed = value as Json;
  if (!(embed.version === "1.0" || embed.version === 1) || blank(embed.type)) {
    return { kind: "fallback" };
  }
  const { type } = embed;
  if (type !== "link" && type !== "photo" && type !== "video" && type !== "rich") {
    return { kind: "none" };
  }
  if (type === "rich" || (type === "photo" && (typeof embed.url !== "string" || railsBlank(embed.url)))) {
    return { kind: "fallback" };
  }
  const title = textOf(embed.title);
  if (railsBlank(storedCardText(title, CARD_TEXTS.title))) {
    return { kind: "fallback" };
  }
  const sized = type !== "link";
  const video = type === "video" ? videoEmbed(embed.html) : null;
  return {
    kind: "card",
    fields: {
      title,
      description: "",
      authorName: textOf(embed.author_name),
      authorUrl: joinedUrl(embed.author_url, endpoint),
      providerName: textOf(embed.provider_name),
      providerUrl: joinedUrl(embed.provider_url, endpoint),
      language: null,
      publishedAt: null,
      type: video !== null ? "video" : type === "photo" ? "photo" : "link",
      width: sized ? cardDimension(embed.width) : 0,
      height: sized ? cardDimension(embed.height) : 0,
      embedSrc: video?.embedSrc ?? "",
      iframeWidth: video?.iframeWidth ?? null,
      iframeHeight: video?.iframeHeight ?? null,
      imageUrl: imageOf(type === "photo" ? embed.url : embed.thumbnail_url, endpoint),
      imageDescription: "",
      linkType: "unknown",
      // attempt_oembed sets no author (fetch_link_card_service.rb:42).
      creator: null,
    },
  };
}
