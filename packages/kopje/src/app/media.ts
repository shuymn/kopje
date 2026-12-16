import type { Context } from "hono";

import { keyOfPath, type MediaVariant, VARIANT_TYPES } from "../platform/media-files";

// GET and HEAD /media/<token>/<full|small>.<ext>: serves local uploaded media from R2 by capability URL with
// immutable caching, Range request support, and strict Content-Type + sandbox CSP headers.

export const MEDIA_ROUTE = "/media/:token/:file";
export const MEDIA_PROXY_ROUTE = "/media_proxy/:id/:style";

const NOT_FOUND = () =>
  new Response("Not Found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
  });

export function serveMediaProxy(): Response {
  return NOT_FOUND();
}

export type ByteRange = { offset: number; length?: number } | { suffix: number };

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

export function noneMatchHolds(header: string, tag: string): boolean {
  const opaque = (value: string) => value.trim().replace(/^W\//, "");
  if (header.trim() === "*") {
    return true;
  }
  return header.split(",").some((candidate) => candidate.trim() !== "" && opaque(candidate) === opaque(tag));
}

function mediaHeaders(object: R2Object, type: string): Headers {
  return new Headers({
    "content-type": type,
    etag: object.httpEtag,
    "cache-control": "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cross-origin-resource-policy": "cross-origin",
    "access-control-allow-origin": "*",
    "accept-ranges": "bytes",
  });
}

function unsatisfiable(range: R2Range, size: number): boolean {
  return "suffix" in range ? range.suffix === 0 : (range.offset ?? 0) >= size;
}

function hasBody(object: R2Object): object is R2ObjectBody {
  return "body" in object;
}

function matchesVariant(object: R2Object, variant: MediaVariant, extension: string): boolean {
  return VARIANT_TYPES[variant].get(object.httpMetadata?.contentType ?? "") === extension;
}

async function handleRangeError(
  bucket: R2Bucket,
  path: { key: string; variant: MediaVariant; extension: string },
  range: ByteRange,
  etag: string | undefined,
  error: unknown,
): Promise<Response> {
  const found = await bucket.head(path.key);
  if (found === null || !matchesVariant(found, path.variant, path.extension)) {
    return NOT_FOUND();
  }
  if (!unsatisfiable(range, found.size)) {
    throw error;
  }
  const headers = mediaHeaders(found, found.httpMetadata?.contentType ?? "");
  if (etag !== undefined && noneMatchHolds(etag, found.httpEtag)) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("content-range", `bytes */${found.size}`);
  return new Response(null, { status: 416, headers });
}

function buildMediaResponse(
  object: R2Object,
  body: ReadableStream | null,
  head: boolean,
  etag: string | undefined,
  range: ByteRange | null,
): Response {
  const headers = mediaHeaders(object, object.httpMetadata?.contentType ?? "");
  if (body === null && etag !== undefined && (!head || noneMatchHolds(etag, object.httpEtag))) {
    return new Response(null, { status: 304, headers });
  }
  const served = object.range;
  if (body !== null && range !== null && served !== undefined && "offset" in served && served.offset !== undefined) {
    const length = served.length ?? object.size - served.offset;
    headers.set("content-length", String(length));
    headers.set("content-range", `bytes ${served.offset}-${served.offset + length - 1}/${object.size}`);
    return new Response(body, { status: 206, headers });
  }
  headers.set("content-length", String(object.size));
  return new Response(body, { headers });
}

export async function serveMedia(c: Context<{ Bindings: Env }>): Promise<Response> {
  const path = keyOfPath(c.req.param("token") ?? "", c.req.param("file") ?? "");
  if (path === null) {
    return NOT_FOUND();
  }
  const bucket = c.env.MEDIA;
  const head = c.req.method === "HEAD";
  const etag = c.req.header("if-none-match");
  const range = head ? null : byteRange(c.req.header("range") ?? null);
  let object: R2Object | null;
  try {
    if (range !== null && "suffix" in range && range.suffix === 0) {
      throw new RangeError("empty suffix range");
    }
    object = head
      ? await bucket.head(path.key)
      : await bucket.get(path.key, {
          ...(range === null ? {} : { range }),
          ...(etag === undefined ? {} : { onlyIf: new Headers({ "if-none-match": etag }) }),
        });
  } catch (error) {
    if (range === null) {
      throw error;
    }
    return handleRangeError(bucket, path, range, etag, error);
  }
  if (object === null) {
    return NOT_FOUND();
  }
  const body = hasBody(object) ? object.body : null;
  if (!matchesVariant(object, path.variant, path.extension)) {
    await body?.cancel();
    return NOT_FOUND();
  }
  return buildMediaResponse(object, body, head, etag, range);
}
