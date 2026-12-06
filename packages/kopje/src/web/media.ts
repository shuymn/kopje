import type { Context } from "hono";

import {
  keyOfPath,
  keyOfRemotePath,
  REMOTE_SERVED_TYPES,
  SERVED_AV_TYPES,
  SERVED_TYPES,
  VARIANT_TYPES,
} from "../platform/media-files";

// GET and HEAD /media/<token>/<full|small>.<ext>: the files of local uploads, from R2, by capability URL (VIS-1); only
// files/<token>/<variant> keys (MEDIA-2), and only a stored type the extension names (MEDIA-4). No Store read, so
// serving works in maintenance.

export const MEDIA_ROUTE = "/media/:token/:file";

const NOT_FOUND = () =>
  new Response("Not Found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
  });

// /media_proxy/<id>/<original|small> (VIS-30): every request answers the plain 404 without a Store, R2 or network read.
// Mastodon's proxy redirects to a default path a stock install does not serve (docs/mastodon-deviations.md).
export const MEDIA_PROXY_ROUTE = "/media_proxy/:id/:style";

export function serveMediaProxy(): Response {
  return NOT_FOUND();
}

export async function serveMedia(c: Context<{ Bindings: Env }>): Promise<Response> {
  const path = keyOfPath(c.req.param("token") ?? "", c.req.param("file") ?? "");
  if (path === null) {
    return NOT_FOUND();
  }
  if ([...SERVED_AV_TYPES.values()].includes(path.extension)) {
    return serveObject(
      c,
      path.key,
      (object) => VARIANT_TYPES.full.get(object.httpMetadata?.contentType ?? "") === path.extension,
      () => console.error({ event: "kopje.media.type_refused" }),
    );
  }
  const object = await c.env.MEDIA.get(path.key);
  if (object === null) {
    return NOT_FOUND();
  }
  const type = object.httpMetadata?.contentType ?? "";
  if (SERVED_TYPES.get(type) !== path.extension) {
    await object.body.cancel();
    console.error({ event: "kopje.media.type_refused" });
    return NOT_FOUND();
  }
  const headers = mediaHeaders(object, type);
  headers.set("content-length", String(object.size));
  return new Response(object.body, { headers });
}

// A token names one set of files for good, so a file is cached as immutable.
function mediaHeaders(object: R2Object, type: string): Headers {
  return new Headers({
    "content-type": type,
    etag: object.httpEtag,
    "cache-control": "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cross-origin-resource-policy": "cross-origin",
    "access-control-allow-origin": "*",
  });
}

// GET and HEAD /media/r/<token>/<full|still>.<ext>: the cache of remote media (MEDIA-7), from R2 with no Store read.
// If-Range is ignored: a token's files never change.

export const REMOTE_MEDIA_ROUTE = "/media/r/:token/:file";

type ByteRange = { offset: number; length?: number } | { suffix: number };

// One byte range of a Range header (RFC 9110 section 14.1.2), or null for none, a malformed one or several.
export function byteRange(header: string | null): ByteRange | null {
  const match = header === null ? null : /^bytes=(\d{0,16})-(\d{0,16})$/.exec(header.trim());
  if (match === null) {
    return null;
  }
  const [, first = "", last = ""] = match;
  if (first === "" && last === "") {
    return null;
  }
  if (first === "") {
    return { suffix: Number(last) };
  }
  const offset = Number(first);
  if (last === "") {
    return { offset };
  }
  const end = Number(last);
  return end < offset ? null : { offset, length: end - offset + 1 };
}

function rangedHeaders(object: R2Object, type: string): Headers {
  const headers = mediaHeaders(object, type);
  headers.set("accept-ranges", "bytes");
  return headers;
}

// Whether `range` selects no byte of an object of `size` bytes (RFC 9110 §14.1.1): an empty suffix, or a first byte
// past the end.
function unsatisfiable(range: R2Range, size: number): boolean {
  if ("suffix" in range) {
    return range.suffix === 0;
  }
  return (range.offset ?? 0) >= size;
}

// If-None-Match against the object's tag (RFC 9110 §13.1.2): `*`, or a list of tags any of which equals it by the
// weak comparison (a W/ prefix ignored on either side).
export function noneMatchHolds(header: string, tag: string): boolean {
  const opaque = (value: string) => value.trim().replace(/^W\//, "");
  if (header.trim() === "*") {
    return true;
  }
  return header.split(",").some((candidate) => candidate.trim() !== "" && opaque(candidate) === opaque(tag));
}

export async function serveRemoteMedia(c: Context<{ Bindings: Env }>): Promise<Response> {
  const path = keyOfRemotePath(c.req.param("token") ?? "", c.req.param("file") ?? "");
  if (path === null) {
    return NOT_FOUND();
  }
  return serveObject(
    c,
    path.key,
    (object) => typeAllowed(object, path.extension),
    () => console.warn({ event: "kopje.remote_media.type_refused" }),
  );
}

async function serveObject(
  c: Context<{ Bindings: Env }>,
  key: string,
  allowed: (object: R2Object) => boolean,
  refused: () => void,
): Promise<Response> {
  const bucket = c.env.MEDIA;
  const head = c.req.method === "HEAD";
  const etag = c.req.header("if-none-match");
  const range = head ? null : byteRange(c.req.header("range") ?? null);
  let object: R2Object | null;
  try {
    if (range !== null && "suffix" in range && range.suffix === 0) {
      throw new RangeError("an empty suffix range");
    }
    object = head
      ? await bucket.head(key)
      : await bucket.get(key, {
          ...(range === null ? {} : { range }),
          ...(etag === undefined ? {} : { onlyIf: new Headers({ "if-none-match": etag }) }),
        });
  } catch (error) {
    // R2 refuses an unsatisfiable range: confirmed against the size, from a head of the object. Any other failure is
    // the bucket's, and answers as one.
    if (range === null) {
      throw error;
    }
    const found = await bucket.head(key);
    if (found === null || !allowed(found)) {
      return NOT_FOUND();
    }
    if (!unsatisfiable(range, found.size)) {
      throw error;
    }
    const headers = rangedHeaders(found, found.httpMetadata?.contentType ?? "");
    // A matching If-None-Match is evaluated before Range (RFC 9110 13.2.2): 304, whatever the range.
    if (etag !== undefined && noneMatchHolds(etag, found.httpEtag)) {
      return new Response(null, { status: 304, headers });
    }
    headers.set("content-range", `bytes */${found.size}`);
    return new Response(null, { status: 416, headers });
  }
  if (object === null) {
    return NOT_FOUND();
  }
  const body = hasBody(object) ? object.body : null;
  if (!allowed(object)) {
    await body?.cancel();
    refused();
    return NOT_FOUND();
  }
  const headers = rangedHeaders(object, object.httpMetadata?.contentType ?? "");
  // A GET whose If-None-Match matched gets no body back (onlyIf); a HEAD compares the tag itself, as R2 does.
  if (body === null && etag !== undefined && (!head || noneMatchHolds(etag, object.httpEtag))) {
    return new Response(null, { status: 304, headers });
  }
  if (body === null) {
    headers.set("content-length", String(object.size));
    return new Response(null, { headers });
  }
  const served = object.range;
  if (range !== null && served !== undefined && "offset" in served && served.offset !== undefined) {
    const length = served.length ?? object.size - served.offset;
    headers.set("content-length", String(length));
    headers.set("content-range", `bytes ${served.offset}-${served.offset + length - 1}/${object.size}`);
    return new Response(body, { status: 206, headers });
  }
  headers.set("content-length", String(object.size));
  return new Response(body, { headers });
}

function hasBody(object: R2Object): object is R2ObjectBody {
  return "body" in object;
}

function typeAllowed(object: R2Object, extension: string): boolean {
  return REMOTE_SERVED_TYPES.get(object.httpMetadata?.contentType ?? "") === extension;
}
