import { escapeUTF8 } from "entities/escape";
import { Parser } from "htmlparser2";
import sanitizeHtml from "sanitize-html";

import { STANDALONE_HTTP_URL } from "../platform/http-url";

// Remote HTML as Kopje stores and serves it: sanitize-html with Mastodon's
// Sanitize::Config::MASTODON_STRICT as the reference, except that a@href keeps http(s) only (MASTODON_STRICT also
// allows dat, ipfs, gemini and the like). sanitize-html reads with htmlparser2, a tokenizer rather than an
// HTML5 tree builder; its output is safe because it only emits allowlisted tags with double-quoted, escaped attribute
// values and escapes all other text.

// Raw cap before sanitizing. Stored HTML sanitized again is cut at STORED_HTML_LIMIT instead.
export const REMOTE_HTML_RAW_LIMIT = 50_000;

const DROPPED_WITH_CONTENT = [
  "applet",
  "embed",
  "frame",
  "frameset",
  "iframe",
  "math",
  "noembed",
  "noframes",
  "noscript",
  "object",
  "plaintext",
  "script",
  "select",
  "style",
  "svg",
  "template",
  "textarea",
  "title",
  "xmp",
];

// Mastodon's CLASS_WHITELIST_TRANSFORMER; quote-inline marks a quote's `RE: <link>` fallback, which clients hide.
const ALLOWED_CLASS = /^(?:(?:h|p|u|dt|e)-.|(?:mention|hashtag|ellipsis|invisible|quote-inline)$)/;

// A transform can rename a tag but not wrap it, so a heading becomes this placeholder and then <p><strong>. Text
// cannot forge it: sanitize-html escapes every '<' it does not emit itself. Nor can an element of this name in the
// input: it is renamed to NOT_A_HEADING, which no allowlist holds, so only its text is kept.
const HEADING = "kopje-heading";
const NOT_A_HEADING = "kopje-unknown";
const HEADING_OPEN = new RegExp(`<${HEADING}( lang="[^"]*")?>`, "g");

type Attributes = Record<string, string>;

function httpHref(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

function filtered(attribs: Attributes, extra: Attributes = {}): Attributes {
  const kept: Attributes = {};
  const classes = (attribs.class ?? "").split(/[\t\n\f\r ]+/).filter((c) => ALLOWED_CLASS.test(c));
  if (classes.length > 0) {
    kept.class = classes.join(" ");
  }
  if (attribs.translate === "no") {
    kept.translate = "no";
  }
  return { ...kept, ...langOf(attribs), ...extra };
}

function langOf(attribs: Attributes): Attributes {
  return attribs.lang === undefined ? {} : { lang: attribs.lang };
}

// Anchors inside the elements dropped with their content are not seen.
export type RawAnchor = Readonly<Attributes>;

// allowedEmptyAttributes is missing from @types/sanitize-html.
type Options = sanitizeHtml.IOptions & { allowedEmptyAttributes: string[] };

function anchorTag(_: string, attribs: Attributes): sanitizeHtml.Tag {
  const href = httpHref(attribs.href);
  const link = filtered(attribs, { rel: "nofollow noopener", target: "_blank" });
  return { tagName: "a", attribs: href === undefined ? link : { href, ...link } };
}

const OPTIONS: Options = {
  allowedTags: [
    "a",
    "b",
    "blockquote",
    "br",
    "code",
    "del",
    "em",
    "i",
    "li",
    "ol",
    "p",
    "pre",
    "rp",
    "rt",
    "ruby",
    "s",
    "span",
    "strong",
    "u",
    "ul",
    HEADING,
  ],
  allowedAttributes: {
    "*": ["lang"],
    a: ["href", "class", "translate", "rel", "target"],
    li: ["value"],
    ol: ["start", "reversed"],
    p: ["class"],
    span: ["class", "translate"],
  },
  allowedEmptyAttributes: ["lang", "reversed"],
  allowedStyles: {},
  allowedSchemes: ["http", "https"],
  allowedSchemesByTag: {},
  allowedSchemesAppliedToAttributes: ["href"],
  allowProtocolRelative: false,
  allowVulnerableTags: false,
  disallowedTagsMode: "discard",
  nonTextTags: DROPPED_WITH_CONTENT,
  transformTags: {
    a: anchorTag,
    p: (_, attribs: Attributes) => ({ tagName: "p", attribs: filtered(attribs) }),
    span: (_, attribs: Attributes) => ({ tagName: "span", attribs: filtered(attribs) }),
    [HEADING]: () => ({ tagName: NOT_A_HEADING, attribs: {} }),
    ...Object.fromEntries(
      ["h1", "h2", "h3", "h4", "h5", "h6"].map((tag) => [
        tag,
        (_: string, attribs: Attributes) => ({ tagName: HEADING, attribs: langOf(attribs) }),
      ]),
    ),
  },
};

// The operator's documents keep their headings under the page's h1, as Mastodon's Markdown-rendered documents do.
const heading = (tagName: string) => () => ({ tagName, attribs: {} });
const DOCUMENT_OPTIONS: Options = {
  ...OPTIONS,
  allowedTags: [...(OPTIONS.allowedTags as string[]), "h2", "h3", "h4"],
  transformTags: {
    ...OPTIONS.transformTags,
    h1: heading("h2"),
    h2: heading("h2"),
    h3: heading("h3"),
    h4: heading("h4"),
    h5: heading("h4"),
    h6: heading("h4"),
  },
};

export function sanitizeDocumentHtml(html: string): string {
  return sanitizedWith(html, DOCUMENT_OPTIONS, REMOTE_HTML_RAW_LIMIT);
}

// Stops before a split surrogate pair, so well-formed text stays well-formed.
export function cutCodeUnits(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const high = text.charCodeAt(limit - 1);
  const low = text.charCodeAt(limit);
  const splits = limit > 0 && high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
  return text.slice(0, splits ? limit - 1 : limit);
}

function capturing(onAnchor: (anchor: RawAnchor) => void): Options {
  return {
    ...OPTIONS,
    transformTags: {
      ...OPTIONS.transformTags,
      a: (tagName: string, attribs: Attributes) => {
        onAnchor(attribs);
        return anchorTag(tagName, attribs);
      },
    },
  };
}

// Read twice: the parser closes an open element where the next one implies its end (a p at a p, an a at an a) only
// while no other element stands between them, and an element that is dropped stands between them all the same. The
// first reading can so nest what the second, of allowlisted elements alone, closes; what the second writes reads
// back as itself, so every later sanitizing of the stored HTML (web/safe-html.ts) leaves it as the API serves it.
export function sanitizeRemoteHtml(html: string, onAnchor?: (anchor: RawAnchor) => void): string {
  const read = sanitizedWith(html, onAnchor === undefined ? OPTIONS : capturing(onAnchor), REMOTE_HTML_RAW_LIMIT);
  return sanitizedWith(read, OPTIONS, read.length);
}

export function sanitizeStoredHtml(html: string): string {
  return sanitizedWith(html, OPTIONS, STORED_HTML_LIMIT);
}

// sanitize-html (2.18) passes each kept text run to `textFilter` already escaped and writes the result unescaped, so
// `filter` returns markup: it keeps the escaped text it is given and escapes whatever it adds.
export function sanitizeStoredHtmlFiltered(html: string, filter: (escaped: string) => string): string {
  return sanitizedWith(html, { ...OPTIONS, textFilter: (text) => filter(text) }, STORED_HTML_LIMIT);
}

function sanitizedWith(html: string, options: Options, limit: number): string {
  return (
    sanitizeHtml(cutCodeUnits(html, limit), options)
      .replace(HEADING_OPEN, "<p><strong$1>")
      .replaceAll(`</${HEADING}>`, "</strong></p>")
      // sanitize-html writes void tags XHTML-style and empty attributes with =""; Mastodon writes <br> and reversed.
      // A br keeps only lang, so the pattern matches every br sanitize-html writes.
      .replace(/<br( lang="[^"]*")? \/>/g, "<br$1>")
      .replace(/<ol\b([^>]*) reversed=""/g, "<ol$1 reversed")
  );
}

// Counted as UTF-8 bytes of a JSON string. Realistic bios in Japanese render to at most about 28 KB.
export const REMOTE_BIO_BYTES = 64 * 1024;

const ENCODER = new TextEncoder();

export function jsonStringBytes(text: string): number {
  return ENCODER.encode(JSON.stringify(text)).length;
}

// Counted as UTF-8 bytes of a JSON string; a content warning is held to SPOILER_BYTES. Realistic posts in Japanese take
// at most about 35 KB.
export const STATUS_CONTENT_BYTES = 128 * 1024;
export const SPOILER_BYTES = 16 * 1024;

// At least every stored bound (status content, bios, presented field values), so none is cut: a cut
// inside an attribute drops its element and all after it.
export const STORED_HTML_LIMIT = Math.max(STATUS_CONTENT_BYTES, REMOTE_BIO_BYTES);

// Always sanitizer output, so well-formed HTML. Sanitizing can shrink as well as grow, so the prefix found by halving
// need not be the longest. onAnchor sees only the whole input's pass.
function sanitizeRemoteFitting(
  html: string,
  fits: (sanitized: string) => boolean,
  onAnchor?: (anchor: RawAnchor) => void,
): string {
  const whole = sanitizeRemoteHtml(html, onAnchor);
  if (fits(whole)) {
    return whole;
  }
  let [fitting, best, over] = [0, "", Math.min(html.length, REMOTE_HTML_RAW_LIMIT)];
  while (over - fitting > 1) {
    const middle = Math.floor((fitting + over) / 2);
    const cut = sanitizeRemoteHtml(cutCodeUnits(html, middle));
    if (fits(cut)) {
      [fitting, best] = [middle, cut];
    } else {
      over = middle;
    }
  }
  return best;
}

function sanitizeRemoteWithin(html: string, bytes: number, onAnchor?: (anchor: RawAnchor) => void): string {
  return sanitizeRemoteFitting(html, (sanitized) => jsonStringBytes(sanitized) <= bytes, onAnchor);
}

export function sanitizeRemoteCodePoints(html: string, points: number): string {
  return sanitizeRemoteFitting(html, (sanitized) => [...sanitized].length <= points);
}

export function sanitizeRemoteBio(html: string): string {
  return sanitizeRemoteWithin(html, REMOTE_BIO_BYTES);
}

export function sanitizeRemoteContent(html: string, onAnchor?: (anchor: RawAnchor) => void): string {
  return sanitizeRemoteWithin(html, STATUS_CONTENT_BYTES, onAnchor);
}

function jsonCodePointBytes(point: number): number {
  if ([0x08, 0x09, 0x0a, 0x0c, 0x0d, 0x22, 0x5c].includes(point)) {
    return 2;
  }
  if (point < 0x20 || (point >= 0xd800 && point <= 0xdfff)) {
    return 6;
  }
  return point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
}

export function cutJsonString(text: string, bytes: number): string {
  if (jsonStringBytes(text) <= bytes) {
    return text;
  }
  let used = 2;
  let end = 0;
  for (const char of text) {
    used += jsonCodePointBytes(char.codePointAt(0) ?? 0);
    if (used > bytes) {
      break;
    }
    end += char.length;
  }
  return text.slice(0, end);
}

// Input is sanitizeRemoteHtml's output, so a br is `<br>` or carries attribute values with `>` escaped.
const TEXT_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [],
  allowedAttributes: {},
  disallowedTagsMode: "discard",
  nonTextTags: DROPPED_WITH_CONTENT,
};

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

function htmlText(html: string): string {
  return sanitizeHtml(html, TEXT_OPTIONS).replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? entity);
}

export function remoteHtmlText(html: string): string {
  return htmlText(html.replace(/<br\b[^>]*>|<\/p>/g, " $&"));
}

// Mastodon's PlainTextFormatter for a remote status (what filters match); every br ends a line.
export function remotePlainText(html: string): string {
  return htmlText(html.replace(/(?:<br\b[^>]*>|<\/p>)+/g, "$&\n")).replace(/(?:\r\n|\r|\n)$/, "");
}

// The elements Mastodon's Sanitize::Config::MASTODON_OEMBED keeps (sanitize_config.rb:139-155).
const EMBED_ELEMENTS = new Set(["audio", "iframe", "source", "video"]);
const IFRAME_ATTRIBUTES = new Set(["src", "width", "height"]);
const IFRAME_ATTRIBUTE_CHARS = 512;

export type IframeAttributes = { src?: string | null; width?: string | null; height?: string | null };

// Reads with sanitize-html's parser options, so it counts the elements sanitize-html would see; an attribute's first
// occurrence wins, as in sanitize-html. The caller judges src and dimensions.
export function oembedIframe(html: string): IframeAttributes | null {
  const seen: { elements: number; iframe: IframeAttributes | null; capturing: IframeAttributes | null } = {
    elements: 0,
    iframe: null,
    capturing: null,
  };
  const parser = new Parser(
    {
      onopentagname: (name) => {
        seen.capturing = null;
        if (!EMBED_ELEMENTS.has(name)) {
          return;
        }
        seen.elements++;
        if (name === "iframe" && seen.elements === 1) {
          seen.iframe = {};
          seen.capturing = seen.iframe;
        }
      },
      onattribute: (name, value) => {
        const into = seen.capturing;
        if (into !== null && IFRAME_ATTRIBUTES.has(name) && !Object.hasOwn(into, name)) {
          into[name as keyof IframeAttributes] = value.length <= IFRAME_ATTRIBUTE_CHARS ? value : null;
        }
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();
  return seen.elements === 1 ? seen.iframe : null;
}

// A local profile field's value as HTML: a value that is one link becomes a rel="me" anchor.
export function profileFieldHtml(value: string): string {
  const text = escapeUTF8(value);
  return STANDALONE_HTTP_URL.test(value)
    ? `<a href="${text}" rel="me nofollow noopener" target="_blank">${text}</a>`
    : text;
}
