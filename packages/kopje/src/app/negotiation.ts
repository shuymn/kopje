import type { RouterRoute } from "hono/types";

import { stripEnds } from "../platform/strip";

// Content negotiation between the web pages and the documents served at the same paths, and between app.ts's error
// pages and the API's error answers.

export function wantsActivityPub(accept: string | undefined): boolean {
  return accept !== undefined && /application\/(activity\+json|ld\+json)/i.test(accept);
}

export type MediaType = { type: string; params: Readonly<Record<string, string>> };

export const HTML: MediaType = { type: "text/html", params: { charset: "utf-8" } };
export const PLAIN_TEXT: MediaType = { type: "text/plain", params: { charset: "utf-8" } };
export const JSON_TYPE: MediaType = { type: "application/json", params: {} };

// A qvalue as RFC 9110 §12.4.2 writes it: 0 to 1 with at most three decimals.
const QVALUE = /^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/;

export type MediaRange = { type: string; subtype: string; params: readonly (readonly [string, string])[]; q: number };

// `text` cut at each `separator` outside a quoted-string (RFC 9110 §5.6.4, with its backslash escapes).
function split(text: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === "\\") {
      i++;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && char === separator) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

// RFC 9110 §5.6.2's token, §5.6.4's quoted-string (as Latin-1 code units, as a header value reaches the Worker) and
// §5.6.6's parameter.
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const QUOTED = '"(?:[\\t \\x21\\x23-\\x5b\\x5d-\\x7e\\x80-\\xff]|\\\\[\\t \\x20-\\x7e\\x80-\\xff])*"';
const MEDIA_RANGE = new RegExp(`^(${TOKEN})/(${TOKEN})$`);
const PARAMETER = new RegExp(`^(${TOKEN})=(${TOKEN}|${QUOTED})$`);

// HTTP's optional whitespace (RFC 9110 §5.6.3): spaces and tabs only, never other Unicode whitespace.
function trimOws(text: string): string {
  return stripEnds(text, " \t");
}

function parameterValue(raw: string): string {
  return raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, "$1") : raw;
}

// RFC 9110 §12.5.1; a range that cannot be read is left out. Hono's parser (hono/utils/accept) reads such a q as 1 and
// drops a parameter it cannot read, so it is not used.
export function parseAccept(accept: string): MediaRange[] {
  const ranges: MediaRange[] = [];
  for (const part of split(accept, ",")) {
    const [media = "", ...rest] = split(part, ";").map(trimOws);
    if (media === "" && rest.length === 0) {
      continue;
    }
    const match = MEDIA_RANGE.exec(media);
    const params: [string, string][] = [];
    let q: number | null = null;
    let readable = match !== null;
    for (const piece of rest) {
      if (piece === "" || !readable) {
        continue;
      }
      const parameter = PARAMETER.exec(piece);
      const name = parameter?.[1]?.toLowerCase();
      const raw = parameter?.[2] ?? "";
      if (name === undefined) {
        readable = false;
      } else if (name !== "q") {
        params.push([name, parameterValue(raw)]);
      } else if (q !== null || !QVALUE.test(raw)) {
        readable = false;
      } else {
        q = Number(raw);
      }
    }
    if (readable && match !== null) {
      ranges.push({ type: match[1]!.toLowerCase(), subtype: match[2]!.toLowerCase(), params, q: q ?? 1 });
    }
  }
  return ranges;
}

// Whether a range's media parameter has the representation's value: a charset's case-insensitively, any other's as
// written.
function parameterMatches(media: MediaType, name: string, value: string): boolean {
  return media.params[name] === (name === "charset" ? value.toLowerCase() : value);
}

// The q of the most specific matching range (RFC 9110 §12.5.1). hono/accepts' matcher ranks by q first and ignores
// parameters, so it is not used either.
export function quality(ranges: readonly MediaRange[], media: MediaType): number {
  const [mediaType, mediaSubtype] = media.type.split("/");
  let best: [number, number] = [-1, -1];
  let q = 0;
  for (const range of ranges) {
    const { type, subtype, params } = range;
    const rank =
      type === "*" && subtype === "*"
        ? 0
        : type === mediaType && subtype === "*"
          ? 1
          : type === mediaType && subtype === mediaSubtype
            ? 2
            : -1;
    if (rank === -1 || !params.every(([name, value]) => parameterMatches(media, name, value))) {
      continue;
    }
    if (rank > best[0] || (rank === best[0] && params.length > best[1])) {
      best = [rank, params.length];
      q = range.q;
    }
  }
  return q;
}

// A tie, and a request without Accept, keep the document.
export function prefersPage(accept: string | undefined, document: MediaType): boolean {
  if (accept === undefined || wantsActivityPub(accept)) {
    return false;
  }
  const ranges = parseAccept(accept);
  return quality(ranges, HTML) > quality(ranges, document);
}

export function isRead(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

// A path no route serves under these keeps its plain 404.
const DOCUMENT_PATHS =
  /^\/(?:api|admin|ap|actor|inbox|users|emojis|nodeinfo|media|assets|health|\.well-known)(?:\/|$)|^\/oauth\/(?!authorize$)/;

export function documentPath(path: string): boolean {
  return DOCUMENT_PATHS.test(path);
}

export function pageRoutes(
  routers: readonly { routes: readonly RouterRoute[] }[],
): (matched: readonly RouterRoute[]) => boolean {
  const paths = new Set(
    routers.flatMap((router) => router.routes.filter((r) => r.method === "GET").map((r) => r.path)),
  );
  return (matched) => matched.some((route) => route.method === "GET" && paths.has(route.path));
}
