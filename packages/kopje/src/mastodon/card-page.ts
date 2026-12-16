import { escapeUTF8 } from "entities/escape";
import { Parser } from "htmlparser2";

import { httpUrl, WEB_URL_LIMIT, webUrl } from "../platform/http-url";
import { cutCodeUnits, oembedIframe } from "../security/html";
import type { PreviewCard } from "./types";

export type PageMeta = {
  language: string | null;
  title: string;
  tags: ReadonlyMap<string, string>;
  oembed: string | null;
};

export type Embed = Record<string, unknown>;

type Attributes = Record<string, string>;

type Reading = {
  rooted: boolean;
  language: string | null;
  title: string;
  titling: "before" | "inside" | "after";
  svgDepth: number;
  tags: Map<string, string>;
  oembed: string | null;
};

const OEMBED_TYPES = ["application/json+oembed", "text/json+oembed"];
const SPACES = /[\t\n\f\r ]+/;
const MAX_DIMENSION = 65_535;
const MAX_LANGUAGE_TAG = 35;
const DEFAULT_EMBED = { width: 400, height: 225 };
const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;
const LIMITS = { title: 500, description: 1000, name: 500 };

function linkOf(value: unknown, base?: string): string {
  const url = typeof value === "string" ? httpUrl(URL.parse(value.trim(), base)?.href) : null;
  return url === null || url.href.length > WEB_URL_LIMIT ? "" : url.href;
}

function publicLinkOf(value: unknown, base?: string): string | null {
  const resolved = typeof value === "string" ? URL.parse(value.trim(), base) : null;
  const url = resolved === null ? null : webUrl(resolved);
  return url instanceof URL ? url.href : null;
}

function dimensionOf(value: unknown): number {
  const digits = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  const side = /^\d{1,5}$/.test(digits) ? Number(digits) : 0;
  return side <= MAX_DIMENSION ? side : 0;
}

function languageOf(lang: string | undefined): string | null {
  const tag = (lang ?? "").trim();
  try {
    return tag.length <= MAX_LANGUAGE_TAG ? (Intl.getCanonicalLocales(tag)[0] ?? null) : null;
  } catch {
    return null;
  }
}

function readMeta(reading: Reading, attributes: Attributes): void {
  const key = (attributes.property ?? attributes.name ?? "").trim().toLowerCase();
  const content = (attributes.content ?? "").trim();
  if (key !== "" && content !== "" && !reading.tags.has(key)) {
    reading.tags.set(key, content);
  }
}

function readLink(reading: Reading, attributes: Attributes, base: string): void {
  const rel = (attributes.rel ?? "").toLowerCase().split(SPACES);
  const type = (attributes.type ?? "").trim().toLowerCase();
  if (reading.oembed === null && rel.includes("alternate") && OEMBED_TYPES.includes(type)) {
    reading.oembed = publicLinkOf(attributes.href, base);
  }
}

function openTag(reading: Reading, name: string, attributes: Attributes, base: string): void {
  if (name === "html" && !reading.rooted) {
    reading.rooted = true;
    reading.language = languageOf(attributes.lang);
  } else if (name === "svg") {
    reading.svgDepth++;
  } else if (name === "title" && reading.svgDepth === 0 && reading.titling === "before") {
    reading.titling = "inside";
  } else if (name === "meta") {
    readMeta(reading, attributes);
  } else if (name === "link") {
    readLink(reading, attributes, base);
  }
}

function closeTag(reading: Reading, name: string): void {
  if (name === "svg") {
    reading.svgDepth = Math.max(0, reading.svgDepth - 1);
  } else if (name === "title" && reading.titling === "inside") {
    reading.titling = "after";
  }
}

export function readPage(html: string, url: string): PageMeta {
  const reading: Reading = {
    rooted: false,
    language: null,
    title: "",
    titling: "before",
    svgDepth: 0,
    tags: new Map(),
    oembed: null,
  };
  const parser = new Parser(
    {
      onopentag: (name, attributes) => openTag(reading, name, attributes, url),
      ontext: (text) => {
        if (reading.titling === "inside") {
          reading.title += text;
        }
      },
      onclosetag: (name) => closeTag(reading, name),
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();
  const { language, title, tags, oembed } = reading;
  return { language, title, tags, oembed };
}

function canonicalUrl(declared: string | undefined, url: string): string {
  const canonical = httpUrl(linkOf(declared, url));
  return canonical !== null && canonical.origin === new URL(url).origin ? canonical.href : url;
}

function publishedAt(value: string | undefined): string | null {
  const time = value !== undefined && ISO_DATE.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function pageCard({ language, title, tags }: PageMeta, url: string): PreviewCard {
  const all = (...keys: string[]) => keys.flatMap((key) => tags.get(key) ?? []);
  const first = (...keys: string[]) => all(...keys)[0] ?? "";
  const images = all("og:image", "og:image:url", "og:image:secure_url", "twitter:image", "twitter:image:src");
  const authors = all("author", "article:author", "fediverse:creator");
  return {
    url: canonicalUrl(tags.get("og:url"), url),
    title: first("og:title", "twitter:title") || title,
    description: first("og:description", "twitter:description", "description"),
    language,
    type: "link",
    author_name: authors.find((author) => linkOf(author) === "") ?? "",
    author_url: authors.map((author) => linkOf(author)).find((link) => link !== "") ?? "",
    provider_name: first("og:site_name", "twitter:site"),
    provider_url: "",
    html: "",
    width: dimensionOf(first("og:image:width", "og:video:width")),
    height: dimensionOf(first("og:image:height", "og:video:height")),
    image: images.flatMap((image) => publicLinkOf(image, url) ?? [])[0] ?? null,
    image_description: first("og:image:alt", "twitter:image:alt"),
    embed_url: "",
    blurhash: null,
    published_at: publishedAt(tags.get("article:published_time")),
    authors: [],
  };
}

function embedFrame(embed: Embed): Pick<PreviewCard, "type" | "html" | "width" | "height"> | null {
  const frame = typeof embed.html === "string" ? oembedIframe(embed.html) : null;
  const src = publicLinkOf(frame?.src);
  if (frame === null || src === null) {
    return null;
  }
  const width = dimensionOf(embed.width) || dimensionOf(frame.width) || DEFAULT_EMBED.width;
  const height = dimensionOf(embed.height) || dimensionOf(frame.height) || DEFAULT_EMBED.height;
  const attributes = `src="${escapeUTF8(src)}" width="${width}" height="${height}"`;
  const html = `<iframe ${attributes} sandbox="allow-scripts allow-same-origin allow-popups" allowfullscreen="" frameborder="0"></iframe>`;
  return { type: "video", html, width, height };
}

function embedMedia(embed: Embed): Partial<PreviewCard> {
  const photo = embed.type === "photo" ? publicLinkOf(embed.url) : null;
  if (photo !== null) {
    return { type: "photo", image: photo, width: dimensionOf(embed.width), height: dimensionOf(embed.height) };
  }
  return embed.type === "video" || embed.type === "rich" ? (embedFrame(embed) ?? {}) : {};
}

function withEmbed(card: PreviewCard, embed: Embed): PreviewCard {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  return {
    ...card,
    title: text(embed.title) || card.title,
    author_name: text(embed.author_name) || card.author_name,
    author_url: linkOf(embed.author_url) || card.author_url,
    provider_name: text(embed.provider_name) || card.provider_name,
    provider_url: linkOf(embed.provider_url) || card.provider_url,
    image: card.image ?? publicLinkOf(embed.thumbnail_url),
    ...embedMedia(embed),
  };
}

export function previewCard(meta: PageMeta, url: string, embed: Embed | null): PreviewCard | null {
  const card = embed === null ? pageCard(meta, url) : withEmbed(pageCard(meta, url), embed);
  const text = (value: string, limit: number) => cutCodeUnits(value.replace(/\s+/g, " ").trim(), limit);
  const title = text(card.title, LIMITS.title);
  const author_name = text(card.author_name, LIMITS.name);
  if (title === "") {
    return null;
  }
  return {
    ...card,
    title,
    description: text(card.description, LIMITS.description),
    author_name,
    provider_name: text(card.provider_name, LIMITS.name),
    image_description: text(card.image_description, LIMITS.name),
    authors: author_name === "" ? [] : [{ name: author_name, url: card.author_url, account: null }],
  };
}
